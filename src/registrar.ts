// The three things this package does end to end: move a name to another owner, save a name's
// records, and reclaim the cards a wallet left behind.

import {
  fromHex,
  CARD_VALUE,
  type Card,
  DEFAULT_TIMEOUT_MS,
  DotkError,
  type Dotk,
  type NodeCallOptions,
  OwnerType,
  type Records,
  cardScriptPublicKey,
  encodeAddress,
  parseAddress,
  ownerOfParsed,
  toHex,
  withDeadline,
  verifyCard,
  cardState,
  ConfigError,
  encodeGapState,
  encodePendingDeedState,
  feeForName,
  names,
  SPLIT_STOP_DAA,
  type GapOut,
  type GapStateV2,
  type NeighbourGaps,
  type RegistryV2,
  RegistryMismatchError,
  Version,
  blake2b256,
  encodeCommitState,
  encodeGapStateV2,
  equal,
  funderHash,
  KEY_MAX,
  KEY_MIN,
  phase as phaseOf,
  type Phase,
} from '@dotk/sdk'
import { assemble, FUNDING_COMPUTE_BUDGET, FUNDING_SIG_SCRIPT_LEN, type Assembled } from './assemble.js'
import {
  type DroppedSubname,
  type PlannedSubname,
  endingSubnames,
  mergeRecords,
  refuseUnreachableSubnames,
} from './records.js'
import { assembleSweep, cardMint, type CardPlan, type CardSweep } from './cards.js'
import { COINBASE_MATURITY, fullBlockHeadroom } from './mass.js'
import { transactionId } from './sighash.js'

import { CommitNotMinedError, NodeError, SubmitError, TxError, UndecodableCardError } from './errors.js'
import { bytes32Of, bytesOf } from './hex.js'
import type { Account, Signer, SignRequest, SpendableUtxo, TxNode } from './ports.js'
import { classify } from './reject.js'
import { ecdsaScript, p2shScript, schnorrScript } from './script.js'
import { applySignatures } from './sign.js'
import { activateIntent, splitIntent, type Pending } from './register.js'
import { releaseIntent, type Gap } from './release.js'
import { deedAddressOfState, transferIntent, type Deed, type DeedState } from './transfer.js'
import { toSafeJson, type Outpoint, type Tx } from './tx.js'
import {
  ceilingV2,
  checkCeiling,
  commitIntent,
  commitStateOf,
  multisigBudget,
  multisigKeys,
  multisigSigLen,
  proveSwitchover,
  refundAtFeerate,
  registerIntent,
  releaseIntentV2,
  type GapV2,
  type Reveal,
} from './v2.js'

/** A key that no name holds in practice, so the API answers it with the top gap as its covering gap. */
const TOP_PROBE_KEY = 'ff'.repeat(31) + 'fe'

/** Headroom over the exact posting. It is ten times the storage floor a change output must clear. */
const DEFAULT_REGISTRATION_BUFFER = 20_000_000n

export interface RegistrarOptions {
  /** The read client, which supplies the deployment and its templates. */
  dotk: Dotk
  node: TxNode
  signer: Signer
  /** The account that owns what a plan moves, and that pays the fee. */
  account: Account
  /**
   * How long any one call can take, in milliseconds. It defaults to `DEFAULT_TIMEOUT_MS`, and a
   * `null` waits for ever. A `TxNode` can ignore the signal this package hands it, so this
   * package applies the deadline itself instead of leaving it to the adapter.
   */
  timeoutMs?: number | null | undefined
}

/** What a transfer can carry besides the name. */
export interface TransferOptions extends NodeCallOptions {
  /**
   * Records for a save, which is a transfer to the name's own owner. This package mints them as a
   * card that owner can sweep. A transfer to another owner takes none, because readers ignore a
   * card on a transaction that changes the owner, so the new owner saves their own afterwards.
   */
  records?: Records | undefined
  /**
   * Whether the same transaction sweeps the account's cards on this name. It does by default,
   * because a transfer retires them: a card is pinned to the deed's outpoint. The sweep brings
   * their value back with the
   * change. `false` leaves them for a later {@link Registrar.sweep}.
   */
  sweep?: boolean | undefined
  /**
   * The subnames this save removes, each named by the label the live card stores. Every other
   * `sub:` entry of the live card is carried.
   *
   * A drop rewrites the set the mint writes back, so it needs `records` and a live card this
   * package read. A label the live card does not carry is refused, and so is one `records` also
   * names.
   */
  dropSubnames?: string[] | undefined
}

/** What a caller can tell a records save, beyond the node calls every plan takes. */
export interface RecordsOptions extends NodeCallOptions {
  /** The subnames this save removes. {@link TransferOptions.dropSubnames} holds the rule. */
  dropSubnames?: string[] | undefined
}

/** A plan this registrar built, whatever it does. This is what {@link Registrar.submit} takes. */
export interface Planned {
  request: SignRequest
  readonly assembled: Assembled
  readonly ownerSigInputs: number[]
}

/** How often {@link Registrar.waitForCommit} asks the node whether the commit is mined, in milliseconds. */
export const DEFAULT_COMMIT_MINED_POLL_MS = 2_000
/** How long {@link Registrar.waitForCommit} waits for the commit to be mined, in milliseconds. */
export const DEFAULT_COMMIT_MINED_TIMEOUT_MS = 120_000

/** How a caller paces the wait between a registration's commit and its reveal. */
export interface CommitWaitOptions extends NodeCallOptions {
  /** The pause between two questions to the node. It defaults to `DEFAULT_COMMIT_MINED_POLL_MS`. */
  minedPollMs?: number | undefined
  /** How long to wait before giving up. It defaults to `DEFAULT_COMMIT_MINED_TIMEOUT_MS`. */
  minedTimeoutMs?: number | undefined
}

/** What a caller can tell a registration. */
export interface RegisterOptions extends CommitWaitOptions {
  /**
   * The gap covering the name's key. Without an `api` you must give it, for the reason you must
   * give `neighbours`.
   */
  gap?: Gap | undefined
  /**
   * Headroom over the exact posting, in sompi. The commit's change funds the reveal, and KIP-9
   * refuses a change output too small to relay, so the target clears that floor instead of being
   * exact. It defaults to 0.2 KAS, which is ten times the floor.
   */
  buffer?: bigint | undefined
  /**
   * Send the reveal straight after the commit, through the mempool, with no wait for the commit
   * to be mined. The reveal publishes the name. While the commit is unmined, another transaction
   * can still spend its gap. So anyone who reads the name from the mempool can race a commit of
   * their own for it. Set this only for names that nobody races for, for example in bulk seeding.
   * This method then ignores `minedPollMs` and `minedTimeoutMs`.
   */
  chainThroughMempool?: boolean | undefined
  /**
   * On the new registry, the 32-byte salt of the commitment, hex. It defaults to a random one.
   * The plan returns it, and {@link Registrar.planActivate} needs it to rebuild the register.
   */
  salt?: string | undefined
  /** On the new registry, records for a card that the register mints beside the deed. */
  records?: Records | undefined
  /**
   * On the new registry, the gap covering the name's key, with its migration fields. Without an
   * `api` you must give it. The node proves it either way.
   */
  covering?: GapOut | undefined
}

/** What a caller can tell the activation of a registration whose first half landed. */
export interface ActivateOptions extends NodeCallOptions {
  /** On the new registry, the salt that the registration plan returned. It is required there. */
  salt?: string | undefined
  /** On the new registry, the records that the registration committed to, if it carried a card. */
  records?: Records | undefined
  /** On the new registry, the gap covering the name's key. {@link RegisterOptions.covering} holds the rule. */
  covering?: GapOut | undefined
}

/** Where a registrar builds, from what the node says about the switchover to the new registry. */
export interface RegistrarPhase {
  /**
   * `old` builds on the old registry and `new` on the new one. `frozen` builds on neither, except
   * the recovery set: a sweep, a release with `oldRegistry`, and a commit refund.
   */
  era: 'old' | 'frozen' | 'new'
  /** The node's virtual DAA score, or null on a network with one registry. */
  virtualDaa: number | null
  /** Whether the old registry still takes a new registration. */
  splitOpen: boolean
  /** Whether the old registry still takes any other build. */
  oldOpen: boolean
  /** Whether the virtual DAA score reached the new registry's opening. */
  opened: boolean
  /** Whether this registrar saw the node prove the switchover. It stays true for its whole life. */
  switched: boolean
}

/** What a caller can tell a switchover proof. */
export interface SwitchoverOptions extends NodeCallOptions {
  /** The top gap of the new registry, as the API serves it. Without it, this asks the API. */
  top?: GapOut | undefined
}

/** What a caller can tell a commit refund. */
export interface RefundOptions extends NodeCallOptions {
  /** The commitment of the commit to refund, hex. Without it, this refunds the oldest that the API lists. */
  commitment?: string | undefined
}

/** A commit refund, costed and ready to sign. */
export interface RefundPlanned extends Planned {
  commitment: string
  /** The network fee, in sompi. The commit covenant holds it to `refund_fee` at most. */
  fee: bigint
  /** What comes back beyond the coin it spends: the commit's stake, less the fee. */
  returned: bigint
}

/** Cost and shape of a registration, both halves judged together. */
export interface RegistrationPlanned {
  name: string
  /** Where the deed will sit once the reveal confirms. */
  deed: string
  /** The tier this name pays the devfund, in sompi. */
  tier: bigint
  /** Both network fees, which is what the registration costs beyond the tier. */
  fee: bigint
  /** What stays locked in the name: the bond and the gap value, both refunded by a release. */
  locked: bigint
  /**
   * The commit, and the reveal built on its change. Submit the commit, wait for it to be mined
   * with {@link Registrar.waitForCommit}, and only then submit the reveal.
   */
  commit: Planned
  reveal: Planned
  /**
   * The salt of a registration on the new registry, hex, and absent on the old one. Keep it until
   * the register confirms, because only it rebuilds the register through {@link Registrar.planActivate}.
   */
  salt?: string | undefined
}

/** Cost and shape of the reveal on its own, for a registration whose commit already landed. */
export interface ActivationPlanned extends Planned {
  name: string
  /** Where the deed sits once this confirms. */
  deed: string
  /** The tier this name pays the devfund, in sompi. */
  tier: bigint
  /** The network fee, in sompi. */
  fee: bigint
}

/** What a caller can tell a release, beyond the node calls every plan takes. */
export interface ReleaseOptions extends NodeCallOptions {
  /**
   * The two gaps flanking the name, when the caller has them. Without an `api` the caller must
   * pass them, because only its bounds find a gap and nothing in the name yields them.
   */
  neighbours?: { pred: Gap; succ: Gap } | undefined
  /**
   * Release a deed of the old registry, whatever the phase. After the switchover the API answers
   * for the new registry only, so pass `neighbours` with it.
   */
  oldRegistry?: boolean | undefined
  /** On the new registry, the two gaps flanking the name, with their migration fields. The node proves them. */
  bounds?: NeighbourGaps | undefined
}

/** Cost and shape of ending a registration. */
export interface ReleasePlanned extends Planned {
  name: string
  /** Where the deed sits, until this confirms and it stops existing. */
  fromDeed: string
  /** The network fee, in sompi. */
  fee: bigint
  /**
   * What comes back: the name bond and the gap value the merge frees, less the fee. Show this
   * figure to a person, because it is what their balance changes by.
   */
  returned: bigint
}

/** A transfer, costed and ready to sign. This package asks the wallet for nothing yet. */
export interface TransferPlanned extends Planned {
  name: string
  /**
   * The address this transfer hands the name to, as the caller gave it.
   *
   * Show this one to a person before they approve. The two below are script addresses where the
   * deed itself sits, and a reader cannot check one against anything they know.
   */
  recipient: string
  /** Where the deed sits now. */
  fromDeed: string
  /** Where it will sit once this confirms. */
  toDeed: string
  /** The network fee, in sompi. */
  fee: bigint
  /**
   * The cards this transfer carries. `minted` says whether it mints the name's one card, and
   * `swept` counts the ones it sweeps. `value` is what they move beyond the fee. It is what the
   * mint holds, less what the sweeps bring back, so it is negative when more comes back than goes
   * out. Whatever a mint holds is the new owner's to sweep later.
   */
  cards: {
    minted: boolean
    swept: number
    value: bigint
    /**
     * `carried` holds the keys of the live card's opaque values the mint carries forward, under
     * keys the given set did not name. `dropped` holds the keys of those it drops for a value the
     * set did name. A signing surface lists both, because a payee list built from recognized
     * values can never include an opaque one. Both are empty when the transfer mints nothing, and
     * a `sub:` entry is in neither, because the two listings below name it.
     */
    carried: string[]
    dropped: string[]
    /**
     * Every `sub:` entry the minted card carries, in the order a card lists them. A save judges
     * each one against the live card's entries. A transfer to another owner retires that card,
     * so there every entry is `added`.
     *
     * Show this before the wallet signs. An added, a changed and a refused entry each show in
     * full, and the unchanged payees fold into a count. A refused entry never folds, because a
     * later reader can turn one into a payee.
     */
    subnames: PlannedSubname[]
    /**
     * Every `sub:` entry this transfer retires, with the payee it paid. `dropSubnames` fills it
     * on a save. A transfer that mints no card ends every subname the live card holds, and
     * fills it with all of them.
     */
    subnamesDropped: DroppedSubname[]
    /**
     * Whether this registrar read the name's live card. Every transfer reads it.
     *
     * It is true where an API that knows the name lists no card, and where the node proves the
     * card the API lists. A proven card whose blob is not a record set counts as read, because
     * such a blob names nothing.
     *
     * It is false in four cases:
     *
     * - no API is configured
     * - the API does not know the name
     * - the node refutes the card
     * - this package cannot read the listing, or the node cannot answer for the card
     *
     * The last case reaches a plan only where that plan mints no card. A records save throws on
     * it, because a save writes the card back.
     *
     * A false here means `carried`, `subnames` and `subnamesDropped` are silent and not empty. A
     * transfer that merges no set still plans, because it writes no card back.
     */
    cardRead: boolean
    /**
     * Whether the set the caller gave was merged over a card this package read. It means
     * something only when the caller gave `records`, and it is `true` on a transfer that merges
     * no set. A false here with a mint means the new card can drop values the live one holds that
     * nobody can read, which a signing surface says.
     */
    complete: boolean
  }
  request: SignRequest
  /** The caller hands this to `submit`. It holds the transaction this package will send. */
  readonly assembled: Assembled
  readonly ownerSigInputs: number[]
}

/** A sweep of the account's leftover cards, costed and ready to sign. */
export interface SweepPlanned extends Planned {
  /** How many cards it reclaims. */
  cards: number
  /** What comes back to the account, in sompi. It is what the cards hold, less the fee. */
  value: bigint
  fee: bigint
  request: SignRequest
  readonly assembled: Assembled
  readonly ownerSigInputs: number[]
}

/** One outpoint as a set key. */
function outpointKey(o: Outpoint): string {
  return `${o.transactionId}:${o.index}`
}

/** The longest delay a timer honors. */
const MAX_TIMER_MS = 2_147_483_647

function sameOutpoint(a: Outpoint, b: Outpoint): boolean {
  return a.index === b.index && a.transactionId.toLowerCase() === b.transactionId.toLowerCase()
}

/** The pacing of a commit wait, refused before anything is sent if a caller's figure makes no sense. */
function commitWait(options: CommitWaitOptions | undefined): { pollMs: number; timeoutMs: number } {
  const pollMs = options?.minedPollMs ?? DEFAULT_COMMIT_MINED_POLL_MS
  const timeoutMs = options?.minedTimeoutMs ?? DEFAULT_COMMIT_MINED_TIMEOUT_MS
  // A timer fires at once past this delay, so a larger figure would turn the wait into a busy loop.
  if (!Number.isFinite(pollMs) || pollMs <= 0 || pollMs > MAX_TIMER_MS) {
    throw new TxError(`minedPollMs must be a positive number of milliseconds up to ${MAX_TIMER_MS}, not ${pollMs}`)
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMER_MS) {
    throw new TxError(`minedTimeoutMs must be from 0 to ${MAX_TIMER_MS} milliseconds, not ${timeoutMs}`)
  }
  return { pollMs, timeoutMs }
}

/** A pause that the caller's cancel ends early. The caller reads the signal after it. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
    if (signal?.aborted) done()
  })
}

/**
 * Register operations against one account. Every method is build, sign, submit in that order, and
 * each step is reachable on its own, so a caller can show a cost before a wallet opens.
 */
export class Registrar {
  private readonly dotk: Dotk
  private readonly node: TxNode
  private readonly signer: Signer
  private readonly timeoutMs: number | null
  readonly account: Account
  /**
   * The coins of transactions the node took. The UTXO index lists them until the transaction
   * confirms, so a second plan built moments after the first would select one again and
   * double-spend it, which the node refuses as `stale` after a second wallet approval.
   */
  private readonly spent = new Set<string>()
  /** The coins of submissions whose outcome is unknown, which a resync forgets. */
  private readonly doubtful = new Set<string>()
  /**
   * The commit's change while `register` holds the reveal that spends it. The node lists that
   * coin once the commit is mined, and a plan built in the meantime would take it from the reveal.
   */
  private readonly held = new Set<string>()
  /** Whether the node proved the switchover to this registrar. Nothing resets it. */
  private latched = false
  /** How a funding input of this account signs. */
  private readonly funder: { fundingSigLen: number; fundingComputeBudget: number; redeem?: Uint8Array }

  /**
   * Forget the coins of submissions whose outcome was unknown, a socket that dropped, a call that
   * timed out, a cancel mid-flight, so the next plan reads the wallet as the node reports it.
   * The coins of a transaction the node took stay struck, because the node lists them until the
   * transaction confirms. Call this once the node's view has settled, which this package cannot
   * observe: a coin the node still lists may be spent by a transaction it holds.
   */
  resync(): void {
    this.doubtful.clear()
  }

  /**
   * A seat one of this registrar's own submissions spends. The node lists it until that
   * transaction confirms, so a plan built on it would take a wallet's approval for a transaction
   * the node refuses as stale. A seat of unknown outcome passes, because the reveal that a failed
   * activation leaves is retried through one.
   */
  private confirmed<T extends { outpoint: Outpoint }>(seat: T, what: string): T {
    if (this.spent.has(outpointKey(seat.outpoint))) {
      throw new TxError(
        `${what} is spent by a transaction this registrar submitted and the node has not confirmed, so wait for it to confirm`
      )
    }
    return seat
  }

  private struck(outpoint: Outpoint): boolean {
    const key = outpointKey(outpoint)
    return this.spent.has(key) || this.doubtful.has(key) || this.held.has(key)
  }

  constructor(options: RegistrarOptions) {
    this.dotk = options.dotk
    this.node = options.node
    this.signer = options.signer
    this.account = options.account
    this.timeoutMs = options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs
    const redeemHex = options.account.redeemScript
    if (redeemHex === undefined) {
      this.funder = { fundingSigLen: FUNDING_SIG_SCRIPT_LEN, fundingComputeBudget: FUNDING_COMPUTE_BUDGET }
    } else {
      const redeem = bytesOf(redeemHex, 'redeem script')
      const { keys } = multisigKeys(redeem)
      const parsed = parseAddress(options.account.address, this.dotk.prefix)
      if (parsed.version !== Version.ScriptHash || !equal(parsed.payload, blake2b256(redeem))) {
        throw new ConfigError("the account's address is not the P2SH address of its redeem script")
      }
      this.funder = {
        fundingSigLen: multisigSigLen(redeem),
        fundingComputeBudget: multisigBudget(keys.length),
        redeem,
      }
    }
  }

  /** What `assemble` needs to measure this account's funding inputs. */
  private get signing(): { fundingSigLen: number; fundingComputeBudget: number } {
    return { fundingSigLen: this.funder.fundingSigLen, fundingComputeBudget: this.funder.fundingComputeBudget }
  }

  /**
   * Where this registrar builds now. On a network with one registry it is always the old one,
   * with no node call. Otherwise the node's virtual DAA score places it, and from the new
   * registry's opening the node must prove the switchover, as {@link proveSwitchover} does.
   *
   * Every build on the old registry of such a network passes here, except the recovery set. Where
   * the node's score keeps the old registry open, {@link witnessed} asks the other sources too.
   */
  async phase(options?: NodeCallOptions): Promise<RegistrarPhase> {
    const v2 = this.dotk.protocolV2
    if (!v2) return { era: 'old', virtualDaa: null, splitOpen: true, oldOpen: true, opened: false, switched: false }
    const daa = await this.virtualDaa(options)
    let p = phaseOf(v2.params, daa)
    let era: RegistrarPhase['era'] = 'frozen'
    if (this.latched) era = 'new'
    else if (p.oldOpen) {
      p = await this.witnessed(v2, p, daa, options)
      if (p.oldOpen) era = 'old'
    } else if (p.opened && this.dotk.api && (await this.proveSwitchover(options))) era = 'new'
    return { era, virtualDaa: daa, ...p, switched: this.latched }
  }

  /**
   * The node's phase, closed by every other source of the chain position, because a node that
   * lags or lies reports a DAA score before the stop. A source that cannot answer refuses.
   *
   * The node must be synced, and it must still hold the genesis gap of the new registry, which
   * `setRoot` spends after the cutoff. The API must be caught up on this network. Its last block
   * gives a second phase, and the later of the two counts. A migration root that it reports puts
   * the chain past the cutoff. The API can only close the old registry, never open it.
   */
  private async witnessed(v2: RegistryV2, p: Phase, daa: number, options: NodeCallOptions | undefined): Promise<Phase> {
    const closed: Phase = { ...p, splitOpen: false, oldOpen: false }
    const isSynced = this.node.isSynced?.bind(this.node)
    if (!isSynced) {
      throw new TxError(
        'this node cannot report whether it is synced, and this network has a new registry, so this package builds nothing on the old registry'
      )
    }
    if (!(await this.asked('node', options, (signal) => isSynced(signal ? { signal } : undefined)))) {
      throw new TxError('the node is not synced, so it cannot place the chain against the cutoff of the old registry')
    }
    const api = this.dotk.api
    if (!api) {
      throw new ConfigError(
        'a build on the old registry of a network with a new registry needs `api`, which bounds where the node places the chain'
      )
    }
    const genesis = encodeGapStateV2({ lo: KEY_MIN, hi: KEY_MAX, root: new Uint8Array(32), count: 0, next: 0 })
    const at = v2.gap.address(this.dotk.prefix, genesis).text
    const [held, health] = await Promise.all([
      this.asked('node', options, (signal) => this.node.utxosOf(at, signal ? { signal } : undefined)),
      api.health(options),
    ])
    if (!held.some((u) => u.covenantId?.toLowerCase() === v2.registryCovenantId)) return closed
    const s = health.successor
    const rooted = typeof s?.listRoot === 'string' || (typeof s?.chainRoot === 'string' && !/^0*$/.test(s.chainRoot))
    if (rooted) return closed
    if (health.network !== v2.network) throw new TxError(`the API is on ${health.network}, not ${v2.network}`)
    // The body is the API's, so the flag is read as what it is at run time.
    if ((health.caughtUp as unknown) !== true) {
      throw new TxError('the API is not caught up with the chain, so it cannot bound where the node places it')
    }
    const last = health.lastBlock?.daaScore
    if (typeof last !== 'number' || !Number.isSafeInteger(last)) throw new TxError('the API reports no last block')
    const q = phaseOf(v2.params, Math.max(daa, last))
    return { ...p, splitOpen: p.splitOpen && q.splitOpen, oldOpen: p.oldOpen && q.oldOpen }
  }

  /**
   * Whether the node proves the switchover to the new registry, and the latch that keeps it.
   *
   * The API names the top gap, and the node must hold that exact state under the new registry's
   * covenant id at exactly the gap value. The state must then pass the switchover rule at the
   * node's virtual DAA score: the top gap ends at the last key, the migration root is set, every
   * leaf migrated, and the DAA score reached the opening. A gap's address commits to its whole
   * state, so an API that names a state the chain does not hold finds nothing at the node.
   */
  async proveSwitchover(options?: SwitchoverOptions): Promise<boolean> {
    const v2 = this.dotk.protocolV2
    if (!v2) throw new ConfigError('this network has no new registry, so there is no switchover to prove')
    if (this.latched) return true
    let top = options?.top
    if (!top) {
      const api = this.dotk.api
      if (!api) {
        throw new ConfigError(
          'proving the switchover needs the top gap of the new registry. Configure `api`, or pass `top`'
        )
      }
      try {
        const answer = await api.key(TOP_PROBE_KEY, options)
        if (answer.registryCovenantId.toLowerCase() !== v2.registryCovenantId) return false
        top = answer.covering
      } catch (e) {
        // An answer for the new registry that the API's own health does not admit yet.
        if (e instanceof RegistryMismatchError && e.actual.toLowerCase() === v2.registryCovenantId) return false
        throw e
      }
      if (top?.root === undefined) return false
    }
    const state = gapStateV2Of(top, 'top')
    const at = v2.gap.address(this.dotk.prefix, encodeGapStateV2(state)).text
    const held = await this.asked('node', options, (signal) => this.node.utxosOf(at, signal ? { signal } : undefined))
    if (proveSwitchover(v2, state, held, await this.virtualDaa(options))) this.latched = true
    return this.latched
  }

  private async virtualDaa(options: NodeCallOptions | undefined): Promise<number> {
    const daaScore = this.node.daaScore?.bind(this.node)
    if (!daaScore) {
      throw new TxError(
        'this node reports no virtual DAA score, and this network has a new registry, so this package cannot say which registry it builds on'
      )
    }
    return Number(await this.asked('node', options, (signal) => daaScore(signal ? { signal } : undefined)))
  }

  /** The registry a build of `what` goes to now, refused between the two registries. */
  private async eraFor(what: string, options: NodeCallOptions | undefined): Promise<'old' | 'new'> {
    const p = await this.phase(options)
    if (p.era === 'frozen') {
      throw new TxError(
        `the old registry takes no ${what} this close to its cutoff, and the node does not prove the switchover to the new ` +
          'registry yet. Try again once it does'
      )
    }
    return p.era
  }

  /** The new registry, which a caller reaches only once {@link eraFor} answered `new`. */
  private get v2(): RegistryV2 {
    const v2 = this.dotk.protocolV2
    if (!v2) throw new ConfigError('this network has no new registry')
    return v2
  }

  /** The account's script, with its two version bytes, as a commit names its funder. */
  private funderSpk(): Uint8Array {
    return new Uint8Array([0, 0, ...scriptPublicKeyOf(this.account.address, this.dotk)])
  }

  /**
   * Every node call this package makes, each under one deadline, with a transport failure named
   * as a {@link NodeError}. A socket throws whatever it likes, and a caller branching on these
   * errors otherwise reads a dropped connection as a bug here.
   *
   * A cancellation is the exception. The reason the caller aborted with comes back as they gave
   * it, whether that is an `AbortError` from the argument-less `abort()` or an object of their
   * own. A wallet cannot recognize its own cancel button once it reads as a node failure.
   */
  private async asked<T>(
    what: string,
    options: NodeCallOptions | undefined,
    work: (signal?: AbortSignal) => Promise<T>,
    timeoutMs: number | null = this.timeoutMs
  ): Promise<T> {
    try {
      return await withDeadline(what, timeoutMs, options?.signal, (signal) => work(signal))
    } catch (e) {
      if (options?.signal?.aborted) throw options.signal.reason
      if (e instanceof DotkError || (e instanceof Error && e.name === 'AbortError')) throw e
      throw new NodeError(`this package failed to ask the node: ${e instanceof Error ? e.message : String(e)}`, {
        cause: e,
      })
    }
  }

  /**
   * Find the account's deed for a name at the node. It derives the deed from the name and the
   * owner record, then confirms it against the chain. The outpoint and the value come from the
   * node and never from the API.
   */
  async deedOf(name: string, options?: NodeCallOptions): Promise<Deed> {
    return this.deedAt(this.latched ? this.v2 : this.dotk.protocol, name, options)
  }

  private async deedAt(
    registry: Pick<RegistryV2, 'deed' | 'prefix' | 'registryCovenantId'>,
    name: string,
    options?: NodeCallOptions
  ): Promise<Deed> {
    const bare = this.dotk.normalize(name)
    const state: DeedState = {
      key: this.dotk.keyOf(bare),
      ownerType: this.account.ownerType,
      owner: this.account.owner,
      name: bare,
    }
    const address = deedAddressOfState(registry, state)
    const utxos = await this.asked('node', options, (signal) =>
      this.node.utxosOf(address, signal ? { signal } : undefined)
    )
    const held = utxos.find((u) => u.covenantId?.toLowerCase() === registry.registryCovenantId)
    if (!held) {
      // A client that reports no covenant id on anything cannot tell a deed from a payment, so
      // "you do not own this" would be its silence and not the chain's answer.
      if (utxos.length > 0 && utxos.every((u) => u.covenantId === undefined || u.covenantId === null)) {
        throw new TxError(
          'the node client reports no covenant id on any UTXO at that address, so ownership cannot be read ' +
            'through it. Covenant ids arrived with KIP-20 in the Toccata hard fork.'
        )
      }
      throw new TxError(`${this.dotk.display(bare)} is not held by ${this.account.address}`)
    }
    return { state, utxo: this.confirmed(held, `the deed of ${this.dotk.display(bare)}`) }
  }

  /**
   * The coins at the account this package is willing to select from.
   *
   * An output carrying a covenant id is not a coin. A coinbase output younger than
   * {@link COINBASE_MATURITY} cannot be spent yet. An outpoint that one of this registrar's own
   * submissions already spends is gone, confirmed or not. Each exclusion otherwise buys a wallet
   * approval for a transaction the node then refuses.
   */
  private async spendable(options?: NodeCallOptions): Promise<SpendableUtxo[]> {
    const all = await this.asked('node', options, (signal) =>
      this.node.utxosOf(this.account.address, signal ? { signal } : undefined)
    )
    // Absent and not fatal. Without it a coinbase output cannot be aged, and refusing to transfer
    // at all is worse than offering a coin the node can still turn down.
    const daa = this.node.daaScore
      ? await this.asked('node', options, (signal) => this.node.daaScore!(signal ? { signal } : undefined))
      : undefined
    return all.filter((u) => {
      if (u.covenantId !== undefined && u.covenantId !== null) return false
      if (this.struck(u.outpoint)) return false
      if (u.isCoinbase && daa !== undefined && daa - u.blockDaaScore < COINBASE_MATURITY) return false
      return true
    })
  }

  /**
   * The account's cards the node still holds, as sweep inputs, for one name or for every name.
   *
   * The API lists what this key can sweep (`Dotk.cardsOf`), and the node says which of those are
   * still unspent and what they hold. This package never spends from a listing alone. Without an
   * API nothing is listed, so a client built with `api: null` leaves its old cards where they
   * are.
   */
  private async cardsHeld(key: string | undefined, options?: NodeCallOptions): Promise<CardSweep[]> {
    if (!this.dotk.api) return []
    const listed = await this.dotk.cardsOf(this.account.address, options)
    // The account's own pair and never the address alone. The signature's flavor follows the
    // scheme byte, so signing a card listed under another scheme signs for a script that card is
    // not spendable by.
    const mine = listed.filter(
      (c) =>
        (key === undefined || c.key === key.toLowerCase()) &&
        c.spenderType === this.account.ownerType &&
        c.spender.toLowerCase() === this.account.owner.toLowerCase()
    )
    const held: CardSweep[] = []
    for (const card of mine) {
      const sweep = await this.sweepOf(card, options)
      if (sweep && !this.struck(sweep.outpoint)) held.push(sweep)
    }
    return held
  }

  /**
   * The name's live card, or null, and whether that is an answer.
   *
   * The API lists the card, and the node proves it against `deed`: a live UTXO at the address the
   * card's own state derives, pinned to output 1 of the transaction that created the deed's
   * current UTXO, over a blob that hashes to what the card commits to. With no API nothing is
   * listed, an API that does not know the name did not reach it, and a listing the node refutes is
   * a hint and no more. Only an API that knows the name and lists no card, or one whose listed
   * card proves, is complete.
   *
   * With `optional`, a card this package cannot read answers no card rather than throwing. That
   * covers the API's listing and the node's answer for it alike. A transfer that writes no card
   * back reads one to say what it retires, so neither fault can block the transfer itself.
   */
  private async liveCardOf(
    name: string,
    deed: Deed,
    options: NodeCallOptions | undefined,
    need: 'required' | 'optional'
  ): Promise<{ card: Card | null; complete: boolean }> {
    const optional = need === 'optional'
    if (!this.dotk.api) return { card: null, complete: false }
    let resolved
    try {
      resolved = await this.dotk.resolveName(name, options)
    } catch (e) {
      // The caller's own cancellation is theirs to get back, as every node call here hands it
      // back.
      if (options?.signal?.aborted) throw options.signal.reason
      if (optional) return { card: null, complete: false }
      // A malformed listing is the API's fault and blocks the save, which is the safer direction.
      // The error names the API, so it does not read as a defect of this package.
      throw new TxError(`the API's listing for ${this.dotk.normalize(name)}.k is unreadable: ${String(e)}`, {
        cause: e,
      })
    }
    if (!resolved) return { card: null, complete: false }
    const card = resolved.card
    if (!card) return { card: null, complete: true }
    let utxos: SpendableUtxo[]
    try {
      utxos = await this.asked('node', options, (signal) =>
        this.node.utxosOf(card.address, signal ? { signal } : undefined)
      )
    } catch (e) {
      // The caller's own cancellation is theirs to get back. A node that cannot answer for the
      // card costs the listing and no more.
      if (!optional || options?.signal?.aborted) throw e
      return { card: null, complete: false }
    }
    const held = utxos.find(
      (u) => u.outpoint.transactionId.toLowerCase() === card.outpointTxid && u.outpoint.index === card.outpointIndex
    )
    try {
      verifyCard(
        { key: bytes32Of(deed.state.key, 'deed key'), outpointTxid: deed.utxo.outpoint.transactionId },
        cardState(
          bytes32Of(card.key, 'card key'),
          bytes32Of(card.recordsHash, 'card records hash'),
          card.spenderType,
          bytes32Of(card.spender, 'card spender')
        ),
        held ? { transactionId: held.outpoint.transactionId, index: held.outpoint.index } : undefined,
        bytesOf(card.blob, 'card blob')
      )
    } catch {
      return { card: null, complete: false }
    }
    return { card, complete: true }
  }

  /** The card as the node holds it, or undefined once it is spent. */
  private async sweepOf(card: Card, options?: NodeCallOptions): Promise<CardSweep | undefined> {
    const state = {
      key: bytes32Of(card.key, 'card key'),
      records: bytes32Of(card.recordsHash, 'card records hash'),
      spenderType: card.spenderType,
      spender: bytes32Of(card.spender, 'card spender'),
    }
    const utxos = await this.asked('node', options, (signal) =>
      this.node.utxosOf(card.address, signal ? { signal } : undefined)
    )
    const utxo = utxos.find(
      (u) => u.outpoint.transactionId.toLowerCase() === card.outpointTxid && u.outpoint.index === card.outpointIndex
    )
    if (!utxo) return undefined
    // The UTXO must pay to the script this state derives, or the signature asked for is over a
    // spend that nothing satisfies.
    if (utxo.scriptPublicKey.toLowerCase() !== toHex(cardScriptPublicKey(state))) {
      throw new TxError(`the UTXO at ${card.address} does not pay to the card's script`)
    }
    return { outpoint: utxo.outpoint, value: utxo.amount, state }
  }

  private requireSigner(): void {
    // Named here, because a plain-JavaScript signer that skips it otherwise fails with a
    // TypeError from inside this package, which reads as our defect.
    if (typeof this.signer.supportsOwnerScheme !== 'function') {
      throw new TxError('this signer implements no supportsOwnerScheme, so it cannot say which owner schemes it holds')
    }
    if (!this.signer.supportsOwnerScheme(this.account.ownerType)) {
      throw new TxError(`this wallet cannot authorize a deed held under owner scheme ${this.account.ownerType}`)
    }
  }

  /** The feerate, and the ready mass where the node reports it. */
  private async market(options?: NodeCallOptions): Promise<{ feerate: number; readyMass: bigint | null }> {
    const call = (signal: AbortSignal | undefined) => (signal ? { signal } : undefined)
    const feerate = await this.asked('node', options, (signal) => this.node.feerate(call(signal)))
    let readyMass: bigint | null = null
    try {
      readyMass = (await this.node.readyMass?.(call(options?.signal))) ?? null
    } catch (e) {
      // A node that cannot say prices on fee mass, and only a cancel stops the operation.
      if (options?.signal?.aborted) throw e
    }
    return { feerate, readyMass }
  }

  /**
   * Cost and shape a transfer without asking the wallet for anything.
   *
   * With `records`, which only a transfer to the name's own owner takes, the transfer mints a card
   * beside the deed. By default it also sweeps the cards this account minted on the name. Their
   * value comes back with the change.
   *
   * With an API this reads the name's live card either way, at one API call and one node probe. A
   * transfer that mints no card ends every subname the card holds, and `cards.subnamesDropped`
   * lists them for the seller to read before they sign.
   *
   * A transfer to another owner ends them too, because that card is retired.
   */
  async planTransfer(name: string, to: string, options?: TransferOptions): Promise<TransferPlanned> {
    const recipient = parseAddress(to, this.dotk.prefix)
    const target = ownerOfParsed(recipient)
    this.requireSigner()
    const era = await this.eraFor('transfer', options)
    const registry = era === 'new' ? this.v2 : this.dotk.protocol
    if (era === 'new' && this.account.ownerType === OwnerType.ScriptHash) {
      throw new TxError(
        'a deed of the new registry held under a P2SH owner is approved by a co-present funding input, which this version does not build'
      )
    }
    const drops = options?.dropSubnames ?? []
    if (drops.length > 0 && options?.records === undefined) {
      throw new TxError(
        'this plan mints no card, so it ends every subname already. Pass the `records` it writes back, or ' +
          'drop `dropSubnames`'
      )
    }

    const deed = await this.deedAt(registry, name, options)
    // The same pair the covenant reads, so a save and a sale are told apart on the deed's own
    // state. A sale retires the card, so no `sub:` entry of it reaches the buyer's card.
    const sameOwner =
      target.ownerType === deed.state.ownerType && toHex(target.owner) === deed.state.owner.toLowerCase()
    if (options?.records !== undefined && !sameOwner) {
      throw new TxError(
        "records ride only on a transfer to the name's own owner, because readers ignore a card on a transaction " +
          'that changes the owner. The new owner saves their own records after the transfer'
      )
    }
    const cards: CardPlan = {
      sweep: options?.sweep === false ? [] : await this.cardsHeld(deed.state.key, options),
    }
    // Only a card the node proves against the deed just found, so a stale or planted listing
    // cannot inject values into the owner's next card or block a save. Every transfer reads it,
    // because a transfer retires the card and every subname on it, and the seller's signing
    // surface names what ends.
    const found = await this.liveCardOf(name, deed, options, options?.records === undefined ? 'optional' : 'required')
    const live = found.card
    // A card is pinned to the deed's outpoint, so this transfer retires the live card whoever
    // seated it, and a plan that retires one does something whatever it mints and sweeps. Only a
    // card the node proved counts, because a listing alone is a hint.
    if (live !== null) cards.retires = true
    let carried: string[] = []
    let dropped: string[] = []
    let subnames: PlannedSubname[] = []
    let subnamesDropped: DroppedSubname[] = []
    let complete = true
    if (options?.records !== undefined) {
      // A save replaces text and flags whole and keeps only what this version cannot show, so
      // the merge carries the live card's opaque values under keys the given set does not name.
      // A live card whose blob does not decode at all is refused, because a save from that state
      // mints a set that drops everything the card holds. `planRecords(name, null)` drops it on
      // purpose. Both need the live card, which only an API lists.
      complete = found.complete
      if (drops.length > 0 && !complete) {
        throw new TxError(
          `nobody can say what ${this.dotk.display(deed.state.name)}'s card carries, and a subname save writes ` +
            'back what it read. Wait for the API, or save the whole set with no `dropSubnames`'
        )
      }
      if (live !== null && live.records === null) throw new UndecodableCardError(this.dotk.normalize(name))
      const merged = mergeRecords(options.records, live?.records ?? {}, {
        prefix: this.dotk.prefix,
        dropSubnames: drops,
        sameOwner,
        name: this.dotk.display(deed.state.name),
      })
      carried = merged.carried
      dropped = merged.dropped
      subnames = merged.subnames
      subnamesDropped = merged.subnamesDropped
      refuseUnreachableSubnames(deed.state.name, subnames)
      // A card holding the empty map pays CARD_VALUE for nothing, so the last record to leave
      // takes the card with it.
      if (Object.keys(merged.records).length > 0) {
        cards.mint = cardMint(bytes32Of(deed.state.key, 'deed key'), merged.records, target.ownerType, target.owner)
      }
    } else if (live?.records) {
      // A transfer that mints no card ends every subname the live card holds.
      subnamesDropped = endingSubnames(live.records, this.dotk.prefix)
    }
    const plan = transferIntent(registry, registry.deedAbi, deed, target.ownerType, toHex(target.owner), cards)

    const funding = await this.spendable(options)
    const { feerate, readyMass } = await this.market(options)
    const assembled = assemble(plan.base, {
      funding,
      changeScriptPublicKey: toHex(scriptPublicKeyOf(this.account.address, this.dotk)),
      feerate,
      readyMass,
      requiredFunding: 0n,
      signedInputs: plan.cardInputs,
      ...this.signing,
    })
    if (era === 'new') {
      const limit = ceilingV2(this.v2.params, 'transfer', null, cards.mint !== undefined)
      checkCeiling(
        assembled.tx,
        toHex(scriptPublicKeyOf(this.account.address, this.dotk)),
        limit,
        'transfer',
        assembled.fundingInputs
      )
    }

    // The wallet signs every card input under the account's key, because `cardsHeld` lists only
    // cards naming this account's own (scheme, key) pair as spender.
    const ownerSigInputs = [plan.ownerSigInput, ...plan.cardInputs]
    const swept = cards.sweep.reduce((n, c) => n + c.value, 0n)
    return {
      name: deed.state.name,
      recipient: encodeAddress(recipient.prefix, recipient.version, recipient.payload),
      fromDeed: deedAddressOfState(registry, deed.state),
      toDeed: deedAddressOfState(registry, plan.next),
      fee: assembled.fee,
      cards: {
        minted: cards.mint !== undefined,
        swept: cards.sweep.length,
        value: (cards.mint ? BigInt(CARD_VALUE) : 0n) - swept,
        carried,
        dropped,
        subnames,
        subnamesDropped,
        cardRead: found.complete,
        complete,
      },
      request: {
        txJson: toSafeJson(assembled.tx),
        fundingInputs: assembled.fundingInputs,
        ownerSigInputs,
      },
      assembled,
      ownerSigInputs,
    }
  }

  /**
   * Cost and shape of registering a name: the commit, and the reveal on the commit's change.
   *
   * This method builds and measures both before it signs either. A funding amount can leave the
   * commit perfectly relayable and the reveal over KIP-9's storage floor, which shows only once
   * the second transaction stands on the first's remainder. In the other order the commit is on
   * chain by the time anyone finds out. The name is reserved, and an eviction pays its deposit
   * to the devfund.
   *
   * The reveal carries no signature, because knowing the claim's preimage is its whole
   * authorization. Anyone holding the name and the owner key can therefore recover a registration
   * that half-lands, through {@link planActivate}.
   */
  async planRegistration(name: string, options?: RegisterOptions): Promise<RegistrationPlanned> {
    const bare = this.dotk.normalize(name)
    const p = await this.phase(options)
    if (p.era === 'new') return this.planRegistrationV2(bare, options)
    if (!p.splitOpen) {
      throw new TxError(
        `the old registry takes no new registration within ${SPLIT_STOP_DAA} DAA of its cutoff. ` +
          'Register once the node proves the switchover to the new registry'
      )
    }
    const registry = this.dotk.protocol
    this.requireSigner()
    const gap = this.confirmed(options?.gap ?? (await this.coveringGap(bare, options)), 'the covering gap')
    const owner = this.account
    const split = splitIntent(registry, gap, bare, owner.ownerType, owner.owner)

    const { feerate, readyMass } = await this.market(options)
    const changeSpk = toHex(scriptPublicKeyOf(this.account.address, this.dotk))
    const tier = BigInt(feeForName(registry.params, bare))
    const buffer = (options?.buffer ?? DEFAULT_REGISTRATION_BUFFER) + fullBlockHeadroom(feerate, readyMass)
    // Sized so the commit's change clears the reveal's own floor and not sized to be exact. An
    // exact target lands the remainder in the band a node refuses, and this package does not
    // widen a selection the caller handed it.
    const target =
      split.requiredFunding +
      (tier > BigInt(registry.params.deposit) ? tier - BigInt(registry.params.deposit) : 0n) +
      buffer
    const commit = assemble(split.base, {
      funding: await this.spendable(options),
      changeScriptPublicKey: changeSpk,
      feerate,
      readyMass,
      requiredFunding: target,
      ...this.signing,
    })
    const change = commit.changeIndex
    if (change < 0) {
      throw new TxError('this commit leaves no change to fund the reveal from. Fund this wallet with a larger coin')
    }

    const txid = transactionId(commit.tx)
    const pending: Pending = {
      key: split.newborn.key,
      claim: split.newborn.claim,
      outpoint: { transactionId: txid, index: split.newborn.outputIndex },
      amount: split.newborn.value,
      scriptPublicKey: split.base.outputs[split.newborn.outputIndex]!.scriptPublicKey,
      scriptVersion: 0,
      blockDaaScore: 0n,
      isCoinbase: false,
      covenantId: registry.registryCovenantId,
    }
    const activate = activateIntent(registry, pending, bare, owner.ownerType, owner.owner)
    const reveal = assemble(activate.base, {
      funding: [
        {
          outpoint: { transactionId: txid, index: change },
          amount: commit.tx.outputs[change]!.value,
          scriptPublicKey: changeSpk,
          scriptVersion: 0,
          blockDaaScore: 0n,
          isCoinbase: false,
        },
      ],
      changeScriptPublicKey: changeSpk,
      feerate,
      readyMass,
      requiredFunding: activate.requiredFunding,
      ...this.signing,
    })

    return {
      name: bare,
      deed: deedAddressOfState(registry, {
        key: split.newborn.key,
        ownerType: owner.ownerType,
        owner: owner.owner,
        name: bare,
      }),
      tier: activate.fee,
      fee: commit.fee + reveal.fee,
      locked: BigInt(registry.params.bond) + BigInt(registry.params.gap_value),
      commit: {
        request: { txJson: toSafeJson(commit.tx), fundingInputs: commit.fundingInputs, ownerSigInputs: [] },
        assembled: commit,
        ownerSigInputs: [],
      },
      reveal: {
        request: { txJson: toSafeJson(reveal.tx), fundingInputs: reveal.fundingInputs, ownerSigInputs: [] },
        assembled: reveal,
        ownerSigInputs: [],
      },
    }
  }

  /**
   * Plan a registration, take both signatures, send the commit, wait for it to be mined, and
   * send the reveal.
   *
   * This method takes the reveal's signature before it sends the commit, so a refusal at the
   * wallet costs a prompt, not a name committed to and unrevealed.
   *
   * The reveal publishes the name, so this method holds it until the node shows the commit
   * mined, as {@link waitForCommit} does. Before that, anyone who reads the name can race a
   * commit of their own for the same gap. `chainThroughMempool` skips the wait.
   *
   * If the wait runs out, the error is a {@link CommitNotMinedError}. If the node refuses the
   * reveal after the commit lands, the error names {@link planActivate}, which rebuilds the
   * reveal from another coin. A cancel during the wait comes back as the caller's own reason,
   * with the commit sent and the reveal not. {@link planActivate} finishes that case too.
   */
  async register(name: string, options?: RegisterOptions): Promise<{ commit: string; reveal: string }> {
    // Read before anything is signed, so an option this method refuses costs no commit.
    const wait = options?.chainThroughMempool === true ? null : commitWait(options)
    const planned = await this.planRegistration(name, options)
    const v2 = planned.salt !== undefined
    if (v2 && !wait) {
      throw new TxError(
        'a register of the new registry spends its commit only once the commit is mined and aged, so it cannot chain through the mempool'
      )
    }
    // The wait refuses a plan of another account, so that check runs here too, before any signing.
    if (wait) this.awaited(planned)
    const commitTx = await this.signedTx(planned.commit)
    const revealTx = await this.signedTx(planned.reveal)
    const change = revealTx.inputs.slice(v2 ? 2 : 1).map((input) => outpointKey(input.previousOutpoint))
    for (const key of change) this.held.add(key)
    try {
      const commit = await this.send(commitTx, options)
      const newborn = planned.reveal.assembled.tx.inputs[v2 ? 1 : 0]!.previousOutpoint
      if (commit.toLowerCase() !== newborn.transactionId.toLowerCase()) {
        throw new TxError(
          `the node answered ${commit} for the commit of ${planned.name}, and its reveal spends ${newborn.transactionId}, ` +
            `so this package did not send the reveal. Once the commit is mined, run ${activation(planned.name, planned.salt)}`
        )
      }
      if (wait) await this.untilMined(planned, wait, options)
      return { commit, reveal: await this.sendReveal(planned.name, planned.salt, revealTx, options) }
    } finally {
      for (const key of change) this.held.delete(key)
    }
  }

  /** The reveal of {@link register}, whose refusal names the way back in. */
  private async sendReveal(
    name: string,
    salt: string | undefined,
    revealTx: Tx,
    options: NodeCallOptions | undefined
  ): Promise<string> {
    try {
      return await this.send(revealTx, options)
    } catch (cause) {
      if (options?.signal?.aborted) throw options.signal.reason
      const after =
        salt === undefined ? 'before anyone can evict it' : 'or take the stake back through planCommitRefund'
      throw new TxError(
        `${name} is committed but not revealed. The commit is sent and a node refused its reveal. ` +
          `Run ${activation(name, salt)} to finish it from another coin, ${after}`,
        { cause }
      )
    }
  }

  /**
   * Wait until the node shows a registration's commit mined, which is when its reveal is safe to
   * send. It answers once the PENDING deed address holds the output that the reveal spends.
   *
   * A caller that submits the two halves itself calls this between them. Nothing then keeps the
   * commit's change from another plan on this registrar, which would take it from the reveal, so
   * such a caller builds no other plan until the reveal is sent. This method asks the node every
   * `minedPollMs` and gives up after `minedTimeoutMs` with a {@link CommitNotMinedError}. A node
   * call that fails is a failed question and not an answer, so the wait asks again. The last
   * failure is the error's `cause`.
   */
  async waitForCommit(planned: RegistrationPlanned, options?: CommitWaitOptions): Promise<void> {
    return this.untilMined(planned, commitWait(options), options)
  }

  /**
   * The output a registration's register waits on, and where the node lists it, refused unless the
   * plan is this account's. On the old registry it is the PENDING deed. On the new one it is the
   * commit, which the register can spend only `t_commit` DAA after the block that mined it.
   */
  private awaited(planned: RegistrationPlanned): { outpoint: Outpoint; address: string; aged: number } {
    if (planned.salt === undefined) return { ...this.newbornOf(planned), aged: 0 }
    const v2 = this.v2
    const commitTx = planned.commit.assembled.tx
    const outpoint = planned.reveal.assembled.tx.inputs[1]!.previousOutpoint
    const spk = commitTx.outputs[0]?.scriptPublicKey.toLowerCase() ?? ''
    const funder = toHex(this.funderSpk())
    if (
      outpoint.index !== 0 ||
      outpoint.transactionId.toLowerCase() !== transactionId(commitTx) ||
      !/^aa20[0-9a-f]{64}87$/.test(spk) ||
      !commitTx.payload.toLowerCase().endsWith(funder)
    ) {
      throw new TxError(`that registration of ${planned.name} was not planned for ${this.account.address}`)
    }
    const address = encodeAddress(this.dotk.prefix, Version.ScriptHash, fromHex(spk.slice(4, 68)))
    return { outpoint, address, aged: v2.params.t_commit }
  }

  /**
   * The PENDING deed a registration's commit writes, refused unless it is this account's. A plan
   * of another account's would be waited on at an address that never holds it.
   */
  private newbornOf(planned: RegistrationPlanned): { outpoint: Outpoint; address: string } {
    const outpoint = planned.reveal.assembled.tx.inputs[0]!.previousOutpoint
    const pending = this.pendingDeedOf(planned.name)
    const output = planned.commit.assembled.tx.outputs[outpoint.index]
    if (
      output?.scriptPublicKey.toLowerCase() !== pending.scriptPublicKey ||
      outpoint.transactionId.toLowerCase() !== transactionId(planned.commit.assembled.tx)
    ) {
      throw new TxError(`that registration of ${planned.name} was not planned for ${this.account.address}`)
    }
    return { outpoint, address: pending.address }
  }

  private async untilMined(
    planned: RegistrationPlanned,
    wait: { pollMs: number; timeoutMs: number },
    options: NodeCallOptions | undefined
  ): Promise<void> {
    const { outpoint: newborn, address, aged } = this.awaited(planned)
    const deadline = Date.now() + wait.timeoutMs
    let failure: unknown
    for (;;) {
      // A probe ends by the deadline, give or take one pause, so a hung call cannot stretch the wait.
      const left = Math.max(deadline - Date.now(), wait.pollMs)
      try {
        const utxos = await this.asked(
          'node',
          options,
          (signal) => this.node.utxosOf(address, signal ? { signal } : undefined),
          this.timeoutMs === null ? left : Math.min(this.timeoutMs, left)
        )
        const mined = utxos.find((u) => sameOutpoint(u.outpoint, newborn))
        if (mined && (aged === 0 || (await this.virtualDaa(options)) >= Number(mined.blockDaaScore) + aged)) return
        failure = undefined
      } catch (e) {
        if (options?.signal?.aborted) throw options.signal.reason
        failure = e
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        throw new CommitNotMinedError(planned.name, newborn.transactionId, wait.timeoutMs, { cause: failure })
      }
      await pause(Math.min(wait.pollMs, remaining), options?.signal)
      options?.signal?.throwIfAborted()
    }
  }

  /** Where a name's PENDING deed sits under this account's claim, with the state that places it. */
  private pendingDeedOf(bare: string): {
    key: Uint8Array
    claim: Uint8Array
    address: string
    scriptPublicKey: string
  } {
    const owner = this.account
    const key = fromHex(this.dotk.keyOf(bare))
    const claim = names.claimOf(bare, owner.ownerType, bytes32Of(owner.owner, 'owner'))
    const state = encodePendingDeedState(key, claim)
    const address = this.dotk.protocol.deed.address(this.dotk.prefix, state).text
    return { key, claim, address, scriptPublicKey: toHex(this.dotk.protocol.deed.scriptPublicKey(state)) }
  }

  /**
   * Cost and shape of the reveal for a registration whose commit landed on its own.
   *
   * The reveal carries no signature, so anyone holding the name, the owner scheme and the owner
   * key can rebuild it, and this account holds all three. Until it lands the name is reserved and
   * the deposit is at risk, so this is the way back in when {@link register} reports a reveal the
   * node refused. The PENDING deed is found as every other fact here is, by deriving its address
   * and reading the chain.
   */
  async planActivate(name: string, options?: ActivateOptions): Promise<ActivationPlanned> {
    const bare = this.dotk.normalize(name)
    if ((await this.eraFor('activation', options)) === 'new') return this.planActivateV2(bare, options)
    const registry = this.dotk.protocol
    this.requireSigner()
    const owner = this.account
    const { key, claim, address: at } = this.pendingDeedOf(bare)
    const utxos = await this.asked('node', options, (signal) => this.node.utxosOf(at, signal ? { signal } : undefined))
    const held = utxos.find((u) => u.covenantId?.toLowerCase() === registry.registryCovenantId)
    if (!held) {
      throw new TxError(
        `the node holds no PENDING deed for ${this.dotk.display(bare)} claimed by ${this.account.address}, ` +
          'so there is no registration of it to finish'
      )
    }
    this.confirmed(held, `the PENDING deed of ${this.dotk.display(bare)}`)
    const pending: Pending = {
      key: toHex(key),
      claim: toHex(claim),
      outpoint: held.outpoint,
      amount: held.amount,
      scriptPublicKey: held.scriptPublicKey,
      scriptVersion: held.scriptVersion,
      blockDaaScore: held.blockDaaScore,
      isCoinbase: held.isCoinbase,
      covenantId: held.covenantId ?? undefined,
    }
    const activate = activateIntent(registry, pending, bare, owner.ownerType, owner.owner)
    const funding = await this.spendable(options)
    const { feerate, readyMass } = await this.market(options)
    const assembled = assemble(activate.base, {
      funding,
      changeScriptPublicKey: toHex(scriptPublicKeyOf(this.account.address, this.dotk)),
      feerate,
      readyMass,
      requiredFunding: activate.requiredFunding,
      ...this.signing,
    })
    return {
      name: bare,
      deed: deedAddressOfState(registry, {
        key: toHex(key),
        ownerType: owner.ownerType,
        owner: owner.owner,
        name: bare,
      }),
      tier: activate.fee,
      fee: assembled.fee,
      request: { txJson: toSafeJson(assembled.tx), fundingInputs: assembled.fundingInputs, ownerSigInputs: [] },
      assembled,
      ownerSigInputs: [],
    }
  }

  /**
   * Cost and shape of ending a registration. The exit merge spends the deed with the two gaps
   * flanking it, and writes one widened gap.
   *
   * A gap's address hashes from its bounds and nothing in the name yields them, so the node can
   * confirm a pair but never find one. This method takes the pair from the API and proves it
   * against the node, as it proves every other fact here. A client with no API configured must
   * pass the pair itself.
   */
  async planRelease(name: string, options?: ReleaseOptions): Promise<ReleasePlanned> {
    this.requireSigner()
    if (options?.oldRegistry !== true && (await this.eraFor('release', options)) === 'new') {
      return this.planReleaseV2(name, options)
    }
    const registry = this.dotk.protocol
    const deed = await this.deedAt(registry, name, options)
    // Widened, so a pair passed from plain JavaScript under the API's own field names is refused
    // by name rather than failing inside this package.
    const given: { pred?: Gap | undefined; succ?: Gap | undefined } | undefined = options?.neighbours
    if (given && (!given.pred || !given.succ)) {
      throw new TxError('neighbours must carry `pred` and `succ`, each a gap as the node reports it')
    }
    const { pred, succ } = options?.neighbours ?? (await this.neighboursOf(deed.state.key, options))
    this.confirmed(pred, 'the predecessor gap')
    this.confirmed(succ, 'the successor gap')
    const plan = releaseIntent(registry, deed, pred, succ)

    const funding = await this.spendable(options)
    const { feerate, readyMass } = await this.market(options)
    const assembled = assemble(plan.base, {
      funding,
      changeScriptPublicKey: toHex(scriptPublicKeyOf(this.account.address, this.dotk)),
      feerate,
      readyMass,
      requiredFunding: 0n,
      ...this.signing,
    })
    return {
      name: deed.state.name,
      fromDeed: deedAddressOfState(registry, deed.state),
      fee: assembled.fee,
      returned: plan.released - assembled.fee,
      request: {
        txJson: toSafeJson(assembled.tx),
        fundingInputs: assembled.fundingInputs,
        ownerSigInputs: plan.ownerSigInputs,
      },
      assembled,
      ownerSigInputs: plan.ownerSigInputs,
    }
  }

  /** Plan a release and submit it. */
  async release(name: string, options?: ReleaseOptions): Promise<string> {
    return this.submit(await this.planRelease(name, options), options)
  }

  /**
   * The gap covering a free key, taken from the API and proved against the node.
   *
   * A gap's address hashes from its bounds and nothing in the name yields them, so the API names a
   * candidate and the node says whether it is there under this registry's covenant id. A wrong
   * gap builds a commit the covenant refuses after a wallet approved it.
   */
  private async coveringGap(name: string, options?: NodeCallOptions): Promise<Gap> {
    const api = this.dotk.api
    if (!api) {
      throw new ConfigError(
        'registering needs the gap covering the name, and a gap is found by its bounds rather than by the name. ' +
          'Configure `api`, or pass `gap` yourself'
      )
    }
    const answer = await api.key(this.dotk.keyOf(name), options)
    if (answer.kind !== 'free' || !answer.covering) {
      throw new TxError(`${this.dotk.display(name)} is not free, so there is no gap to split`)
    }
    return this.provedGap(answer.covering, 'covering', options)
  }

  /**
   * The two gaps flanking a live key, taken from the API and proved against the node.
   *
   * The API names the bounds, and the node says whether a gap of those bounds is there and
   * carries this registry's covenant id. This client builds no merge from a pair that does not
   * prove. The covenant checks the same adjacency, and it refuses after a wallet already
   * approved.
   */
  private async neighboursOf(key: string, options?: NodeCallOptions): Promise<{ pred: Gap; succ: Gap }> {
    const api = this.dotk.api
    if (!api) {
      throw new ConfigError(
        'ending a registration needs the two gaps flanking the name, and a gap is found by its bounds rather than by the name. ' +
          'Configure `api`, or pass `neighbours` yourself'
      )
    }
    const answer = await api.key(key, options)
    const neighbours = answer.neighbours
    if (!neighbours) {
      throw new TxError(`the API serves no flanking gaps for ${key}, so there is no merge to build`)
    }
    return {
      pred: await this.provedGap(neighbours.predecessor, 'predecessor', options),
      succ: await this.provedGap(neighbours.successor, 'successor', options),
    }
  }

  /** One gap the API named, proved on the node under this registry's covenant id. */
  private async provedGap(bounds: { lo: string; hi: string }, what: string, options?: NodeCallOptions): Promise<Gap> {
    const state = encodeGapState(bytes32Of(bounds.lo, `${what} gap lo`), bytes32Of(bounds.hi, `${what} gap hi`))
    const spk = toHex(this.dotk.protocol.gap.scriptPublicKey(state))
    const at = this.dotk.protocol.gap.address(this.dotk.prefix, state).text
    const found = await this.asked('node', options, (signal) => this.node.utxosOf(at, signal ? { signal } : undefined))
    const utxo = found.find(
      (u) =>
        u.scriptPublicKey.toLowerCase() === spk && u.covenantId?.toLowerCase() === this.dotk.protocol.registryCovenantId
    )
    if (!utxo) {
      throw new TxError(`the node holds no ${what} gap at the bounds the API named, so a node refuses this`)
    }
    return { ...utxo, lo: bounds.lo, hi: bounds.hi, covenantId: utxo.covenantId ?? undefined }
  }

  /**
   * Cost and shape of saving a name's records, which is a transfer to the owner the name already
   * has. It sweeps the account's old cards on the name and mints one card carrying `records`. A
   * `null` clears the records and mints nothing, and so does a set that merges to nothing.
   *
   * The merge carries every `sub:` entry of the live card `records` does not name, and
   * `options.dropSubnames` is the one way to end one.
   */
  async planRecords(name: string, records: Records | null, options?: RecordsOptions): Promise<TransferPlanned> {
    const opts: TransferOptions = { ...options, sweep: true }
    if (records !== null) opts.records = records
    return this.planTransfer(name, this.account.address, opts)
  }

  /**
   * Cost and shape of a sweep of the cards this account left behind. It takes every card the API
   * lists for its key that the node still holds, or only one name's. The cards pay their own fee,
   * so this sweep touches no coin of the account's.
   */
  async planSweep(name?: string, options?: NodeCallOptions): Promise<SweepPlanned> {
    this.requireSigner()
    const key = name === undefined ? undefined : this.dotk.keyOf(this.dotk.normalize(name))
    const cards = await this.cardsHeld(key, options)
    if (cards.length === 0) {
      throw new TxError(
        'no card of this account is left at the node to sweep. Without an api none is listed, and one this registrar already swept is not offered again'
      )
    }
    const { feerate, readyMass } = await this.market(options)
    const assembled = assembleSweep(
      cards,
      toHex(scriptPublicKeyOf(this.account.address, this.dotk)),
      feerate,
      readyMass
    )
    const ownerSigInputs = cards.map((_, at) => at)
    return {
      cards: cards.length,
      value: assembled.tx.outputs[0]!.value,
      fee: assembled.fee,
      request: { txJson: toSafeJson(assembled.tx), fundingInputs: [], ownerSigInputs },
      assembled,
      ownerSigInputs,
    }
  }

  /**
   * The commit and the register of a registration on the new registry. The register stands on
   * the commit's change, so the two are judged together before either is signed. The commit
   * hides the name behind a salted commitment, and the register reveals it once the commit aged
   * `t_commit` DAA.
   */
  private async planRegistrationV2(bare: string, options: RegisterOptions | undefined): Promise<RegistrationPlanned> {
    const v2 = this.v2
    // A multisig funder's deed is approved by its co-present funding input, which needs no owner seat.
    if (this.account.redeemScript === undefined) this.requireSigner()
    const salt = options?.salt === undefined ? randomSalt() : bytes32Of(options.salt, 'salt')
    const reveal = this.revealOf(bare, salt, options?.records)
    const gap = await this.coveringGapV2(bare, options?.covering, options)
    const { feerate, readyMass } = await this.market(options)
    const changeSpk = toHex(scriptPublicKeyOf(this.account.address, this.dotk))
    const cost = ceilingV2(v2.params, 'register', bare, reveal.card !== null)
    const buffer = (options?.buffer ?? DEFAULT_REGISTRATION_BUFFER) + fullBlockHeadroom(feerate, readyMass)
    const commit = assemble(commitIntent(v2, reveal).base, {
      funding: await this.spendable(options),
      changeScriptPublicKey: changeSpk,
      feerate,
      readyMass,
      requiredFunding: BigInt(v2.params.commit_stake) + cost + buffer,
      ...this.signing,
    })
    if (commit.changeIndex < 0) {
      throw new TxError('this commit leaves no change to fund the register from. Fund this wallet with a larger coin')
    }
    checkCeiling(commit.tx, changeSpk, ceilingV2(v2.params, 'commit', bare, false), 'commit', commit.fundingInputs)
    const txid = transactionId(commit.tx)
    const stake = { outpoint: { transactionId: txid, index: 0 }, amount: BigInt(v2.params.commit_stake) }
    const register = this.registerOf(
      reveal,
      gap,
      stake,
      [
        {
          outpoint: { transactionId: txid, index: commit.changeIndex },
          amount: commit.tx.outputs[commit.changeIndex]!.value,
          scriptPublicKey: changeSpk,
          scriptVersion: 0,
          blockDaaScore: 0n,
          isCoinbase: false,
        },
      ],
      feerate,
      readyMass
    )
    return {
      name: bare,
      deed: register.deed,
      tier: register.tier,
      fee: commit.fee + register.fee,
      locked: BigInt(v2.params.bond) + BigInt(v2.params.gap_value),
      commit: planned(commit, []),
      reveal: register,
      salt: toHex(salt),
    }
  }

  /** What this account reveals at a register of the new registry. */
  private revealOf(bare: string, salt: Uint8Array, records: Records | undefined): Reveal {
    const owner = bytes32Of(this.account.owner, 'owner')
    const card =
      records === undefined ? null : cardMint(fromHex(this.dotk.keyOf(bare)), records, this.account.ownerType, owner)
    return {
      name: bare,
      ownerType: this.account.ownerType,
      owner: this.account.owner,
      funderSpk: this.funderSpk(),
      salt,
      card,
    }
  }

  /** The register of a commit, funded from `funding` and held to its payer limit. */
  private registerOf(
    reveal: Reveal,
    gap: GapV2,
    commit: { outpoint: Outpoint; amount: bigint },
    funding: SpendableUtxo[],
    feerate: number,
    readyMass: bigint | null
  ): ActivationPlanned {
    const v2 = this.v2
    const changeSpk = toHex(scriptPublicKeyOf(this.account.address, this.dotk))
    const plan = registerIntent(v2, gap, commit, reveal)
    const assembled = assemble(plan.base, {
      funding,
      changeScriptPublicKey: changeSpk,
      feerate,
      readyMass,
      requiredFunding: 0n,
      ...this.signing,
    })
    checkCeiling(
      assembled.tx,
      changeSpk,
      ceilingV2(v2.params, 'register', reveal.name, reveal.card !== null),
      'register',
      assembled.fundingInputs
    )
    return {
      name: reveal.name,
      deed: deedAddressOfState(v2, plan.deed),
      tier: plan.tier,
      fee: assembled.fee,
      ...planned(assembled, []),
    }
  }

  /** The register of a commit already on chain, rebuilt from its salt. */
  private async planActivateV2(bare: string, options: ActivateOptions | undefined): Promise<ActivationPlanned> {
    const v2 = this.v2
    if (options?.salt === undefined) {
      throw new TxError(
        'a register of the new registry reveals the salt of its commit, so pass the `salt` the registration plan returned'
      )
    }
    const reveal = this.revealOf(bare, bytes32Of(options.salt, 'salt'), options.records)
    const state = commitStateOf(v2, reveal)
    const commit = await this.heldCommit(state, options)
    const gap = await this.coveringGapV2(bare, options.covering, options)
    const funding = await this.spendable(options)
    const { feerate, readyMass } = await this.market(options)
    return this.registerOf(reveal, gap, commit, funding, feerate, readyMass)
  }

  /** The commit at a commit state's address, as the node holds it. */
  private async heldCommit(state: Uint8Array, options: NodeCallOptions | undefined): Promise<SpendableUtxo> {
    const v2 = this.v2
    const spk = toHex(v2.commit.scriptPublicKey(state))
    const at = v2.commit.address(this.dotk.prefix, state).text
    const utxos = await this.asked('node', options, (signal) => this.node.utxosOf(at, signal ? { signal } : undefined))
    const held = utxos.find(
      (u) =>
        u.scriptPublicKey.toLowerCase() === spk &&
        u.amount === BigInt(v2.params.commit_stake) &&
        !this.struck(u.outpoint)
    )
    if (!held) {
      throw new TxError(
        `the node holds no commit of ${this.account.address} for that commitment, so there is nothing to spend`
      )
    }
    return this.confirmed(held, 'the commit')
  }

  /** The new registry's gap covering a free name, from the caller or the API, proved on the node. */
  private async coveringGapV2(
    bare: string,
    given: GapOut | undefined,
    options: NodeCallOptions | undefined
  ): Promise<GapV2> {
    let covering = given
    if (!covering) {
      const api = this.dotk.api
      if (!api) {
        throw new ConfigError(
          'registering needs the gap covering the name, and a gap is found by its state rather than by the name. ' +
            'Configure `api`, or pass `covering` yourself'
        )
      }
      const answer = await api.key(this.dotk.keyOf(bare), options)
      if (answer.kind !== 'free' || !answer.covering) {
        throw new TxError(`${this.dotk.display(bare)} is not free, so there is no gap to split`)
      }
      covering = answer.covering
    }
    return this.provedGapV2(covering, 'covering', options)
  }

  /** One gap of the new registry, proved on the node under its covenant id at the gap value. */
  private async provedGapV2(out: GapOut, what: string, options: NodeCallOptions | undefined): Promise<GapV2> {
    const v2 = this.v2
    const state = gapStateV2Of(out, what)
    const bytes = encodeGapStateV2(state)
    const spk = toHex(v2.gap.scriptPublicKey(bytes))
    const at = v2.gap.address(this.dotk.prefix, bytes).text
    const found = await this.asked('node', options, (signal) => this.node.utxosOf(at, signal ? { signal } : undefined))
    const utxo = found.find(
      (u) =>
        u.scriptPublicKey.toLowerCase() === spk &&
        u.covenantId?.toLowerCase() === v2.registryCovenantId &&
        u.amount === BigInt(v2.params.gap_value)
    )
    if (!utxo) {
      throw new TxError(
        `the node holds no ${what} gap of the new registry at the state the API named, so a node refuses this`
      )
    }
    return { state, utxo: this.confirmed(utxo, `the ${what} gap`) }
  }

  /** A release on the new registry: the exit merge of its deed and the two gaps flanking it. */
  private async planReleaseV2(name: string, options: ReleaseOptions | undefined): Promise<ReleasePlanned> {
    const v2 = this.v2
    const deed = await this.deedAt(v2, name, options)
    let bounds = options?.bounds
    if (!bounds) {
      const api = this.dotk.api
      if (!api) {
        throw new ConfigError(
          'ending a registration needs the two gaps flanking the name, and a gap is found by its state rather than by the name. ' +
            'Configure `api`, or pass `bounds` yourself'
        )
      }
      bounds = (await api.key(deed.state.key, options)).neighbours
      if (!bounds)
        throw new TxError(`the API serves no flanking gaps for ${deed.state.key}, so there is no merge to build`)
    }
    const pred = await this.provedGapV2(bounds.predecessor, 'predecessor', options)
    const succ = await this.provedGapV2(bounds.successor, 'successor', options)
    const plan = releaseIntentV2(v2, deed, pred, succ)
    const changeSpk = toHex(scriptPublicKeyOf(this.account.address, this.dotk))
    const { feerate, readyMass } = await this.market(options)
    const assembled = assemble(plan.base, {
      funding: await this.spendable(options),
      changeScriptPublicKey: changeSpk,
      feerate,
      readyMass,
      requiredFunding: 0n,
      ...this.signing,
    })
    checkCeiling(
      assembled.tx,
      changeSpk,
      ceilingV2(v2.params, 'release', null, false),
      'release',
      assembled.fundingInputs
    )
    return {
      name: deed.state.name,
      fromDeed: deedAddressOfState(v2, deed.state),
      fee: assembled.fee,
      returned: plan.released - assembled.fee,
      ...planned(assembled, plan.ownerSigInputs),
    }
  }

  /**
   * Cost and shape of refunding a commit of the new registry: the commit and one coin of this
   * account, back to this account less a fee of at most `refund_fee`. This is the one build that
   * a network with a new registry takes in every phase.
   *
   * Without `commitment` this refunds the oldest commit that the API lists for this account. The
   * node proves the commit either way, because the commit's address commits to the commitment,
   * this account's script and the new registry.
   */
  async planCommitRefund(options?: RefundOptions): Promise<RefundPlanned> {
    const v2 = this.v2
    const funderSpk = this.funderSpk()
    let commitmentHex = options?.commitment
    if (commitmentHex === undefined) {
      const api = this.dotk.api
      if (!api) throw new ConfigError('finding a commit needs an `api`. Configure one, or pass `commitment`')
      const funder = toHex(funderSpk)
      const listed = (await api.commits(this.account.address, options)).commits
        .filter((c) => c.funderSpk.toLowerCase() === funder)
        .sort((a, b) => a.acceptedDaa - b.acceptedDaa)
      if (listed.length === 0) throw new TxError(`the API lists no commit that ${this.account.address} funded`)
      commitmentHex = listed[0]!.commitment
    }
    const commitment = bytes32Of(commitmentHex, 'commitment')
    const state = encodeCommitState({
      commitment,
      funder: funderHash(funderSpk),
      registry: fromHex(v2.registryCovenantId),
    })
    const commit = await this.heldCommit(state, options)
    const coins = (await this.spendable(options)).sort((a, b) =>
      a.amount < b.amount ? 1 : a.amount > b.amount ? -1 : 0
    )
    const coin = coins[0]
    if (!coin)
      throw new TxError('a refund spends one coin of this account beside the commit, and this account holds none')
    const { feerate, readyMass } = await this.market(options)
    const { tx, fee, mass } = refundAtFeerate(v2, commit, toHex(commitment), funderSpk, coin, feerate, readyMass, {
      sigLen: this.funder.fundingSigLen,
      computeBudget: this.funder.fundingComputeBudget,
    })
    checkCeiling(tx, toHex(funderSpk.slice(2)), ceilingV2(v2.params, 'refund', null, false), 'refund', [1])
    const assembled: Assembled = { tx, fee, mass, fundingInputs: [1], changeIndex: -1 }
    return { commitment: toHex(commitment), fee, returned: commit.amount - fee, ...planned(assembled, []) }
  }

  /** Plan a commit refund and submit it. */
  async refund(options?: RefundOptions): Promise<string> {
    return this.submit(await this.planCommitRefund(options), options)
  }

  /** Sign a plan with the configured wallet and submit it. Answers the transaction id. */
  async submit(planned: Planned, options?: NodeCallOptions): Promise<string> {
    return this.send(await this.signedTx(planned), options)
  }

  /**
   * A plan the wallet signed, not yet broadcast. Apart from {@link submit}, this is what lets a
   * registration take both approvals before this package sends either half.
   */
  private async signedTx(planned: Planned): Promise<Tx> {
    const signed = await this.signer.sign(planned.request)
    return applySignatures(
      planned.assembled.tx,
      signed,
      planned.assembled.fundingInputs,
      planned.ownerSigInputs,
      { ownerType: this.account.ownerType, owner: this.account.owner },
      { fundingRedeem: this.funder.redeem }
    )
  }

  /**
   * Broadcast a signed transaction and answer its id.
   *
   * A refusal the mempool worded is a `SubmitError` with its verdict. Everything else comes back
   * as itself: the caller's own cancel, and a `NodeError` for a socket that dropped or a call
   * that timed out. Whether the node took the transaction before such a failure is unknown, so
   * its coins count as spent until a resync says otherwise. Offering them again would buy the
   * user a second prompt for a transaction that cannot go through.
   */
  private async send(tx: Tx, options?: NodeCallOptions): Promise<string> {
    const strike = (into: Set<string>) => {
      for (const input of tx.inputs) into.add(outpointKey(input.previousOutpoint))
    }
    let txid: string
    try {
      txid = await this.asked('node', options, (signal) => this.node.submit(tx, signal ? { signal } : undefined))
    } catch (e) {
      if (options?.signal?.aborted) {
        strike(this.doubtful)
        throw options.signal.reason
      }
      // `asked` wraps what the socket threw, and the node's own refusal arrives the same way. The
      // verdict tells them apart: a mempool refusal classifies, and a transport failure does not.
      const cause = e instanceof Error && e.cause instanceof Error ? e.cause : e
      const message = cause instanceof Error ? cause.message : String(cause)
      const verdict = classify(message)
      if (verdict === 'unknown') {
        strike(this.doubtful)
        throw e
      }
      throw new SubmitError(`the node refused the transaction: ${message}`, verdict, { cause })
    }
    strike(this.spent)
    return txid
  }

  /** Move a name to another address: plan, sign and send. */
  async transfer(name: string, to: string, options?: TransferOptions): Promise<string> {
    return this.submit(await this.planTransfer(name, to, options), options)
  }

  /** Save a name's records, or clear them with `null`: plan, sign and send. */
  async saveRecords(name: string, records: Records | null, options?: RecordsOptions): Promise<string> {
    return this.submit(await this.planRecords(name, records, options), options)
  }

  /** Reclaim the cards this account left behind: plan, sign and send. */
  async sweep(name?: string, options?: NodeCallOptions): Promise<string> {
    return this.submit(await this.planSweep(name, options), options)
  }
}

/** The request, the assembly and the owner seats of a plan. */
function planned(assembled: Assembled, ownerSigInputs: number[]): Planned {
  return {
    request: { txJson: toSafeJson(assembled.tx), fundingInputs: assembled.fundingInputs, ownerSigInputs },
    assembled,
    ownerSigInputs,
  }
}

/** The call that finishes a registration whose first half landed alone. */
function activation(name: string, salt: string | undefined): string {
  return salt === undefined ? `planActivate('${name}')` : `planActivate('${name}', { salt: '${salt}' })`
}

/** A random 32-byte salt that is not zero. */
function randomSalt(): Uint8Array {
  for (;;) {
    const salt = crypto.getRandomValues(new Uint8Array(32))
    if (salt.some((b) => b !== 0)) return salt
  }
}

/** A gap of the new registry as the API serves it, refused without its migration fields. */
function gapStateV2Of(out: GapOut, what: string): GapStateV2 {
  if (out.root === undefined || out.count === undefined || out.next === undefined) {
    throw new TxError(`the ${what} gap carries no migration fields, so it is not a gap of the new registry`)
  }
  return {
    lo: bytes32Of(out.lo, `${what} gap lo`),
    hi: bytes32Of(out.hi, `${what} gap hi`),
    root: bytes32Of(out.root, `${what} gap root`),
    count: out.count,
    next: out.next,
  }
}

/** The locking script an ordinary address pays to, for the change output. */
function scriptPublicKeyOf(address: string, dotk: Dotk): Uint8Array {
  const parsed = parseAddress(address, dotk.prefix)
  const { ownerType } = ownerOfParsed(parsed)
  if (ownerType === OwnerType.Pubkey) return schnorrScript(parsed.payload)
  if (ownerType === OwnerType.P2pkEcdsaEven || ownerType === OwnerType.P2pkEcdsaOdd) return ecdsaScript(parsed.payload)
  if (ownerType === OwnerType.ScriptHash) return p2shScript(parsed.payload)
  throw new TxError(`change cannot be paid to an address of kind ${ownerType}`)
}

export { scriptPublicKeyOf }

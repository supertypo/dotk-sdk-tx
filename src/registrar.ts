// The three things this package does end to end: move a name to another owner, save a name's
// records, and reclaim the cards a wallet left behind.

import {
  fromHex,
  CARD_VALUE,
  type Card,
  DEFAULT_TIMEOUT_MS,
  DotkError,
  type Dotk,
  type GapOut,
  type GapState,
  type NeighbourGaps,
  type NodeCallOptions,
  OwnerType,
  type Records,
  type Registry,
  Version,
  cardScriptPublicKey,
  encodeAddress,
  encodeGapState,
  isSpenderType,
  parseAddress,
  ownerOfParsed,
  toHex,
  withDeadline,
  verifyCard,
  cardState,
  ConfigError,
} from '@dotk/sdk'
import { assemble, type AssembleOptions, type Assembled } from './assemble.js'
import {
  type DroppedSubname,
  type PlannedSubname,
  endingSubnames,
  mergeRecords,
  refuseUnreachableSubnames,
} from './records.js'
import { assembleSweep, cardMint, type CardPlan, type CardSweep } from './cards.js'
import { ceiling, checkCeiling, type Kind } from './ceiling.js'
import { COINBASE_MATURITY, fullBlockHeadroom } from './mass.js'
import { transactionId } from './sighash.js'

import {
  CommitNotMinedError,
  InsufficientFundingError,
  NodeError,
  SubmitError,
  TxError,
  UndecodableCardError,
} from './errors.js'
import type { Gap } from './gap.js'
import { bytes32Of, bytesOf } from './hex.js'
import type { Account, Signer, SignRequest, SpendableUtxo, TxNode } from './ports.js'
import { classify } from './reject.js'
import { ecdsaScript, p2shScript, schnorrScript } from './script.js'
import { applySignatures } from './sign.js'
import {
  checkOpen,
  commitIntent,
  commitStateOf,
  refundAtFeerate,
  registerIntent,
  stateOfCommitment,
  type CommitUtxo,
  type Reveal,
} from './register.js'
import { releaseIntent } from './release.js'
import { deedAddressOfState, transferIntent, type Deed, type DeedState } from './transfer.js'
import { toSafeJson, type Outpoint, type Tx } from './tx.js'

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
   * give `neighbours`. The node proves it either way.
   */
  covering?: GapOut | undefined
  /**
   * Headroom over the exact posting, in sompi. The commit's change funds the reveal, and KIP-9
   * refuses a change output too small to relay, so the target clears that floor instead of being
   * exact. It defaults to 0.2 KAS, which is ten times the floor.
   */
  buffer?: bigint | undefined
  /**
   * The 32-byte salt of the commitment, hex. It defaults to a random one. The plan returns it, and
   * {@link Registrar.planActivate} needs it to rebuild the reveal. {@link Registrar.register}
   * returns no plan, so store a salt of your own before you call it.
   */
  salt?: string | undefined
  /** Records for a card that the reveal mints beside the deed. */
  records?: Records | undefined
}

/** What a caller can tell the reveal of a registration whose commit already landed. */
export interface ActivateOptions extends NodeCallOptions {
  /** The salt that the registration plan returned. */
  salt: string
  /** The records that the registration committed to, if it carried any. */
  records?: Records | undefined
  /** The gap covering the name's key. {@link RegisterOptions.covering} holds the rule. */
  covering?: GapOut | undefined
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
   * The salt of the commitment, hex. Keep it until the reveal confirms, because only it rebuilds the
   * reveal through {@link Registrar.planActivate}.
   */
  salt: string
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
   * pass them, because only its state finds a gap and nothing in the name yields it. The node proves
   * them either way.
   */
  neighbours?: NeighbourGaps | undefined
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
  }

  private get registry(): Registry {
    return this.dotk.protocol
  }

  /** The script that this account's coins and its change pay to, hex. */
  private get accountSpk(): string {
    return toHex(scriptPublicKeyOf(this.account.address, this.dotk))
  }

  /** The account's script, with its two version bytes, as a commit names its funder. */
  private funderSpk(): Uint8Array {
    return fromHex(`0000${this.accountSpk}`)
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
    const { registry } = this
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
   * The account's cards the node still holds, as sweep inputs, at most {@link SWEEP_CARDS_MAX}. For one name, its live
   * card is among them. For every name, only the cards that no longer speak for one are, because a sweep of a live card
   * deletes the records of its name.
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
        (key === undefined ? !c.live : c.key === key.toLowerCase()) &&
        c.spenderType === this.account.ownerType &&
        c.spender.toLowerCase() === this.account.owner.toLowerCase()
    )
    const held: CardSweep[] = []
    for (const card of mine) {
      if (held.length === SWEEP_CARDS_MAX) break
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
    if (!isSpenderType(this.account.ownerType)) {
      throw new TxError(
        `an account under owner scheme ${this.account.ownerType} approves by a co-present input, which this version does not build`
      )
    }
    // Named here, because a plain-JavaScript signer that skips it otherwise fails with a
    // TypeError from inside this package, which reads as our defect.
    if (typeof this.signer.supportsOwnerScheme !== 'function') {
      throw new TxError('this signer implements no supportsOwnerScheme, so it cannot say which owner schemes it holds')
    }
    if (!this.signer.supportsOwnerScheme(this.account.ownerType)) {
      throw new TxError(`this wallet cannot authorize a deed held under owner scheme ${this.account.ownerType}`)
    }
  }

  private async virtualDaa(options: NodeCallOptions | undefined): Promise<bigint> {
    const daaScore = this.node.daaScore?.bind(this.node)
    if (!daaScore) {
      throw new TxError(
        'this node reports no virtual DAA score, so this package cannot tell when the registry accepts a registration'
      )
    }
    return this.asked('node', options, (signal) => daaScore(signal ? { signal } : undefined))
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
    const { registry } = this
    const recipient = parseAddress(to, this.dotk.prefix)
    const target = ownerOfParsed(recipient)
    this.requireSigner()
    const drops = options?.dropSubnames ?? []
    if (drops.length > 0 && options?.records === undefined) {
      throw new TxError(
        'this plan mints no card, so it ends every subname already. Pass the `records` it writes back, or ' +
          'drop `dropSubnames`'
      )
    }

    const deed = await this.deedOf(name, options)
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

    const assembled = this.assembled('transfer', null, cards.mint !== undefined, plan.base, {
      funding: await this.spendable(options),
      ...(await this.market(options)),
      signedInputs: plan.cardInputs,
    })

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
      ...planOf(assembled, ownerSigInputs),
    }
  }

  /**
   * Assemble a transaction whose change comes back to this account, and hold it to what a
   * transaction of its kind can take from its payer.
   */
  private assembled(
    kind: Kind,
    name: string | null,
    card: boolean,
    base: Tx,
    options: Omit<AssembleOptions, 'changeScriptPublicKey' | 'requiredFunding'> & { requiredFunding?: bigint }
  ): Assembled {
    const spk = this.accountSpk
    let assembled: Assembled
    try {
      assembled = assemble(base, { requiredFunding: 0n, ...options, changeScriptPublicKey: spk })
    } catch (e) {
      if (!(e instanceof InsufficientFundingError) || this.doubtful.size === 0) throw e
      throw new InsufficientFundingError(e.have, e.need, RESYNC)
    }
    checkCeiling(assembled.tx, spk, ceiling(this.registry.params, kind, name, card), kind, assembled.fundingInputs)
    return assembled
  }

  /**
   * Cost and shape of registering a name: the commit, and the reveal on the commit's change.
   *
   * This method builds and measures both before it signs either. A funding amount can leave the
   * commit perfectly relayable and the reveal over KIP-9's storage floor, which shows only once
   * the second transaction stands on the first's remainder. In the other order the commit is on
   * chain by the time anyone finds out.
   *
   * The commit hides the name behind a salted commitment, and the reveal can spend it once it aged
   * `t_commit` DAA. If the pair half-lands, {@link planActivate} finishes the registration, and
   * {@link planCommitRefund} takes the stake back.
   */
  async planRegistration(name: string, options?: RegisterOptions): Promise<RegistrationPlanned> {
    const bare = this.dotk.normalize(name)
    const { params } = this.registry
    this.requireSigner()
    const salt = options?.salt === undefined ? randomSalt() : bytes32Of(options.salt, 'salt')
    const reveal = this.revealOf(bare, salt, options?.records)
    const daa = await this.virtualDaa(options)
    checkOpen(this.registry, daa)
    const gap = await this.coveringGap(bare, options?.covering, options)
    const market = await this.market(options)
    // Sized so the commit's change clears the reveal's own floor and not sized to be exact. An
    // exact target lands the remainder in the band a node refuses, and this package does not
    // widen a selection the caller handed it.
    const buffer =
      (options?.buffer ?? DEFAULT_REGISTRATION_BUFFER) + fullBlockHeadroom(market.feerate, market.readyMass)
    const stake = BigInt(params.commit_stake)
    const commit = this.assembled('commit', bare, false, commitIntent(this.registry, reveal, daa).base, {
      funding: await this.spendable(options),
      ...market,
      requiredFunding: stake + ceiling(params, 'register', bare, reveal.card !== null) + buffer,
    })
    if (commit.changeIndex < 0) {
      throw new TxError('this commit leaves no change to fund the reveal from. Fund this wallet with a larger coin')
    }
    const txid = transactionId(commit.tx)
    const change: SpendableUtxo = {
      outpoint: { transactionId: txid, index: commit.changeIndex },
      amount: commit.tx.outputs[commit.changeIndex]!.value,
      scriptPublicKey: this.accountSpk,
      scriptVersion: 0,
      blockDaaScore: 0n,
      isCoinbase: false,
    }
    const held = { outpoint: { transactionId: txid, index: 0 }, amount: stake }
    const register = this.registerOf(reveal, gap, held, { funding: [change], ...market }, daa)
    return {
      name: bare,
      deed: register.deed,
      tier: register.tier,
      fee: commit.fee + register.fee,
      locked: BigInt(params.bond) + BigInt(params.gap_value),
      commit: planOf(commit, []),
      reveal: register,
      salt: toHex(salt),
    }
  }

  /** What this account commits to for a name, and reveals. */
  private revealOf(bare: string, salt: Uint8Array, records: Records | undefined): Reveal {
    const { ownerType, owner } = this.account
    const key = fromHex(this.dotk.keyOf(bare))
    const card = records === undefined ? null : cardMint(key, records, ownerType, bytes32Of(owner, 'owner'))
    return { name: bare, ownerType, owner, funderSpk: this.funderSpk(), salt, card }
  }

  /** The reveal of a commit, funded and held to its payer limit. */
  private registerOf(
    reveal: Reveal,
    gap: Gap,
    commit: CommitUtxo,
    options: Pick<AssembleOptions, 'funding' | 'feerate' | 'readyMass'>,
    daa: bigint
  ): ActivationPlanned {
    const plan = registerIntent(this.registry, gap, commit, reveal, daa)
    const assembled = this.assembled('register', reveal.name, reveal.card !== null, plan.base, options)
    return {
      name: reveal.name,
      deed: deedAddressOfState(this.registry, plan.deed),
      tier: plan.tier,
      fee: assembled.fee,
      ...planOf(assembled, []),
    }
  }

  /**
   * Plan a registration, take both signatures, send the commit, wait for it to be mined and aged,
   * and send the reveal.
   *
   * This method takes the reveal's signature before it sends the commit, so a refusal at the
   * wallet costs a prompt, not a name committed to and unrevealed.
   *
   * The reveal can spend the commit only `t_commit` DAA after the block that mined it, so this
   * method holds it until then, as {@link waitForCommit} does.
   *
   * If the wait runs out, the error is a {@link CommitNotMinedError}. If the node refuses the
   * reveal after the commit lands, the error names {@link planActivate}, which rebuilds the
   * reveal from another coin. A cancel during the wait comes back as the caller's own reason,
   * with the commit sent and the reveal not. {@link planActivate} finishes that case too, and it
   * needs the salt. A cancel or a closed process loses a random one, so store a salt of your own
   * first and pass it as `salt`.
   */
  async register(name: string, options?: RegisterOptions): Promise<{ commit: string; reveal: string }> {
    // Read before anything is signed, so an option this method refuses costs no commit.
    const wait = commitWait(options)
    const planned = await this.planRegistration(name, options)
    const { salt } = planned
    const commitTx = await this.signedTx(planned.commit)
    const revealTx = await this.signedTx(planned.reveal)
    const change = revealTx.inputs.slice(2).map((input) => outpointKey(input.previousOutpoint))
    for (const key of change) this.held.add(key)
    try {
      const commit = await this.sendCommit(planned.name, salt, commitTx, options)
      const committed = revealTx.inputs[1]!.previousOutpoint
      if (commit.toLowerCase() !== committed.transactionId.toLowerCase()) {
        throw new TxError(
          `the node answered ${commit} for the commit of ${planned.name}, and its reveal spends ${committed.transactionId}, ` +
            `so this package did not send the reveal. Once the commit is mined, run ${finish(planned.name, salt)}`
        )
      }
      await this.untilMined(planned, wait, options)
      return { commit, reveal: await this.sendReveal(planned.name, salt, revealTx, options) }
    } finally {
      for (const key of change) this.held.delete(key)
    }
  }

  /** The commit of {@link register}. Where its outcome is unknown, the error keeps the salt. */
  private async sendCommit(
    name: string,
    salt: string,
    commitTx: Tx,
    options: NodeCallOptions | undefined
  ): Promise<string> {
    try {
      return await this.send(commitTx, options)
    } catch (cause) {
      if (options?.signal?.aborted || cause instanceof SubmitError) throw cause
      throw new TxError(
        `the outcome of the commit of ${name} is unknown, so this package did not send its reveal. ` +
          `Keep the salt ${salt}. If the node shows the commit, call resync() and run ${finish(name, salt)}`,
        { cause }
      )
    }
  }

  /** The reveal of {@link register}, whose refusal names the way back in. */
  private async sendReveal(
    name: string,
    salt: string,
    revealTx: Tx,
    options: NodeCallOptions | undefined
  ): Promise<string> {
    try {
      return await this.send(revealTx, options)
    } catch (cause) {
      if (options?.signal?.aborted) throw options.signal.reason
      throw new TxError(
        `${name} is committed but not revealed. The commit is sent and a node refused its reveal. ` +
          `Run ${finish(name, salt)}, to finish it from another coin, or take the stake back through planCommitRefund`,
        { cause }
      )
    }
  }

  /**
   * Wait until the node shows a registration's commit mined and aged `t_commit` DAA, which is when
   * the reveal can spend it.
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

  /** The commit that a registration's reveal spends, and where the node lists it, refused unless it is this account's. */
  private committed(planned: RegistrationPlanned): { outpoint: Outpoint; address: string } {
    const { tx } = planned.commit.assembled
    const outpoint = planned.reveal.assembled.tx.inputs[1]!.previousOutpoint
    const spk = tx.outputs[0]?.scriptPublicKey.toLowerCase() ?? ''
    if (
      outpoint.index !== 0 ||
      outpoint.transactionId.toLowerCase() !== transactionId(tx) ||
      !/^aa20[0-9a-f]{64}87$/.test(spk) ||
      !tx.payload.toLowerCase().endsWith(toHex(this.funderSpk()))
    ) {
      throw new TxError(`that registration of ${planned.name} was not planned for ${this.account.address}`)
    }
    return { outpoint, address: encodeAddress(this.dotk.prefix, Version.ScriptHash, fromHex(spk.slice(4, 68))) }
  }

  private async untilMined(
    planned: RegistrationPlanned,
    wait: { pollMs: number; timeoutMs: number },
    options: NodeCallOptions | undefined
  ): Promise<void> {
    const { outpoint: committed, address } = this.committed(planned)
    const age = BigInt(this.registry.params.t_commit)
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
        const mined = utxos.find((u) => sameOutpoint(u.outpoint, committed))
        if (mined && (await this.virtualDaa(options)) >= mined.blockDaaScore + age) return
        failure = undefined
      } catch (e) {
        if (options?.signal?.aborted) throw options.signal.reason
        failure = e
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        throw new CommitNotMinedError(planned.name, committed.transactionId, planned.salt, wait.timeoutMs, {
          cause: failure,
        })
      }
      await pause(Math.min(wait.pollMs, remaining), options?.signal)
      options?.signal?.throwIfAborted()
    }
  }

  /**
   * Cost and shape of the reveal for a registration whose commit landed on its own.
   *
   * It rebuilds the reveal from the salt, and with the records that the commitment covers. The
   * commit is found as every other fact here is, by deriving its address and reading the chain.
   */
  async planActivate(name: string, options: ActivateOptions): Promise<ActivationPlanned> {
    const bare = this.dotk.normalize(name)
    this.requireSigner()
    // Widened, because a caller in plain JavaScript can leave the options out.
    const salt = (options as ActivateOptions | undefined)?.salt
    if (salt === undefined) {
      throw new TxError('a reveal needs the salt of its commit, so pass the `salt` the registration plan returned')
    }
    const reveal = this.revealOf(bare, bytes32Of(salt, 'salt'), options.records)
    const daa = await this.virtualDaa(options)
    checkOpen(this.registry, daa)
    const commit = await this.heldCommit(commitStateOf(this.registry, reveal), options)
    const gap = await this.coveringGap(bare, options.covering, options)
    const funding = await this.spendable(options)
    return this.registerOf(reveal, gap, commit, { funding, ...(await this.market(options)) }, daa)
  }

  /** The commit at a commit state's address, as the node holds it. */
  private async heldCommit(state: Uint8Array, options: NodeCallOptions | undefined): Promise<SpendableUtxo> {
    const { commit, params } = this.registry
    const spk = toHex(commit.scriptPublicKey(state))
    const at = commit.address(this.dotk.prefix, state).text
    const utxos = await this.asked('node', options, (signal) => this.node.utxosOf(at, signal ? { signal } : undefined))
    const commits = utxos.filter(
      (u) => u.scriptPublicKey.toLowerCase() === spk && u.amount === BigInt(params.commit_stake)
    )
    const held = commits.find((u) => !this.spent.has(outpointKey(u.outpoint))) ?? commits[0]
    if (!held) {
      throw new TxError(
        `the node holds no commit of ${this.account.address} for that commitment, so there is nothing to spend`
      )
    }
    return this.confirmed(held, 'the commit')
  }

  /**
   * Cost and shape of ending a registration. The exit merge spends the deed with the two gaps
   * flanking it, and writes one widened gap.
   *
   * A gap's address hashes from its state and nothing in the name yields it, so the node can
   * confirm a pair but never find one. This method takes the pair from the API and proves it
   * against the node, as it proves every other fact here. A client with no API configured must
   * pass the pair itself.
   */
  async planRelease(name: string, options?: ReleaseOptions): Promise<ReleasePlanned> {
    this.requireSigner()
    const deed = await this.deedOf(name, options)
    const { predecessor, successor } = options?.neighbours ?? (await this.neighboursOf(deed.state.key, options))
    const pred = await this.provedGap(predecessor, 'predecessor', options)
    const succ = await this.provedGap(successor, 'successor', options)
    const plan = releaseIntent(this.registry, deed, pred, succ)
    const assembled = this.assembled('release', null, false, plan.base, {
      funding: await this.spendable(options),
      ...(await this.market(options)),
    })
    return {
      name: deed.state.name,
      fromDeed: deedAddressOfState(this.registry, deed.state),
      fee: assembled.fee,
      returned: plan.released - assembled.fee,
      ...planOf(assembled, plan.ownerSigInputs),
    }
  }

  /** Plan a release and submit it. */
  async release(name: string, options?: ReleaseOptions): Promise<string> {
    return this.submit(await this.planRelease(name, options), options)
  }

  /** The gap covering a free name, from the caller or the API, proved against the node. */
  private async coveringGap(
    name: string,
    given: GapOut | undefined,
    options: NodeCallOptions | undefined
  ): Promise<Gap> {
    if (given) return this.provedGap(given, 'covering', options)
    const api = this.dotk.api
    if (!api) {
      throw new ConfigError(
        'registering needs the gap covering the name, and a gap is found by its state rather than by the name. ' +
          'Configure `api`, or pass `covering` yourself'
      )
    }
    const answer = await api.key(this.dotk.keyOf(name), options)
    if (answer.kind !== 'free' || !answer.covering) {
      throw new TxError(`${this.dotk.display(name)} is not free, so there is no gap to split`)
    }
    return this.provedGap(answer.covering, 'covering', options)
  }

  /** The two gaps flanking a live key, as the API names them. */
  private async neighboursOf(key: string, options?: NodeCallOptions): Promise<NeighbourGaps> {
    const api = this.dotk.api
    if (!api) {
      throw new ConfigError(
        'ending a registration needs the two gaps flanking the name, and a gap is found by its state rather than by the name. ' +
          'Configure `api`, or pass `neighbours` yourself'
      )
    }
    const { neighbours } = await api.key(key, options)
    if (!neighbours) {
      throw new TxError(`the API serves no flanking gaps for ${key}, so there is no merge to build`)
    }
    return neighbours
  }

  /**
   * One gap that the API or the caller named, proved on the node under this registry's covenant id.
   * A wrong gap builds a transaction the covenant refuses after a wallet approved it.
   */
  private async provedGap(out: GapOut, what: string, options?: NodeCallOptions): Promise<Gap> {
    const { gap, params, registryCovenantId } = this.registry
    const state = gapStateOf(out, what)
    const bytes = encodeGapState(state)
    const spk = toHex(gap.scriptPublicKey(bytes))
    const at = gap.address(this.dotk.prefix, bytes).text
    const found = await this.asked('node', options, (signal) => this.node.utxosOf(at, signal ? { signal } : undefined))
    const utxo = found.find(
      (u) =>
        u.scriptPublicKey.toLowerCase() === spk &&
        u.covenantId?.toLowerCase() === registryCovenantId &&
        u.amount === BigInt(params.gap_value)
    )
    if (!utxo) {
      throw new TxError(`the node holds no ${what} gap at the state the API named, so a node refuses this`)
    }
    return { state, utxo: this.confirmed(utxo, `the ${what} gap`) }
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
   * Cost and shape of a sweep of the cards this account left behind, at most 100 at a time. Without
   * a name, it takes the retired cards the API lists for its key that the node still holds, and
   * leaves every live card in place. With a name, it takes that name's cards, the live one
   * included, which deletes the name's records. The cards pay their own fee, so this sweep touches
   * no coin of the account's.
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
    const assembled = assembleSweep(cards, this.accountSpk, feerate, readyMass)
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
   * Cost and shape of refunding a commit that no reveal spent: the commit and one coin of this
   * account, back to this account less a fee of at most `refund_fee`.
   *
   * Without `commitment` this refunds the oldest commit that the API lists for this account. The
   * node proves the commit either way, because its address hashes from the commitment, this
   * account's script and the registry.
   */
  async planCommitRefund(options?: RefundOptions): Promise<RefundPlanned> {
    this.requireSigner()
    const funderSpk = this.funderSpk()
    const hex = options?.commitment ?? (await this.oldestCommitment(options))
    const commitment = bytes32Of(hex, 'commitment')
    const commit = await this.heldCommit(stateOfCommitment(this.registry, commitment, funderSpk), options)
    const coins = await this.spendable(options)
    if (coins.length === 0)
      throw new TxError(
        'a refund spends one coin of this account beside the commit, and this account holds none' +
          (this.doubtful.size > 0 ? `. ${RESYNC}` : '')
      )
    const coin = coins.reduce((best, u) => (u.amount > best.amount ? u : best))
    const { feerate, readyMass } = await this.market(options)
    const { tx, fee, mass } = refundAtFeerate(this.registry, commit, commitment, funderSpk, coin, feerate, readyMass)
    checkCeiling(tx, this.accountSpk, ceiling(this.registry.params, 'refund', null, false), 'refund', [1])
    const assembled: Assembled = { tx, fee, mass, fundingInputs: [1], changeIndex: -1 }
    return { commitment: toHex(commitment), fee, returned: commit.amount - fee, ...planOf(assembled, []) }
  }

  /** The commitment of the oldest commit that the API lists for this account. */
  private async oldestCommitment(options: NodeCallOptions | undefined): Promise<string> {
    const api = this.dotk.api
    if (!api) throw new ConfigError('finding a commit needs an `api`. Configure one, or pass `commitment`')
    const funder = toHex(this.funderSpk())
    const listed = (await api.commits(this.account.address, options)).commits
      .filter((c) => c.funderSpk.toLowerCase() === funder)
      .sort((a, b) => a.acceptedDaa - b.acceptedDaa)
    if (listed.length === 0) throw new TxError(`the API lists no commit that ${this.account.address} funded`)
    return listed[0]!.commitment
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
    return applySignatures(planned.assembled.tx, signed, planned.assembled.fundingInputs, planned.ownerSigInputs, {
      ownerType: this.account.ownerType,
      owner: this.account.owner,
    })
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

/** The most cards one transaction sweeps, so that a long list still fits in one. */
const SWEEP_CARDS_MAX = 100

/** What to do where coins are missing while the outcome of a submission is unknown. */
const RESYNC = 'A submission of unknown outcome holds coins of this account. Call resync() once the node settled'

/** The call that finishes a registration whose commit is sent. */
function finish(name: string, salt: string): string {
  return `planActivate('${name}', { salt: '${salt}' }) with the \`records\` of the registration, if it had any`
}

/** The request, the assembly and the owner seats of a plan. */
function planOf(assembled: Assembled, ownerSigInputs: number[]): Planned {
  return {
    request: { txJson: toSafeJson(assembled.tx), fundingInputs: assembled.fundingInputs, ownerSigInputs },
    assembled,
    ownerSigInputs,
  }
}

/** A random 32-byte salt that is not zero. */
function randomSalt(): Uint8Array {
  for (;;) {
    const salt = crypto.getRandomValues(new Uint8Array(32))
    if (salt.some((b) => b !== 0)) return salt
  }
}

function isIndex(n: number | undefined): n is number {
  return Number.isSafeInteger(n) && n! >= 0
}

/** A gap's state as the API serves it. */
function gapStateOf(out: GapOut | undefined, what: string): GapState {
  // A caller in plain JavaScript can pass a pair under other field names.
  if (out?.root === undefined || !isIndex(out.count) || !isIndex(out.next)) {
    throw new TxError(`the ${what} gap must carry its bounds, \`root\`, \`count\` and \`next\`, as the API serves them`)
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

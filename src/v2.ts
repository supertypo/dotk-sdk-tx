// The new registry's transactions: the commit, the register, the commit refund, and a release.
// A transfer reuses the old registry's builder, because the deed's state and entrypoint keep
// their shape. These functions build the protocol seats alone, and `assemble` adds the funding,
// the change and the fee, except for the refund, whose one output is fixed here.

import {
  CARD_VALUE,
  type CardMint,
  type GapStateV2,
  type RegistryV2,
  OwnerType,
  cardHash,
  cardScriptPublicKey,
  checkPayload,
  commitment,
  concat,
  encodeActiveDeedState,
  encodeCardPayload,
  encodeCommitPayload,
  encodeCommitState,
  encodeGapStateV2,
  equal,
  feeForName,
  fromHex,
  funderHash,
  gapContains,
  isFrontier,
  isOpen,
  names,
  ownerScriptPublicKey,
  recordsOf,
  switched,
  toHex,
} from '@dotk/sdk'
import { entrySigScript } from './abi.js'
import { MAX_FEE_SOMPI, measuredClone } from './assemble.js'
import { TxError } from './errors.js'
import { type Masses, massesOf, relayMinimumFee, requiredFee } from './mass.js'
import { bytes32Of } from './hex.js'
import type { SpendableUtxo } from './ports.js'
import { SIG_LEN, Script, pushesOf } from './script.js'
import { type Deed, type DeedState, stateBytes } from './transfer.js'
import { emptyTx, type Outpoint, type Tx, utxoEntryOf } from './tx.js'

/** The sequence that lets the lock time apply to an input and keeps a relative lock off it. */
export const SEQUENCE_LOCK_TIME_ONLY = 1n << 63n

/** The compute budget of each covenant seat of the new registry, in units of 10,000. */
export const BUDGETS_V2 = {
  register: 100,
  commitRegister: 20,
  commitRefund: 20,
  merge: 50,
  release: 100,
  absorbed: 50,
} as const

/** What a registrant commits to, and reveals at the register. */
export interface Reveal {
  /** The bare on-chain name. */
  name: string
  ownerType: number
  /** The 32-byte owner payload, hex. */
  owner: string
  /** The script that pays the commit and the register, with its two version bytes in front. */
  funderSpk: Uint8Array
  /** 32 random bytes. Nobody can read the name off the commit without them. */
  salt: Uint8Array
  /** The card that the register mints, or null. Its spender is the name's owner. */
  card: CardMint | null
}

/** A gap of the new registry as the node holds it. */
export interface GapV2 {
  state: GapStateV2
  utxo: SpendableUtxo
}

/** A commit output as the node holds it. */
export interface CommitUtxo {
  outpoint: Outpoint
  amount: bigint
}

const ZERO32 = new Uint8Array(32)

/** The 32 zero bytes where the register mints no card, or the hash of the card it mints. */
export function revealCardHash(reveal: Reveal): Uint8Array {
  if (!reveal.card) return ZERO32
  return cardHash(concat(Uint8Array.of(0, 0), cardScriptPublicKey(reveal.card.state)), CARD_VALUE)
}

export function revealCommitment(reveal: Reveal): Uint8Array {
  return commitment(
    reveal.name,
    reveal.ownerType,
    bytes32Of(reveal.owner, 'owner'),
    reveal.funderSpk,
    revealCardHash(reveal),
    reveal.salt
  )
}

/** The state that the commit of this reveal locks. */
export function commitStateOf(registry: RegistryV2, reveal: Reveal): Uint8Array {
  return encodeCommitState({
    commitment: revealCommitment(reveal),
    funder: funderHash(reveal.funderSpk),
    registry: fromHex(registry.registryCovenantId),
  })
}

/** The funder's script without its version bytes, which is what a coin and the change pay to. */
export function bareFunder(funderSpk: Uint8Array): string {
  if (funderSpk.length < 3 || funderSpk[0] !== 0 || funderSpk[1] !== 0)
    throw new TxError('a funder script carries version 0 and a script')
  return toHex(funderSpk.subarray(2))
}

/** The checks that every reveal passes before anything is built from it. */
export function checkReveal(reveal: Reveal): void {
  names.validate(reveal.name)
  if (reveal.ownerType === OwnerType.CovenantId) throw new TxError('a registration never mints a covenant-id owner')
  const owner = bytes32Of(reveal.owner, 'owner')
  if (owner.every((b) => b === 0)) throw new TxError('the owner is zero, and nothing can spend a deed under it')
  try {
    checkPayload(reveal.ownerType, owner)
  } catch (e) {
    throw new TxError(`the owner is no key a wallet can sign for: ${e instanceof Error ? e.message : String(e)}`)
  }
  if (reveal.salt.length !== 32 || equal(reveal.salt, ZERO32)) throw new TxError('the salt is 32 bytes and not zero')
  bareFunder(reveal.funderSpk)
  if (reveal.funderSpk.length > 75) throw new TxError('the funder script is too long for a commit payload')
  const card = reveal.card
  if (card) {
    const spk = ownerScriptPublicKey(reveal.ownerType, owner)
    if (!spk || !equal(spk, reveal.funderSpk))
      throw new TxError('a register carries a card only when the owner funds it')
    if (!equal(card.state.key, names.keyBytesOf(reveal.name))) throw new TxError('the card is for another name')
    if (!equal(card.state.records, recordsOf(card.blob)))
      throw new TxError("the card's state does not commit to its blob")
    if (card.state.spenderType !== reveal.ownerType || !equal(card.state.spender, owner))
      throw new TxError("the card is swept by another account than the name's owner")
  }
}

/** The commit: one output that holds `commit_stake` at the commit's address, and the payload. */
export function commitIntent(registry: RegistryV2, reveal: Reveal): { base: Tx; state: Uint8Array } {
  checkReveal(reveal)
  const state = commitStateOf(registry, reveal)
  const tx = emptyTx()
  tx.outputs.push({
    value: BigInt(registry.params.commit_stake),
    scriptPublicKey: toHex(registry.commit.scriptPublicKey(state)),
    scriptVersion: 0,
  })
  tx.payload = toHex(encodeCommitPayload({ commitment: revealCommitment(reveal), funderSpk: reveal.funderSpk }))
  return { base: tx, state }
}

function gapInput(registry: RegistryV2, gap: GapV2, sigScript: Uint8Array, budget: number, sequence: bigint) {
  if (gap.utxo.amount !== BigInt(registry.params.gap_value))
    throw new TxError(`a gap holds exactly ${registry.params.gap_value} sompi, this one holds ${gap.utxo.amount}`)
  if (gap.utxo.covenantId?.toLowerCase() !== registry.registryCovenantId)
    throw new TxError("that gap does not carry the new registry's covenant id")
  const spk = toHex(registry.gap.scriptPublicKey(encodeGapStateV2(gap.state)))
  if (gap.utxo.scriptPublicKey.toLowerCase() !== spk)
    throw new TxError('that UTXO does not pay to the gap its state derives')
  return {
    previousOutpoint: gap.utxo.outpoint,
    signatureScript: toHex(sigScript),
    sequence,
    computeBudget: budget,
    utxo: utxoEntryOf(gap.utxo),
  }
}

function gapOutput(registry: RegistryV2, state: GapStateV2) {
  return {
    value: BigInt(registry.params.gap_value),
    scriptPublicKey: toHex(registry.gap.scriptPublicKey(encodeGapStateV2(state))),
    scriptVersion: 0,
    covenant: { authorizingInput: 0, covenantId: registry.registryCovenantId },
  }
}

/**
 * The register: the gap at input 0, the commit at input 1, and the funder's coins from input 2.
 * The deed is output 0 and the card output 1, then the lower gap, the upper gap and the tier fee.
 */
export function registerIntent(
  registry: RegistryV2,
  gap: GapV2,
  commit: CommitUtxo,
  reveal: Reveal
): { base: Tx; deed: DeedState; tier: bigint } {
  checkReveal(reveal)
  if (!isOpen(gap.state)) throw new TxError('this gap is not open for registration')
  const key = names.keyBytesOf(reveal.name)
  if (!gapContains(gap.state, key)) throw new TxError(`this gap does not cover ${reveal.name}`)
  if (commit.amount !== BigInt(registry.params.commit_stake))
    throw new TxError(`a commit holds exactly ${registry.params.commit_stake} sompi, this one holds ${commit.amount}`)
  const owner = bytes32Of(reveal.owner, 'owner')
  const card = revealCardHash(reveal)
  const deedPrefix = registry.deed.prefix()
  const deedSuffix = registry.deed.suffix()
  const gapSig = entrySigScript(
    registry.gapAbi,
    'register',
    [
      new TextEncoder().encode(reveal.name),
      reveal.ownerType,
      owner,
      reveal.salt,
      reveal.funderSpk,
      card,
      1,
      deedPrefix,
      deedSuffix,
    ],
    registry.gap.redeem(encodeGapStateV2(gap.state))
  )
  const commitState = commitStateOf(registry, reveal)
  const commitSig = entrySigScript(
    registry.commitAbi,
    'register',
    [
      new TextEncoder().encode(reveal.name),
      reveal.ownerType,
      owner,
      reveal.funderSpk,
      card,
      reveal.salt,
      2,
      deedPrefix,
      deedSuffix,
    ],
    registry.commit.redeem(commitState)
  )
  const deed: DeedState = {
    key: toHex(key),
    ownerType: reveal.ownerType,
    owner: reveal.owner.toLowerCase(),
    name: reveal.name,
  }
  const tier = BigInt(feeForName(registry.params, reveal.name))
  const tx = emptyTx()
  tx.inputs.push(gapInput(registry, gap, gapSig, BUDGETS_V2.register, SEQUENCE_LOCK_TIME_ONLY))
  tx.inputs.push({
    previousOutpoint: commit.outpoint,
    signatureScript: toHex(commitSig),
    sequence: BigInt(registry.params.t_commit),
    computeBudget: BUDGETS_V2.commitRegister,
    utxo: {
      amount: commit.amount,
      scriptPublicKey: toHex(registry.commit.scriptPublicKey(commitState)),
      scriptVersion: 0,
      blockDaaScore: 0n,
      isCoinbase: false,
    },
  })
  tx.outputs.push({
    value: BigInt(registry.params.bond),
    scriptPublicKey: toHex(registry.deed.scriptPublicKey(stateBytes(deed))),
    scriptVersion: 0,
    covenant: { authorizingInput: 0, covenantId: registry.registryCovenantId },
  })
  if (reveal.card) {
    tx.outputs.push({
      value: BigInt(CARD_VALUE),
      scriptPublicKey: toHex(cardScriptPublicKey(reveal.card.state)),
      scriptVersion: 0,
    })
  }
  tx.outputs.push(gapOutput(registry, { ...gap.state, hi: key }))
  tx.outputs.push(gapOutput(registry, { ...gap.state, lo: key }))
  tx.outputs.push({ value: tier, scriptPublicKey: registry.params.devfund_spk, scriptVersion: 0 })
  tx.lockTime = BigInt(registry.params.open_daa)
  tx.payload = reveal.card ? toHex(encodeCardPayload(reveal.card)) : ''
  return { base: tx, deed, tier }
}

/**
 * The refund of a commit: the commit and one coin of the funder, and one output that returns both
 * less `fee`. The fee is at most `refund_fee`, which the commit covenant enforces.
 */
export function refundTx(
  registry: RegistryV2,
  commit: CommitUtxo,
  commitmentHex: string,
  funderSpk: Uint8Array,
  coin: SpendableUtxo,
  fee: bigint,
  fundingComputeBudget: number
): Tx {
  if (fee < 0n || fee > BigInt(registry.params.refund_fee))
    throw new TxError(`a refund takes at most ${registry.params.refund_fee} sompi, not ${fee}`)
  const funder = bareFunder(funderSpk)
  if (coin.scriptPublicKey.toLowerCase() !== funder) throw new TxError('the coin of a refund pays from the funder')
  if (coin.covenantId) throw new TxError('the coin of a refund carries no covenant id')
  const state = encodeCommitState({
    commitment: bytes32Of(commitmentHex, 'commitment'),
    funder: funderHash(funderSpk),
    registry: fromHex(registry.registryCovenantId),
  })
  const back = commit.amount + coin.amount - fee
  const sig = entrySigScript(registry.commitAbi, 'refund', [funderSpk, 1, 0], registry.commit.redeem(state))
  const tx = emptyTx()
  tx.inputs.push({
    previousOutpoint: commit.outpoint,
    signatureScript: toHex(sig),
    sequence: 0n,
    computeBudget: BUDGETS_V2.commitRefund,
    utxo: {
      amount: commit.amount,
      scriptPublicKey: toHex(registry.commit.scriptPublicKey(state)),
      scriptVersion: 0,
      blockDaaScore: 0n,
      isCoinbase: false,
    },
  })
  tx.inputs.push({
    previousOutpoint: coin.outpoint,
    signatureScript: '',
    sequence: 0n,
    computeBudget: fundingComputeBudget,
    utxo: utxoEntryOf(coin),
  })
  tx.outputs.push({ value: back, scriptPublicKey: funder, scriptVersion: 0 })
  return tx
}

/** The exit: `merge` at seat 0, `release` at seat 1 and `absorbed` at seat 2. */
export function releaseIntentV2(
  registry: RegistryV2,
  deed: Deed,
  pred: GapV2,
  succ: GapV2
): { base: Tx; ownerSigInputs: number[]; released: bigint } {
  const key = bytes32Of(deed.state.key, 'key')
  if (!equal(pred.state.hi, key) || !equal(succ.state.lo, key))
    throw new TxError('the gaps are not adjacent to the deed')
  if (isFrontier(pred.state) || isFrontier(succ.state)) throw new TxError('a release never absorbs the frontier')
  if (deed.state.ownerType === OwnerType.CovenantId || deed.state.ownerType === OwnerType.ScriptHash)
    throw new TxError(
      `a deed held under owner scheme ${deed.state.ownerType} is approved by a co-present input, which this version does not build`
    )
  if (deed.utxo.amount !== BigInt(registry.params.bond))
    throw new TxError(`a deed holds exactly ${registry.params.bond} sompi, this one holds ${deed.utxo.amount}`)
  if (deed.utxo.covenantId?.toLowerCase() !== registry.registryCovenantId)
    throw new TxError("that deed does not carry the new registry's covenant id")
  const current = stateBytes(deed.state)
  if (deed.utxo.scriptPublicKey.toLowerCase() !== toHex(registry.deed.scriptPublicKey(current)))
    throw new TxError('that UTXO does not pay to the deed this name and owner derive')
  const tx = emptyTx()
  tx.inputs.push(
    gapInput(
      registry,
      pred,
      entrySigScript(registry.gapAbi, 'merge', [], registry.gap.redeem(encodeGapStateV2(pred.state))),
      BUDGETS_V2.merge,
      0n
    )
  )
  tx.inputs.push({
    previousOutpoint: deed.utxo.outpoint,
    signatureScript: toHex(
      entrySigScript(registry.deedAbi, 'release', [[new Uint8Array(SIG_LEN)], 0], registry.deed.redeem(current))
    ),
    sequence: 0n,
    computeBudget: BUDGETS_V2.release,
    utxo: utxoEntryOf(deed.utxo),
  })
  tx.inputs.push(
    gapInput(
      registry,
      succ,
      entrySigScript(registry.gapAbi, 'absorbed', [], registry.gap.redeem(encodeGapStateV2(succ.state))),
      BUDGETS_V2.absorbed,
      0n
    )
  )
  tx.outputs.push(gapOutput(registry, { ...pred.state, hi: succ.state.hi }))
  return { base: tx, ownerSigInputs: [1], released: BigInt(registry.params.bond) + BigInt(registry.params.gap_value) }
}

/** The deed state that a new-registry deed carries, as an ACTIVE deed's bytes. */
export function deedStateBytes(state: DeedState): Uint8Array {
  return encodeActiveDeedState(
    bytes32Of(state.key, 'key'),
    state.ownerType,
    bytes32Of(state.owner, 'owner'),
    names.paddedName(state.name)
  )
}

// ---- the payer's limit ---------------------------------------------------------------------

/** What a transaction kind takes from its payer at most, beyond the network fee, in sompi. */
export type KindV2 = 'commit' | 'register' | 'refund' | 'transfer' | 'release'

export function ceilingV2(params: RegistryV2['params'], kind: string, name: string | null, card: boolean): bigint {
  const mint = card ? BigInt(CARD_VALUE) : 0n
  switch (kind) {
    case 'commit':
      return BigInt(params.commit_stake)
    case 'register': {
      const total = BigInt(feeForName(params, name ?? '')) + BigInt(params.bond) + BigInt(params.gap_value) + mint
      const stake = BigInt(params.commit_stake)
      return total > stake ? total - stake : 0n
    }
    case 'transfer':
      return mint
    default:
      return 0n
  }
}

/**
 * The refund at the fee that its mass needs at `feerate`, at most `refund_fee`. The funder's coin
 * is input 1, measured with a signature script of `sigLen` bytes. Refuses a refund whose relay
 * floor is over the cap.
 */
export function refundAtFeerate(
  registry: RegistryV2,
  commit: CommitUtxo,
  commitmentHex: string,
  funderSpk: Uint8Array,
  coin: SpendableUtxo,
  feerate: number,
  readyMass: bigint | null,
  funding: { sigLen: number; computeBudget: number }
): { tx: Tx; fee: bigint; mass: Masses } {
  const cap = BigInt(registry.params.refund_fee)
  const build = (fee: bigint) => refundTx(registry, commit, commitmentHex, funderSpk, coin, fee, funding.computeBudget)
  let fee = 0n
  let tx = build(fee)
  for (let pass = 0; pass < 64; pass++) {
    const need = requiredFee(measuredClone(tx, [1], funding.sigLen), feerate, readyMass)
    const next = need < cap ? need : cap
    if (next <= fee) break
    fee = next
    tx = build(fee)
  }
  const mass = massesOf(measuredClone(tx, [1], funding.sigLen))
  if (relayMinimumFee(mass.fee) > fee)
    throw new TxError(
      `this refund needs ${relayMinimumFee(mass.fee)} sompi to relay, over the ${cap} sompi a refund can pay`
    )
  return { tx, fee, mass }
}

/** Whether a payer that puts in `paid` and gets `back` pays at most `limit` and a fee of `fee`. */
export function withinCeiling(paid: bigint, back: bigint, fee: bigint, limit: bigint): boolean {
  const taken = paid > back ? paid - back : 0n
  return fee <= MAX_FEE_SOMPI && taken <= limit + fee
}

/**
 * Refuse a transaction that takes more from `payerSpk` than `limit` and its network fee. Every
 * input at `fundingInputs` must pay from `payerSpk`, so no other account funds what the payer is
 * held to.
 */
export function checkCeiling(
  tx: Tx,
  payerSpk: string,
  limit: bigint,
  kind: string,
  fundingInputs: readonly number[] = []
): void {
  const spk = payerSpk.toLowerCase()
  for (const at of fundingInputs) {
    if (tx.inputs[at]?.utxo.scriptPublicKey.toLowerCase() !== spk)
      throw new TxError(`refusing a ${kind} that a coin of another account than its payer funds`)
  }
  const paid = tx.inputs
    .filter((i) => i.utxo.scriptPublicKey.toLowerCase() === spk)
    .reduce((n, i) => n + i.utxo.amount, 0n)
  const back = tx.outputs.filter((o) => o.scriptPublicKey.toLowerCase() === spk).reduce((n, o) => n + o.value, 0n)
  const fee = tx.inputs.reduce((n, i) => n + i.utxo.amount, 0n) - tx.outputs.reduce((n, o) => n + o.value, 0n)
  if (!withinCeiling(paid, back, fee, limit))
    throw new TxError(
      `refusing a ${kind} that takes ${paid > back ? paid - back : 0n} sompi from its payer, over the ${limit + fee} sompi it can cost`
    )
}

// ---- the switchover ------------------------------------------------------------------------

/**
 * Whether the node proves the switchover. `top` is the claimed top gap, and `held` is what the
 * node answers at that gap's address. The address commits to the whole state, so a state that the
 * node does not hold finds nothing there. Anyone can pay to that address, so only an output under
 * the new registry's covenant id at exactly the gap value counts, and anything else there is
 * ignored.
 */
export function proveSwitchover(
  registry: RegistryV2,
  top: GapStateV2,
  held: SpendableUtxo[],
  virtualDaa: number
): boolean {
  const spk = toHex(registry.gap.scriptPublicKey(encodeGapStateV2(top)))
  if (held.some((u) => u.scriptPublicKey.toLowerCase() !== spk))
    throw new TxError("the node answered with a UTXO at another address than the top gap's")
  const value = BigInt(registry.params.gap_value)
  const gap = held.some((u) => u.covenantId?.toLowerCase() === registry.registryCovenantId && u.amount === value)
  return gap && switched(registry.params, top, virtualDaa)
}

// ---- a multisig funder ---------------------------------------------------------------------

/** The 32-byte keys of a schnorr multisig redeem script, and the signatures it requires. */
export function multisigKeys(redeem: Uint8Array): { keys: Uint8Array[]; m: number } {
  const small = (op: number | undefined): number | undefined =>
    op !== undefined && op >= 0x51 && op <= 0x60 ? op - 0x50 : undefined
  const m = small(redeem[0])
  if (m === undefined) throw new TxError('the redeem script is not a multisig')
  const keys: Uint8Array[] = []
  let at = 1
  while (redeem[at] === 0x20) {
    if (at + 33 > redeem.length) throw new TxError('the redeem script carries a truncated key')
    keys.push(redeem.slice(at + 1, at + 33))
    at += 33
  }
  if (redeem.length !== at + 2 || small(redeem[at]) !== keys.length || redeem[at + 1] !== 0xae)
    throw new TxError('the redeem script is not a schnorr multisig')
  if (m > keys.length) throw new TxError('the redeem script requires more signatures than it has keys')
  return { keys, m }
}

/** The compute budget of a funding input at a multisig: one schnorr check per key, and the script. */
export function multisigBudget(keys: number): number {
  return Math.min(10 * (keys + 1), 0xffff)
}

function pushOf(data: Uint8Array): Uint8Array {
  return new Script().addData(data).bytes()
}

/** The signature script length of a funding input at a multisig. */
export function multisigSigLen(redeem: Uint8Array): number {
  const { m } = multisigKeys(redeem)
  return m * (SIG_LEN + 1) + pushOf(redeem).length
}

/**
 * The signatures out of a multisig funding script, refused unless the script is canonical: one
 * 65-byte push under SIGHASH_ALL for each required key, then the push of `redeem`, and nothing
 * else. That is the length the fee was measured on.
 */
export function acceptMultisigSigScript(sigScript: Uint8Array, redeem: Uint8Array): Uint8Array[] {
  const { m } = multisigKeys(redeem)
  const pushes = pushesOf(sigScript)
  if (pushes.length !== m + 1)
    throw new TxError(`the script pushes ${pushes.length} items, and the multisig takes ${m} signatures and its script`)
  const last = pushes[m]!
  if (!equal(sigScript.slice(last.at, last.at + last.len), redeem))
    throw new TxError('the script carries another redeem script')
  const sigs = pushes.slice(0, m).map((p) => sigScript.slice(p.at, p.at + p.len))
  for (const sig of sigs) {
    if (sig.length !== SIG_LEN) throw new TxError(`a signature is ${sig.length} bytes`)
    if (sig.every((b) => b === 0)) throw new TxError('a signature is the zero placeholder')
    if (sig[SIG_LEN - 1] !== 0x01) throw new TxError('a signature is not under SIGHASH_ALL')
  }
  if (!equal(concat(...sigs.map(pushOf), pushOf(redeem)), sigScript))
    throw new TxError('the signature script is not in its canonical form')
  return sigs
}

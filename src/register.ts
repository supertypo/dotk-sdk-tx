// A registration: the commit, the register that spends it, and the refund that spends it instead.
//
// The commit locks a stake behind a salted commitment, so nobody reads the name off it. The
// register reveals the name, splits the gap that covers it and mints the deed. These functions
// build the protocol seats alone, and `assemble` adds the funding, the change and the fee. The
// refund is the exception, because its one output is fixed.

import {
  CARD_VALUE,
  type CardMint,
  MAX_FUNDER_SPK_LEN,
  OwnerType,
  type Registry,
  cardHash,
  cardScriptPublicKey,
  checkPayload,
  commitment,
  concat,
  encodeCardPayload,
  encodeCommitPayload,
  encodeCommitState,
  equal,
  feeForName,
  fromHex,
  funderHash,
  gapContains,
  isOpen,
  names,
  ownerScriptPublicKey,
  recordsOf,
  toHex,
  utf8,
} from '@dotk/sdk'
import { entrySigScript } from './abi.js'
import { FEE_PASSES, FUNDING_COMPUTE_BUDGET, measuredClone } from './assemble.js'
import { RegistrationNotOpenError, TxError } from './errors.js'
import { type Gap, gapInput, gapOutput } from './gap.js'
import { bytes32Of } from './hex.js'
import { type Masses, massesOf, relayMinimumFee, requiredFee } from './mass.js'
import type { SpendableUtxo } from './ports.js'
import { type DeedState, stateBytes } from './transfer.js'
import { emptyTx, type Outpoint, type Tx, type UtxoEntry, utxoEntryOf } from './tx.js'

/** The sequence that lets the lock time apply to an input and keeps a relative lock off it. */
const SEQUENCE_LOCK_TIME_ONLY = 1n << 63n

const REGISTER_COMPUTE_BUDGET = 100
const COMMIT_COMPUTE_BUDGET = 20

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

/** A commit output as the node holds it. */
export interface CommitUtxo {
  outpoint: Outpoint
  amount: bigint
}

const ZERO32 = new Uint8Array(32)

/** The 32 zero bytes where the register mints no card, or the hash of the card it mints. */
function revealCardHash(reveal: Reveal): Uint8Array {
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
export function commitStateOf(registry: Registry, reveal: Reveal): Uint8Array {
  return stateOfCommitment(registry, revealCommitment(reveal), reveal.funderSpk)
}

/** The state that a commit locks for this commitment and this versioned funder script. */
export function stateOfCommitment(registry: Registry, commitment: Uint8Array, funderSpk: Uint8Array): Uint8Array {
  return encodeCommitState({
    commitment,
    funder: funderHash(funderSpk),
    registry: fromHex(registry.registryCovenantId),
  })
}

function commitEntry(registry: Registry, commit: CommitUtxo, state: Uint8Array): UtxoEntry {
  if (commit.amount !== BigInt(registry.params.commit_stake))
    throw new TxError(`a commit holds exactly ${registry.params.commit_stake} sompi, this one holds ${commit.amount}`)
  return {
    amount: commit.amount,
    scriptPublicKey: toHex(registry.commit.scriptPublicKey(state)),
    scriptVersion: 0,
    blockDaaScore: 0n,
    isCoinbase: false,
  }
}

/** The funder's script without its version bytes, which is what a coin and the change pay to. */
function bareFunder(funderSpk: Uint8Array): string {
  if (funderSpk.length < 3 || funderSpk[0] !== 0 || funderSpk[1] !== 0)
    throw new TxError('a funder script carries version 0 and a script')
  return toHex(funderSpk.subarray(2))
}

/** The checks that every reveal passes before anything is built from it. */
function checkReveal(reveal: Reveal): void {
  names.validate(reveal.name)
  if (reveal.ownerType === OwnerType.CovenantId) throw new TxError('a registration never mints a covenant-id owner')
  const owner = bytes32Of(reveal.owner, 'owner')
  try {
    checkPayload(reveal.ownerType, owner)
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e)
    throw new TxError(`nothing can spend a deed under this owner: ${why}`, { cause: e })
  }
  if (reveal.salt.length !== 32 || equal(reveal.salt, ZERO32)) throw new TxError('the salt is 32 bytes and not zero')
  bareFunder(reveal.funderSpk)
  if (reveal.funderSpk.length > MAX_FUNDER_SPK_LEN)
    throw new TxError('the funder script is too long for a commit payload')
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

/** Refuse a registration that the chain does not accept yet. `virtualDaa` is the node's own score. */
export function checkOpen(registry: Registry, virtualDaa: bigint): void {
  const open = BigInt(registry.params.open_daa)
  if (virtualDaa < open) throw new RegistrationNotOpenError(open, virtualDaa)
}

/** The commit: one output that holds `commit_stake` at the commit's address, and the payload. */
export function commitIntent(registry: Registry, reveal: Reveal, virtualDaa: bigint): { base: Tx } {
  checkOpen(registry, virtualDaa)
  checkReveal(reveal)
  const state = commitStateOf(registry, reveal)
  const tx = emptyTx()
  tx.outputs.push({
    value: BigInt(registry.params.commit_stake),
    scriptPublicKey: toHex(registry.commit.scriptPublicKey(state)),
    scriptVersion: 0,
  })
  tx.payload = toHex(encodeCommitPayload({ commitment: revealCommitment(reveal), funderSpk: reveal.funderSpk }))
  return { base: tx }
}

/**
 * The register: the gap at input 0, the commit at input 1, and the funder's coins from input 2.
 * The deed is output 0 and the card output 1, then the lower gap, the upper gap and the tier fee.
 */
export function registerIntent(
  registry: Registry,
  gap: Gap,
  commit: CommitUtxo,
  reveal: Reveal,
  virtualDaa: bigint
): { base: Tx; deed: DeedState; tier: bigint } {
  checkOpen(registry, virtualDaa)
  checkReveal(reveal)
  if (!isOpen(gap.state)) throw new TxError('this gap is not open for registration')
  const key = names.keyBytesOf(reveal.name)
  if (!gapContains(gap.state, key)) throw new TxError(`this gap does not cover ${reveal.name}`)
  const owner = bytes32Of(reveal.owner, 'owner')
  const card = revealCardHash(reveal)
  const deedPrefix = registry.deed.prefix()
  const deedSuffix = registry.deed.suffix()
  const name = utf8.encode(reveal.name)
  const commitState = commitStateOf(registry, reveal)
  const commitSig = entrySigScript(
    registry.commitAbi,
    'register',
    [name, reveal.ownerType, owner, reveal.funderSpk, card, reveal.salt, 2, deedPrefix, deedSuffix],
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
  tx.inputs.push(
    gapInput(
      registry,
      gap,
      'register',
      [name, reveal.ownerType, owner, reveal.salt, reveal.funderSpk, card, 1, deedPrefix, deedSuffix],
      REGISTER_COMPUTE_BUDGET,
      SEQUENCE_LOCK_TIME_ONLY
    )
  )
  tx.inputs.push({
    previousOutpoint: commit.outpoint,
    signatureScript: toHex(commitSig),
    sequence: BigInt(registry.params.t_commit),
    computeBudget: COMMIT_COMPUTE_BUDGET,
    utxo: commitEntry(registry, commit, commitState),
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
function refundTx(
  registry: Registry,
  commit: CommitUtxo,
  commitment: Uint8Array,
  funderSpk: Uint8Array,
  coin: SpendableUtxo,
  fee: bigint
): Tx {
  if (fee < 0n || fee > BigInt(registry.params.refund_fee))
    throw new TxError(`a refund takes at most ${registry.params.refund_fee} sompi, not ${fee}`)
  const funder = bareFunder(funderSpk)
  if (coin.scriptPublicKey.toLowerCase() !== funder) throw new TxError('the coin of a refund pays from the funder')
  if (coin.covenantId) throw new TxError('the coin of a refund carries no covenant id')
  const state = stateOfCommitment(registry, commitment, funderSpk)
  const back = commit.amount + coin.amount - fee
  const sig = entrySigScript(registry.commitAbi, 'refund', [funderSpk, 1, 0], registry.commit.redeem(state))
  const tx = emptyTx()
  tx.inputs.push({
    previousOutpoint: commit.outpoint,
    signatureScript: toHex(sig),
    sequence: 0n,
    computeBudget: COMMIT_COMPUTE_BUDGET,
    utxo: commitEntry(registry, commit, state),
  })
  tx.inputs.push({
    previousOutpoint: coin.outpoint,
    signatureScript: '',
    sequence: 0n,
    computeBudget: FUNDING_COMPUTE_BUDGET,
    utxo: utxoEntryOf(coin),
  })
  tx.outputs.push({ value: back, scriptPublicKey: funder, scriptVersion: 0 })
  return tx
}

/**
 * The refund at the fee that its mass needs at `feerate`, at most `refund_fee`. The funder's coin
 * is input 1. A refund whose relay floor is over the cap is refused.
 */
export function refundAtFeerate(
  registry: Registry,
  commit: CommitUtxo,
  commitment: Uint8Array,
  funderSpk: Uint8Array,
  coin: SpendableUtxo,
  feerate: number,
  readyMass: bigint | null
): { tx: Tx; fee: bigint; mass: Masses } {
  const cap = BigInt(registry.params.refund_fee)
  const build = (fee: bigint) => refundTx(registry, commit, commitment, funderSpk, coin, fee)
  let fee = 0n
  let tx = build(fee)
  for (let pass = 0; pass < FEE_PASSES; pass++) {
    const need = requiredFee(measuredClone(tx, [1]), feerate, readyMass)
    const next = need < cap ? need : cap
    if (next <= fee) break
    fee = next
    tx = build(fee)
  }
  const mass = massesOf(measuredClone(tx, [1]))
  if (relayMinimumFee(mass.fee) > fee)
    throw new TxError(
      `this refund needs ${relayMinimumFee(mass.fee)} sompi to relay, over the ${cap} sompi a refund can pay`
    )
  return { tx, fee, mass }
}

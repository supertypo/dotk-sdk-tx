// The end of a registration: the exit merge, the one shape here that spends three registry UTXOs
// at once.
//
// A `release` kills the deed and merges the two gaps that flanked it into one. The transaction
// takes three seats, the predecessor gap at 0, the deed at 1 and the successor gap at 2, and
// writes a single widened gap. The covenant pins every position and the adjacency between them,
// which is why the seats here are literal and not derived from a caller's order.
//
// The owner's signature rides at seat 1 and nowhere else. Seats 0 and 2 consent by co-presence.

import { type Registry, equal, isFrontier, isSpenderType, toHex } from '@dotk/sdk'
import { entrySigScript } from './abi.js'
import { TxError } from './errors.js'
import { type Gap, gapInput, gapOutput } from './gap.js'
import { bytes32Of } from './hex.js'
import { SIG_LEN, stateBytes, type Deed } from './transfer.js'
import { emptyTx, type Tx, utxoEntryOf } from './tx.js'

/** The compute budgets the three seats declare, one per entrypoint the covenant runs. */
const MERGE_COMPUTE_BUDGET = 50
const RELEASE_COMPUTE_BUDGET = 100
const ABSORBED_COMPUTE_BUDGET = 50

/** The `witness` argument, which names a co-present input for a script-hash owner only. */
const NO_WITNESS = 0

const SIG_PLACEHOLDER = new Uint8Array(SIG_LEN)

/** A release, ready for funding: the transaction, and which input the owner signs. */
export interface ReleasePlan {
  base: Tx
  /** The seat the owner's signature goes in. Always the deed's, and always index 1. */
  ownerSigInputs: number[]
  /** What the exit frees: the deed's bond plus the gap value the merged gap does not need. */
  released: bigint
}

/**
 * The exit merge for a deed and its two flanking gaps.
 *
 * The covenant enforces the adjacency itself, so consensus refuses a wrong neighbor. That refusal
 * arrives after a wallet approved the transaction, so every test here runs first and names what
 * it compared.
 */
export function releaseIntent(registry: Registry, deed: Deed, pred: Gap, succ: Gap): ReleasePlan {
  const key = bytes32Of(deed.state.key, 'key')
  if (!equal(pred.state.hi, key) || !equal(succ.state.lo, key))
    throw new TxError("the gaps do not end and begin at this deed's key, so they are not the neighbors that merge")
  if (isFrontier(pred.state) || isFrontier(succ.state)) throw new TxError('a release never absorbs the frontier')
  if (!isSpenderType(deed.state.ownerType))
    throw new TxError(
      `a deed held under owner scheme ${deed.state.ownerType} is approved by a co-present input, which this version does not build`
    )
  if (deed.utxo.amount !== BigInt(registry.params.bond))
    throw new TxError(`a deed holds exactly ${registry.params.bond} sompi, this one holds ${deed.utxo.amount}`)
  if (deed.utxo.covenantId?.toLowerCase() !== registry.registryCovenantId)
    throw new TxError("that deed does not carry this registry's covenant id, so it belongs to another lineage")
  const current = stateBytes(deed.state)
  if (deed.utxo.scriptPublicKey.toLowerCase() !== toHex(registry.deed.scriptPublicKey(current)))
    throw new TxError('that UTXO does not pay to the deed this name and owner derive')
  const tx = emptyTx()
  tx.inputs.push(gapInput(registry, pred, 'merge', [], MERGE_COMPUTE_BUDGET))
  tx.inputs.push({
    previousOutpoint: deed.utxo.outpoint,
    signatureScript: toHex(
      entrySigScript(registry.deedAbi, 'release', [[SIG_PLACEHOLDER], NO_WITNESS], registry.deed.redeem(current))
    ),
    sequence: 0n,
    computeBudget: RELEASE_COMPUTE_BUDGET,
    utxo: utxoEntryOf(deed.utxo),
  })
  tx.inputs.push(gapInput(registry, succ, 'absorbed', [], ABSORBED_COMPUTE_BUDGET))
  tx.outputs.push(gapOutput(registry, { ...pred.state, hi: succ.state.hi }))
  return { base: tx, ownerSigInputs: [1], released: BigInt(registry.params.bond) + BigInt(registry.params.gap_value) }
}

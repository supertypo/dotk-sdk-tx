// A gap as a registration splits it and a release merges it.

import { type GapState, type Registry, encodeGapState, toHex } from '@dotk/sdk'
import { type Arg, entrySigScript } from './abi.js'
import { TxError } from './errors.js'
import type { SpendableUtxo } from './ports.js'
import { type TxInput, type TxOutput, utxoEntryOf } from './tx.js'

/** A gap as the node holds it, with the state its address hashes from. */
export interface Gap {
  state: GapState
  utxo: SpendableUtxo
}

/** The input that spends a gap through one entrypoint of its covenant. */
export function gapInput(
  registry: Registry,
  gap: Gap,
  entry: 'register' | 'merge' | 'absorbed',
  args: Arg[],
  computeBudget: number,
  sequence = 0n
): TxInput {
  if (gap.utxo.amount !== BigInt(registry.params.gap_value))
    throw new TxError(`a gap holds exactly ${registry.params.gap_value} sompi, this one holds ${gap.utxo.amount}`)
  if (gap.utxo.covenantId?.toLowerCase() !== registry.registryCovenantId)
    throw new TxError("that gap does not carry this registry's covenant id, so it belongs to another lineage")
  const state = encodeGapState(gap.state)
  if (gap.utxo.scriptPublicKey.toLowerCase() !== toHex(registry.gap.scriptPublicKey(state)))
    throw new TxError('that UTXO does not pay to the gap its state derives')
  return {
    previousOutpoint: gap.utxo.outpoint,
    signatureScript: toHex(entrySigScript(registry.gapAbi, entry, args, registry.gap.redeem(state))),
    sequence,
    computeBudget,
    utxo: utxoEntryOf(gap.utxo),
  }
}

export function gapOutput(registry: Registry, state: GapState): TxOutput {
  return {
    value: BigInt(registry.params.gap_value),
    scriptPublicKey: toHex(registry.gap.scriptPublicKey(encodeGapState(state))),
    scriptVersion: 0,
    covenant: { authorizingInput: 0, covenantId: registry.registryCovenantId },
  }
}

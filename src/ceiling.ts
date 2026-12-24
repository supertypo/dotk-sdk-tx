// The payer's limit. The registrar holds every plan to it before a wallet sees the plan.

import { CARD_VALUE, type Params, feeForName } from '@dotk/sdk'
import { MAX_FEE_SOMPI } from './assemble.js'
import { TxError } from './errors.js'
import type { Tx } from './tx.js'

export type Kind = 'commit' | 'register' | 'refund' | 'transfer' | 'release'

/** The most that a transaction of this kind takes from its payer beyond the network fee, in sompi. */
export function ceiling(params: Params, kind: Kind, name: string | null, card: boolean): bigint {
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
  kind: Kind,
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

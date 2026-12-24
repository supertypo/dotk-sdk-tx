import { describe, expect, it } from 'vitest'
import { ceiling, checkCeiling, withinCeiling } from '../src/ceiling.js'
import { emptyTx, type Tx } from '../src/tx.js'
import { coinOf, registry } from './replay.js'
import { vectors } from './vectors.js'

describe('the limit of what a payer pays', () => {
  it.each(vectors.ceiling)('$kind of $name, card $card', (c) => {
    expect(ceiling(registry.params, c.kind, c.name, c.card)).toBe(BigInt(c.ceiling))
  })

  it.each(vectors.ceilingCheck)('$why', (c) => {
    expect(withinCeiling(BigInt(c.paid), BigInt(c.back), BigInt(c.fee), BigInt(c.limit))).toBe(c.accepted)
  })

  const PAYER = `20${'11'.repeat(32)}ac`
  const OTHER = `20${'22'.repeat(32)}ac`
  const spent = (value: bigint, spk: string, covenantId?: string): Tx['inputs'][number] => {
    const { outpoint, ...utxo } = coinOf({ outpoint: ['00'.repeat(32), 0], spk, value })
    return {
      previousOutpoint: outpoint,
      signatureScript: '',
      sequence: 0n,
      computeBudget: 0,
      utxo: { ...utxo, covenantId },
    }
  }
  const paying = (inputs: Tx['inputs'], value: bigint, scriptPublicKey: string): Tx => ({
    ...emptyTx(),
    inputs,
    outputs: [{ value, scriptPublicKey, scriptVersion: 0 }],
  })

  it('refuses a funding coin of another account', () => {
    const tx = paying([spent(1_000n, PAYER), spent(1_000n, OTHER)], 1_990n, PAYER)
    expect(() => checkCeiling(tx, PAYER, 0n, 'release', [0])).not.toThrow()
    expect(() => checkCeiling(tx, PAYER, 0n, 'release', [0, 1])).toThrow(/another account/)
  })

  it('counts every input at the payer script, a covenant input included', () => {
    const tx = paying([spent(5_000n, PAYER, registry.registryCovenantId)], 4_990n, OTHER)
    expect(() => checkCeiling(tx, PAYER, 4_000n, 'release')).toThrow(/takes 5000 sompi/)
  })
})

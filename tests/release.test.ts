import type { GapState } from '@dotk/sdk'
import { describe, expect, it } from 'vitest'
import { assemble } from '../src/assemble.js'
import { InsufficientFundingError, TxError } from '../src/errors.js'
import type { Gap } from '../src/gap.js'
import { releaseIntent } from '../src/release.js'
import { caseOf, coinOf, deedOf, gapOf, registry } from './replay.js'

const c = caseOf('release')
const deed = deedOf(c.request.deed)
const pred = gapOf(c.request.pred)
const succ = gapOf(c.request.succ)

/** The covenant refuses each of these too, after a wallet approved the transaction. */
describe('what the exit merge refuses', () => {
  const utxo = (gap: Gap, over: Partial<Gap['utxo']>): Gap => ({ ...gap, utxo: { ...gap.utxo, ...over } })
  const state = (gap: Gap, over: Partial<GapState>): Gap => ({ ...gap, state: { ...gap.state, ...over } })
  const frontier = { count: 9, next: 8 }

  it.each([
    ['the gaps in the other order', deed, succ, pred, /neighbors that merge/],
    ['a predecessor that ends elsewhere', deed, state(pred, { hi: new Uint8Array(32) }), succ, /neighbors that merge/],
    ['a gap that still holds names to migrate', deed, state(pred, frontier), succ, /never absorbs the frontier/],
    ['a gap of another state than its UTXO', deed, pred, state(succ, { count: 7, next: 7 }), /its state derives/],
    ['a gap that holds another value', deed, utxo(pred, { amount: 1n }), succ, /a gap holds exactly/],
    ['a gap of another lineage', deed, pred, utxo(succ, { covenantId: 'ff'.repeat(32) }), /another lineage/],
    ['a deed that holds another value', { ...deed, utxo: { ...deed.utxo, amount: 1n } }, pred, succ, /a deed holds/],
    ['a deed of another lineage', { ...deed, utxo: { ...deed.utxo, covenantId: null } }, pred, succ, /another lineage/],
    ['a deed of another owner', { ...deed, state: { ...deed.state, ownerType: 0x85 } }, pred, succ, /does not pay/],
    ['a deed under a script hash', { ...deed, state: { ...deed.state, ownerType: 3 } }, pred, succ, /co-present/],
  ])('%s', (_, deed, pred, succ, words) => {
    expect(() => releaseIntent(registry, deed, pred, succ)).toThrow(TxError)
    expect(() => releaseIntent(registry, deed, pred, succ)).toThrow(words)
  })
})

/**
 * A release frees more than its fee, and still needs one signed funding input, because the
 * change output is bound by nothing else this package counts. That input can be any size.
 */
describe('a release from a wallet that cannot cover the fee', () => {
  const plan = releaseIntent(registry, deed, pred, succ)
  const tiny = coinOf({ outpoint: ['bb'.repeat(32), 1], spk: c.request.changeSpk, value: 1_000 })
  const options = { changeScriptPublicKey: c.request.changeSpk, feerate: c.feerate, requiredFunding: 0n }

  it('refuses an empty wallet, and says that any coin will do', () => {
    const e = (() => {
      try {
        assemble(plan.base, { ...options, funding: [] })
      } catch (e) {
        return e
      }
      return undefined
    })()
    expect(e).toBeInstanceOf(InsufficientFundingError)
    expect((e as InsufficientFundingError).have).toBe(0n)
    expect((e as Error).message).toMatch(/one signed funding input of any size/)
  })

  it('takes a coin smaller than the fee, since the value freed pays it', () => {
    const assembled = assemble(plan.base, { ...options, funding: [tiny] })
    expect(assembled.fundingInputs).toEqual([3])
    const totalIn = assembled.tx.inputs.reduce((n, i) => n + i.utxo.amount, 0n)
    const totalOut = assembled.tx.outputs.reduce((n, o) => n + o.value, 0n)
    expect(totalIn - totalOut).toBe(assembled.fee)
    expect(assembled.fee).toBeGreaterThan(tiny.amount)
    expect(assembled.tx.outputs[assembled.changeIndex]!.value).toBe(plan.released + tiny.amount - assembled.fee)
  })

  /** The seats pay the fee, so the wallet's part is one coin, whatever else it holds. */
  it.each([
    ['400 coins of 30 000 sompi', 400, 30_000n],
    ['2000 coins of 6 000 sompi', 2000, 6_000n],
    ['30 coins of 400 000 sompi', 30, 400_000n],
    ['20 coins of 900 000 sompi', 20, 900_000n],
    ['50 coins of 500 000 sompi', 50, 500_000n],
    ['3 coins of 10 KAS', 3, 1_000_000_000n],
  ])('pays the one-coin fee from a wallet of %s', (_what, count, amount) => {
    const funding = Array.from({ length: count }, (_, i) => ({
      ...tiny,
      outpoint: { transactionId: 'bb'.repeat(32), index: i },
      amount,
    }))
    const assembled = assemble(plan.base, { ...options, funding })
    expect(assembled.fundingInputs).toEqual([3])
    expect(assembled.fee).toBe(BigInt(c.fee))
    expect(assembled.tx.outputs[assembled.changeIndex]!.value).toBe(plan.released + amount - assembled.fee)
  })

  it('refuses a signed input that carries no signature placeholder, rather than counting it', () => {
    const unsigned = { ...plan.base, inputs: [...plan.base.inputs, { ...plan.base.inputs[0]!, signatureScript: '' }] }
    // Seat 0 is a gap that consents by presence and carries no placeholder. Seat 1 is the owner's.
    for (const signedInputs of [[0], [3], [1, 9], [-1], [1.5]]) {
      expect(() => assemble(unsigned, { ...options, funding: [], signedInputs })).toThrow(/signedInputs names input/)
    }
    expect(assemble(unsigned, { ...options, funding: [], signedInputs: [1] }).fundingInputs).toEqual([])
    // A script that is not hex is refused as this package's own error, never as a bare TypeError.
    const odd = { ...plan.base, inputs: [...plan.base.inputs, { ...plan.base.inputs[0]!, signatureScript: 'zz' }] }
    const e = (() => {
      try {
        assemble(odd, { ...options, funding: [], signedInputs: [3] })
      } catch (e) {
        return e
      }
      return undefined
    })()
    expect(e).toBeInstanceOf(TxError)
    expect((e as Error).message).toMatch(/signature script/)
  })

  it('needs no coin at all when an input the wallet signs is already there', () => {
    const assembled = assemble(plan.base, { ...options, funding: [], signedInputs: plan.ownerSigInputs })
    expect(assembled.fundingInputs).toEqual([])
    expect(assembled.tx.outputs[assembled.changeIndex]!.value).toBe(plan.released - assembled.fee)
  })
})

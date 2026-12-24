import { CARD_VALUE, OwnerType, type RecordValue, type Records, decodeRecords, fromHex, names, toHex } from '@dotk/sdk'
import { mergeRecords } from '../src/records.js'
import { describe, expect, it } from 'vitest'
import { DUST_SOMPI, MIN_OUTPUT_VALUE } from '../src/assemble.js'
import { assembleSweep, cardMint, withCards } from '../src/cards.js'
import { FeeCeilingError, InsufficientFundingError, MassCeilingError, TxError } from '../src/errors.js'
import { transferIntent } from '../src/transfer.js'
import { emptyTx } from '../src/tx.js'
import { requiredFee } from '../src/mass.js'
import { caseOf, deedOf, dotk, plainTransfer, rebuild, registry, sweepOf } from './replay.js'

/** The bytes of a transfer that carries cards are replayed from the corpus in `assembly.test.ts`. */
describe('a transfer carrying cards', () => {
  it('seats the sweeps after the deed and the mint at output 1', () => {
    const { tx, funding, owners } = rebuild(
      caseOf('transfer', ({ request }) => !!request.card && request.sweep.length === 1)
    )
    expect(owners).toEqual([0, 1])
    expect(funding).toEqual([2])
    // Rule 2 is an outpoint comparison, so the index the mint lands at is the whole claim.
    expect(tx.outputs.slice(0, 2).map((o) => o.value)).toEqual([BigInt(registry.params.bond), BigInt(CARD_VALUE)])
    expect(tx.outputs[1]!.covenant).toBeUndefined()
  })

  it('carries an opaque value through a mint byte for byte', () => {
    // {x: 42, url: "http://a/"} in the encoder's own form: the integer is a value this reader does
    // not recognise, and a mint built from the decoded set writes the same blob back.
    const blob = fromHex('a26178182a6375726c69687474703a2f2f612f')
    const mint = cardMint(fromHex('11'.repeat(32)), decodeRecords(blob), OwnerType.Pubkey, fromHex('22'.repeat(32)))
    expect(toHex(mint.blob)).toBe(toHex(blob))
  })

  it('carries no payload when it mints nothing', () => {
    expect(rebuild(caseOf('transfer', ({ request }) => !request.card)).tx.payload).toBe('')
  })
})

describe('what a card refuses', () => {
  const { request } = plainTransfer
  const deed = deedOf(request.deed)
  const { name, ownerType, owner } = deed.state
  const mint = (name: string) => cardMint(names.keyBytesOf(name), { url: 'x' }, ownerType, fromHex(owner))
  const transfer = (to: string, cards?: Parameters<typeof transferIntent>[5]) =>
    transferIntent(registry, registry.deedAbi, deed, ownerType, to, cards)

  it('a transfer to the same owner, when it carries no card', () => {
    expect(() => transfer(owner)).toThrow(`this transfer of ${dotk.display(name)} mints no card`)
    const plan = transfer(owner, { mint: mint(name), sweep: [] })
    expect(plan.base.outputs).toHaveLength(2)
    expect(plan.next).toEqual(deed.state)
  })

  it('a mint for another name', () => {
    expect(() => transfer(owner, { mint: mint('other'), sweep: [] })).toThrow(/for this name/)
  })

  /** Readers ignore a card on a transaction that changes the owner, so a sale or a gift mints none. */
  it('a mint in a transfer to another owner', () => {
    expect(() => transfer(request.newOwner, { mint: mint(name), sweep: [] })).toThrow(
      /only in a transfer that keeps the owner/
    )
  })

  it('a mint outside a transfer', () => {
    expect(() => withCards(emptyTx(), { mint: mint(name), sweep: [] })).toThrow(/transfer/)
  })

  /** Output 1 has to be free, and only a transfer's single continuation leaves it so. */
  it('a mint on a transaction that pins an output of its own beside the continuation', () => {
    const base = transfer(request.newOwner).base
    const two = { ...base, outputs: [...base.outputs, base.outputs[0]!] }
    expect(() => withCards(two, { mint: mint(name), sweep: [] })).toThrow(/output 1/)
  })

  /** A release spends three inputs and pins one output, so it passes an output count alone. */
  it('a mint on a transaction that spends more than the one deed input', () => {
    const base = transfer(request.newOwner).base
    const three = { ...base, inputs: [base.inputs[0]!, base.inputs[0]!, base.inputs[0]!] }
    expect(() => withCards(three, { mint: mint(name), sweep: [] })).toThrow(/spends one input/)
  })

  it('a mint for a covenant-id owner', () => {
    expect(() => cardMint(names.keyBytesOf(name), {}, OwnerType.CovenantId, fromHex(owner))).toThrow()
  })
})

/** The merge reads whatever a JS caller hands in, and a shape that is no record value is no match rather than a crash. */
describe('the merge under a JS caller', () => {
  it('reads a value that is not a record value as a mismatch', () => {
    const live = { url: { opaque: 'ab' } } as Records
    for (const given of [null, 'ab', {}, { opaque: 5 }, [], 42]) {
      const merged = mergeRecords({ url: given as unknown as RecordValue }, live)
      expect(merged.records['url']).toBe(given)
    }
    expect(mergeRecords({ url: { opaque: 'AB' } }, live).records['url']).toEqual({ opaque: 'AB' })
  })
})

describe('a standalone sweep', () => {
  const c = caseOf('transfer', ({ request }) => request.sweep.length > 0).request
  const sweep = () => sweepOf(c.sweep.slice(0, 1))

  it('pays exactly what its own transaction requires, at the floor and when blocks are full', () => {
    for (const rate of [0, 100, 777.77]) {
      const swept = assembleSweep(sweep(), c.changeSpk, rate)
      expect(swept.fee).toBe(requiredFee(swept.tx, rate))
      expect(requiredFee(swept.tx, rate)).toBeGreaterThan(swept.fee - 1n)
    }
  })

  it('pays the cards to the destination less the fee, signed by the cards alone', () => {
    const swept = assembleSweep(sweep(), c.changeSpk, 1)
    expect(swept.tx.inputs).toHaveLength(1)
    expect(swept.tx.inputs[0]!.previousOutpoint).toEqual(sweep()[0]!.outpoint)
    expect(swept.tx.outputs).toHaveLength(1)
    expect(swept.tx.outputs[0]!.value + swept.fee).toBe(BigInt(CARD_VALUE))
    expect(swept.fee).toBeGreaterThan(0n)
    // The one output is the destination, so nothing in a sweep is change.
    expect(swept.fundingInputs).toEqual([])
    expect(swept.changeIndex).toBe(-1)
    expect(swept.tx.payload).toBe('')
  })

  it('refuses nothing to sweep, a fee over the ceiling, and a card that cannot pay its own fee', () => {
    expect(() => assembleSweep([], c.changeSpk, 1)).toThrow(TxError)
    // The compute cap bounds a sweep as it bounds every transaction, so many cards refuse before signing.
    const many = Array.from({ length: 300 }, () => sweep()[0]!)
    expect(() => assembleSweep(many, c.changeSpk, 1)).toThrow(MassCeilingError)
    expect(() => assembleSweep(sweep(), c.changeSpk, 1e9)).toThrow(FeeCeilingError)
    expect(() => assembleSweep(sweep(), c.changeSpk, 1e5)).toThrow(InsufficientFundingError)
  })

  /** The floor is the protocol's: a fee that leaves the output between dust and 0.2 KAS is refused. */
  it('refuses a sweep whose output would fall under the floor every protocol output clears', () => {
    // The fee is linear in the feerate once it clears the relay minimum: one sompi per gram per unit.
    const perUnit = assembleSweep(sweep(), c.changeSpk, 1000).fee / 1000n
    const feerate = Math.ceil(Number(BigInt(CARD_VALUE) - MIN_OUTPUT_VALUE + DUST_SOMPI) / Number(perUnit))
    const fee = perUnit * BigInt(feerate)
    expect(fee).toBeGreaterThan(BigInt(CARD_VALUE) - MIN_OUTPUT_VALUE)
    expect(fee).toBeLessThan(BigInt(CARD_VALUE) - DUST_SOMPI)
    expect(() => assembleSweep(sweep(), c.changeSpk, feerate)).toThrow(InsufficientFundingError)
  })
})

import { InvalidNameError, OwnerType, concat, names, toHex } from '@dotk/sdk'
import { describe, expect, it } from 'vitest'
import { MAX_FEE_SOMPI, assemble } from '../src/assemble.js'
import { cardMint } from '../src/cards.js'
import { RegistrationNotOpenError, TxError } from '../src/errors.js'
import type { Gap } from '../src/gap.js'
import { commitIntent, refundAtFeerate, registerIntent, type Reveal } from '../src/register.js'
import { caseOf, coinOf, gapOf, registry, revealOf } from './replay.js'

const c = caseOf('register', ({ request }) => request.reveal.card === null).request
const open = BigInt(registry.params.open_daa)
const stake = BigInt(registry.params.commit_stake)
const commit = { outpoint: { transactionId: c.commit[0], index: c.commit[1] }, amount: stake }
const gap = gapOf(c.gap)
const sound = revealOf(c.reveal)
const commits = (over: Partial<Reveal> = {}, daa = open) => commitIntent(registry, { ...sound, ...over }, daa)
const registers = (over: Partial<Reveal> = {}, daa = open, at: Gap = gap, held = commit) =>
  registerIntent(registry, at, held, { ...sound, ...over }, daa)

/** The commitment binds all of this for good, so both halves refuse it before a stake is locked. */
describe('what a registration refuses on both halves', () => {
  const key = names.keyBytesOf(sound.name)
  const spender = Uint8Array.from(Buffer.from(sound.owner, 'hex'))
  const card = cardMint(key, { url: 'x' }, sound.ownerType, spender)
  const refused: [string, Partial<Reveal>, RegExp][] = [
    ['a covenant id as the owner', { ownerType: OwnerType.CovenantId }, /never mints a covenant-id owner/],
    ['a zero owner', { owner: '00'.repeat(32) }, /32 zero bytes/],
    ['an owner off the curve', { owner: 'ff'.repeat(32) }, /secp256k1/],
    ['a scheme that is none', { ownerType: 7 }, /names no owner scheme/],
    ['a zero salt', { salt: new Uint8Array(32) }, /the salt is 32 bytes and not zero/],
    ['a short salt', { salt: new Uint8Array(31).fill(1) }, /the salt is 32 bytes and not zero/],
    ['a funder script without its version', { funderSpk: sound.funderSpk.slice(2) }, /version 0/],
    ['a funder script too long to publish', { funderSpk: concat(Uint8Array.of(0, 0), new Uint8Array(74)) }, /too long/],
    [
      'a card that another account funds',
      { card, funderSpk: Uint8Array.of(0, 0, 0x51) },
      /only when the owner funds it/,
    ],
    ['a card for another name', { card, name: 'other' }, /for another name/],
    ['a card whose blob is another', { card: { ...card, blob: Uint8Array.of(0xa0) } }, /does not commit to its blob/],
    [
      'a card that another account sweeps',
      { card: cardMint(key, { url: 'x' }, sound.ownerType, names.keyBytesOf('x')) },
      /swept by another account/,
    ],
  ]

  it.each(refused)('%s', (_, over, words) => {
    for (const half of [commits, registers]) {
      expect(() => half(over)).toThrow(TxError)
      expect(() => half(over)).toThrow(words)
    }
  })

  it.each(['bad name!', '-a', 'a-', 'x'.repeat(33)])('%s as a name', (name) => {
    expect(() => commits({ name })).toThrow(InvalidNameError)
    expect(() => registers({ name })).toThrow(InvalidNameError)
  })

  it('a chain that did not reach open_daa', () => {
    expect(() => commits({}, open - 1n)).toThrow(RegistrationNotOpenError)
    expect(() => registers({}, open - 1n)).toThrow(RegistrationNotOpenError)
  })

  it('and takes a script hash as the owner', () => {
    expect(() => commits({ ownerType: OwnerType.ScriptHash, owner: '44'.repeat(32) })).not.toThrow()
  })
})

describe('what a register refuses beside that', () => {
  const at = (over: Partial<Gap['state']>): Gap => ({ ...gap, state: { ...gap.state, ...over } })
  const key = names.keyBytesOf(sound.name)

  it.each<[string, Gap, RegExp]>([
    ['a gap that begins at the key', at({ lo: key }), /does not cover/],
    ['a gap that ends at the key', at({ hi: key }), /does not cover/],
    ['a gap without a migration root', at({ root: new Uint8Array(32) }), /not open/],
    ['a gap that still holds names to migrate', at({ next: gap.state.count - 1 }), /not open/],
    ['a gap of another value', { ...gap, utxo: { ...gap.utxo, amount: gap.utxo.amount + 1n } }, /a gap holds exactly/],
    ['a gap of another lineage', { ...gap, utxo: { ...gap.utxo, covenantId: undefined } }, /another lineage/],
    ['a gap of another state than its UTXO', at({ count: 7, next: 7 }), /its state derives/],
  ])('%s', (_, gap, words) => {
    expect(() => registers({}, open, gap)).toThrow(words)
  })

  it('a commit that does not hold the stake', () => {
    expect(() => registers({}, open, gap, { ...commit, amount: stake - 1n })).toThrow(/a commit holds exactly/)
  })
})

describe('a commit in a full block', () => {
  /** A fee that drops after a second coin joins keeps that coin, so the passes settle on one set. */
  it('settles on two coins where one leaves change too small for its storage mass', () => {
    const spk = c.coins[0]!.spk
    const coin = (index: number, value: bigint) => coinOf({ outpoint: ['bb'.repeat(32), index], spk, value })
    const committed = assemble(commits().base, {
      funding: [coin(1, stake + 14_970_254n), coin(2, 500_000_000n)],
      changeScriptPublicKey: spk,
      feerate: 150,
      readyMass: 500_001n,
      requiredFunding: stake,
    })
    expect(committed.fundingInputs).toHaveLength(2)
  })
})

describe('a refund', () => {
  const spk = toHex(sound.funderSpk.slice(2))
  const cap = BigInt(registry.params.refund_fee)
  const coin = coinOf({ outpoint: ['bb'.repeat(32), 0], spk, value: 100_000_000 })
  const refunds = (over: { held?: typeof commit; coin?: typeof coin; feerate?: number } = {}) =>
    refundAtFeerate(
      registry,
      over.held ?? commit,
      new Uint8Array(32).fill(7),
      sound.funderSpk,
      over.coin ?? coin,
      over.feerate ?? 1,
      null
    )

  it('pays no more than refund_fee at any feerate, and returns the rest to the funder', () => {
    for (const feerate of [0, 1, 1e4, 1e9]) {
      const { tx, fee } = refunds({ feerate })
      expect(fee).toBeLessThanOrEqual(cap)
      expect(tx.outputs).toEqual([{ value: stake + coin.amount - fee, scriptPublicKey: spk, scriptVersion: 0 }])
    }
    expect(refunds({ feerate: 1e9 }).fee).toBe(cap)
    expect(cap).toBeLessThan(MAX_FEE_SOMPI)
  })

  it('refuses where the relay floor is over refund_fee, because no node carries it', () => {
    const tight = { ...registry, params: { ...registry.params, refund_fee: 1_000 } }
    expect(() => refundAtFeerate(tight, commit, new Uint8Array(32).fill(7), sound.funderSpk, coin, 1, null)).toThrow(
      /to relay, over the 1000 sompi/
    )
  })

  it('refuses a coin of another account, a covenant output, and a commit that does not hold the stake', () => {
    expect(() => refunds({ coin: { ...coin, scriptPublicKey: `20${'11'.repeat(32)}ac` } })).toThrow(
      /pays from the funder/
    )
    expect(() => refunds({ coin: { ...coin, covenantId: 'aa'.repeat(32) } })).toThrow(/carries no covenant id/)
    expect(() => refunds({ held: { ...commit, amount: stake + 1n } })).toThrow(/a commit holds exactly/)
  })
})

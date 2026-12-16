import {
  CARD_VALUE,
  Dotk,
  blake2b256,
  cardState,
  decodeGapStateV2,
  fromHex,
  recordsOf,
  toHex,
  type CardMint,
  type RegistryV2,
} from '@dotk/sdk'
import { describe, expect, it } from 'vitest'
import { encodeEntryArgs, entrySigScript, type Arg } from '../src/abi.js'
import { assemble, FUNDING_COMPUTE_BUDGET } from '../src/assemble.js'
import type { SpendableUtxo } from '../src/ports.js'
import { ecdsaSighash, schnorrSighash, transactionId } from '../src/sighash.js'
import { transferIntent, type Deed, type DeedState } from '../src/transfer.js'
import { toSafeJson, type Tx } from '../src/tx.js'
import {
  acceptMultisigSigScript,
  ceilingV2,
  checkCeiling,
  checkReveal,
  commitIntent,
  multisigBudget,
  multisigKeys,
  multisigSigLen,
  refundAtFeerate,
  registerIntent,
  releaseIntentV2,
  withinCeiling,
  type GapV2,
  type Reveal,
} from '../src/v2.js'
import { vectorsV2, type AssemblyV2 } from './vectors.js'

const dotk = new Dotk({ api: null, network: 'testnet-10' })
const registry: RegistryV2 = dotk.protocolV2!
const ID = registry.registryCovenantId

const utf8 = (s: string) => new TextEncoder().encode(s)

/** The ABI arguments of a corpus case, in the declared order of the entrypoint. */
function argsOf(entry: string, template: string, a: Record<string, string | number | null>): Arg[] {
  const prefix = registry.deed.prefix()
  const suffix = registry.deed.suffix()
  const hex = (k: string) => fromHex(a[k] as string)
  const num = (k: string) => a[k] as number
  if (template === 'gap' && entry === 'register')
    return [
      utf8(a['name'] as string),
      num('ownerType'),
      hex('owner'),
      hex('salt'),
      hex('funderSpk'),
      hex('cardHash'),
      num('commitIndex'),
      prefix,
      suffix,
    ]
  if (template === 'commit' && entry === 'register')
    return [
      utf8(a['name'] as string),
      num('ownerType'),
      hex('owner'),
      hex('funderSpk'),
      hex('cardHash'),
      hex('salt'),
      num('funderIndex'),
      prefix,
      suffix,
    ]
  if (template === 'commit' && entry === 'refund') return [hex('funderSpk'), num('funderIndex'), num('outputIndex')]
  const sigs = a['sig'] === null || a['sig'] === undefined ? [] : [hex('sig')]
  if (entry === 'transfer') return [num('newOwnerType'), hex('newOwner'), sigs, num('witness')]
  if (entry === 'release') return [sigs, num('witness')]
  return []
}

describe('the signature scripts of the new registry', () => {
  it.each(vectorsV2.sigScript)('$template $entry', (c) => {
    const template = c.template === 'gap' ? registry.gap : c.template === 'deed' ? registry.deed : registry.commit
    const abi = c.template === 'gap' ? registry.gapAbi : c.template === 'deed' ? registry.deedAbi : registry.commitAbi
    expect(abi.entries[c.entry]!.dispatch_tag).toBe(c.dispatchTag)
    const args = argsOf(c.entry, c.template, c.args)
    expect(toHex(entrySigScript(abi, c.entry, args, template.redeem(fromHex(c.state))))).toBe(c.sigScript)
    expect(c.sigScript.startsWith(toHex(encodeEntryArgs(abi, c.entry, args)))).toBe(true)
  })
})

const coinOf = (c: { outpoint: [string, number]; spk: string; value: number }): SpendableUtxo => ({
  outpoint: { transactionId: c.outpoint[0], index: c.outpoint[1] },
  amount: BigInt(c.value),
  scriptPublicKey: c.spk,
  scriptVersion: 0,
  blockDaaScore: 0n,
  isCoinbase: false,
})

const gapOf = (g: { outpoint: [string, number]; state: string }): GapV2 => {
  const state = decodeGapStateV2(fromHex(g.state))
  return {
    state,
    utxo: {
      ...coinOf({
        outpoint: g.outpoint,
        spk: toHex(registry.gap.scriptPublicKey(fromHex(g.state))),
        value: registry.params.gap_value,
      }),
      covenantId: ID,
    },
  }
}

const deedOf = (d: { outpoint: [string, number]; state: string }): Deed => {
  const bytes = fromHex(d.state)
  const name = new TextDecoder().decode(bytes.slice(71, 103)).replace(/\0+$/, '')
  const state: DeedState = {
    key: toHex(bytes.slice(3, 35)),
    ownerType: bytes[36]!,
    owner: toHex(bytes.slice(38, 70)),
    name,
  }
  return {
    state,
    utxo: {
      ...coinOf({
        outpoint: d.outpoint,
        spk: toHex(registry.deed.scriptPublicKey(bytes)),
        value: registry.params.bond,
      }),
      covenantId: ID,
    },
  }
}

const mintOf = (name: string, card: { blob: string; spenderType: number; spender: string }): CardMint => {
  const blob = fromHex(card.blob)
  return { state: cardState(fromHex(dotk.keyOf(name)), recordsOf(blob), card.spenderType, fromHex(card.spender)), blob }
}

/** The redeem script of a multisig coin, found among the corpus's own by the hash the coin pays to. */
function funderSigning(spk: string): { sigLen: number; budget: number } {
  if (!spk.startsWith('aa20')) return { sigLen: 66, budget: FUNDING_COMPUTE_BUDGET }
  const redeem = vectorsV2.multisigSigScript
    .map((m) => fromHex(m.redeem))
    .find((r) => `aa20${toHex(blake2b256(r))}87` === spk)
  if (!redeem) throw new Error(`no multisig redeem script of the corpus pays ${spk}`)
  return { sigLen: multisigSigLen(redeem), budget: multisigBudget(multisigKeys(redeem).keys.length) }
}

/**
 * The transaction of one corpus case, built the way the registrar builds it, with the inputs the
 * wallet signs as a funder and as an owner.
 */
function build(c: AssemblyV2): { tx: Tx; unsigned: number[]; owners: number[] } {
  const r = c.request
  const coins = (r.coins ?? []).map(coinOf)
  const signing = funderSigning(r.coins?.[0]?.spk ?? r.coin!.spk)
  expect(signing.sigLen).toBe(c.funderSigLen)
  const assembleOptions = (change: string) => ({
    funding: coins,
    changeScriptPublicKey: change,
    feerate: c.feerate,
    requiredFunding: 0n,
    fundingSigLen: signing.sigLen,
    fundingComputeBudget: signing.budget,
  })
  const reveal = (): Reveal => {
    const v = r.reveal!
    return {
      name: v.name,
      ownerType: v.ownerType,
      owner: v.owner,
      funderSpk: fromHex(v.funderSpk),
      salt: fromHex(v.salt),
      card: v.card ? mintOf(v.name, v.card) : null,
    }
  }
  switch (c.kind) {
    case 'commit':
      return signed(assemble(commitIntent(registry, reveal()).base, assembleOptions(r.changeSpk!)), [])
    case 'register': {
      const commit = {
        outpoint: { transactionId: r.commit![0], index: r.commit![1] },
        amount: BigInt(registry.params.commit_stake),
      }
      const plan = registerIntent(registry, gapOf(r.gap!), commit, reveal())
      return signed(assemble(plan.base, assembleOptions(r.reveal!.funderSpk.slice(4))), [])
    }
    case 'refund': {
      const commit = {
        outpoint: { transactionId: r.commit![0], index: r.commit![1] },
        amount: BigInt(registry.params.commit_stake),
      }
      const commitment = r.state!.slice(2, 66)
      const funderSpk = fromHex(r.funderSpk!)
      const { tx } = refundAtFeerate(registry, commit, commitment, funderSpk, coinOf(r.coin!), c.feerate, null, {
        sigLen: signing.sigLen,
        computeBudget: signing.budget,
      })
      return { tx, unsigned: [1], owners: [] }
    }
    case 'transfer': {
      const deed = deedOf(r.deed!)
      const sweep = (r.sweep ?? []).map((s) => {
        const b = fromHex(s.state)
        return {
          outpoint: { transactionId: s.outpoint[0], index: s.outpoint[1] },
          value: BigInt(s.value),
          state: cardState(b.slice(0, 32), b.slice(32, 64), b[64]!, b.slice(65)),
        }
      })
      const mint = r.card ? mintOf(deed.state.name, r.card) : undefined
      const plan = transferIntent(registry, registry.deedAbi, deed, r.newOwnerType!, r.newOwner!, { mint, sweep })
      const assembled = assemble(plan.base, { ...assembleOptions(r.changeSpk!), signedInputs: plan.cardInputs })
      return signed(assembled, [plan.ownerSigInput, ...plan.cardInputs])
    }
    case 'release': {
      const plan = releaseIntentV2(registry, deedOf(r.deed!), gapOf(r.pred!), gapOf(r.succ!))
      return signed(assemble(plan.base, assembleOptions(r.changeSpk!)), plan.ownerSigInputs)
    }
  }
}

const signed = (assembled: { tx: Tx; fundingInputs: number[] }, owners: number[]) => ({
  tx: assembled.tx,
  unsigned: assembled.fundingInputs,
  owners,
})

describe('the assembled transactions of the new registry', () => {
  it.each(vectorsV2.assembly.map((c, at) => ({ ...c, at })))('$at: $kind', (c) => {
    const { tx, unsigned, owners } = build(c)
    expect(unsigned).toEqual(c.unsignedInputs)
    expect(owners).toEqual(c.ownerInputs)
    const fee = tx.inputs.reduce((n, i) => n + i.utxo.amount, 0n) - tx.outputs.reduce((n, o) => n + o.value, 0n)
    expect(fee).toBe(BigInt(c.fee))
    expect(transactionId(tx)).toBe(c.txid)
    expect(JSON.parse(toSafeJson(tx))).toEqual(JSON.parse(c.safeJson))
    for (const s of c.sighashes) {
      expect(toHex(schnorrSighash(tx, s.input))).toBe(s.schnorr)
      expect(toHex(ecdsaSighash(tx, s.input))).toBe(s.ecdsa)
    }
  })
})

describe('the payer limit of the new registry', () => {
  it.each(vectorsV2.ceiling)('$kind of $name, card $card', (c) => {
    expect(ceilingV2(registry.params, c.kind, c.name, c.card)).toBe(BigInt(c.ceiling))
  })

  it.each(vectorsV2.ceilingCheck)('$why', (c) => {
    expect(withinCeiling(BigInt(c.paid), BigInt(c.back), BigInt(c.fee), BigInt(c.limit))).toBe(c.accepted)
  })

  const PAYER = '20' + '11'.repeat(32) + 'ac'
  const OTHER = '20' + '22'.repeat(32) + 'ac'
  const spent = (amount: bigint, spk: string, covenantId?: string): Tx['inputs'][number] => ({
    previousOutpoint: { transactionId: '00'.repeat(32), index: 0 },
    signatureScript: '',
    sequence: 0n,
    computeBudget: 0,
    utxo: { amount, scriptPublicKey: spk, scriptVersion: 0, blockDaaScore: 0n, isCoinbase: false, covenantId },
  })
  const paying = (inputs: Tx['inputs'], outputs: [bigint, string][]): Tx => ({
    version: 1,
    inputs,
    outputs: outputs.map(([value, scriptPublicKey]) => ({ value, scriptPublicKey, scriptVersion: 0 })),
    lockTime: 0n,
    subnetworkId: '00'.repeat(20),
    gas: 0n,
    payload: '',
  })

  it('refuses a funding coin of another account', () => {
    const tx = paying([spent(1_000n, PAYER), spent(1_000n, OTHER)], [[1_990n, PAYER]])
    expect(() => checkCeiling(tx, PAYER, 0n, 'release', [0])).not.toThrow()
    expect(() => checkCeiling(tx, PAYER, 0n, 'release', [0, 1])).toThrow(/another account/)
  })

  it('counts every input at the payer script, a covenant input included', () => {
    const tx = paying([spent(5_000n, PAYER, ID)], [[4_990n, OTHER]])
    expect(() => checkCeiling(tx, PAYER, 4_000n, 'release')).toThrow(/takes 5000 sompi/)
  })

  it('counts the card at its value', () => {
    expect(ceilingV2(registry.params, 'transfer', null, true)).toBe(BigInt(CARD_VALUE))
  })
})

describe('the reveal checks', () => {
  // x = 5 is not the x of a secp256k1 point, so no wallet signs for an owner under that key.
  it('refuses an owner that is no key on the curve', () => {
    const owner = '00'.repeat(31) + '05'
    const reveal: Reveal = {
      name: 'alice',
      ownerType: 0,
      owner,
      funderSpk: fromHex('0000' + '20' + owner + 'ac'),
      salt: fromHex('5a'.repeat(32)),
      card: null,
    }
    expect(() => checkReveal(reveal)).toThrow(/no key a wallet can sign for/)
    const generatorX = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
    expect(() => checkReveal({ ...reveal, owner: generatorX })).not.toThrow()
  })
})

describe('the signature script of a multisig funder', () => {
  it.each(vectorsV2.multisigSigScript)('$why', (c) => {
    const accept = () => acceptMultisigSigScript(fromHex(c.sigScript), fromHex(c.redeem))
    if (c.accepted) expect(accept()).toHaveLength(multisigKeys(fromHex(c.redeem)).m)
    else expect(accept).toThrow()
  })
})

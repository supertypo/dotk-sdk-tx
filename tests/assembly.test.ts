import { Dotk, OwnerType, SubnameError, fromHex, toHex } from '@dotk/sdk'
import { describe, expect, it } from 'vitest'
import {
  assemble,
  build,
  DUST_SOMPI,
  FOLD_CEILING_SOMPI,
  MAX_FEE_SOMPI,
  measuredClone,
  OVERPAY_CEILING_SOMPI,
} from '../src/assemble.js'
import { FeeCeilingError, InsufficientFundingError, MassCeilingError, TxError } from '../src/errors.js'

import type { SpendableUtxo } from '../src/ports.js'
import { toRpcTransaction } from '../src/adapters.js'
import { ecdsaSighash, schnorrSighash, transactionId } from '../src/sighash.js'
import { transferIntent, type Deed } from '../src/transfer.js'
import { frontierMass, fullBlockHeadroom, massesOf, relayMinimumFee, requiredFee } from '../src/mass.js'
import { emptyTx, toSafeJson, type Tx } from '../src/tx.js'
import { encodeRequest } from '../src/wrpc.js'
import { coinOf, deedOf, deedStateOf, dotk, plainTransfer, rebuild, registry } from './replay.js'
import { corpora } from './vectors.js'

/**
 * Every transaction this package builds, against the one that the reference implementation builds
 * for the same request: the fee and the masses under it, the bodies a wallet and a node parse, the
 * id, and the digest a signature over each input commits to. Each is wrong silently.
 */
describe.each(corpora)('the assembled transactions of %s', (network, corpus) => {
  const { protocol } = new Dotk({ api: null, network })

  it('has a case of every kind', () => {
    const kinds = new Set(corpus.assembly.map((c) => c.kind))
    expect([...kinds].sort()).toEqual(['commit', 'refund', 'register', 'release', 'transfer'])
  })

  it.each(corpus.assembly.map((c, at) => [`${at}: ${c.kind} at feerate ${c.feerate}`, c] as const))('%s', (_, c) => {
    const { tx, funding, owners } = rebuild(c, protocol)
    expect(funding).toEqual(c.unsignedInputs)
    expect(owners).toEqual(c.ownerInputs)
    expect(leftover(tx)).toBe(BigInt(c.fee))
    const mass = massesOf(measuredClone(tx, funding))
    expect([mass.size, mass.compute, mass.transient, mass.fee]).toEqual(
      [c.size, c.computeMass, c.transientMass, c.feeMass].map(BigInt)
    )
    expect(transactionId(tx)).toBe(c.txid)
    expect(JSON.parse(toSafeJson(tx))).toEqual(JSON.parse(c.safeJson))
    expect(JSON.parse(encodeRequest(1, 'submitTransaction', toRpcTransaction(tx))).params).toEqual(
      JSON.parse(c.rpcJson)
    )
    for (const { input, schnorr, ecdsa } of c.sighashes) {
      expect(toHex(schnorrSighash(tx, input))).toBe(schnorr)
      expect(toHex(ecdsaSighash(tx, input))).toBe(ecdsa)
    }
  })
})

/** What a transaction leaves to the miner. */
function leftover(tx: Tx): bigint {
  return tx.inputs.reduce((n, i) => n + i.utxo.amount, 0n) - tx.outputs.reduce((n, o) => n + o.value, 0n)
}

// The transfer that the suites below fund in other ways.
const { deed: seat, newOwnerType, newOwner, changeSpk } = plainTransfer.request
const fundingSpk = plainTransfer.request.coins[0]!.spk
const deed = deedOf(seat)
const base = () => transferIntent(registry, registry.deedAbi, deed, newOwnerType, newOwner).base
const coin = (value: bigint) => coinOf({ outpoint: ['bb'.repeat(32), 1], spk: fundingSpk, value })

/**
 * KIP-9 prices an output at 10^12 / value in storage mass. Change under the floor is not worth
 * an output, and change just above it can still overrun the cap beside the other outputs. Both
 * go to fee rather than refusing the transaction, and the fee stays under the ceiling.
 */
describe('change near the storage floor', () => {
  const at = (amount: bigint) =>
    assemble(base(), { funding: [coin(amount)], changeScriptPublicKey: changeSpk, feerate: 1, requiredFunding: 0n })
  it('folds change under the floor into the fee, and keeps change above it', () => {
    const wide = at(10_000_000_000n)
    expect(wide.changeIndex).toBeGreaterThanOrEqual(0)
    const folded = at(wide.fee + DUST_SOMPI - 1n)
    expect(folded.changeIndex).toBe(-1)
    expect(folded.fee).toBe(leftover(folded.tx))
    expect(folded.fee).toBeLessThanOrEqual(MAX_FEE_SOMPI)
    const kept = at(wide.fee + 10_000_000n)
    expect(kept.changeIndex).toBeGreaterThanOrEqual(0)
    expect(kept.tx.outputs[kept.changeIndex]!.value).toBe(10_000_000n)
    expect(kept.fee).toBe(wide.fee)
  })

  /** Past the fold's ceiling the transaction is refused, and another coin is the remedy, not a fee nobody asked for. */
  it('refuses rather than folds change past the ceiling', () => {
    const extra = { value: 2_500_000n, scriptPublicKey: changeSpk, scriptVersion: 0 }
    const withExtra = (amount: bigint) =>
      assemble(
        { ...base(), outputs: [...base().outputs, extra] },
        { funding: [coin(amount)], changeScriptPublicKey: changeSpk, feerate: 1, requiredFunding: 0n }
      )
    const wide = withExtra(10_000_000_000n)
    // Change at the ceiling still overruns storage beside the extra output and folds; just past
    // it, the same overrun is refused.
    expect(withExtra(extra.value + wide.fee + FOLD_CEILING_SOMPI).changeIndex).toBe(-1)
    expect(() => withExtra(extra.value + wide.fee + FOLD_CEILING_SOMPI + 500_000n)).toThrow(MassCeilingError)
  })

  it('refuses a change script that is not hex as a TxError', () => {
    expect(() =>
      assemble(base(), {
        funding: [coin(10_000_000_000n)],
        changeScriptPublicKey: 'zz',
        feerate: 1,
        requiredFunding: 0n,
      })
    ).toThrow(TxError)
  })

  it('refuses a change script that is not text, by the field name', () => {
    expect(() =>
      assemble(base(), {
        funding: [coin(10_000_000_000n)],
        changeScriptPublicKey: null as unknown as string,
        feerate: 1,
        requiredFunding: 0n,
      })
    ).toThrow(/changeScriptPublicKey must be a hex string/)
  })

  /**
   * Beside another small output, change at the floor itself overruns the storage cap, where the
   * same change beside the bare continuation does not. The fold reads the measurement, so it
   * folds this one and keeps that one.
   */
  it('folds change above the floor where keeping it would overrun storage mass', () => {
    const extra = { value: 50_000_000n, scriptPublicKey: changeSpk, scriptVersion: 0 }
    const withExtra = (amount: bigint) =>
      assemble(
        { ...base(), outputs: [...base().outputs, extra] },
        { funding: [coin(amount)], changeScriptPublicKey: changeSpk, feerate: 1, requiredFunding: 0n }
      )
    const wide = withExtra(10_000_000_000n)
    // The coin funds the extra output too, so the leftover is the change.
    const folded = withExtra(extra.value + wide.fee + DUST_SOMPI)
    expect(folded.changeIndex).toBe(-1)
    expect(folded.fee).toBe(leftover(folded.tx))
    expect(folded.tx.outputs).toHaveLength(base().outputs.length + 1)
    // The same change beside the bare continuation clears the cap and stays.
    const plain = at(at(10_000_000_000n).fee + DUST_SOMPI)
    expect(plain.changeIndex).toBeGreaterThanOrEqual(0)
    expect(plain.tx.outputs[plain.changeIndex]!.value).toBe(DUST_SOMPI)
  })

  it('refuses a change script that is not hex', () => {
    expect(() =>
      assemble(base(), {
        funding: [coin(10_000_000_000n)],
        changeScriptPublicKey: 'xyz',
        feerate: 1,
        requiredFunding: 0n,
      })
    ).toThrow(/change script/)
  })
})

describe('what assembly refuses', () => {
  const buildAtFee = (base: Parameters<typeof assemble>[0], fee: bigint) =>
    assemble(base, {
      funding: [coin(100_000_000_000n)],
      changeScriptPublicKey: changeSpk,
      feerate: Number(fee) / plainTransfer.feeMass,
      requiredFunding: 0n,
    })

  it('names a shortfall rather than building something unpayable', () => {
    expect(() =>
      assemble(base(), {
        funding: [coin(1000n)],
        changeScriptPublicKey: changeSpk,
        feerate: 1,
        requiredFunding: 0n,
      })
    ).toThrow(InsufficientFundingError)
  })

  it('will not build past the fee ceiling', () => {
    expect(() =>
      assemble(base(), {
        funding: [coin(100_000_000_000n)],
        changeScriptPublicKey: changeSpk,
        feerate: 1e9,
        requiredFunding: 0n,
      })
    ).toThrow(FeeCeilingError)
    expect(MAX_FEE_SOMPI).toBe(500_000_000n)
  })

  it('refuses a change output that no input would sign', () => {
    // Through `assemble` this is unreachable: selection refuses an empty funding set first,
    // and `InsufficientFundingError` extends `TxError`, so asserting through it would pass on
    // that refusal and leave the rule untested. The rule lives in `build`, and it is a backstop
    // for an intent that frees value, which this version does not build.
    const freeing = { ...base(), outputs: [{ ...base().outputs[0]!, value: 1n }] }
    expect(() =>
      build(freeing, [], { funding: [], changeScriptPublicKey: changeSpk, feerate: 1, requiredFunding: 0n }, 0n)
    ).toThrow(/no input signs/)
    expect(() =>
      assemble(base(), { funding: [], changeScriptPublicKey: changeSpk, feerate: 1, requiredFunding: 0n })
    ).toThrow(InsufficientFundingError)
  })

  it('drops change below dust into the fee rather than making an unspendable output', () => {
    // Fund it so the remainder after the fee lands under the dust floor. No change output is
    // built and the leftover pays the miner instead of sitting where nobody can spend it.
    const withChange = assemble(base(), {
      funding: [coin(100_000_000_000n)],
      changeScriptPublicKey: changeSpk,
      feerate: 1,
      requiredFunding: 0n,
    })
    const scrap = DUST_SOMPI / 4n
    const bare = assemble(base(), {
      funding: [coin(withChange.fee + scrap)], // the deed already funds its own continuation
      changeScriptPublicKey: changeSpk,
      feerate: 1,
      requiredFunding: 0n,
    })
    expect(bare.changeIndex).toBe(-1)
    expect(bare.tx.outputs).toHaveLength(1)
    const totalIn = bare.tx.inputs.reduce((n, i) => n + i.utxo.amount, 0n)
    const totalOut = bare.tx.outputs.reduce((n, o) => n + o.value, 0n)
    // The scrap is part of what leaves, so it is part of what the caller is told the fee is.
    expect(bare.fee).toBe(totalIn - totalOut)
    expect(bare.fee - withChange.fee).toBeLessThan(DUST_SOMPI)
  })

  /**
   * There is no exact fee anywhere in this band: adding the change output raises the fee enough
   * to make the change dust, and dropping it lowers the fee enough to bring the change back.
   * A loop hunting a fixed point leaves the whole band untransferable, and says so with a
   * message about the transaction rather than about the funding. The relay floor prices it, so the
   * fee is independent of the coin's size. Above the floor storage mass prices the fee, and the
   * coin's size moves it.
   */
  it('settles anywhere in the band where the leftover is worth less than dust', () => {
    const at = (funding: bigint) =>
      assemble(base(), {
        funding: [coin(funding)],
        changeScriptPublicKey: changeSpk,
        feerate: 0,
        requiredFunding: 0n,
      })
    const floor = at(100_000_000_000n).fee
    for (const over of [1n, 1_000n, 43_000n, DUST_SOMPI - 1n]) {
      const assembled = at(floor + over)
      expect(assembled.changeIndex).toBe(-1)
      expect(assembled.fee).toBe(floor + over)
    }
  })

  it('checks the fee ceiling on the first pass as well as on later ones', () => {
    // `build` refuses before the loop ever runs, which the loop's own check cannot cover.
    expect(() => buildAtFee(base(), MAX_FEE_SOMPI + 1n)).toThrow(FeeCeilingError)
  })
})

describe('what the transfer intent refuses before a wallet sees it', () => {
  const { name, ownerType, owner } = deed.state
  const good = () => deedOf(seat)
  const build = (deed: Deed, to = newOwner) => transferIntent(registry, registry.deedAbi, deed, newOwnerType, to)

  it('refuses a UTXO that does not pay to the deed this name and owner derive', () => {
    const deed = good()
    deed.utxo.scriptPublicKey = toHex(registry.deed.scriptPublicKey(fromHex(deedStateOf('other', ownerType, owner))))
    expect(() => build(deed)).toThrow(/does not pay to the deed/)
  })

  it('refuses a key that is not blake3 of the name', () => {
    const deed = good()
    deed.state = { ...deed.state, key: 'ab'.repeat(32) }
    expect(() => build(deed)).toThrow(/not blake3/)
  })

  it('refuses a UTXO carrying another covenant id, or none', () => {
    const other = good()
    other.utxo.covenantId = 'ff'.repeat(32)
    expect(() => build(other)).toThrow(/covenant id/)
    const bare = good()
    delete bare.utxo.covenantId
    expect(() => build(bare)).toThrow(/covenant id/)
  })

  it('refuses a deed holding anything but BOND', () => {
    const deed = good()
    deed.utxo.amount = BigInt(registry.params.bond) + 1n
    expect(() => build(deed)).toThrow(/holds exactly/)
  })

  it('refuses the registry’s own covenant id as the new owner', () => {
    expect(() => build(good(), registry.registryCovenantId)).toThrow(/covenant id/)
  })

  /**
   * The read client makes both of these tests, and this package refuses to build on either. A
   * caller branches on `TxError`, and the tag that names the fault rides on `cause`.
   */
  const refusedOwner = (owner: string, tag: string) => {
    expect(() => build(good(), owner)).toThrow(TxError)
    const failed = (() => {
      try {
        build(good(), owner)
      } catch (e) {
        return e as Error
      }
      return undefined
    })()
    expect(failed?.message).toMatch(/^the new owner is refused:/)
    expect(failed?.cause).toBeInstanceOf(SubnameError)
    expect((failed?.cause as SubnameError).tag).toBe(tag)
  }

  it('refuses an owner payload that is not a point on the curve', () => {
    expect(() => build(good(), 'ff'.repeat(32))).toThrow(/secp256k1/)
    refusedOwner('ff'.repeat(32), 'not-a-point')
  })

  /** The one payload every scheme refuses. No key answers for it, and no preimage hashes to it. */
  it('refuses the zero owner', () => {
    expect(() => build(good(), '00'.repeat(32))).toThrow(/32 zero bytes/)
    refusedOwner('00'.repeat(32), 'zero-payload')
  })

  it('refuses a transfer that moves no deed and touches no card', () => {
    expect(ownerType).toBe(newOwnerType)
    expect(() => build(good(), owner)).toThrow(`this transfer of ${dotk.display(name)} mints no card`)
  })
})

describe('destinations this package refuses', () => {
  const to = (ownerType: number, owner: string) => transferIntent(registry, registry.deedAbi, deed, ownerType, owner)

  it('refuses a script-hash owner, which nothing here could spend again', () => {
    // The covenant allows it as owner self-harm. It is not self-harm when a sender picks it
    // for someone else.
    expect(() => to(OwnerType.ScriptHash, '44'.repeat(32))).toThrow(/cannot be moved again/)
  })

  it('refuses a covenant-id owner for the same reason', () => {
    expect(() => to(OwnerType.CovenantId, '55'.repeat(32))).toThrow(/cannot be moved again/)
  })

  it('still accepts the key-owned schemes', () => {
    expect(() => to(newOwnerType, newOwner)).not.toThrow()
  })
})

describe('the fee rules', () => {
  const FULL = 500_001n
  const build = (value: bigint, feerate: number, readyMass?: bigint | null) =>
    assemble(base(), {
      funding: [coin(value)],
      changeScriptPublicKey: changeSpk,
      feerate,
      readyMass,
      requiredFunding: 0n,
    })
  const at = (feerate: number, readyMass?: bigint | null) => build(100_000_000_000n, feerate, readyMass)
  const measured = (a: ReturnType<typeof at>) => measuredClone(a.tx, a.fundingInputs)
  it('pays exactly the relay floor while blocks have room', () => {
    const a = at(700, 500_000n)
    expect(a.fee).toBe(relayMinimumFee(massesOf(measured(a)).fee))
  })

  it('pays the rate on the frontier mass when blocks are full, and one sompi less ranks below it', () => {
    const a = at(700, FULL)
    const mass = frontierMass(measured(a))!
    expect(mass).toBeGreaterThan(massesOf(measured(a)).fee)
    expect(a.fee).toBe(BigInt(Math.ceil(Number(mass) * 700)))
    expect(Number(a.fee - 1n) / Number(mass)).toBeLessThan(700)
  })

  it('pays the rate on the fee mass where the ready mass is unknown', () => {
    for (const unknown of [undefined, null]) {
      const a = at(700, unknown)
      expect(a.fee).toBe(BigInt(Math.ceil(Number(massesOf(measured(a)).fee) * 700)))
    }
    expect(at(100).fee).toBe(relayMinimumFee(massesOf(measured(at(100))).fee))
    const legacy = at(700).fee
    expect(requiredFee(measured(at(700)), 700, -1n)).toBe(legacy)
  })

  it('never pays more than the overpay ceiling above what its own transaction needs', () => {
    for (const [rate, ready] of [
      [100, FULL],
      [500, FULL],
      [1234.5, FULL],
      [500, null],
      [900, 0n],
    ] as const) {
      let built = 0
      for (let step = 0n; step < 300n; step++) {
        let a: ReturnType<typeof at>
        try {
          a = build(2_000_000n + step * 997_331n, rate, ready)
        } catch (e) {
          expect(e).toSatisfy(
            (x) => x instanceof InsufficientFundingError || x instanceof MassCeilingError || x instanceof TxError
          )
          continue
        }
        built++
        const need = requiredFee(measured(a), rate, ready)
        expect(a.fee).toBeGreaterThanOrEqual(need)
        expect(a.fee - need).toBeLessThanOrEqual(OVERPAY_CEILING_SOMPI)
      }
      expect(built).toBeGreaterThan(0)
    }
  })

  it('folds the change of a pass it cannot build, where that costs under the overpay ceiling', () => {
    const a = build(2_499_937n, 100, FULL)
    expect(a.changeIndex).toBe(-1)
    expect(a.fee).toBe(2_499_937n)
    expect(a.fee - requiredFee(measured(a), 100, FULL)).toBeLessThanOrEqual(OVERPAY_CEILING_SOMPI)
  })

  it('funds a registration with headroom priced on the rate only while blocks are full', () => {
    expect(fullBlockHeadroom(500, FULL)).toBe(175_000_000n)
    expect(fullBlockHeadroom(500, 500_000n)).toBe(0n)
    expect(fullBlockHeadroom(500, null)).toBe(0n)
    expect(fullBlockHeadroom(1e9, FULL)).toBe(MAX_FEE_SOMPI)
  })

  it('refuses a coin whose change cannot carry its own storage mass, rather than burn it', () => {
    expect(() => build(12_000_000n, 100, FULL)).toThrow(/cannot pay for its own storage mass/)
  })
})

describe('a feerate no node would report', () => {
  const tx = emptyTx()

  it('reads a negative or non-finite rate as zero and lets the relay minimum decide', () => {
    const floor = requiredFee(tx, 0)
    expect(requiredFee(tx, -5)).toBe(floor)
    expect(requiredFee(tx, Number.NaN)).toBe(floor)
    expect(requiredFee(tx, Number.POSITIVE_INFINITY)).toBe(floor)
  })

  it('refuses by the ceiling when the rate is large enough to overflow a double', () => {
    // Not a RangeError out of `BigInt`: the fee is what is wrong, and the ceiling says so.
    expect(() => requiredFee(tx, 1e308)).not.toThrow()
    expect(requiredFee(tx, 1e308)).toBeGreaterThan(MAX_FEE_SOMPI)
  })
})

describe('what a wallet is told when it cannot afford the transfer', () => {
  const at = (funding: SpendableUtxo[]) =>
    assemble(base(), { funding, changeScriptPublicKey: changeSpk, feerate: 1, requiredFunding: 0n })

  /**
   * The figure has to be the cost, not the dust threshold the first selection once targeted.
   * A wallet renders it as "top up by this much", and the user comes back and fails again.
   */
  it('names what the transfer costs, not the threshold selection starts from', () => {
    const affordable = at([coin(100_000_000_000n)])
    let named: bigint | undefined
    try {
      at([])
    } catch (e) {
      named = (e as InsufficientFundingError).need
    }
    // A floor rather than the exact cost: the seed measures one funding input and no change
    // output, so it lands just under. What matters is that it is the cost and not the dust
    // threshold.
    expect(named).toBeGreaterThan((affordable.fee * 9n) / 10n)
    expect(named).not.toBe(DUST_SOMPI)
  })
})

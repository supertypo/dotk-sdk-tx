// The corpus's requests, rebuilt through this package the way a `Registrar` builds them.

import { Dotk, cardState, encodeActiveDeedState, fromHex, names, recordsOf, toHex } from '@dotk/sdk'
import type { CardMint, GapState, Registry } from '@dotk/sdk'
import { assemble } from '../src/assemble.js'
import type { CardSweep } from '../src/cards.js'
import type { Gap } from '../src/gap.js'
import type { SpendableUtxo } from '../src/ports.js'
import { commitIntent, refundAtFeerate, registerIntent, type Reveal } from '../src/register.js'
import { releaseIntent } from '../src/release.js'
import { transferIntent, type Deed } from '../src/transfer.js'
import type { Tx } from '../src/tx.js'
import { vectors, type AssemblyCase, type RevealRow } from './vectors.js'

export const dotk = new Dotk({ api: null, network: vectors.manifest.network })
export const registry = dotk.protocol

export function coinOf(row: { outpoint: [string, number]; spk: string; value: number | bigint }): SpendableUtxo {
  return {
    outpoint: { transactionId: row.outpoint[0], index: row.outpoint[1] },
    amount: BigInt(row.value),
    scriptPublicKey: row.spk,
    scriptVersion: 0,
    blockDaaScore: 0n,
    isCoinbase: false,
  }
}

/** The state of a gap out of its encoding, one push per field. */
export function gapStateOf(bytes: Uint8Array): GapState {
  const int = (at: number) => Number(new DataView(bytes.buffer, bytes.byteOffset + at, 8).getBigUint64(0, true))
  return {
    lo: bytes.slice(1, 33),
    hi: bytes.slice(34, 66),
    root: bytes.slice(67, 99),
    count: int(100),
    next: int(109),
  }
}

export function gapOf(row: { outpoint: [string, number]; state: string }, r: Registry = registry): Gap {
  const spk = toHex(r.gap.scriptPublicKey(fromHex(row.state)))
  const utxo = coinOf({ outpoint: row.outpoint, spk, value: r.params.gap_value })
  return { state: gapStateOf(fromHex(row.state)), utxo: { ...utxo, covenantId: r.registryCovenantId } }
}

export function deedOf(row: { outpoint: [string, number]; state: string }, r: Registry = registry): Deed {
  const bytes = fromHex(row.state)
  const spk = toHex(r.deed.scriptPublicKey(bytes))
  return {
    state: {
      key: toHex(bytes.slice(3, 35)),
      ownerType: bytes[36]!,
      owner: toHex(bytes.slice(38, 70)),
      name: new TextDecoder().decode(bytes.slice(71, 103)).replace(/\0+$/, ''),
    },
    utxo: { ...coinOf({ outpoint: row.outpoint, spk, value: r.params.bond }), covenantId: r.registryCovenantId },
  }
}

/** The encoded state of a deed that a key holds. */
export function deedStateOf(name: string, ownerType: number, owner: string): string {
  return toHex(encodeActiveDeedState(names.keyBytesOf(name), ownerType, fromHex(owner), names.paddedName(name)))
}

function mintOf(name: string, row: { blob: string; spenderType: number; spender: string }): CardMint {
  const blob = fromHex(row.blob)
  return { state: cardState(names.keyBytesOf(name), recordsOf(blob), row.spenderType, fromHex(row.spender)), blob }
}

export function sweepOf(rows: { outpoint: [string, number]; state: string; value: number }[]): CardSweep[] {
  return rows.map((row) => {
    const b = fromHex(row.state)
    return {
      outpoint: { transactionId: row.outpoint[0], index: row.outpoint[1] },
      value: BigInt(row.value),
      state: cardState(b.slice(0, 32), b.slice(32, 64), b[64]!, b.slice(65)),
    }
  })
}

export function revealOf(row: RevealRow): Reveal {
  return {
    name: row.name,
    ownerType: row.ownerType,
    owner: row.owner,
    funderSpk: fromHex(row.funderSpk),
    salt: fromHex(row.salt),
    card: row.card && mintOf(row.name, row.card),
  }
}

/** The transaction of one corpus case, and the inputs that a wallet signs as a funder and as an owner. */
export function rebuild(c: AssemblyCase, r: Registry = registry): { tx: Tx; funding: number[]; owners: number[] } {
  const finish = (
    base: Tx,
    request: { coins: Parameters<typeof coinOf>[0][] },
    changeScriptPublicKey: string,
    owners: number[],
    signedInputs: number[] = []
  ) => {
    const { tx, fundingInputs } = assemble(base, {
      funding: request.coins.map(coinOf),
      changeScriptPublicKey,
      feerate: c.feerate,
      readyMass: c.readyMass === undefined ? undefined : BigInt(c.readyMass),
      requiredFunding: 0n,
      signedInputs,
    })
    return { tx, funding: fundingInputs, owners }
  }
  const open = BigInt(r.params.open_daa)
  const commitAt = ([transactionId, index]: [string, number]) => ({
    outpoint: { transactionId, index },
    amount: BigInt(r.params.commit_stake),
  })
  switch (c.kind) {
    case 'commit':
      return finish(commitIntent(r, revealOf(c.request.reveal), open).base, c.request, c.request.changeSpk, [])
    case 'register': {
      const { reveal, gap, commit } = c.request
      const { base } = registerIntent(r, gapOf(gap, r), commitAt(commit), revealOf(reveal), open)
      return finish(base, c.request, reveal.funderSpk.slice(4), [])
    }
    case 'refund': {
      const { state, funderSpk, commit, coin } = c.request
      const commitment = fromHex(state.slice(2, 66))
      const ready = c.readyMass === undefined ? null : BigInt(c.readyMass)
      const { tx } = refundAtFeerate(
        r,
        commitAt(commit),
        commitment,
        fromHex(funderSpk),
        coinOf(coin),
        c.feerate,
        ready
      )
      return { tx, funding: [1], owners: [] }
    }
    case 'transfer': {
      const { request } = c
      const deed = deedOf(request.deed, r)
      const mint = request.card ? mintOf(deed.state.name, request.card) : undefined
      const cards = { mint, sweep: sweepOf(request.sweep) }
      const plan = transferIntent(r, r.deedAbi, deed, request.newOwnerType, request.newOwner, cards)
      const owners = [plan.ownerSigInput, ...plan.cardInputs]
      return finish(plan.base, request, request.changeSpk, owners, plan.cardInputs)
    }
    case 'release': {
      const { request } = c
      const plan = releaseIntent(r, deedOf(request.deed, r), gapOf(request.pred, r), gapOf(request.succ, r))
      return finish(plan.base, request, request.changeSpk, plan.ownerSigInputs)
    }
  }
}

/** The first corpus case of one kind, for a suite that needs a sound transaction to start from. */
export function caseOf<K extends AssemblyCase['kind']>(
  kind: K,
  fits: (c: Extract<AssemblyCase, { kind: K }>) => boolean = () => true
): Extract<AssemblyCase, { kind: K }> {
  const found = vectors.assembly.find(
    (c): c is Extract<AssemblyCase, { kind: K }> =>
      c.kind === kind && fits(c as unknown as Extract<AssemblyCase, { kind: K }>)
  )
  if (!found) throw new Error(`the corpus assembles no such ${kind}`)
  return found
}

/** A transfer of a name from one key to another, with no card. */
export const plainTransfer = caseOf('transfer', ({ request }) => {
  const owner = deedOf(request.deed).state
  return !request.card && request.sweep.length === 0 && owner.owner !== request.newOwner
})

// The registrar across the switchover: which registry each build goes to at each DAA score, the
// node's proof that closes the latch, and the builds of the new registry wired end to end
// against a node and a wallet that exist only here.

import {
  CARD_VALUE,
  Dotk,
  KEY_MAX,
  OLD_STOP_DAA,
  OwnerType,
  SPLIT_STOP_DAA,
  Version,
  blake2b256,
  concat,
  encodeActiveDeedState,
  encodeAddress,
  encodeGapStateV2,
  fromHex,
  names,
  toHex,
  type GapOut,
  type GapStateV2,
  type RegistryV2,
} from '@dotk/sdk'
import { schnorr } from '@noble/curves/secp256k1.js'
import { describe, expect, it } from 'vitest'
import { txNodeOverWasm, txNodeOverWrpc, type TxWasmRpcClient } from '../src/adapters.js'
import { MAX_FEE_SOMPI } from '../src/assemble.js'
import { TxError } from '../src/errors.js'
import type { Account, SignRequest, Signer, SpendableUtxo, TxNode } from '../src/ports.js'
import { Registrar, scriptPublicKeyOf } from '../src/registrar.js'
import { Script } from '../src/script.js'
import { schnorrSighash, transactionId } from '../src/sighash.js'
import { SIGHASH_ALL, patchPlaceholder } from '../src/sign.js'
import { deedAddressOfState } from '../src/transfer.js'
import { toSafeJson, type Tx } from '../src/tx.js'
import { commitStateOf, revealCommitment, type Reveal } from '../src/v2.js'

const dotk = new Dotk({ api: null, network: 'testnet-10' })
const v2: RegistryV2 = dotk.protocolV2!
const old = dotk.protocol
const { cutoff_daa: CUTOFF, open_daa: OPEN, t_commit: T_COMMIT } = v2.params

const ownerKey = schnorr.utils.randomSecretKey()
const ownerPub = schnorr.getPublicKey(ownerKey)
const address = encodeAddress('kaspatest', Version.PubKey, ownerPub)
const account: Account = { address, ownerType: OwnerType.Pubkey, owner: toHex(ownerPub) }
const recipient = encodeAddress('kaspatest', Version.PubKey, schnorr.getPublicKey(schnorr.utils.randomSecretKey()))
const spk = toHex(scriptPublicKeyOf(address, dotk))
const NAME = 'kaspa'
const KEY = names.keyBytesOf(NAME)

const ROOT = new Uint8Array(32).fill(9)
const TOP: GapStateV2 = { lo: new Uint8Array(32), hi: KEY_MAX, root: ROOT, count: 3, next: 3 }
/** The new registry's genesis gap, which `setRoot` spends after the cutoff. */
const GENESIS: GapStateV2 = { lo: new Uint8Array(32), hi: KEY_MAX, root: new Uint8Array(32), count: 0, next: 0 }
const outOf = (g: GapStateV2): GapOut => ({
  lo: toHex(g.lo),
  hi: toHex(g.hi),
  root: toHex(g.root),
  count: g.count,
  next: g.next,
})

const utxo = (at: Partial<SpendableUtxo> & Pick<SpendableUtxo, 'amount' | 'scriptPublicKey'>): SpendableUtxo => ({
  outpoint: { transactionId: 'dd'.repeat(32), index: 0 },
  scriptVersion: 0,
  blockDaaScore: 0n,
  isCoinbase: false,
  ...at,
})

const coin = (amount = 100_000_000_000n, tx = 'bb'): SpendableUtxo =>
  utxo({ outpoint: { transactionId: tx.repeat(32), index: 1 }, amount, scriptPublicKey: spk })

/** A node that holds what a test places at each address and reports a DAA score it can move. */
class FakeNode implements TxNode {
  readonly at = new Map<string, SpendableUtxo[]>()
  readonly submitted: Tx[] = []
  daa: number
  synced = true
  onSubmit: (tx: Tx) => void = () => undefined
  constructor(daa: number) {
    this.daa = daa
    this.at.set(address, [coin()])
  }
  put(address: string, u: SpendableUtxo): void {
    this.at.set(address, [...(this.at.get(address) ?? []), u])
  }
  gap(state: GapStateV2, tx = 'ee'): void {
    const bytes = encodeGapStateV2(state)
    this.put(
      v2.gap.address(dotk.prefix, bytes).text,
      utxo({
        outpoint: { transactionId: tx.repeat(32), index: 0 },
        amount: BigInt(v2.params.gap_value),
        scriptPublicKey: toHex(v2.gap.scriptPublicKey(bytes)),
        covenantId: v2.registryCovenantId,
      })
    )
  }
  async utxosOf(address: string): Promise<SpendableUtxo[]> {
    return this.at.get(address) ?? []
  }
  async feerate(): Promise<number> {
    return 1
  }
  async daaScore(): Promise<bigint> {
    return BigInt(this.daa)
  }
  async isSynced(): Promise<boolean> {
    return this.synced
  }
  async submit(tx: Tx): Promise<string> {
    this.submitted.push(tx)
    this.onSubmit(tx)
    return transactionId(tx)
  }
}

/** A wallet that signs every transaction a test registered with it, by its safe JSON. */
class MapSigner implements Signer {
  readonly txs = new Map<string, Tx>()
  sign = async (request: SignRequest): Promise<string> => {
    const tx = this.txs.get(request.txJson)
    if (!tx) throw new Error('the wallet was asked to sign a transaction the test did not plan')
    const owners = new Set(request.ownerSigInputs)
    const funding = new Set(request.fundingInputs)
    return JSON.stringify({
      inputs: tx.inputs.map((input, i) => {
        if (!owners.has(i) && !funding.has(i)) return { signatureScript: input.signatureScript }
        const sig = Uint8Array.of(...schnorr.sign(schnorrSighash(tx, i), ownerKey), SIGHASH_ALL)
        const script = owners.has(i)
          ? patchPlaceholder(fromHex(input.signatureScript), sig)
          : Uint8Array.of(0x41, ...sig)
        return { signatureScript: toHex(script) }
      }),
    })
  }
  supportsOwnerScheme(ownerType: number): boolean {
    return ownerType === OwnerType.Pubkey
  }
  learn(...txs: Tx[]): void {
    for (const tx of txs) this.txs.set(toSafeJson(tx), tx)
  }
}

function setup(daa: number, signer: Signer = new MapSigner(), who: Account = account) {
  const node = new FakeNode(daa)
  return { node, registrar: new Registrar({ dotk, node, signer, account: who }), signer }
}

/** What the API's `/health` answers, which a test moves. Null leaves the API unreachable. */
interface FakeApi {
  health: Record<string, unknown> | null
}

/** A client whose API serves `/health` from `api`, and answers for the old registry elsewhere. */
function dotkOver(api: FakeApi): Dotk {
  const fetchFn: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (!api.health) throw new TypeError('fetch failed')
    if (url.endsWith('/health')) return Response.json(api.health, { status: api.health['healthy'] ? 200 : 503 })
    if (url.includes('/keys/')) return Response.json({ registryCovenantId: old.registryCovenantId })
    if (url.endsWith('/cards')) return Response.json({ cards: [], registryCovenantId: old.registryCovenantId })
    return Response.json({ error: 'not found', code: 'not_found' }, { status: 404 })
  }
  return new Dotk({ api: 'http://x', fetch: fetchFn, network: 'testnet-10' })
}

/**
 * A setup on the old registry where every source agrees with the node: the node is synced and
 * holds the genesis gap, and the API is caught up at the node's DAA score.
 */
function oldSetup(daa: number) {
  const node = new FakeNode(daa)
  node.gap(GENESIS, 'e0')
  const api: FakeApi = {
    health: {
      healthy: true,
      caughtUp: true,
      tipDistance: 0,
      netBps: 10,
      active: 0,
      pending: 0,
      ownerUnknown: 0,
      network: 'testnet-10',
      registryCovenantId: old.registryCovenantId,
      lastBlock: { hash: 'ab'.repeat(32), blueScore: daa, daaScore: daa, timestamp: 0 },
    },
  }
  const registrar = new Registrar({ dotk: dotkOver(api), node, signer: new MapSigner(), account })
  return { node, api, registrar }
}

/** A setup whose registrar saw the node prove the switchover. */
async function switchedOver(daa = OPEN + 10) {
  const s = setup(daa)
  s.node.gap(TOP)
  expect(await s.registrar.proveSwitchover({ top: outOf(TOP) })).toBe(true)
  return s
}

function v2Deed(node: FakeNode, name = NAME): void {
  const state = encodeActiveDeedState(names.keyBytesOf(name), OwnerType.Pubkey, ownerPub, names.paddedName(name))
  node.put(
    deedAddressOfState(v2, {
      key: toHex(names.keyBytesOf(name)),
      ownerType: OwnerType.Pubkey,
      owner: account.owner,
      name,
    }),
    utxo({
      outpoint: { transactionId: 'aa'.repeat(32), index: 0 },
      amount: BigInt(v2.params.bond),
      scriptPublicKey: toHex(v2.deed.scriptPublicKey(state)),
      covenantId: v2.registryCovenantId,
    })
  )
}

function oldDeed(node: FakeNode): void {
  const state = encodeActiveDeedState(KEY, OwnerType.Pubkey, ownerPub, names.paddedName(NAME))
  node.put(
    deedAddressOfState(old, { key: toHex(KEY), ownerType: OwnerType.Pubkey, owner: account.owner, name: NAME }),
    utxo({
      outpoint: { transactionId: 'aa'.repeat(32), index: 0 },
      amount: BigInt(old.params.bond),
      scriptPublicKey: toHex(old.deed.scriptPublicKey(state)),
      covenantId: old.registryCovenantId,
    })
  )
}

describe('the phase of a registrar', () => {
  it('is the old registry with no node call on a network with one registry', async () => {
    const node = new FakeNode(0)
    const lone = new Dotk({ api: null, network: 'testnet-10', genesisV2: null })
    const blind: TxNode = {
      utxosOf: (a) => node.utxosOf(a),
      feerate: () => node.feerate(),
      submit: (t) => node.submit(t),
    }
    const r = new Registrar({ dotk: lone, node: blind, signer: new MapSigner(), account })
    expect((await r.phase()).era).toBe('old')
  })

  it('refuses to place a build without the node DAA score', async () => {
    const node = new FakeNode(0)
    const blind: TxNode = {
      utxosOf: (a) => node.utxosOf(a),
      feerate: () => node.feerate(),
      submit: (t) => node.submit(t),
    }
    const r = new Registrar({ dotk, node: blind, signer: new MapSigner(), account })
    await expect(r.planTransfer(NAME, recipient)).rejects.toThrow(/no virtual DAA score/)
  })

  it.each([
    [CUTOFF - SPLIT_STOP_DAA - 1, 'old', true, true],
    [CUTOFF - SPLIT_STOP_DAA, 'old', false, true],
    [CUTOFF - OLD_STOP_DAA - 1, 'old', false, true],
    [CUTOFF - OLD_STOP_DAA, 'frozen', false, false],
    [OPEN + 1, 'frozen', false, false],
  ])('at DAA %i is %s', async (daa, era, splitOpen, oldOpen) => {
    const { registrar } = oldSetup(daa)
    expect(await registrar.phase()).toMatchObject({ era, splitOpen, oldOpen, virtualDaa: daa, switched: false })
  })
})

describe('the switchover proof', () => {
  it('needs the node to hold the top gap under the new registry', async () => {
    const { registrar, node } = setup(OPEN)
    expect(await registrar.proveSwitchover({ top: outOf(TOP) })).toBe(false)
    node.gap(TOP)
    expect(await registrar.proveSwitchover({ top: outOf(TOP) })).toBe(true)
    expect(await registrar.phase()).toMatchObject({ era: 'new', switched: true })
  })

  it('refuses a state that fails the rule, though the node holds it', async () => {
    const early = setup(OPEN - 1)
    early.node.gap(TOP)
    expect(await early.registrar.proveSwitchover({ top: outOf(TOP) })).toBe(false)
    const unmigrated = { ...TOP, next: 2 }
    const behind = setup(OPEN)
    behind.node.gap(unmigrated)
    expect(await behind.registrar.proveSwitchover({ top: outOf(unmigrated) })).toBe(false)
  })

  // Anyone can pay to the top gap's address, so a coin there proves nothing and blocks nothing.
  it('ignores what is not the gap at the top gap address', async () => {
    const { registrar, node } = setup(OPEN)
    const bytes = encodeGapStateV2(TOP)
    const at = v2.gap.address(dotk.prefix, bytes).text
    const spk = toHex(v2.gap.scriptPublicKey(bytes))
    const gapValue = BigInt(v2.params.gap_value)
    node.put(at, utxo({ amount: gapValue + 1n, scriptPublicKey: spk, covenantId: v2.registryCovenantId }))
    node.put(at, utxo({ amount: gapValue, scriptPublicKey: spk, covenantId: 'ff'.repeat(32) }))
    node.put(at, utxo({ amount: gapValue, scriptPublicKey: spk }))
    expect(await registrar.proveSwitchover({ top: outOf(TOP) })).toBe(false)
    node.gap(TOP)
    expect(await registrar.proveSwitchover({ top: outOf(TOP) })).toBe(true)
  })

  it('refuses an answer about another address', async () => {
    const { registrar, node } = setup(OPEN)
    const at = v2.gap.address(dotk.prefix, encodeGapStateV2(TOP)).text
    node.put(
      at,
      utxo({
        amount: BigInt(v2.params.gap_value),
        scriptPublicKey: '20' + '00'.repeat(32) + 'ac',
        covenantId: v2.registryCovenantId,
      })
    )
    await expect(registrar.proveSwitchover({ top: outOf(TOP) })).rejects.toThrow(/another address/)
  })

  it('keeps the latch once the node proved it', async () => {
    const { registrar, node } = await switchedOver()
    node.at.clear()
    node.daa = 0
    expect((await registrar.phase()).era).toBe('new')
  })
})

describe('the old registry near its cutoff', () => {
  it('refuses a new registration from SPLIT_STOP_DAA before the cutoff', async () => {
    const { registrar } = oldSetup(CUTOFF - SPLIT_STOP_DAA)
    await expect(registrar.planRegistration(NAME)).rejects.toThrow(/takes no new registration/)
  })

  it('still transfers until OLD_STOP_DAA before the cutoff, and refuses from there', async () => {
    const open = oldSetup(CUTOFF - OLD_STOP_DAA - 1)
    oldDeed(open.node)
    const plan = await open.registrar.planTransfer(NAME, recipient)
    expect(plan.fromDeed).toBe(
      deedAddressOfState(old, { key: toHex(KEY), ownerType: OwnerType.Pubkey, owner: account.owner, name: NAME })
    )
    const frozen = setup(CUTOFF - OLD_STOP_DAA)
    oldDeed(frozen.node)
    await expect(frozen.registrar.planTransfer(NAME, recipient)).rejects.toThrow(/takes no transfer this close/)
    await expect(frozen.registrar.planRecords(NAME, { url: 'x' })).rejects.toThrow(TxError)
    await expect(frozen.registrar.planActivate(NAME)).rejects.toThrow(/takes no activation/)
    await expect(frozen.registrar.planRelease(NAME)).rejects.toThrow(/takes no release/)
  })
})

/**
 * A node that lags or lies reports a DAA score before the stop. Every other source of the chain
 * position can close the old registry, and a source that cannot answer refuses the build.
 */
describe('the sources that close the old registry', () => {
  const EARLY = CUTOFF - SPLIT_STOP_DAA - 1_000
  const lastBlock = (daaScore: number) => ({ hash: 'ab'.repeat(32), blueScore: daaScore, daaScore, timestamp: 0 })

  it('builds on the old registry while every source places the chain before the stop', async () => {
    const { registrar, node } = oldSetup(EARLY)
    oldDeed(node)
    expect(await registrar.phase()).toMatchObject({ era: 'old', splitOpen: true, oldOpen: true })
    await expect(registrar.planTransfer(NAME, recipient)).resolves.toBeDefined()
  })

  it('takes the later phase of a lagging node and a caught-up API', async () => {
    const split = oldSetup(EARLY)
    split.api.health!['lastBlock'] = lastBlock(CUTOFF - SPLIT_STOP_DAA)
    expect(await split.registrar.phase()).toMatchObject({ era: 'old', splitOpen: false, oldOpen: true })
    await expect(split.registrar.planRegistration(NAME)).rejects.toThrow(/takes no new registration/)

    const frozen = oldSetup(EARLY)
    frozen.api.health!['lastBlock'] = lastBlock(CUTOFF - OLD_STOP_DAA)
    oldDeed(frozen.node)
    expect(await frozen.registrar.phase()).toMatchObject({ era: 'frozen', splitOpen: false, oldOpen: false })
    await expect(frozen.registrar.planTransfer(NAME, recipient)).rejects.toThrow(/takes no transfer this close/)
    await expect(frozen.registrar.planRelease(NAME)).rejects.toThrow(/takes no release/)
    await expect(frozen.registrar.planActivate(NAME)).rejects.toThrow(/takes no activation/)
  })

  it('refuses while the node is not synced', async () => {
    const { registrar, node } = oldSetup(EARLY)
    node.synced = false
    oldDeed(node)
    await expect(registrar.planTransfer(NAME, recipient)).rejects.toThrow(/not synced/)
  })

  it('refuses a node that cannot report whether it is synced', async () => {
    const { node } = oldSetup(EARLY)
    const blind: TxNode = {
      utxosOf: (a) => node.utxosOf(a),
      feerate: () => node.feerate(),
      daaScore: () => node.daaScore(),
      submit: (t) => node.submit(t),
    }
    const r = new Registrar({ dotk: dotkOver({ health: null }), node: blind, signer: new MapSigner(), account })
    await expect(r.planTransfer(NAME, recipient)).rejects.toThrow(/cannot report whether it is synced/)
  })

  it('closes once the node shows the genesis gap of the new registry with a root', async () => {
    const node = new FakeNode(EARLY)
    node.gap({ ...GENESIS, root: ROOT, count: 3 }, 'e0')
    oldDeed(node)
    const { api } = oldSetup(EARLY)
    const registrar = new Registrar({ dotk: dotkOver(api), node, signer: new MapSigner(), account })
    expect(await registrar.phase()).toMatchObject({ era: 'frozen', oldOpen: false })
    await expect(registrar.planTransfer(NAME, recipient)).rejects.toThrow(/takes no transfer this close/)
  })

  it.each([
    ['on chain', { chainRoot: 'ab'.repeat(32) }],
    ['in its own list', { listRoot: 'ab'.repeat(32) }],
  ])('closes once the API reports a migration root %s', async (_, successor) => {
    const { registrar, api } = oldSetup(EARLY)
    api.health!['successor'] = { registryCovenantId: v2.registryCovenantId, current: false, ...successor }
    expect(await registrar.phase()).toMatchObject({ era: 'frozen', oldOpen: false })
  })

  it('stays open on a zero root, which the genesis gap carries before the cutoff', async () => {
    const { registrar, api } = oldSetup(EARLY)
    api.health!['successor'] = { registryCovenantId: v2.registryCovenantId, chainRoot: '00'.repeat(32) }
    expect((await registrar.phase()).era).toBe('old')
  })

  it('refuses while the API is unreachable', async () => {
    const { registrar, api, node } = oldSetup(EARLY)
    api.health = null
    oldDeed(node)
    await expect(registrar.planTransfer(NAME, recipient)).rejects.toThrow(/failed to reach the API/)
  })

  it('refuses while the API is behind the chain or on another network', async () => {
    const behind = oldSetup(EARLY)
    behind.api.health!['caughtUp'] = false
    await expect(behind.registrar.phase()).rejects.toThrow(/not caught up/)
    const elsewhere = oldSetup(EARLY)
    elsewhere.api.health!['network'] = 'mainnet'
    await expect(elsewhere.registrar.phase()).rejects.toThrow(/the API is on mainnet/)
  })

  it('refuses without an API', async () => {
    const { registrar, node } = setup(EARLY)
    node.gap(GENESIS, 'e0')
    await expect(registrar.phase()).rejects.toThrow(/needs `api`/)
  })

  it('leaves the commit refund to every source being away', async () => {
    const { node } = oldSetup(EARLY)
    node.synced = false
    holdCommit(node, revealOf())
    const r = new Registrar({ dotk: dotkOver({ health: null }), node, signer: new MapSigner(), account })
    const plan = await r.planCommitRefund({ commitment: toHex(revealCommitment(revealOf())) })
    expect(plan.returned).toBe(BigInt(v2.params.commit_stake) - plan.fee)
  })
})

/** The commit a reveal of this account locks, held at its address. */
function holdCommit(node: FakeNode, reveal: Reveal, blockDaaScore = 0n, txid = 'cc'.repeat(32)): void {
  const state = commitStateOf(v2, reveal)
  node.put(
    v2.commit.address(dotk.prefix, state).text,
    utxo({
      outpoint: { transactionId: txid, index: 0 },
      amount: BigInt(v2.params.commit_stake),
      scriptPublicKey: toHex(v2.commit.scriptPublicKey(state)),
      blockDaaScore,
    })
  )
}

const SALT = '42'.repeat(32)
const revealOf = (): Reveal => ({
  name: NAME,
  ownerType: OwnerType.Pubkey,
  owner: account.owner,
  funderSpk: fromHex('0000' + spk),
  salt: fromHex(SALT),
  card: null,
})

describe('a registration on the new registry', () => {
  it('refuses a wallet that cannot authorize the deed it would mint', async () => {
    const signer = new MapSigner()
    signer.supportsOwnerScheme = () => false
    const { registrar, node } = setup(OPEN + 10, signer)
    node.gap(TOP)
    expect(await registrar.proveSwitchover({ top: outOf(TOP) })).toBe(true)
    await expect(registrar.planRegistration(NAME, { covering: outOf(TOP) })).rejects.toThrow(/cannot authorize/)
  })

  it('commits, and registers on the commit change', async () => {
    const { registrar } = await switchedOver()
    const plan = await registrar.planRegistration(NAME, { covering: outOf(TOP), salt: SALT })
    expect(plan.salt).toBe(SALT)
    const commit = plan.commit.assembled.tx
    const register = plan.reveal.assembled.tx
    const state = commitStateOf(v2, revealOf())
    expect(commit.outputs[0]).toMatchObject({
      value: BigInt(v2.params.commit_stake),
      scriptPublicKey: toHex(v2.commit.scriptPublicKey(state)),
    })
    expect(register.inputs[1]!.previousOutpoint).toEqual({ transactionId: transactionId(commit), index: 0 })
    expect(register.inputs[2]!.previousOutpoint).toEqual({
      transactionId: transactionId(commit),
      index: plan.commit.assembled.changeIndex,
    })
    expect(register.lockTime).toBe(BigInt(OPEN))
    expect(plan.deed).toBe(
      deedAddressOfState(v2, { key: toHex(KEY), ownerType: OwnerType.Pubkey, owner: account.owner, name: NAME })
    )
    expect(register.outputs).toHaveLength(5)
    expect(plan.fee).toBeLessThan(MAX_FEE_SOMPI)
  })

  it('mints a card that the owner sweeps when given records', async () => {
    const { registrar } = await switchedOver()
    const plan = await registrar.planRegistration(NAME, { covering: outOf(TOP), records: { url: 'mine' } })
    expect(plan.salt).toMatch(/^[0-9a-f]{64}$/)
    expect(plan.reveal.assembled.tx.outputs[1]!.value).toBe(BigInt(CARD_VALUE))
    expect(plan.reveal.assembled.tx.payload).not.toBe('')
  })

  it('refuses a covering gap the node does not hold', async () => {
    const { registrar } = await switchedOver()
    await expect(registrar.planRegistration(NAME, { covering: { ...outOf(TOP), next: 2 } })).rejects.toThrow(
      /holds no covering gap/
    )
  })

  it('sends the register only once the commit is mined and aged t_commit', async () => {
    const { registrar, node, signer } = await switchedOver()
    const options = { covering: outOf(TOP), salt: SALT, minedPollMs: 1, minedTimeoutMs: 5_000 }
    const plan = await registrar.planRegistration(NAME, options)
    ;(signer as MapSigner).learn(plan.commit.assembled.tx, plan.reveal.assembled.tx)
    const mined = node.daa + 5
    node.onSubmit = (tx) => {
      if (tx.outputs[0]?.scriptPublicKey !== plan.commit.assembled.tx.outputs[0]!.scriptPublicKey) return
      holdCommit(node, revealOf(), BigInt(mined), transactionId(tx))
      const tick = setInterval(() => {
        node.daa += 20
        if (node.daa > mined + T_COMMIT + 100) clearInterval(tick)
      }, 1)
    }
    const sent = await registrar.register(NAME, options)
    expect(sent.commit).toBe(transactionId(plan.commit.assembled.tx))
    expect(node.submitted).toHaveLength(2)
    expect(node.daa).toBeGreaterThanOrEqual(mined + T_COMMIT)
  })

  it('refuses to chain the register through the mempool', async () => {
    const { registrar } = await switchedOver()
    await expect(registrar.register(NAME, { covering: outOf(TOP), chainThroughMempool: true })).rejects.toThrow(
      /cannot chain through the mempool/
    )
  })

  it('rebuilds the register from the salt through planActivate', async () => {
    const { registrar, node } = await switchedOver()
    await expect(registrar.planActivate(NAME, { covering: outOf(TOP) })).rejects.toThrow(/pass the `salt`/)
    await expect(registrar.planActivate(NAME, { covering: outOf(TOP), salt: SALT })).rejects.toThrow(/holds no commit/)
    holdCommit(node, revealOf())
    const plan = await registrar.planActivate(NAME, { covering: outOf(TOP), salt: SALT })
    expect(plan.assembled.tx.inputs[1]!.previousOutpoint.transactionId).toBe('cc'.repeat(32))
    expect(plan.assembled.tx.inputs[2]!.utxo.scriptPublicKey).toBe(spk)
  })
})

describe('the other builds on the new registry', () => {
  it('transfers a deed of the new registry', async () => {
    const { registrar, node } = await switchedOver()
    await expect(registrar.planTransfer(NAME, recipient)).rejects.toThrow(/is not held by/)
    v2Deed(node)
    const plan = await registrar.planTransfer(NAME, recipient)
    expect(plan.fromDeed).toBe(
      deedAddressOfState(v2, { key: toHex(KEY), ownerType: OwnerType.Pubkey, owner: account.owner, name: NAME })
    )
    expect(plan.assembled.tx.outputs[0]!.covenant?.covenantId).toBe(v2.registryCovenantId)
  })

  it('releases a deed of the new registry with the two gaps the node proves', async () => {
    const { registrar, node } = await switchedOver()
    v2Deed(node)
    const pred = { ...TOP, hi: KEY }
    const succ = { ...TOP, lo: KEY }
    const bounds = { predecessor: outOf(pred), successor: outOf(succ) }
    await expect(registrar.planRelease(NAME, { bounds })).rejects.toThrow(/holds no predecessor gap/)
    node.gap(pred, 'e1')
    node.gap(succ, 'e2')
    const plan = await registrar.planRelease(NAME, { bounds })
    expect(plan.returned).toBe(BigInt(v2.params.bond) + BigInt(v2.params.gap_value) - plan.fee)
    expect(plan.assembled.tx.outputs[0]!.scriptPublicKey).toBe(toHex(v2.gap.scriptPublicKey(encodeGapStateV2(TOP))))
  })
})

describe('a commit refund', () => {
  it('runs in every phase, pays at most refund_fee, and returns the stake', async () => {
    for (const daa of [0, CUTOFF - OLD_STOP_DAA, OPEN]) {
      const signer = new MapSigner()
      const { registrar, node } = setup(daa, signer)
      holdCommit(node, revealOf())
      const commitment = toHex(revealCommitment(revealOf()))
      const plan = await registrar.planCommitRefund({ commitment })
      expect(plan.fee).toBeLessThanOrEqual(BigInt(v2.params.refund_fee))
      expect(plan.assembled.tx.outputs).toHaveLength(1)
      expect(plan.assembled.tx.outputs[0]!.scriptPublicKey).toBe(spk)
      expect(plan.returned).toBe(BigInt(v2.params.commit_stake) - plan.fee)
      signer.learn(plan.assembled.tx)
      expect(await registrar.submit(plan)).toBe(transactionId(plan.assembled.tx))
    }
  })

  it('refuses where the node holds no such commit', async () => {
    const { registrar } = setup(0)
    await expect(registrar.planCommitRefund({ commitment: '11'.repeat(32) })).rejects.toThrow(/holds no commit/)
  })
})

describe('a multisig account', () => {
  const keys = [schnorr.utils.randomSecretKey(), schnorr.utils.randomSecretKey()]
  const redeem = concat(
    Uint8Array.of(0x52),
    ...keys.map((k) => Uint8Array.of(0x20, ...schnorr.getPublicKey(k))),
    Uint8Array.of(0x52, 0xae)
  )
  const hash = blake2b256(redeem)
  const multisig: Account = {
    address: encodeAddress('kaspatest', Version.ScriptHash, hash),
    ownerType: OwnerType.ScriptHash,
    owner: toHex(hash),
    redeemScript: toHex(redeem),
  }
  const msSpk = toHex(scriptPublicKeyOf(multisig.address, dotk))

  /** Signs every funding input with both keys, or with the first key twice where `forge` is set. */
  function multisigSigner(txs: Map<string, Tx>, forge = false): Signer {
    return {
      supportsOwnerScheme: () => false,
      sign: async (request) => {
        const tx = txs.get(request.txJson)!
        return JSON.stringify({
          inputs: tx.inputs.map((input, i) => {
            if (!request.fundingInputs.includes(i)) return { signatureScript: input.signatureScript }
            const script = new Script()
            for (const k of forge ? [keys[0]!, keys[0]!] : keys) {
              script.addData(Uint8Array.of(...schnorr.sign(schnorrSighash(tx, i), k), SIGHASH_ALL))
            }
            return { signatureScript: toHex(script.addData(redeem).bytes()) }
          }),
        })
      },
    }
  }

  it('refuses an address that is not the P2SH of its redeem script', () => {
    expect(
      () => new Registrar({ dotk, node: new FakeNode(0), signer: new MapSigner(), account: { ...multisig, address } })
    ).toThrow(/not the P2SH address/)
  })

  it('refunds a commit, and verifies every signature of its script', async () => {
    const node = new FakeNode(0)
    node.at.set(multisig.address, [
      utxo({ outpoint: { transactionId: 'b1'.repeat(32), index: 0 }, amount: 5_000_000_000n, scriptPublicKey: msSpk }),
    ])
    const reveal = {
      ...revealOf(),
      ownerType: OwnerType.ScriptHash,
      owner: toHex(hash),
      funderSpk: fromHex('0000' + msSpk),
    }
    holdCommit(node, reveal)
    const commitment = toHex(revealCommitment(reveal))
    const txs = new Map<string, Tx>()
    const honest = new Registrar({ dotk, node, signer: multisigSigner(txs), account: multisig })
    const plan = await honest.planCommitRefund({ commitment })
    txs.set(toSafeJson(plan.assembled.tx), plan.assembled.tx)
    expect(plan.assembled.tx.inputs[1]!.computeBudget).toBe(30)
    await honest.submit(plan)
    const signed = node.submitted[0]!.inputs[1]!.signatureScript
    expect(signed.length / 2).toBe(2 * 66 + 1 + redeem.length)
    const forged = new Registrar({ dotk, node, signer: multisigSigner(txs, true), account: multisig })
    await expect(forged.submit(plan)).rejects.toThrow(/not valid for this transaction/)
  })
})

describe('the DAA score of a wRPC node', () => {
  it('reads the virtual DAA score, and refuses an answer without it', async () => {
    const answers: Record<string, unknown> = { virtualDaaScore: 123 }
    const node = txNodeOverWrpc(async (method) => (method === 'getServerInfo' ? answers : {}))
    expect(await node.daaScore!()).toBe(123n)
    delete answers['virtualDaaScore']
    await expect(node.daaScore!()).rejects.toThrow(/without a virtual DAA score/)
  })
})

describe('the sync flag of a node', () => {
  it('reads it over wRPC, and refuses an answer without it', async () => {
    const answers: Record<string, unknown> = { isSynced: false }
    const node = txNodeOverWrpc(async (method) => (method === 'getServerInfo' ? answers : {}))
    expect(await node.isSynced!()).toBe(false)
    delete answers['isSynced']
    await expect(node.isSynced!()).rejects.toThrow(/without a sync flag/)
  })

  it('reads it over the wasm client, and refuses a client that cannot report it', async () => {
    const node = txNodeOverWasm({ getServerInfo: async () => ({ isSynced: true }) } as unknown as TxWasmRpcClient)
    expect(await node.isSynced!()).toBe(true)
    const mute = txNodeOverWasm({} as unknown as TxWasmRpcClient)
    await expect(mute.isSynced!()).rejects.toThrow(/cannot report whether the node is synced/)
  })
})

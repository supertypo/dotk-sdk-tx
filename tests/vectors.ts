// The corpus, one per registry `@dotk/sdk` can address. The reference implementation computes it
// and the parent workspace's generator writes it under tests/generated/<network>/ here. It is
// committed, so what these tests replay is a reviewed file and a clone of this repository alone
// can run them. It is a build artifact of that workspace rather than anything `@dotk/sdk`
// publishes, so it is read by path.
import { readdirSync, readFileSync } from 'node:fs'
import { DEPLOYMENT_NETWORKS, Dotk } from '@dotk/sdk'

export interface Vectors {
  manifest: { network: string; registryCovenantId: string }
  owner: { network: string; ownerType: number; owner: string; address: string | null }[]
  deedAddress: { network: string; name: string; ownerType: number; owner: string; state: string; address: string }[]
  gapAddress: { network: string; lo: string; hi: string; state: string; address: string }[]
  feeForName: { name: string; fee: number }[]
  rejection: { message: string; verdict: string | null }[]
  consensus: {
    network: string
    transientCofactor: number
    coinbaseMaturity: number
    massLimits: { compute: number; storage: number; transient: number }
    storageMassParameter: number
  }[]
  registrationAssembly: {
    name: string
    ownerType: number
    owner: string
    gap: { lo: string; hi: string; outpoint: [string, number]; spk: string }
    funding: [string, number, number][]
    fundingSpk: string
    changeSpk: string
    feerate: number
    readyMass?: number
    splitSigScript: string
    splitOutputs: [number, string][]
    splitRequiredFunding: number
    splitFee: number
    splitChange: [number, number] | null
    activateSigScript: string
    activateOutputs: [number, string][]
    activateRequiredFunding: number
    activateFee: number
    activateChange: [number, number] | null
    feeTier: number
  }[]
  releaseAssembly: {
    name: string
    ownerType: number
    owner: string
    pred: { lo: string; hi: string; outpoint: [string, number]; spk: string }
    succ: { lo: string; hi: string; outpoint: [string, number]; spk: string }
    deedOutpoint: [string, number]
    funding: [string, number, number][]
    fundingSpk: string
    changeSpk: string
    feerate: number
    readyMass?: number
    sigScripts: string[]
    mergedSpk: string
    size: number
    computeMass: number
    transientMass: number
    feeMass: number
    fee: number
    released: number
    changeValue: number | null
    safeJson: string
    sighashes: { input: number; schnorr: string; ecdsa: string }[]
  }[]
  storageMass: {
    why: string
    ins: { spk: string; amount: number; covenant: boolean }[]
    outs: { spk: string; amount: number; covenant: boolean }[]
    mass: number | null
  }[]
  changeScript: { address: string; spk: string }[]
  transferAssembly: {
    name: string
    ownerType: number
    owner: string
    newOwnerType: number
    newOwner: string
    deedOutpoint: [string, number]
    funding: [string, number, number][]
    fundingSpk: string
    changeSpk: string
    feerate: number
    readyMass?: number
    size: number
    computeMass: number
    transientMass: number
    feeMass: number
    fee: number
    changeValue: number | null
    safeJson: string
    rpcJson: string
    sighashes: { input: number; schnorr: string; ecdsa: string }[]
  }[]
  cardAssembly: (Omit<Vectors['transferAssembly'][number], 'changeValue'> & {
    changeValue: number
    cards: {
      mint?: { records: Record<string, string | boolean | { opaque: string }>; spenderType: number; spender: string }
      sweep: { outpoint: [string, number]; value: number; recordsHash: string; spenderType: number; spender: string }[]
    }
  })[]
  transferSigScript: {
    name: string
    ownerType: number
    owner: string
    newOwnerType: number
    newOwner: string
    witness: number
    sig: string | null
    sigScript: string
  }[]
}

// `@dotk/sdk` carries a manifest per registry it can address, and a corpus is committed here for
// each: the copies are written in one pass and committed in two repositories, so either can be
// the stale one, and the parent workspace's own test recomputes every copy on disk. The suites replay
// one registry's, testnet-10, because what they hold to account is the TypeScript against
// the reference implementation. What does vary by deployment is the templates a script derives through, and every
// committed corpus is at least held to the manifest of the registry it names, below: a corpus
// written from another deployment would disagree with the bundled manifest everywhere, and the
// reason is better said once here than inferred from a hundred failing comparisons.
const client = new Dotk({ api: null, network: 'testnet-10' })
const generated = new URL('./generated/', import.meta.url)
const read = (network: string) =>
  JSON.parse(readFileSync(new URL(`${network}/vectors.json`, generated), 'utf8')) as Vectors
export const vectors = read(client.network)

const committed = readdirSync(generated)
for (const network of DEPLOYMENT_NETWORKS) {
  if (!committed.includes(network)) {
    throw new Error(
      `${network}: @dotk/sdk carries this registry and no corpus is committed for it. ` +
        `Rerun the generator in the parent workspace`
    )
  }
}
for (const network of committed) {
  if (!DEPLOYMENT_NETWORKS.includes(network)) {
    throw new Error(
      `${network}: a corpus for a registry @dotk/sdk does not carry; delete it, or bundle the registry there`
    )
  }
  const corpus = read(network)
  const bundled = new Dotk({ api: null, network }).registryCovenantId
  if (corpus.manifest.network !== network || corpus.manifest.registryCovenantId !== bundled) {
    throw new Error(
      `${network}: vectors.json was written from another deployment than the bundled manifest. ` +
        `Rerun the generator in the parent workspace`
    )
  }
}

/** A case's ready mempool mass as the assemblers take it, absent where the case names none. */
export function readyMassOf(c: { readyMass?: number | undefined }): bigint | undefined {
  return c.readyMass === undefined ? undefined : BigInt(c.readyMass)
}

type Hex = string
type OutpointPair = [Hex, number]

/** One new-registry transaction as the reference implementation assembles it. */
export interface AssemblyV2 {
  kind: 'commit' | 'register' | 'refund' | 'transfer' | 'release'
  network: string
  request: {
    coins?: { outpoint: OutpointPair; spk: Hex; value: number }[]
    coin?: { outpoint: OutpointPair; spk: Hex; value: number }
    changeSpk?: Hex
    reveal?: {
      name: string
      ownerType: number
      owner: Hex
      funderSpk: Hex
      salt: Hex
      card: { blob: Hex; spenderType: number; spender: Hex } | null
    }
    gap?: { outpoint: OutpointPair; state: Hex }
    commit?: OutpointPair
    state?: Hex
    funderSpk?: Hex
    deed?: { outpoint: OutpointPair; state: Hex }
    newOwnerType?: number
    newOwner?: Hex
    card?: { blob: Hex; spenderType: number; spender: Hex } | null
    sweep?: { outpoint: OutpointPair; state: Hex; value: number }[]
    witness?: number
    pred?: { outpoint: OutpointPair; state: Hex }
    succ?: { outpoint: OutpointPair; state: Hex }
  }
  feerate: number
  funderSigLen: number
  fee: number
  txid: Hex
  unsignedInputs: number[]
  ownerInputs: number[]
  safeJson: string
  sighashes: { input: number; schnorr: Hex; ecdsa: Hex }[]
}

/**
 * The corpus of the new registry of testnet-10. The replay reads the sections it names, so a
 * section that the generator adds does not break it.
 */
export interface VectorsV2 {
  manifest: { network: string; registryCovenantId: string }
  sigScript: {
    template: 'gap' | 'deed' | 'commit'
    entry: string
    dispatchTag: Hex
    state: Hex
    args: Record<string, string | number | null>
    sigScript: Hex
  }[]
  assembly: AssemblyV2[]
  ceiling: { kind: string; name: string | null; card: boolean; ceiling: number }[]
  ceilingCheck: { why: string; paid: number; back: number; fee: number; limit: number; accepted: boolean }[]
  multisigSigScript: { why: string; redeem: Hex; sigScript: Hex; accepted: boolean }[]
}

export const vectorsV2 = JSON.parse(readFileSync(new URL('testnet-10/vectors.v2.json', generated), 'utf8')) as VectorsV2
if (vectorsV2.manifest.registryCovenantId !== client.protocolV2?.registryCovenantId) {
  throw new Error('testnet-10: vectors.v2.json was written from another new registry than the bundled one')
}
// A section that the generator stops writing would otherwise replay as zero cases and pass.
for (const section of ['sigScript', 'assembly', 'ceiling', 'ceilingCheck', 'multisigSigScript'] as const) {
  if (vectorsV2[section].length === 0) throw new Error(`testnet-10: vectors.v2.json holds no ${section} case`)
}
for (const kind of ['commit', 'register', 'refund', 'transfer', 'release']) {
  if (!vectorsV2.assembly.some((c) => c.kind === kind))
    throw new Error(`testnet-10: vectors.v2.json assembles no ${kind}`)
}
for (const section of [vectorsV2.ceilingCheck, vectorsV2.multisigSigScript]) {
  if (!section.some((c) => c.accepted) || section.every((c) => c.accepted))
    throw new Error('testnet-10: vectors.v2.json needs an accepted and a refused case in every judged section')
}

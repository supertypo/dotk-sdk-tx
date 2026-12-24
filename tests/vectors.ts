// The corpus, one per registry `@dotk/sdk` can address. The reference implementation computes it
// and the parent workspace's generator writes it under tests/generated/<network>/ here. It is
// committed, so what these tests replay is a reviewed file and a clone of this repository alone
// can run them. It is a build artifact of that workspace rather than anything `@dotk/sdk`
// publishes, so it is read by path.
import { readdirSync, readFileSync } from 'node:fs'
import { DEPLOYMENT_NETWORKS, Dotk } from '@dotk/sdk'

type OutpointPair = [transactionId: string, index: number]
interface CoinRow {
  outpoint: OutpointPair
  spk: string
  value: number
}
interface SeatRow {
  outpoint: OutpointPair
  state: string
}
interface CardRow {
  blob: string
  spenderType: number
  spender: string
}

/** One transaction as the reference implementation assembles it, and the request it answers. */
interface AssemblyBase {
  network: string
  feerate: number
  readyMass?: number
  fee: number
  txid: string
  unsignedInputs: number[]
  ownerInputs: number[]
  size: number
  computeMass: number
  transientMass: number
  feeMass: number
  safeJson: string
  rpcJson: string
  sighashes: { input: number; schnorr: string; ecdsa: string }[]
}

export interface RevealRow {
  name: string
  ownerType: number
  owner: string
  funderSpk: string
  salt: string
  card: CardRow | null
}

export type AssemblyCase = AssemblyBase &
  (
    | { kind: 'commit'; request: { reveal: RevealRow; coins: CoinRow[]; changeSpk: string } }
    | { kind: 'register'; request: { reveal: RevealRow; gap: SeatRow; commit: OutpointPair; coins: CoinRow[] } }
    | { kind: 'refund'; request: { state: string; funderSpk: string; commit: OutpointPair; coin: CoinRow } }
    | {
        kind: 'transfer'
        request: {
          deed: SeatRow
          newOwnerType: number
          newOwner: string
          card: CardRow | null
          sweep: (SeatRow & { value: number })[]
          coins: CoinRow[]
          changeSpk: string
        }
      }
    | {
        kind: 'release'
        request: { deed: SeatRow; pred: SeatRow; succ: SeatRow; coins: CoinRow[]; changeSpk: string }
      }
  )

export interface Vectors {
  manifest: { network: string; registryCovenantId: string }
  deedAddress: { network: string; name: string; ownerType: number; owner: string; state: string; address: string }[]
  feeForName: { name: string; fee: number }[]
  rejection: { message: string; verdict: string | null }[]
  consensus: {
    network: string
    transientCofactor: number
    coinbaseMaturity: number
    massLimits: { compute: number; storage: number; transient: number }
    storageMassParameter: number
  }[]
  storageMass: {
    why: string
    ins: { spk: string; amount: number; covenant: boolean }[]
    outs: { spk: string; amount: number; covenant: boolean }[]
    mass: number | null
  }[]
  changeScript: { address: string; spk: string }[]
  sigScript: {
    template: 'gap' | 'deed' | 'commit'
    entry: string
    dispatchTag: string
    state: string
    args: Record<string, string | number | null>
    sigScript: string
  }[]
  assembly: AssemblyCase[]
  ceiling: { kind: AssemblyCase['kind']; name: string | null; card: boolean; ceiling: number }[]
  ceilingCheck: { why: string; paid: number; back: number; fee: number; limit: number; accepted: boolean }[]
}

// `@dotk/sdk` carries a manifest per registry it can address, and a corpus is committed here for
// each: the copies are written in one pass and committed in two repositories, so either can be
// the stale one. A corpus written from another deployment would disagree with the bundled manifest
// everywhere, and the reason is better said once here than inferred from a hundred failing
// comparisons.
const generated = new URL('./generated/', import.meta.url)

function read(network: string): Vectors {
  const corpus = JSON.parse(readFileSync(new URL(`${network}/vectors.json`, generated), 'utf8')) as Vectors
  const { registryCovenantId } = new Dotk({ api: null, network })
  if (corpus.manifest.network !== network || corpus.manifest.registryCovenantId !== registryCovenantId) {
    throw new Error(
      `${network}: vectors.json was written from another deployment than the bundled manifest. ` +
        `Rerun the generator in the parent workspace`
    )
  }
  return corpus
}

const committed = readdirSync(generated).sort()
if (committed.join() !== [...DEPLOYMENT_NETWORKS].sort().join()) {
  throw new Error(
    `a corpus is committed for ${committed.join(', ')}, and @dotk/sdk carries ${DEPLOYMENT_NETWORKS.join(', ')}. ` +
      `Rerun the generator in the parent workspace`
  )
}

/** The corpus of every bundled registry, by network. */
export const corpora: [network: string, corpus: Vectors][] = committed.map((network) => [network, read(network)])

/**
 * The corpus that the per-derivation suites read. They hold the TypeScript to the reference
 * implementation, and neither side varies by deployment.
 */
export const vectors = read('testnet-10')

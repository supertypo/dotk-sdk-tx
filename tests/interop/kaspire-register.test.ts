// Cross-implementation proof for a registration: both halves, the commit that locks the stake and
// the reveal that mints the deed, signed by Kaspire's own Rust core (compiled to wasm) and
// verified by this package. The wallet signs only the funding inputs in each: the covenant seat
// carries this package's own signature script and is left as it is, which is the one shape the
// transfer proof in `kaspire.test.ts` does not cover.
//
// Skipped unless `KASPIRE_WASM` names the wasm-bindgen module; `kaspire.test.ts` says how to
// build one.
import { createRequire } from 'node:module'
import { Dotk, OwnerType, Version, encodeAddress, fromHex, toHex } from '@dotk/sdk'
import { schnorr } from '@noble/curves/secp256k1.js'
import { describe, expect, it } from 'vitest'
import type { TxNode } from '../../src/ports.js'
import { Registrar, scriptPublicKeyOf } from '../../src/registrar.js'
import { applySignatures } from '../../src/sign.js'
import { caseOf, coinOf, gapOf } from '../replay.js'

const WASM = process.env['KASPIRE_WASM']
interface KaspireCore {
  preparePskt(request: string): string
  signPskt(secret: string, request: string, reviewHash: string): string
}
const kaspire: KaspireCore | null = WASM ? (createRequire(import.meta.url)(WASM) as KaspireCore) : null

const dotk = new Dotk({ api: null, network: 'testnet-10' })
const registry = dotk.protocol

const ownerKey = schnorr.utils.randomSecretKey()
const ownerPub = schnorr.getPublicKey(ownerKey)
const ownerHex = toHex(ownerKey)
const address = encodeAddress('kaspatest', Version.PubKey, ownerPub)
const account = { address, ownerType: OwnerType.Pubkey, owner: toHex(ownerPub) }

const coin = coinOf({
  outpoint: ['bb'.repeat(32), 1],
  spk: toHex(scriptPublicKeyOf(address, dotk)),
  value: 10_000_000_000,
})
const { gap: seat, reveal } = caseOf('register').request
const gap = gapOf(seat)
const gapAddress = registry.gap.address(dotk.prefix, fromHex(seat.state)).text
const node: TxNode = {
  async utxosOf(at) {
    if (at === gapAddress) return [gap.utxo]
    return at === address ? [coin] : []
  },
  async daaScore() {
    return BigInt(registry.params.open_daa)
  },
  async feerate() {
    return 1
  },
  async submit() {
    throw new Error('the harness never broadcasts')
  },
}

/** The request as a Kaspire adapter forms it: owner seats emptied, every index named. */
function kaspireSign(request: { txJson: string; ownerSigInputs: readonly number[]; fundingInputs: readonly number[] }) {
  const body = JSON.parse(request.txJson) as { inputs: { signatureScript: string }[] }
  for (const index of request.ownerSigInputs) body.inputs[index]!.signatureScript = ''
  const kaspireRequest = {
    sender: address,
    txJsonString: JSON.stringify(body),
    signInputs: [...request.ownerSigInputs, ...request.fundingInputs].map((index) => ({ index, sighashType: 1 })),
  }
  const review = JSON.parse(kaspire!.preparePskt(JSON.stringify(kaspireRequest))) as {
    reviewHash: string
    warnings: string[]
  }
  const signed = JSON.parse(
    kaspire!.signPskt('private:' + ownerHex, JSON.stringify(kaspireRequest), review.reviewHash)
  ) as {
    signedTxJson: string
  }
  return { review, signedTxJson: signed.signedTxJson }
}

describe.skipIf(!kaspire)('Kaspire signs a dotk registration this package accepts', () => {
  it('authorizes the funding inputs of the commit and of the reveal', async () => {
    const registrar = new Registrar({
      dotk,
      node,
      signer: { supportsOwnerScheme: () => true, sign: async () => '' },
      account,
    })
    const { lo, hi, root, count, next } = gap.state
    const covering = { lo: toHex(lo), hi: toHex(hi), root: toHex(root), count, next }
    const plan = await registrar.planRegistration(reveal.name, { covering })

    for (const half of [plan.commit, plan.reveal]) {
      const { review, signedTxJson } = kaspireSign(half.request)
      expect(review.warnings).toEqual(['This is a partial signature; other parties may add signatures.'])
      const merged = applySignatures(
        half.assembled.tx,
        signedTxJson,
        half.request.fundingInputs,
        half.request.ownerSigInputs,
        account
      )
      for (const index of half.request.fundingInputs)
        expect(merged.inputs[index]!.signatureScript.length).toBeGreaterThan(0)
    }
  })
})

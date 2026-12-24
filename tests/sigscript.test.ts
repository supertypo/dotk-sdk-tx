import { Dotk, fromHex, toHex, utf8 } from '@dotk/sdk'
import { describe, expect, it } from 'vitest'
import { encodeEntryArgs, entrySigScript, type Arg } from '../src/abi.js'
import { Script, scriptNumber } from '../src/script.js'
import { corpora } from './vectors.js'

/**
 * The whole reason this package can exist without a wasm engine: the signature script it builds
 * is the one the corpus holds, byte for byte, or these fail.
 */
describe.each(corpora)('the signature scripts of %s', (network, corpus) => {
  const registry = new Dotk({ api: null, network }).protocol
  const abis = { gap: registry.gapAbi, deed: registry.deedAbi, commit: registry.commitAbi }

  const ARGS: Record<string, string[]> = {
    'gap register': ['name', 'ownerType', 'owner', 'salt', 'funderSpk', 'cardHash', 'commitIndex', 'prefix', 'suffix'],
    'gap merge': [],
    'gap absorbed': [],
    'commit register': [
      'name',
      'ownerType',
      'owner',
      'funderSpk',
      'cardHash',
      'salt',
      'funderIndex',
      'prefix',
      'suffix',
    ],
    'commit refund': ['funderSpk', 'funderIndex', 'outputIndex'],
    'deed transfer': ['newOwnerType', 'newOwner', 'sig', 'witness'],
    'deed release': ['sig', 'witness'],
  }

  /** One argument of a corpus case. The corpus leaves out the template bytes that every register repeats. */
  function argOf(name: string, given: string | number | null | undefined): Arg {
    if (name === 'prefix') return registry.deed.prefix()
    if (name === 'suffix') return registry.deed.suffix()
    if (name === 'sig') return typeof given === 'string' ? [fromHex(given)] : []
    if (typeof given === 'number') return given
    if (typeof given !== 'string') throw new Error(`the corpus gives no ${name}`)
    return name === 'name' ? utf8.encode(given) : fromHex(given)
  }

  it.each(corpus.sigScript.map((c, at) => [`${at}: ${c.template} ${c.entry}`, c] as const))('%s', (_, c) => {
    const abi = abis[c.template]
    expect(abi.entries[c.entry]!.dispatch_tag).toBe(c.dispatchTag)
    const args = ARGS[`${c.template} ${c.entry}`]!.map((name) => argOf(name, c.args[name]))
    const built = toHex(entrySigScript(abi, c.entry, args, registry[c.template].redeem(fromHex(c.state))))
    expect(built).toBe(c.sigScript)
    expect(built.startsWith(toHex(encodeEntryArgs(abi, c.entry, args)))).toBe(true)
  })
})

describe('canonical pushes', () => {
  it('takes the one-opcode form where there is one', () => {
    expect(toHex(new Script().addData(new Uint8Array(0)).bytes())).toBe('00')
    expect(toHex(new Script().addData(Uint8Array.of(1)).bytes())).toBe('51')
    expect(toHex(new Script().addData(Uint8Array.of(16)).bytes())).toBe('60')
    expect(toHex(new Script().addData(Uint8Array.of(0x81)).bytes())).toBe('4f')
    // 0 and 17 have no small-integer opcode, so they are ordinary one-byte pushes.
    expect(toHex(new Script().addData(Uint8Array.of(0)).bytes())).toBe('0100')
    expect(toHex(new Script().addData(Uint8Array.of(17)).bytes())).toBe('0111')
  })

  it('picks the shortest length prefix', () => {
    expect(toHex(new Script().addData(new Uint8Array(75)).bytes()).slice(0, 2)).toBe('4b')
    expect(toHex(new Script().addData(new Uint8Array(76)).bytes()).slice(0, 4)).toBe('4c4c')
    expect(toHex(new Script().addData(new Uint8Array(256)).bytes()).slice(0, 6)).toBe('4d0001')
  })

  it('writes script numbers with the sign in the top bit', () => {
    expect(toHex(new Script().addI64(0).bytes())).toBe('00')
    expect(toHex(new Script().addI64(-1).bytes())).toBe('4f')
    expect(toHex(new Script().addI64(16).bytes())).toBe('60')
    expect(toHex(new Script().addI64(17).bytes())).toBe('0111')
    expect(toHex(scriptNumber(127))).toBe('7f')
    expect(toHex(scriptNumber(128))).toBe('8000')
    expect(toHex(scriptNumber(-127))).toBe('ff')
    expect(toHex(scriptNumber(-128))).toBe('8080')
  })
})

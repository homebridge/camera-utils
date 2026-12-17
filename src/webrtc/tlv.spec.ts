import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import * as tlv from './tlv.js'

describe('tlv', () => {
  it('round-trips values and splits long values into fragments', () => {
    const long = Buffer.alloc(300, 7)
    const encoded = tlv.encode(1, 5, 2, 'hi', 3, long)
    const decoded = tlv.decode(encoded)
    expect(decoded[1]).toEqual(Buffer.from([5]))
    expect(decoded[2].toString()).toBe('hi')
    expect(decoded[3]).toEqual(long)
  })

  it('keeps repeated types apart in decodeList', () => {
    const encoded = tlv.encode(3, 1, 0, Buffer.alloc(0), 3, 2)
    expect(tlv.decodeList(encoded).map(([t, v]) => [t, v[0]])).toEqual([
      [3, 1],
      [3, 2],
    ])
  })

  it('writes little-endian numbers', () => {
    expect(tlv.u16(0x0102)).toEqual(Buffer.from([2, 1]))
    expect(tlv.u32(1)).toEqual(Buffer.from([1, 0, 0, 0]))
    expect(tlv.f32(1).readFloatLE()).toBe(1)
  })
})

import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { h264StreamInfo } from './h264-info.js'

function rtp(...payload: number[]) {
  return Buffer.concat([
    Buffer.from([0x80, 96, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1]),
    Buffer.from(payload),
  ])
}
// SPS: NAL header 0x67, profile_idc, constraints, level_idc
const sps = [0x67, 100, 0, 41, 0xAC]

describe('h264StreamInfo', () => {
  it('reads profile and level from an SPS packet', () => {
    expect(h264StreamInfo(rtp(...sps))).toEqual({ profile: 100, level: 41 })
  })

  it('reads them from an SPS inside a STAP-A', () => {
    const pps = [0x68, 0xEE, 0x3C, 0x80]
    const stap = [
      24,
      0,
      pps.length,
      ...pps,
      0,
      sps.length,
      ...sps,
    ]
    expect(h264StreamInfo(rtp(...stap))).toEqual({ profile: 100, level: 41 })
  })

  it('finds the payload after a CSRC list and header extension', () => {
    const packet = rtp(...sps)
    packet[0] = 0x90 | 1 // extension, one CSRC
    const withExtension = Buffer.concat([
      packet.subarray(0, 12),
      Buffer.alloc(4),
      Buffer.from([0xBE, 0xDE, 0, 1, 0, 0, 0, 0]),
      packet.subarray(12),
    ])
    expect(h264StreamInfo(withExtension)).toEqual({ profile: 100, level: 41 })
  })

  it('is undefined for packets without an SPS, and for short ones', () => {
    expect(h264StreamInfo(rtp(0x65, 1, 2, 3, 4))).toBeUndefined() // IDR slice
    expect(h264StreamInfo(rtp(0x67, 1))).toBeUndefined()
    expect(h264StreamInfo(Buffer.alloc(5))).toBeUndefined()
  })
})

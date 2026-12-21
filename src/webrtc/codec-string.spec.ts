import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { avcCodecString, codecString, hevcCodecString } from './codec-string.js'

// SPS NAL units from real encoders (ffmpeg 8.0 with libx264, libx265 and VideoToolbox)
const SPS = {
  h264Baseline: '6742c01fd900a02ff970110000030001000003003c0f183248',
  h264Main: '674d4029eca02802dd8088000003000800000301e078c18cb0',
  h264High: '6764002aacd940780227e5c044000003000400000300f03c60c658',
  x265Main: '42010101600000030090000003000003005da00280802d165959a4932bc05a020000030002000003003c10',
  videoToolboxMain: '420101016000000300b00000030000030078a003c0801107cb8817924591572e5cbac05a8101010040',
}

const nal = (hex: string) => Buffer.from(hex, 'hex')

describe('avcCodecString', () => {
  it('reads the profile, constraint flags and level', () => {
    expect(avcCodecString(nal(SPS.h264Baseline))).toBe('avc1.42c01f')
    expect(avcCodecString(nal(SPS.h264Main))).toBe('avc1.4d4029')
    expect(avcCodecString(nal(SPS.h264High))).toBe('avc1.64002a')
  })

  it('is undefined for an SPS too short to say', () => {
    expect(avcCodecString(nal('6742c0'))).toBeUndefined()
  })
})

describe('hevcCodecString', () => {
  it('reads the profile, compatibility flags, tier, level and constraints, past emulation prevention bytes', () => {
    expect(hevcCodecString(nal(SPS.x265Main))).toBe('hvc1.1.6.L93.90')
    expect(hevcCodecString(nal(SPS.videoToolboxMain))).toBe('hvc1.1.6.L120.B0')
  })

  it('writes the high tier and a profile space', () => {
    // Profile space 1, high tier, Main 10 (2); compatibility flag 2; no constraints; level 5.1 (153)
    const sps = nal(`4201016220${'00'.repeat(9)}99`)
    expect(hevcCodecString(sps)).toBe('hvc1.A2.4.H153')
  })

  it('is undefined for an SPS too short to say', () => {
    expect(hevcCodecString(nal('4201010160'))).toBeUndefined()
  })
})

describe('codecString', () => {
  it('reads either codec', () => {
    expect(codecString('h264', nal(SPS.h264Main))).toBe('avc1.4d4029')
    expect(codecString('h265', nal(SPS.x265Main))).toBe('hvc1.1.6.L93.90')
  })
})

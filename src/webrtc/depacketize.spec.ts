import type { AccessUnit } from './depacketize.js'
import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { Depacketizer, MAX_FRAME_BYTES, rtpPayload } from './depacketize.js'

const START = '00000001'
const SPS_264 = Buffer.from('674d4029eca02802dd8088000003000800000301e078c18cb0', 'hex')
const PPS_264 = Buffer.from('68ebe3cb22c0', 'hex')
const IDR_264 = Buffer.from('6588840012345678', 'hex')
const SLICE_264 = Buffer.from('419a0212345678', 'hex')

const VPS_265 = Buffer.from('40010c01ffff016000000300900000030000030078', 'hex')
const SPS_265 = Buffer.from('42010101600000030090000003000003005da00280802d165959a4932bc05a020000030002000003003c10', 'hex')
const PPS_265 = Buffer.from('4401c172b46240', 'hex')
const IDR_265 = Buffer.from('2601af1234567890', 'hex') // IDR_W_RADL (19)
const CRA_265 = Buffer.from('2a01af1234567890', 'hex') // CRA (21)
const TRAIL_265 = Buffer.from('0201d01234567890', 'hex') // TRAIL_R (1)

/** Builds RTP packets with consecutive sequence numbers */
function rtp() {
  let sequence = 1000
  return (payload: Buffer, timestamp: number, marker = true, { skip = 0 } = {}) => {
    sequence = (sequence + skip) & 0xFFFF
    const header = Buffer.alloc(12)
    header[0] = 0x80
    header[1] = (marker ? 0x80 : 0) | 99
    header.writeUInt16BE(sequence, 2)
    header.writeUInt32BE(timestamp, 4)
    header.writeUInt32BE(4242, 8)
    sequence = (sequence + 1) & 0xFFFF
    return Buffer.concat([header, payload])
  }
}

function stapA(...nals: Buffer[]) {
  return Buffer.concat([
    Buffer.from([0x18]),
    ...nals.flatMap((n) => {
      const size = Buffer.alloc(2)
      size.writeUInt16BE(n.length)
      return [size, n]
    }),
  ])
}

/** FU-A fragments of an H.264 NAL unit, `size` bytes of it in each */
function fuA(nal: Buffer, size: number): Buffer[] {
  const body = nal.subarray(1)
  const out: Buffer[] = []
  for (let at = 0; at < body.length; at += size) {
    const start = at === 0
      ? 0x80
      : 0
    const end = at + size >= body.length
      ? 0x40
      : 0
    out.push(Buffer.concat([
      Buffer.from([(nal[0] & 0xE0) | 28, start | end | (nal[0] & 0x1F)]),
      body.subarray(at, at + size),
    ]))
  }
  return out
}

function ap265(...nals: Buffer[]) {
  return Buffer.concat([
    Buffer.from([48 << 1, 0x01]),
    ...nals.flatMap((n) => {
      const size = Buffer.alloc(2)
      size.writeUInt16BE(n.length)
      return [size, n]
    }),
  ])
}

/** H.265 FU fragments of a NAL unit */
function fu265(nal: Buffer, size: number): Buffer[] {
  const type = (nal[0] >> 1) & 0x3F
  const body = nal.subarray(2)
  const out: Buffer[] = []
  for (let at = 0; at < body.length; at += size) {
    const start = at === 0
      ? 0x80
      : 0
    const end = at + size >= body.length
      ? 0x40
      : 0
    out.push(Buffer.concat([
      Buffer.from([(nal[0] & 0x81) | (49 << 1), nal[1], start | end | type]),
      body.subarray(at, at + size),
    ]))
  }
  return out
}

const annexB = (...nals: Buffer[]) => nals.map(n => START + n.toString('hex')).join('')

function feed(d: Depacketizer, packets: Buffer[]): AccessUnit[] {
  return packets.flatMap(p => d.push(p))
}

describe('rtpPayload', () => {
  it('skips the CSRC list and header extension, and drops padding', () => {
    const packet = Buffer.concat([
      Buffer.from([0xB1, 99, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]), // padding, extension, one CSRC
      Buffer.from([0, 0, 0, 9]), // CSRC
      Buffer.from([0xBE, 0xDE, 0, 1, 1, 2, 3, 4]), // extension of one word
      Buffer.from([0x41, 0x42]),
      Buffer.from([0, 0, 3]), // 3 bytes of padding, the last one its length
    ])
    expect(rtpPayload(packet)?.toString('hex')).toBe('4142')
  })

  it('is undefined for what is not RTP', () => {
    expect(rtpPayload(Buffer.from([0x00, 1, 2]))).toBeUndefined()
  })
})

describe('h.264', () => {
  it('starts at a keyframe, with its parameter sets and codec string', () => {
    const d = new Depacketizer('h264')
    const p = rtp()
    const frames = feed(d, [
      p(SLICE_264, 0), // before any keyframe: skipped
      p(stapA(SPS_264, PPS_264), 3000, false),
      p(IDR_264, 3000),
      p(SLICE_264, 6000),
    ])
    expect(frames.map(f => [f.key, f.timestamp])).toEqual([
      [true, 3000],
      [false, 6000],
    ])
    expect(frames[0].data.toString('hex')).toBe(annexB(SPS_264, PPS_264, IDR_264))
    expect(frames[0].codec).toBe('avc1.4d4029')
    expect(frames[1].codec).toBeUndefined()
    expect(d.stats.framesSkipped).toBe(1)
    expect(d.waitingForKeyframe).toBe(false)
  })

  it('joins FU-A fragments', () => {
    const d = new Depacketizer('h264')
    const p = rtp()
    const big = Buffer.concat([
      Buffer.from([0x65]),
      Buffer.alloc(3000, 0x87),
    ])
    const fragments = fuA(big, 1000)
    const frames = feed(d, [
      p(stapA(SPS_264, PPS_264), 0, false),
      ...fragments.map((f, i) => p(f, 0, i === fragments.length - 1)),
    ])
    expect(frames).toHaveLength(1)
    expect(frames[0].data.toString('hex')).toBe(annexB(SPS_264, PPS_264, big))
  })

  it('puts the parameter sets a camera sends apart, at their own timestamp, in front of the keyframe', () => {
    const d = new Depacketizer('h264')
    const p = rtp()
    const frames = feed(d, [
      p(SPS_264, 100),
      p(PPS_264, 100),
      p(IDR_264, 3000),
    ])
    expect(frames).toHaveLength(1)
    expect(frames[0].data.toString('hex')).toBe(annexB(SPS_264, PPS_264, IDR_264))
  })

  it('repeats the latest parameter sets before a keyframe that comes without them', () => {
    const d = new Depacketizer('h264')
    const p = rtp()
    const frames = feed(d, [
      p(stapA(SPS_264, PPS_264, IDR_264), 0),
      p(SLICE_264, 3000),
      p(IDR_264, 6000),
    ])
    expect(frames[2].key).toBe(true)
    expect(frames[2].data.toString('hex')).toBe(annexB(SPS_264, PPS_264, IDR_264))
  })

  it('skips a keyframe whose parameter sets it has never seen', () => {
    const d = new Depacketizer('h264')
    const p = rtp()
    expect(feed(d, [
      p(IDR_264, 0),
      p(SLICE_264, 3000),
    ])).toEqual([])
    expect(d.waitingForKeyframe).toBe(true)
  })

  it('ends a frame when the timestamp changes, without a marker', () => {
    const d = new Depacketizer('h264')
    const p = rtp()
    const frames = feed(d, [
      p(stapA(SPS_264, PPS_264, IDR_264), 0, false),
      p(SLICE_264, 3000, false),
      p(SLICE_264, 6000, false),
    ])
    expect(frames.map(f => f.timestamp)).toEqual([0, 3000])
  })

  it('keeps a delimiter first, ahead of the parameter sets', () => {
    const d = new Depacketizer('h264')
    const p = rtp()
    const aud = Buffer.from([0x09, 0xF0])
    const frames = feed(d, [
      p(stapA(aud, SPS_264, PPS_264, IDR_264), 0),
    ])
    expect(frames[0].data.toString('hex')).toBe(annexB(aud, SPS_264, PPS_264, IDR_264))
  })

  it('after a lost packet, drops the broken frame and those after it until a keyframe', () => {
    const d = new Depacketizer('h264')
    const p = rtp()
    const big = Buffer.concat([
      Buffer.from([0x41]),
      Buffer.alloc(3000, 0x87),
    ])
    const [first, , last] = fuA(big, 1000)
    const frames = feed(d, [
      p(stapA(SPS_264, PPS_264, IDR_264), 0),
      p(first, 3000, false),
      p(last, 3000, true, { skip: 1 }), // the middle fragment was lost
      p(SLICE_264, 6000),
      p(IDR_264, 9000),
      p(SLICE_264, 12000),
    ])
    expect(frames.map(f => [f.key, f.timestamp])).toEqual([
      [true, 0],
      [true, 9000],
      [false, 12000],
    ])
    expect(d.stats).toEqual({ packetsLost: 1, framesBroken: 1, framesSkipped: 1 })
  })

  it('after whole frames are lost, waits for a keyframe', () => {
    const d = new Depacketizer('h264')
    const p = rtp()
    const frames = feed(d, [
      p(stapA(SPS_264, PPS_264, IDR_264), 0),
      p(SLICE_264, 6000, true, { skip: 1 }),
      p(SLICE_264, 9000),
    ])
    expect(frames.map(f => f.timestamp)).toEqual([0])
    expect(d.waitingForKeyframe).toBe(true)
    expect(d.stats.framesBroken).toBe(1)
  })

  it('drops a fragment whose start was lost', () => {
    const d = new Depacketizer('h264')
    const p = rtp()
    const big = Buffer.concat([
      Buffer.from([0x65]),
      Buffer.alloc(2000, 0x87),
    ])
    const [, end] = fuA(big, 1000)
    expect(feed(d, [
      p(stapA(SPS_264, PPS_264), 0, false),
      p(end, 0),
    ])).toEqual([])
    expect(d.stats.framesBroken).toBe(1)
  })

  it('drops a keyframe whose first slice was lost, though the loss came between two frames', () => {
    const d = new Depacketizer('h264')
    const p = rtp()
    const laterSlice = Buffer.from('65400012345678', 'hex') // an IDR slice that is not its picture's first
    const frames = feed(d, [
      p(stapA(SPS_264, PPS_264, IDR_264), 0),
      p(SLICE_264, 3000),
      p(laterSlice, 6000, true, { skip: 1 }), // the IDR's first slice was lost
      p(SLICE_264, 9000),
      p(IDR_264, 12000),
    ])
    expect(frames.map(f => [f.key, f.timestamp])).toEqual([
      [true, 0],
      [false, 3000],
      [true, 12000],
    ])
    expect(d.stats.framesBroken).toBe(2)
  })

  it('keeps a keyframe of several slices whole', () => {
    const d = new Depacketizer('h264')
    const p = rtp()
    const second = Buffer.from('65400012345678', 'hex')
    const frames = feed(d, [
      p(stapA(SPS_264, PPS_264), 0, false),
      p(IDR_264, 0, false),
      p(second, 0),
    ])
    expect(frames[0].data.toString('hex')).toBe(annexB(SPS_264, PPS_264, IDR_264, second))
  })

  it('keeps every PPS a stream uses, and a keyframe\'s own parameter sets as they are', () => {
    const d = new Depacketizer('h264')
    const p = rtp()
    const pps2 = Buffer.from('68ce3c80', 'hex')
    const frames = feed(d, [
      p(stapA(SPS_264, PPS_264, pps2, IDR_264), 0),
      p(IDR_264, 3000),
    ])
    expect(frames[0].data.toString('hex')).toBe(annexB(SPS_264, PPS_264, pps2, IDR_264))
    expect(frames[1].data.toString('hex')).toBe(annexB(SPS_264, PPS_264, pps2, IDR_264))
  })

  it('ignores a duplicate or late packet', () => {
    const d = new Depacketizer('h264')
    const p = rtp()
    const key = p(stapA(SPS_264, PPS_264, IDR_264), 0)
    const frames = feed(d, [
      key,
      key,
      p(SLICE_264, 3000),
    ])
    expect(frames.map(f => f.timestamp)).toEqual([0, 3000])
    expect(d.stats.packetsLost).toBe(0)
  })

  it('counts sequence numbers across the 16-bit wrap', () => {
    const d = new Depacketizer('h264')
    const header = (sequence: number, timestamp: number) => {
      const h = Buffer.alloc(12)
      h[0] = 0x80
      h[1] = 0x80 | 99
      h.writeUInt16BE(sequence, 2)
      h.writeUInt32BE(timestamp, 4)
      return h
    }
    const frames = feed(d, [
      Buffer.concat([
        header(65535, 0),
        stapA(SPS_264, PPS_264, IDR_264),
      ]),
      Buffer.concat([
        header(0, 3000),
        SLICE_264,
      ]),
    ])
    expect(frames).toHaveLength(2)
    expect(d.stats.packetsLost).toBe(0)
  })

  it('waits for a keyframe when told to, as when frames could not be delivered', () => {
    const d = new Depacketizer('h264')
    const p = rtp()
    feed(d, [
      p(stapA(SPS_264, PPS_264, IDR_264), 0),
    ])
    d.skipToKeyframe()
    const frames = feed(d, [
      p(SLICE_264, 3000),
      p(IDR_264, 6000),
    ])
    expect(frames.map(f => [f.key, f.timestamp])).toEqual([
      [true, 6000],
    ])
  })

  it('drops a frame larger than MAX_FRAME_BYTES, and goes on at the next keyframe', () => {
    const d = new Depacketizer('h264')
    const p = rtp()
    const big = Buffer.concat([
      Buffer.from([0x41]),
      Buffer.alloc(MAX_FRAME_BYTES + 1000, 0x87),
    ])
    const fragments = fuA(big, 60_000)
    const frames = feed(d, [
      p(stapA(SPS_264, PPS_264, IDR_264), 0),
      ...fragments.map((f, i) => p(f, 3000, i === fragments.length - 1)),
      p(SLICE_264, 6000),
      p(IDR_264, 9000),
    ])
    expect(frames.map(f => f.timestamp)).toEqual([0, 9000])
    expect(d.stats.framesBroken).toBe(1)
  })

  it('leaves out SEI alone', () => {
    const d = new Depacketizer('h264')
    const p = rtp()
    feed(d, [
      p(stapA(SPS_264, PPS_264, IDR_264), 0),
    ])
    expect(feed(d, [
      p(Buffer.from([0x06, 0x05, 0x01, 0x80]), 3000),
    ])).toEqual([])
  })
})

describe('h.265', () => {
  it('starts at an IDR with its VPS, SPS and PPS, and the codec string', () => {
    const d = new Depacketizer('h265')
    const p = rtp()
    const frames = feed(d, [
      p(TRAIL_265, 0),
      p(ap265(VPS_265, SPS_265, PPS_265), 3000, false),
      p(IDR_265, 3000),
      p(TRAIL_265, 6000),
    ])
    expect(frames.map(f => [f.key, f.timestamp])).toEqual([
      [true, 3000],
      [false, 6000],
    ])
    expect(frames[0].data.toString('hex')).toBe(annexB(VPS_265, SPS_265, PPS_265, IDR_265))
    expect(frames[0].codec).toBe('hvc1.1.6.L93.90')
  })

  it('joins FU fragments, and takes a CRA as a keyframe', () => {
    const d = new Depacketizer('h265')
    const p = rtp()
    const big = Buffer.concat([
      CRA_265.subarray(0, 2),
      Buffer.alloc(2500, 0x89),
    ])
    const fragments = fu265(big, 1000)
    const frames = feed(d, [
      p(ap265(VPS_265, SPS_265, PPS_265), 0, false),
      ...fragments.map((f, i) => p(f, 0, i === fragments.length - 1)),
    ])
    expect(frames).toHaveLength(1)
    expect(frames[0].key).toBe(true)
    expect(frames[0].data.toString('hex')).toBe(annexB(VPS_265, SPS_265, PPS_265, big))
  })

  it('repeats the parameter sets in front of a later keyframe', () => {
    const d = new Depacketizer('h265')
    const p = rtp()
    const frames = feed(d, [
      p(ap265(VPS_265, SPS_265, PPS_265, IDR_265), 0),
      p(TRAIL_265, 3000),
      p(IDR_265, 6000),
    ])
    expect(frames[2].data.toString('hex')).toBe(annexB(VPS_265, SPS_265, PPS_265, IDR_265))
  })

  it('drops a broken frame up to the next keyframe', () => {
    const d = new Depacketizer('h265')
    const p = rtp()
    const big = Buffer.concat([
      TRAIL_265.subarray(0, 2),
      Buffer.alloc(2500, 0x89),
    ])
    const [first, , last] = fu265(big, 1000)
    const frames = feed(d, [
      p(ap265(VPS_265, SPS_265, PPS_265, IDR_265), 0),
      p(first, 3000, false),
      p(last, 3000, true, { skip: 1 }),
      p(TRAIL_265, 6000),
      p(IDR_265, 9000),
    ])
    expect(frames.map(f => f.timestamp)).toEqual([0, 9000])
  })
})

/**
 * Whole frames from a camera's H.264 (RFC 6184) or H.265 (RFC 7798) RTP, for a decoder that takes one access unit at
 * a time, such as a browser's WebCodecs VideoDecoder.
 *
 * A decoder of whole frames has none of WebRTC's repair: it can not ask for a lost packet, and a frame with a piece
 * missing can break every frame after it. So a frame that lost a packet is dropped with every frame after it, up to
 * the next keyframe, and the caller asks the camera for one. Each keyframe carries its parameter sets: a camera that
 * sends them apart, or only now and then, has the latest ones put in front of it.
 */
import type { VideoCodecName } from './hap-stream.js'

import { Buffer } from 'node:buffer'

import { codecString } from './codec-string.js'

const START_CODE = Buffer.from([0, 0, 0, 1])
/** A frame larger than this is dropped: a camera that never ends one must not use up the memory */
export const MAX_FRAME_BYTES = 8 * 1024 * 1024
/** The parameter sets kept of each type: a stream may use several (PPS ids), and a camera may change them */
const KEPT_SETS = 4

const H264 = {
  IDR: 5,
  SPS: 7,
  PPS: 8,
  AUD: 9,
  STAP_A: 24,
  FU_A: 28,
} as const

const H265 = {
  IRAP_FIRST: 16,
  IRAP_LAST: 21,
  VPS: 32,
  SPS: 33,
  PPS: 34,
  AUD: 35,
  AP: 48,
  FU: 49,
} as const

/** One frame, ready for a decoder */
export interface AccessUnit {
  /** Annex B: each NAL unit after a 4-byte start code; a keyframe starts with its parameter sets */
  data: Buffer
  /** A keyframe (H.264 IDR, H.265 IRAP): the decoder can start here */
  key: boolean
  /** The frame's RTP timestamp, in the 90 kHz video clock */
  timestamp: number
  /** The WebCodecs codec string, from the keyframe's SPS: `avc1.PPCCLL` or `hvc1.…` */
  codec?: string
}

/** What a depacketizer lost or left out, for the log */
export interface DepacketizerStats {
  /** Packets missing from the sequence */
  packetsLost: number
  /** Frames dropped because a packet of theirs was lost or could not be read */
  framesBroken: number
  /** Frames dropped while waiting for a keyframe */
  framesSkipped: number
}

/** The RTP payload, skipping the CSRC list, header extension and padding. Undefined when it is not RTP or empty. */
export function rtpPayload(packet: Buffer): Buffer | undefined {
  if (packet.length < 12 || (packet[0] >> 6) !== 2) {
    return undefined
  }
  let start = 12 + 4 * (packet[0] & 0x0F)
  if (packet[0] & 0x10) {
    if (packet.length < start + 4) {
      return undefined
    }
    start += 4 + 4 * packet.readUInt16BE(start + 2)
  }
  let end = packet.length
  if (packet[0] & 0x20) {
    end -= packet[packet.length - 1]
  }
  return start < end
    ? packet.subarray(start, end)
    : undefined
}

/** The NAL units of an aggregation packet: a 16-bit size before each. Undefined when the sizes do not fit. */
function splitAggregate(payload: Buffer, headerSize: number): Buffer[] | undefined {
  const nals: Buffer[] = []
  let offset = headerSize
  while (offset < payload.length) {
    if (offset + 2 > payload.length) {
      return undefined
    }
    const size = payload.readUInt16BE(offset)
    offset += 2
    if (size === 0 || offset + size > payload.length) {
      return undefined
    }
    nals.push(payload.subarray(offset, offset + size))
    offset += size
  }
  return nals.length
    ? nals
    : undefined
}

/**
 * Collects the RTP packets of one camera's video into whole frames. Packets are given in the order they arrive;
 * one that arrives late, after a later one, is dropped as lost.
 */
export class Depacketizer {
  private readonly hevc: boolean
  private nals: Buffer[] = []
  private timestamp?: number
  private lastSequence?: number
  private broken = false
  /** The payload bytes of the frame being collected */
  private size = 0
  /** The NAL unit being put together from fragments */
  private fragment?: Buffer[]
  private waiting = true
  /** The latest distinct parameter sets of each NAL type, the newest last */
  private readonly parameterSets = new Map<number, Buffer[]>()
  private readonly counts: DepacketizerStats = { packetsLost: 0, framesBroken: 0, framesSkipped: 0 }

  constructor(public readonly codec: VideoCodecName) {
    this.hevc = codec === 'h265'
  }

  /** True until a keyframe comes: at the start, and after a loss. The caller should ask the camera for a keyframe. */
  public get waitingForKeyframe(): boolean {
    return this.waiting
  }

  public get stats(): DepacketizerStats {
    return { ...this.counts }
  }

  /**
   * From now on, drop every frame up to the next keyframe, as after a loss: for when frames could not be delivered,
   * or the viewer's decoder lost its place.
   */
  public skipToKeyframe(): void {
    this.waiting = true
  }

  /**
   * Takes one plain (decrypted) RTP packet. Returns the frames it completes: none, the one before it (its timestamp
   * changed), and its own (it has the marker bit).
   */
  public push(packet: Buffer): AccessUnit[] {
    const payload = rtpPayload(packet)
    if (!payload) {
      return []
    }
    const sequence = packet.readUInt16BE(2)
    const timestamp = packet.readUInt32BE(4)
    const marker = (packet[1] & 0x80) !== 0
    const frames: AccessUnit[] = []

    if (this.lastSequence !== undefined) {
      const step = (sequence - this.lastSequence) & 0xFFFF
      if (step === 0 || step >= 0x8000) {
        return frames // a duplicate, or late: its place has already been taken as lost
      }
      if (step > 1) {
        // The frames after a loss may refer to what was lost: none is shown until a keyframe
        this.counts.packetsLost += step - 1
        this.waiting = true
        if (this.timestamp === undefined) {
          this.counts.framesBroken++ // whole frames were lost between two
        } else {
          this.broken = true // the frame being collected lost a piece
        }
      }
    }
    this.lastSequence = sequence

    if (this.timestamp !== undefined && timestamp !== this.timestamp) {
      const frame = this.finish()
      if (frame) {
        frames.push(frame)
      }
    }
    this.timestamp = timestamp
    this.read(payload)
    if (marker) {
      const frame = this.finish()
      if (frame) {
        frames.push(frame)
      }
    }
    return frames
  }

  private nalType(nal: Buffer): number {
    return this.hevc
      ? (nal[0] >> 1) & 0x3F
      : nal[0] & 0x1F
  }

  /** Adds the NAL units of one payload to the frame */
  private read(payload: Buffer): void {
    this.size += payload.length
    if (this.size > MAX_FRAME_BYTES) {
      this.broken = true
      this.nals = []
      this.fragment = undefined
      return
    }
    const type = this.nalType(payload)
    if (this.hevc) {
      if (payload.length < 3) {
        this.broken = true
      } else if (type < H265.AP) {
        this.nals.push(payload)
      } else if (type === H265.AP) {
        this.aggregate(splitAggregate(payload, 2))
      } else if (type === H265.FU) {
        const header = payload[2]
        const nalHeader = Buffer.from([(payload[0] & 0x81) | ((header & 0x3F) << 1), payload[1]])
        this.fragmentUnit(header & 0x80, header & 0x40, nalHeader, payload.subarray(3))
      } else {
        this.broken = true // PACI, or a type this does not read
      }
      return
    }
    if (type >= 1 && type <= 23) {
      this.nals.push(payload)
    } else if (type === H264.STAP_A) {
      this.aggregate(splitAggregate(payload, 1))
    } else if (type === H264.FU_A && payload.length >= 2) {
      const header = payload[1]
      const nalHeader = Buffer.from([(payload[0] & 0xE0) | (header & 0x1F)])
      this.fragmentUnit(header & 0x80, header & 0x40, nalHeader, payload.subarray(2))
    } else {
      this.broken = true // STAP-B, MTAP, FU-B: interleaved modes a HAP camera does not use
    }
  }

  private aggregate(nals: Buffer[] | undefined): void {
    if (nals) {
      this.nals.push(...nals)
    } else {
      this.broken = true
    }
  }

  private fragmentUnit(start: number, end: number, nalHeader: Buffer, data: Buffer): void {
    if (start) {
      this.fragment = [nalHeader, data]
    } else if (this.fragment) {
      this.fragment.push(data)
    } else {
      this.broken = true // the start of the NAL unit was lost
      return
    }
    if (end) {
      this.nals.push(Buffer.concat(this.fragment))
      this.fragment = undefined
    }
  }

  private isParameterSet(type: number): boolean {
    return this.hevc
      ? type === H265.VPS || type === H265.SPS || type === H265.PPS
      : type === H264.SPS || type === H264.PPS
  }

  /**
   * Whether a slice is the first of its picture: H.264's first_mb_in_slice is 0 (a single 1 bit), H.265's
   * first_slice_segment_in_pic_flag is set. A frame that does not start with one lost its start.
   */
  private startsPicture(nal: Buffer, type: number): boolean {
    if (this.hevc) {
      return nal.length > 2 && (nal[2] & 0x80) !== 0
    }
    if (type !== 1 && type !== 5) {
      return true // data partitions, which a HAP camera does not send: not checked
    }
    return nal.length > 1 && (nal[1] & 0x80) !== 0
  }

  /** Keeps a parameter set, newest last, without repeats */
  private keepParameterSet(type: number, nal: Buffer): void {
    const kept = (this.parameterSets.get(type) ?? []).filter(set => !set.equals(nal))
    kept.push(Buffer.from(nal))
    this.parameterSets.set(type, kept.slice(-KEPT_SETS))
  }

  private isKeyframe(type: number): boolean {
    return this.hevc
      ? type >= H265.IRAP_FIRST && type <= H265.IRAP_LAST
      : type === H264.IDR
  }

  /** The parameter set types a keyframe needs, in the order they go in front of it */
  private get neededSets(): number[] {
    return this.hevc
      ? [H265.VPS, H265.SPS, H265.PPS]
      : [H264.SPS, H264.PPS]
  }

  /** Ends the frame being collected. Returns it when it is whole and decodable from what came before. */
  private finish(): AccessUnit | undefined {
    const nals = this.nals
    const timestamp = this.timestamp as number
    const broken = this.broken || Boolean(this.fragment)
    this.nals = []
    this.timestamp = undefined
    this.fragment = undefined
    this.broken = false
    this.size = 0
    if (broken) {
      this.counts.framesBroken++
      this.waiting = true
      return undefined
    }
    if (!nals.length) {
      return undefined
    }
    const types = nals.map(nal => this.nalType(nal))
    types.forEach((type, i) => {
      if (this.isParameterSet(type)) {
        this.keepParameterSet(type, nals[i])
      }
    })
    const key = types.some(type => this.isKeyframe(type))
    const first = types.findIndex(type => this.isPicture(type))
    if (first < 0) {
      return undefined // parameter sets, SEI or delimiters alone: kept for the keyframe they belong to
    }
    if (!this.startsPicture(nals[first], types[first])) {
      // Its first slices were lost, which a loss between two frames does not show: a keyframe would show in part
      this.counts.framesBroken++
      this.waiting = true
      return undefined
    }
    if (!key && this.waiting) {
      this.counts.framesSkipped++
      return undefined
    }
    let units = nals
    if (key) {
      if (this.neededSets.some(type => !this.parameterSets.has(type))) {
        // A keyframe whose parameter sets have never been seen can not be decoded: wait for the next one
        this.counts.framesSkipped++
        this.waiting = true
        return undefined
      }
      // Delimiter first, then the parameter sets in order, each type the frame's own or else those kept, then the rest
      const delimiter = this.hevc
        ? H265.AUD
        : H264.AUD
      const own = (type: number) => nals.filter((_, i) => types[i] === type)
      units = [
        ...own(delimiter),
        ...this.neededSets.flatMap(type => own(type).length
          ? own(type)
          : this.parameterSets.get(type) as Buffer[]),
        ...nals.filter((_, i) => types[i] !== delimiter && !this.isParameterSet(types[i])),
      ]
      this.waiting = false
    }
    const sps = this.parameterSets.get(this.hevc
      ? H265.SPS
      : H264.SPS)?.at(-1)
    return {
      data: Buffer.concat(units.flatMap(nal => [START_CODE, nal])),
      key,
      timestamp,
      ...(key && sps
        ? {
            codec: codecString(this.codec, sps),
          }
        : {}),
    }
  }

  /** Whether a NAL unit type is part of a picture (a slice), rather than SEI, a delimiter or a parameter set */
  private isPicture(type: number): boolean {
    return this.hevc
      ? type <= 31
      : type >= 1 && type <= 5
  }
}

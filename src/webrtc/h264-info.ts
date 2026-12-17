/**
 * The profile and level of an H.264 stream, read from its SPS (NAL type 7) in an RTP packet.
 *
 * Ported from homebridge-alexa (https://github.com/NorthernMan54/homebridge-alexa, src/lib/camera/bridge.js).
 */
import type { Buffer } from 'node:buffer'

export interface H264StreamInfo {
  /** profile_idc: 66 baseline, 77 main, 100 high */
  profile: number
  /** level_idc: 41 is level 4.1 (1080p) */
  level: number
}

/** Where the payload starts in an RTP packet; -1 when the packet is too short to say */
function payloadOffset(rtp: Buffer): number {
  if (rtp.length < 13) {
    return -1
  }
  let offset = 12 + 4 * (rtp[0] & 0x0F)
  if (rtp[0] & 0x10) {
    if (rtp.length < offset + 4) {
      return -1
    }
    offset += 4 + 4 * rtp.readUInt16BE(offset + 2)
  }
  return offset < rtp.length
    ? offset
    : -1
}

/** The profile and level of the SPS in an RTP packet, alone or in a STAP-A; undefined when the packet carries none */
export function h264StreamInfo(rtp: Buffer): H264StreamInfo | undefined {
  const offset = payloadOffset(rtp)
  if (offset < 0 || rtp.length < offset + 4) {
    return undefined
  }
  const fromSps = (at: number): H264StreamInfo => ({ profile: rtp[at + 1], level: rtp[at + 3] })
  const type = rtp[offset] & 0x1F
  if (type === 7) {
    return fromSps(offset)
  }
  if (type === 24) {
    for (let pos = offset + 1; pos + 2 < rtp.length; pos += 2 + rtp.readUInt16BE(pos)) {
      if ((rtp[pos + 2] & 0x1F) === 7 && pos + 2 + 3 < rtp.length) {
        return fromSps(pos + 2)
      }
    }
  }
  return undefined
}

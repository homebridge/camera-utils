/**
 * The codec string a WebCodecs VideoDecoder is configured with, read from a stream's sequence parameter set.
 */
import type { Buffer } from 'node:buffer'
import type { VideoCodecName } from './hap-stream.js'

const hex2 = (byte: number) => byte.toString(16).padStart(2, '0')

/** The bytes of a NAL unit without its emulation prevention bytes (the 3 in 00 00 03), up to `length` of them */
function unescape(nal: Buffer, from: number, length: number): number[] {
  const out: number[] = []
  let zeros = 0
  for (let i = from; i < nal.length && out.length < length; i++) {
    const byte = nal[i]
    if (zeros >= 2 && byte === 3) {
      zeros = 0
      continue
    }
    zeros = byte === 0
      ? zeros + 1
      : 0
    out.push(byte)
  }
  return out
}

function reverseBits32(value: number): number {
  let reversed = 0
  for (let bit = 0; bit < 32; bit++) {
    reversed = (reversed << 1) | ((value >>> bit) & 1)
  }
  return reversed >>> 0
}

/**
 * `avc1.PPCCLL` (RFC 6381): profile_idc, the constraint flags and level_idc, the three bytes after an H.264 SPS's
 * NAL header. Undefined when the SPS is too short.
 * @param sps - the SPS NAL unit, from its header on, without a start code
 */
export function avcCodecString(sps: Buffer): string | undefined {
  const bytes = unescape(sps, 1, 3)
  return bytes.length === 3
    ? `avc1.${bytes.map(hex2).join('')}`
    : undefined
}

/**
 * `hvc1.P.C.TL.B…` (ISO/IEC 14496-15, annex E): profile space and profile, the compatibility flags (bit-reversed),
 * tier and level, and the constraint bytes without trailing zeros, from an H.265 SPS's general profile_tier_level.
 * Undefined when the SPS is too short.
 * @param sps - the SPS NAL unit, from its two-byte header on, without a start code
 */
export function hevcCodecString(sps: Buffer): string | undefined {
  // After the header: sps_video_parameter_set_id, sps_max_sub_layers_minus1 and the nesting flag in one byte, then
  // 12 bytes of general profile, tier and level
  const bytes = unescape(sps, 2, 13).slice(1)
  if (bytes.length < 12) {
    return undefined
  }
  const space = bytes[0] >> 6
  const tier = (bytes[0] >> 5) & 1
  const profile = bytes[0] & 0x1F
  const compatibility = ((bytes[1] << 24) | (bytes[2] << 16) | (bytes[3] << 8) | bytes[4]) >>> 0
  const constraints = bytes.slice(5, 11)
  while (constraints.length && constraints.at(-1) === 0) {
    constraints.pop()
  }
  const hex = (value: number) => value.toString(16).toUpperCase()
  return [
    'hvc1',
    `${space
      ? 'ABC'[space - 1]
      : ''}${profile}`,
    hex(reverseBits32(compatibility)),
    `${tier
      ? 'H'
      : 'L'}${bytes[11]}`,
    ...constraints.map(hex),
  ].join('.')
}

/** The codec string for a stream's SPS, of either codec */
export function codecString(codec: VideoCodecName, sps: Buffer): string | undefined {
  return codec === 'h265'
    ? hevcCodecString(sps)
    : avcCodecString(sps)
}

import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { getPayloadType, getSsrc, isRtpMessagePayloadType } from '../src/index.js'

// Builds a minimal 12-byte RTP/RTCP-like header. Byte 1 holds the payload type (RTP) or packet type (RTCP).
function buildPacket(byte1: number, ssrc: number, rtcpOffsetSsrc = false): Buffer {
  const buf = Buffer.alloc(12)
  buf[0] = 0x80
  buf[1] = byte1
  buf.writeUInt32BE(ssrc, rtcpOffsetSsrc ? 4 : 8)
  return buf
}

describe('rtp Utils', () => {
  describe('getPayloadType', () => {
    it('should read the payload type from the lower 7 bits of byte 1', () => {
      expect(getPayloadType(buildPacket(110, 1))).toEqual(110)
    })

    it('should ignore the marker bit', () => {
      // 0x80 marker bit set + payload type 96
      expect(getPayloadType(buildPacket(0x80 | 96, 1))).toEqual(96)
    })

    it('should throw for an empty buffer', () => {
      expect(() => getPayloadType(Buffer.alloc(0))).toThrow()
    })
  })

  describe('isRtpMessagePayloadType', () => {
    it('should treat PCMU (0) as RTP', () => {
      expect(isRtpMessagePayloadType(0)).toEqual(true)
    })

    it('should treat dynamic payload types above 90 as RTP', () => {
      expect(isRtpMessagePayloadType(91)).toEqual(true)
      expect(isRtpMessagePayloadType(110)).toEqual(true)
    })

    it('should treat RTCP-range payload types (1-90) as not RTP', () => {
      expect(isRtpMessagePayloadType(1)).toEqual(false)
      expect(isRtpMessagePayloadType(72)).toEqual(false)
      expect(isRtpMessagePayloadType(90)).toEqual(false)
    })
  })

  describe('getSsrc', () => {
    it('should read the SSRC at offset 8 for RTP packets', () => {
      expect(getSsrc(buildPacket(110, 0xDEADBEEF))).toEqual(0xDEADBEEF)
    })

    it('should read the SSRC at offset 4 for RTCP packets', () => {
      // RTCP Sender Report (200) -> payload type 72, which is not RTP
      expect(getSsrc(buildPacket(200, 0x12345678, true))).toEqual(0x12345678)
    })

    it('should return null when the buffer is too short to hold an SSRC', () => {
      // RTP packet needs at least 12 bytes; 8 bytes is not enough for offset 8
      const short = Buffer.from([0x80, 110, 0, 1, 0, 0, 0, 0])
      expect(getSsrc(short)).toBeNull()
    })

    it('should return null for an empty buffer', () => {
      expect(getSsrc(Buffer.alloc(0))).toBeNull()
    })
  })
})

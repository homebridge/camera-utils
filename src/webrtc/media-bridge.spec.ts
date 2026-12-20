import type { CameraStreamLike } from './media-bridge.js'
import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { RTCPeerConnection } from 'werift'
import { WebRTCBridge } from './media-bridge.js'

const stream: CameraStreamLike = {
  host: '127.0.0.1',
  name: 'Test',
  audioCodecs: async () => [],
  setup: async ({ videoPort }) => ({
    address: '127.0.0.1',
    videoPort,
    audioPort: videoPort,
    ssrc: 1,
    audioSsrc: 2,
    srtpKey: Buffer.alloc(16, 1),
    srtpSalt: Buffer.alloc(14, 2),
    audioSrtpKey: Buffer.alloc(16, 1),
    audioSrtpSalt: Buffer.alloc(14, 2),
  }),
  start: async () => {},
}

async function offer(): Promise<string> {
  const pc = new RTCPeerConnection({ iceServers: [], iceUseDefaultStunServer: false })
  pc.addTransceiver('video', { direction: 'recvonly' })
  pc.addTransceiver('audio', { direction: 'recvonly' })
  const description = await pc.createOffer()
  await pc.setLocalDescription(description)
  const sdp = pc.localDescription?.sdp ?? ''
  await pc.close()
  return sdp
}

const candidates = (sdp: string) => sdp.split(/\r?\n/).filter(l => l.startsWith('a=candidate'))

describe('webRTCBridge ICE options', () => {
  it('binds ICE to the interface asked for', async () => {
    const bridge = new WebRTCBridge({ sessionId: 'a', stream, iceInterface: '127.0.0.1' })
    const answer = await bridge.answer(await offer())
    await bridge.close()
    const found = candidates(answer)
    expect(found.length).toBeGreaterThan(0)
    expect(found.every(c => c.includes(' 127.0.0.1 '))).toBe(true)
  })

  it('answers with host candidates only when no ICE servers are given', async () => {
    const bridge = new WebRTCBridge({ sessionId: 'b', stream })
    const answer = await bridge.answer(await offer())
    await bridge.close()
    expect(candidates(answer).every(c => c.includes(' typ host'))).toBe(true)
  })

  it('does not wait past its gathering budget for an unreachable STUN server', async () => {
    const bridge = new WebRTCBridge({
      sessionId: 'c',
      stream,
      iceInterface: '127.0.0.1',
      iceServers: [
        { urls: 'stun:127.0.0.1:9' },
      ],
    })
    const started = Date.now()
    const answer = await bridge.answer(await offer())
    await bridge.close()
    expect(Date.now() - started).toBeLessThan(4000)
    expect(candidates(answer).length).toBeGreaterThan(0)
  }, 10_000)
})

describe('webRTCBridge stalls', () => {
  it('reports why, then a stalled state, when the camera sends no video', async () => {
    const reports: string[][] = []
    const states: string[] = []
    const bridge = new WebRTCBridge({
      sessionId: 'd',
      stream,
      mediaTimeout: 200,
      onStall: (what, why) => reports.push([what, why]),
    })
    bridge.onConnectionState(state => states.push(state))
    await bridge.answer(await offer())
    await new Promise(resolve => setTimeout(resolve, 1500))
    await bridge.close()
    expect(states).toContain('stalled')
    expect(reports).toHaveLength(1)
    expect(reports[0][1]).toBe('the camera stopped streaming')
  }, 10_000)
})

describe('webRTCBridge audio sample rate', () => {
  async function startedAudio(sampleRates: number[]): Promise<unknown> {
    let audio: unknown
    const bridge = new WebRTCBridge({
      sessionId: `rate-${sampleRates.join('-')}`,
      iceInterface: '127.0.0.1',
      stream: {
        ...stream,
        audioCodecs: async () => [
          { codec: 'opus', sampleRates },
        ],
        start: async (options) => {
          audio = options.audio
        },
      },
    })
    await bridge.answer(await offer())
    await bridge.close()
    return audio
  }

  it('asks a classic camera for its highest rate up to 24 kHz', async () => {
    expect(await startedAudio([8, 16, 24])).toEqual({ codec: 'opus', sampleRate: 24 })
  })

  it('takes the rate an iOS 27 camera offers above 24 kHz, so Opus timestamps are not stretched', async () => {
    expect(await startedAudio([48])).toEqual({ codec: 'opus', sampleRate: 48 })
  })
})

describe('webRTCBridge converted video', () => {
  const rtp = (seq: number, ts: number, payload: number[], marker = false) => {
    const header = Buffer.alloc(12)
    header[0] = 0x80
    header[1] = (marker ? 0x80 : 0) | 96
    header.writeUInt16BE(seq, 2)
    header.writeUInt32BE(ts, 4)
    header.writeUInt32BE(1, 8)
    return Buffer.concat([
      header,
      Buffer.from(payload),
    ])
  }
  const sps = [0x67, 0x42, 0x00, 0x1F]
  const pps = [0x68, 0xCE, 0x3C, 0x80]
  const idr = [0x65, 0x88, 0x84, 0x00]
  const nalType = (p: Buffer) => p[12] & 0x1F

  it('is held until the viewer connects, from the latest keyframe, with its SPS and PPS before each keyframe', () => {
    const bridge = new WebRTCBridge({ sessionId: 'converted', stream })
    const internals = bridge as unknown as { onConvertedVideo: (p: Buffer) => void, held: Buffer[] }
    // an encoder that sends SPS and PPS with its first keyframe only
    internals.onConvertedVideo(rtp(1, 1000, sps))
    internals.onConvertedVideo(rtp(2, 1000, pps))
    internals.onConvertedVideo(rtp(3, 1000, idr, true))
    internals.onConvertedVideo(rtp(4, 4000, [0x41, 0x9A, 0x02, 0x00], true))
    internals.onConvertedVideo(rtp(5, 7000, idr, true))
    // the second keyframe, with the SPS and PPS put back in front of it in a STAP-A
    expect(internals.held.map(nalType)).toEqual([24, 5])
    void bridge.close()
  })
})

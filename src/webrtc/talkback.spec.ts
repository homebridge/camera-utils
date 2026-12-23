/** Two-way audio: a werift viewer talks, and a fake iOS 27 camera must be able to decrypt what reaches its speaker. */
import type { CameraStreamLike } from './media-bridge.js'
import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'
import dgram from 'node:dgram'
import { describe, expect, it } from 'vitest'
import { MediaStreamTrack, RTCPeerConnection, RTCRtpCodecParameters, RtpHeader, RtpPacket, SrtpSession } from 'werift'
import { WebRTCBridge } from './media-bridge.js'
import { TalkbackForwarder } from './talkback.js'

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const VOICE = Buffer.from('an opus packet with a voice in it')
const OUR_SSRC = 0xFEDCBA98

describe('talkbackForwarder', () => {
  const header = (ssrc: number, sequenceNumber: number, timestamp: number) => ({
    ssrc,
    sequenceNumber,
    timestamp,
    marker: false,
  })

  it('sends under the SSRC and payload type the camera expects', () => {
    expect(new TalkbackForwarder(7, 110).convert(header(1, 5, 960), VOICE)).toEqual({
      ssrc: 7,
      payloadType: 110,
      sequenceNumber: 5,
      timestamp: 960,
      marker: false,
    })
  })

  it('drops packets without sound', () => {
    expect(new TalkbackForwarder(7, 110).convert(header(1, 5, 960), Buffer.from([0xF8]))).toBeUndefined()
  })

  it('continues across a new viewer SSRC, and across the wrap', () => {
    const forwarder = new TalkbackForwarder(7, 110)
    forwarder.convert(header(1, 65535, 0xFFFFFFFF), VOICE)
    expect(forwarder.convert(header(2, 300, 5000), VOICE)).toMatchObject({ sequenceNumber: 0, timestamp: 959 })
    expect(forwarder.convert(header(2, 302, 6920), VOICE)).toMatchObject({ sequenceNumber: 2, timestamp: 2879 })
  })
})

async function talk({ talkback, tiers = true, direction = 'sendrecv' as 'sendrecv' | 'recvonly' }: { talkback?: boolean, tiers?: boolean, direction?: 'sendrecv' | 'recvonly' }) {
  const theirKey = crypto.randomBytes(16)
  const theirSalt = crypto.randomBytes(14)
  const heard: RtpPacket[] = []
  let refused = 0
  const socket = dgram.createSocket('udp4')
  const camera: CameraStreamLike = {
    host: '127.0.0.1',
    name: 'Doorbell',
    encryptsWithOwnKey: tiers,
    videoSsrcOurs: 1,
    audioSsrcOurs: tiers
      ? OUR_SSRC
      : undefined,
    audioPayloadType: 110,
    audioCodecs: async () => [
      {
        codec: 'opus',
        sampleRates: [48],
      },
    ],
    setup: ({ srtpKey, srtpSalt }) => new Promise((resolve) => {
      const inbound = new SrtpSession({
        keys: {
          localMasterKey: theirKey,
          localMasterSalt: theirSalt,
          remoteMasterKey: srtpKey,
          remoteMasterSalt: srtpSalt,
        },
        profile: 1,
      })
      socket.on('message', (msg) => {
        if ((msg[1] & 0x7F) !== 110) {
          return // our RTCP
        }
        try {
          heard.push(RtpPacket.deSerialize(inbound.decrypt(msg)))
        } catch {
          refused++
        }
      })
      socket.bind(0, '127.0.0.1', () => {
        const port = socket.address().port
        resolve({
          address: '127.0.0.1',
          videoPort: port,
          audioPort: port,
          ssrc: 4242,
          audioSsrc: 4343,
          srtpKey: theirKey,
          srtpSalt: theirSalt,
          audioSrtpKey: theirKey,
          audioSrtpSalt: theirSalt,
        })
      })
    }),
    start: async () => {},
  }
  const pc = new RTCPeerConnection({
    iceServers: [],
    iceUseIpv6: false,
    bundlePolicy: 'max-bundle',
    codecs: {
      video: [
        new RTCRtpCodecParameters({ mimeType: 'video/H264', clockRate: 90_000, parameters: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f' }),
      ],
      audio: [
        new RTCRtpCodecParameters({ mimeType: 'audio/opus', clockRate: 48_000, channels: 2 }),
      ],
    },
  })
  const microphone = new MediaStreamTrack({ kind: 'audio' })
  pc.addTransceiver(direction === 'sendrecv'
    ? microphone
    : 'audio', { direction })
  pc.addTransceiver('video', { direction: 'recvonly' })
  await pc.setLocalDescription(await pc.createOffer())
  const bridge = new WebRTCBridge({ sessionId: 'talk', stream: camera, talkback })
  const answer = await bridge.answer(pc.localDescription?.sdp ?? '')
  await pc.setRemoteDescription({ type: 'answer', sdp: answer })
  await wait(500)
  if (direction === 'sendrecv') {
    for (let i = 0; i < 20; i++) {
      microphone.writeRtp(new RtpPacket(new RtpHeader({
        payloadType: 111,
        ssrc: 99,
        sequenceNumber: 65530 + i & 0xFFFF,
        timestamp: 960 * i,
      }), VOICE))
      await wait(5)
    }
    await wait(200)
  }
  const { talkbackPackets } = bridge.stats
  const { talkback: carried } = bridge
  await bridge.close()
  await pc.close()
  socket.close()
  const audio = answer.split(/^m=/m).find(section => section.startsWith('audio')) ?? ''
  return {
    heard,
    refused,
    carried,
    talkbackPackets,
    direction: /^a=(sendrecv|sendonly|recvonly|inactive)/m.exec(audio)?.[1],
  }
}

describe('two-way audio', () => {
  it('carries the viewer\'s voice to the camera, encrypted under the key the camera was given', async () => {
    const result = await talk({ talkback: true })
    expect(result.direction).toBe('sendrecv')
    expect(result.carried).toBe(true)
    expect(result.refused).toBe(0)
    expect(result.heard.length).toBeGreaterThan(15)
    expect(result.talkbackPackets).toBe(result.heard.length)
    expect(result.heard.every(p => p.header.ssrc === OUR_SSRC && p.header.payloadType === 110 && p.payload.equals(VOICE))).toBe(true)
  }, 15_000)

  it.each([
    [
      'talkback is not asked for',
      { talkback: false },
    ],
    [
      'the camera is a classic one',
      { talkback: true, tiers: false },
    ],
    [
      'the viewer does not offer to send audio',
      { talkback: true, direction: 'recvonly' as const },
    ],
  ])('stays one-way when %s', async (_, options) => {
    const result = await talk(options)
    expect(result.direction).toBe('sendonly')
    expect(result.carried).toBe(false)
    expect(result.heard).toEqual([])
  }, 15_000)
})

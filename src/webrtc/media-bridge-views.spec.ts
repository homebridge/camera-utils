/**
 * End-to-end views through the bridge: a fake camera sends SRTP H.264 over UDP, a werift peer plays the viewer.
 * Ported from homebridge-alexa's bridge tests, for the options added for it.
 */
import type { CameraBridgeOptions, CameraStreamLike } from './media-bridge.js'
import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'
import dgram from 'node:dgram'
import { describe, expect, it } from 'vitest'
import { RTCPeerConnection, RTCRtpCodecParameters, RtpHeader, SrtcpSession, SrtpSession } from 'werift'
import { canConvertVideo, findFfmpeg } from './ffmpeg.js'
import { WebRTCBridge } from './media-bridge.js'

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

interface FakeCamera extends CameraStreamLike {
  timer?: ReturnType<typeof setInterval>
  socket?: dgram.Socket
  stopCamera: () => void
  /** Our RTCP packets that decrypted under the key the camera answered */
  rtcpReceived: number
}

/**
 * A classic camera: answers with a key of its own, and sends under the key it was given, or under its own with
 * `ownKey` (as homebridge-ring-secure-video does); `sps` puts an SPS (profile, level) ahead of each keyframe
 */
function fakeCamera({ sps, loseKeyframes = false, ownKey: sendsUnderOwnKey = false }: { sps?: { profile: number, level: number }, loseKeyframes?: boolean, ownKey?: boolean } = {}): FakeCamera {
  const ownKey = crypto.randomBytes(16)
  const ownSalt = crypto.randomBytes(14)
  let target: { address: string, videoPort: number } | undefined
  let srtp: SrtpSession | undefined
  const camera: FakeCamera = {
    rtcpReceived: 0,
    host: '127.0.0.1',
    name: 'Driveway',
    audioCodecs: async () => [
      {
        codec: 'opus',
        sampleRates: [16, 24],
      },
    ],
    setup: ({ address, videoPort, srtpKey, srtpSalt }) => new Promise((resolve) => {
      target = { address, videoPort }
      const both = (k: Buffer, s: Buffer) => ({
        localMasterKey: k,
        localMasterSalt: s,
        remoteMasterKey: k,
        remoteMasterSalt: s,
      })
      srtp = new SrtpSession({
        keys: sendsUnderOwnKey
          ? both(ownKey, ownSalt)
          : both(srtpKey, srtpSalt),
        profile: 1,
      })
      const srtcp = new SrtcpSession({
        keys: both(ownKey, ownSalt),
        profile: 1,
      })
      camera.socket = dgram.createSocket('udp4')
      camera.socket.on('message', (msg) => {
        try {
          srtcp.decrypt(msg)
          camera.rtcpReceived++
        } catch { /* RTCP under another key */ }
      })
      camera.socket.bind(0, '127.0.0.1', () => resolve({
        address: '127.0.0.1',
        videoPort: (camera.socket as dgram.Socket).address().port,
        audioPort: (camera.socket as dgram.Socket).address().port,
        ssrc: 4242,
        audioSsrc: 4343,
        srtpKey: ownKey,
        srtpSalt: ownSalt,
        audioSrtpKey: ownKey,
        audioSrtpSalt: ownSalt,
      }))
    }),
    start: async () => {
      let sequenceNumber = 100
      let timestamp = 0
      let frame = 0
      camera.timer = setInterval(() => {
        const spsNal = sps && Buffer.from([
          0x67,
          sps.profile,
          0x00,
          sps.level,
          0xAC,
        ])
        const keyframe = frame % 10 === 0
        const payload = keyframe
          ? (spsNal
              ? Buffer.concat([
                  Buffer.from([0x78, 0x00, spsNal.length]),
                  spsNal,
                  Buffer.from([0x00, 0x04, 0x65, 0x88, 0x84, 0x00]),
                ])
              : Buffer.from([0x65, 0x88, 0x84, 0x00]))
          : Buffer.from([0x41, 0x9A, 0x02, 0x00])
        const header = new RtpHeader({
          payloadType: 99,
          ssrc: 4242,
          sequenceNumber: sequenceNumber++,
          timestamp: (timestamp += 3000),
          marker: true,
        })
        if (!(loseKeyframes && keyframe) && srtp && target) { // a lost keyframe still uses up its sequence number
          camera.socket?.send(srtp.encrypt(payload, header), target.videoPort, target.address)
        }
        frame++
      }, 33)
    },
    stopCamera: () => {
      clearInterval(camera.timer)
      camera.socket?.close()
    },
  }
  return camera
}

function viewer() {
  const pc = new RTCPeerConnection({
    iceServers: [],
    iceUseIpv6: false,
    bundlePolicy: 'max-bundle',
    codecs: {
      video: [
        new RTCRtpCodecParameters({
          mimeType: 'video/H264',
          clockRate: 90000,
          rtcpFeedback: [
            { type: 'nack' },
            { type: 'nack', parameter: 'pli' },
          ],
          parameters: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
        }),
      ],
      audio: [
        new RTCRtpCodecParameters({ mimeType: 'audio/opus', clockRate: 48_000, channels: 2 }),
      ],
    },
  })
  const received = { packets: 0, ssrc: 0 }
  pc.addTransceiver('audio', { direction: 'recvonly' })
  const video = pc.addTransceiver('video', { direction: 'recvonly' })
  video.onTrack.subscribe((track) => {
    track.onReceiveRtp.subscribe((rtp) => {
      received.ssrc = rtp.header.ssrc
      received.packets++
    })
  })
  // Keeps asking for a keyframe, as an Echo does while it can't decode
  const askForKeyframes = (ms: number) => {
    const timer = setInterval(() => received.ssrc && video.receiver.sendRtcpPLI(received.ssrc), 200)
    return new Promise<void>(resolve => setTimeout(() => {
      clearInterval(timer)
      resolve()
    }, ms))
  }
  return { pc, received, askForKeyframes }
}

async function view(camera: FakeCamera, options: Partial<CameraBridgeOptions>, during: (v: ReturnType<typeof viewer>, bridge: WebRTCBridge) => Promise<void>) {
  const peer = viewer()
  await peer.pc.setLocalDescription(await peer.pc.createOffer())
  const stalls: string[][] = []
  const infos: string[] = []
  const states: string[] = []
  const bridge = new WebRTCBridge({
    sessionId: 'view',
    stream: camera,
    onStall: (what, why) => stalls.push([what, why]),
    info: m => infos.push(m),
    ...options,
  })
  bridge.onConnectionState(state => states.push(state))
  await peer.pc.setRemoteDescription({ type: 'answer', sdp: await bridge.answer(peer.pc.localDescription?.sdp ?? '') })
  await during(peer, bridge)
  const stats = bridge.stats
  await bridge.close()
  camera.stopCamera()
  await peer.pc.close()
  return {
    stalls,
    infos,
    states,
    stats,
    received: peer.received,
  }
}

describe('a viewer that cannot decode the video', () => {
  it('ends the view, saying the camera\'s video arrived with gaps', async () => {
    const result = await view(fakeCamera({ loseKeyframes: true }), { decodeTimeout: 1000 }, async (v) => {
      await wait(500)
      await v.askForKeyframes(2000)
      await wait(1500)
    })
    expect(result.stats.packetsLost).toBeGreaterThan(0)
    expect(result.stats.viewerKeyframeRequests).toBeGreaterThan(0)
    expect(result.states).toContain('stalled')
    expect(result.stalls).toHaveLength(1)
    expect(result.stalls[0][0]).toMatch(/^the viewer could not decode the video for \d+ s \(\d+ of \d+ camera packets lost on arrival/)
    // Linux counts receive-buffer drops host-wide, so another socket's could make this the buffer explanation
    expect(result.stalls[0][1]).toMatch(/with gaps|receive buffer is too small/)
  }, 15_000)

  it('ends the view, saying the camera\'s video arrived intact', async () => {
    const result = await view(fakeCamera(), { decodeTimeout: 1000 }, async (v) => {
      await wait(500)
      await v.askForKeyframes(2000)
      await wait(1500)
    })
    expect(result.stats.packetsLost).toBe(0)
    expect(result.states).toContain('stalled')
    expect(result.stalls[0][1]).toMatch(/reached this machine intact, but the viewer could not decode it/)
  }, 15_000)

  it('keeps a view whose keyframe requests stop, as after a brief loss', async () => {
    const result = await view(fakeCamera(), { decodeTimeout: 1000 }, async (v) => {
      await wait(500)
      await v.askForKeyframes(600)
      await wait(1500)
    })
    expect(result.stats.viewerKeyframeRequests).toBeGreaterThan(0)
    expect(result.states).not.toContain('stalled')
    expect(result.stalls).toEqual([])
  }, 15_000)

  it('is not watched unless decodeTimeout is set', async () => {
    const result = await view(fakeCamera(), {}, async (v) => {
      await wait(300)
      await v.askForKeyframes(2500)
    })
    expect(result.states).not.toContain('stalled')
  }, 15_000)
})

describe('a camera whose H.264 level is above maxH264Level', () => {
  it('passes level 4.0 through untouched', async () => {
    const result = await view(fakeCamera({
      sps: { profile: 100, level: 40 },
    }), { maxH264Level: 41 }, async () => wait(1200))
    expect(result.infos).toEqual([])
    expect(result.received.packets).toBeGreaterThan(5)
  }, 15_000)

  it('passes any level through when maxH264Level is not set', async () => {
    const result = await view(fakeCamera({
      sps: { profile: 100, level: 51 },
    }), {}, async () => wait(1200))
    expect(result.infos).toEqual([])
    expect(result.received.packets).toBeGreaterThan(5)
  }, 15_000)

  it('converts level 5.1 to the size asked', async () => {
    const ffmpeg = await findFfmpeg()
    if (!canConvertVideo(ffmpeg)) {
      return // needs an ffmpeg with an H.264 encoder
    }
    const result = await view(fakeCamera({
      sps: { profile: 100, level: 51 },
    }), { maxH264Level: 41 }, async () => wait(1500))
    expect(result.infos).toEqual(['the camera streams H.264 level 5.1, above the level 4.1 the viewer can show; converting to 1280x720'])
  }, 15_000)
})

describe('a classic camera that sends under the key it answered', () => {
  it('plays the camera\'s video', async () => {
    const result = await view(fakeCamera({ ownKey: true }), {}, async () => wait(1200))
    expect(result.stats.decryptFailures).toBe(0)
    expect(result.received.packets).toBeGreaterThan(5)
  }, 15_000)

  it('sends our RTCP under the camera\'s key, which it decrypts with', async () => {
    const camera = fakeCamera({ ownKey: true })
    await view(camera, {}, async () => wait(1200))
    expect(camera.rtcpReceived).toBeGreaterThan(0)
  }, 15_000)
})

describe('a classic camera that sends under the key it was given', () => {
  it('plays the camera\'s video, though it answered with another key', async () => {
    const result = await view(fakeCamera(), {}, async () => wait(1200))
    expect(result.stats.decryptFailures).toBe(0)
    expect(result.received.packets).toBeGreaterThan(5)
  }, 15_000)
})

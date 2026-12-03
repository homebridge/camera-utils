import type { Socket } from 'node:dgram'
import { Buffer } from 'node:buffer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isFfmpegInstalled, ReturnAudioTranscoder, RtpSplitter } from '../src/index.js'

const hasFfmpeg = await isFfmpegInstalled()

const openTranscoders: ReturnAudioTranscoder[] = []
const openSockets: Socket[] = []

function createTranscoder(options: Partial<ConstructorParameters<typeof ReturnAudioTranscoder>[0]> = {}) {
  const transcoder = new ReturnAudioTranscoder({
    outputArgs: ['-f', 'null', '-'],
    prepareStreamRequest: {
      targetAddress: '192.168.1.50',
      addressVersion: 'ipv4',
      audio: {
        srtp_key: Buffer.alloc(16, 1),
        srtp_salt: Buffer.alloc(14, 2),
      },
    },
    incomingAudioOptions: {
      ssrc: 1234,
      rtcpPort: 5000,
    },
    startStreamRequest: {
      audio: {
        codec: 'OPUS',
        channel: 1,
        sample_rate: 16,
        pt: 110,
      },
    },
    ...options,
  })
  openTranscoders.push(transcoder)
  return transcoder
}

afterEach(() => {
  for (const transcoder of openTranscoders.splice(0)) {
    transcoder.stop()
  }
  for (const socket of openSockets.splice(0)) {
    try {
      socket.close()
    } catch (_) {
      // already closed
    }
  }
})

describe.skipIf(!hasFfmpeg)('returnAudioTranscoder', () => {
  it('should create a return splitter and an ffmpeg process on construction', async () => {
    const transcoder = createTranscoder()

    expect(transcoder.returnRtpSplitter).toBeInstanceOf(RtpSplitter)
    expect(transcoder.ffmpegProcess).toBeDefined()
    const reserved = await transcoder.reservedPortsPromise
    expect(reserved).toHaveLength(2)
  })

  it('should use a provided returnAudioSplitter instead of creating one', () => {
    const splitter = new RtpSplitter()
    const transcoder = createTranscoder({ returnAudioSplitter: splitter })

    expect(transcoder.returnRtpSplitter).toBe(splitter)
  })

  it('should resolve start() with the port of the return audio splitter', async () => {
    const transcoder = createTranscoder()

    const port = await transcoder.start()

    expect(typeof port).toEqual('number')
    expect(port).toBeGreaterThan(0)
    expect(port).toEqual(await transcoder.returnRtpSplitter.portPromise)
  })

  it('should write an SDP describing the incoming audio stream to ffmpeg stdin on start()', async () => {
    const transcoder = createTranscoder()
    const writeSpy = vi.spyOn(transcoder.ffmpegProcess, 'writeStdin')
    const [rtpPort] = await transcoder.reservedPortsPromise

    await transcoder.start()

    expect(writeSpy).toHaveBeenCalledTimes(1)
    const sdp = writeSpy.mock.calls[0][0]
    expect(sdp).toContain('c=IN IP4 192.168.1.50')
    expect(sdp).toContain(`m=audio ${rtpPort} RTP/AVP 110`)
    expect(sdp).toContain('a=rtpmap:110 opus/16000/1')
    expect(sdp).toContain('a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:')
  })

  it('should only start once when start() is called more than once', async () => {
    const transcoder = createTranscoder()
    const writeSpy = vi.spyOn(transcoder.ffmpegProcess, 'writeStdin')
    const handlerSpy = vi.spyOn(transcoder.returnRtpSplitter, 'addMessageHandler')

    const [first, second] = await Promise.all([
      transcoder.start(),
      transcoder.start(),
    ])
    const third = await transcoder.start()

    expect(second).toBe(first)
    expect(third).toBe(first)
    expect(writeSpy).toHaveBeenCalledTimes(1)
    expect(handlerSpy).toHaveBeenCalledTimes(1)
  })

  it('should use an MPEG4-GENERIC rtpmap for the default AAC_eld codec', async () => {
    const transcoder = createTranscoder({ startStreamRequest: undefined })
    const writeSpy = vi.spyOn(transcoder.ffmpegProcess, 'writeStdin')

    await transcoder.start()

    const sdp = writeSpy.mock.calls[0][0]
    expect(sdp).toContain('a=rtpmap:110 MPEG4-GENERIC/16000/1')
  })

  it('should use an IPv6 connection line when addressVersion is ipv6', async () => {
    const transcoder = createTranscoder({
      prepareStreamRequest: {
        targetAddress: 'fd00::50',
        addressVersion: 'ipv6',
        audio: {
          srtp_key: Buffer.alloc(16, 1),
          srtp_salt: Buffer.alloc(14, 2),
        },
      },
    })
    const writeSpy = vi.spyOn(transcoder.ffmpegProcess, 'writeStdin')

    await transcoder.start()

    expect(writeSpy.mock.calls[0][0]).toContain('c=IN IP6 fd00::50')
  })

  it('should close the return splitter and stop ffmpeg on stop()', async () => {
    const exitCallback = vi.fn()
    const transcoder = createTranscoder({ exitCallback })
    await transcoder.start()

    const splitterSocket = transcoder.returnRtpSplitter.socket
    const socketClosed = new Promise<void>(resolve => splitterSocket.once('close', () => resolve()))
    const stopSpy = vi.spyOn(transcoder.ffmpegProcess, 'stop')

    transcoder.stop()

    await socketClosed
    expect(stopSpy).toHaveBeenCalled()
    await vi.waitFor(() => {
      expect(exitCallback).toHaveBeenCalledTimes(1)
    }, { timeout: 5000 })
  })
})

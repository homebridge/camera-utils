/**
 * Views through the frame bridge: a fake camera sends SRTP over UDP, and the frames the bridge sends are collected.
 * With ffmpeg (libx264, libx265), ffmpeg plays a real camera, and the frames must decode.
 */
import type { FrameBridgeOptions, MediaFrame } from './frame-bridge.js'
import type { VideoCodecName } from './hap-stream.js'
import type { CameraStreamLike } from './media-bridge.js'
import { Buffer } from 'node:buffer'
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import dgram from 'node:dgram'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { RtpHeader, SrtcpSession, SrtpSession } from 'werift'
import { CameraError } from './errors.js'
import { canConvertAudio, findFfmpeg } from './ffmpeg.js'
import { FrameBridge } from './frame-bridge.js'

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const H264 = {
  key: [
    Buffer.from('674d4029eca02802dd8088000003000800000301e078c18cb0', 'hex'),
    Buffer.from('68ebe3cb22c0', 'hex'),
    Buffer.from('6588840012345678', 'hex'),
  ],
  delta: Buffer.from('419a0212345678', 'hex'),
  aggregate: (nals: Buffer[]) => Buffer.concat([
    Buffer.from([24]),
    ...nals.flatMap(n => [
      Buffer.from([n.length >> 8, n.length & 0xFF]),
      n,
    ]),
  ]),
}
const H265 = {
  key: [
    Buffer.from('40010c01ffff016000000300900000030000030078', 'hex'),
    Buffer.from('42010101600000030090000003000003005da00280802d165959a4932bc05a020000030002000003003c10', 'hex'),
    Buffer.from('4401c172b46240', 'hex'),
    Buffer.from('2601af1234567890', 'hex'),
  ],
  delta: Buffer.from('0201d01234567890', 'hex'),
  aggregate: (nals: Buffer[]) => Buffer.concat([
    Buffer.from([48 << 1, 1]),
    ...nals.flatMap(n => [
      Buffer.from([n.length >> 8, n.length & 0xFF]),
      n,
    ]),
  ]),
}

interface FakeCamera extends CameraStreamLike {
  stopCamera: () => void
  /** Stops sending, as a camera whose Homebridge went away */
  goSilent: () => void
  /** Keyframe requests (PLI) that reached the camera */
  keyframeRequests: number
}

/**
 * A camera that sends one frame each 33 ms (a keyframe each `gop`, and when asked), and Opus each 20 ms. `keyframes:
 * false` sends only the first keyframe, as a camera that ignores requests and has a very long GOP.
 */
function fakeCamera({ codec = 'h264', gop = 30, keyframes = true }: { codec?: VideoCodecName, gop?: number, keyframes?: boolean } = {}): FakeCamera {
  const ownKey = crypto.randomBytes(16)
  const ownSalt = crypto.randomBytes(14)
  const timers: Array<ReturnType<typeof setInterval>> = []
  let socket: dgram.Socket | undefined
  let target: { address: string, port: number } | undefined
  let srtp: SrtpSession | undefined
  let wantKeyframe = false
  const units = codec === 'h265'
    ? H265
    : H264
  const camera: FakeCamera = {
    keyframeRequests: 0,
    host: '127.0.0.1',
    name: 'Porch',
    audioCodecs: async () => [
      {
        codec: 'opus',
        sampleRates: [16],
      },
    ],
    videoCodecs: async () => [codec],
    setup: ({ address, videoPort }) => new Promise((resolve) => {
      target = { address, port: videoPort }
      const keys = {
        localMasterKey: ownKey,
        localMasterSalt: ownSalt,
        remoteMasterKey: ownKey,
        remoteMasterSalt: ownSalt,
      }
      srtp = new SrtpSession({ keys, profile: 1 })
      const srtcp = new SrtcpSession({ keys, profile: 1 })
      socket = dgram.createSocket('udp4')
      socket.on('message', (msg) => {
        try {
          const plain = srtcp.decrypt(msg)
          if (plain[1] === 206) { // payload-specific feedback: PLI or FIR
            camera.keyframeRequests++
            wantKeyframe = keyframes
          }
        } catch { /* not ours */ }
      })
      socket.bind(0, '127.0.0.1', () => resolve({
        address: '127.0.0.1',
        videoPort: (socket as dgram.Socket).address().port,
        audioPort: (socket as dgram.Socket).address().port,
        ssrc: 4242,
        audioSsrc: 4343,
        srtpKey: ownKey,
        srtpSalt: ownSalt,
        audioSrtpKey: ownKey,
        audioSrtpSalt: ownSalt,
      }))
    }),
    start: async () => {
      let sequence = 1
      let timestamp = 0
      let frame = 0
      let audioSequence = 1
      let audioTimestamp = 0
      const send = (payload: Buffer, header: RtpHeader) => {
        if (srtp && target) {
          socket?.send(srtp.encrypt(payload, header), target.port, target.address)
        }
      }
      timers.push(setInterval(() => {
        const key = frame === 0 || (keyframes && frame % gop === 0) || wantKeyframe
        wantKeyframe = false
        timestamp += 3000
        send(key
          ? units.aggregate(units.key)
          : units.delta, new RtpHeader({
          payloadType: 99,
          ssrc: 4242,
          sequenceNumber: sequence++,
          timestamp,
          marker: true,
        }))
        frame++
      }, 33))
      timers.push(setInterval(() => {
        audioTimestamp += 320 // 20 ms at 16 kHz
        send(Buffer.from([0x78, 1, 2, 3]), new RtpHeader({
          payloadType: 110,
          ssrc: 4343,
          sequenceNumber: audioSequence++,
          timestamp: audioTimestamp,
          marker: true,
        }))
      }, 20))
    },
    goSilent: () => timers.forEach(t => clearInterval(t)),
    stopCamera: () => {
      timers.forEach(t => clearInterval(t))
      socket?.close()
    },
  }
  return camera
}

async function view(camera: FakeCamera, options: Partial<FrameBridgeOptions>, during: (bridge: FrameBridge, frames: MediaFrame[]) => Promise<void>) {
  const frames: MediaFrame[] = []
  const stalls: string[][] = []
  const states: string[] = []
  const bridge = new FrameBridge({
    sessionId: 'view',
    stream: camera,
    onFrame: frame => frames.push(frame),
    onStall: (what, why) => stalls.push([what, why]),
    ...options,
  })
  bridge.onConnectionState(state => states.push(state))
  try {
    const started = await bridge.start()
    await during(bridge, frames)
    return {
      started,
      frames,
      stalls,
      states,
      stats: bridge.stats,
    }
  } finally {
    await bridge.close()
    camera.stopCamera()
  }
}

const video = (frames: MediaFrame[]) => frames.filter(f => f.kind === 'video')
const audio = (frames: MediaFrame[]) => frames.filter(f => f.kind === 'audio')

describe('a view of whole frames', () => {
  it('starts at a keyframe with its codec string, and sends the sound after it', async () => {
    const result = await view(fakeCamera(), {}, () => wait(700))
    expect(result.started).toEqual({ codec: 'h264', audio: true })
    expect(result.states).toEqual(['connected'])
    const pictures = video(result.frames)
    expect(pictures.length).toBeGreaterThan(10)
    expect(pictures[0]).toMatchObject({ key: true, codec: 'avc1.4d4029' })
    expect(pictures.slice(1).every(f => !f.codec)).toBe(true)
    expect(Buffer.from(pictures[0].data).subarray(0, 5).toString('hex')).toBe('0000000167')
    const sounds = audio(result.frames)
    expect(sounds.length).toBeGreaterThan(10)
    expect(sounds[0]).toMatchObject({ codec: 'opus', key: true })
    expect(Buffer.from(sounds[0].data).toString('hex')).toBe('78010203')
    expect(result.frames.indexOf(sounds[0])).toBeGreaterThan(result.frames.indexOf(pictures[0]))
    // 33 ms of video and 20 ms of sound apart, on one clock that starts near zero
    expect(pictures[1].timestamp - pictures[0].timestamp).toBeCloseTo(33_333, -1)
    expect(sounds[1].timestamp - sounds[0].timestamp).toBe(20_000)
    expect(pictures[0].timestamp).toBeLessThan(500_000)
    expect(Math.abs(sounds[0].timestamp - pictures[0].timestamp)).toBeLessThan(200_000)
  })

  it('sends no sound when the viewer plays none', async () => {
    const result = await view(fakeCamera(), { audio: false }, () => wait(400))
    expect(result.started.audio).toBe(false)
    expect(audio(result.frames)).toEqual([])
  })

  it('passes HEVC through to a viewer that decodes it', async () => {
    const result = await view(fakeCamera({ codec: 'h265' }), {
      decodes: ['h264', 'h265'],
    }, () => wait(500))
    expect(result.started.codec).toBe('h265')
    expect(video(result.frames)[0]).toMatchObject({ key: true, codec: 'hvc1.1.6.L93.90' })
  })

  it('refuses an HEVC camera to a viewer that decodes only H.264', async () => {
    const camera = fakeCamera({ codec: 'h265' })
    const bridge = new FrameBridge({
      sessionId: 'view',
      stream: camera,
      onFrame: () => {},
    })
    const refusal = await bridge.start().catch(e => e)
    await bridge.close()
    camera.stopCamera()
    expect(refusal).toBeInstanceOf(CameraError)
    expect(refusal.message).toBe('This camera sends HEVC video, which this browser can not decode')
  })

  it('drops video while the connection is backed up, then starts again at a keyframe it asks for', async () => {
    let backedUp = false
    const camera = fakeCamera({ gop: 1000 })
    const result = await view(camera, {
      congested: () => backedUp,
    }, async (_, frames) => {
      await wait(2100) // past the gap between two keyframe requests
      backedUp = true
      await wait(300)
      const before = video(frames).length
      backedUp = false
      await wait(500)
      const after = video(frames).slice(before)
      expect(after[0].key).toBe(true)
      expect(after.length).toBeGreaterThan(3)
    })
    // The first frame that met the backed-up connection was dropped; those after it were skipped up to a keyframe
    expect(result.stats.framesDropped).toBe(1)
    expect(result.stats.framesSkipped).toBeGreaterThan(3)
    expect(camera.keyframeRequests).toBeGreaterThanOrEqual(2) // at the start, and after the connection caught up
    expect(result.stalls).toEqual([])
  })

  it('starts again at a keyframe when the viewer\'s decoder asks for one', async () => {
    const result = await view(fakeCamera({ gop: 1000 }), {}, async (bridge, frames) => {
      await wait(2100) // past the gap between two keyframe requests
      const before = video(frames).length
      bridge.keyframeNeeded()
      await wait(300)
      expect(video(frames).slice(before)[0].key).toBe(true)
    })
    expect(result.stats.viewerKeyframeRequests).toBe(1)
  })

  it('stalls when the camera stops sending', async () => {
    const camera = fakeCamera()
    const result = await view(camera, { mediaTimeout: 1000 }, async () => {
      await wait(300)
      camera.goSilent()
      await wait(1500)
    })
    expect(result.states).toEqual(['connected', 'stalled'])
    expect(result.stalls[0]).toEqual(['no video from the camera for 1 s', 'the camera stopped streaming'])
  })

  it('stalls when no keyframe comes after a loss', async () => {
    const camera = fakeCamera({ keyframes: false })
    const result = await view(camera, { mediaTimeout: 1000 }, async (bridge) => {
      await wait(300)
      bridge.keyframeNeeded()
      await wait(1500)
    })
    expect(result.states).toContain('stalled')
    expect(result.stalls[0][0]).toMatch(/^no keyframe from the camera for \d+ s$/)
  })
})

/** The ffmpeg to play a camera with, when it has the encoder */
async function ffmpegWith(encoder: string): Promise<string | undefined> {
  const info = await findFfmpeg().catch(() => null)
  if (!info) {
    return undefined
  }
  const encoders = spawnSync(info.path, ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout ?? ''
  return encoders.includes(` ${encoder} `)
    ? info.path
    : undefined
}

const encoders = { h264: await ffmpegWith('libx264'), h265: await ffmpegWith('libx265') }
/** An ffmpeg that makes AAC-ELD (libfdk_aac), and can convert it to Opus */
const aacEld = canConvertAudio(await findFfmpeg().catch(() => null))
  ? await ffmpegWith('libfdk_aac')
  : undefined

/**
 * ffmpeg as a camera: a test picture, encoded and sent over SRTP under the key the bridge gave; with `sound`, a tone in
 * AAC-ELD as a classic HomeKit camera sends it (16 kHz mono, its config F8F0212C00BC00)
 */
function ffmpegCamera(ffmpeg: string, codec: VideoCodecName, sound?: 'aac-eld'): FakeCamera {
  let rtcp: dgram.Socket | undefined
  let child: ReturnType<typeof spawn> | undefined
  let target: { address: string, port: number, key: Buffer, salt: Buffer } | undefined
  const camera: FakeCamera = {
    keyframeRequests: 0,
    host: '127.0.0.1',
    name: 'ffmpeg',
    audioCodecs: async () => sound
      ? [
          {
            codec: 'aac-eld',
            sampleRates: [16],
          },
        ]
      : [],
    videoCodecs: async () => [codec],
    setup: ({ address, videoPort, srtpKey, srtpSalt }) => new Promise((resolve) => {
      target = {
        address,
        port: videoPort,
        key: srtpKey,
        salt: srtpSalt,
      }
      rtcp = dgram.createSocket('udp4')
      rtcp.bind(0, '127.0.0.1', () => resolve({
        address: '127.0.0.1',
        videoPort: (rtcp as dgram.Socket).address().port,
        audioPort: (rtcp as dgram.Socket).address().port,
        ssrc: 4242,
        audioSsrc: 4343,
        srtpKey,
        srtpSalt,
        audioSrtpKey: srtpKey,
        audioSrtpSalt: srtpSalt,
      }))
    }),
    start: async () => {
      const t = target as NonNullable<typeof target>
      const encode = codec === 'h265'
        ? [
            '-c:v',
            'libx265',
            '-x265-params',
            'log-level=error:bframes=0:keyint=30',
          ]
        : [
            '-c:v',
            'libx264',
            '-profile:v',
            'main',
            '-tune',
            'zerolatency',
            '-g',
            '30',
          ]
      const srtp = [
        '-srtp_out_suite',
        'AES_CM_128_HMAC_SHA1_80',
        '-srtp_out_params',
        Buffer.concat([t.key, t.salt]).toString('base64'),
        `srtp://${t.address}:${t.port}?pkt_size=1200`,
      ]
      const input = (source: string) => [
        '-re',
        '-t',
        '3',
        '-f',
        'lavfi',
        '-i',
        source,
      ]
      child = spawn(ffmpeg, [
        '-hide_banner',
        '-loglevel',
        'error',
        ...input('testsrc2=size=640x360:rate=30'),
        ...(sound
          ? input('sine=frequency=440:sample_rate=16000')
          : []),
        '-map',
        '0:v',
        '-pix_fmt',
        'yuv420p',
        ...encode,
        '-payload_type',
        '99',
        '-ssrc',
        '4242',
        '-f',
        'rtp',
        ...srtp,
        ...(sound
          ? [
              '-map',
              '1:a',
              '-c:a',
              'libfdk_aac',
              '-profile:a',
              'aac_eld',
              '-flags',
              '+global_header',
              '-ar',
              '16000',
              '-ac',
              '1',
              '-b:a',
              '24k',
              '-payload_type',
              '110',
              '-ssrc',
              '4343',
              '-f',
              'rtp',
              ...srtp,
            ]
          : []),
      ], { stdio: 'ignore' })
    },
    goSilent: () => child?.kill(),
    stopCamera: () => {
      child?.kill()
      rtcp?.close()
    },
  }
  return camera
}

/** The frames ffmpeg decodes from an Annex B stream, and what it said on error */
function decode(ffmpeg: string, codec: VideoCodecName, frames: MediaFrame[]): { pictures: number, errors: string } {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'frames-')), `view.${codec}`)
  try {
    fs.writeFileSync(file, Buffer.concat(frames.map(f => f.data)))
    const result = spawnSync(ffmpeg, [
      '-hide_banner',
      '-v',
      'error',
      '-f',
      codec === 'h265'
        ? 'hevc'
        : 'h264',
      '-i',
      file,
      '-f',
      'framecrc',
      '-',
    ], { encoding: 'utf8' })
    return {
      pictures: result.stdout.split('\n').filter(line => line.startsWith('0,')).length,
      errors: result.stderr.trim(),
    }
  } finally {
    fs.rmSync(path.dirname(file), { recursive: true, force: true })
  }
}

describe.each(['h264', 'h265'] as const)('a camera\'s real %s, from ffmpeg', (codec) => {
  const ffmpeg = encoders[codec]
  it.skipIf(!ffmpeg)('arrives as frames that decode, from a keyframe on', async () => {
    const result = await view(ffmpegCamera(ffmpeg as string, codec), {
      decodes: [codec],
    }, () => wait(3500))
    const pictures = video(result.frames)
    expect(pictures[0].key).toBe(true)
    expect(pictures[0].codec).toMatch(codec === 'h265'
      ? /^hvc1\.1\.6\.L\d+/
      : /^avc1\.4d/)
    expect(pictures.length).toBeGreaterThan(60)
    expect(result.stats.framesBroken).toBe(0)
    const decoded = decode(ffmpeg as string, codec, pictures)
    expect(decoded.errors).toBe('')
    expect(decoded.pictures).toBe(pictures.length)
  }, 15_000)
})

describe('a camera\'s real AAC-ELD sound, from ffmpeg', () => {
  it.skipIf(!encoders.h264 || !aacEld)('arrives as Opus, 20 ms apart, after the first picture', async () => {
    const result = await view(ffmpegCamera(encoders.h264 as string, 'h264', 'aac-eld'), {}, () => wait(3500))
    expect(result.started).toEqual({ codec: 'h264', audio: true })
    const sounds = audio(result.frames)
    expect(sounds.length).toBeGreaterThan(50)
    expect(sounds.every(f => f.codec === 'opus' && f.data.length > 0)).toBe(true)
    expect(sounds[1].timestamp - sounds[0].timestamp).toBe(20_000)
    expect(result.frames.indexOf(sounds[0])).toBeGreaterThan(result.frames.indexOf(video(result.frames)[0]))
  }, 15_000)
})

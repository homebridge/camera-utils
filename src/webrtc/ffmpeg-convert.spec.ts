import type { Buffer } from 'node:buffer'
import type { Spawn } from './ffmpeg.js'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { beforeEach, describe, expect, it } from 'vitest'
import { findFfmpeg, HevcToH264, prefersSmallTier, resetFfmpegCache, videoEncoderCandidates, videoFilter } from './ffmpeg.js'

const info = {
  path: '/ffmpeg',
  opus: true,
  h264Encoders: ['libx264'],
}

function fakeSpawn() {
  const runs: Array<{ args: string[], sdp: string }> = []
  const spawn = ((_binary: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => true,
    })
    const run = { args, sdp: '' }
    child.stdin.on('data', (d: Buffer) => run.sdp += d.toString())
    runs.push(run)
    return child
  }) as unknown as Spawn
  return { spawn, runs }
}

async function startConverter(options: Partial<Parameters<HevcToH264['start']>[0]>) {
  const { spawn, runs } = fakeSpawn()
  const converter = new HevcToH264(info, { spawn })
  await converter.prepare()
  converter.start({
    payloadType: 99,
    bitrate: 1500,
    fps: 30,
    onRtp: () => {},
    ...options,
  })
  converter.stop()
  return runs[0]
}

describe('hevcToH264', () => {
  beforeEach(resetFfmpegCache)

  it('converts HEVC without scaling by default', async () => {
    const run = await startConverter({})
    expect(run.args).not.toContain('-vf')
    expect(run.sdp).toContain('a=rtpmap:99 H265/90000')
  })

  it('converts H.264 down to a size, keeping the aspect ratio', async () => {
    const run = await startConverter({
      inputCodec: 'H264',
      scale: { width: 1280, height: 720 },
    })
    expect(run.sdp).toContain('a=rtpmap:99 H264/90000')
    expect(run.sdp).toContain('a=fmtp:99 packetization-mode=1')
    const filter = run.args[run.args.indexOf('-vf') + 1]
    expect(filter).toBe(videoFilter({ width: 1280, height: 720 })[1])
  })
})

describe('videoFilter', () => {
  it('is empty with no size and no width multiple', () => {
    expect(videoFilter()).toEqual([])
  })

  it('rounds the width up to the encoder\'s multiple, keeping the aspect ratio', () => {
    expect(videoFilter(undefined, 64)).toEqual(['-vf', 'scale=ceil(iw/64)*64:-2'])
  })

  /** The size ffmpeg makes of a test picture of this size through the filter */
  async function filtered(width: number, height: number, filter: string[]): Promise<string | undefined> {
    const ffmpeg = await findFfmpeg()
    if (!ffmpeg) {
      return undefined
    }
    const output = await new Promise<string>(resolve => execFile(ffmpeg.path, [
      '-hide_banner',
      '-f',
      'lavfi',
      '-i',
      `testsrc=size=${width}x${height}:rate=1`,
      '-frames:v',
      '1',
      ...filter,
      '-f',
      'null',
      '-',
    ], (_e, _out, err) => resolve(err)))
    return output.match(/Output #0[\s\S]*?, (\d+x\d+)/)?.[1]
  }

  it('shrinks to fit, landscape or portrait, and never enlarges', async () => {
    const size = await filtered(2592, 1944, videoFilter({ width: 1280, height: 720 }))
    if (size === undefined) {
      return // needs ffmpeg
    }
    expect(size).toBe('960x720')
    expect(await filtered(1920, 2560, videoFilter({ width: 1280, height: 720 }))).toBe('720x960')
    expect(await filtered(672, 896, videoFilter({ width: 1280, height: 720 }))).toBe('672x896')
    expect(await filtered(336, 448, videoFilter({ width: 1280, height: 720 }, 64))).toBe('384x512')
  }, 15_000)
})

describe('videoEncoderCandidates', () => {
  it('asks the Raspberry Pi encoder for Constrained Baseline at a width it encodes cleanly', () => {
    const [pi] = videoEncoderCandidates('linux', 'arm64')
    expect(pi.name).toBe('h264_v4l2m2m')
    expect(pi.args).toEqual(['-profile:v', '578'])
    expect(pi.widthMultiple).toBe(64)
  })
})

describe('prefersSmallTier', () => {
  const software = {
    name: 'libx264',
    hardware: false,
    decode: [],
    args: [],
  }
  it('is for software encoders on ARM only', () => {
    expect(prefersSmallTier(software, 'arm64')).toBe(true)
    expect(prefersSmallTier(software, 'x64')).toBe(false)
    expect(prefersSmallTier({ ...software, hardware: true }, 'arm64')).toBe(false)
  })
})

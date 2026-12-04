import type { Buffer } from 'node:buffer'
import type { Spawn } from './ffmpeg.js'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { beforeEach, describe, expect, it } from 'vitest'
import { HevcToH264, prefersSmallTier, resetFfmpegCache } from './ffmpeg.js'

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
    expect(filter).toBe('scale=1280:720:force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2')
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

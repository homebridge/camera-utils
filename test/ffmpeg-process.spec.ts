import { afterEach, describe, expect, it, vi } from 'vitest'
import { FfmpegProcess, isFfmpegInstalled } from '../src/index.js'

const hasFfmpeg = await isFfmpegInstalled()

const processes: FfmpegProcess[] = []

function startProcess(options: ConstructorParameters<typeof FfmpegProcess>[0]) {
  const proc = new FfmpegProcess(options)
  processes.push(proc)
  return proc
}

afterEach(() => {
  for (const proc of processes.splice(0)) {
    proc.stop()
  }
})

describe('ffmpegProcess', () => {
  describe('with a nonexistent ffmpeg path', () => {
    it('should log an error instead of throwing', async () => {
      const logger = {
        error: vi.fn(),
        info: vi.fn(),
      }

      expect(() => startProcess({
        ffmpegPath: '/nonexistent/path/to/ffmpeg',
        ffmpegArgs: ['-version'],
        logger,
      })).not.toThrow()

      await vi.waitFor(() => {
        expect(logger.error).toHaveBeenCalled()
      }, { timeout: 5000 })
      expect(logger.error.mock.calls.some(([msg]) => String(msg).includes('ffmpeg process error'))).toEqual(true)
    })
  })

  describe.skipIf(!hasFfmpeg)('with real ffmpeg', () => {
    it('should call startedCallback and exitCallback for a short run', async () => {
      const startedCallback = vi.fn()
      const exitedPromise = new Promise<{ code: number | null, signal: string | null }>((resolve) => {
        startProcess({
          ffmpegArgs: [
            '-f',
            'lavfi',
            '-i',
            'anullsrc',
            '-t',
            '0.5',
            '-f',
            'null',
            '-',
          ],
          startedCallback,
          exitCallback: (code, signal) => resolve({ code, signal }),
        })
      })

      const { code, signal } = await exitedPromise
      expect(code).toEqual(0)
      expect(signal).toBeNull()

      // stderr output (which triggers startedCallback) can be delivered after the exit event
      await vi.waitFor(() => {
        expect(startedCallback).toHaveBeenCalledTimes(1)
      }, { timeout: 5000 })
    })

    it('should log an error when ffmpeg exits with a non-zero code', async () => {
      const logger = {
        error: vi.fn(),
        info: vi.fn(),
      }
      const exitCallback = vi.fn()
      startProcess({
        ffmpegArgs: ['-not_a_real_option'],
        logger,
        exitCallback,
      })

      await vi.waitFor(() => {
        expect(exitCallback).toHaveBeenCalledTimes(1)
      }, { timeout: 5000 })
      expect(logger.error.mock.calls.some(([msg]) => String(msg).includes('exited with code'))).toEqual(true)
    })

    it('should trigger exitCallback when stop() is called on a long-running process', async () => {
      const startedCallback = vi.fn()
      const exitCallback = vi.fn()
      const proc = startProcess({
        ffmpegArgs: [
          '-f',
          'lavfi',
          '-i',
          'anullsrc',
          '-t',
          '30',
          '-f',
          'null',
          '-',
        ],
        startedCallback,
        exitCallback,
      })

      await vi.waitFor(() => {
        expect(startedCallback).toHaveBeenCalled()
      }, { timeout: 5000 })

      proc.stop()
      // stop() is idempotent
      proc.stop()

      await vi.waitFor(() => {
        expect(exitCallback).toHaveBeenCalledTimes(1)
      }, { timeout: 5000 })
    })

    it('should ignore writeStdin after stop()', async () => {
      const exitCallback = vi.fn()
      const proc = startProcess({
        ffmpegArgs: [
          '-f',
          'lavfi',
          '-i',
          'anullsrc',
          '-t',
          '30',
          '-f',
          'null',
          '-',
        ],
        exitCallback,
      })
      proc.stop()
      const writeSpy = vi.spyOn(proc.ff.stdin!, 'write')

      proc.writeStdin('ignored')

      expect(writeSpy).not.toHaveBeenCalled()
      await vi.waitFor(() => {
        expect(exitCallback).toHaveBeenCalledTimes(1)
      }, { timeout: 5000 })
    })
  })
})

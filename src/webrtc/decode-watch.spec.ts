import { describe, expect, it } from 'vitest'
import { BUFFER_EVIDENCE, DecodeWatch, PLI_GAP } from './decode-watch.js'

describe('decodeWatch', () => {
  it('is quiet until the viewer has asked nonstop for the timeout', () => {
    const watch = new DecodeWatch(10_000)
    expect(watch.stalledFor(0, false)).toBeUndefined()
    for (let t = 0; t <= 9000; t += 500) {
      watch.noteRequest(t)
    }
    expect(watch.stalledFor(9000, false)).toBeUndefined()
    watch.noteRequest(10_000)
    expect(watch.stalledFor(10_000, false)).toBe(10_000)
  })

  it('starts over after a pause: the viewer decoded something', () => {
    const watch = new DecodeWatch(5000)
    for (let t = 0; t <= 4000; t += 500) {
      watch.noteRequest(t)
    }
    watch.noteRequest(4000 + PLI_GAP + 1)
    expect(watch.stalledFor(4000 + PLI_GAP + 1, false)).toBeUndefined()
  })

  it('is not stalled once the requests have stopped', () => {
    const watch = new DecodeWatch(1000)
    watch.noteRequest(0)
    watch.noteRequest(1000)
    expect(watch.stalledFor(1000, false)).toBe(1000)
    expect(watch.stalledFor(1000 + PLI_GAP + 1, false)).toBeUndefined()
  })

  it('gives up sooner when the host is visibly dropping the camera\'s video', () => {
    const watch = new DecodeWatch(10_000)
    for (let t = 0; t <= BUFFER_EVIDENCE; t += 500) {
      watch.noteRequest(t)
    }
    expect(watch.stalledFor(BUFFER_EVIDENCE, false)).toBeUndefined()
    expect(watch.stalledFor(BUFFER_EVIDENCE, true)).toBe(BUFFER_EVIDENCE)
  })
})

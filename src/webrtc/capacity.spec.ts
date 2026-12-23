import { describe, expect, it } from 'vitest'
import { capacityFor } from './capacity.js'
import { CameraError } from './errors.js'
import { chooseTier } from './tier-stream.js'

const GB = 1024 ** 3

describe('capacityFor', () => {
  it('allows one stream on a small machine', () => {
    expect(capacityFor({
      cores: 2,
      totalMemory: 8 * GB,
      hardwareEncoder: false,
      convertible: true,
    }).maxStreams).toBe(1)
  })

  it('allows four streams and HEVC on a large machine', () => {
    const capacity = capacityFor({
      cores: 8,
      totalMemory: 16 * GB,
      hardwareEncoder: false,
      convertible: true,
    })
    expect(capacity.maxStreams).toBe(4)
    expect(capacity.hevcAllowed).toBe(true)
  })

  it('refuses HEVC when it cannot be converted', () => {
    expect(capacityFor({
      cores: 8,
      totalMemory: 16 * GB,
      hardwareEncoder: true,
      convertible: false,
    }).hevcAllowed).toBe(false)
  })
})

describe('cameraError', () => {
  it('carries its type and raw detail', () => {
    const error = new CameraError('ENDPOINT_BUSY', 'busy', 'raw')
    expect(error).toBeInstanceOf(Error)
    expect(error.type).toBe('ENDPOINT_BUSY')
    expect(error.raw).toBe('raw')
  })
})

describe('chooseTier', () => {
  const tiers = [
    { id: 1, width: 640, height: 360 },
    { id: 2, width: 1280, height: 720 },
    { id: 3, width: 1920, height: 1080 },
  ]

  it('picks the largest tier that fits', () => {
    expect(chooseTier(tiers, 1300, 800).id).toBe(2)
  })

  it('picks the smallest when all are larger', () => {
    expect(chooseTier(tiers, 100, 100).id).toBe(1)
  })

  it('holds a portrait camera to the size turned on its side', () => {
    const doorbell = [
      { id: 1, width: 1920, height: 2560 },
      { id: 2, width: 672, height: 896 },
      { id: 3, width: 336, height: 448 },
    ]
    expect(chooseTier(doorbell, 1280, 720).id).toBe(2)
    expect(chooseTier(doorbell, 720, 1280).id).toBe(2)
  })
})

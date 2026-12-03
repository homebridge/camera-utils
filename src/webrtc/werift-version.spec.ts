import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

/**
 * werift is pinned on purpose: the WebRTC bridge depends on its internal behaviour (SRTP sessions, RTCP,
 * transceiver handling), which changes between releases. A version change must be a deliberate, tested upgrade,
 * never an automated bump (Dependabot, Renovate, `npm update`). If this test fails, either revert the bump or
 * test the new version against a real camera and update PINNED_WERIFT here and in package.json.
 */
const PINNED_WERIFT = '0.29.2'

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))

describe('werift version pin', () => {
  it('pins werift exactly in devDependencies', () => {
    expect(pkg.devDependencies?.werift).toBe(PINNED_WERIFT)
  })

  it('pins werift exactly in peerDependencies, as optional', () => {
    expect(pkg.peerDependencies?.werift).toBe(PINNED_WERIFT)
    expect(pkg.peerDependenciesMeta?.werift?.optional).toBe(true)
  })

  it('locks the pinned werift in package-lock.json', () => {
    const lock = JSON.parse(readFileSync(new URL('../../package-lock.json', import.meta.url), 'utf8'))
    expect(lock.packages?.['node_modules/werift']?.version).toBe(PINNED_WERIFT)
  })
})

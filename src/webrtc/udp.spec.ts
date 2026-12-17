import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { bindSocket, growReceiveBuffer, receiveBufferDrops } from './udp.js'

describe('receiveBufferDrops', () => {
  it('reads RcvbufErrors from /proc/net/snmp', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'snmp-')), 'snmp')
    fs.writeFileSync(file, [
      'Ip: Forwarding DefaultTTL',
      'Ip: 1 64',
      'Udp: InDatagrams NoPorts InErrors OutDatagrams RcvbufErrors SndbufErrors InCsumErrors IgnoredMulti MemErrors',
      'Udp: 60987091 3562 13027 1723144 13027 0 0 279970 0',
      'UdpLite: InDatagrams NoPorts InErrors OutDatagrams RcvbufErrors SndbufErrors InCsumErrors IgnoredMulti MemErrors',
      'UdpLite: 0 0 0 0 0 0 0 0 0',
    ].join('\n'))
    expect(receiveBufferDrops(file)).toBe(13_027)
  })

  it('is null where the kernel does not report it', () => {
    expect(receiveBufferDrops('/nonexistent/snmp')).toBeNull()
  })
})

describe('growReceiveBuffer', () => {
  it('returns the size granted', async () => {
    const socket = await bindSocket('127.0.0.1')
    expect(growReceiveBuffer(socket)).toBeGreaterThan(0)
    socket.close()
  })
})

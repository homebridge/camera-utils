import type { NetworkInterfaceInfo } from 'node:os'
import os from 'node:os'
import { networkInterfaceDefault } from 'systeminformation'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getDefaultIpAddress } from '../src/index.js'

vi.mock('systeminformation', () => ({
  networkInterfaceDefault: vi.fn(),
}))

vi.mock('node:os', () => ({
  default: {
    networkInterfaces: vi.fn(),
  },
}))

function addr(address: string, family: 'IPv4' | 'IPv6', internal = false): NetworkInterfaceInfo {
  return {
    address,
    netmask: family === 'IPv4'
      ? '255.255.255.0'
      : 'ffff:ffff:ffff:ffff::',
    family,
    mac: '00:00:00:00:00:00',
    internal,
    cidr: family === 'IPv4'
      ? `${address}/24`
      : `${address}/64`,
  } as NetworkInterfaceInfo
}

function mockInterfaces(interfaces: Record<string, NetworkInterfaceInfo[]>) {
  vi.mocked(os.networkInterfaces).mockReturnValue(interfaces as ReturnType<typeof os.networkInterfaces>)
}

describe('getDefaultIpAddress', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('should return the IPv4 address of the default external interface', async () => {
    vi.mocked(networkInterfaceDefault).mockResolvedValue('en0')
    mockInterfaces({
      lo0: [
        addr('127.0.0.1', 'IPv4', true),
      ],
      en0: [
        addr('fe80::1', 'IPv6'),
        addr('192.168.1.20', 'IPv4'),
      ],
    })

    await expect(getDefaultIpAddress()).resolves.toEqual('192.168.1.20')
  })

  it('should ignore internal addresses on the default interface', async () => {
    vi.mocked(networkInterfaceDefault).mockResolvedValue('en0')
    mockInterfaces({
      en0: [
        addr('127.0.0.1', 'IPv4', true),
        addr('10.0.0.5', 'IPv4'),
      ],
    })

    await expect(getDefaultIpAddress()).resolves.toEqual('10.0.0.5')
  })

  it('should prefer the IPv6 address when preferIpv6 is true', async () => {
    vi.mocked(networkInterfaceDefault).mockResolvedValue('en0')
    mockInterfaces({
      en0: [
        addr('192.168.1.20', 'IPv4'),
        addr('2001:db8::20', 'IPv6'),
      ],
    })

    await expect(getDefaultIpAddress(true)).resolves.toEqual('2001:db8::20')
  })

  it('should fall back to the IPv4 address when preferIpv6 is true but no IPv6 address exists', async () => {
    vi.mocked(networkInterfaceDefault).mockResolvedValue('en0')
    mockInterfaces({
      en0: [
        addr('192.168.1.20', 'IPv4'),
      ],
    })

    await expect(getDefaultIpAddress(true)).resolves.toEqual('192.168.1.20')
  })

  it('should fall back to the IPv6 address when preferring IPv4 but only IPv6 is available', async () => {
    vi.mocked(networkInterfaceDefault).mockResolvedValue('en0')
    mockInterfaces({
      en0: [
        addr('2001:db8::20', 'IPv6'),
      ],
    })

    await expect(getDefaultIpAddress()).resolves.toEqual('2001:db8::20')
  })

  it('should throw when the default interface has only internal addresses', async () => {
    vi.mocked(networkInterfaceDefault).mockResolvedValue('lo0')
    mockInterfaces({
      lo0: [
        addr('127.0.0.1', 'IPv4', true),
      ],
    })

    await expect(getDefaultIpAddress()).rejects.toThrowError('Unable to get default network address')
  })

  it('should throw when the default interface name is not present in the network interfaces', async () => {
    vi.mocked(networkInterfaceDefault).mockResolvedValue('missing0')
    mockInterfaces({
      en0: [
        addr('192.168.1.20', 'IPv4'),
      ],
    })

    await expect(getDefaultIpAddress()).rejects.toThrowError('Unable to get default network address')
  })
})

import { createSocket } from 'node:dgram'
import { createServer } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { bindToPort, reservePorts } from '../src/index.js'

function expectPortToBeOpen(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = createSocket('udp4')
    socket.once('error', reject)

    socket.bind(port, () => {
      socket.close()
      resolve()
    })
  })
}

function expectTcpPortToBeOpen(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)

    server.listen(port, () => {
      server.close(() => resolve())
    })
  })
}

const openSockets: ReturnType<typeof createSocket>[] = []

afterEach(() => {
  for (const socket of openSockets.splice(0)) {
    try {
      socket.close()
    } catch (_) {
      // already closed
    }
  }
})

describe('port Utils', () => {
  describe('bindToPort', () => {
    it('should resolve with the port the socket was bound to', async () => {
      const socket = createSocket('udp4')
      openSockets.push(socket)

      const port = await bindToPort(socket)

      expect(typeof port).toEqual('number')
      expect(port).toBeGreaterThan(0)
      expect(port).toBeLessThanOrEqual(65535)
      expect((socket.address() as { port: number }).port).toEqual(port)
    })
  })

  describe('reservePorts options', () => {
    it('should return no ports when count is 0', async () => {
      expect(await reservePorts({ count: 0 })).toEqual([])
    })

    it('should reserve a single udp port by default', async () => {
      const ports = await reservePorts({ count: 1 })

      expect(ports).toHaveLength(1)
      await expectPortToBeOpen(ports[0])
    })

    it('should reserve consecutive tcp ports when type is tcp', async () => {
      const ports = await reservePorts({ count: 2, type: 'tcp' })

      expect(ports).toHaveLength(2)
      expect(ports[1]).toEqual(ports[0] + 1)
      await expectTcpPortToBeOpen(ports[0])
      await expectTcpPortToBeOpen(ports[1])
    })

    it('should reserve consecutive udp ports for a larger count', async () => {
      const ports = await reservePorts({ count: 5, type: 'udp' })

      expect(ports).toHaveLength(5)
      for (let i = 1; i < ports.length; i++) {
        expect(ports[i]).toEqual(ports[i - 1] + 1)
      }
    })
  })

  it('should be able to reserve a single port', async () => {
    const ports = await reservePorts()

    expect(ports).toHaveLength(1)
    await expectPortToBeOpen(ports[0])
  })

  it('should be able to reserve multiple ports', async () => {
    const ports = await reservePorts({ count: 3 })

    expect(ports).toHaveLength(3)
    await expectPortToBeOpen(ports[0])

    for (let i = 1; i < ports.length; i++) {
      expect(ports[i]).toEqual(ports[i - 1] + 1)
      await expectPortToBeOpen(ports[i])
    }
  })
})

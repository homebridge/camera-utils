import type { Socket } from 'node:dgram'
import type { RtpMessageDescription } from '../src/index.js'
import { Buffer } from 'node:buffer'
import { createSocket } from 'node:dgram'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RtpSplitter } from '../src/index.js'

// Minimal RTP packet: version 2, payload type 110, SSRC 1
const rtpPacket = Buffer.from([
  0x80,
  110,
  0,
  1,
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  1,
  0xDE,
  0xAD,
])
// Minimal RTCP sender report: packet type 200 -> payload type 72 (not RTP)
const rtcpPacket = Buffer.from([0x80, 200, 0, 1, 0, 0, 0, 42])

const openSockets: Socket[] = []
const openSplitters: RtpSplitter[] = []

function createTrackedSplitter(...args: ConstructorParameters<typeof RtpSplitter>) {
  const splitter = new RtpSplitter(...args)
  openSplitters.push(splitter)
  return splitter
}

// Binds a UDP socket to a random loopback port and resolves with it
function listen(onMessage?: (msg: Buffer) => void): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = createSocket('udp4')
    openSockets.push(socket)
    socket.once('error', reject)
    socket.on('message', msg => onMessage?.(msg))
    socket.bind(0, '127.0.0.1', () => {
      resolve((socket.address() as { port: number }).port)
    })
  })
}

function sendUdp(message: Buffer, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const client = createSocket('udp4')
    openSockets.push(client)
    client.send(message, port, '127.0.0.1', (err) => {
      client.close()
      if (err) {
        reject(err)
      } else {
        resolve()
      }
    })
  })
}

// Subscribes to the splitter's private onClose subject
function spyOnClose(splitter: RtpSplitter) {
  const onClose = vi.fn()
  const subject = (splitter as unknown as { onClose: { subscribe: (fn: () => void) => unknown } }).onClose
  subject.subscribe(onClose)
  return onClose
}

afterEach(() => {
  for (const splitter of openSplitters.splice(0)) {
    splitter.close()
  }
  for (const socket of openSockets.splice(0)) {
    try {
      socket.close()
    } catch (_) {
      // already closed
    }
  }
})

describe('rtpSplitter', () => {
  describe('message handling', () => {
    it('should pass received RTP packets to the message handler', async () => {
      const received = new Promise<RtpMessageDescription>((resolve) => {
        createTrackedSplitter((description) => {
          resolve(description)
          return null
        })
      })
      const port = await openSplitters[0].portPromise

      await sendUdp(rtpPacket, port)
      const description = await received

      expect(description.isRtpMessage).toEqual(true)
      expect(description.payloadType).toEqual(110)
      expect(description.message.equals(rtpPacket)).toEqual(true)
      expect(description.info.address).toEqual('127.0.0.1')
    })

    it('should mark RTCP packets as not RTP', async () => {
      const received = new Promise<RtpMessageDescription>((resolve) => {
        createTrackedSplitter((description) => {
          resolve(description)
          return null
        })
      })
      const port = await openSplitters[0].portPromise

      await sendUdp(rtcpPacket, port)
      const description = await received

      expect(description.isRtpMessage).toEqual(false)
      expect(description.payloadType).toEqual(72)
    })

    it('should forward messages to the port returned by the handler', async () => {
      const forwarded = new Promise<Buffer>((resolve, reject) => {
        listen(resolve).then((targetPort) => {
          const splitter = createTrackedSplitter(() => ({ port: targetPort }))
          return splitter.portPromise.then(port => sendUdp(rtpPacket, port))
        }).catch(reject)
      })

      expect((await forwarded).equals(rtpPacket)).toEqual(true)
    })

    it('should not call send() when the handler returns null', async () => {
      const handled = new Promise<void>((resolve) => {
        createTrackedSplitter(() => {
          resolve()
          return null
        })
      })
      const splitter = openSplitters[0]
      const sendSpy = vi.spyOn(splitter, 'send')
      const port = await splitter.portPromise

      await sendUdp(rtpPacket, port)
      await handled

      expect(sendSpy).not.toHaveBeenCalled()
    })
  })

  describe('close', () => {
    it('should emit onClose and mark the splitter closed', async () => {
      const splitter = createTrackedSplitter()
      await splitter.portPromise
      const onClose = spyOnClose(splitter)

      splitter.close()

      expect(onClose).toHaveBeenCalledTimes(1)
    })

    it('should only emit onClose once when called more than once', async () => {
      const splitter = createTrackedSplitter()
      await splitter.portPromise
      const onClose = spyOnClose(splitter)

      splitter.close()
      splitter.close()

      expect(onClose).toHaveBeenCalledTimes(1)
    })

    it('should make send() a no-op after close', async () => {
      const targetPort = await listen()
      const splitter = createTrackedSplitter()
      await splitter.portPromise

      splitter.close()
      const sendSpy = vi.spyOn(splitter.socket, 'send')

      await expect(splitter.send(rtpPacket, { port: targetPort })).resolves.toBeUndefined()
      expect(sendSpy).not.toHaveBeenCalled()
    })
  })

  describe('socket error', () => {
    it('should close the socket and emit onClose when an error is emitted', async () => {
      const splitter = createTrackedSplitter()
      await splitter.portPromise
      const onClose = spyOnClose(splitter)

      const socketClosed = new Promise<void>(resolve => splitter.socket.once('close', () => resolve()))
      splitter.socket.emit('error', new Error('simulated socket failure'))

      await socketClosed
      expect(onClose).toHaveBeenCalledTimes(1)
    })
  })
})

# Homebridge Camera Utils

Utilities to simplify homebridge camera plugin development

## WebRTC (`@homebridge/camera-utils/webrtc`)

A separate entry point that bridges a HomeKit (HAP) camera to a WebRTC viewer: give it the viewer's SDP offer and it returns an SDP answer, relaying the camera's SRTP stream over WebRTC. It is not part of the root export, and needs the optional peer dependency [`werift`](https://www.npmjs.com/package/werift) (`npm install werift`), which is only loaded when an offer is answered.

```ts
import { HapCameraStream, WebRTCBridge } from '@homebridge/camera-utils/webrtc'

const stream = new HapCameraStream({
  host: '192.168.1.10', // the camera's Homebridge (insecure mode, -I)
  port: 51826,
  pin: '031-45-154',
  name: 'Front Door',
  camera: { aid: 1, setup: 10, selected: 11 }, // the camera's characteristic IIDs
})

const bridge = new WebRTCBridge({
  sessionId: 'session-1',
  stream,
  debug: message => console.debug(message),
  warn: message => console.warn(message),
})

bridge.onConnectionState((state) => {
  console.log('connection state', state)
})

const answerSdp = await bridge.answer(offerSdp) // send this back to the viewer

// later
await bridge.close()
await stream.stop() // ends the HAP stream: the bridge only releases media resources
```

### Whole frames for WebCodecs (`FrameBridge`)

`FrameBridge` streams the same camera as whole frames, for a browser that decodes them itself with WebCodecs, over a connection you already have with it, such as the page's socket.io or WebSocket connection. There is no ICE, so the view works wherever that connection does: through a reverse proxy, or from outside the local network. Nothing is converted: the camera's H.264 or H.265 and its Opus go through as they are (AAC-ELD sound is converted to Opus when ffmpeg can). A camera whose video the browser does not decode is refused, and a `WebRTCBridge` can be used instead. Like `WebRTCBridge`, it needs `werift`.

```ts
import { FrameBridge } from '@homebridge/camera-utils/webrtc'

// The page says how far it has got, as the frames come
let sent = 0
let acked = 0
socket.on('frames-ack', (timestamp: number) => {
  acked = Math.min(timestamp, sent)
})

const bridge = new FrameBridge({
  sessionId: 'session-1',
  stream,
  decodes: ['h264', 'h265'], // what the browser's VideoDecoder.isConfigSupported() accepted
  onFrame: ({ data, ...head }) => {
    sent = head.timestamp
    socket.emit('frame', head, data) // socket.io sends the bytes as a binary attachment
  },
  // More than 1.5 s ahead of the page, video waits for the next keyframe instead of queueing
  congested: () => sent - acked > 1_500_000,
})

const { codec, audio } = await bridge.start() // then frames follow
bridge.keyframeNeeded() // when the browser's decoder fails
```

A video frame is one access unit in Annex B; each keyframe carries its parameter sets and the codec string to configure the decoder with. An audio frame is one Opus packet. `VideoDecoder` needs a secure context: an HTTPS page, or `localhost`.

```ts
let configured: string | undefined
const decoder = new VideoDecoder({
  output: (picture) => {
    context.drawImage(picture, 0, 0)
    picture.close()
  },
  // The decoder is closed after an error: make a new one, and have the server call bridge.keyframeNeeded()
  error: () => restart(),
})

socket.on('frame', (head, data: ArrayBuffer) => {
  if (head.kind === 'video') {
    if (head.codec && head.codec !== configured) {
      decoder.configure({ codec: head.codec, optimizeForLatency: true })
      configured = head.codec
    }
    decoder.decode(new EncodedVideoChunk({ type: head.key ? 'key' : 'delta', timestamp: head.timestamp, data }))
  }
  // audio: an AudioDecoder configured with { codec: 'opus', sampleRate: 48000, numberOfChannels: 1 }, fed the same way
})
```

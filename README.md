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

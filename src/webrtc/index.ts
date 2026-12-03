/**
 * Public API of `@homebridge/camera-utils/webrtc`: bridge a HomeKit (HAP) camera to a WebRTC viewer.
 * Requires the optional peer dependency `werift`, which is only loaded when a bridge answers an offer.
 */
export { capacityFor, isOverloaded, LOAD_PER_CORE_LIMIT } from './capacity.js'
export type { CameraCapacity } from './capacity.js'
export { CameraError } from './errors.js'
export type { CameraErrorType } from './errors.js'
export { HapCameraStream } from './hap-stream.js'
export type { AudioCodecName, CameraEndpoint, CameraIids, HapCameraStreamOptions, StreamTarget, VideoCodecName, VideoParameters } from './hap-stream.js'
export { WebRTCBridge } from './media-bridge.js'
export type { BridgeStats, CameraBridge, CameraBridgeOptions, CameraStreamLike, ConnectionState } from './media-bridge.js'
export { TierCameraStream } from './tier-stream.js'
export type { TierCameraIids, VideoTier } from './tier-stream.js'
export { DirectWebRTCSession } from './webrtc-direct.js'
export type { WebRTCCameraIids } from './webrtc-direct.js'

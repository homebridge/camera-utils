/**
 * Public API of `@homebridge/camera-utils/webrtc`: bridge a HomeKit (HAP) camera to a WebRTC viewer, or to a viewer
 * that decodes whole frames itself (FrameBridge).
 * Requires the optional peer dependency `werift`, which is only loaded when a bridge answers an offer or starts.
 */
export { capacityFor, isOverloaded, LOAD_PER_CORE_LIMIT } from './capacity.js'
export type { CameraCapacity } from './capacity.js'
export { avcCodecString, hevcCodecString } from './codec-string.js'
export { Depacketizer } from './depacketize.js'
export type { AccessUnit, DepacketizerStats } from './depacketize.js'
export { CameraError } from './errors.js'
export type { CameraErrorType } from './errors.js'
export { canConvertAudio, canConvertVideo, findFfmpeg, findVideoEncoder, parseCapabilities, parseCodecList, probeFfmpeg, videoEncoderCandidates } from './ffmpeg.js'
export type { FfmpegInfo } from './ffmpeg.js'
export { FrameBridge } from './frame-bridge.js'
export type { FrameBridgeOptions, FrameBridgeStats, MediaFrame } from './frame-bridge.js'
export { HapCameraStream } from './hap-stream.js'
export type { AudioCodecName, CameraEndpoint, CameraIids, HapCameraStreamOptions, StreamTarget, VideoCodecName, VideoParameters } from './hap-stream.js'
export { KEYFRAME_GAP, MEDIA_TIMEOUT, WebRTCBridge } from './media-bridge.js'
export type { BridgeStats, CameraBridge, CameraBridgeOptions, CameraStreamLike, ConnectionState, IceServer } from './media-bridge.js'
export { OpusForwarder } from './opus.js'
export { chooseTier, decodeTiers, readVideoTier, TierCameraStream } from './tier-stream.js'
export type { TierCameraIids, VideoTier } from './tier-stream.js'
export * as tlv from './tlv.js'
export { DirectWebRTCSession } from './webrtc-direct.js'
export type { WebRTCCameraIids } from './webrtc-direct.js'

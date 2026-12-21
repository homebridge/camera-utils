/**
 * The frame bridge streams a camera to a viewer as whole frames, for a browser that decodes them itself with WebCodecs.
 *
 *   camera --SRTP--> UDP socket --decrypt--> depacketize --onFrame()--> the caller's connection --> VideoDecoder
 *
 * The frames go over a connection the caller already has with the viewer, such as the WebSocket of a web page, so the
 * view works wherever that connection does: through a reverse proxy, or from outside the local network, where a
 * WebRTC view without STUN or TURN can not connect. The camera's H.264 or H.265 goes through as it is, whatever this
 * machine could convert, so the viewer must decode what the camera sends: a camera whose only codec the viewer does
 * not decode is refused, and the caller can use a WebRTCBridge instead. Opus sound goes through as it is; AAC-ELD,
 * which browsers do not decode, is converted to Opus when ffmpeg can, and the view is silent otherwise.
 *
 * The camera side, SRTP keys, RTCP, keyframe requests and the silence watchdog, works as in WebRTCBridge.
 */
import type { Buffer } from 'node:buffer'
import type dgram from 'node:dgram'

import type { SrtcpSession, SrtpSession } from 'werift'
import type { FfmpegProvider, Spawn } from './ffmpeg.js'
import type { AudioCodecName, CameraEndpoint, VideoCodecName, VideoParameters } from './hap-stream.js'
import type { CameraStreamLike, ConnectionState } from './media-bridge.js'

import crypto from 'node:crypto'

import { Depacketizer, rtpPayload } from './depacketize.js'
import { CameraError } from './errors.js'
import { AacEldToOpus, canConvertAudio, findFfmpeg } from './ffmpeg.js'
import { KEYFRAME_GAP, MEDIA_TIMEOUT } from './media-bridge.js'
import { CAMERA_OPUS_PAYLOAD_TYPE } from './opus.js'
import { bindSocket, growReceiveBuffer, localAddressFor } from './udp.js'

/** HAP cameras end a stream they get no RTCP for */
const RTCP_INTERVAL = 1000
/** At most one warning for packets that fail SRTP, in this time */
const DECRYPT_WARN_GAP = 10_000

const DEFAULT_VIDEO: VideoParameters = {
  width: 1280,
  height: 720,
  fps: 30,
  bitrate: 1500,
  mtu: 1200,
}

/**
 * A frame for the viewer. A video frame is one access unit in Annex B, for a WebCodecs VideoDecoder configured with
 * the frame's codec string and no description; a keyframe carries its parameter sets and the codec string, and the
 * decoder is configured again when the string changes. An audio frame is one Opus packet, for an AudioDecoder
 * configured for Opus at 48 kHz, one channel. Timestamps are microseconds on one clock for both.
 */
export interface MediaFrame {
  kind: 'video' | 'audio'
  /** A video keyframe; always true for audio */
  key: boolean
  /** Microseconds since the view started */
  timestamp: number
  /** The codec string: on every video keyframe (`avc1.…` or `hvc1.…`), and `opus` on audio */
  codec?: string
  data: Uint8Array
}

export interface FrameBridgeOptions {
  sessionId: string
  stream: CameraStreamLike
  /** Each frame, in order. Called as the camera's packets arrive: it must not block. */
  onFrame: (frame: MediaFrame) => void
  /** The video codecs the viewer decodes (VideoDecoder.isConfigSupported); H.264 alone when absent */
  decodes?: VideoCodecName[]
  /** Whether the viewer plays the sound; true when absent */
  audio?: boolean
  /** The size, frame rate and bitrate to ask the camera for; 1280x720 at 30 fps and 1500 kbps when absent */
  video?: VideoParameters
  /**
   * True while the connection to the viewer is backed up, such as a WebSocket with data still queued. Video is then
   * dropped up to the next keyframe, which the camera is asked for once the connection has caught up, instead of
   * queued: a queue would only add delay.
   */
  congested?: () => boolean
  /** Milliseconds without video, or without a keyframe while one is needed, before the view is stalled */
  mediaTimeout?: number
  /** Finds ffmpeg, for AAC-ELD sound; replaceable for tests */
  ffmpeg?: FfmpegProvider
  spawn?: Spawn
  debug?: (message: string) => void
  /** Reported when ffmpeg fails to start or stops unexpectedly */
  warn?: (message: string) => void
  /** Called with what happened and what to check, just before the view is reported 'stalled' */
  onStall?: (what: string, why: string) => void
}

/** What a view carried, for the log line at its end */
export interface FrameBridgeStats {
  videoPackets: number
  videoFrames: number
  videoBytes: number
  keyframes: number
  audioFrames: number
  /** Camera packets missing from the sequence on arrival */
  packetsLost: number
  /** Frames dropped because a packet of theirs was lost, or could not be read */
  framesBroken: number
  /** Frames dropped while waiting for a keyframe, after a loss or a backed-up connection */
  framesSkipped: number
  /** Frames dropped because the connection to the viewer was backed up */
  framesDropped: number
  decryptFailures: number
  keyframeRequests: number
  /** Keyframes the viewer asked for, as its decoder failed */
  viewerKeyframeRequests: number
}

/** The optional peer dependency, loaded on first use so the rest of the package works without it */
type Werift = typeof import('werift')

let werift: Promise<Werift> | undefined
function loadWerift(): Promise<Werift> {
  werift ??= import('werift')
  return werift
}

/**
 * The key a camera's media decrypts under: the one it answered, or for a classic camera possibly the one it was given.
 * Each is tried until a packet authenticates, and that one is kept.
 */
class CameraKeys {
  private found = false

  constructor(private sessions: Array<{ session: SrtpSession, whose: string }>, private readonly onFound: (whose: string) => void) {}

  decrypt(msg: Buffer): Buffer {
    let failure: unknown
    for (const candidate of this.sessions) {
      try {
        const plain = candidate.session.decrypt(msg)
        if (!this.found) {
          this.found = true
          this.sessions = [candidate]
          this.onFound(candidate.whose)
        }
        return plain
      } catch (e) {
        failure ??= e
      }
    }
    throw failure
  }
}

/**
 * RTP timestamps to microseconds on the view's clock. Each stream starts at the moment its first packet arrived, so
 * sound and picture line up to within their arrival; after that the camera's own clock counts.
 */
class MediaClock {
  private last?: number
  private ticks = 0
  private base = 0

  constructor(private readonly rate: number, private readonly origin: number) {}

  micros(timestamp: number): number {
    if (this.last === undefined) {
      this.base = (performance.now() - this.origin) * 1000
    } else {
      this.ticks += (timestamp - this.last) | 0 // signed, across the 32-bit wrap
    }
    this.last = timestamp
    return Math.round(this.base + this.ticks * 1e6 / this.rate)
  }
}

export class FrameBridge {
  private readonly stateListeners: Array<(state: ConnectionState) => void> = []
  private readonly mediaTimeout: number
  private readonly origin = performance.now()
  private readonly startedAt = Date.now()
  private readonly video: VideoParameters
  private lib!: Werift
  private socket?: dgram.Socket
  private camera?: CameraEndpoint
  private srtp?: CameraKeys
  private audioSrtp?: CameraKeys
  private srtcp?: SrtcpSession
  private depacketizer?: Depacketizer
  private audioConverter?: AacEldToOpus
  private passthroughAudio = false
  private audioConfig: { codec: AudioCodecName, sampleRate: number } = { codec: 'opus', sampleRate: 16 }
  private videoClock?: MediaClock
  private audioClock?: MediaClock
  private rtcpSsrc = 0
  private firSequence = 0
  private lastKeyframeRequest = 0
  private lastSequence?: number
  private lastVideoAt = 0
  /** Since when a keyframe has been needed and none has been sent */
  private waitingSince?: number
  private rtcpTimer?: ReturnType<typeof setInterval>
  private watchdog?: ReturnType<typeof setInterval>
  private decryptWarnedAt = 0
  private connected = false
  private closed = false
  private readonly counts: FrameBridgeStats = {
    videoPackets: 0,
    videoFrames: 0,
    videoBytes: 0,
    keyframes: 0,
    audioFrames: 0,
    packetsLost: 0,
    framesBroken: 0,
    framesSkipped: 0,
    framesDropped: 0,
    decryptFailures: 0,
    keyframeRequests: 0,
    viewerKeyframeRequests: 0,
  }

  /** The codec of the camera's video, once started */
  public codec?: VideoCodecName
  /** Whether the camera's sound is on the view, once started */
  public audio = false
  /** The step the view is at, named in the log when it fails */
  public step = 'starting'

  constructor(private readonly options: FrameBridgeOptions) {
    this.mediaTimeout = options.mediaTimeout ?? MEDIA_TIMEOUT
    this.video = {
      ...DEFAULT_VIDEO,
      ...options.video,
    }
  }

  public get stats(): FrameBridgeStats {
    const lost = this.depacketizer?.stats
    return {
      ...this.counts,
      packetsLost: lost?.packetsLost ?? 0,
      framesBroken: lost?.framesBroken ?? 0,
      framesSkipped: lost?.framesSkipped ?? 0,
    }
  }

  /** 'connected' once the first keyframe is sent, and 'stalled' when the video stops or no keyframe comes */
  public onConnectionState(listener: (state: ConnectionState) => void): void {
    this.stateListeners.push(listener)
  }

  private emitState(state: ConnectionState): void {
    this.stateListeners.forEach(listener => listener(state))
  }

  private elapsed(): string {
    return `+${Date.now() - this.startedAt} ms`
  }

  private checkOpen(): void {
    if (this.closed) {
      throw new CameraError('ENDPOINT_UNREACHABLE', 'Camera session ended')
    }
  }

  /**
   * Start the camera's stream. Resolves with the video codec and whether there is sound once the camera has started;
   * frames follow through onFrame. Rejects with a CameraError whose message can be shown, such as for a camera whose
   * video the viewer does not decode.
   */
  public async start(): Promise<{ codec: VideoCodecName, audio: boolean }> {
    this.lib = await loadWerift()
    this.checkOpen()
    this.step = 'camera codecs'
    const { stream } = this.options
    const codecs = await stream.audioCodecs().catch(() => [])
    this.checkOpen()
    const videoCodecs: VideoCodecName[] = await (stream.videoCodecs?.() ?? Promise.resolve([])).catch(() => [])
    this.checkOpen()
    if (stream.videoPayloadType !== undefined) {
      this.video.payloadType = stream.videoPayloadType
    }
    // As for WebRTC: a camera that offers H.264 streams that; HEVC is only for a camera that has nothing else
    const codec: VideoCodecName = videoCodecs.includes('h265') && !videoCodecs.includes('h264')
      ? 'h265'
      : 'h264'
    const decodes = this.options.decodes ?? ['h264']
    if (!decodes.includes(codec)) {
      throw new CameraError('ENDPOINT_UNREACHABLE', codec === 'h265'
        ? 'This camera sends HEVC video, which this browser can not decode'
        : 'This camera sends H.264 video, which this browser can not decode', `the viewer decodes ${decodes.join(', ') || 'nothing'}`)
    }
    this.codec = codec
    this.video.codec = codec
    this.depacketizer = new Depacketizer(codec)

    const wantsAudio = this.options.audio !== false
    const opus = codecs.some(c => c.codec === 'opus')
    const aacEld = codecs.some(c => c.codec === 'aac-eld')
    this.passthroughAudio = wantsAudio && opus
    let convert = false
    if (wantsAudio && !opus && aacEld) {
      const info = await (this.options.ffmpeg ?? findFfmpeg)().catch(() => null)
      this.checkOpen()
      if (info && canConvertAudio(info)) {
        convert = true
        const { spawn, debug, warn } = this.options
        const converter = new AacEldToOpus({ spawn, debug, warn })
        this.audioConverter = converter
        await converter.prepare()
        this.checkOpen()
        converter.start(info, packet => this.onConvertedAudio(packet))
      }
    }
    this.audioConfig = convert
      ? { codec: 'aac-eld', sampleRate: 16 }
      : chooseAudio(codecs)
    this.audio = this.passthroughAudio || convert
    this.options.debug?.(`starting: ${codec === 'h265'
      ? 'HEVC'
      : 'H.264'} ${this.video.width}x${this.video.height} ${this.video.fps} fps ${this.video.bitrate} kbps, passed through; sound ${this.passthroughAudio
      ? `Opus at ${this.audioConfig.sampleRate} kHz, passed through`
      : (convert
          ? 'AAC-ELD, converted to Opus'
          : 'off')}`)
    await this.startCamera()
    return { codec, audio: this.audio }
  }

  private async startCamera(): Promise<void> {
    const { SrtpSession, SrtcpSession } = this.lib
    const { stream } = this.options
    this.step = 'local address'
    const address = await localAddressFor(stream.host)
    this.checkOpen()
    const socket = await bindSocket(address)
    if (this.closed) {
      socket.close()
      this.checkOpen()
    }
    this.socket = socket
    growReceiveBuffer(socket)
    const key = crypto.randomBytes(16)
    const salt = crypto.randomBytes(14)
    const port = socket.address().port
    this.step = 'camera setup'
    const camera = await stream.setup({
      address,
      videoPort: port,
      audioPort: port,
      srtpKey: key,
      srtpSalt: salt,
    })
    this.checkOpen()
    this.options.debug?.(`${this.elapsed()} setup: local RTP ${address}:${port}, camera ${camera.address}:${camera.videoPort}, ssrc ${camera.ssrc}, audio ssrc ${camera.audioSsrc}`)
    this.camera = camera

    const decryptFor = (kind: string, theirKey: Buffer, theirSalt: Buffer) => {
      const session = (remoteKey: Buffer, remoteSalt: Buffer) => new SrtpSession({
        keys: {
          localMasterKey: key,
          localMasterSalt: salt,
          remoteMasterKey: remoteKey,
          remoteMasterSalt: remoteSalt,
        },
        profile: 1,
      })
      const same = theirKey.equals(key) && theirSalt.equals(salt)
      const sessions = [
        {
          session: session(theirKey, theirSalt),
          whose: same ? 'the key we sent' : 'the camera\'s own key',
        },
      ]
      if (!stream.encryptsWithOwnKey && !same) {
        sessions.push({
          session: session(key, salt),
          whose: 'the key we sent',
        })
      }
      return new CameraKeys(sessions, whose => this.options.debug?.(`${this.elapsed()} ${kind} from the camera decrypts under ${whose}`))
    }
    this.srtp = decryptFor('video', camera.srtpKey, camera.srtpSalt)
    this.audioSrtp = decryptFor('audio', camera.audioSrtpKey, camera.audioSrtpSalt)
    const rtcpKey = stream.encryptsWithOwnKey
      ? { key, salt }
      : { key: camera.srtpKey, salt: camera.srtpSalt }
    this.srtcp = new SrtcpSession({
      keys: {
        localMasterKey: rtcpKey.key,
        localMasterSalt: rtcpKey.salt,
        remoteMasterKey: camera.srtpKey,
        remoteMasterSalt: camera.srtpSalt,
      },
      profile: 1,
    })
    socket.on('message', msg => this.onCameraPacket(msg))
    socket.on('error', err => this.options.debug?.(`camera socket error ${err.message}`))

    this.rtcpSsrc = stream.videoSsrcOurs ?? crypto.randomBytes(4).readUInt32BE()
    this.step = 'camera start'
    await stream.start({ ...this.video, audio: this.audioConfig })
    this.checkOpen()
    this.options.debug?.(`${this.elapsed()} stream started on the camera`)
    this.step = 'media'
    this.videoClock = new MediaClock(90000, this.origin)
    this.audioClock = new MediaClock((this.audioConverter
      ? 48
      : this.audioConfig.sampleRate) * 1000, this.origin)
    this.waitingSince = Date.now()
    this.rtcpTimer = setInterval(() => {
      this.sendReceiverReport()
      this.askForKeyframeIfNeeded()
    }, RTCP_INTERVAL)
    this.rtcpTimer.unref()
    this.requestKeyframe()
    this.lastVideoAt = Date.now()
    this.watchdog = setInterval(() => this.checkVideo(), Math.min(1000, this.mediaTimeout / 2))
    this.watchdog.unref()
  }

  /**
   * The viewer's decoder failed, or it lost its place: the frames up to the next keyframe are not sent, and the camera
   * is asked for one.
   */
  public keyframeNeeded(): void {
    this.counts.viewerKeyframeRequests++
    this.depacketizer?.skipToKeyframe()
    this.waitingSince ??= Date.now()
    this.requestKeyframe()
  }

  private congested(): boolean {
    try {
      return this.options.congested?.() === true
    } catch {
      return false
    }
  }

  /** While a keyframe is needed and the connection can take one, the camera is asked again (within KEYFRAME_GAP) */
  private askForKeyframeIfNeeded(): void {
    if (this.depacketizer?.waitingForKeyframe && !this.congested()) {
      this.requestKeyframe()
    }
  }

  /** Ask the camera for a keyframe (RTCP PLI, and FIR for cameras that only know that one); at most one in KEYFRAME_GAP */
  private requestKeyframe(): void {
    const camera = this.camera
    if (this.closed || !this.socket || !this.srtcp || !camera) {
      return
    }
    const now = Date.now()
    if (now - this.lastKeyframeRequest < KEYFRAME_GAP) {
      return
    }
    this.lastKeyframeRequest = now
    this.counts.keyframeRequests++
    const { RtcpPayloadSpecificFeedback, PictureLossIndication, FullIntraRequest } = this.lib
    const pli = new RtcpPayloadSpecificFeedback({
      feedback: new PictureLossIndication({ senderSsrc: this.rtcpSsrc, mediaSsrc: camera.ssrc }),
    })
    const fir = new RtcpPayloadSpecificFeedback({
      feedback: new FullIntraRequest({
        senderSsrc: this.rtcpSsrc,
        mediaSsrc: camera.ssrc,
        fir: [
          { ssrc: camera.ssrc, sequenceNumber: this.firSequence++ & 0xFF },
        ],
      }),
    })
    for (const packet of [pli, fir]) {
      try {
        this.socket.send(this.srtcp.encrypt(packet.serialize()), camera.videoPort, camera.address)
      } catch (e) {
        this.options.debug?.(`keyframe request failed: ${(e as Error).message}`)
      }
    }
  }

  private sendReceiverReport(): void {
    const camera = this.camera
    if (!this.socket || !this.srtcp || !camera) {
      return
    }
    const { RtcpRrPacket, RtcpReceiverInfo } = this.lib
    const report = new RtcpRrPacket({
      ssrc: this.rtcpSsrc,
      reports: [
        new RtcpReceiverInfo({
          ssrc: camera.ssrc,
          fractionLost: 0,
          packetsLost: 0,
          highestSequence: this.lastSequence ?? 0,
          jitter: 0,
          lsr: 0,
          dlsr: 0,
        }),
      ],
    }).serialize()
    try {
      this.socket.send(this.srtcp.encrypt(report), camera.videoPort, camera.address)
    } catch { /* a socket that is closing */ }
  }

  private onCameraPacket(msg: Buffer): void {
    const camera = this.camera
    if (!camera || !this.srtp || this.closed || this.lib.isRtcp(msg) || msg.length < 12) {
      return // the camera's sender reports aren't needed
    }
    if (msg.readUInt32BE(8) === camera.audioSsrc) {
      this.onCameraAudio(msg)
      return
    }
    const plain = this.decryptWith(this.srtp, msg, 'video')
    if (!plain || !this.depacketizer) {
      return
    }
    this.lastSequence = plain.readUInt16BE(2)
    this.lastVideoAt = Date.now()
    this.counts.videoPackets++
    for (const frame of this.depacketizer.push(plain)) {
      this.sendVideo(frame)
    }
    if (this.depacketizer.waitingForKeyframe) {
      this.waitingSince ??= Date.now()
      this.askForKeyframeIfNeeded()
    }
  }

  private sendVideo(frame: { data: Buffer, key: boolean, timestamp: number, codec?: string }): void {
    if (this.congested()) {
      this.counts.framesDropped++
      this.depacketizer?.skipToKeyframe()
      this.waitingSince ??= Date.now()
      return
    }
    const timestamp = (this.videoClock as MediaClock).micros(frame.timestamp)
    this.counts.videoFrames++
    this.counts.videoBytes += frame.data.length
    if (frame.key) {
      this.counts.keyframes++
      this.waitingSince = undefined
    }
    this.options.onFrame({
      kind: 'video',
      key: frame.key,
      timestamp,
      ...(frame.codec
        ? { codec: frame.codec }
        : {}),
      data: frame.data,
    })
    if (frame.key && !this.connected) {
      this.connected = true
      this.options.debug?.(`${this.elapsed()} first keyframe sent (${frame.codec ?? 'codec unknown'}, ${frame.data.length} bytes)`)
      this.emitState('connected')
    }
  }

  private onCameraAudio(msg: Buffer): void {
    if (!this.audioSrtp || !(this.audioConverter || this.passthroughAudio)) {
      return
    }
    const plain = this.decryptWith(this.audioSrtp, msg, 'audio')
    if (!plain) {
      return
    }
    if (this.audioConverter) {
      this.audioConverter.write(plain)
    } else if ((plain[1] & 0x7F) === CAMERA_OPUS_PAYLOAD_TYPE) { // not its comfort noise
      this.sendAudio(plain)
    }
  }

  /** The converter's Opus, in RTP at 48 kHz */
  private onConvertedAudio(packet: Buffer): void {
    if (!this.closed) {
      this.sendAudio(packet)
    }
  }

  private sendAudio(rtp: Buffer): void {
    const payload = rtpPayload(rtp)
    if (!payload || !this.audioClock || !this.connected || this.congested()) {
      return // sound waits for the first picture, so the two start together
    }
    this.counts.audioFrames++
    this.options.onFrame({
      kind: 'audio',
      key: true,
      timestamp: this.audioClock.micros(rtp.readUInt32BE(4)),
      codec: 'opus',
      data: payload,
    })
  }

  /** Decrypts a camera packet. A packet that fails SRTP authentication is dropped, and counted; one warning per 10 s. */
  private decryptWith(keys: CameraKeys, msg: Buffer, kind: string): Buffer | undefined {
    try {
      return keys.decrypt(msg)
    } catch (e) {
      this.counts.decryptFailures++
      const now = Date.now()
      if (now - this.decryptWarnedAt >= DECRYPT_WARN_GAP) {
        this.decryptWarnedAt = now
        this.options.warn?.(`${this.elapsed()} ${kind} packets fail SRTP decryption (${this.counts.decryptFailures} so far, dropped): ${(e as Error).message}`)
      }
      return undefined
    }
  }

  /** The camera stopped sending, or sends no keyframe while one is needed: the view would stay frozen or blank */
  private checkVideo(): void {
    if (this.closed) {
      return
    }
    const now = Date.now()
    const silent = now - this.lastVideoAt
    if (silent >= this.mediaTimeout) {
      this.stall(`no video from the camera for ${Math.round(silent / 1000)} s`, 'the camera stopped streaming')
      return
    }
    if (this.waitingSince !== undefined && now - this.waitingSince >= this.mediaTimeout) {
      const seconds = Math.round((now - this.waitingSince) / 1000)
      if (this.counts.framesDropped > 0 && this.congested()) {
        this.stall(`no keyframe could be sent for ${seconds} s`, 'the connection to the viewer is too slow for the camera\'s video')
      } else {
        this.stall(`no keyframe from the camera for ${seconds} s`, 'the camera sends no keyframe when asked, or its keyframes are lost on the way to this machine')
      }
    }
  }

  private stall(what: string, why: string): void {
    clearInterval(this.watchdog)
    this.options.onStall?.(what, why)
    this.emitState('stalled')
  }

  /** Release the media resources. The session manager stops the HAP stream itself. */
  public async close(): Promise<void> {
    this.closed = true
    clearInterval(this.rtcpTimer)
    clearInterval(this.watchdog)
    if (this.socket) {
      this.socket.close()
      this.socket = undefined
    }
    this.audioConverter?.stop()
  }
}

/**
 * The audio to ask the camera for. AAC-ELD is only ever 16 kHz. For Opus, a classic camera offers 8, 16 or 24 kHz and
 * sends the rate asked for; an iOS 27 camera may offer only 32 or 48 kHz, and sends that whatever is asked.
 */
function chooseAudio(codecs: Array<{ codec: AudioCodecName, sampleRates: number[] }>): { codec: AudioCodecName, sampleRate: number } {
  const chosen = codecs.find(c => c.codec === 'opus') ?? codecs[0] ?? { codec: 'opus' as const, sampleRates: [] }
  const classic = chosen.sampleRates.filter(r => r <= 24)
  return {
    codec: chosen.codec,
    sampleRate: chosen.codec === 'aac-eld'
      ? 16
      : (Math.max(...classic, 0) || chosen.sampleRates[0] || 16),
  }
}

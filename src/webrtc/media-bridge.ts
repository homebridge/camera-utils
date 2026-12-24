/**
 * The media bridge turns a camera's SRTP stream into a WebRTC session for a viewer.
 *
 *   camera --SRTP H.264--> UDP socket --decrypt--> werift track --DTLS-SRTP--> viewer
 *
 * Ported from homebridge-alexa (https://github.com/NorthernMan54/homebridge-alexa, src/lib/camera/bridge.js),
 * by the same author, and used with the owner's permission.
 *
 * H.264 passes through untouched. With ffmpeg (see ffmpeg.ts) the camera's AAC-ELD audio is converted to Opus on a
 * second track, and a camera that sends only HEVC is converted to H.264. Without ffmpeg the view is H.264 video alone.
 * Keyframes are requested from the camera (RTCP PLI and FIR) at the start and when the viewer asks.
 */
import type { Buffer } from 'node:buffer'
import type dgram from 'node:dgram'

import type { MediaStreamTrack, RTCIceCandidate, RTCPeerConnection, RtpPacket, SrtcpSession, SrtpSession } from 'werift'
import type { FfmpegProvider, Spawn } from './ffmpeg.js'
import type { AudioCodecName, CameraEndpoint, StreamTarget, VideoCodecName, VideoParameters } from './hap-stream.js'

import crypto from 'node:crypto'

import { DecodeWatch } from './decode-watch.js'
import { CameraError } from './errors.js'
import { AacEldToOpus, canConvertAudio, canConvertVideo, ffmpegVersion, findFfmpeg, HevcToH264, prefersSmallTier } from './ffmpeg.js'
import { h264StreamInfo } from './h264-info.js'
import { H264ParamSetFixer, startsKeyframe } from './h264-param-sets.js'
import { CAMERA_OPUS_PAYLOAD_TYPE, OpusForwarder } from './opus.js'
import { TalkbackForwarder } from './talkback.js'
import { bindSocket, growReceiveBuffer, localAddressFor, receiveBufferDrops } from './udp.js'

/** ICE gathering budget: host candidates arrive within milliseconds, a stuck interface must not hold the answer */
const GATHER_TIMEOUT = 2500
/** Other interfaces' candidates of the wanted type arrive within a few ms of the first */
const CANDIDATE_GRACE = 100
/** Only routed, never sent to: finds the interface toward the internet */
const DEFAULT_ROUTE_PROBE = '8.8.8.8'
/** A receive buffer below this can overflow on a camera's keyframe burst */
const SMALL_BUFFER = 1024 * 1024
/** HAP cameras end a stream they get no RTCP for */
const RTCP_INTERVAL = 1000
/** At most one keyframe request to the camera in this time */
export const KEYFRAME_GAP = 2000
/** Video stopped this long: the camera, its Homebridge or the network has gone */
export const MEDIA_TIMEOUT = 10_000
/** At most one warning for packets that fail SRTP, in this time */
const DECRYPT_WARN_GAP = 10_000
/** At most this many video packets are held before the browser connects (a few seconds of video) */
const MAX_HELD_PACKETS = 2000
/**
 * Sent packets kept for a viewer that reports them missing. werift keeps 128, fewer than one large keyframe has, so the
 * start of a lost keyframe could never be sent again.
 */
const RETRANSMISSION_PACKETS = 2048

const DEFAULT_VIDEO: VideoParameters = {
  width: 1280,
  height: 720,
  fps: 30,
  bitrate: 1500,
  mtu: 1200,
}

/** What the bridge needs of the HAP side of a stream; HapCameraStream is one */
export interface CameraStreamLike {
  host: string
  name: string
  audioCodecs: () => Promise<Array<{ codec: AudioCodecName, sampleRates: number[] }>>
  setup: (target: StreamTarget) => Promise<CameraEndpoint>
  start: (parameters?: VideoParameters) => Promise<void>
  /** The video codecs the camera offers; absent or empty is taken as H.264 */
  videoCodecs?: () => Promise<VideoCodecName[]>
  /**
   * True when the camera sends under the key it answered and takes our RTCP under ours (an iOS 27 camera). Otherwise
   * our RTCP goes under the camera's key, and its media is decrypted under ours or its own, whichever authenticates.
   */
  encryptsWithOwnKey?: boolean
  /** The SSRC to send our RTCP from, when the camera was told one */
  videoSsrcOurs?: number
  /** The SSRC to send talkback from, when the camera was told one */
  audioSsrcOurs?: number
  /** The payload type of the camera's audio, when the camera chooses it; read after audioCodecs() */
  audioPayloadType?: number
  /** The payload type the camera sends its video under, when the camera chooses it; read after videoCodecs() */
  videoPayloadType?: number
}

export type ConnectionState = 'new' | 'connecting' | 'connected' | 'disconnected' | 'failed' | 'closed' | 'stalled'

/** What a view carried, for the log line at its end */
export interface BridgeStats {
  videoPackets: number
  videoBytes: number
  audioPackets: number
  decryptFailures: number
  keyframeRequests: number
  /** Camera packets missing from the sequence on arrival: lost between the camera and this machine */
  packetsLost: number
  /** Keyframes in the video sent to the viewer */
  keyframes: number
  /** Packets the viewer reported missing (NACK): loss on the way to the viewer */
  nacked: number
  /** Keyframe requests from the viewer */
  viewerKeyframeRequests: number
  /** The viewer's audio packets sent to the camera's speaker */
  talkbackPackets: number
}

/** A STUN or TURN server for ICE */
export interface IceServer {
  urls: string | string[]
  username?: string
  credential?: string
}

export interface CameraBridge {
  /** Build the SDP answer to the viewer's offer, with every ICE candidate: nothing is trickled */
  answer: (offerSdp: string) => Promise<string>
  /** The WebRTC connection's state, and 'stalled' when the camera's video stops */
  onConnectionState: (listener: (state: ConnectionState) => void) => void
  /** Whether the camera's audio is on the stream; known once the answer is built */
  readonly audio?: boolean
  /** Whether the camera's video is converted (HEVC to H.264); known once the answer is built */
  readonly transcoded?: boolean
  /** Whether the viewer's audio goes to the camera's speaker; known once the answer is built */
  readonly talkback?: boolean
  /** The step the view is at, named in the log when it fails */
  readonly step?: string
  /** Counts for the log, read when the view ends */
  readonly stats?: BridgeStats
  /** Release the media resources. The session manager stops the HAP stream itself. */
  close: () => Promise<void>
}

export interface CameraBridgeOptions {
  sessionId: string
  stream: CameraStreamLike
  mediaTimeout?: number
  /** Whether this machine can convert HEVC cameras to H.264; absent is allowed */
  hevcAllowed?: boolean
  /** Finds ffmpeg; replaceable for tests */
  ffmpeg?: FfmpegProvider
  spawn?: Spawn
  debug?: (message: string) => void
  /** Reported when ffmpeg fails to start or stops unexpectedly */
  warn?: (message: string) => void
  /** Notable events of a view, in a line each: today, a stream converted because it is too large for the viewer */
  info?: (message: string) => void
  /**
   * STUN and TURN servers for a viewer that is not on the local network. Absent or empty: host candidates only.
   * With servers the answer also waits (within the gathering budget) for the candidate that matters most: a relay
   * candidate when there is a TURN server, else a server-reflexive one.
   */
  iceServers?: IceServer[]
  /**
   * The local interface ICE gathers on: an IPv4 address, or 'default-route' for the interface toward the internet,
   * so Docker bridges, VPNs and other virtual interfaces offer the viewer no candidates. Absent: every interface.
   */
  iceInterface?: 'default-route' | (string & {})
  /**
   * Milliseconds a viewer may ask for keyframes nonstop before the view is called stalled: it can not decode the
   * camera's video, which can not be asked for another format. Absent: not checked. Also enables the warning for a
   * small UDP receive buffer, and counting the packets this host drops.
   */
  decodeTimeout?: number
  /** The highest H.264 level_idc (41 is 4.1, 1080p) the viewer decodes: a camera's H.264 above it is converted. Absent: passed through. */
  maxH264Level?: number
  /** Ask a camera in software on weak (ARM) hardware for its small tier (640x360) when its video is converted */
  preferSmallVideo?: boolean
  /**
   * Send the viewer's audio to the camera's speaker. Set it only for a camera that has one. It needs an iOS 27 camera
   * (TierCameraStream) with Opus audio, and a viewer that offers to send audio; otherwise the view is one-way.
   */
  talkback?: boolean
  /** Called with what happened and what to check, just before a view is reported 'stalled' */
  onStall?: (what: string, why: string) => void
}

/** The small tier's size and bitrate: 640x360, at most 600 kbps */
function smallVideo(video: VideoParameters): VideoParameters {
  return {
    width: 640,
    height: 360,
    bitrate: Math.min(video.bitrate ?? 1500, 600),
  }
}

/** Whether an RTP packet carries an H.264 IDR slice, a keyframe: a single NAL unit, a STAP-A aggregate or an FU-A fragment */
function isH264Keyframe(rtp: Buffer): boolean {
  if (rtp.length < 13) {
    return false
  }
  let offset = 12 + 4 * (rtp[0] & 0x0F)
  if (rtp[0] & 0x10) {
    if (rtp.length < offset + 4) {
      return false
    }
    offset += 4 + 4 * rtp.readUInt16BE(offset + 2)
  }
  if (offset >= rtp.length) {
    return false
  }
  const type = rtp[offset] & 0x1F
  if (type === 5) {
    return true
  }
  if (type === 28) {
    return offset + 1 < rtp.length && (rtp[offset + 1] & 0x80) !== 0 && (rtp[offset + 1] & 0x1F) === 5
  }
  if (type === 24) {
    for (let pos = offset + 1; pos + 2 < rtp.length; pos += 2 + rtp.readUInt16BE(pos)) {
      if ((rtp[pos + 2] & 0x1F) === 5) {
        return true
      }
    }
  }
  return false
}

let warnedSmallBuffer = false

/** The optional peer dependency, loaded on first use so the rest of the package works without it */
type Werift = typeof import('werift')

let werift: Promise<Werift> | undefined
function loadWerift(): Promise<Werift> {
  werift ??= import('werift')
  return werift
}

/**
 * The key a camera's media decrypts under. A classic camera may send under the key we gave it, or under the one it
 * answered (homebridge-ring-secure-video does), so each is tried until a packet authenticates, and that one is kept.
 * A packet that fails leaves a session as it was, so trying one costs nothing.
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

export class WebRTCBridge implements CameraBridge {
  private readonly stateListeners: Array<(state: ConnectionState) => void> = []
  private readonly mediaTimeout: number
  private lib!: Werift
  private pc?: RTCPeerConnection
  private track?: MediaStreamTrack
  private audioTrack?: MediaStreamTrack
  private socket?: dgram.Socket
  private camera?: CameraEndpoint
  private srtp?: CameraKeys
  private srtcp?: SrtcpSession
  private audioSrtp?: CameraKeys
  private audioConverter?: AacEldToOpus
  private videoConverter?: HevcToH264
  private ffmpegInfo: Awaited<ReturnType<FfmpegProvider>> = null
  private convertAudio = false
  private opusForwarder?: OpusForwarder
  private talkbackForwarder?: TalkbackForwarder
  private talkbackSrtp?: SrtpSession
  private audioLogged = false
  private audioForwarded = false
  private strayLogged = false
  private convertVideo = false
  private lastKeyframeRequest = 0
  private firSequence = 0
  private rtcpSsrc = 0
  private rtcpTimer?: ReturnType<typeof setTimeout>
  private watchdog?: ReturnType<typeof setTimeout>
  private lastVideoAt = 0
  private lastSequence?: number
  private readonly h264Fix = new H264ParamSetFixer()
  private paramSetsLogged = false
  // Video from the latest keyframe on, held until the browser is connected: packets sent before then are lost,
  // and the camera may not send another keyframe when asked
  private connected = false
  private decodeWatch?: DecodeWatch
  private receiveBuffer = 0
  private dropsAtStart: number | null = null
  private videoChecked = false
  private gatherDeadline = 0
  private wantedCandidate?: 'relay' | 'srflx'
  private candidateArrived?: Promise<void>
  private held: Buffer[] = []
  private closed = false
  private audioConfig: { codec: AudioCodecName, sampleRate: number } = { codec: 'opus', sampleRate: 16 }
  private readonly video: VideoParameters = { ...DEFAULT_VIDEO }
  private readonly startedAt = Date.now()
  private videoSeen = false
  private keyframeSeen = false
  private audioSeen = false
  private decryptWarnedAt = 0
  private readonly counts: BridgeStats = {
    videoPackets: 0,
    videoBytes: 0,
    audioPackets: 0,
    decryptFailures: 0,
    keyframeRequests: 0,
    packetsLost: 0,
    keyframes: 0,
    nacked: 0,
    viewerKeyframeRequests: 0,
    talkbackPackets: 0,
  }

  public audio = false
  public transcoded = false
  public talkback = false
  public step = 'starting'

  constructor(private readonly options: CameraBridgeOptions) {
    this.mediaTimeout = options.mediaTimeout ?? MEDIA_TIMEOUT
    if (options.decodeTimeout) {
      this.decodeWatch = new DecodeWatch(options.decodeTimeout)
    }
  }

  public get stats(): BridgeStats {
    return { ...this.counts }
  }

  /** Milliseconds since the view started, for the log */
  private elapsed(): string {
    return `+${Date.now() - this.startedAt} ms`
  }

  public onConnectionState(listener: (state: ConnectionState) => void): void {
    this.stateListeners.push(listener)
  }

  private emitState(state: ConnectionState): void {
    this.stateListeners.forEach(listener => listener(state))
  }

  /**
   * A session can end while its answer is still being built (the viewer leaves, the answer times out).
   * Every step after an await checks, so nothing is started for a session that is gone.
   */
  private checkOpen(): void {
    if (this.closed) {
      throw new CameraError('ENDPOINT_UNREACHABLE', 'Camera session ended')
    }
  }

  /** The address ICE binds to, when it is to bind to one */
  private async iceAddress(): Promise<string | undefined> {
    const { iceInterface } = this.options
    if (iceInterface !== 'default-route') {
      return iceInterface
    }
    return localAddressFor(DEFAULT_ROUTE_PROBE).catch((e: Error) => {
      this.options.debug?.(`no default route, gathering on every interface: ${e.message}`)
      return undefined
    })
  }

  private createPeer(address?: string): void {
    const { RTCPeerConnection, RTCRtpCodecParameters, MediaStreamTrack } = this.lib
    // Without servers the viewer is expected to be reachable: host candidates only
    const iceServers = this.options.iceServers ?? []
    this.pc = new RTCPeerConnection({
      iceServers,
      ...(address
        ? {
            iceInterfaceAddresses: { udp4: address },
          }
        : {}),
      // werift's setLocalDescription waits for STUN (5 s by default) and TURN TCP/TLS (8 s): both must fit the answer deadline
      ...(iceServers.length
        ? { iceStunGatherTimeout: 2, iceTurnConnectTimeout: 2 }
        : {}),
      iceUseDefaultStunServer: false,
      iceUseIpv6: false,
      iceUseLinkLocalAddress: false,
      bundlePolicy: 'max-bundle',
      retransmissionHistory: { maxPackets: RETRANSMISSION_PACKETS },
      codecs: {
        video: [
          new RTCRtpCodecParameters({
            mimeType: 'video/H264',
            clockRate: 90000,
            rtcpFeedback: [
              { type: 'nack' },
              { type: 'nack', parameter: 'pli' },
              { type: 'ccm', parameter: 'fir' },
              { type: 'goog-remb' },
            ],
            parameters: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
          }),
        ],
        // Opus is what the converted camera audio is sent as; it is listed so an offer with an audio m-line answers
        audio: [
          new RTCRtpCodecParameters({ mimeType: 'audio/opus', clockRate: 48000, channels: 2 }),
        ],
      },
    })
    this.track = new MediaStreamTrack({ kind: 'video' })
    this.audioTrack = new MediaStreamTrack({ kind: 'audio' })
    // The answer is not trickled, so it waits for the candidate that matters most
    const urls = iceServers.flatMap(server => server.urls)
    this.wantedCandidate = urls.some(url => /^turns?:/.test(url))
      ? 'relay'
      : (urls.some(url => url.startsWith('stun:'))
          ? 'srflx'
          : undefined)
    const pc = this.pc
    this.candidateArrived = new Promise<void>((resolve) => {
      pc.onIceCandidate.subscribe((candidate) => {
        if (candidate && this.wantedCandidate && candidate.candidate.includes(` typ ${this.wantedCandidate}`)) {
          resolve()
        }
      })
    })
    this.pc.connectionStateChange.subscribe((state) => {
      this.options.debug?.(`connection ${this.options.sessionId} ${state}`)
      if (state === 'connected') {
        this.logRoute()
      }
      this.emitState(state as ConnectionState)
      if (state === 'connected' && !this.connected) {
        this.connected = true
        this.flushHeld()
      }
    })
  }

  /** The candidate pair ICE chose: which address media goes from, and to where */
  private logRoute(): void {
    const pair = this.pc?.iceTransports.map(t => t.getSelectedCandidatePair()).find(Boolean)
    const describe = (c: RTCIceCandidate) => `${c.type ?? 'unknown'} ${c.address ?? '?'}:${c.port ?? '?'}`
    this.options.debug?.(`route ${pair
      ? `${describe(pair.local)} -> ${describe(pair.remote)}`
      : 'none selected'}`)
  }

  public async answer(offerSdp: string): Promise<string> {
    this.lib = await loadWerift()
    this.checkOpen()
    const address = await this.iceAddress()
    this.checkOpen()
    this.createPeer(address)
    const pc = this.pc as RTCPeerConnection
    // Subscribed before the offer is applied, which is when werift announces the viewer's tracks
    pc.onTrack.subscribe((track) => {
      if (track.kind === 'audio') {
        track.onReceiveRtp.subscribe(rtp => this.onViewerAudio(rtp))
      }
    })
    await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp })
    this.checkOpen()
    const transceivers = pc.getTransceivers()
    const video = transceivers.find(t => t.kind === 'video')
    if (!video) {
      throw new CameraError('INVALID_DIRECTIVE', 'The offer has no video')
    }
    video.setDirection('sendonly')
    await video.sender.replaceTrack(this.track as MediaStreamTrack)
    video.sender.onPictureLossIndication.subscribe(() => this.viewerKeyframeRequest(true))
    video.sender.onFullIntraRequest.subscribe(() => this.viewerKeyframeRequest(false))
    video.sender.onGenericNack.subscribe((nack) => {
      this.counts.nacked += nack.lost.length
    })
    const audioTransceiver = transceivers.find(t => t.kind === 'audio')

    // HAP needs an audio codec the camera offers in every Start, even when the audio is not used
    this.step = 'camera codecs'
    const { stream } = this.options
    const codecs: Awaited<ReturnType<CameraStreamLike['audioCodecs']>> = await stream.audioCodecs().catch(() => [])
    this.checkOpen()
    const videoCodecs: VideoCodecName[] = await (stream.videoCodecs?.() ?? Promise.resolve([])).catch(() => [])
    this.checkOpen()
    if (stream.videoPayloadType !== undefined) {
      this.video.payloadType = stream.videoPayloadType
    }
    // A camera that offers H.264 streams that; HEVC is only for a camera that has nothing else
    const hevc = videoCodecs.includes('h265') && !videoCodecs.includes('h264')
    if (hevc && this.options.hevcAllowed === false) {
      throw new CameraError('ENDPOINT_UNREACHABLE', 'This camera sends HEVC video, which this machine is too small to convert', 'HEVC conversion is not allowed on this machine')
    }
    const aacEld = codecs.some(c => c.codec === 'aac-eld')
    const opus = codecs.some(c => c.codec === 'opus')
    const needFfmpeg = hevc || Boolean(audioTransceiver && aacEld && !opus)
    if (needFfmpeg) {
      this.ffmpegInfo = await (this.options.ffmpeg ?? findFfmpeg)().catch(() => null)
      this.checkOpen()
    }
    if (hevc) {
      if (!canConvertVideo(this.ffmpegInfo)) {
        throw new CameraError('ENDPOINT_UNREACHABLE', 'This camera sends HEVC video, which needs ffmpeg with an H.264 encoder', 'no ffmpeg with an H.264 encoder found')
      }
      this.convertVideo = true
      this.video.codec = 'h265'
    }
    // Opus goes straight through; AAC-ELD is converted, and only when the camera has no Opus
    const passthrough = Boolean(audioTransceiver && opus)
    this.convertAudio = Boolean(audioTransceiver && !opus && aacEld && canConvertAudio(this.ffmpegInfo))
    const audioActive = passthrough || this.convertAudio
    if (audioActive && audioTransceiver) {
      const talkback = passthrough && this.canTalk(offerSdp)
      audioTransceiver.setDirection(talkback
        ? 'sendrecv'
        : 'sendonly')
      this.talkback = talkback
      if (talkback) {
        this.talkbackForwarder = new TalkbackForwarder(stream.audioSsrcOurs!, stream.audioPayloadType ?? CAMERA_OPUS_PAYLOAD_TYPE)
        this.options.debug?.('talkback: the viewer\'s audio goes to the camera\'s speaker')
      }
      await audioTransceiver.sender.replaceTrack(this.audioTrack as MediaStreamTrack)
      this.checkOpen()
    }
    transceivers.filter(t => t.kind !== 'video' && !(audioActive && t === audioTransceiver)).forEach(t => t.setDirection('inactive'))
    this.audioConfig = this.convertAudio
      ? { codec: 'aac-eld', sampleRate: 16 }
      : this.chooseAudio(codecs)
    if (passthrough && audioTransceiver) {
      const negotiated = audioTransceiver.codecs?.find(c => c.mimeType?.toLowerCase() === 'audio/opus')?.payloadType
        ?? audioTransceiver.sender.codec?.payloadType
        ?? 111
      this.opusForwarder = new OpusForwarder(this.audioConfig.sampleRate, negotiated)
      this.options.debug?.(`negotiated Opus payload type ${negotiated}`)
    }
    this.logAudioDecision({
      codecs,
      hasAudio: Boolean(audioTransceiver),
      passthrough,
    })
    const ffmpegLabel = this.ffmpegInfo
      ? `${this.ffmpegInfo.path} ${await ffmpegVersion(this.ffmpegInfo.path) ?? 'version unknown'}`
      : 'not used'
    this.options.debug?.(`starting: video ${this.convertVideo ? 'HEVC from the camera, converted to H.264' : 'H.264'} ${this.video.width}x${this.video.height} ${this.video.fps} fps ${this.video.bitrate} kbps; transcoding ${this.convertVideo ? 'yes' : 'no'}; ffmpeg ${ffmpegLabel}`)

    // Start the camera while ICE gathers, so video is flowing when the viewer connects.
    const [, answer] = await Promise.all([
      this.startCamera(),
      pc.createAnswer(),
    ])
    this.checkOpen()
    this.step = 'viewer answer'
    this.gatherDeadline = Date.now() + GATHER_TIMEOUT
    await this.withGatherCap(pc.setLocalDescription(answer))
    await this.waitForCandidates()
    this.checkOpen()
    const sdp = pc.localDescription?.sdp
    this.audio = this.convertAudio || Boolean(this.opusForwarder)
    this.transcoded = this.convertVideo
    if (!sdp) {
      throw new CameraError('ENDPOINT_UNREACHABLE', 'Could not gather network candidates for the video connection')
    }
    return sdp
  }

  private logAudioDecision({ codecs, hasAudio, passthrough }: { codecs: Array<{ codec: AudioCodecName, sampleRates: number[] }>, hasAudio: boolean, passthrough: boolean }): void {
    if (this.audioLogged) {
      return
    }
    this.audioLogged = true
    const offered = codecs.length
      ? codecs.map(c => `${c.codec} ${c.sampleRates.join('/') || '?'} kHz`).join(', ')
      : 'none listed'
    const aacEld = codecs.some(c => c.codec === 'aac-eld')
    const ffmpeg = this.ffmpegInfo
      ? (canConvertAudio(this.ffmpegInfo)
          ? 'yes'
          : 'no (needs libopus and an AAC-ELD decoder: libfdk_aac, or aac_at on macOS)')
      : (passthrough
          ? 'not needed'
          : (aacEld ? 'no (ffmpeg not found)' : 'not needed'))
    let path: string
    if (passthrough) {
      path = `opus-passthrough at ${this.audioConfig.sampleRate} kHz`
    } else if (this.convertAudio) {
      path = 'aac-eld-ffmpeg'
    } else if (!hasAudio) {
      path = 'none (the viewer offer has no audio)'
    } else if (!codecs.length) {
      path = 'none (the camera lists no audio codecs)'
    } else {
      path = 'none (the camera offers only AAC-ELD and ffmpeg cannot convert it)'
    }
    this.options.debug?.(`audio: camera offers ${offered}; viewer offer has audio: ${hasAudio ? 'yes' : 'no'}; ffmpeg AAC-ELD to Opus: ${ffmpeg}; path: ${path}`)
  }

  private chooseAudio(codecs: Array<{ codec: AudioCodecName, sampleRates: number[] }>): { codec: AudioCodecName, sampleRate: number } {
    const chosen = codecs.find(c => c.codec === 'opus') ?? codecs[0] ?? { codec: 'opus' as const, sampleRates: [] }
    // AAC-ELD is only ever the 16 kHz configuration all HAP cameras share. For Opus, a classic camera offers 8, 16 or
    // 24 kHz and sends the rate asked for; an iOS 27 camera may offer only 32 or 48 kHz, and sends that whatever is
    // asked. The rate must be the one the camera really sends, since OpusForwarder rescales its RTP timestamps by it.
    const classic = chosen.sampleRates.filter(r => r <= 24)
    return {
      codec: chosen.codec,
      sampleRate: chosen.codec === 'aac-eld'
        ? 16
        : (Math.max(...classic, 0) || chosen.sampleRates[0] || 16),
    }
  }

  private async withGatherCap(gathering: Promise<unknown>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        gathering,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, this.gatherDeadline - Date.now()))
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  /** With STUN or TURN servers: waits, within the gathering budget, for the candidate they provide */
  private async waitForCandidates(): Promise<void> {
    const pc = this.pc
    if (!pc || !this.wantedCandidate || !this.candidateArrived || pc.iceGatheringState === 'complete') {
      return
    }
    await this.withGatherCap(Promise.race([
      this.candidateArrived.then(() => new Promise(resolve => setTimeout(resolve, CANDIDATE_GRACE))),
      new Promise<void>((resolve) => {
        pc.iceGatheringStateChange.subscribe(state => state === 'complete' && resolve())
      }),
    ]))
  }

  /** The viewer asks for a keyframe: the camera is asked for one, and a viewer that asks nonstop is watched */
  private viewerKeyframeRequest(pli: boolean): void {
    if (pli) {
      this.counts.viewerKeyframeRequests++
      this.decodeWatch?.noteRequest()
    }
    this.requestKeyframe()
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
    this.receiveBuffer = growReceiveBuffer(socket)
    if (this.options.decodeTimeout) {
      this.dropsAtStart = receiveBufferDrops()
      if (this.receiveBuffer < SMALL_BUFFER && !warnedSmallBuffer) {
        warnedSmallBuffer = true
        this.options.warn?.(`this host limits the UDP receive buffer for camera video to ${Math.round(this.receiveBuffer / 1024)} KB, so a camera that sends large keyframes, or runs on this host, may not show. Raise net.core.rmem_max.`)
      }
    }
    const key = crypto.randomBytes(16)
    const salt = crypto.randomBytes(14)
    const port = socket.address().port
    this.options.debug?.(`${this.elapsed()} setup: local RTP ${address}:${port}; asking ${stream.host} for the camera's endpoints`)
    this.step = 'camera setup'
    const camera = await stream.setup({
      address,
      videoPort: port,
      audioPort: port,
      srtpKey: key,
      srtpSalt: salt,
    })
    this.checkOpen()
    this.options.debug?.(`${this.elapsed()} setup endpoints answered: camera ${camera.address}:${camera.videoPort} (audio ${camera.audioPort}), ssrc ${camera.ssrc}, audio ssrc ${camera.audioSsrc}`)
    this.camera = camera
    await this.startConverters()

    // A classic camera takes our RTCP under the key it answered, and sends its media under the key we sent, or under
    // the one it answered (homebridge-ring-secure-video makes its own); the first packet that authenticates says which.
    // An iOS 27 camera sends under the key it answered, and takes our RTCP under ours.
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
          whose: same ? 'the key we sent, which it answered' : 'the camera\'s own key',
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

    if (this.talkbackForwarder) {
      // An iOS 27 camera takes what we send under the key we gave it
      this.talkbackSrtp = new SrtpSession({
        keys: {
          localMasterKey: key,
          localMasterSalt: salt,
          remoteMasterKey: camera.audioSrtpKey,
          remoteMasterSalt: camera.audioSrtpSalt,
        },
        profile: 1,
      })
    }
    this.rtcpSsrc = stream.videoSsrcOurs ?? crypto.randomBytes(4).readUInt32BE()
    this.step = 'camera start'
    await stream.start({ ...this.video, audio: this.audioConfig })
    this.checkOpen()
    this.options.debug?.(`${this.elapsed()} stream started on the camera`)
    this.step = 'media'
    this.rtcpTimer = setInterval(() => {
      this.sendReceiverReport()
      // The converter can not decode until a keyframe reaches it: ask again, within the rate limit, until it has output
      if (this.videoConverter && !this.videoConverter.producing) {
        this.requestKeyframe()
      }
    }, RTCP_INTERVAL)
    this.rtcpTimer.unref()
    this.requestKeyframe()
    this.lastVideoAt = Date.now()
    this.watchdog = setInterval(() => this.checkVideo(), Math.min(1000, this.mediaTimeout / 2))
    this.watchdog.unref()
  }

  /**
   * Start the ffmpeg converters this view needs, before the camera is started so they are ready for its first packet.
   * Each is assigned before it is prepared, so close() reaches it whatever it is doing.
   */
  private async startConverters(): Promise<void> {
    const info = this.ffmpegInfo
    const { spawn, debug, warn } = this.options
    if (!info) {
      return
    }
    if (this.convertVideo) {
      const converter = new HevcToH264(info, { spawn, debug, warn })
      this.videoConverter = converter
      const encoder = await converter.prepare()
      this.checkOpen()
      if (this.options.preferSmallVideo && prefersSmallTier(encoder)) {
        Object.assign(this.video, smallVideo(this.video))
      }
      converter.start({
        payloadType: this.video.payloadType ?? 99,
        bitrate: this.video.bitrate ?? 1500,
        fps: this.video.fps ?? 30,
        // a camera may send more than was asked (an iOS 27 camera with one 2592x1944 tier), more than an encoder takes
        scale: { width: this.video.width ?? 1280, height: this.video.height ?? 720 },
        onRtp: packet => this.onConvertedVideo(packet),
      })
    }
    if (this.convertAudio) {
      const converter = new AacEldToOpus({ spawn, debug, warn })
      this.audioConverter = converter
      await converter.prepare()
      this.checkOpen()
      converter.start(info, (packet) => {
        this.noteAudio()
        this.writeTrack(this.audioTrack, packet)
      })
    }
  }

  /**
   * The converter's H.264. Some encoders (the Raspberry Pi's) send SPS/PPS with their first keyframe only, so they are
   * repeated with each one; and the video waits for the viewer to connect, or that first keyframe is lost.
   * @param packet
   */
  private onConvertedVideo(packet: Buffer): void {
    for (const p of this.h264Fix.process(packet)) {
      this.noteVideo(p)
      if (!this.connected) {
        this.hold(p)
        continue
      }
      this.writeTrack(this.track, p)
    }
  }

  /** Whether this view can carry the viewer's voice to the camera: asked for, offered, and a camera that takes our Opus */
  private canTalk(offerSdp: string): boolean {
    const { stream, talkback } = this.options
    if (!talkback || !stream.encryptsWithOwnKey || stream.audioSsrcOurs === undefined) {
      return false
    }
    const audio = offerSdp.split(/^m=/m).find(section => section.startsWith('audio')) ?? ''
    return !/^a=(?:recvonly|inactive)\s*$/m.test(audio)
  }

  /** The viewer's Opus, on to the camera's speaker */
  private onViewerAudio(rtp: RtpPacket): void {
    const { camera, socket, talkbackSrtp, talkbackForwarder } = this
    if (this.closed || !camera || !socket || !talkbackSrtp || !talkbackForwarder) {
      return
    }
    try {
      const out = talkbackForwarder.convert(rtp.header, rtp.payload)
      if (!out) {
        return
      }
      socket.send(talkbackSrtp.encrypt(rtp.payload, new this.lib.RtpHeader(out)), camera.audioPort, camera.address)
      if (this.counts.talkbackPackets++ === 0) {
        this.options.debug?.(`${this.elapsed()} first talkback packet to the camera (${rtp.payload.length} bytes of Opus)`)
      }
    } catch (e) {
      this.options.debug?.(`talkback packet not sent: ${(e as Error).message}`)
    }
  }

  private writeTrack(track: MediaStreamTrack | undefined, packet: Buffer): void {
    try {
      track?.writeRtp(this.lib.RtpPacket.deSerialize(packet))
    } catch { /* a track that is closing, or a packet that does not parse */ }
  }

  /**
   * Ask the camera for a keyframe (RTCP PLI, and FIR for cameras that only know that one), so the picture starts
   * at once and recovers when the viewer lost it. At most one request in KEYFRAME_GAP.
   */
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

  private onCameraPacket(msg: Buffer): void {
    const { RtpPacket, isRtcp } = this.lib
    const camera = this.camera
    if (!camera || !this.srtp || !this.track || this.closed) {
      return
    }
    try {
      if (isRtcp(msg)) {
        return // the camera's sender reports aren't needed: werift writes its own toward the viewer
      }
      if (msg.length >= 12 && msg.readUInt32BE(8) === camera.audioSsrc) {
        if (this.audioSrtp && (this.audioConverter || this.opusForwarder)) {
          const plain = this.decryptWith(this.audioSrtp, msg, 'audio')
          if (!plain) {
            return
          }
          if (this.audioConverter) {
            if (!this.audioForwarded) {
              this.audioForwarded = true
              this.options.debug?.(`first audio RTP packet received from the camera and sent to ffmpeg (${plain.length} bytes)`)
            }
            this.audioConverter.write(plain)
          } else {
            const out = this.opusForwarder?.convert(plain)
            if (out) {
              if (!this.audioForwarded) {
                this.audioForwarded = true
                this.options.debug?.(`first audio RTP packet received and forwarded (ssrc ${camera.audioSsrc.toString(16)}, ${plain.length} bytes)`)
              }
              this.noteAudio()
              this.writeTrack(this.audioTrack, out)
            }
          }
        }
        return
      }
      if (msg.length >= 12 && msg.readUInt32BE(8) !== camera.ssrc && !this.strayLogged) {
        this.strayLogged = true
        this.options.debug?.(`${this.elapsed()} RTP from an unexpected SSRC ${msg.readUInt32BE(8).toString(16)} (video ${camera.ssrc.toString(16)}, audio ${camera.audioSsrc.toString(16)}), payload type ${msg[1] & 0x7F}; it is still played if it decrypts`)
      }
      const plain = this.decryptWith(this.srtp, msg, 'video')
      if (!plain) {
        return
      }
      const sequence = plain.readUInt16BE(2)
      const step = this.lastSequence === undefined
        ? 1
        : (sequence - this.lastSequence) & 0xFFFF
      if (step > 0 && step < 0x8000) { // late, reordered packets are not gaps
        this.counts.packetsLost += step - 1
      }
      this.lastSequence = sequence
      if (this.videoConverter) {
        this.videoConverter.write(plain) // the converter's output marks the video as alive
        return
      }
      // A camera's H.264 passes through, unless it is beyond what the viewer decodes: UniFi Protect, for one, may serve
      // 2560x1440 (level 5.x) whatever size was asked. Its first SPS says.
      if (this.options.maxH264Level !== undefined && !this.videoChecked && this.video.codec !== 'h265') {
        const info = h264StreamInfo(plain)
        if (info) {
          this.videoChecked = true
          if (info.level > this.options.maxH264Level) {
            void this.convertOversized(info.level, plain[1] & 0x7F)
            return
          }
        }
      }
      const packets = this.video.codec !== 'h265'
        ? this.h264Fix.process(plain)
        : [plain]
      if (packets.length > 1 && !this.paramSetsLogged) {
        this.paramSetsLogged = true
        this.options.debug?.(`${this.elapsed()} the camera sends its SPS/PPS apart from the keyframe; they are now sent with each keyframe`)
      }
      for (const p of packets) {
        this.noteVideo(p)
        if (!this.connected) {
          this.hold(p)
          continue
        }
        this.track.writeRtp(RtpPacket.deSerialize(p))
      }
    } catch {
      // a packet that does not parse is dropped
    }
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

  /**
   * Keeps the video from the latest keyframe on, until the viewer is connected. A keyframe's SPS and PPS come in
   * packets of their own with its timestamp: those are one keyframe, and the held video starts at the first of them.
   * @param rtp
   */
  private hold(rtp: Buffer): void {
    const last = this.held.at(-1)
    if (startsKeyframe(rtp) && !(last && startsKeyframe(this.held[0]) && last.readUInt32BE(4) === rtp.readUInt32BE(4))) {
      this.held = []
    }
    if (this.held.length < MAX_HELD_PACKETS) {
      this.held.push(rtp)
    }
  }

  /** Sends the held video once the viewer is connected */
  private flushHeld(): void {
    const held = this.held
    this.held = []
    if (held.length) {
      this.options.debug?.(`${this.elapsed()} sent ${held.length} video packets held from the last keyframe until the viewer connected`)
    }
    for (const p of held) {
      try {
        this.track?.writeRtp(this.lib.RtpPacket.deSerialize(p))
      } catch {
        // a packet that does not parse is dropped
      }
    }
  }

  /** Counts a video packet going to the viewer, and logs the first packet and the first keyframe */
  private noteVideo(rtp: Buffer): void {
    this.lastVideoAt = Date.now()
    this.counts.videoPackets++
    this.counts.videoBytes += rtp.length
    if (!this.videoSeen) {
      this.videoSeen = true
      this.options.debug?.(`${this.elapsed()} first video packet (${rtp.length} bytes)`)
    }
    if (isH264Keyframe(rtp)) {
      this.counts.keyframes++
      if (!this.keyframeSeen) {
        this.keyframeSeen = true
        this.options.debug?.(`${this.elapsed()} first keyframe`)
      }
    }
  }

  /** Counts an audio packet going to the viewer, and logs the first one */
  private noteAudio(): void {
    this.counts.audioPackets++
    if (!this.audioSeen) {
      this.audioSeen = true
      this.options.debug?.(`${this.elapsed()} first audio packet to the viewer (${this.convertAudio
        ? 'converted by ffmpeg'
        : 'Opus passthrough'})`)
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
    this.socket.send(this.srtcp.encrypt(report), camera.videoPort, camera.address)
  }

  /**
   * A camera that stops sending (its Homebridge shut down, its plugin crashed, the network dropped) would otherwise
   * leave the viewer with a frozen picture.
   */
  private checkVideo(): void {
    if (this.closed) {
      return
    }
    const silent = Date.now() - this.lastVideoAt
    if (silent >= this.mediaTimeout) {
      this.stall(`no video from the camera for ${Math.round(silent / 1000)} s`, 'the camera stopped streaming')
      return
    }
    this.checkDecoding()
  }

  /** Ends the view as 'stalled', saying why */
  private stall(what: string, why: string): void {
    clearInterval(this.watchdog)
    this.options.onStall?.(what, why)
    this.emitState('stalled')
  }

  /**
   * A viewer asks for a keyframe when it can not decode; a passed-through camera can only be asked for one, and may
   * not send it. Asking nonstop means none is getting through: the view would stay blank.
   */
  private checkDecoding(): void {
    if (!this.decodeWatch || this.videoConverter) { // a converter makes a keyframe when it is asked
      return
    }
    const now = receiveBufferDrops()
    const drops = now !== null && this.dropsAtStart !== null
      ? now - this.dropsAtStart
      : 0
    const lost = this.counts.packetsLost
    const bufferFull = drops > 0 && lost > 0
    const run = this.decodeWatch.stalledFor(Date.now(), bufferFull)
    if (run === undefined) {
      return
    }
    const received = this.counts.videoPackets
    const losses = `${lost} of ${received + lost} camera packets lost on arrival${drops > 0
      ? `; this host dropped ${drops} UDP packets for full receive buffers`
      : ''}`
    let why = 'the camera\'s video reached this machine intact, but the viewer could not decode it: its format, or the network path to the viewer'
    if (bufferFull) {
      why = `the camera's keyframes are lost before they reach this plugin: its ${Math.round(this.receiveBuffer / 1024)} KB UDP receive buffer is too small; raise net.core.rmem_max and net.core.rmem_default`
    } else if (lost > 0) {
      why = 'the camera\'s video is reaching this machine with gaps: check the network between this Homebridge and the camera\'s'
    }
    this.stall(`the viewer could not decode the video for ${Math.round(run / 1000)} s (${losses})`, why)
  }

  /** Switches a camera's H.264 to being converted down to the size asked, for a stream the viewer can not decode */
  private async convertOversized(level: number, payloadType: number): Promise<void> {
    const { debug, warn, spawn, info } = this.options
    try {
      const ffmpeg = this.ffmpegInfo ?? await (this.options.ffmpeg ?? findFfmpeg)().catch(() => null)
      if (!canConvertVideo(ffmpeg) || !ffmpeg) {
        throw new Error('no ffmpeg with an H.264 encoder found')
      }
      this.ffmpegInfo = ffmpeg
      const videoConverter = new HevcToH264(ffmpeg, { spawn, debug, warn })
      this.videoConverter = videoConverter // from now on the camera's packets go to it
      const encoder = await videoConverter.prepare()
      this.checkOpen()
      const small = this.options.preferSmallVideo && prefersSmallTier(encoder)
      const size = small
        ? smallVideo(this.video)
        : this.video
      info?.(`the camera streams H.264 level ${level / 10}, above the level ${(this.options.maxH264Level ?? 0) / 10} the viewer can show; converting to ${size.width}x${size.height}`)
      videoConverter.start({
        inputCodec: 'H264',
        payloadType,
        bitrate: size.bitrate ?? 1500,
        fps: this.video.fps ?? 30,
        scale: { width: size.width ?? 1280, height: size.height ?? 720 },
        onRtp: packet => this.onConvertedVideo(packet),
      })
      this.transcoded = true
    } catch (e) {
      debug?.(`converting oversized video failed: ${(e as Error).message}`)
    }
  }

  public async close(): Promise<void> {
    this.closed = true
    clearInterval(this.rtcpTimer)
    clearInterval(this.watchdog)
    if (this.socket) {
      this.socket.close()
      this.socket = undefined
    }
    this.audioConverter?.stop()
    this.videoConverter?.stop()
    this.track?.stop()
    this.audioTrack?.stop()
    await this.pc?.close()
  }
}

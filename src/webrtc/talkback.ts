/**
 * Opus from the viewer's microphone to a HAP camera's speaker, without ffmpeg.
 *
 * The payload is unchanged: only the RTP header is rewritten, to the SSRC and payload type the camera expects.
 */
import type { Buffer } from 'node:buffer'

/** An Opus packet this small carries no sound: a discontinuous-transmission (DTX) frame */
const MAX_DTX_PAYLOAD = 2
/** 20 ms, the usual Opus packet, in Opus's 48 kHz RTP clock */
const PACKET_TICKS = 960

export interface TalkbackHeader {
  payloadType: number
  ssrc: number
  sequenceNumber: number
  timestamp: number
  marker: boolean
}

export class TalkbackForwarder {
  private source?: number
  private sequenceOffset = 0
  private timestampOffset = 0
  private last?: { sequenceNumber: number, timestamp: number }

  /**
   * @param ssrc - the SSRC the camera was told our audio comes from
   * @param payloadType - the payload type of the camera's audio
   */
  constructor(private readonly ssrc: number, private readonly payloadType: number) {}

  /**
   * The header to send a viewer's packet to the camera under. Sequence numbers and timestamps keep the viewer's steps,
   * so a lost packet stays visible, and continue across a change of the viewer's SSRC, or the camera would take the new
   * source's packets for replays. Returns undefined for an empty (DTX) packet. Silence the viewer encodes as
   * ordinary Opus is passed on: its packets can not be told from quiet speech by their size.
   */
  public convert(header: Pick<TalkbackHeader, 'ssrc' | 'sequenceNumber' | 'timestamp' | 'marker'>, payload: Buffer): TalkbackHeader | undefined {
    if (payload.length <= MAX_DTX_PAYLOAD) {
      return undefined
    }
    if (this.source !== header.ssrc) {
      this.source = header.ssrc
      if (this.last) {
        this.sequenceOffset = this.last.sequenceNumber + 1 - header.sequenceNumber
        this.timestampOffset = this.last.timestamp + PACKET_TICKS - header.timestamp
      }
    }
    const out = {
      payloadType: this.payloadType,
      ssrc: this.ssrc,
      sequenceNumber: (header.sequenceNumber + this.sequenceOffset) & 0xFFFF,
      timestamp: (header.timestamp + this.timestampOffset) >>> 0,
      marker: header.marker,
    }
    // a late, reordered packet does not move the point a new source continues from
    if (!this.last || ((out.sequenceNumber - this.last.sequenceNumber) & 0xFFFF) < 0x8000) {
      this.last = out
    }
    return out
  }
}

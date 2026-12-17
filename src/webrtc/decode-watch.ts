/**
 * Spots a viewer that cannot decode the video it is sent. Such a viewer (an Echo Show, for one) asks for a keyframe
 * several times a second, nonstop. A camera that is passed through untouched can not be asked for a better one, so
 * the view would stay blank: after `timeout` of that the view is called stalled.
 *
 * Ported from homebridge-alexa (https://github.com/NorthernMan54/homebridge-alexa, src/lib/camera/bridge.js).
 */

/** A pause this long between the viewer's keyframe requests: it decoded something */
export const PLI_GAP = 1500
/** Sooner than the timeout when this host's receive buffers are visibly dropping the camera's video */
export const BUFFER_EVIDENCE = 3000

export class DecodeWatch {
  private runStart?: number
  private lastRequest = 0

  constructor(private readonly timeout: number) {}

  /** The viewer asked for a keyframe */
  public noteRequest(now = Date.now()): void {
    if (this.runStart === undefined || now - this.lastRequest > PLI_GAP) {
      this.runStart = now
    }
    this.lastRequest = now
  }

  /**
   * How long, in milliseconds, the viewer has been asking nonstop when that is long enough to give up, else undefined.
   * `bufferFull`: the host dropped UDP packets for full receive buffers and camera packets were lost.
   */
  public stalledFor(now: number, bufferFull: boolean): number | undefined {
    if (this.runStart === undefined || now - this.lastRequest > PLI_GAP) {
      return undefined
    }
    const run = this.lastRequest - this.runStart // to the latest request: a run that stopped is not still growing
    const limit = bufferFull
      ? Math.min(BUFFER_EVIDENCE, this.timeout)
      : this.timeout
    return run >= limit
      ? run
      : undefined
  }
}

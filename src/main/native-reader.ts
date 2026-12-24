// Puts the native core's answers together from the pieces its pipe delivers.
// An answer: header length, payload length (4 bytes each), JSON header, payload.
//
// A picture comes in hundreds of pieces. Each is copied once, straight to its
// place: joining them one by one copied the whole picture again for every
// piece, and the main process, which also passes on the mouse and the
// keyboard, stood still for a third of a second.

const NONE = Buffer.alloc(0)

export class AnswerReader {
  /** The lengths and the header, until they are complete. */
  private front: Buffer = NONE
  private header: Record<string, unknown> | null = null
  private payload = new Uint8Array(0)
  private filled = 0

  constructor(private answer: (header: Record<string, unknown>, payload: Uint8Array) => void) {}

  push(chunk: Buffer): void {
    let rest = chunk
    for (;;) {
      if (!this.header) {
        this.front = this.front.length ? Buffer.concat([this.front, rest]) : rest
        if (this.front.length < 8) return
        const end = 8 + this.front.readUInt32LE(0)
        if (this.front.length < end) return
        try {
          this.header = JSON.parse(this.front.subarray(8, end).toString('utf8')) as Record<string, unknown>
        } catch {
          this.header = { ok: false, error: 'The native core sent a header that is not JSON.' }
        }
        this.payload = new Uint8Array(this.front.readUInt32LE(4))
        this.filled = 0
        rest = this.front.subarray(end)
        this.front = NONE
      }
      const part = rest.subarray(0, this.payload.length - this.filled)
      this.payload.set(part, this.filled)
      this.filled += part.length
      if (this.filled < this.payload.length) return
      rest = rest.subarray(part.length)
      const { header, payload } = this
      this.header = null
      this.payload = new Uint8Array(0)
      this.answer(header, payload)
      if (!rest.length) return
    }
  }
}

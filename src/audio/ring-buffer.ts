/**
 * Fixed-capacity byte ring buffer holding the most recent 1 to 2 seconds of caller PCM16 audio
 * so that if Deepgram Flux disconnects mid-call, the call session can reopen Flux and replay
 * the buffered audio without losing the caller's words (Section 10, Table 15).
 */
export class AudioRingBuffer {
  private readonly chunks: Uint8Array[] = [];
  private totalBytes = 0;

  /**
   * @param maxBytes Maximum bytes to retain (e.g. 32,000 bytes = 2 s of 8 kHz linear16 PCM).
   */
  constructor(private readonly maxBytes: number) {}

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    const copy = new Uint8Array(chunk);
    this.chunks.push(copy);
    this.totalBytes += copy.byteLength;

    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      const oldest = this.chunks.shift()!;
      this.totalBytes -= oldest.byteLength;
    }
  }

  /**
   * Returns a single contiguous Uint8Array of all currently buffered bytes in chronological order.
   */
  snapshot(): Uint8Array {
    if (this.totalBytes === 0) return new Uint8Array(0);
    const out = new Uint8Array(this.totalBytes);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }

  getByteLength(): number {
    return this.totalBytes;
  }

  clear(): void {
    this.chunks.length = 0;
    this.totalBytes = 0;
  }
}

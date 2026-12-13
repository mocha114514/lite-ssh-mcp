import { deserializeMessage, type JSONRPCMessage } from '@modelcontextprotocol/server';

// v1.32.1 bounded the entire unread input, not each line or the outbound frame.
const MAX_INPUT_BYTES = 10 * 1024 * 1024;

/**
 * The v2 ReadBuffer skips malformed JSON inside readMessage(). The transport
 * needs one attempt per line, even on failure, to enforce its per-turn budget.
 * Keep framing here and leave all JSON-RPC validation to the public SDK parser.
 */
export class StdioReader {
  private buffer?: Buffer;
  private used = 0;
  private scanned = 0;

  append(chunk: Buffer): void {
    const required = this.used + chunk.length;
    if (required > MAX_INPUT_BYTES) {
      this.clear();
      throw new RangeError('Stdio input exceeds the unread byte limit.');
    }
    if (chunk.length === 0) return;

    if (!this.buffer) {
      // Borrow a complete chunk without copying. It has no spare capacity,
      // so any subsequent append must grow into our own storage before writing.
      this.buffer = chunk;
    } else {
      if (required > this.buffer.length) {
        // Geometric growth keeps even byte-at-a-time input linear in line size.
        const capacity = Math.min(MAX_INPUT_BYTES, Math.max(required, 2 * this.used));
        const next = Buffer.allocUnsafe(capacity);
        this.buffer.copy(next, 0, 0, this.used);
        this.buffer = next;
      }
      chunk.copy(this.buffer, this.used);
    }
    this.used = required;
  }

  readMessage(): JSONRPCMessage | null {
    if (!this.buffer) return null;

    // Search only initialized, previously unexamined bytes. Decode after LF
    // so a multibyte UTF-8 character or CRLF may straddle any chunk boundary.
    const lf = this.buffer.subarray(0, this.used).indexOf(0x0a, this.scanned);
    if (lf === -1) {
      this.scanned = this.used;
      return null;
    }

    const end = lf > 0 && this.buffer[lf - 1] === 0x0d ? lf - 1 : lf;
    const line = this.buffer.toString('utf8', 0, end);

    // Consume before parsing: a bad (including empty) line must not poison
    // the next read or replay a previously reported failure.
    this.used -= lf + 1;
    this.buffer = this.used === 0 ? undefined : this.buffer.subarray(lf + 1);
    this.scanned = 0;
    return deserializeMessage(line);
  }

  clear(): void {
    this.buffer = undefined;
    this.used = 0;
    this.scanned = 0;
  }
}

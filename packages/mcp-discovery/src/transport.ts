import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { Readable, Writable } from 'node:stream';
/** Own response completion; the official transport retains parsing/framing. */
export class DiscoveryTransport extends StdioServerTransport {
  private readonly pending = new Map<string, object>();
  private readonly writing = new Set<string>();
  private trailing = 0;
  private ended = false;
  private failed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly onData = (chunk: Buffer) => { const last = chunk.lastIndexOf(10); this.trailing = last < 0 ? this.trailing + chunk.length : chunk.length - last - 1; };
  private readonly onEnd = () => { this.ended = true; this.timer = setTimeout(() => this.fail(), 5000); this.drain(); };
  private readonly onOutputError = () => this.fail();
  constructor(private readonly input: Readable, private readonly output: Writable, private readonly finish: (failed: boolean) => void) {
    super(input, output, { maxBufferSize: 65536 });
  }
  override async start() {
    const receive = this.onmessage;
    this.onmessage = (message) => {
      if (this.ended || this.failed) return;
      let cancellation: { key: string; owner: object } | undefined;
      if ('method' in message && message.method === 'notifications/cancelled' && !('id' in message)) {
        const id = message.params?.requestId;
        if (typeof id === 'number' || typeof id === 'string') {
          const key = JSON.stringify(id), owner = this.pending.get(key);
          // The pinned SDK looks up cancellation asynchronously and ignores
          // falsy IDs. Never let a stale notification target a future request.
          if (!owner || !id) return;
          cancellation = { key, owner };
        }
      }
      if ('method' in message && 'id' in message) {
        const key = JSON.stringify(message.id);
        if (this.pending.size >= 64 || this.pending.has(key)) return this.fail();
        this.pending.set(key, {});
      }
      receive?.(message);
      if (cancellation) {
        const { key, owner } = cancellation;
        // Settle only this request after the SDK's notification microtask;
        // an already-started response still owns its write callback.
        queueMicrotask(() => {
          if (this.pending.get(key) === owner && !this.writing.has(key)) this.pending.delete(key);
          this.drain();
        });
      }
    };
    this.input.on('data', this.onData); this.input.once('end', this.onEnd); this.output.on('error', this.onOutputError);
    await super.start();
  }
  override async send(message: JSONRPCMessage): Promise<void> {
    if (this.failed) throw new Error('OUTPUT_FAILED');
    // SDK validation errors may contain input; emit only fixed protocol text.
    if ('error' in message) message = { jsonrpc: '2.0', id: message.id, error: { code: message.error.code, message: 'REQUEST_REJECTED' } };
    const responseKey = 'id' in message && !('method' in message) ? JSON.stringify(message.id) : undefined;
    if (responseKey !== undefined) this.writing.add(responseKey);
    const bytes = serializeMessage(message);
    if (Buffer.byteLength(bytes) > 1024 * 1024) { this.fail(); throw new Error('OUTPUT_LIMIT'); }
    await new Promise<void>((resolve, reject) => {
      try { this.output.write(bytes, error => { if (error) { this.fail(); reject(new Error('OUTPUT_FAILED')); } else resolve(); }); }
      catch { this.fail(); reject(new Error('OUTPUT_FAILED')); }
    });
    if (responseKey !== undefined) { this.writing.delete(responseKey); this.pending.delete(responseKey); }
    this.drain();
  }
  private drain() { if (this.ended && !this.pending.size && !this.failed) { void this.close().then(() => this.finish(this.trailing > 0), () => this.fail()); } }
  fail() { if (this.failed) return; this.failed = true; void this.close(); this.finish(true); }
  override async close() {
    clearTimeout(this.timer); this.input.off('data', this.onData); this.input.off('end', this.onEnd);
    // Keep error listener through final writes; never expose a late stream error.
    this.input.pause(); await super.close();
  }
}

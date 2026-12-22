import type { Request, Response } from 'express';
import { filter as defaultCompressionFilter } from 'compression';

/** The part of an HTTP response the writer needs (an express Response in production, a fake in tests). */
export interface SseResponse {
  setHeader: (name: string, value: string) => unknown;
  flushHeaders: () => void;
  write: (chunk: string) => boolean;
  end: () => unknown;
  /** Added by the compression middleware; pushes buffered bytes out. */
  flush?: () => void;
  readonly writableEnded: boolean;
}

export const SSE_CONTENT_TYPE = 'text/event-stream';

/**
 * Writes Server-Sent Events: `event: <name>\ndata: <json>\n\n`, plus a `: ping` comment every `heartbeatMs` so proxies don't close an
 * idle stream (e.g. while the LLM thinks). Every write is flushed so events reach the client one by one.
 */
export class SseWriter {
  private heartbeat?: NodeJS.Timeout;

  public constructor(
    private readonly response: SseResponse,
    private readonly heartbeatMs: number
  ) {}

  public open(): void {
    this.response.setHeader('Content-Type', `${SSE_CONTENT_TYPE}; charset=utf-8`);
    // no-transform: intermediaries must not compress or buffer; X-Accel-Buffering: nginx-style proxies must not buffer either
    this.response.setHeader('Cache-Control', 'no-cache, no-transform');
    this.response.setHeader('Connection', 'keep-alive');
    this.response.setHeader('X-Accel-Buffering', 'no');
    this.response.flushHeaders();
    this.heartbeat = setInterval(() => this.comment('ping'), this.heartbeatMs);
    this.heartbeat.unref();
  }

  /** Sends one event. JSON.stringify never emits raw line breaks, so the data always fits on one `data:` line. */
  public send(event: string, data: unknown): void {
    this.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  public comment(text: string): void {
    this.write(`: ${text}\n\n`);
  }

  public close(): void {
    clearInterval(this.heartbeat);
    if (!this.response.writableEnded) {
      this.response.end();
    }
  }

  private write(chunk: string): void {
    if (this.response.writableEnded) {
      return;
    }
    this.response.write(chunk);
    this.response.flush?.();
  }
}

/**
 * Compression filter that never compresses event streams: compression buffers output, which would hold back SSE events until the
 * answer is complete. Everything else keeps the default filter.
 */
export function sseAwareCompressionFilter(req: Request, res: Response): boolean {
  const contentType = res.getHeader('Content-Type');
  if (typeof contentType === 'string' && contentType.startsWith(SSE_CONTENT_TYPE)) {
    return false;
  }
  return defaultCompressionFilter(req, res);
}

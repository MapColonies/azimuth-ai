import type { Request, Response } from 'express';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { SseWriter, sseAwareCompressionFilter, type SseResponse } from '@src/chat/sseWriter';

function fakeResponse(): SseResponse & { headers: Record<string, string>; chunks: string[]; flushes: number; ended: boolean } {
  const response = {
    headers: {} as Record<string, string>,
    chunks: [] as string[],
    flushes: 0,
    ended: false,
    get writableEnded(): boolean {
      return response.ended;
    },
    setHeader(name: string, value: string): void {
      response.headers[name] = value;
    },
    flushHeaders: vi.fn(),
    write(chunk: string): boolean {
      response.chunks.push(chunk);
      return true;
    },
    flush(): void {
      response.flushes++;
    },
    end(): void {
      response.ended = true;
    },
  };
  return response;
}

describe('SseWriter', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('should send the stream headers and flush them immediately', () => {
    const response = fakeResponse();

    new SseWriter(response, 15000).open();

    expect(response.headers).toEqual({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      // eslint-disable-next-line @typescript-eslint/naming-convention -- a header name
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    expect(response.flushHeaders).toHaveBeenCalledOnce();
  });

  it('should write each event as one event and one data line, and flush it', () => {
    const response = fakeResponse();
    const writer = new SseWriter(response, 15000);

    writer.send('text', { delta: 'line one\nline two' });
    writer.send('done', { outcome: 'answered' });

    expect(response.chunks).toEqual(['event: text\ndata: {"delta":"line one\\nline two"}\n\n', 'event: done\ndata: {"outcome":"answered"}\n\n']);
    expect(response.flushes).toBe(2);
  });

  it('should send a ping comment every heartbeat until closed', () => {
    vi.useFakeTimers();
    const response = fakeResponse();
    const writer = new SseWriter(response, 15000);
    writer.open();

    vi.advanceTimersByTime(45000);
    writer.close();
    vi.advanceTimersByTime(45000);

    expect(response.chunks).toEqual([': ping\n\n', ': ping\n\n', ': ping\n\n']);
    expect(response.ended).toBe(true);
  });

  it('should ignore writes after the response ended', () => {
    const response = fakeResponse();
    const writer = new SseWriter(response, 15000);
    writer.close();

    writer.send('text', { delta: 'late' });
    writer.close();

    expect(response.chunks).toEqual([]);
  });

  it('should keep compression off for event streams only', () => {
    const request = { headers: { 'accept-encoding': 'gzip' } } as unknown as Request;
    const responseOf = (contentType: string): Response =>
      ({ getHeader: (name: string) => (name.toLowerCase() === 'content-type' ? contentType : undefined) }) as unknown as Response;

    expect(sseAwareCompressionFilter(request, responseOf('text/event-stream; charset=utf-8'))).toBe(false);
    expect(sseAwareCompressionFilter(request, responseOf('application/json'))).toBe(true);
  });
});

import { Writable } from 'node:stream';
import { pino, type Logger } from 'pino';

interface LogCapture {
  /** A logger at debug level that writes JSON lines into this capture, like the service logger does. */
  logger: Logger;
  /** Everything logged so far, one JSON line per entry. */
  lines: () => string[];
  /** Everything logged so far as one string, for "never appears in the logs" assertions. */
  text: () => string;
}

/** An in-memory logger for tests that assert on what the service logs. */
function captureLogs(): LogCapture {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback): void {
      lines.push(chunk.toString('utf-8').trimEnd());
      callback();
    },
  });
  return { logger: pino({ level: 'debug' }, stream), lines: () => [...lines], text: () => lines.join('\n') };
}

export { captureLogs };
export type { LogCapture };

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { AzimuthCorpus } from './types';
import { validateCorpus } from './validation';

/** Where the corpus comes from. The engine fetches the published `azimuth-corpus.json`; tests inject fixtures. */
export interface CorpusFetcher {
  /** The location, for logs. */
  readonly location: string;
  /** Fetches, parses and validates the corpus. */
  fetch: () => Promise<AzimuthCorpus>;
}

/** Fetches `azimuth-corpus.json` from an `http(s)://` or `file://` URL. */
export class UrlCorpusFetcher implements CorpusFetcher {
  private readonly url: URL;

  public constructor(
    url: string,
    private readonly timeoutMs: number
  ) {
    this.url = new URL(url);
    if (!['http:', 'https:', 'file:'].includes(this.url.protocol)) {
      throw new Error(`unsupported corpus URL protocol ${this.url.protocol}, use http(s):// or file://`);
    }
  }

  public get location(): string {
    return this.url.href;
  }

  public async fetch(): Promise<AzimuthCorpus> {
    const raw = this.url.protocol === 'file:' ? await readFile(fileURLToPath(this.url), 'utf-8') : await this.fetchHttp();
    return validateCorpus(JSON.parse(raw));
  }

  private async fetchHttp(): Promise<string> {
    const response = await fetch(this.url, { signal: AbortSignal.timeout(this.timeoutMs), headers: { accept: 'application/json' } });
    if (!response.ok) {
      throw new Error(`fetching the corpus failed with HTTP ${response.status}`);
    }
    return response.text();
  }
}

/** Used when `services.corpus.url` is not configured: ingestion logs the problem and the chat endpoint stays not ready. */
export class MissingCorpusFetcher implements CorpusFetcher {
  public readonly location = '(services.corpus.url is not set)';

  public async fetch(): Promise<AzimuthCorpus> {
    return Promise.reject(new Error('services.corpus.url (CORPUS_URL) is not configured'));
  }
}

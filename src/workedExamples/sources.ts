import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { assertOutsideGitRepos } from '@common/pathGuard';
import { parseSeedSet, resolveSeedSetPath, SEED_SET_ENV } from '@src/eval/seedSet';
import type { SeedSetData, WorkedExamplesFile } from './types';

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Where the Worked examples file comes from. Without one configured, `fetch` gives nothing and there are no Worked examples. */
interface WorkedExamplesSource {
  /** The location, for logs; `undefined` when none is configured. */
  readonly location?: string;
  /** The file, or `undefined` when no location is configured. Throws when it is configured but cannot be read. */
  fetch: () => Promise<WorkedExamplesFile | undefined>;
}

/** Used when `services.workedExamples.url` is not set. */
class NoWorkedExamplesSource implements WorkedExamplesSource {
  public async fetch(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
}

/**
 * Fetches the Worked examples file from an `http(s)://` or `file://` URL. A `file://` path inside a git work tree is refused: the
 * examples are real support questions, and the engine and the portal are public repositories.
 */
class UrlWorkedExamplesSource implements WorkedExamplesSource {
  private readonly url: URL;

  public constructor(
    url: string,
    private readonly timeoutMs: number
  ) {
    this.url = new URL(url);
    if (!['http:', 'https:', 'file:'].includes(this.url.protocol)) {
      throw new Error(`unsupported Worked examples URL protocol ${this.url.protocol}, use http(s):// or file://`);
    }
  }

  public get location(): string {
    // the query string may carry an access token
    return `${this.url.origin === 'null' ? 'file://' : this.url.origin}${this.url.pathname}`;
  }

  public async fetch(): Promise<WorkedExamplesFile> {
    let text: string;
    if (this.url.protocol === 'file:') {
      const file = fileURLToPath(this.url);
      assertOutsideGitRepos(file, 'the Worked examples file');
      text = await readFile(file, 'utf-8');
    } else {
      const response = await fetch(this.url, { signal: AbortSignal.timeout(this.timeoutMs) });
      if (!response.ok) {
        throw new Error(`fetching the Worked examples failed with HTTP ${response.status}`);
      }
      text = await response.text();
    }
    return { location: this.location, text, hash: sha256(text) };
  }
}

/** The Seed set questions, when there is a Seed set to keep the Worked examples apart from. */
interface SeedSetSource {
  /** The Seed set, or `undefined` when none is configured. Throws when it is configured but cannot be read or is invalid. */
  load: () => Promise<SeedSetData | undefined>;
}

class NoSeedSetSource implements SeedSetSource {
  public async load(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
}

/**
 * The Seed set named by `AZIMUTH_SEED_SET` (the eval harness' file: outside every git work tree, JSONL). It is only read here to
 * compare, in memory: Seed set questions are never stored, embedded into the search database or logged.
 */
class FileSeedSetSource implements SeedSetSource {
  public constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  public async load(): Promise<SeedSetData | undefined> {
    const value = this.env[SEED_SET_ENV];
    if (value === undefined || value.trim() === '') {
      return undefined;
    }
    const text = await readFile(resolveSeedSetPath(this.env), 'utf-8');
    const entries = parseSeedSet(text).map((item) => ({
      id: item.id,
      texts: [item.question, ...(item.searchQueryEn !== undefined ? [item.searchQueryEn] : [])],
    }));
    return { hash: sha256(text), entries };
  }
}

export { sha256, NoWorkedExamplesSource, UrlWorkedExamplesSource, NoSeedSetSource, FileSeedSetSource };
export type { WorkedExamplesSource, SeedSetSource };

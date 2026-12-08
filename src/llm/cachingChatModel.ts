import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Logger } from '@map-colonies/js-logger';
import type { ChatMessage, ChatModel, ChatModelEvent, ChatStreamOptions } from './chatModel';

/** Bump when the cache file layout changes: it is part of every key, so old files are simply never hit. */
const CACHE_FORMAT_VERSION = 1;
/** Files are spread over directories named by the first characters of the key. */
const SHARD_LENGTH = 2;
const LOG_KEY_LENGTH = 12;

interface CachingChatModelOptions {
  /** Directory the responses are stored in. Keep it outside the repository: it holds answers to the (private) Seed set questions. */
  dir: string;
  /** The configured model chain (primary and fallbacks) the responses were produced by. */
  model: string;
  /** `PROMPT_VERSION` of src/answering/prompt.ts: a new prompt never reuses old responses. */
  promptVersion: string;
  /** The version of the active Corpus; `undefined` (nothing ingested) turns the cache off for that call. */
  corpusVersion: () => Promise<string | undefined>;
  /**
   * Settings of the provider request that change what comes back (the provider's origin, temperature, max tokens): part of the key, so
   * e.g. the fake LLM and a real provider configured with the same model name never share responses.
   */
  requestSettings?: Record<string, string | number | undefined>;
  logger?: Logger;
}

interface CachedResponse {
  format: number;
  key: string;
  model: string;
  promptVersion: string;
  corpusVersion: string;
  /** The hash of the messages, which carry the retrieved passages and the question; the messages themselves are not stored. */
  messagesHash: string;
  createdAt: string;
  events: ChatModelEvent[];
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** The hash of exactly what is sent to the model: the system rules, the retrieved passages and the question. */
function hashMessages(messages: readonly ChatMessage[]): string {
  return sha256(JSON.stringify(messages.map((message) => [message.role, message.content])));
}

/** `~/.cache/azimuth-ai/llm-cache` (or under `$XDG_CACHE_HOME`): outside any repository. */
function defaultCacheDir(): string {
  const base =
    process.env.XDG_CACHE_HOME !== undefined && process.env.XDG_CACHE_HOME !== '' ? process.env.XDG_CACHE_HOME : path.join(os.homedir(), '.cache');
  return path.join(base, 'azimuth-ai', 'llm-cache');
}

function isCachedResponse(value: unknown, key: string): value is CachedResponse {
  const candidate = value as Partial<CachedResponse> | null;
  return (
    typeof candidate === 'object' &&
    candidate !== null &&
    candidate.format === CACHE_FORMAT_VERSION &&
    candidate.key === key &&
    Array.isArray(candidate.events)
  );
}

/**
 * Development only: a `ChatModel` decorator that stores every complete response on disk and replays it when the very same request
 * comes again, so prompt and retrieval work does not burn the free LLM quota (spec §5).
 *
 * The key is the sha256 of the model chain, the prompt version, the Corpus version, the hash of the messages (which contain the
 * retrieved passages) and the request settings (provider origin, temperature, max tokens). Only responses that finished normally are stored; failures and aborted streams never are. A cache that cannot
 * be read or written degrades to a plain pass-through. Scored runs and production never use it (see `resolveCacheSettings`).
 */
class CachingChatModel implements ChatModel {
  /** Responses replayed from disk. */
  public hits = 0;
  /** Requests that went to the wrapped model. */
  public misses = 0;

  public constructor(
    private readonly inner: ChatModel,
    private readonly options: CachingChatModelOptions
  ) {}

  public async *stream(messages: readonly ChatMessage[], streamOptions?: ChatStreamOptions): AsyncGenerator<ChatModelEvent> {
    const corpusVersion = await this.options.corpusVersion();
    if (corpusVersion === undefined) {
      yield* this.inner.stream(messages, streamOptions);
      return;
    }

    const messagesHash = hashMessages(messages);
    const key = sha256(
      JSON.stringify([
        CACHE_FORMAT_VERSION,
        this.options.model,
        this.options.promptVersion,
        corpusVersion,
        messagesHash,
        this.options.requestSettings ?? {},
      ])
    );
    const file = path.join(this.options.dir, key.slice(0, SHARD_LENGTH), `${key}.json`);

    const cached = await this.read(file, key);
    if (cached !== undefined) {
      this.hits++;
      this.options.logger?.debug({ msg: 'llm cache hit', key: key.slice(0, LOG_KEY_LENGTH) });
      // the usage events are not replayed: a hit costs no tokens, and the token metrics and budget must not count it
      yield* cached.events.filter((event) => event.type !== 'usage');
      return;
    }

    this.misses++;
    const events: ChatModelEvent[] = [];
    for await (const event of this.inner.stream(messages, streamOptions)) {
      events.push(event);
      yield event;
    }
    if (streamOptions?.signal?.aborted !== true && events.some((event) => event.type === 'delta')) {
      await this.write(file, {
        format: CACHE_FORMAT_VERSION,
        key,
        model: this.options.model,
        promptVersion: this.options.promptVersion,
        corpusVersion,
        messagesHash,
        createdAt: new Date().toISOString(),
        events,
      });
    }
  }

  private async read(file: string, key: string): Promise<CachedResponse | undefined> {
    try {
      const parsed: unknown = JSON.parse(await readFile(file, 'utf-8'));
      return isCachedResponse(parsed, key) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  private async write(file: string, response: CachedResponse): Promise<void> {
    try {
      await mkdir(path.dirname(file), { recursive: true });
      // write + rename: a crash never leaves a half written file that would be replayed
      // a random suffix: two identical misses at once in this process must not share a temporary file
      const temporary = `${file}.${randomUUID()}.tmp`;
      await writeFile(temporary, JSON.stringify(response), 'utf-8');
      await rename(temporary, file);
    } catch (error) {
      this.options.logger?.warn({ msg: 'llm cache write failed, continuing without it', err: error });
    }
  }
}

interface CacheSettings {
  enabled: boolean;
  dir: string;
}

interface CacheConfigInput {
  enabled?: boolean;
  dir?: string;
}

/**
 * Decides whether the dev cache is used: only when the config enables it (`services.llmCache`; on in development, off by default and in
 * the production config), never in production, and never for a scored run (`forceOff`).
 */
function resolveCacheSettings(config: CacheConfigInput | undefined, options: { forceOff?: boolean } = {}): CacheSettings {
  const production = process.env.NODE_ENV === 'production';
  const enabled = config?.enabled === true && options.forceOff !== true && !production;
  return { enabled, dir: config?.dir !== undefined && config.dir !== '' ? config.dir : defaultCacheDir() };
}

export { CachingChatModel, hashMessages, resolveCacheSettings, defaultCacheDir, CACHE_FORMAT_VERSION };
export type { CachingChatModelOptions, CacheSettings, CachedResponse };

/**
 * A deterministic, OpenAI compatible chat completions server for local development and integration tests (no key, no quota).
 *
 *   npm run fake-llm             # listens on http://localhost:8090 (PORT overrides it), base URL http://localhost:8090/v1
 *
 * - POST /v1/chat/completions, streaming (SSE, with `stream_options.include_usage`) and non-streaming;
 * - GET /v1/models.
 *
 * It answers from the first passage of the prompt (the `<source id="1">` section the engine builds) and cites it as [1], with a
 * Hebrew lead-in when the question is Hebrew. It answers the engine's sentinels from trigger words of the question: "fake:handoff" (or
 * a request for a key, password or credentials, an outage, a locked account) the hand-off sentinel, "fake:refuse" (or the weather,
 * a joke, a poem) the refused sentinel, and, without passages or with "fake:not-covered", the not-covered sentinel. It also recognises the engine's query rewrite request (see `fakeRewrite`) and answers it with an
 * English search query, deterministically. For a prompt with a `<request_check>` section (a pasted request the engine checked) it
 * lists the problems of the check, or says the request matches the docs, and writes no request. Models named `fake-429`
 * and `fake-500` fail with that status and `fake-hang` never answers, to exercise the engine's model fallback. `fake-running-usage`
 * answers like the default model but, like Gemini's OpenAI compatible API, sends the running usage total on every streamed chunk.
 * `fake-empty` streams no text and stops at the length limit, then reports the usage, like a reasoning model that spent every token.
 *
 * Plain Node (it runs through Node's TypeScript type stripping): no dependencies, no TypeScript-only runtime syntax.
 */
/* eslint-disable @typescript-eslint/naming-convention -- the OpenAI wire format uses snake_case */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';

/** Must equal NOT_COVERED_SENTINEL, REFUSED_SENTINEL and HANDOFF_SENTINEL of src/answering/prompt.ts (a unit test checks it). */
const FAKE_NOT_COVERED = 'NOT_COVERED';
const FAKE_REFUSED = 'REFUSED';
const FAKE_HANDOFF = 'HANDOFF';
const FAKE_DEFAULT_MODEL = 'fake-model';
const DEFAULT_PORT = 8090;
const DEFAULT_TOKEN_DELAY_MS = 30;
// a rough token estimate for the reported usage
const CHARS_PER_TOKEN = 4;
const MS_PER_SECOND = 1000;
const HTTP = { OK: 200, BAD_REQUEST: 400, NOT_FOUND: 404, TOO_MANY_REQUESTS: 429, SERVER_ERROR: 500 } as const;
const MAX_EXCERPT_LENGTH = 280;

interface FakeLlmStats {
  /** Chat completion requests received. */
  completions: number;
  /** Streamed completions the client closed before the last token. */
  aborted: number;
  /** When set, the raw JSON body of every chat completion request is appended: exactly what the engine sent over the wire. */
  requestBodies?: string[];
}

interface FakeLlmOptions {
  /** Delay between streamed tokens, so incremental delivery is visible. */
  tokenDelayMs?: number;
  /** Counters updated by the server, for tests. */
  stats?: FakeLlmStats;
}

interface ChatRequestBody {
  model?: string;
  stream?: boolean;
  messages?: { role: string; content: unknown }[];
  stream_options?: { include_usage?: boolean };
  max_tokens?: number;
}

function contentText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map((part: { text?: unknown }) => (typeof part.text === 'string' ? part.text : '')).join('');
  }
  return '';
}

function firstSentences(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  const sentences = oneLine.match(/[^.!?]+[.!?]+(\s|$)/g) ?? [oneLine];
  let excerpt = '';
  for (const sentence of sentences) {
    if (excerpt !== '' && (excerpt + sentence).length > MAX_EXCERPT_LENGTH) {
      break;
    }
    excerpt += sentence;
  }
  excerpt = excerpt.trim();
  return excerpt.length > MAX_EXCERPT_LENGTH ? `${excerpt.slice(0, MAX_EXCERPT_LENGTH - 1)}…` : excerpt;
}

/** Questions the fake LLM hands off: the marker, or what needs a person (credentials, access, an account, an outage). */
const HANDOFF_TRIGGER =
  /fake:handoff|\b(?:give|send|share|issue)\b[^.?!]*\b(?:api key|password|credentials)\b|\b(?:outage|locked out|account is locked|grant me access)\b|\bis down\b|תקלה/i;
/** Questions the fake LLM refuses as off-topic: the marker, or small talk. */
const REFUSE_TRIGGER = /fake:refuse|\b(?:weather|joke|poem|horoscope)\b/i;

interface FakeCheckProblem {
  type?: string;
  message?: string;
  see?: string;
}

/**
 * The answer to a prompt with a `<request_check>` section (the server's check of a pasted request): its problems, worded as the check
 * wrote them and cited at the page they point to, or that the request matches the docs. Like a real model it writes no corrected
 * request (the server appends the Suggested request) and, for a permission problem alone, answers the hand-off sentinel.
 */
function fakeRequestCheckAnswer(prompt: string, firstSourceId: string, hebrew: boolean): string | undefined {
  const section = /<request_check>\n([\s\S]*?)\n<\/request_check>/.exec(prompt)?.[1];
  if (section === undefined) {
    return undefined;
  }
  let check: { problems?: FakeCheckProblem[]; notes?: string[]; auth?: { permissionIssue?: boolean } };
  try {
    check = JSON.parse(section) as typeof check;
  } catch {
    return undefined;
  }
  const problems = check.problems ?? [];
  // a 403 alone is a permission problem of the token, not of the request: a person has to look at what the token allows
  if (check.auth?.permissionIssue === true && problems.every((problem) => problem.type === 'auth_error_mentioned')) {
    return FAKE_HANDOFF;
  }
  if (problems.length === 0) {
    const notes = (check.notes ?? []).join(' ');
    return `Nothing in the pasted request contradicts the documentation, so the problem is elsewhere: the token, the network or the data.${notes !== '' ? ` ${notes}` : ''} [${firstSourceId}]`;
  }
  const lead = hebrew
    ? `מצאתי ${problems.length} בעיות בבקשה:`
    : `I found ${problems.length} problem${problems.length === 1 ? '' : 's'} in the pasted request:`;
  const lines = problems.map((problem) => `- ${problem.message ?? 'see the documentation'} ${problem.see ?? `[${firstSourceId}]`}`);
  return `${lead}\n${lines.join('\n')}`;
}

/** The deterministic answer to a prompt. */
function fakeAnswer(messages: readonly { role: string; content: unknown }[]): string {
  // the user message only: the system rules mention the fence tags too
  const prompt = contentText(lastMessage(messages));
  const question = /<question>\n?([\s\S]*?)\n?<\/question>/.exec(prompt)?.[1] ?? '';
  const source = /<source id="(\d+)"[^\n]*>\n([\s\S]*?)\n<\/source>/.exec(prompt);
  // handing off wins over refusing, like the order of the engine's rules
  if (HANDOFF_TRIGGER.test(question)) {
    return FAKE_HANDOFF;
  }
  if (REFUSE_TRIGGER.test(question)) {
    return FAKE_REFUSED;
  }
  if (source === null || question.includes('fake:not-covered')) {
    return FAKE_NOT_COVERED;
  }
  const [, id = '1', body = ''] = source;
  const check = fakeRequestCheckAnswer(prompt, id, HEBREW_LETTERS.test(question));
  if (check !== undefined) {
    return check;
  }
  const firstPassage = body.split('\n\n---\n\n')[0] ?? '';
  // the first line of a passage is its context header ("Page > Heading"); prefer a prose paragraph over code and tab labels
  const paragraphs = firstPassage
    .split('\n\n')
    .slice(1)
    .map((paragraph) => paragraph.replace(/^\[Tab: [^\]\n]*\]\n/, ''));
  const prose = paragraphs.find((paragraph) => !/^(```|\[Tab:|File:)/.test(paragraph.trim())) ?? paragraphs[0] ?? firstPassage;
  const lead = HEBREW_LETTERS.test(question) ? 'לפי התיעוד:' : 'According to the documentation:';
  return `${lead} ${firstSentences(prose)} [${id}]`;
}

/** Must appear in the system prompt of the engine's rewrite request (REWRITE_SYSTEM_PROMPT of src/answering/rewrite.ts; a unit test checks it). */
const FAKE_REWRITE_MARKER = 'search query rewriter';

const HEBREW_LETTERS = /[\u0590-\u05FF]/;

/** Hebrew test questions with the English questions they stand for (the equivalent a real model would produce). */
const FAKE_HEBREW_QUESTIONS: Record<string, string> = {
  'איך מקבלים גבהים משירות הגבהים של DEM': 'How do I get terrain heights of positions from the DEM elevation service?',
  'איך מוצאים את תיבת הגבול של שכבת רסטר בקטלוג': 'How do I find the bounding box of a raster layer in the catalog?',
  'איך מקבלים גבהים משירות ה-DEM': 'How do I get terrain heights of positions from the DEM elevation service?',
};

/** Hebrew words (without prefixes such as ב, ה, ל, מ, ש) and their English terms, for questions that are not in the table above. */
const FAKE_HEBREW_WORDS: Record<string, string> = {
  איך: 'how',
  מקבלים: 'get',
  מקבל: 'get',
  מוצאים: 'find',
  מוצא: 'find',
  גבהים: 'heights',
  גובה: 'height',
  שירות: 'service',
  רסטר: 'raster',
  שכבת: 'layer',
  שכבה: 'layer',
  קטלוג: 'catalog',
  תיבת: 'bounding box',
  גבול: 'bounding box',
  נקודות: 'points',
  מיקומים: 'positions',
  טוקן: 'token',
  אימות: 'authentication',
  שגיאה: 'error',
  בקשה: 'request',
};

const MAX_HEBREW_PREFIXES = 2;
const MAX_FOLLOW_UP_WORDS = 4;
/** How the engine lists the earlier questions inside <history>. */
const QUESTION_BULLET = '- ';

function lastMessage(messages: readonly { content: unknown }[]): unknown {
  return messages[messages.length - 1]?.content;
}

const HEBREW_PREFIXES = new Set(['ב', 'ה', 'ל', 'מ', 'ש', 'ו', 'כ']);

function translateHebrewWord(word: string): string | undefined {
  let candidate = word;
  // up to two prefix letters ("משירות" = מ + שירות, "והשכבה" = ו + ה + שכבה)
  for (let strip = 0; strip <= MAX_HEBREW_PREFIXES && candidate !== ''; strip++) {
    const english = FAKE_HEBREW_WORDS[candidate];
    if (english !== undefined) {
      return english;
    }
    if (!HEBREW_PREFIXES.has(candidate[0] ?? '')) {
      break;
    }
    candidate = candidate.slice(1);
  }
  return undefined;
}

const FAKE_SERVICE_TOPICS: [RegExp, string][] = [
  [/\b(dem|elevation|heights?)\b/i, 'terrain heights of positions from the DEM elevation service'],
  [/\braster\b/i, 'bounding box of a raster layer in the raster catalog'],
  [/\b3d\b/i, '3D tiles layers in the 3D catalog'],
];

/** A short message that only makes sense with an earlier one: "and for DEM?", "what about raster?". */
function looksLikeFollowUp(message: string): boolean {
  return /^(and|also|what about|how about)\b/i.test(message.trim()) || message.trim().split(/\s+/).length <= MAX_FOLLOW_UP_WORDS;
}

/**
 * The deterministic English search query of a rewrite request, a plausible stand-in for what a real model returns:
 * - a Hebrew question: the English question from `FAKE_HEBREW_QUESTIONS`, else its words translated one by one with
 *   `FAKE_HEBREW_WORDS` (Latin words kept as they are);
 * - a follow-up (a short message after earlier questions): the topic of the service it names ("and for DEM?" gives the DEM
 *   elevation question), else the last earlier question and the message;
 * - anything else: the message as it is.
 */
function fakeRewrite(messages: readonly { role: string; content: unknown }[]): string {
  const prompt = contentText(lastMessage(messages));
  const message = (/<message>\n?([\s\S]*?)\n?<\/message>/.exec(prompt)?.[1] ?? '').replace(/\s+/g, ' ').trim();
  const questions = (/<history>\n([\s\S]*?)\n<\/history>/.exec(prompt)?.[1] ?? '').split('\n').filter((line) => line.startsWith(QUESTION_BULLET));

  if (HEBREW_LETTERS.test(message)) {
    const known = FAKE_HEBREW_QUESTIONS[message.replace(/[?.!,]+$/, '')];
    if (known !== undefined) {
      return known;
    }
    const words = message.match(/[\p{L}\p{N}_-]+/gu) ?? [];
    return words
      .map((word) => (HEBREW_LETTERS.test(word) ? translateHebrewWord(word) : word))
      .filter((word): word is string => word !== undefined)
      .join(' ');
  }
  const previous = questions[questions.length - 1]?.slice(QUESTION_BULLET.length);
  if (previous !== undefined && looksLikeFollowUp(message)) {
    const topic = FAKE_SERVICE_TOPICS.find(([pattern]) => pattern.test(message))?.[1];
    return topic !== undefined ? `How do I get the ${topic}?` : `${previous.replace(/\?$/, '')} ${message}`;
  }
  return message;
}

function isRewriteRequest(messages: readonly { role: string; content: unknown }[]): boolean {
  return messages.some((message) => message.role === 'system' && contentText(message.content).includes(FAKE_REWRITE_MARKER));
}

function tokenize(text: string): string[] {
  return text.match(/\S+\s*/g) ?? [text];
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf-8');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

const sleep = async (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function handleCompletion(req: IncomingMessage, res: ServerResponse, options: FakeLlmOptions): Promise<void> {
  let body: ChatRequestBody;
  try {
    const raw = await readBody(req);
    options.stats?.requestBodies?.push(raw);
    body = JSON.parse(raw) as ChatRequestBody;
  } catch {
    sendJson(res, HTTP.BAD_REQUEST, { error: { message: 'invalid JSON', type: 'invalid_request_error' } });
    return;
  }
  const model = body.model ?? FAKE_DEFAULT_MODEL;
  if (options.stats) {
    options.stats.completions++;
  }
  if (model === 'fake-429') {
    sendJson(res, HTTP.TOO_MANY_REQUESTS, { error: { message: 'rate limited (fake)', type: 'rate_limit_error' } });
    return;
  }
  if (model === 'fake-500') {
    sendJson(res, HTTP.SERVER_ERROR, { error: { message: 'server error (fake)', type: 'server_error' } });
    return;
  }
  if (model === 'fake-hang') {
    // answers nothing until the client gives up
    return;
  }

  const messages = Array.isArray(body.messages) ? body.messages : [];
  const answer = isRewriteRequest(messages) ? fakeRewrite(messages) : fakeAnswer(messages);
  const promptChars = messages.reduce((total, message) => total + contentText(message.content).length, 0);
  const empty = model === 'fake-empty';
  const tokens = empty ? [] : tokenize(answer);
  const completionTokens = empty ? (body.max_tokens ?? 1) : tokens.length;
  const usage = {
    prompt_tokens: Math.ceil(promptChars / CHARS_PER_TOKEN),
    completion_tokens: completionTokens,
    total_tokens: Math.ceil(promptChars / CHARS_PER_TOKEN) + completionTokens,
  };
  const id = `chatcmpl-fake-${Date.now()}`;
  const created = Math.floor(Date.now() / MS_PER_SECOND);

  if (body.stream !== true) {
    sendJson(res, HTTP.OK, {
      id,
      object: 'chat.completion',
      created,
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }],
      usage,
    });
    return;
  }

  res.writeHead(HTTP.OK, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const send = (choices: unknown[], extra: Record<string, unknown> = {}): void => {
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices, ...extra })}\n\n`);
  };

  send([{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }]);
  let sent = 0;
  for (const token of tokens) {
    if (res.destroyed) {
      // the client went away (the engine aborts on disconnect)
      if (options.stats) {
        options.stats.aborted++;
      }
      return;
    }
    if (options.tokenDelayMs !== undefined && options.tokenDelayMs > 0) {
      await sleep(options.tokenDelayMs);
    }
    const runningUsage =
      model === 'fake-running-usage' ? { usage: { ...usage, completion_tokens: sent + 1, total_tokens: usage.prompt_tokens + sent + 1 } } : {};
    send([{ index: 0, delta: { content: token }, finish_reason: null }], runningUsage);
    sent++;
  }
  send([{ index: 0, delta: {}, finish_reason: empty ? 'length' : 'stop' }]);
  if (body.stream_options?.include_usage === true) {
    send([], { usage });
  }
  res.end('data: [DONE]\n\n');
}

/** An unstarted fake LLM server; `listen(0)` it in tests. */
function createFakeLlmServer(options: FakeLlmOptions = {}): Server {
  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      const created = Math.floor(Date.now() / MS_PER_SECOND);
      sendJson(res, HTTP.OK, { object: 'list', data: [{ id: FAKE_DEFAULT_MODEL, object: 'model', created, owned_by: 'azimuth-ai' }] });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      handleCompletion(req, res, options).catch((error: unknown) => {
        console.error('fake LLM failed', error);
        if (!res.headersSent) {
          sendJson(res, HTTP.SERVER_ERROR, { error: { message: 'fake LLM failure' } });
        } else {
          res.end();
        }
      });
      return;
    }
    sendJson(res, HTTP.NOT_FOUND, { error: { message: `no route ${req.method ?? ''} ${url.pathname}` } });
  });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? DEFAULT_PORT);
  const tokenDelayMs = Number(process.env.FAKE_LLM_TOKEN_DELAY_MS ?? DEFAULT_TOKEN_DELAY_MS);
  // HOST binds one interface (the Helm sidecar sets 127.0.0.1); unset keeps every interface, as before
  const host = process.env.HOST !== undefined && process.env.HOST !== '' ? process.env.HOST : undefined;
  const onListening = (): void => {
    console.log(
      `fake LLM listening on http://${host ?? 'localhost'}:${port} (base URL http://${host ?? 'localhost'}:${port}/v1, model ${FAKE_DEFAULT_MODEL})`
    );
  };
  const server = createFakeLlmServer({ tokenDelayMs });
  if (host !== undefined) {
    server.listen(port, host, onListening);
  } else {
    server.listen(port, onListening);
  }
}

export {
  FAKE_NOT_COVERED,
  FAKE_REFUSED,
  FAKE_HANDOFF,
  FAKE_DEFAULT_MODEL,
  FAKE_REWRITE_MARKER,
  fakeAnswer,
  fakeRewrite,
  isRewriteRequest,
  createFakeLlmServer,
};
export type { FakeLlmOptions, FakeLlmStats };

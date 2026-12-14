import { HOST_MARKER, hostMatcher, hostsIn, maskHosts, type HostMatcher } from '@common/hosts';
import { redactCredentials, REDACTION_MARKER } from '@src/redaction';
import type { SourceWithPassages } from '@src/retrieval/sources';
import { WORKED_EXAMPLE_HEADER_PREFIX } from '@src/workedExamples/types';
import { NO_PROBLEM_REPLY, SYSTEM_PROMPT } from './prompt';
import { REWRITE_SYSTEM_PROMPT } from './rewrite';

const PROMPT_SHINGLE_WORDS = 8;
// restating the problem in a few of the example question's words is normal; a short question counts only when quoted whole
const EXAMPLE_RUN_WORDS = 8;
const MIN_EXAMPLE_RUN_WORDS = 6;
// a shingle is caught before any of its words is shown
const HOLD_WORDS = Math.max(PROMPT_SHINGLE_WORDS, EXAMPLE_RUN_WORDS);
const MAX_PENDING_LINK = 512;
const MAX_PENDING_CODE_SPAN = 256;
const MAX_PENDING_QUOTE = 256;
const PAIR = 2;
// the lines before the current one that the credential removal sees: a curl continued with backslashes, a header split over lines
const CONTEXT_LINES = 20;

const WORD = /[\p{L}\p{N}]+/gu;
const WORD_CHAR = /^[\p{L}\p{N}]$/u;
const SEPARATOR_QUOTE = /(?::=|=>|[:=]|%3a|%3d)[ \t\u00a0]*[fbru@]{0,2}(\\?["'`]|%22|%27)/gi;
const FENCE_LINE = /^ {0,3}(?:```|~~~)/;
const LINK_TAIL = String.raw`\(\s*<?([^\s)>]*)>?(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)`;
const IMAGE = new RegExp(String.raw`!\[[^\]\n]*\]${LINK_TAIL}`, 'g');
const LINK = new RegExp(String.raw`\[([^\]\n]*)\]${LINK_TAIL}`, 'g');
// a reference definition can feed an image (`![x][ref]`), so it is held to the rule of images
const DEFINITION = /^( {0,3}\[[^\]\n]+\]:[ \t]*<?)([^\s>]+)/;
const BARE_URL = /\b(https?:\/\/)(?:[^\s/?#@<>()[\]"'`]*@)?([^\s/?#:<>()[\]"'`]+)/gi;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

function normalizeWords(text: string): string[] {
  return text.toLowerCase().match(WORD) ?? [];
}

function shingles(words: readonly string[], size: number): Set<string> {
  const result = new Set<string>();
  for (let i = 0; i + size <= words.length; i++) {
    result.add(words.slice(i, i + size).join(' '));
  }
  return result;
}

const SAYABLE_SHINGLES = shingles(normalizeWords(NO_PROBLEM_REPLY), PROMPT_SHINGLE_WORDS);

/**
 * The 8-word runs of the answer and rewrite rules. Left out: the identity paragraph that opens the answer rules (the model may say who
 * it is) and the reply that rule 8 tells it to write.
 */
const PROMPT_SHINGLES: ReadonlySet<string> = new Set(
  [
    ...shingles(normalizeWords(SYSTEM_PROMPT.slice(SYSTEM_PROMPT.indexOf('\n\n'))), PROMPT_SHINGLE_WORDS),
    ...shingles(normalizeWords(REWRITE_SYSTEM_PROMPT), PROMPT_SHINGLE_WORDS),
  ].filter((shingle) => !SAYABLE_SHINGLES.has(shingle))
);

interface OutputGuardPolicy {
  portalHost: string;
  isConfiguredHost: HostMatcher;
  isInternalHost: HostMatcher;
}

interface OutputGuardCounts {
  /** 1 when the answer was stopped for repeating the rules or a Worked example question. */
  promptEcho: number;
  /** Images dropped and links that lost their URL. */
  droppedLinks: number;
  /** Hosts replaced by `<HOST>`. */
  maskedHosts: number;
  credentials: number;
}

interface OutputGuardTurn {
  /** The redacted question. */
  question: string;
  sources: readonly SourceWithPassages[];
}

function createOutputGuardPolicy(options: {
  portalUrl: string;
  allowedHosts: readonly string[];
  internalHostPatterns: readonly string[];
}): OutputGuardPolicy {
  return {
    portalHost: new URL(options.portalUrl).hostname.toLowerCase(),
    isConfiguredHost: hostMatcher(options.allowedHosts),
    isInternalHost: hostMatcher(options.internalHostPatterns),
  };
}

/** The host of an absolute or protocol-relative http(s) URL; `null` for another scheme; `undefined` for a relative URL. */
function urlHost(url: string): string | null | undefined {
  const absolute = url.startsWith('//') ? `https:${url}` : url;
  if (!SCHEME.test(absolute)) {
    return undefined;
  }
  if (!/^https?:/i.test(absolute)) {
    return null;
  }
  try {
    return new URL(absolute).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function afterLines(text: string, lines: number): string {
  let at = 0;
  for (let i = 0; i < lines; i++) {
    at = text.indexOf('\n', at) + 1;
  }
  return text.slice(at);
}

/** Where the bracket at `open` and the link it may start end; `Infinity` while the line may still complete it. */
function linkEnd(line: string, open: number): number {
  if (line.length - open > MAX_PENDING_LINK) {
    return open;
  }
  const close = line.indexOf(']', open);
  if (close < 0 || close === line.length - 1) {
    return Infinity;
  }
  if (line[close + 1] !== '(') {
    return close + 1;
  }
  const end = line.indexOf(')', close);
  return end < 0 ? Infinity : end + 1;
}

function count(text: string, part: string): number {
  return text.split(part).length - 1;
}

/** Where the quote still open at the end of `text` starts, if one is. An apostrophe inside a word (`don't`) neither opens nor closes one. */
function openQuote(text: string, inFence: boolean): number | undefined {
  let open: number | undefined;
  for (let i = 0; i < text.length; i++) {
    const char = text[i] as string;
    const quote =
      char === '"' || (char === '`' && inFence) || (char === "'" && !(WORD_CHAR.test(text[i - 1] ?? '') && WORD_CHAR.test(text[i + 1] ?? '')));
    if (!quote) {
      continue;
    }
    if (open === undefined) {
      open = i;
    } else if (char === text[open]) {
      open = undefined;
    }
  }
  return open;
}

/**
 * Where the first quoted value after a `:` or `=` that is not closed yet starts, if one is: the quote the credential removal reads. Pairing
 * quotes from the start of the line misses it when a stray quote comes first (Hebrew gershayim in `צה"ל`, the apostrophe in `users'`).
 */
function openSeparatorQuote(text: string): number | undefined {
  for (const match of text.matchAll(SEPARATOR_QUOTE)) {
    const quote = match[1] as string;
    const end = match.index + match[0].length;
    if (!text.includes(quote.replace(/^\\/, ''), end)) {
      return end - quote.length;
    }
  }
  return undefined;
}

/**
 * The last check of the answer text, after `AnswerTextFilter` and before anything is shown, stored or sent to another agent:
 * - a run of 8 words of the answer or rewrite rules or of this turn's Worked example questions (a question of 6 or 7 words: all of
 *   it) stops the answer
 *   (`verdict` `refused`): nothing more is shown. The last 8 words are held back while streaming, so the run never shows;
 * - an image to any host but the portal is dropped; a link to a host that is not the portal's, a passage's, the question's or a
 *   configured one keeps its text and loses its URL; a bare URL to such a host gets `<HOST>`. Code is exempt from these;
 * - an internal host (`services.outputGuard.internalHostPatterns`) becomes `<HOST>` everywhere, code included;
 * - credentials are removed with the input's credential removal, over the line and the lines before it.
 * Lines are guarded as they grow and again when complete; what was shown of a line is never taken back.
 */
class OutputGuard {
  public readonly counts: OutputGuardCounts = { promptEcho: 0, droppedLinks: 0, maskedHosts: 0, credentials: 0 };
  private decided?: 'refused';
  private line = '';
  private shownLine = '';
  private readonly context: string[] = [];
  private inFence = false;
  private carry: string[] = [];
  private readonly allowedHosts: ReadonlySet<string>;
  private readonly exampleRuns: ReadonlySet<string>;
  private readonly exampleRunSizes: readonly number[];

  public constructor(
    private readonly policy: OutputGuardPolicy,
    turn: OutputGuardTurn
  ) {
    const passages = turn.sources.flatMap((source) => source.passages.map((passage) => passage.content));
    this.allowedHosts = new Set([
      policy.portalHost,
      ...turn.sources.map((source) => urlHost(source.url)).filter((host) => typeof host === 'string'),
      ...passages.flatMap(hostsIn),
      ...hostsIn(turn.question),
    ]);
    // quoting the user's own words, or the fix the model is told to use, is no leak
    const notSecret = [turn.question, ...passages.map((content) => content.slice(content.indexOf('\n') + 1))].map(
      (text) => ` ${normalizeWords(text).join(' ')} `
    );
    this.exampleRuns = new Set(
      passages
        .map((content) => content.split('\n', 1)[0] ?? '')
        .filter((header) => header.startsWith(WORKED_EXAMPLE_HEADER_PREFIX))
        .map((header) => normalizeWords(header.slice(WORKED_EXAMPLE_HEADER_PREFIX.length)))
        .filter((words) => words.length >= MIN_EXAMPLE_RUN_WORDS)
        .flatMap((words) => [...shingles(words, Math.min(EXAMPLE_RUN_WORDS, words.length))])
        .filter((run) => !notSecret.some((text) => text.includes(` ${run} `)))
    );
    this.exampleRunSizes = [...new Set([...this.exampleRuns].map((run) => run.split(' ').length))];
  }

  public get verdict(): 'refused' | undefined {
    return this.decided;
  }

  /** Feeds text and returns what can be shown now (possibly empty). */
  public push(text: string): string {
    if (this.decided !== undefined) {
      return '';
    }
    let output = '';
    let rest = text;
    for (let newline = rest.indexOf('\n'); newline >= 0; newline = rest.indexOf('\n')) {
      this.line += rest.slice(0, newline + 1);
      rest = rest.slice(newline + 1);
      output += this.finishLine();
      if (this.verdict !== undefined) {
        return output;
      }
    }
    this.line += rest;
    if (this.echoes(false)) {
      return output;
    }
    return output + this.show(this.guard(this.line.slice(0, this.safeCut())).text);
  }

  /** Feeds the last text and flushes everything held back. */
  public end(text: string): string {
    const output = this.push(text);
    return this.decided !== undefined || this.line === '' ? output : output + this.finishLine();
  }

  private finishLine(): string {
    if (this.echoes(true)) {
      return '';
    }
    const guarded = this.guard(this.line);
    const output = this.show(guarded.text);
    this.counts.droppedLinks += guarded.droppedLinks;
    this.counts.maskedHosts += guarded.maskedHosts;
    this.counts.credentials += Math.max(0, count(guarded.text, REDACTION_MARKER) - count(this.line, REDACTION_MARKER));
    this.carry = [...this.carry, ...normalizeWords(this.line)].slice(-(HOLD_WORDS - 1));
    this.context.push(this.line);
    if (this.context.length > CONTEXT_LINES) {
      this.context.shift();
    }
    if (FENCE_LINE.test(this.line)) {
      this.inFence = !this.inFence;
    }
    this.line = '';
    this.shownLine = '';
    return output;
  }

  /** The part of the guarded line not shown yet. */
  private show(guardedLine: string): string {
    if (guardedLine.length <= this.shownLine.length) {
      return '';
    }
    const delta = guardedLine.slice(this.shownLine.length);
    this.shownLine = guardedLine;
    return delta;
  }

  private echoes(final: boolean): boolean {
    let words = normalizeWords(this.line);
    // a word still being written may yet grow
    if (!final && /[\p{L}\p{N}]$/u.test(this.line)) {
      words = words.slice(0, words.length - 1);
    }
    const all = [...this.carry, ...words];
    for (let i = 0; i < all.length; i++) {
      if (
        (i + PROMPT_SHINGLE_WORDS <= all.length && PROMPT_SHINGLES.has(all.slice(i, i + PROMPT_SHINGLE_WORDS).join(' '))) ||
        this.exampleRunSizes.some((size) => i + size <= all.length && this.exampleRuns.has(all.slice(i, i + size).join(' ')))
      ) {
        this.decided = 'refused';
        this.counts.promptEcho = 1;
        this.line = '';
        return true;
      }
    }
    return false;
  }

  /**
   * How much of the current line can be guarded and shown: all but its last 8 words (cut at whitespace, so a URL or a credential stays
   * whole), and nothing from a link, a code span or a quote that is not closed yet.
   */
  private safeCut(): number {
    const line = this.line;
    const words = [...line.matchAll(WORD)];
    let cut = 0;
    if (words.length > HOLD_WORDS) {
      const start = (words[words.length - HOLD_WORDS] as RegExpExecArray).index;
      const before = line.slice(0, start);
      cut = Math.max(0, before.search(/\s\S*$/));
    }
    // never cut inside a link or a code span: what is shown is guarded as a whole
    for (let moved = true; moved && cut > 0;) {
      moved = false;
      const open = line.lastIndexOf('[', cut - 1);
      if (open >= 0 && linkEnd(line, open) > cut) {
        cut = open > 0 && line[open - 1] === '!' ? open - 1 : open;
        moved = true;
      }
      const prefix = line.slice(0, cut);
      if (!this.inFence && count(prefix, '`') % PAIR === 1) {
        const tick = prefix.lastIndexOf('`');
        if (line.length - tick <= MAX_PENDING_CODE_SPAN) {
          cut = tick;
          moved = true;
        }
      }
      // the credential removal reads an unclosed quoted value to the end of the text, so a cut there can redact a placeholder
      const quote = Math.min(openQuote(line.slice(0, cut), this.inFence) ?? Infinity, openSeparatorQuote(line.slice(0, cut)) ?? Infinity);
      if (quote !== Infinity && line.length - quote <= MAX_PENDING_QUOTE) {
        cut = quote;
        moved = true;
      }
    }
    return cut;
  }

  private guard(text: string): { text: string; droppedLinks: number; maskedHosts: number } {
    const result = { text: '', droppedLinks: 0, maskedHosts: 0 };
    const context = this.context.join('');
    const redacted = afterLines(redactCredentials(context + text).text, count(context, '\n'));
    if (this.inFence || FENCE_LINE.test(text)) {
      result.text = redacted;
    } else {
      // outside code spans only: code is never a link or an image
      result.text = redacted
        .split(/(`+[^`]*`+)/)
        .map((part) => (part.startsWith('`') ? part : this.guardProse(part, result)))
        .join('');
    }
    const masked = maskHosts(result.text, this.policy.isInternalHost);
    result.text = masked.text;
    result.maskedHosts += masked.masked;
    return result;
  }

  private guardProse(text: string, counts: { droppedLinks: number; maskedHosts: number }): string {
    const imageAllowed = (host: string | null | undefined): boolean =>
      host === undefined || (host !== null && host === this.policy.portalHost && !this.policy.isInternalHost(host));
    let output = text.replace(IMAGE, (image, url: string) => {
      if (imageAllowed(urlHost(url))) {
        return image;
      }
      counts.droppedLinks++;
      return '';
    });
    output = output.replace(DEFINITION, (definition, head: string, url: string) => {
      if (imageAllowed(urlHost(url))) {
        return definition;
      }
      counts.droppedLinks++;
      return `${head}${HOST_MARKER}`;
    });
    output = output.replace(LINK, (link, label: string, url: string) => {
      const host = urlHost(url);
      if (host === undefined || (host !== null && this.allowed(host))) {
        return link;
      }
      counts.droppedLinks++;
      // a citation keeps its brackets
      return /^\d+$/.test(label) ? `[${label}]` : label;
    });
    return output.replace(BARE_URL, (url, scheme: string, host: string) => {
      if (this.allowed(host.toLowerCase())) {
        return url;
      }
      counts.maskedHosts++;
      return `${scheme}${HOST_MARKER}`;
    });
  }

  private allowed(host: string): boolean {
    return !this.policy.isInternalHost(host) && (this.allowedHosts.has(host) || this.policy.isConfiguredHost(host));
  }
}

export { OutputGuard, createOutputGuardPolicy, normalizeWords, shingles, PROMPT_SHINGLES, PROMPT_SHINGLE_WORDS };
export type { OutputGuardPolicy, OutputGuardCounts, OutputGuardTurn };

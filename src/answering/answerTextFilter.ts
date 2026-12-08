import { HANDOFF_SENTINEL, NOT_COVERED_SENTINEL, REFUSED_SENTINEL, SENTINELS } from './prompt';

/** What the model said instead of an answer: the outcome without an answer. */
type AnswerVerdict = 'not_covered' | 'refused' | 'handoff';

const VERDICT_OF_SENTINEL: Record<string, AnswerVerdict> = {
  [NOT_COVERED_SENTINEL]: 'not_covered',
  [REFUSED_SENTINEL]: 'refused',
  [HANDOFF_SENTINEL]: 'handoff',
};

// characters models like to wrap a sentinel in (<<NOT_COVERED>>, `NOT_COVERED`, **NOT_COVERED**, "NOT_COVERED")
const DECORATION = '<>`*"\'“”';
// what may stand before a sentinel on its line, and before the answer: whitespace, a heading, quote or list marker
const BLANK_PATTERN = /^[\s#>\-*"'“”]*$/;
// a sentinel is a whole word: ECONNREFUSED and REFUSED_CONNECTIONS are not one. Any case matches here; only a sentinel that opens
// the answer may be written in another case than the uppercase one of the prompt (see `removeSentinels`)
const SENTINEL_PATTERN = new RegExp(`(?<![A-Za-z0-9_])[${DECORATION}]*(${SENTINELS.join('|')})[${DECORATION}.]*(?![A-Za-z0-9_])`, 'gi');
// what follows a sentinel on its line: nothing
const LINE_END_PATTERN = /^[ \t]*(\r?\n|$)/;
// the text before a sentinel ends with something that is not part of an English word: a sentence end, a citation, Hebrew text
const AFTER_SENTENCE_PATTERN = /(^|[^A-Za-z0-9_])$/;
const CITATION_START_PATTERN = /[[【]\d/;
const LONGEST_SENTINEL = Math.max(...SENTINELS.map((sentinel) => sentinel.length));
// "[3]" or "[1, 2]"; also "【3】" and "【3†L4-L9】", which some models (gpt-oss) write instead and clients don't read
const CITATION_PATTERN = /\[(\d+(?:\s*,\s*\d+)*)\]|【(\d+(?:\s*,\s*\d+)*)(?:†[^】\n]{0,40})?】/g;
// an unclosed "[" or "【" this close to the end may still become a citation
const MAX_PENDING_BRACKET = 16;
const MAX_PENDING_LENTICULAR = 48;
// in a list that mixes known and unknown ids, unknown ids up to this far above the highest source id are taken as made-up citations
const UNKNOWN_ID_MARGIN = 5;
const CODE_MARKER = /```|`/g;

/**
 * Post-processes the streamed answer so the client only ever gets clean text:
 * - a sentinel (NOT_COVERED, REFUSED, HANDOFF, possibly decorated) that opens the answer decides its `verdict`, and nothing the model
 *   writes after it is shown: the server replaces the whole answer with a fixed message. NOT_COVERED is also removed when it follows a
 *   real answer, which stays; REFUSED and HANDOFF are only sentinels at the start, so an answer may contain the word;
 * - `【n】` and `【n†…】` citations become `[n]`, citations to unknown source numbers are dropped, `[1, 2]` becomes `[1][2]`, a citation repeated right after itself (`[1][1]`)
 *   is collapsed, and the cited ids are recorded in order of first citation;
 * - a list with an unknown id is left as is when it looks like data (`[34, 31]`, `[2, 99]`), and loses its unknown ids otherwise
 *   (`[2, 9]` with 3 sources becomes `[2]`); code spans and fenced code are left untouched.
 * Text that may be the start of a sentinel, citation or code fence is held back until the next delta (or `end`).
 */
class AnswerTextFilter {
  private pending = '';
  private emitted = '';
  private inFence = false;
  private inInline = false;
  private decided?: AnswerVerdict;
  // the last character released, so a sentinel is judged as a whole word even when it starts a delta
  private previous = '';
  private readonly cited: number[] = [];
  // the id of the citation the output ends with, if it ends with one
  private trailingCitation?: number;
  private readonly maxValidId: number;

  public constructor(private readonly validIds: ReadonlySet<number>) {
    this.maxValidId = Math.max(0, ...validIds);
  }

  /** The ids cited so far, deduplicated, in order of first citation. */
  public get citedIds(): readonly number[] {
    return this.cited;
  }

  /** True when the model said the docs don't cover the question and wrote nothing else. */
  public get notCovered(): boolean {
    return this.verdict === 'not_covered';
  }

  /** Set when the answer opened with a sentinel: the model gave no answer (not covered, off-topic, or needs a person). */
  public get verdict(): AnswerVerdict | undefined {
    return this.decided;
  }

  /** Feeds a delta and returns the text that can be sent now (possibly empty). */
  public push(delta: string): string {
    this.pending += delta;
    return this.release(false);
  }

  /** Flushes everything held back. */
  public end(): string {
    return this.release(true);
  }

  private release(final: boolean): string {
    if (this.decided !== undefined) {
      this.pending = '';
      return '';
    }
    const text = this.removeSentinels(final);
    if (text === undefined) {
      this.pending = '';
      return '';
    }
    const cut = final ? text.length : safeCut(text, BLANK_PATTERN.test(this.emitted));
    this.pending = text.slice(cut);
    const ready = this.transform(text.slice(0, cut));
    this.emitted += ready;
    if (ready !== '') {
      this.previous = ready.slice(ready.length - 1);
    }
    return ready;
  }

  /**
   * The pending text without its sentinels. The first sentinel of an answer that has said nothing yet becomes the verdict (and the
   * text is dropped, and the result is undefined); a NOT_COVERED later in the answer is removed; a REFUSED or HANDOFF later in the
   * answer is removed when it stands alone (see `standsAlone`) and is the verdict when no citation came before it; elsewhere it is
   * just a word.
   */
  private removeSentinels(final: boolean): string | undefined {
    const text = this.pending;
    let output = '';
    let last = 0;
    for (const match of (this.previous + text).matchAll(SENTINEL_PATTERN)) {
      // the match is searched in `previous + text`: translate it back to `text`
      const start = match.index - this.previous.length;
      if (start < 0) {
        continue;
      }
      const end = start + match[0].length;
      const rest = text.slice(end);
      // one that is only followed by whitespace may still grow into a longer word or be followed by more text: wait
      if (!final && rest.trim() === '') {
        break;
      }
      const sentinel = (match[1] as string).toUpperCase();
      const exact = match[1] === sentinel;
      const before = output + text.slice(last, start);
      const lineEnds = LINE_END_PATTERN.test(rest);
      if (BLANK_PATTERN.test(this.emitted) && BLANK_PATTERN.test(before)) {
        // opening the answer: a sentinel of the prompt, or a bare word on its own line in any case ("Handoff.")
        if (exact || lineEnds) {
          this.decided = VERDICT_OF_SENTINEL[sentinel];
          return undefined;
        }
        continue;
      }
      if (!exact) {
        continue;
      }
      if (sentinel === NOT_COVERED_SENTINEL) {
        output = before;
        last = end;
      } else if (this.standsAlone(before, rest, final)) {
        // the model said a sentinel after text (a lead-in, or an answer): it never shows. Without a citation there is no answer to
        // keep and it is the verdict; with one the answer stays, without the word
        if (this.cited.length === 0 && !CITATION_START_PATTERN.test(before)) {
          this.decided = VERDICT_OF_SENTINEL[sentinel];
          return undefined;
        }
        output = before;
        last = end;
      }
    }
    return output + text.slice(last);
  }

  /**
   * Whether a REFUSED or HANDOFF after some text is a sentinel and not a word of the answer (a DNS status "REFUSED"): it sits on a line
   * of its own (a heading, quote or list marker may precede it), or ends the answer after something that is not an English word.
   * `before` is the pending text before the sentinel, `rest` the pending text after it.
   */
  private standsAlone(before: string, rest: string, final: boolean): boolean {
    const written = this.emitted + before;
    const line = written.slice(written.lastIndexOf('\n') + 1);
    if (BLANK_PATTERN.test(line) && LINE_END_PATTERN.test(rest)) {
      return true;
    }
    return final && rest.trim() === '' && AFTER_SENTENCE_PATTERN.test(written.trimEnd());
  }

  /** Rewrites citations outside code, tracking fence and inline code state across deltas. */
  private transform(text: string): string {
    let output = '';
    let last = 0;
    for (const match of text.matchAll(CODE_MARKER)) {
      output += this.rewritePlain(text.slice(last, match.index));
      if (match[0] === '```' && !this.inInline) {
        this.inFence = !this.inFence;
      } else if (match[0] === '`' && !this.inFence) {
        this.inInline = !this.inInline;
      }
      output += match[0];
      this.trailingCitation = undefined;
      last = match.index + match[0].length;
    }
    return output + this.rewritePlain(text.slice(last));
  }

  private rewritePlain(text: string): string {
    if (this.inFence || this.inInline) {
      if (text !== '') {
        this.trailingCitation = undefined;
      }
      return text;
    }
    let output = '';
    let last = 0;
    for (const match of text.matchAll(CITATION_PATTERN)) {
      output += this.plain(text.slice(last, match.index));
      last = match.index + match[0].length;
      const ids = this.citedIdsOf((match[1] ?? match[2]) as string);
      if (ids === undefined) {
        output += this.plain(match[0]);
        continue;
      }
      for (const id of ids) {
        if (id === this.trailingCitation) {
          continue;
        }
        output += `[${id}]`;
        this.trailingCitation = id;
        if (!this.cited.includes(id)) {
          this.cited.push(id);
        }
      }
    }
    return output + this.plain(text.slice(last));
  }

  /** Text that is not a citation: passes through, and ends any run of citations. */
  private plain(text: string): string {
    if (text !== '') {
      this.trailingCitation = undefined;
    }
    return text;
  }

  /** The known ids of a bracketed number list, or undefined when the list looks like data rather than citations. */
  private citedIdsOf(numbers: string): number[] | undefined {
    const ids = numbers.split(',').map((value) => Number(value.trim()));
    const valid = ids.filter((id) => this.validIds.has(id));
    if (ids.length > 1 && valid.length < ids.length) {
      const looksLikeData = valid.length === 0 || ids.some((id) => !this.validIds.has(id) && id > this.maxValidId + UNKNOWN_ID_MARGIN);
      if (looksLikeData) {
        return undefined;
      }
    }
    return valid;
  }
}

/**
 * The index up to which `text` can be released: before a trailing partial or complete sentinel (a complete one may still continue
 * into a longer word), unclosed "[" or run of backticks.
 */
function safeCut(text: string, nothingShown: boolean): number {
  let cut = text.length;

  const bracket = text.lastIndexOf('[');
  if (bracket >= 0 && !text.includes(']', bracket) && text.length - bracket <= MAX_PENDING_BRACKET) {
    cut = bracket;
  }
  const lenticular = text.lastIndexOf('【');
  if (lenticular >= 0 && !text.includes('】', lenticular) && text.length - lenticular <= MAX_PENDING_LENTICULAR) {
    cut = Math.min(cut, lenticular);
  }

  // the longest sentinel with decoration on both sides; whitespace after it is held with it
  const bodyLength = text.trimEnd().length;
  const lookBack = LONGEST_SENTINEL + DECORATION.length + DECORATION.length + 1;
  for (let i = Math.max(0, bodyLength - lookBack); i < text.length; i++) {
    if (couldStartSentinel(text.slice(i), nothingShown)) {
      cut = Math.min(cut, i);
      break;
    }
  }

  // while nothing was shown, a heading or list marker or whitespace in front of a sentinel is held back with it
  if (nothingShown && BLANK_PATTERN.test(text.slice(0, cut))) {
    cut = 0;
  }
  return cut;
}

/**
 * Whether `tail` is decoration only, or (decoration +) a prefix of a sentinel, or a whole sentinel followed by decoration and
 * whitespace only. An opening sentinel (`opening`) may be in any case.
 */
function couldStartSentinel(tail: string, opening: boolean): boolean {
  let rest = tail;
  while (rest !== '' && DECORATION.includes(rest[0] as string)) {
    rest = rest.slice(1);
  }
  const word = opening ? rest.toUpperCase() : rest;
  return SENTINELS.some((sentinel) => {
    if (sentinel.startsWith(word)) {
      return true;
    }
    if (!word.startsWith(sentinel)) {
      return false;
    }
    return [...word.slice(sentinel.length)].every((char) => `${DECORATION}.`.includes(char) || /\s/.test(char));
  });
}

export { AnswerTextFilter };
export type { AnswerVerdict };

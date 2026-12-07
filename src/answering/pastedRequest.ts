import type { CheckResult, Problem, SourceRef, Suggestion, UnsupportedRequest } from '@src/requestCheck';
import type { SourceWithPassages } from '@src/retrieval/sources';
import { escapeUntrusted } from './prompt';

/** The suggested request of the `done` event (MAPCO-12498): server owned, shown only when it passed the request check. */
interface SuggestedRequest {
  code: string;
  /** The language of the fenced block: `bash` for curl, `json` for a body, `text` for a URL. */
  language: string;
  /** True when it was checked against an OpenAPI spec, false when it was built from a documented example (services without a spec). */
  checked: boolean;
  specId?: string;
}

/** The page (and section) a finding points at; the matched spec's API page has no role. */
type PageRef = Omit<SourceRef, 'role'> & { role?: SourceRef['role'] };

/** A source id for a documentation page the check points at, once the sources are numbered. */
type SourceIdOf = (ref: PageRef) => number | undefined;

const MAX_PROBLEMS = 12;
const MAX_NOTES = 6;
const MAX_TEXT_CHARS = 300;
const JSON_INDENT = 2;
const MIN_FENCE_LENGTH = 3;

/** A request the check recognises as one to a MapColonies service: matched to a spec or the OGC table, or sent to a documented host. */
function isMapColoniesRequest(result: CheckResult): boolean {
  return result.status === 'checked' || result.status === 'ogc_checked' || result.spec !== undefined || result.auth?.tokenRequired === true;
}

function shorten(text: string): string {
  return text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}…` : text;
}

/** Finds the number of the source that holds the page (and the section, when the source is one) of `ref`. */
function sourceIdOfRef(ref: PageRef, sources: readonly SourceWithPassages[]): number | undefined {
  const onPage = sources.filter((source) => source.passages.some((passage) => passage.path === ref.path));
  return (onPage.find((source) => source.passages.some((passage) => passage.path === ref.path && passage.anchor === ref.anchor)) ?? onPage[0])?.id;
}

function problemEntry(problem: Problem, idOf: SourceIdOf): Record<string, unknown> {
  const id = problem.source !== undefined ? idOf(problem.source) : undefined;
  return {
    type: problem.type,
    location: problem.location,
    name: shorten(problem.name),
    expected: shorten(problem.expected),
    ...(problem.actual !== '' ? { actual: shorten(problem.actual) } : {}),
    ...(problem.didYouMean !== undefined ? { didYouMean: shorten(problem.didYouMean) } : {}),
    message: shorten(problem.message),
    ...(id !== undefined ? { see: `[${id}]` } : {}),
  };
}

/**
 * The `<request_check>` section of the answer prompt: what the server found when it checked the pasted request. It quotes text the
 * API Consumer controls (parameter names, values, the path), so it is untrusted data like the question, and every fence tag in it is
 * neutralized.
 */
function formatRequestCheck(result: CheckResult, idOf: SourceIdOf): string {
  const auth = result.auth;
  const statuses = auth?.mentions.flatMap((mention) => (mention.status !== undefined ? [mention.status] : [])) ?? [];
  const entry = {
    status: result.status,
    mapColoniesRequest: isMapColoniesRequest(result),
    ...(result.spec !== undefined ? { spec: result.spec.title ?? result.spec.id } : {}),
    ...(result.ogc !== undefined ? { ogc: result.operation ?? result.ogc.service } : {}),
    ...(result.operation !== undefined && result.ogc === undefined ? { operation: result.operation } : {}),
    problems: result.problems.slice(0, MAX_PROBLEMS).map((problem) => problemEntry(problem, idOf)),
    ...(result.problems.length > MAX_PROBLEMS ? { moreProblems: result.problems.length - MAX_PROBLEMS } : {}),
    ...(result.notes.length > 0 ? { notes: result.notes.slice(0, MAX_NOTES).map(shorten) } : {}),
    ...(auth !== undefined
      ? {
          auth: {
            ...(statuses.length > 0 ? { reportedStatus: [...new Set(statuses)] } : {}),
            tokenSupplied: auth.tokenSupplied,
            permissionIssue: auth.permissionIssue,
          },
        }
      : {}),
    suggestedRequest:
      result.suggestion !== undefined
        ? 'the server appends a verified suggested request after your answer'
        : `none${result.noSuggestion !== undefined ? ` (${shorten(result.noSuggestion.explanation)})` : ''}`,
    ...(result.suggestion !== undefined && result.suggestion.changes.length > 0
      ? { suggestedChanges: result.suggestion.changes.slice(0, MAX_NOTES).map(shorten) }
      : {}),
  };
  return `<request_check>\n${escapeUntrusted(JSON.stringify(entry, null, JSON_INDENT))}\n</request_check>`;
}

/** The label above a suggested request, one line, built by the server. */
function suggestionLabel(result: CheckResult, suggestion: Suggestion): string {
  if (suggestion.checked === false) {
    return 'Suggested request (not checked: built from a documented example)';
  }
  return `Suggested request (checked against the ${result.spec?.title ?? result.spec?.id ?? ''} OpenAPI spec)`;
}

function languageOf(suggestion: Suggestion): string {
  switch (suggestion.shape) {
    case 'curl':
      return 'bash';
    case 'json':
      return 'json';
    case 'url':
      return 'text';
  }
}

/** A fence that no line of `code` can close. */
function fenceFor(code: string): string {
  const longest = Math.max(0, ...(code.match(/`+/g) ?? []).map((run) => run.length));
  return '`'.repeat(Math.max(MIN_FENCE_LENGTH, longest + 1));
}

/**
 * The suggested request to show after the answer, or nothing. The check library only returns a suggestion that passed the same
 * check (against a spec, or the OGC parameter check for one built from a documented example); a suggestion that claims a spec
 * check without a spec to name is dropped here.
 */
function suggestedRequestOf(result: CheckResult): { suggested: SuggestedRequest; markdown: string } | undefined {
  const { suggestion } = result;
  if (suggestion === undefined || suggestion.text.trim() === '') {
    return undefined;
  }
  const checked = suggestion.checked !== false;
  if (checked && result.spec === undefined) {
    return undefined;
  }
  const code = suggestion.text.trim();
  const language = languageOf(suggestion);
  const fence = fenceFor(code);
  return {
    suggested: { code, language, checked, ...(checked && result.spec !== undefined ? { specId: result.spec.id } : {}) },
    markdown: `**${suggestionLabel(result, suggestion)}**\n\n${fence}${language}\n${code}\n${fence}`,
  };
}

/**
 * What the user reads when the model gave no explanation of problems the check did find (it answered a not-covered or refused
 * sentinel, or nothing): the problems as the check worded them, with the page of each problem cited (the page its rule points at, else the API page of the matched spec). The lead-in is in the language of
 * the question and says what was checked: a pasted request, or only what the message describes (a bare `401`).
 */
function explanationOf(result: CheckResult, idOf: SourceIdOf, language: 'en' | 'he' = 'en'): string {
  // findings of the OpenAPI check carry no page of their own: they cite the API page of the spec the request was matched to
  const specPage = result.spec !== undefined ? idOf({ path: result.spec.path }) : undefined;
  const lines = result.problems.slice(0, MAX_PROBLEMS).map((problem) => {
    const id = problem.source !== undefined ? idOf(problem.source) : specPage;
    return `- ${problem.message}${id !== undefined ? ` [${id}]` : ''}`;
  });
  const checkedRequest = result.status === 'checked' || result.status === 'ogc_checked';
  const lead =
    language === 'he'
      ? checkedRequest
        ? 'בדקתי את הבקשה שהדבקת מול התיעוד ומצאתי:'
        : 'לפי מה שתיארת, מצאתי:'
      : checkedRequest
        ? 'I checked the request you pasted against the documentation and found:'
        : 'From what you describe, I found:';
  // the findings are worded by the check library in English, as the docs are: a Hebrew reader is told so
  const note = language === 'he' ? '(הממצאים מנוסחים באנגלית, כמו התיעוד)\n\n' : '';
  return `${lead}\n\n${note}${lines.join('\n')}`;
}

/* eslint-disable @typescript-eslint/naming-convention -- keyed by the reason codes of the request check */
const UNSUPPORTED_INPUT_NAMES: Record<'en' | 'he', Record<UnsupportedRequest['reason'], string>> = {
  en: { xml_body: 'XML request bodies', fetch_snippet: 'fetch code', axios_snippet: 'axios code', code_snippet: 'code snippets' },
  he: { xml_body: 'גופי בקשה ב-XML', fetch_snippet: 'קוד fetch', axios_snippet: 'קוד axios', code_snippet: 'קטעי קוד' },
};

/* eslint-enable @typescript-eslint/naming-convention */

/** The decline line for a request that cannot be checked yet (XML bodies, fetch or axios code); built by the server, never by the model. */
function unsupportedLine(unsupported: UnsupportedRequest, language: 'en' | 'he'): string {
  const what = UNSUPPORTED_INPUT_NAMES[language][unsupported.reason];
  return language === 'he'
    ? `מצטער, אני עדיין לא יכול לבדוק ${what}. אפשר להדביק את הבקשה כפקודת curl, ככתובת URL או כגוף JSON (עם <TOKEN> במקום האסימון) ואבדוק אותה מול התיעוד.`
    : `Sorry, I can't check ${what} yet. Please paste the request as a curl command, a raw URL or a JSON body (with <TOKEN> in place of your token) and I will check it against the docs.`;
}

export { isMapColoniesRequest, formatRequestCheck, suggestedRequestOf, explanationOf, unsupportedLine, sourceIdOfRef };
export type { SuggestedRequest, SourceIdOf };

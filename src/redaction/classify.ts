import { REDACTION_MARKER } from './types';

/** What a candidate credential value turned out to be. */
type ValueClass =
  /** a real-looking credential: remove it */
  | 'secret'
  /** a documented placeholder (`<TOKEN>`, `YOUR_TOKEN`): keep it and report it */
  | 'placeholder'
  /** not a literal credential (a variable, a shell expansion, `null`, prose): keep it, don't report it */
  | 'ignore';

interface ClassifyContext {
  /** the value was inside quotes */
  quoted: boolean;
  /** the value follows a tight `key=value` (query string / form body), where an unquoted word is always a literal */
  tight: boolean;
  /** the key and value look like they are inside a JS/JSON/YAML-flow object (`{ key: value, ... }`) */
  objectContext: boolean;
  /** the key is ambiguous in prose (a bare `token`), so an unquoted lowercase word after `:` is more likely text than a credential */
  weakKey: boolean;
  /** the value was found after a bare `Bearer`, with no header around it, so plain words are most likely prose */
  prose: boolean;
}

const PLACEHOLDER_WORDS = new Set([
  'token',
  'key',
  'apikey',
  'secret',
  'jwt',
  'password',
  'credential',
  'credentials',
  'your',
  'my',
  'here',
  'example',
  'sample',
  'placeholder',
  'replace',
  'insert',
  'xxx',
  'tbd',
  'todo',
  'dummy',
  'fake',
]);

/** single words that are placeholders on their own */
const EXACT_PLACEHOLDERS = new Set(['token', 'apikey', 'api-key', 'api_key', 'secret', 'password', 'jwt', 'key', 'value', 'tbd', 'todo']);

/** words that are neither a credential nor a placeholder: type names, literals, "required" */
const NEUTRAL_WORDS = new Set([
  'null',
  'undefined',
  'none',
  'nil',
  'true',
  'false',
  'string',
  'number',
  'boolean',
  'object',
  'array',
  'any',
  'unknown',
  'void',
  'required',
  'optional',
  'yes',
  'no',
  'n/a',
]);

const MIN_PLACEHOLDER_SEGMENTS = 2;
const MAX_NAME_LENGTH = 80;
/** the length from which a lowercase word is no longer taken for prose */
const TOKEN_LENGTH = 20;

const SCHEME_WORDS = new Set(['bearer', 'basic', 'token', 'jwt', 'apikey', 'digest', 'negotiate', 'ntlm', 'mac', 'hoba']);

const CREDENTIAL_WORD = /token|key|secret|jwt|auth|password|credential/i;
const REFERENCE_ROOTS = /^(?:process|env|config|this|self|window|import|os|secrets?|settings|options|opts|params|args|ctx|req|state|props|vars)\b/i;

/** Safe to call on any string: every pattern below is anchored and bounded. */
const decode = (value: string): string =>
  value.replace(/%3C/gi, '<').replace(/%3E/gi, '>').replace(/%7B/gi, '{').replace(/%7D/gi, '}').replace(/%5B/gi, '[').replace(/%5D/gi, ']');

const isSchemeWord = (word: string): boolean => SCHEME_WORDS.has(word.toLowerCase());

/** `<TOKEN>`, `[TOKEN]`, `{token}`, `{{apiKey}}`: the brackets of a documented placeholder, with the text inside it */
const BRACKETED = /^(?:<([^<>]*)>|\{\{([^{}]*)\}\}|\{([\w .-]+)\}|\[([\w .-]+)\])$/;
const MASK = /^[x*•.…#_-]{3,}$/i;
/** the words that make a bracketed text a description of a credential (`<YOUR_TOKEN>`, `{{ secrets.API_KEY }}`) and not a credential */
const DESCRIPTIVE =
  /token|key|secret|jwt|password|credential|auth|bearer|your|here|example|sample|placeholder|replace|insert|xxx|tbd|todo|dummy|fake|value/i;
const MAX_SEGMENT_LENGTH = 16;
const MAX_SEGMENT_DIGITS = 2;

/**
 * Brackets alone do not make a placeholder: the docs say to replace `<TOKEN>` with the token, and a novice leaves the brackets on
 * (`?token=<Q9w8E7r6T5y4>`). The text inside has to read as words: short segments, hardly any digits, and a word that names a credential.
 */
const isShapedPlaceholder = (value: string): boolean => {
  if (MASK.test(value)) {
    return true;
  }
  const inner = BRACKETED.exec(value)
    ?.slice(1)
    .find((group: string | undefined) => group !== undefined);
  if (inner === undefined) {
    return false;
  }
  const trimmed = inner.trim();
  if (MASK.test(trimmed)) {
    return true;
  }
  const segments = trimmed.split(/[\s_.-]+/).filter((segment) => segment !== '');
  return (
    segments.length > 0 &&
    segments.every(
      (segment) =>
        /^(?:[A-Za-z][A-Za-z0-9]*|\d{1,2})$/.test(segment) &&
        segment.length <= MAX_SEGMENT_LENGTH &&
        segment.replace(/\D/g, '').length <= MAX_SEGMENT_DIGITS
    ) &&
    DESCRIPTIVE.test(trimmed)
  );
};

const isWordPlaceholder = (value: string): boolean => {
  const lower = value.toLowerCase();
  if (EXACT_PLACEHOLDERS.has(lower)) {
    return true;
  }
  const segments = lower.split(/[-_ ]+/).filter((segment) => segment !== '');
  return (
    segments.length >= MIN_PLACEHOLDER_SEGMENTS &&
    segments.every((segment) => /^[a-z]+$/.test(segment)) &&
    segments.some((segment) => PLACEHOLDER_WORDS.has(segment))
  );
};

/** a variable reference or expression rather than a literal: `$TOKEN`, `${token}`, `process.env.KEY`, `getToken()` */
const isExpression = (value: string): boolean =>
  /^\$\{.*\}$/.test(value) ||
  /^\$\(.*\)$/.test(value) ||
  /^\$[A-Za-z_]\w*$/.test(value) ||
  /^%[A-Za-z_]\w*%$/.test(value) ||
  /^[\w$.]+\(.*\)$/.test(value) ||
  (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(value) && REFERENCE_ROOTS.test(value));

/** a descriptive identifier such as `apiToken` or `MAPCOLONIES_TOKEN`: a name for a credential, not a credential */
const isCredentialName = (value: string): boolean =>
  value.length <= MAX_NAME_LENGTH && /^[A-Za-z_$][A-Za-z_$.-]*$/.test(value) && CREDENTIAL_WORD.test(value);

/** looks like generated key material rather than a word: has a digit, base64 punctuation, or is long */
const isTokenish = (value: string): boolean => /\d/.test(value) || value.length >= TOKEN_LENGTH || /[+/=~]/.test(value);

/** a count after a bare `token:` (`token: 3 failed tries`) */
const SHORT_NUMBER = /^\d{1,3}$/;

const isProse = (value: string): boolean => /^[a-z]{1,19}$/.test(value) || /^[A-Z][a-z]{1,18}$/.test(value);

/** `true` when the text is a JWT-shaped string. */
const looksLikeJwt = (value: string): boolean => /^eyJ[\w-]{5,}\.[\w-]{5,}/.test(value);

/**
 * Decide what a value found next to a credential name is. Order matters: a value that is already redacted or a placeholder must never
 * be removed again (idempotence), and anything doubtful that is not clearly a variable or prose is removed.
 */
const classifyValue = (raw: string, context: ClassifyContext): ValueClass => {
  const value = raw.trim();
  if (value === '' || value.includes(REDACTION_MARKER)) {
    return 'ignore';
  }
  if (looksLikeJwt(value)) {
    return 'secret';
  }
  const decoded = decode(value);
  if (isShapedPlaceholder(decoded)) {
    return 'placeholder';
  }
  if (isExpression(value) || NEUTRAL_WORDS.has(value.toLowerCase()) || value.toLowerCase() === 'bearer' || value.toLowerCase() === 'basic') {
    return 'ignore';
  }
  if (context.prose && isProse(value)) {
    return 'ignore';
  }
  const bareObjectValue = !context.quoted && !context.tight && context.objectContext;
  if (isWordPlaceholder(value)) {
    // `{ token: MAPCOLONIES_TOKEN }` names a variable the reader defines, it is not sent as it stands
    return bareObjectValue ? 'ignore' : 'placeholder';
  }
  if (isCredentialName(value)) {
    return context.quoted || context.tight ? 'placeholder' : 'ignore';
  }
  if (!context.quoted && !context.tight && context.weakKey && (!isTokenish(value) || SHORT_NUMBER.test(value))) {
    return 'ignore';
  }
  if (bareObjectValue && /^[A-Z][A-Z_]*$/.test(value)) {
    return 'ignore';
  }
  return 'secret';
};

export { classifyValue, isSchemeWord, looksLikeJwt, type ClassifyContext, type ValueClass };

import { redactCredentials } from '@src/redaction';

/** Format and control characters (zero-width spaces, joiners, bidi marks, soft hyphens): invisible, so they can hide a credential. */
const INVISIBLE = /\p{Cf}/gu;
/** A placeholder such as `<TOKEN>`, `{token}`, `{{ token }}` or `${TOKEN}`, which documents where a value goes. */
const PLACEHOLDER = /<[^<>\s]{1,64}>|\$?\{\{?\s*[^{}\s]{1,64}\s*\}?\}/g;
/** "api key" and "api-key" read as one word. */
const API_KEY = /\bapi[\s_-]+key\b/gi;
/** An unbroken run of letters and digits this long, with both, and several digits, looks like a key or a token rather than a word. */
const LONG_RUN = /[A-Za-z0-9]{16,}/g;
/** An identifier such as `maxHorizontalAccuracyCE90` has a digit or two; a key has more. */
const MIN_RUN_DIGITS = 4;
/** A word that says that what follows is a secret (`x-access-token` counts as `token`). */
const CREDENTIAL_WORD = /^(?:pass(?:word|wd|code)?|apikey|token|secret|credentials?)$/i;
/** How many words after a credential word may hold its value ("my api key is ..."). */
const VALUE_WINDOW = 5;
const MIN_VALUE_LENGTH = 8;

type CredentialFinding = 'redaction' | 'longMixedRun' | 'credentialWord';

function looksLikeKey(run: string): boolean {
  return /[A-Za-z]/.test(run) && (run.match(/\d/g) ?? []).length >= MIN_RUN_DIGITS;
}

function isCredentialWord(word: string): boolean {
  const last = word.split(/[-_.]/).pop() ?? '';
  return CREDENTIAL_WORD.test(word) || CREDENTIAL_WORD.test(last);
}

/** A word with letters and digits, or with letters of both cases and a symbol. A path or a URL is not one. */
function looksLikeSecretValue(word: string): boolean {
  const value = word.replace(/^[^A-Za-z0-9]+/, '').replace(/[.,;)\]'"`]+$/, '');
  if (value.length < MIN_VALUE_LENGTH || /[/()[\]<>]/.test(value)) {
    return false;
  }
  return (/[A-Za-z]/.test(value) && /\d/.test(value)) || (/[a-z]/.test(value) && /[A-Z]/.test(value) && /[!@#$%^&*+=~]/.test(value));
}

/**
 * The stricter credential check for the Worked examples file (MAPCO-12500). A reviewer edits the file, so a false positive costs a
 * rewrite, while a credential that passes is embedded and sent to the LLM as a "reviewed fix". It backs up the human review and does
 * not replace it. On top of the redaction library (tuned for pasted requests, not prose) it rejects, once invisible characters and
 * placeholders are removed:
 * - a run of 16 or more letters and digits with at least four digits (an API key, a token, a hash), and
 * - a credential word (password, api key, token, secret...) followed within a few words by a value that has letters and digits (or
 *   letters of both cases and a symbol).
 * Returns the kind of finding, never any of the text.
 */
function findCredential(text: string): CredentialFinding | undefined {
  const visible = text.replace(INVISIBLE, '');
  if (redactCredentials(visible).text !== visible) {
    return 'redaction';
  }
  const bare = visible.replace(PLACEHOLDER, ' ').replace(API_KEY, 'apikey');
  if ((bare.match(LONG_RUN) ?? []).some(looksLikeKey)) {
    return 'longMixedRun';
  }
  const words = bare.split(/[\s:=]+/).filter((word) => word !== '');
  for (const [index, word] of words.entries()) {
    if (isCredentialWord(word) && words.slice(index + 1, index + 1 + VALUE_WINDOW).some(looksLikeSecretValue)) {
      return 'credentialWord';
    }
  }
  return undefined;
}

export { findCredential };
export type { CredentialFinding };

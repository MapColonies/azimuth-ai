import { classifyValue, isSchemeWord, type ClassifyContext } from './classify';
import { REDACTION_MARKER, type RedactionKind, type RedactionResult } from './types';

/**
 * Every pattern below is anchored by a lookbehind that only lets it start at the beginning of a word, bounds its open-ended parts, or
 * (quoted values) always succeeds once it has started, so the work is linear in the input size and no pattern can backtrack badly.
 */

/** an opening quote in any of the forms the docs use: plain, backslash-escaped (JSON inside a string) or URL-encoded */
const QUOTE = String.raw`\\?["'\x60]|%22|%27`;
/** the start of a word, or the character after a percent escape (`%26token=...`) */
const WORD_START = String.raw`(?:(?<![\w$-])|(?<=%[0-9a-f]{2}))`;
/** a credential name: the key of a pair. The prefix is bounded so a long identifier cannot make the match quadratic. */
const KEY = String.raw`[\w$-]{0,64}?(?:token|api[-_]?key|apikey|secret|password|passwd)`;
/** `:=` is Go's and `=>` is PHP's and Ruby's */
const SEPARATOR = String.raw`:=|=>|:|=|%3a|%3d|%25(?:3a|3d)`;
/** padding around a separator: spaces, tabs and the non-breaking space that chat and rich-text pastes bring along */
const PAD = String.raw`[ \t\u00a0]*`;
/**
 * The longest run an open-ended value is matched for in one go. A kept match is scanned again from the start of its value, so an
 * unbounded run (`token=token=token=...`) would be read to the end of the input once per key. A longer credential is still removed
 * whole: `applyRule` continues over its rest with a sticky `tail` pattern, which only runs for a match that is being replaced.
 */
const RUN_CAP = 256;
const PLAIN_CHARS = String.raw`(?:(?!%(?:25)?(?:26|22|27|23|2c))[^\s"'\x60\\,;&#}\])(<>\[{])`;
const CRED_CHARS = String.raw`[^\s"'\x60\\,;<>()[\]{}]`;

/** a string prefix that sits before the opening quote: Python `f".."`, `b".."`, C# `@".."` */
const STRING_PREFIX = String.raw`[fbru@]{0,2}`;

/** the value after a key: quoted (up to the closing quote, which is left for the next match, or the end of the line), a placeholder shape, a shell expansion, a call, or a word */
const VALUE = String.raw`(?:(?<vp>${STRING_PREFIX})(?<vq>${QUOTE})(?<vc>[^\r\n]*?)(?=\k<vq>|[\r\n]|$)|(?<ph><[^>\r\n]{0,200}>|\{\{[^}\r\n]{0,200}\}\}|\{[\w .-]{1,80}\}|\[[\w .-]{1,80}\])|(?<sh>\$\{[^}\r\n]{0,200}\}|\$\([^)\r\n]{0,200}\))|(?<call>[\w$.]{1,100}\([^)\r\n]{0,200}\))|(?<plain>${PLAIN_CHARS}{1,${RUN_CAP}}))`;
const QUOTED_VALUE = String.raw`(?<vq>${QUOTE})(?<vc>[^\r\n]*?)(?=\k<vq>|[\r\n]|$)`;

const CRED = String.raw`(?:\$\{[^}\r\n]{0,200}\}|<[^>\r\n]{0,200}>|${CRED_CHARS}{1,${RUN_CAP}})`;
const PLAIN_TAIL = new RegExp(`${PLAIN_CHARS}*`, 'y');
const CRED_TAIL = new RegExp(`${CRED_CHARS}*`, 'y');
const OAUTH2_TAIL = /[^\s"']*/y;
const CURL_USER_TAIL = /[^\s'"]*/y;

const KEY_VALUE = new RegExp(
  // `\]?`: a bracket assignment (`headers['x-api-key'] = ...`)
  String.raw`(?<head>${WORD_START}(?<q>${QUOTE})?(?<key>${KEY})\k<q>\]?(?<pre>${PAD})(?<sep>${SEPARATOR})(?<post>${PAD}))${VALUE}`,
  'gim'
);
/** `setRequestHeader('x-api-key', 'value')`, `headers.append("x-api-key", "value")` */
const CALL_PAIR = new RegExp(
  String.raw`(?<head>\([ \t]*(?<q>["'\x60])(?<key>${KEY}|[\w$-]{0,32}?authorization)\k<q>[ \t]*,[ \t]*)${QUOTED_VALUE}`,
  'gim'
);
/** a token added to a URL by concatenation (`'?token=' + 'abc'`): the quote after the key closes the string and the value is the next literal */
const CONCAT_PAIR = new RegExp(
  String.raw`(?<head>${WORD_START}(?<key>${KEY})(?:=|%3d)(?:${QUOTE})[ \t]*\+[ \t]*${STRING_PREFIX})(?<vq>["'\x60])(?<vc>[^\r\n]*?)(?=\k<vq>|[\r\n]|$)`,
  'gim'
);
const AUTHORIZATION = new RegExp(
  String.raw`(?<head>${WORD_START}(?<q>${QUOTE})?[\w$-]{0,32}?authorization\k<q>[ \t]*(?::|=|%3a|%3d)${PAD}(?<hq>${QUOTE})?)(?<scheme>(?:bearer|basic|token|jwt|apikey|negotiate|ntlm|mac|hoba)[ \t]+)?(?<cred>${CRED})`,
  'gim'
);
const BARE_BEARER = new RegExp(String.raw`(?<head>(?<![\w$-])bearer[ \t]+)(?<cred>${CRED})`, 'gi');
const OAUTH2_BEARER = new RegExp(String.raw`(?<head>--oauth2-bearer(?:[ \t]+|=)["']?)(?<cred>[^\s"']{1,${RUN_CAP}})`, 'gi');
const USERINFO = new RegExp(
  String.raw`(?<head>(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{1,30}://[^\s:@/?#'"\x60<>\\]{1,128}:)(?=[^\s@/?#'"\x60\\]*@)(?<cred>[^\s@/?#'"\x60\\]+)`,
  'gi'
);
const CURL_USER = new RegExp(
  String.raw`(?<head>(?<![\w$-])(?:-[uU][ \t]*|(?:--user|--proxy-user)(?:[ \t]+|=))["']?[^\s:'"]{1,128}:)(?<cred>[^\s'"]{1,256})`,
  'g'
);
/** `{"name": "x-api-key", "value": "..."}`: a Postman header, a HAR entry, the key and the value in two fields */
const NAME_VALUE = new RegExp(
  String.raw`(?<head>(?<q1>${QUOTE})(?:key|name|header)\k<q1>[ \t]*:[ \t]*(?<q2>${QUOTE})(?<key>[\w$-]{0,32}?(?:token|api[-_]?key|apikey|secret|password|passwd|authorization))\k<q2>[ \t]*,[ \t\r\n]{0,64}(?<q3>${QUOTE})value\k<q3>[ \t]*:[ \t]*)${QUOTED_VALUE}`,
  'gi'
);
const JWT = /(?<![\w-])eyJ[\w-]{5,}\.[\w-]{5,}(?:\.[\w-]*)?/g;
const KNOWN_SECRET =
  /(?<![\w-])(?:sk-(?:(?:proj|or|ant|svcacct|admin)-[\w-]{20,}|(?=[\w-]{0,200}\d)(?=[\w-]{0,200}[A-Z])(?=[\w-]{0,200}[a-z])[\w-]{20,})|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[\w]{40,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})/g;

/** a value that starts with another credential name and a separator is a key being swallowed, not a value (`x-api-key: token=abc`) */
const STARTS_WITH_KEY = /^[?&#;]?(?<prefix>[\w$-]{0,20}?)(?:token|api[-_]?key|apikey|secret|password|passwd|authorization)(?::|=|%3a|%3d)/i;
const API_KEY_NAME = /(?:api[-_]?key|apikey)$/i;
/** names that carry a credential whatever the prefix; a bare `token` (or `my_token`) is the one that also shows up in prose */
const STRONG_NAME =
  /(?:api[-_]?key|apikey|secret|password|passwd)$|^(?:x[-_]token|(?:x[-_])?(?:auth|authentication|access|id|refresh|api|client|bearer|session|csrf|xsrf|user|service|app)[-_]?token)$/i;
const EQUALS = /^(?:=|%3d|%253d)$/i;
/** what a quote that closes a string literal is followed by: whitespace or an operator or delimiter, which a credential does not start with */
const ENDS_STRING = /^[\s+,);]/;
const OBJECT_OPENERS = /[{,]$/;
const LOOKBACK = 80;

type Groups = Record<string, string | undefined>;

/** how to finish a value that `RUN_CAP` cut short: the sticky pattern that reads the rest of the run, and the capture group that holds the capped run */
interface Tail {
  pattern: RegExp;
  group: string;
}

/** Decides about one match: the text to put in its place, or `undefined` to keep it and carry on scanning from the start of the value. */
type Handler = (match: RegExpExecArray, input: string) => string | undefined;

class Collector {
  public readonly counts = new Map<RedactionKind, number>();
  public readonly placeholders = new Set<string>();

  public removed(kind: RedactionKind): void {
    this.counts.set(kind, (this.counts.get(kind) ?? 0) + 1);
  }
}

/**
 * Replace the matches the handler wants replaced. When it keeps a match, scanning resumes right after the match's `head` (the key and
 * separator) so the value is read again: a value that is itself a key (`Authorization: Authorization: abc`) is then found on its own
 * instead of being swallowed. Every match consumes its head, so this always moves forward.
 */
const applyRule = (input: string, pattern: RegExp, handler: Handler, tail?: Tail): string => {
  pattern.lastIndex = 0;
  let output = '';
  let copied = 0;
  let match = pattern.exec(input);
  while (match !== null) {
    const replacement = handler(match, input);
    if (replacement === undefined) {
      pattern.lastIndex = match.index + Math.max((match.groups?.head ?? '').length, 1);
    } else {
      let end = match.index + match[0].length;
      if (tail !== undefined && (match.groups?.[tail.group]?.length ?? 0) >= RUN_CAP) {
        // the value was cut at RUN_CAP: a credential that is being removed goes whole
        tail.pattern.lastIndex = end;
        end += tail.pattern.exec(input)?.[0].length ?? 0;
        pattern.lastIndex = end;
      }
      output += input.slice(copied, match.index) + replacement;
      copied = end;
    }
    match = pattern.exec(input);
  }
  return copied === 0 ? input : output + input.slice(copied);
};

/** is the key inside an object literal (`{ 'x-api-key': VALUE }`) rather than at the start of a header or YAML line? */
const inObject = (input: string, offset: number, quotedKey: boolean): boolean => {
  if (quotedKey) {
    return true;
  }
  const before = input.slice(Math.max(0, offset - LOOKBACK), offset);
  const line = before.slice(before.lastIndexOf('\n') + 1).trimEnd();
  return OBJECT_OPENERS.test(line);
};

/** `true` when the value is a credential that has to go; placeholders are recorded and kept */
const decide = (collector: Collector, kind: RedactionKind, value: string, context: ClassifyContext): boolean => {
  // a key-like prefix with a digit in it (`Q9w8E7r6token=`) is the start of a credential that runs into the next key, not a name
  const innerKey = STARTS_WITH_KEY.exec(value);
  if (innerKey !== null && !/\d/.test(innerKey.groups?.prefix ?? '')) {
    return false;
  }
  switch (classifyValue(value, context)) {
    case 'secret':
      collector.removed(kind);
      return true;
    case 'placeholder':
      collector.placeholders.add(value.trim());
      return false;
    case 'ignore':
      return false;
  }
};

const SCHEME_SEPARATOR = '://';

/** a host named like a key, after a scheme and followed by its port (`api-token:8080/health`), is a URL, not a pair */
const isHostPort = (match: RegExpExecArray, input: string, { pre, post, sep, value }: Record<'pre' | 'post' | 'sep' | 'value', string>): boolean =>
  sep === ':' &&
  pre === '' &&
  post === '' &&
  input.slice(Math.max(0, match.index - SCHEME_SEPARATOR.length), match.index) === SCHEME_SEPARATOR &&
  /^\d{1,5}(?:[/?#]|$)/.test(value);

const keyValueHandler =
  (collector: Collector): Handler =>
  (match, input) => {
    const { head = '', q, key = '', pre = '', sep = '', post = '', vp = '', vq, vc = '', ph, sh, call, plain } = (match.groups ?? {}) as Groups;
    const quoted = vq !== undefined;
    const value = quoted ? vc : (ph ?? sh ?? call ?? plain ?? '');
    const tight = EQUALS.test(sep) && pre === '' && post === '';
    const kind: RedactionKind = API_KEY_NAME.test(key) ? 'api-key' : tight ? 'token-param' : 'token-field';
    if (isHostPort(match, input, { pre, post, sep, value })) {
      return undefined;
    }
    if (tight && quoted && ENDS_STRING.test(vc)) {
      // `'?token=' + VAR`: the quote closes the string literal that holds the key, so what follows it is code, not a value
      return undefined;
    }
    const objectContext = !tight && inObject(input, match.index, q !== undefined);
    const remove = decide(collector, kind, value, { quoted, tight, objectContext, weakKey: !STRONG_NAME.test(key), prose: false });
    if (!remove) {
      return undefined;
    }
    return quoted ? `${head}${vp}${vq}${REDACTION_MARKER}` : `${head}${REDACTION_MARKER}`;
  };

const concatPairHandler =
  (collector: Collector): Handler =>
  (match) => {
    const { head = '', key = '', vq = '', vc = '' } = (match.groups ?? {}) as Groups;
    const kind: RedactionKind = API_KEY_NAME.test(key) ? 'api-key' : 'token-param';
    const remove = decide(collector, kind, vc, { quoted: true, tight: true, objectContext: false, weakKey: false, prose: false });
    return remove ? `${head}${vq}${REDACTION_MARKER}` : undefined;
  };

/** a name and its value in two fields (Postman, HAR) or two call arguments (`setRequestHeader('Authorization', 'Basic ...')`) */
const nameValueHandler =
  (collector: Collector): Handler =>
  (match) => {
    const { head = '', key = '', vq = '', vc = '' } = (match.groups ?? {}) as Groups;
    const scheme = /^(?:bearer|basic|token)[ \t]+(?=\S)/i.exec(vc)?.[0] ?? '';
    const isAuthorization = /authorization$/i.test(key);
    const kind: RedactionKind = API_KEY_NAME.test(key) ? 'api-key' : isAuthorization ? 'authorization' : 'token-field';
    const remove = decide(collector, kind, vc.slice(scheme.length), {
      quoted: true,
      tight: false,
      objectContext: false,
      weakKey: false,
      prose: false,
    });
    return remove ? `${head}${vq}${scheme}${REDACTION_MARKER}` : undefined;
  };

const credentialHandler =
  (collector: Collector, kind: RedactionKind, prose: boolean): Handler =>
  (match) => {
    const { head = '', cred = '' } = (match.groups ?? {}) as Groups;
    const remove = decide(collector, kind, cred, { quoted: false, tight: !prose, objectContext: false, weakKey: false, prose });
    return remove ? `${head}${REDACTION_MARKER}` : undefined;
  };

const NOT_FOUND = -1;
/** the characters before a line break that tell a continued line: a backslash and perhaps a carriage return */
const CONTINUATION_CHARS = 2;
const CURL_WORD = /(?<![a-z])curl(?![a-z])/gi;
const MAX_CONTINUATION_LINES = 20;

/** the last element of the sorted list that is below `limit`, or -1 */
const lastBelow = (sorted: number[], limit: number): number => {
  let low = 0;
  let high = sorted.length - 1;
  let found = NOT_FOUND;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if ((sorted[middle] as number) < limit) {
      found = sorted[middle] as number;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
};

/**
 * `-u` and `-U` are curl's only in a curl command (`docker run -u 1000:1000` is not a credential); `--user` and `--proxy-user` are specific
 * enough. The command is the line of the flag plus the lines before it that end in a backslash. That is made of text the removal never
 * touches, so removing something cannot change the answer (idempotence). Answers "is this offset in a curl command?" in logarithmic time,
 * from the positions of the `curl` words and of the line breaks, which are read once per input.
 */
const curlCommandFinder = (input: string): ((offset: number) => boolean) => {
  const curls = [...input.matchAll(CURL_WORD)].map((found) => found.index);
  const breaks: number[] = [];
  for (let at = input.indexOf('\n'); at !== NOT_FOUND; at = input.indexOf('\n', at + 1)) {
    breaks.push(at);
  }
  return (offset) => {
    let end = offset;
    for (let lines = 0; lines <= MAX_CONTINUATION_LINES; lines++) {
      const lineBreak = lastBelow(breaks, end);
      if (lastBelow(curls, end) > lineBreak) {
        return true;
      }
      // the line before continues into this one only when it ends in a backslash
      if (lineBreak === NOT_FOUND || !/\\\r?$/.test(input.slice(Math.max(0, lineBreak - CONTINUATION_CHARS), lineBreak))) {
        return false;
      }
      end = lineBreak;
    }
    return false;
  };
};

const curlUserHandler = (collector: Collector): Handler => {
  const handler = credentialHandler(collector, 'basic-auth', false);
  let seen: string | undefined;
  let inCurlCommand: (offset: number) => boolean = () => false;
  return (match, input) => {
    if (/^-[uU]/.test(match.groups?.head ?? '')) {
      if (seen !== input) {
        seen = input;
        inCurlCommand = curlCommandFinder(input);
      }
      if (!inCurlCommand(match.index)) {
        return undefined;
      }
    }
    return handler(match, input);
  };
};

const authorizationHandler =
  (collector: Collector): Handler =>
  (match) => {
    const { head = '', hq, scheme, cred = '' } = (match.groups ?? {}) as Groups;
    if (scheme === undefined && isSchemeWord(cred)) {
      return undefined;
    }
    const kind: RedactionKind = scheme?.trim().toLowerCase() === 'bearer' ? 'bearer' : 'authorization';
    const remove = decide(collector, kind, cred, {
      quoted: hq !== undefined,
      tight: false,
      objectContext: false,
      weakKey: scheme === undefined,
      prose: false,
    });
    return remove ? `${head}${scheme ?? ''}${REDACTION_MARKER}` : undefined;
  };

const wholeHandler =
  (collector: Collector, kind: RedactionKind): Handler =>
  (match) => {
    if (match[0].includes(REDACTION_MARKER)) {
      return undefined;
    }
    collector.removed(kind);
    return REDACTION_MARKER;
  };

const QUOTED_VALUE_RULES = [CONCAT_PAIR, KEY_VALUE, CALL_PAIR, NAME_VALUE];

/**
 * Where the first quoted value that `redactCredentials` would read to the end of `text` starts, if one does: a value whose closing quote
 * has not come yet. A stream must not be redacted at that point, because the value may still turn out to be a placeholder.
 */
export const openQuotedValueStart = (text: string): number | undefined => {
  let first: number | undefined;
  for (const rule of QUOTED_VALUE_RULES) {
    for (const match of text.matchAll(rule)) {
      const { head = '', vq } = (match.groups ?? {}) as Groups;
      const start = match.index + head.length;
      if (vq !== undefined && !text.startsWith(vq, match.index + match[0].length) && (first === undefined || start < first)) {
        first = start;
      }
    }
  }
  return first;
};

/**
 * Remove the credentials from a piece of text and keep everything else, so a request stays readable and parseable:
 * `?token=<REDACTED>`, `-H 'x-api-key: <REDACTED>'`. Hostnames, IPs, ports, paths, ids and documented placeholders (`<TOKEN>`,
 * `YOUR_TOKEN`) are kept; placeholders are reported in `placeholderCredentials`. Pure and idempotent.
 *
 * Known limits (heuristic by design, so that hosts, ids and prose survive): a credential in prose (`my token is abc`), after a flag with a
 * space (`--token abc`), in an XML element (`<token>abc</token>`), in a plural or array key (`"tokens": ["abc"]`), on the line after its
 * key, or in a key and value pair written the other way round is not recognised. A host named like a credential and written with no
 * scheme (`secret:8080`) is read as a pair. `-a` and `--auth` of HTTPie (`http -a user:pass`) are not recognised. A letters-only value of under 20 characters after a bare `token:` is taken for prose.
 */
export const redactCredentials = (text: string): RedactionResult => {
  const collector = new Collector();
  // context free, whole-token rules first: removing them first keeps what is left stable for the rules that read the surroundings
  let result = applyRule(text, JWT, wholeHandler(collector, 'jwt'));
  result = applyRule(result, KNOWN_SECRET, wholeHandler(collector, 'known-secret'));
  result = applyRule(result, USERINFO, credentialHandler(collector, 'userinfo', false));
  result = applyRule(result, AUTHORIZATION, authorizationHandler(collector), { pattern: CRED_TAIL, group: 'cred' });
  result = applyRule(result, BARE_BEARER, credentialHandler(collector, 'bearer', true), { pattern: CRED_TAIL, group: 'cred' });
  result = applyRule(result, OAUTH2_BEARER, credentialHandler(collector, 'bearer', false), { pattern: OAUTH2_TAIL, group: 'cred' });
  result = applyRule(result, CURL_USER, curlUserHandler(collector), { pattern: CURL_USER_TAIL, group: 'cred' });
  result = applyRule(result, CONCAT_PAIR, concatPairHandler(collector));
  result = applyRule(result, KEY_VALUE, keyValueHandler(collector), { pattern: PLAIN_TAIL, group: 'plain' });
  result = applyRule(result, CALL_PAIR, nameValueHandler(collector));
  result = applyRule(result, NAME_VALUE, nameValueHandler(collector));

  const redactions = [...collector.counts.entries()].map(([kind, count]) => ({ kind, count })).sort((a, b) => a.kind.localeCompare(b.kind));
  return { text: result, redactions, placeholderCredentials: [...collector.placeholders] };
};

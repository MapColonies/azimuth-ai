/* eslint-disable @typescript-eslint/no-magic-numbers -- string scanning: character offsets and the -1 sentinel of indexOf */
/**
 * A small POSIX-shell-like tokenizer for pasted curl commands, and the quoting of the curl commands the engine suggests.
 * It understands single and double quotes, $'...' strings, backslash escapes and line continuations (`\`, `^` and a backtick before a newline),
 * and stops at the end of the logical line, at `|`, `;` and `&&`.
 */

interface TokenizeResult {
  tokens: string[];
  /** Index in the input just after the command. */
  end: number;
}

const ANSI_ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"' };

function isLineBreakAt(input: string, index: number): number {
  if (input.charAt(index) === '\n') {
    return 1;
  }
  if (input.charAt(index) === '\r' && input.charAt(index + 1) === '\n') {
    return 2;
  }
  return 0;
}

function tokenizeCommand(input: string, start: number): TokenizeResult {
  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let index = start;

  const flush = (): void => {
    if (hasToken) {
      tokens.push(current);
    }
    current = '';
    hasToken = false;
  };

  while (index < input.length) {
    const char = input.charAt(index);
    const next = input.charAt(index + 1);
    const breakAfter = isLineBreakAt(input, index + 1);

    if (char === '\\' && breakAfter > 0) {
      index += 1 + breakAfter; // line continuation
      flush();
    } else if ((char === '^' || char === '`') && breakAfter > 0 && !hasToken) {
      index += 1 + breakAfter; // Windows cmd / PowerShell continuation
    } else if (isLineBreakAt(input, index) > 0) {
      break;
    } else if (/\s/.test(char)) {
      flush();
      index += 1;
    } else if (char === '|' || char === ';' || (char === '&' && next === '&')) {
      break;
    } else if (char === "'") {
      hasToken = true;
      const end = input.indexOf("'", index + 1);
      current += input.slice(index + 1, end === -1 ? input.length : end);
      index = end === -1 ? input.length : end + 1;
    } else if (char === '$' && next === "'") {
      hasToken = true;
      index += 2;
      while (index < input.length && input.charAt(index) !== "'") {
        if (input.charAt(index) === '\\' && index + 1 < input.length) {
          const escaped = input.charAt(index + 1);
          current += ANSI_ESCAPES[escaped] ?? `\\${escaped}`;
          index += 2;
        } else {
          current += input.charAt(index);
          index += 1;
        }
      }
      index += 1;
    } else if (char === '"') {
      hasToken = true;
      index += 1;
      while (index < input.length && input.charAt(index) !== '"') {
        const inner = input.charAt(index);
        const after = input.charAt(index + 1);
        if (inner === '\\' && /["\\$`]/.test(after)) {
          current += after;
          index += 2;
        } else if (inner === '\\' && isLineBreakAt(input, index + 1) > 0) {
          index += 1 + isLineBreakAt(input, index + 1);
        } else {
          current += inner;
          index += 1;
        }
      }
      index += 1;
    } else if (char === '\\' && next !== '') {
      hasToken = true;
      current += next;
      index += 2;
    } else {
      hasToken = true;
      current += char;
      index += 1;
    }
  }
  flush();
  return { tokens, end: index };
}

function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

export { shellQuote, tokenizeCommand };
export type { TokenizeResult };

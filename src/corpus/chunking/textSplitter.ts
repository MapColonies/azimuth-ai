/** Counts tokens the way the embedding model does, so a chunk never exceeds what the model reads. */
interface TokenCounter {
  /** The number of tokens of `text`, without the model's special tokens ([CLS], [SEP]). */
  count: (text: string) => number;
}

// from the coarsest to the finest boundary; the empty separator splits between characters
const SEPARATORS = ['\n\n', '\n', '. ', ' ', ''];

/**
 * Splits `text` into consecutive pieces of at most `maxTokens` tokens each, preferring paragraph, then line, then sentence, then word
 * boundaries. Concatenating the pieces (with their separators) gives back the text.
 */
function splitToFit(text: string, maxTokens: number, counter: TokenCounter, separators: string[] = SEPARATORS): string[] {
  if (counter.count(text) <= maxTokens) {
    return [text];
  }
  const [separator, ...finer] = separators;
  if (separator === undefined) {
    // cannot happen: the empty separator splits down to single characters, which always fit
    return [text];
  }
  const parts = separator === '' ? Array.from(text) : text.split(separator).map((part, i, all) => (i < all.length - 1 ? part + separator : part));

  const pieces: string[] = [];
  let current = '';
  for (const part of parts) {
    if (counter.count(part) > maxTokens) {
      if (current !== '') {
        pieces.push(current);
        current = '';
      }
      pieces.push(...splitToFit(part, maxTokens, counter, finer));
      continue;
    }
    if (current !== '' && counter.count(current + part) > maxTokens) {
      pieces.push(current);
      current = '';
    }
    current += part;
  }
  if (current !== '') {
    pieces.push(current);
  }
  return pieces;
}

/** The longest end of `text` (cut at a word boundary) that has at most `maxTokens` tokens; empty when `maxTokens` is 0. */
function tailWithin(text: string, maxTokens: number, counter: TokenCounter): string {
  if (maxTokens <= 0) {
    return '';
  }
  const words = text.trim().split(/\s+/);
  let tail = '';
  for (let i = words.length - 1; i >= 0; i--) {
    const candidate = tail === '' ? (words[i] as string) : `${words[i]} ${tail}`;
    if (counter.count(candidate) > maxTokens) {
      break;
    }
    tail = candidate;
  }
  return tail;
}

export { splitToFit, tailWithin };
export type { TokenCounter };

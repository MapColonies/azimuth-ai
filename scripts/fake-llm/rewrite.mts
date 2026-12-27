/**
 * The fake LLM's answer to the engine's query rewrite request: a deterministic English search query, for Hebrew questions and
 * follow-ups. Plain Node, like server.mts.
 */
import { contentText, HEBREW_LETTERS, lastMessage } from './messages.mts';

/** Must appear in the system prompt of the engine's rewrite request (REWRITE_SYSTEM_PROMPT of src/answering/rewrite.ts; a unit test checks it). */
const FAKE_REWRITE_MARKER = 'search query rewriter';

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

export { FAKE_REWRITE_MARKER, fakeRewrite, isRewriteRequest };

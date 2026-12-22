const HEBREW_LETTERS = /[֐-׿]/;

/** The languages AzimuthAI answers in: the language of the question, Hebrew when it contains Hebrew letters. */
type ReplyLanguage = 'en' | 'he';

/** Whether a message is not English, detected by script: it contains Hebrew letters. */
function isNonEnglish(text: string): boolean {
  return HEBREW_LETTERS.test(text);
}

function replyLanguageOf(question: string): ReplyLanguage {
  return isNonEnglish(question) ? 'he' : 'en';
}

export { isNonEnglish, replyLanguageOf };
export type { ReplyLanguage };

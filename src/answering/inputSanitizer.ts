import type { RedactionResult } from '@src/redaction';

/**
 * The redaction seam: applied once to every incoming message, at the start of `AnswerService.answer`, before the text is stored, sent
 * to the LLM, logged or traced. The answering pipeline depends on this interface only (token `SERVICES.INPUT_SANITIZER`); the
 * registered implementation is the credential removal of `src/redaction/`.
 */
interface InputSanitizer {
  sanitize: (text: string) => RedactionResult;
}

export type { InputSanitizer };

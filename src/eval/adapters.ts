import type { AnswerService } from '@src/answering/answerService';
import { AnswerRequestError, type AnswerOutcome } from '@src/answering/events';
import type { HybridRetriever } from '@src/retrieval/hybridRetriever';
import type { Source } from '@src/retrieval/sources';
import type { AnswerOne, EvalMode } from './answerEval';
import { RANK_DEPTH, type RetrievalSearch } from './retrievalEval';
import { normalizePagePath } from './seedSet';

/** The harness search over one ingestion of the Corpus: the engine's real retriever, no LLM. */
function createRetrievalSearch(retriever: HybridRetriever, ingestionId: number): RetrievalSearch {
  return async (query, pathWeights, variant) => {
    const result = await retriever.retrieve(ingestionId, query, {
      topK: RANK_DEPTH,
      ...(pathWeights !== undefined ? { pathWeights } : {}),
      ...(variant?.workedExamples !== undefined ? { includeWorkedExamples: variant.workedExamples } : {}),
    });
    return { chunks: result.chunks.map((item) => item.chunk), bestSimilarity: result.bestSimilarity };
  };
}

/** The page path of a source URL (portal URL + path + optional #anchor). */
function pagePathOfSource(source: Source, portalUrl: string): string {
  return normalizePagePath(source.url, portalUrl);
}

interface AnswerOneOptions {
  portalUrl: string;
  promptVersion: string;
  corpusVersion?: string;
  mode: EvalMode;
  /** Removes credentials from the Seed set question before it is stored in the answer record and the grading sheet (spec §5 retention). */
  sanitize?: (text: string) => string;
  now?: () => Date;
}

/** Runs one Seed set question through the real `AnswerService` and collects the contract events into a record. */
function createAnswerOne(service: AnswerService, options: AnswerOneOptions): AnswerOne {
  return async (item) => {
    const sources: Source[] = [];
    let answer = '';
    let citations: Source[] = [];
    let outcome: AnswerOutcome | 'error' = 'error';
    let errorCode: string | undefined;

    try {
      for await (const event of service.answer({ message: item.question })) {
        if (event.event === 'sources') {
          sources.push(...event.data.sources);
        } else if (event.event === 'text') {
          answer += event.data.delta;
        } else if (event.event === 'done') {
          outcome = event.data.outcome;
          citations = event.data.citations;
        } else {
          errorCode = event.data.code;
        }
      }
    } catch (error) {
      errorCode = error instanceof AnswerRequestError ? error.code : 'internal';
    }

    const retrievedPages = [...new Set(sources.map((source) => pagePathOfSource(source, options.portalUrl)))];
    const expected = new Set(item.expectedPages);
    return {
      id: item.id,
      kind: item.kind,
      language: item.language,
      question: options.sanitize !== undefined ? options.sanitize(item.question) : item.question,
      answer,
      outcome,
      ...(errorCode !== undefined ? { errorCode } : {}),
      citations,
      retrievedPages,
      expectedPages: item.expectedPages,
      answerPoints: item.answerPoints,
      expectedPageRetrieved: retrievedPages.some((page) => expected.has(page)),
      promptVersion: options.promptVersion,
      ...(options.corpusVersion !== undefined ? { corpusVersion: options.corpusVersion } : {}),
      mode: options.mode,
      answeredAt: (options.now?.() ?? new Date()).toISOString(),
    };
  };
}

export { createRetrievalSearch, createAnswerOne, pagePathOfSource };
export type { AnswerOneOptions };

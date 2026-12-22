import { randomUUID } from 'node:crypto';
import type { Logger } from '@map-colonies/js-logger';
import { inject, injectable } from 'tsyringe';
import { SERVICES } from '@common/constants';
import { describeError } from '@common/safeError';
import type { ConfigType } from '@common/config';
import type { AppMetrics } from '@common/metrics';
import { CorpusRepository, type ActiveIngestion } from '@src/corpus/corpusRepository';
import { ConversationRepository, WIDGET_OWNER, type ConversationTurn } from '@src/conversations/conversationRepository';
import { LlmUnavailableError, type ChatModel } from '@src/llm/chatModel';
import { AnswerGuard } from '@src/limits/answerGuard';
import { QaLogRepository, type QaLogOutcome } from '@src/qaLog/qaLogRepository';
import { HybridRetriever, type RetrievalResult } from '@src/retrieval/hybridRetriever';
import { groupIntoSources, toPublicSource, type Source, type SourceWithPassages } from '@src/retrieval/sources';
import type { CheckResult } from '@src/requestCheck';
import { AnswerTextFilter, type AnswerVerdict } from './answerTextFilter';
import { AnswerRequestError, type AnswerEvent } from './events';
import { handoffMessage, notCoveredMessage, refusedMessage } from './fixedReplies';
import { isNonEnglish, replyLanguageOf } from './language';
import type { InputSanitizer } from './inputSanitizer';
import { createOutputGuardPolicy, OutputGuard, type OutputGuardCounts, type OutputGuardPolicy } from './outputGuard';
import {
  explanationOf,
  formatRequestCheck,
  sourceIdOfRef,
  suggestedRequestOf,
  unsupportedLine,
  type SourceIdOf,
  type SuggestedRequest,
} from './pastedRequest';
import { PastedRequestService, type PastedRequest } from './pastedRequestService';
import { buildAnswerMessages, PROMPT_VERSION } from './prompt';
import { QueryRewriter, REWRITE_PROMPT_VERSION } from './rewrite';

const MS_PER_SECOND = 1000;
const MS_PER_HOUR = 3_600_000;
const SIMILARITY_LOG_DECIMALS = 4;

interface AnswerRequest {
  message: string;
  /** The conversation to continue, as issued by an earlier answer; a new one is issued when absent. */
  conversationId?: string;
  /**
   * The id of the new conversation, when the adapter already issued one on the server (A2A: the `contextId` the SDK generates for a
   * message without one). Only used when `conversationId` is absent; a random id otherwise.
   */
  newConversationId?: string;
  /**
   * Who the conversation belongs to: a new one is stored with it, and a given `conversationId` of another owner is unknown. Defaults
   * to the widget's; an adapter with its own clients (A2A) passes one owner per client.
   */
  owner?: string;
}

interface AnswerOptions {
  /** Aborts the LLM call, e.g. when the client disconnects. */
  signal?: AbortSignal;
}

/** What gets logged about an answer: ids, sizes, counts and timings, never question or answer text. */
interface AnswerLog {
  conversationId: string;
  messageId: string;
  questionChars: number;
  /** credentials removed from the question: how many, and of which kinds (never the values) */
  redactedCredentials: number;
  redactionKinds: Record<string, number>;
  placeholderCredentials: number;
  corpusVersion?: string;
  /** earlier turns of the conversation that the answer prompt carries */
  historyTurns: number;
  /** whether the search used a rewritten query, was left as the message ('skipped'), or fell back after a failed rewrite */
  rewrite: 'done' | 'skipped' | 'failed';
  searchQueryChars?: number;
  rewriteMs?: number;
  sources?: number;
  bestSimilarity?: number;
  retrievalMs?: number;
  model?: string;
  firstTokenMs?: number;
  /** tokens of the answer call */
  promptTokens?: number;
  completionTokens?: number;
  /** tokens of the rewrite call, when there was one */
  rewritePromptTokens?: number;
  rewriteCompletionTokens?: number;
  /** tokens of every LLM call of the question (rewrite and answer), as reported by the provider */
  totalTokens?: number;
  answerChars?: number;
  citations?: number;
  /** what the output guard changed in the answer: counts only */
  outputGuard?: OutputGuardCounts;
  /** what the check of a pasted request found: counts, kinds and spec ids, never the request or what it quotes */
  requestCheck?: {
    status: CheckResult['status'];
    specId?: string;
    problems: number;
    problemTypes: Record<string, number>;
    forcedSources: number;
    suggestion: 'checked' | 'not_checked' | 'none';
  };
}

/** One question on its way through the answer steps: what `finish` logs and stores. */
interface Turn {
  conversationId: string;
  messageId: string;
  question: string;
  history: ConversationTurn[];
  askedAt: Date;
  startedAt: number;
  log: AnswerLog;
  /** the answer as shown to the user, for the grading log */
  shown: string;
  /** what the search used, when it was not the message itself */
  rewrittenQuery?: string;
}

interface AnswerSources {
  withPassages: SourceWithPassages[];
  /** what the client is sent and the model may cite, numbered as in `withPassages` */
  citable: Source[];
  checkIdOf: SourceIdOf;
}

interface StreamedAnswer {
  filter: AnswerTextFilter;
  outputGuard: OutputGuard;
  answerChars: number;
}

/**
 * Answers one question as a stream of contract events, independent of the transport:
 * limits → sanitize → conversation → (check of a pasted request) → (rewrite) → search → prompt → LLM stream → citations and outcome (answered, or a fixed message for a
 * not covered, refused or hand-off verdict of the model), and a redacted entry in the grading log
 * (`qa_log`) for every one. The rewrite is one optional LLM call that turns a follow-up or a Hebrew message into a self-contained
 * English search query; it only feeds the search, the answer prompt always carries the message itself.
 * Failures that prevent answering at all (no corpus yet, an unknown or expired conversation) throw an `AnswerRequestError` before the
 * first event.
 */
@injectable()
class AnswerService {
  private readonly outputPolicy: OutputGuardPolicy;

  public constructor(
    @inject(SERVICES.LOGGER) private readonly logger: Logger,
    @inject(SERVICES.CONFIG) private readonly config: ConfigType,
    @inject(SERVICES.INPUT_SANITIZER) private readonly sanitizer: InputSanitizer,
    @inject(SERVICES.CHAT_MODEL) private readonly chatModel: ChatModel,
    @inject(SERVICES.APP_METRICS) private readonly metrics: AppMetrics,
    @inject(CorpusRepository) private readonly corpus: CorpusRepository,
    @inject(QaLogRepository) private readonly qaLog: QaLogRepository,
    @inject(HybridRetriever) private readonly retriever: HybridRetriever,
    @inject(ConversationRepository) private readonly conversations: ConversationRepository,
    @inject(QueryRewriter) private readonly rewriter: QueryRewriter,
    @inject(PastedRequestService) private readonly pastedRequests: PastedRequestService,
    @inject(AnswerGuard) private readonly guard: AnswerGuard
  ) {
    this.outputPolicy = createOutputGuardPolicy({ portalUrl: config.get('services.portal.url'), ...config.get('services.outputGuard') });
  }

  /**
   * The limits (question size, daily budget, concurrency) are applied here, the one entry of every adapter, before anything else.
   * A request that was admitted holds a concurrency slot until its stream ends, however it ends.
   * @throws AnswerRequestError before the first event
   */
  public async *answer(request: AnswerRequest, options: AnswerOptions = {}): AsyncGenerator<AnswerEvent> {
    const admission = await this.guard.admit(request.message);
    try {
      yield* this.run(request, options);
    } finally {
      admission.release();
    }
  }

  private async *run(request: AnswerRequest, options: AnswerOptions): AsyncGenerator<AnswerEvent> {
    const askedAt = new Date();
    const startedAt = performance.now();
    // the one place incoming text enters: nothing below (storage, the LLM, logs, traces) sees the raw message
    const { text: question, redactions, placeholderCredentials } = this.sanitizer.sanitize(request.message);
    const messageId = randomUUID();

    const active = await this.corpus.getActive();
    if (active === null) {
      throw new AnswerRequestError('not_ready', 'the documentation corpus is not ingested yet, try again in a minute');
    }
    if (!this.retriever.matchesEmbedding(active)) {
      throw new AnswerRequestError('not_ready', 'the documentation is being indexed again, try again in a minute');
    }

    // a given id must be a live conversation (this also counts as its activity); otherwise the server issues one
    const { conversationId, history } = await this.openConversation(
      request.conversationId,
      askedAt,
      request.newConversationId,
      request.owner ?? WIDGET_OWNER
    );
    const turn: Turn = {
      conversationId,
      messageId,
      question,
      history,
      askedAt,
      startedAt,
      shown: '',
      log: {
        conversationId,
        messageId,
        questionChars: question.length,
        redactedCredentials: redactions.reduce((total, { count }) => total + count, 0),
        redactionKinds: Object.fromEntries(redactions.map(({ kind, count }) => [kind, count])),
        placeholderCredentials: placeholderCredentials.length,
        historyTurns: history.length,
        rewrite: 'skipped',
      },
    };

    // a pasted request is checked against the specs of the active Corpus, on the redacted message: the rewrite below only feeds the search
    const pasted = await this.pastedRequests.inspect(question, active);
    if (pasted?.result.status === 'unsupported' && pasted.result.unsupported !== undefined) {
      // XML bodies and fetch or axios code: declined by the server, without a search or an LLM call
      turn.log.corpusVersion = active.corpusVersion;
      turn.log.requestCheck = summarizeCheck(pasted, 0, undefined);
      const reply = unsupportedLine(pasted.result.unsupported, replyLanguageOf(question));
      yield* this.replyNotCovered(turn, reply, `unsupported request (${pasted.result.unsupported.reason})`);
      return;
    }

    const rewrite = await this.rewriteQuery(turn, options.signal);
    if (rewrite === undefined) {
      return;
    }
    const retrieval = await this.search(turn, active, rewrite.searchQuery);

    // a checked request is on topic by itself: the pages its findings point at count as relevant even when the search found little
    // (a message that only mentions 401 or "Unauthorized" is not: it has to be relevant by its own search)
    const forced = pasted?.forced ?? [];
    const checkedByItself = pasted?.onTopic === true && forced.length > 0;
    const relevant = retrieval.bestSimilarity >= this.config.get('services.retrieval.relevanceFloor');

    // the LLM is down and the search on the raw message found nothing: a Hebrew message never scores against the English index, so this
    // is the LLM trouble and not a gap in the docs (the answer call would fail the same way)
    if (rewrite.llmUnavailable && !relevant && !checkedByItself) {
      yield* this.replyLlmUnavailable(turn);
      return;
    }

    // nothing relevant enough: answer not_covered without spending an LLM call
    if (!relevant && !checkedByItself) {
      turn.log.sources = 0;
      yield* this.replyNotCovered(turn, notCoveredMessage(replyLanguageOf(question)), 'below relevance floor');
      return;
    }

    const sources = this.answerSources(turn, pasted, retrieval, relevant);
    yield { event: 'sources', data: { conversationId, messageId, sources: sources.citable } };

    const streamed = yield* this.streamAnswer(turn, pasted, sources, options.signal);
    if (streamed === undefined) {
      return;
    }
    yield* this.completeAnswer(turn, pasted, sources, streamed);
  }

  /** A fixed not_covered reply, with no sources and no LLM call. */
  private async *replyNotCovered(turn: Turn, reply: string, reason: string): AsyncGenerator<AnswerEvent> {
    const { conversationId, messageId } = turn;
    yield { event: 'sources', data: { conversationId, messageId, sources: [] } };
    turn.shown = reply;
    yield { event: 'text', data: { delta: reply } };
    await this.finish(turn, 'not_covered', { reason });
    yield { event: 'done', data: { conversationId, messageId, citations: [], outcome: 'not_covered' } };
  }

  private async *replyLlmUnavailable(turn: Turn): AsyncGenerator<AnswerEvent> {
    const { conversationId, messageId } = turn;
    turn.log.sources = 0;
    const code = 'llm_unavailable';
    this.logger.error({ msg: 'answering failed', conversationId, messageId, code, reason: 'the rewrite failed and nothing relevant was found' });
    yield { event: 'sources', data: { conversationId, messageId, sources: [] } };
    await this.finish(turn, 'error', { code });
    yield { event: 'error', data: { code, message: 'the language model is unavailable, try again later' } };
  }

  /**
   * The query to search. A follow-up or a Hebrew message is not searchable as it is: one LLM call makes it a self-contained English
   * query. `llmUnavailable` is set when the rewrite failed because the LLM is down: the search then runs on the raw message, which says
   * nothing about relevance. Returns undefined when the client left during the rewrite; the turn is then finished as aborted.
   */
  private async rewriteQuery(turn: Turn, signal: AbortSignal | undefined): Promise<{ searchQuery: string; llmUnavailable: boolean } | undefined> {
    const { question, history, log } = turn;
    let searchQuery = question;
    let llmUnavailable = false;
    if (history.length > 0 || isNonEnglish(question)) {
      const rewriteStartedAt = performance.now();
      try {
        const rewrite = await this.rewriter.rewrite(question, history, signal);
        log.rewriteMs = Math.round(performance.now() - rewriteStartedAt);
        this.recordUsage(log, 'rewrite', rewrite);
        // the model sees redacted text only, but it is the one text that did not come from the sanitizer: pass it through again
        const query = this.sanitizer.sanitize(rewrite.query).text;
        if (query !== '') {
          searchQuery = query;
          log.rewrite = 'done';
        } else {
          log.rewrite = 'failed';
          searchQuery = fallbackQuery(question, history);
        }
      } catch (error) {
        if (signal?.aborted === true) {
          await this.finish(turn, 'aborted', { reason: 'client disconnected during the rewrite' });
          return undefined;
        }
        // the search can still go on with the message, and a failing answer call reports the LLM trouble itself
        this.logger.warn({
          msg: 'query rewrite failed, searching the message',
          conversationId: turn.conversationId,
          messageId: turn.messageId,
          err: describeError(error),
        });
        log.rewrite = 'failed';
        llmUnavailable = error instanceof LlmUnavailableError;
        searchQuery = fallbackQuery(question, history);
      }
      if (signal?.aborted === true) {
        await this.finish(turn, 'aborted', { reason: 'client disconnected during the rewrite' });
        return undefined;
      }
      turn.rewrittenQuery = searchQuery;
    }
    log.searchQueryChars = searchQuery.length;
    return { searchQuery, llmUnavailable };
  }

  private async search(turn: Turn, active: ActiveIngestion, searchQuery: string): Promise<RetrievalResult> {
    const retrievalStartedAt = performance.now();
    let searched = active;
    let retrieval = await this.retriever.retrieve(searched.id, searchQuery);
    if (retrieval.chunks.length === 0) {
      // a new corpus version may have been activated, and the old one deleted, since getActive: search the new one
      const current = await this.corpus.getActive();
      if (current !== null && current.id !== searched.id && this.retriever.matchesEmbedding(current)) {
        searched = current;
        retrieval = await this.retriever.retrieve(searched.id, searchQuery);
      }
    }
    turn.log.corpusVersion = searched.corpusVersion;
    turn.log.retrievalMs = Math.round(performance.now() - retrievalStartedAt);
    turn.log.bestSimilarity = Number(retrieval.bestSimilarity.toFixed(SIMILARITY_LOG_DECIMALS));
    return retrieval;
  }

  private answerSources(turn: Turn, pasted: PastedRequest | undefined, retrieval: RetrievalResult, relevant: boolean): AnswerSources {
    const forced = pasted?.forced ?? [];
    // the pages of a pasted request's findings come first (they are what the answer explains), then the search results
    const withPassages: SourceWithPassages[] =
      forced.length === 0
        ? retrieval.sources
        : groupIntoSources(
            uniqueChunks([...forced, ...(relevant ? retrieval.chunks.map(({ chunk }) => chunk) : [])]),
            this.config.get('services.portal.url')
          );
    const citable = withPassages.map(toPublicSource);
    turn.log.sources = citable.length;
    if (pasted !== undefined) {
      turn.log.requestCheck = summarizeCheck(pasted, forced.length, suggestedRequestOf(pasted.result)?.suggested);
    }
    return { withPassages, citable, checkIdOf: (ref) => sourceIdOfRef(ref, withPassages) };
  }

  /**
   * Streams the LLM answer through the citation filter and the output guard. Returns undefined when the turn already ended (the client
   * left, or the LLM call failed and an error event was sent).
   */
  private async *streamAnswer(
    turn: Turn,
    pasted: PastedRequest | undefined,
    sources: AnswerSources,
    signal: AbortSignal | undefined
  ): AsyncGenerator<AnswerEvent, StreamedAnswer | undefined> {
    const { question, history, log } = turn;
    const filter = new AnswerTextFilter(new Set(sources.citable.map((source) => source.id)));
    // chained after the filter, so the stream, the grading log, the history and A2A all get the guarded text
    const outputGuard = new OutputGuard(this.outputPolicy, { question, sources: sources.withPassages });
    log.outputGuard = outputGuard.counts;
    const llmStartedAt = performance.now();
    let answerChars = 0;
    try {
      for await (const event of this.chatModel.stream(
        buildAnswerMessages(
          question,
          sources.withPassages,
          history,
          pasted !== undefined ? formatRequestCheck(pasted.result, sources.checkIdOf) : undefined
        ),
        { signal }
      )) {
        if (event.type === 'start') {
          log.model = event.model;
          log.firstTokenMs = Math.round(performance.now() - llmStartedAt);
          this.metrics.firstTokenLatency.observe(log.firstTokenMs / MS_PER_SECOND);
        } else if (event.type === 'usage') {
          this.recordUsage(log, 'answer', event);
        } else {
          const delta = outputGuard.push(filter.push(event.text));
          answerChars += delta.length;
          if (delta !== '') {
            turn.shown += delta;
            yield { event: 'text', data: { delta } };
          }
        }
      }
    } catch (error) {
      if (signal?.aborted === true) {
        await this.finish(turn, 'aborted', { reason: 'client disconnected', answerChars });
        return undefined;
      }
      const code = error instanceof LlmUnavailableError ? 'llm_unavailable' : 'internal';
      // the error is described without its message: an LLM provider's error can quote the prompt
      this.logger.error({ msg: 'answering failed', conversationId: turn.conversationId, messageId: turn.messageId, code, err: describeError(error) });
      await this.finish(turn, 'error', { code });
      yield {
        event: 'error',
        data: { code, message: code === 'llm_unavailable' ? 'the language model is unavailable, try again later' : 'internal error' },
      };
      return undefined;
    }
    // a chat model that ends quietly on abort: the answer is cut off, never report it as answered
    if (signal?.aborted === true) {
      await this.finish(turn, 'aborted', { reason: 'client disconnected', answerChars });
      return undefined;
    }

    const rest = outputGuard.end(filter.end());
    answerChars += rest.length;
    // text held back by the guard was part of what the user reads, also before a sentinel that came after it
    if (rest !== '') {
      turn.shown += rest;
      yield { event: 'text', data: { delta: rest } };
    }
    return { filter, outputGuard, answerChars };
  }

  /** After the stream: the fixed reply of a sentinel, or the server's explanation of a checked request, the suggestion and citations. */
  private async *completeAnswer(
    turn: Turn,
    pasted: PastedRequest | undefined,
    sources: AnswerSources,
    { filter, outputGuard, answerChars }: StreamedAnswer
  ): AsyncGenerator<AnswerEvent> {
    const { conversationId, messageId, question, log } = turn;
    const verdict = outputGuard.verdict ?? filter.verdict;
    // problems the check found are explained even when the model gave no answer (a sentinel, or nothing): a hand-off and an answer
    // stopped by the guard still win
    const explainByServer =
      pasted?.onTopic === true && pasted.result.problems.length > 0 && filter.verdict !== 'handoff' && outputGuard.verdict === undefined;
    if (verdict !== undefined && !explainByServer) {
      // the model gave no answer: a sentinel opening the answer has shown nothing before, so the fixed message is the one text event; one
      // after a short lead-in (nothing cited) follows what the user already read, and the logged answer is what the user saw
      const outcome = verdict;
      const reply = this.fixedReply(outcome, question);
      const delta = turn.shown.trim() === '' ? reply : `\n\n${reply}`;
      turn.shown = turn.shown.trim() === '' ? reply : turn.shown + delta;
      yield { event: 'text', data: { delta } };
      await this.finish(turn, outcome, { reason: `model said ${outcome}` });
      yield { event: 'done', data: { conversationId, messageId, citations: [], outcome } };
      return;
    }
    const byId = new Map(sources.citable.map((source) => [source.id, source]));
    let citedIds = verdict === undefined ? filter.citedIds : [];
    if (pasted !== undefined && explainByServer && (verdict !== undefined || turn.shown.trim() === '')) {
      const explanation = explanationOf(pasted.result, sources.checkIdOf, replyLanguageOf(question));
      const delta = turn.shown.trim() === '' ? explanation : `\n\n${explanation}`;
      turn.shown += delta;
      citedIds = [...new Set([...citedIds, ...[...explanation.matchAll(/\[(\d+)\]/g)].map((match) => Number(match[1]))])];
      yield { event: 'text', data: { delta } };
    }

    // the Suggested request is owned by the server: the model was told not to write one, and the one shown passed the request check
    const suggestion = pasted !== undefined ? this.allowedSuggestion(pasted.result) : undefined;
    if (suggestion !== undefined) {
      const delta = `${turn.shown.trim() === '' ? '' : '\n\n'}${suggestion.markdown}`;
      turn.shown += delta;
      yield { event: 'text', data: { delta } };
    }

    const citations = citedIds.map((id) => byId.get(id)).filter((source): source is Source => source !== undefined);
    log.answerChars = answerChars;
    log.citations = citations.length;
    await this.finish(turn, 'answered', {}, citations);
    yield {
      event: 'done',
      data: {
        conversationId,
        messageId,
        citations,
        outcome: 'answered',
        ...(suggestion !== undefined ? { suggestedRequest: suggestion.suggested } : {}),
      },
    };
  }

  /** Metrics, the `question handled` log line, the grading log entry and the conversation history of a turn that ended. */
  private async finish(turn: Turn, outcome: QaLogOutcome, extra: Record<string, unknown> = {}, citations: Source[] = []): Promise<void> {
    const { conversationId, messageId, question, log } = turn;
    const durationSeconds = (performance.now() - turn.startedAt) / MS_PER_SECOND;
    this.metrics.questions.inc({ outcome });
    this.metrics.answerDuration.observe({ outcome }, durationSeconds);
    this.logger.info({
      msg: 'question handled',
      outcome,
      promptVersion: PROMPT_VERSION,
      ...log,
      ...extra,
      durationMs: Math.round(durationSeconds * MS_PER_SECOND),
    });
    // before the terminal event, so a client that leaves right after it cannot lose the entry; a failing log never fails the answer
    try {
      await this.qaLog.insert({
        conversationId,
        messageId,
        question,
        answer: turn.shown,
        outcome,
        citations,
        corpusVersion: log.corpusVersion,
        promptVersion: PROMPT_VERSION,
        searchQuery: turn.rewrittenQuery,
        rewritePromptVersion: turn.rewrittenQuery !== undefined ? REWRITE_PROMPT_VERSION : undefined,
        model: log.model,
        askedAt: turn.askedAt,
        finishedAt: new Date(),
      });
    } catch (error) {
      this.logger.error({ msg: 'qa log write failed', conversationId, messageId, err: describeError(error) });
    }
    // a finished turn becomes history; a failed or cut off one does not (the conversation was marked active when it began)
    if (outcome !== 'error' && outcome !== 'aborted') {
      try {
        await this.conversations.appendTurn(conversationId, messageId, { question, answer: turn.shown }, new Date());
      } catch (error) {
        this.logger.error({ msg: 'conversation write failed', conversationId, messageId, err: describeError(error) });
      }
    }
  }

  /**
   * The suggested request to append, if any. It comes from the request check, which only returns one that passed the same check;
   * as a last guard against a credential that reached it, one that the credential removal would change is dropped.
   */
  private allowedSuggestion(result: CheckResult): { suggested: SuggestedRequest; markdown: string } | undefined {
    const suggestion = suggestedRequestOf(result);
    if (suggestion !== undefined && this.sanitizer.sanitize(suggestion.suggested.code).redactions.length > 0) {
      this.logger.error({ msg: 'suggested request dropped: it held a credential' });
      return undefined;
    }
    return suggestion;
  }

  /**
   * The fixed message of an outcome without an answer. Hand-offs name the contact of `services.handoff`; refusals and hand-offs are
   * written in the language of the question.
   */
  private fixedReply(verdict: AnswerVerdict, question: string): string {
    switch (verdict) {
      case 'not_covered':
        return notCoveredMessage(replyLanguageOf(question));
      case 'refused':
        return refusedMessage(replyLanguageOf(question));
      case 'handoff':
        return handoffMessage(this.config.get('services.handoff'), replyLanguageOf(question));
    }
  }

  /**
   * Resumes the conversation `id` and returns its latest turns, or starts a new one (as `newId`, or a random id) when there is no id.
   * @throws AnswerRequestError `conversation_not_found` for an unknown or expired id, before any event
   */
  private async openConversation(
    id: string | undefined,
    now: Date,
    newId: string | undefined,
    owner: string
  ): Promise<{ conversationId: string; history: ConversationTurn[] }> {
    if (id === undefined) {
      const conversationId = newId ?? randomUUID();
      await this.conversations.create(conversationId, now, owner);
      return { conversationId, history: [] };
    }
    const ttlMs = this.config.get('services.conversations.ttlHours') * MS_PER_HOUR;
    if (!(await this.conversations.resume(id, ttlMs, now, owner))) {
      throw new AnswerRequestError('conversation_not_found', 'the conversation is unknown or has expired, start a new one');
    }
    return { conversationId: id, history: await this.conversations.recentTurns(id, this.config.get('services.conversations.historyTurns')) };
  }

  /**
   * The one place the token usage of every LLM call of a question (the rewrite and the answer) goes through: Prometheus, and the
   * `question handled` log line. The daily budget counts the same calls one level down, in `BudgetedChatModel`, so no caller can
   * skip it.
   */
  private recordUsage(log: AnswerLog, call: 'rewrite' | 'answer', usage: { model?: string; promptTokens: number; completionTokens: number }): void {
    if (call === 'rewrite') {
      log.rewritePromptTokens = usage.promptTokens;
      log.rewriteCompletionTokens = usage.completionTokens;
    } else {
      log.promptTokens = usage.promptTokens;
      log.completionTokens = usage.completionTokens;
    }
    log.totalTokens = (log.totalTokens ?? 0) + usage.promptTokens + usage.completionTokens;
    const model = usage.model ?? 'unknown';
    this.metrics.llmTokens.inc({ model, type: 'prompt' }, usage.promptTokens);
    this.metrics.llmTokens.inc({ model, type: 'completion' }, usage.completionTokens);
  }
}

/** The chunks without repeats (the pages of a finding may also be search results), the first of each kept. */
function uniqueChunks<T extends { id: number }>(chunks: readonly T[]): T[] {
  return [...new Map(chunks.map((chunk) => [chunk.id, chunk])).values()];
}

function summarizeCheck(
  pasted: PastedRequest,
  forcedSources: number,
  suggested: SuggestedRequest | undefined
): NonNullable<AnswerLog['requestCheck']> {
  const problemTypes: Record<string, number> = {};
  for (const { type } of pasted.result.problems) {
    problemTypes[type] = (problemTypes[type] ?? 0) + 1;
  }
  return {
    status: pasted.result.status,
    ...(pasted.result.spec !== undefined ? { specId: pasted.result.spec.id } : {}),
    problems: pasted.result.problems.length,
    problemTypes,
    forcedSources,
    suggestion: suggested === undefined ? 'none' : suggested.checked ? 'checked' : 'not_checked',
  };
}

/** What to search when the rewrite failed: the message, with the previous question of a follow-up in front of it. */
function fallbackQuery(question: string, history: readonly ConversationTurn[]): string {
  const previous = history[history.length - 1]?.question;
  return previous !== undefined ? `${previous} ${question}` : question;
}

export { AnswerService };
export type { AnswerRequest, AnswerOptions };

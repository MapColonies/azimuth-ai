import { Counter, Gauge, Histogram, type Registry } from 'prom-client';

/** The engine's own Prometheus metrics, registered on the service registry (exposed at /metrics). Labels never carry user text. */
export class AppMetrics {
  public readonly questions: Counter<'outcome'>;
  public readonly llmTokens: Counter<'model' | 'type'>;
  public readonly answerDuration: Histogram<'outcome'>;
  public readonly firstTokenLatency: Histogram;
  public readonly ingestions: Counter<'result'>;
  public readonly corpusChunks: Gauge;

  public constructor(registry: Registry) {
    const registers = [registry];
    this.questions = new Counter({
      name: 'azimuth_questions_total',
      help: 'Questions handled, by outcome (answered, not_covered, refused, handoff, error, aborted)',
      labelNames: ['outcome'],
      registers,
    });
    this.llmTokens = new Counter({
      name: 'azimuth_llm_tokens_total',
      help: 'LLM tokens used, by model and type (prompt, completion)',
      labelNames: ['model', 'type'],
      registers,
    });
    this.answerDuration = new Histogram({
      name: 'azimuth_answer_duration_seconds',
      help: 'Time from receiving a question to the terminal event, by outcome',
      labelNames: ['outcome'],
      // eslint-disable-next-line @typescript-eslint/no-magic-numbers -- seconds
      buckets: [0.1, 0.5, 1, 2, 5, 10, 20, 40, 60, 120],
      registers,
    });
    this.firstTokenLatency = new Histogram({
      name: 'azimuth_llm_first_token_seconds',
      help: 'Time from sending the LLM request to its first token',
      // eslint-disable-next-line @typescript-eslint/no-magic-numbers -- seconds
      buckets: [0.25, 0.5, 1, 2, 5, 10, 20, 40, 60],
      registers,
    });
    this.ingestions = new Counter({
      name: 'azimuth_corpus_ingestions_total',
      help: 'Corpus ingestion runs, by result (ingested, unchanged, locked, failed)',
      labelNames: ['result'],
      registers,
    });
    this.corpusChunks = new Gauge({ name: 'azimuth_corpus_chunks', help: 'Chunks of the active corpus', registers });
  }
}

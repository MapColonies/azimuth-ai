import { describe, it, expect } from 'vitest';
import { BudgetedChatModel, estimateTokens } from '@src/budget/budgetedChatModel';
import { nextUtcMidnight, utcDay, type LlmUsage, type UsageRecorder } from '@src/budget/budgetService';
import type { ChatModel, ChatModelEvent } from '@src/llm/chatModel';

function recorder(failing = false): UsageRecorder & { usages: LlmUsage[] } {
  const usages: LlmUsage[] = [];
  return {
    usages,
    record: async (usage) => {
      if (failing) {
        return Promise.reject(new Error('db down'));
      }
      usages.push(usage);
      return Promise.resolve();
    },
  };
}

function modelOf(events: ChatModelEvent[], failure?: Error): ChatModel {
  return {
    async *stream(): AsyncGenerator<ChatModelEvent> {
      await Promise.resolve();
      for (const event of events) {
        yield event;
      }
      if (failure) {
        throw failure;
      }
    },
  };
}

async function drain(stream: AsyncIterable<ChatModelEvent>): Promise<ChatModelEvent[]> {
  const out: ChatModelEvent[] = [];
  for await (const event of stream) {
    out.push(event);
  }
  return out;
}

const MESSAGES = [{ role: 'user' as const, content: 'x'.repeat(400) }];
const START: ChatModelEvent = { type: 'start', model: 'm' };

describe('BudgetedChatModel', () => {
  it('should pass every event through and record the usage the provider reports', async () => {
    const usage: ChatModelEvent = { type: 'usage', model: 'm', promptTokens: 120, completionTokens: 30 };
    const events = [START, { type: 'delta' as const, text: 'hi' }, usage];
    const rec = recorder();

    await expect(drain(new BudgetedChatModel(modelOf(events), rec).stream(MESSAGES))).resolves.toEqual(events);
    expect(rec.usages).toEqual([{ promptTokens: 120, completionTokens: 30, estimated: false }]);
  });

  it('should also record the usage of a fallback attempt that was billed but sent no text', async () => {
    const empty: ChatModelEvent = { type: 'usage', model: 'reasoning', promptTokens: 80, completionTokens: 512 };
    const usage: ChatModelEvent = { type: 'usage', model: 'm', promptTokens: 120, completionTokens: 30 };
    const rec = recorder();

    await drain(new BudgetedChatModel(modelOf([empty, START, { type: 'delta', text: 'hi' }, usage]), rec).stream(MESSAGES));

    expect(rec.usages).toEqual([
      { promptTokens: 80, completionTokens: 512, estimated: false },
      { promptTokens: 120, completionTokens: 30, estimated: false },
    ]);
  });

  it('should still estimate the answer when only an earlier, empty attempt reported usage', async () => {
    const empty: ChatModelEvent = { type: 'usage', model: 'reasoning', promptTokens: 80, completionTokens: 512 };
    const rec = recorder();

    await drain(new BudgetedChatModel(modelOf([empty, START, { type: 'delta', text: 'y'.repeat(40) }]), rec).stream(MESSAGES));

    expect(rec.usages).toEqual([
      { promptTokens: 80, completionTokens: 512, estimated: false },
      { promptTokens: 100, completionTokens: 10, estimated: true },
    ]);
  });

  it('should count a call that started but reported no usage from an estimate of the text sizes', async () => {
    const rec = recorder();
    const model = new BudgetedChatModel(modelOf([START, { type: 'delta', text: 'y'.repeat(40) }]), rec);

    await drain(model.stream(MESSAGES));

    expect(rec.usages).toEqual([{ promptTokens: 100, completionTokens: 10, estimated: true }]);
  });

  it('should count an answer the consumer abandoned mid-stream', async () => {
    const rec = recorder();
    const model = new BudgetedChatModel(modelOf([START, { type: 'delta', text: 'yyyy' }, { type: 'delta', text: 'zzzz' }]), rec);

    for await (const event of model.stream(MESSAGES)) {
      if (event.type === 'delta') {
        break;
      }
    }

    expect(rec.usages).toEqual([{ promptTokens: 100, completionTokens: 1, estimated: true }]);
  });

  it('should count a call that fails after its first token, and rethrow the failure', async () => {
    const rec = recorder();
    const model = new BudgetedChatModel(modelOf([START, { type: 'delta', text: 'yyyy' }], new Error('cut')), rec);

    await expect(drain(model.stream(MESSAGES))).rejects.toThrow('cut');
    expect(rec.usages).toHaveLength(1);
  });

  it('should count nothing for a call that produced nothing', async () => {
    const rec = recorder();

    await expect(drain(new BudgetedChatModel(modelOf([], new Error('all models failed')), rec).stream(MESSAGES))).rejects.toThrow();
    expect(rec.usages).toEqual([]);
  });

  it('should not fail the answer when recording fails', async () => {
    const events = [START, { type: 'delta' as const, text: 'hi' }, { type: 'usage' as const, model: 'm', promptTokens: 1, completionTokens: 1 }];

    await expect(drain(new BudgetedChatModel(modelOf(events), recorder(true)).stream(MESSAGES))).resolves.toEqual(events);
  });

  it('should estimate four characters per token, rounded up', () => {
    expect(estimateTokens(0)).toBe(0);
    expect(estimateTokens(1)).toBe(1);
    expect(estimateTokens(9)).toBe(3);
  });
});

describe('UTC day helpers', () => {
  it('should name the UTC day, whatever the local time zone', () => {
    expect(utcDay(new Date('2026-03-01T23:59:59.999Z'))).toBe('2026-03-01');
    expect(utcDay(new Date('2026-03-02T00:00:00.000Z'))).toBe('2026-03-02');
  });

  it('should find the next UTC midnight, across month and year ends', () => {
    expect(nextUtcMidnight(new Date('2026-03-01T13:00:00Z')).toISOString()).toBe('2026-03-02T00:00:00.000Z');
    expect(nextUtcMidnight(new Date('2026-02-28T23:59:59Z')).toISOString()).toBe('2026-03-01T00:00:00.000Z');
    expect(nextUtcMidnight(new Date('2026-12-31T00:00:00Z')).toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });
});

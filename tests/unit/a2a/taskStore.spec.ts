import { describe, it, expect } from 'vitest';
import { Role, TaskState, type Message, type Task } from '@a2a-js/sdk';
import { ServerCallContext, type User } from '@a2a-js/sdk/server';
import { A2aTaskStore } from '@src/a2a/taskStore';
import { redactCredentials } from '@src/redaction';

const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJlLXNpZ25hdHVyZQ';

function contextOf(userName: string): ServerCallContext {
  const user: User = { isAuthenticated: true, userName };
  return new ServerCallContext({ user });
}

function message(role: Role, parts: Message['parts'], metadata?: Record<string, unknown>): Message {
  return { messageId: 'm', contextId: 'c', taskId: 't', role, parts, metadata, extensions: [], referenceTaskIds: [] };
}

function task(id: string, history: Message[] = []): Task {
  return {
    id,
    contextId: 'c',
    status: { state: TaskState.TASK_STATE_COMPLETED, message: undefined, timestamp: '2026-10-29T10:00:00Z' },
    artifacts: [],
    history,
    metadata: undefined,
  };
}

function clock(start = 0): { now: () => number; advance: (ms: number) => void } {
  let time = start;
  return { now: () => time, advance: (ms) => (time += ms) };
}

describe('A2aTaskStore', () => {
  const redact = (text: string): string => redactCredentials(text).text;

  it('should keep only redacted text parts of the incoming messages, without the client metadata', async () => {
    const store = new A2aTaskStore({ redact, ttlMs: 60_000, maxTasks: 10 });
    const context = contextOf('key-a');
    const userMessage = message(
      Role.ROLE_USER,
      [
        {
          content: { $case: 'text', value: `Why 401? Authorization: Bearer ${TOKEN}` },
          metadata: { secret: TOKEN },
          filename: '',
          mediaType: 'text/plain',
        },
        { content: { $case: 'data', value: { token: TOKEN } }, metadata: undefined, filename: '', mediaType: 'application/json' },
      ],
      { note: TOKEN }
    );

    await store.save(task('t', [userMessage]), context);
    const stored = await store.load('t', context);

    expect(JSON.stringify(stored)).not.toContain(TOKEN);
    expect(stored?.history[0]?.parts).toHaveLength(1);
    expect(stored?.history[0]?.parts[0]?.content).toEqual({ $case: 'text', value: expect.stringContaining('<REDACTED>') as string });
    expect(stored?.history[0]?.metadata).toBeUndefined();
  });

  it("should keep the engine's own status message and its metadata", async () => {
    const store = new A2aTaskStore({ redact, ttlMs: 60_000, maxTasks: 10 });
    const failed = task('t');
    failed.status = {
      state: TaskState.TASK_STATE_FAILED,
      message: message(
        Role.ROLE_AGENT,
        [{ content: { $case: 'text', value: 'budget used up' }, metadata: undefined, filename: '', mediaType: 'text/plain' }],
        { code: 'budget_exhausted' }
      ),
      timestamp: undefined,
    };

    await store.save(failed, contextOf('key-a'));

    expect((await store.load('t', contextOf('key-a')))?.status?.message?.metadata).toEqual({ code: 'budget_exhausted' });
  });

  it('should show each client only its own tasks', async () => {
    const store = new A2aTaskStore({ redact, ttlMs: 60_000, maxTasks: 10 });
    await store.save(task('t'), contextOf('key-a'));

    await expect(store.load('t', contextOf('key-b'))).resolves.toBeUndefined();
    expect(
      (
        await store.list(
          { tenant: '', contextId: '', status: TaskState.TASK_STATE_UNSPECIFIED, pageToken: '', statusTimestampAfter: undefined },
          contextOf('key-b')
        )
      ).tasks
    ).toEqual([]);
    expect(
      (
        await store.list(
          { tenant: '', contextId: 'c', status: TaskState.TASK_STATE_UNSPECIFIED, pageToken: '', statusTimestampAfter: undefined },
          contextOf('key-a')
        )
      ).tasks.map(({ id }) => id)
    ).toEqual(['t']);
  });

  it('should drop a task ttl after its last update', async () => {
    const time = clock();
    const store = new A2aTaskStore({ redact, ttlMs: 60_000, maxTasks: 10, now: time.now });
    const context = contextOf('key-a');
    await store.save(task('old'), context);
    time.advance(30_000);
    await store.save(task('newer'), context);
    time.advance(30_000);

    await expect(store.load('old', context)).resolves.toBeUndefined();
    await expect(store.load('newer', context)).resolves.toBeDefined();
  });

  it('should drop the least recently updated tasks beyond maxTasks', async () => {
    const store = new A2aTaskStore({ redact, ttlMs: 60_000, maxTasks: 2 });
    const context = contextOf('key-a');
    await store.save(task('a'), context);
    await store.save(task('b'), context);
    // updating a moves it behind b
    await store.save(task('a'), context);
    await store.save(task('c'), context);

    await expect(store.load('b', context)).resolves.toBeUndefined();
    await expect(store.load('a', context)).resolves.toBeDefined();
    await expect(store.load('c', context)).resolves.toBeDefined();
  });

  it('should hand out copies', async () => {
    const store = new A2aTaskStore({ redact, ttlMs: 60_000, maxTasks: 2 });
    const context = contextOf('key-a');
    await store.save(task('a'), context);
    const loaded = await store.load('a', context);
    loaded?.artifacts.push({ artifactId: 'x', name: '', description: '', parts: [], metadata: undefined, extensions: [] });

    expect((await store.load('a', context))?.artifacts).toEqual([]);
  });
});

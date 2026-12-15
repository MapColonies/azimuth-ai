import { Role, type ListTasksRequest, type ListTasksResponse, type Message, type Task } from '@a2a-js/sdk';
import { InMemoryTaskStore, resolveUserScope, type ServerCallContext, type TaskStore } from '@a2a-js/sdk/server';

interface StoredTask {
  task: Task;
  savedAt: number;
}

interface A2aTaskStoreOptions {
  /** Removes credentials from a text (the engine's credential removal). */
  redact: (text: string) => string;
  /** A task is dropped this long after its last update. */
  ttlMs: number;
  /** The most tasks kept; the least recently updated ones are dropped first. */
  maxTasks: number;
  now?: () => number;
}

/**
 * The tasks of the A2A endpoint, in memory (per replica) and bounded: by age (`ttlMs` after the last update) and by count. Each client
 * (API key) sees only its own tasks.
 *
 * The SDK keeps the incoming messages in the task history; what is stored here never holds them as they came: only their text parts
 * are kept, with credentials removed (the same removal the answer pipeline applies), so `GetTask` never hands a credential back.
 * Conversations themselves live in Postgres (`contextId` = conversation id), not here.
 */
class A2aTaskStore implements TaskStore {
  /** In the order of the last save: the first entries are the least recently updated. */
  private readonly tasks = new Map<string, StoredTask>();
  private readonly now: () => number;

  public constructor(private readonly options: A2aTaskStoreOptions) {
    this.now = options.now ?? Date.now;
  }

  public async save(task: Task, context: ServerCallContext): Promise<void> {
    const key = keyOf(task.id, context);
    this.tasks.delete(key);
    this.tasks.set(key, { task: this.redacted(task), savedAt: this.now() });
    this.evict();
    return Promise.resolve();
  }

  public async load(taskId: string, context: ServerCallContext): Promise<Task | undefined> {
    this.evict();
    const stored = this.tasks.get(keyOf(taskId, context));
    return Promise.resolve(stored !== undefined ? structuredClone(stored.task) : undefined);
  }

  /** Lists the client's tasks with the SDK's own filtering and paging. */
  public async list(params: ListTasksRequest, context: ServerCallContext): Promise<ListTasksResponse> {
    this.evict();
    const owner = `${resolveUserScope(context)}\n`;
    const view = new InMemoryTaskStore();
    for (const [key, { task }] of this.tasks) {
      if (key.startsWith(owner)) {
        await view.save(task, context);
      }
    }
    return view.list(params, context);
  }

  private evict(): void {
    const oldest = this.now() - this.options.ttlMs;
    for (const [key, { savedAt }] of this.tasks) {
      if (this.tasks.size <= this.options.maxTasks && savedAt > oldest) {
        break;
      }
      this.tasks.delete(key);
    }
  }

  private redacted(task: Task): Task {
    const copy = structuredClone(task);
    // typed as always present, but a task the SDK built from a bare event may come without one
    copy.history = ((copy.history as Message[] | undefined) ?? []).map((message) => this.redactedMessage(message));
    if (copy.status?.message !== undefined) {
      copy.status.message = this.redactedMessage(copy.status.message);
    }
    return copy;
  }

  /** The text parts of a message with credentials removed; other parts are not kept. */
  private redactedMessage(message: Message): Message {
    return {
      ...message,
      // the engine's own messages keep their metadata (e.g. the code of a failure), a client's does not
      metadata: message.role === Role.ROLE_AGENT ? message.metadata : undefined,
      parts: message.parts.flatMap((part) =>
        part.content?.$case === 'text'
          ? [{ ...part, metadata: undefined, content: { $case: 'text', value: this.options.redact(part.content.value) } }]
          : []
      ),
    };
  }
}

function keyOf(taskId: string, context: ServerCallContext): string {
  return `${resolveUserScope(context)}\n${taskId}`;
}

export { A2aTaskStore };

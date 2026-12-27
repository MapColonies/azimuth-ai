/** An error described without its message: error messages can quote the text that caused them (a rejected row, a provider's moderation excerpt). */
interface SafeError {
  name: string;
  /** a Postgres or Node error code, when the error has one */
  code?: string;
  /** an HTTP status of a failed upstream call, when the error has one */
  status?: number;
  /** the stack frames only, without the message line */
  frames: string[];
  cause?: SafeError;
}

const MAX_FRAMES = 8;
const MAX_CAUSE_DEPTH = 3;

function describeError(error: unknown, depth = 0): SafeError {
  if (!(error instanceof Error)) {
    return { name: typeof error, frames: [] };
  }
  const { code, status } = error as { code?: unknown; status?: unknown };
  const described: SafeError = {
    name: error.name,
    frames: (error.stack ?? '')
      .split('\n')
      .filter((line) => line.trimStart().startsWith('at '))
      .slice(0, MAX_FRAMES),
  };
  if (typeof code === 'string') {
    described.code = code;
  }
  if (typeof status === 'number') {
    described.status = status;
  }
  if (error.cause !== undefined && depth < MAX_CAUSE_DEPTH) {
    described.cause = describeError(error.cause, depth + 1);
  }
  return described;
}

export { describeError };
export type { SafeError };

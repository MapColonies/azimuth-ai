import type { ErrorRequestHandler } from 'express';
import type { Logger } from '@map-colonies/js-logger';
import httpStatus from 'http-status-codes';
import { inject, injectable } from 'tsyringe';
import type { TypedRequestHandlers } from '@openapi';
import { SERVICES } from '@common/constants';
import { describeError } from '@common/safeError';
import type { ConfigType } from '@common/config';
import { redactCredentials } from '@src/redaction';
import { AnswerService } from '@src/answering/answerService';
import { AnswerRequestError, type AnswerEvent, type AnswerRequestErrorCode } from '@src/answering/events';
import { SseWriter } from './sseWriter';

type ChatErrorCode = AnswerRequestErrorCode | 'invalid_request' | 'internal';

const STATUS_BY_CODE: Record<AnswerRequestErrorCode, number> = {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- contract error codes
  not_ready: httpStatus.SERVICE_UNAVAILABLE,
  // eslint-disable-next-line @typescript-eslint/naming-convention
  conversation_not_found: httpStatus.NOT_FOUND,
  // eslint-disable-next-line @typescript-eslint/naming-convention
  question_too_long: httpStatus.REQUEST_TOO_LONG,
  // eslint-disable-next-line @typescript-eslint/naming-convention
  rate_limited: httpStatus.TOO_MANY_REQUESTS,
  // eslint-disable-next-line @typescript-eslint/naming-convention
  budget_exhausted: httpStatus.TOO_MANY_REQUESTS,
};

function errorBody(code: ChatErrorCode, message: string): { code: ChatErrorCode; message: string } {
  return { code, message };
}

/** The SSE adapter of the answer stream: JSON errors before the stream, then one SSE event per answer event. */
@injectable()
export class ChatController {
  public constructor(
    @inject(SERVICES.LOGGER) private readonly logger: Logger,
    @inject(SERVICES.CONFIG) private readonly config: ConfigType,
    @inject(AnswerService) private readonly answerService: AnswerService
  ) {}

  public postChat: TypedRequestHandlers['postChat'] = async (req, res) => {
    const disconnect = new AbortController();
    // the response closes either after we end it or because the client went away; only the latter aborts the LLM call
    res.on('close', () => {
      if (!res.writableFinished) {
        disconnect.abort();
      }
    });

    const stream = this.answerService.answer({ message: req.body.message, conversationId: req.body.conversationId }, { signal: disconnect.signal });

    // the first event decides between a JSON error and a stream
    let first: IteratorResult<AnswerEvent>;
    try {
      first = await stream.next();
    } catch (error) {
      if (error instanceof AnswerRequestError) {
        if (error.retryAfterSeconds !== undefined) {
          res.setHeader('Retry-After', String(error.retryAfterSeconds));
        }
        return res.status(STATUS_BY_CODE[error.code]).json(errorBody(error.code, error.message));
      }
      // described without its message: an error message can quote the question
      this.logger.error({ msg: 'chat request failed before streaming', err: describeError(error) });
      return res.status(httpStatus.INTERNAL_SERVER_ERROR).json(errorBody('internal', 'internal error'));
    }

    const sse = new SseWriter(res, this.config.get('services.chat.heartbeatMs'));
    sse.open();
    try {
      if (first.done !== true) {
        sse.send(first.value.event, first.value.data);
        for await (const event of stream) {
          sse.send(event.event, event.data);
        }
      }
    } catch (error) {
      this.logger.error({ msg: 'chat stream failed', err: describeError(error) });
      if (!disconnect.signal.aborted) {
        sse.send('error', { code: 'internal', message: 'internal error' });
      }
    } finally {
      sse.close();
    }
  };
}

/**
 * Reports request validation failures of the chat endpoint in the contract's shape (`{ code, message }`): 400 `invalid_request`, or
 * 413 `question_too_long` for a body over the payload limit. Other errors go on to the generic error handler.
 */
export const chatErrorHandler: ErrorRequestHandler = (error: { status?: number; statusCode?: number; message?: string }, req, res, next) => {
  const status = error.status ?? error.statusCode;
  if (res.headersSent || status === undefined || status < httpStatus.BAD_REQUEST || status >= httpStatus.INTERNAL_SERVER_ERROR) {
    next(error);
    return;
  }
  if (status === httpStatus.REQUEST_TOO_LONG) {
    res.status(status).json(errorBody('question_too_long', 'the request body is too large'));
    return;
  }
  if (status === httpStatus.METHOD_NOT_ALLOWED || status === httpStatus.NOT_FOUND) {
    next(error);
    return;
  }
  // a malformed body: the parser's message quotes the start of the body, which is the user's text
  const message = (error as { type?: string }).type === 'entity.parse.failed' ? 'the request body is not valid JSON' : error.message;
  res.status(httpStatus.BAD_REQUEST).json(errorBody('invalid_request', redactCredentials(message ?? 'invalid request').text));
};

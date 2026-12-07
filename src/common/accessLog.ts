import type { IncomingMessage, ServerResponse } from 'node:http';
import { describeError } from './safeError';

/** The log object hooks of the access log middleware (pino-http `customSuccessObject` and `customErrorObject`). */
interface AccessLogOptions {
  customSuccessObject: (req: IncomingMessage, res: ServerResponse, val: object) => object;
  customErrorObject: (req: IncomingMessage, res: ServerResponse, err: Error, val: object) => object;
}

// header names that can carry a credential; the library's own list only covers the standard ones
const SENSITIVE_HEADER = /token|key|secret|auth|cookie|password|passwd|credential|session/i;

/**
 * What the access log records about a request. It never logs a body (it does not read one), and unlike the library's default it logs
 * only the path of the URL (not its query string, where a credential may sit) and skips every header that can carry a credential.
 */
function requestAttributes(req: IncomingMessage & { id?: unknown; originalUrl?: string }, res: ServerResponse): Record<string, unknown> {
  const attributes: Record<string, unknown> = {
    'http.request.method': req.method,
    'http.response.status_code': res.statusCode,
    'http.request.id': req.id,
    // originalUrl: by the time the response ends, routers have cut their mount path off `url`
    'url.path': (req.originalUrl ?? req.url ?? '').split('?')[0],
  };
  for (const [name, value] of Object.entries(req.headers)) {
    if (!SENSITIVE_HEADER.test(name)) {
      attributes[`http.request.header.${name}`] = value;
    }
  }
  for (const [name, value] of Object.entries(res.getHeaders())) {
    if (!SENSITIVE_HEADER.test(name)) {
      attributes[`http.response.header.${name}`] = value;
    }
  }
  return attributes;
}

const accessLogOptions: AccessLogOptions = {
  customSuccessObject: (req, res, val) => ({ ...val, ...requestAttributes(req, res) }),
  customErrorObject: (req, res, err, val) => {
    const described = describeError(err);
    return {
      ...val,
      ...requestAttributes(req, res),
      'exception.type': described.name,
      // the stack frames only: an error message can quote the request
      'exception.stacktrace': described.frames.join('\n'),
    };
  },
};

export { accessLogOptions, requestAttributes };

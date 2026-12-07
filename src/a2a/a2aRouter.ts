import { Router, type ErrorRequestHandler, type RequestHandler } from 'express';
import httpStatus from 'http-status-codes';
import type { Logger } from '@map-colonies/js-logger';
import { readPackageJsonSync } from '@map-colonies/read-pkg';
import type { FactoryFunction } from 'tsyringe';
import { A2A_VERSION_HEADER, AgentCard } from '@a2a-js/sdk';
import { A2A_ERROR_DOMAIN, ERROR_INFO_TYPE } from '@a2a-js/sdk/errors';
import { DefaultExecutionEventBusManager, DefaultRequestHandler } from '@a2a-js/sdk/server';
import { agentCardHandler, jsonRpcHandler } from '@a2a-js/sdk/server/express';
import { legacyAgentCardRouter } from '@a2a-js/sdk/compat/v0_3/server/express';
import { SERVICES } from '@common/constants';
import type { ConfigType } from '@common/config';
import { AnswerService } from '@src/answering/answerService';
import type { InputSanitizer } from '@src/answering/inputSanitizer';
import { A2A_JSON_RPC_PATH, AGENT_CARD_PATH, buildAgentCard } from './agentCard';
import { AnswerExecutor } from './answerExecutor';
import { apiKeyAuth, apiKeyUser } from './apiKeyAuth';
import { withCallFacts } from './requestHandler';
import { A2aTaskStore } from './taskStore';

const MS_PER_MINUTE = 60_000;
// JSON-RPC 2.0 error codes
const INVALID_REQUEST = -32600;
const INTERNAL_ERROR = -32603;
// the A2A error code of an unsupported protocol version
const VERSION_NOT_SUPPORTED = -32009;

/**
 * Answers a call that asks for an A2A version the Agent Card does not list with the A2A error, before the SDK does: the SDK answers
 * the same way but also writes a stack trace to stdout through `console.error`, which bypasses the logger and its JSON format.
 * No header (a 0.3 client) is the SDK's own business.
 */
function versionGuard(supportedVersions: ReadonlySet<string>): RequestHandler {
  return (req, res, next) => {
    const requested = req.header(A2A_VERSION_HEADER);
    if (requested === undefined || requested.trim() === '' || supportedVersions.has(requested)) {
      next();
      return;
    }
    res.status(httpStatus.OK).json({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: VERSION_NOT_SUPPORTED,
        message: `The requested A2A protocol version is not supported. Supported versions: ${[...supportedVersions].join(', ')}`,
        data: [{ '@type': ERROR_INFO_TYPE, reason: 'VERSION_NOT_SUPPORTED', domain: A2A_ERROR_DOMAIN }],
      },
    });
  };
}

/**
 * Errors the SDK's JSON-RPC router passes on (its own body parser's: a body over its 100 kB limit, an unreadable body) as JSON-RPC
 * errors, never with the error's message, which can quote the body.
 */
const jsonRpcErrorHandler: ErrorRequestHandler = (error: { status?: number; type?: string }, _req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  const tooLarge = error.type === 'entity.too.large';
  const status = tooLarge ? httpStatus.REQUEST_TOO_LONG : (error.status ?? httpStatus.INTERNAL_SERVER_ERROR);
  res.status(status).json({
    jsonrpc: '2.0',
    id: null,
    error: tooLarge
      ? { code: INVALID_REQUEST, message: 'the request body is too large' }
      : { code: status < httpStatus.INTERNAL_SERVER_ERROR ? INVALID_REQUEST : INTERNAL_ERROR, message: 'invalid request' },
  });
};

/**
 * The A2A endpoint for an Orchestrator (MAPCO-12505): the public Agent Card at `/.well-known/agent-card.json`, and JSON-RPC at `/a2a`
 * behind the API key check, both on the official SDK (`@a2a-js/sdk`) with its v0.3 compatibility layer on. An empty router when
 * `services.a2a.enabled` is off. It parses its own JSON bodies, so it is mounted before the app's body parser and validator.
 */
const a2aRouterFactory: FactoryFunction<Router> = (dependencyContainer) => {
  const router = Router();
  const config = dependencyContainer.resolve<ConfigType>(SERVICES.CONFIG);
  const a2a = config.get('services.a2a');
  if (!a2a.enabled) {
    return router;
  }
  const logger = dependencyContainer.resolve<Logger>(SERVICES.LOGGER);
  const sanitizer = dependencyContainer.resolve<InputSanitizer>(SERVICES.INPUT_SANITIZER);
  if (a2a.apiKeys.length === 0) {
    logger.warn({ msg: 'the A2A endpoint is enabled without any API key: every call is refused with 401' });
  }

  const agentCard = buildAgentCard({
    publicUrl: a2a.publicUrl,
    apiKeyHeader: a2a.apiKeyHeader,
    portalUrl: config.get('services.portal.url'),
    version: readPackageJsonSync().version ?? '0.0.0',
  });
  const taskStore = new A2aTaskStore({
    redact: (text): string => sanitizer.sanitize(text).text,
    ttlMs: a2a.taskTtlMinutes * MS_PER_MINUTE,
    maxTasks: a2a.maxTasks,
  });
  const executor = new AnswerExecutor(dependencyContainer.resolve(AnswerService), logger);
  const requestHandler = withCallFacts(new DefaultRequestHandler(agentCard, taskStore, executor, new DefaultExecutionEventBusManager()));
  const legacyCompat = { enabled: true };

  // the card for 0.3 clients (no A2A-Version header, or 0.3) is translated by the SDK from the card object; 1.0 clients get its
  // ProtoJSON form (the SDK's 1.0 card handler writes the object as it is, which would show the internal `$case` of the security scheme)
  const cardJson = AgentCard.toJSON(agentCard) as AgentCard;
  router.use(
    AGENT_CARD_PATH,
    (_req, res, next) => {
      res.vary(A2A_VERSION_HEADER);
      next();
    },
    legacyAgentCardRouter({ agentCardProvider: requestHandler }),
    agentCardHandler({ agentCardProvider: async () => Promise.resolve(cardJson) })
  );
  router.use(
    A2A_JSON_RPC_PATH,
    apiKeyAuth(a2a.apiKeyHeader, a2a.apiKeys),
    versionGuard(new Set(agentCard.supportedInterfaces.map((supported) => supported.protocolVersion))),
    jsonRpcHandler({ requestHandler, userBuilder: apiKeyUser, legacyCompat }),
    jsonRpcErrorHandler
  );
  return router;
};

export const A2A_ROUTER_SYMBOL = Symbol('a2aRouterFactory');

export { a2aRouterFactory };

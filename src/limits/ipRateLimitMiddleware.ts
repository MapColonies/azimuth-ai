import type { RequestHandler } from 'express';
import { rateLimit, type AugmentedRequest } from 'express-rate-limit';
import httpStatus from 'http-status-codes';
import type { Logger } from '@map-colonies/js-logger';
import type { ConfigType } from '@common/config';
import type { LimitsMetrics } from './limitsMetrics';

const MS_PER_SECOND = 1000;
// one subscriber controls a whole /64, so rotating the host part is no escape
const IPV6_SUBNET = 64;

/**
 * The per client IP rate limit of the chat endpoint, keyed by `req.ip` (see `trust proxy` in `ServerBuilder`). Mount it after CORS
 * (so the 429 carries the CORS headers, and the widget can read it) and before the body parser (so a flood costs no parsing).
 * Preflights are not counted. In memory: every replica counts on its own.
 */
function ipRateLimitMiddleware(config: ConfigType, metrics: LimitsMetrics, logger: Logger): RequestHandler {
  const { windowMs, maxRequests } = config.get('services.limits.ipRateLimit');
  return rateLimit({
    windowMs,
    limit: maxRequests,
    ipv6Subnet: IPV6_SUBNET,
    // the library sends Retry-After only together with its RateLimit headers, so the handler sets it alone
    standardHeaders: false,
    legacyHeaders: false,
    skip: (req) => req.method === 'OPTIONS',
    logger,
    handler: (req, res) => {
      metrics.reject('ip_rate');
      const resetAt = (req as AugmentedRequest).rateLimit?.resetTime?.getTime() ?? Date.now() + windowMs;
      res
        .status(httpStatus.TOO_MANY_REQUESTS)
        .set('Retry-After', String(Math.max(1, Math.ceil((resetAt - Date.now()) / MS_PER_SECOND))))
        .json({ code: 'rate_limited', message: 'too many questions from your address, try again in a minute' });
    },
  });
}

export { ipRateLimitMiddleware };

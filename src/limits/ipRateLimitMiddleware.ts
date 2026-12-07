import type { RequestHandler } from 'express';
import httpStatus from 'http-status-codes';
import type { ConfigType } from '@common/config';
import { resolveClientIp } from './clientIp';
import type { IpRateLimiter } from './ipRateLimiter';
import type { LimitsMetrics } from './limitsMetrics';

/**
 * The per client IP rate limit of the chat endpoint. Mount it after CORS (so the 429 carries the CORS headers, and the widget can
 * read it) and before the body parser (so a flood costs no parsing). Preflights are not counted.
 */
function ipRateLimitMiddleware(config: ConfigType, limiter: IpRateLimiter, metrics: LimitsMetrics): RequestHandler {
  const trustedHops = config.get('services.limits.trustedProxyHops');
  return (req, res, next) => {
    if (req.method === 'OPTIONS') {
      next();
      return;
    }
    // multiple X-Forwarded-For header lines reach us joined with ", " in order, which is what the right-most rule needs
    const forwardedFor = req.headers['x-forwarded-for'];
    const clientIp = resolveClientIp(Array.isArray(forwardedFor) ? forwardedFor.join(', ') : forwardedFor, req.socket.remoteAddress, trustedHops);
    const decision = limiter.hit(clientIp);
    if (decision.allowed) {
      next();
      return;
    }
    metrics.reject('ip_rate');
    res
      .status(httpStatus.TOO_MANY_REQUESTS)
      .set('Retry-After', String(decision.retryAfterSeconds))
      .json({ code: 'rate_limited', message: 'too many questions from your address, try again in a minute' });
  };
}

export { ipRateLimitMiddleware };

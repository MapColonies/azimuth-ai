import type { RequestHandler } from 'express';
import httpStatus from 'http-status-codes';

const PREFLIGHT_MAX_AGE_SECONDS = 600;

/**
 * CORS for the chat endpoint, limited to the configured origins (the GitHub Pages portal; localhost:3000 in development).
 * Requests from other origins get no CORS headers, so browsers block them; preflights are answered here, before body validation.
 */
export function chatCors(allowedOrigins: readonly string[]): RequestHandler {
  const allowed = new Set(allowedOrigins.map((origin) => origin.replace(/\/+$/, '')));
  return (req, res, next) => {
    const origin = req.headers.origin;
    res.vary('Origin');
    if (origin !== undefined && allowed.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      // the widget reads Retry-After of 429 answers (MAPCO-12499)
      res.setHeader('Access-Control-Expose-Headers', 'Retry-After');
    }
    if (req.method !== 'OPTIONS') {
      next();
      return;
    }
    if (origin !== undefined && allowed.has(origin)) {
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Max-Age', String(PREFLIGHT_MAX_AGE_SECONDS));
    }
    res.status(httpStatus.NO_CONTENT).end();
  };
}

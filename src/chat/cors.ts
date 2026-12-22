import cors from 'cors';
import type { RequestHandler } from 'express';

const PREFLIGHT_MAX_AGE_SECONDS = 600;

/**
 * CORS for the chat endpoint, limited to the configured origins (the GitHub Pages portal; localhost:3000 in development).
 * Other origins get no `Access-Control-Allow-Origin`, so browsers block them; preflights are answered here, before body validation.
 */
export function chatCors(allowedOrigins: readonly string[]): RequestHandler {
  return cors({
    // the browser sends the origin without a trailing slash, the config may have one
    origin: allowedOrigins.map((origin) => origin.replace(/\/+$/, '')),
    methods: 'POST, OPTIONS',
    allowedHeaders: 'Content-Type',
    // the widget reads Retry-After of 429 answers
    exposedHeaders: 'Retry-After',
    maxAge: PREFLIGHT_MAX_AGE_SECONDS,
  });
}

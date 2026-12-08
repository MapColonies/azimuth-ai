import express from 'express';
import httpStatusCodes from 'http-status-codes';
import request from 'supertest';
import { describe, it, expect } from 'vitest';
import { chatCors } from '@src/chat/cors';

const PORTAL = 'https://portal.test';

function app(allowedOrigins: string[]): express.Express {
  const server = express();
  server.use(chatCors(allowedOrigins));
  server.post('/', (_req, res) => {
    res.status(httpStatusCodes.TOO_MANY_REQUESTS).set('Retry-After', '5').end();
  });
  return server;
}

describe('chatCors', () => {
  it('should answer a preflight of an allowed origin with 204 and the full CORS headers', async () => {
    const response = await request(app([PORTAL]))
      .options('/')
      .set('Origin', PORTAL)
      .set('Access-Control-Request-Method', 'POST');

    expect(response.status).toBe(httpStatusCodes.NO_CONTENT);
    expect(response.headers).toMatchObject({
      'access-control-allow-origin': PORTAL,
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': 'Content-Type',
      'access-control-max-age': '600',
      'access-control-expose-headers': 'Retry-After',
      vary: 'Origin',
    });
  });

  it('should let an allowed origin read the response and its Retry-After', async () => {
    const response = await request(app([PORTAL]))
      .post('/')
      .set('Origin', PORTAL);

    expect(response.status).toBe(httpStatusCodes.TOO_MANY_REQUESTS);
    expect(response.headers).toMatchObject({ 'access-control-allow-origin': PORTAL, 'access-control-expose-headers': 'Retry-After', vary: 'Origin' });
  });

  it('should match a configured origin written with a trailing slash', async () => {
    const response = await request(app([`${PORTAL}/`]))
      .post('/')
      .set('Origin', PORTAL);

    expect(response.headers['access-control-allow-origin']).toBe(PORTAL);
  });

  it('should give another origin no Access-Control-Allow-Origin, still vary on Origin and still end its preflight', async () => {
    const preflight = await request(app([PORTAL]))
      .options('/')
      .set('Origin', 'https://evil.example')
      .set('Access-Control-Request-Method', 'POST');
    const post = await request(app([PORTAL]))
      .post('/')
      .set('Origin', 'https://evil.example');
    const withoutOrigin = await request(app([PORTAL])).post('/');

    expect(preflight.status).toBe(httpStatusCodes.NO_CONTENT);
    expect(preflight.headers['access-control-allow-origin']).toBeUndefined();
    expect(preflight.headers.vary).toBe('Origin');
    expect(post.status).toBe(httpStatusCodes.TOO_MANY_REQUESTS);
    expect(post.headers['access-control-allow-origin']).toBeUndefined();
    expect(post.headers.vary).toBe('Origin');
    expect(withoutOrigin.headers['access-control-allow-origin']).toBeUndefined();
  });
});

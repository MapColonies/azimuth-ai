import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, it, expect } from 'vitest';
import { accessLogOptions, requestAttributes } from '@common/accessLog';

function requestOf(url: string, headers: Record<string, string>): IncomingMessage {
  return { method: 'POST', url: '/', originalUrl: url, headers } as unknown as IncomingMessage;
}

const response = {
  statusCode: 200,
  getHeaders: () => ({ 'content-type': 'application/json', 'set-cookie': 'sid=abc' }),
} as unknown as ServerResponse;

describe('access log', () => {
  it('should log the path without the query string', () => {
    const attributes = requestAttributes(requestOf('/v1/chat?access_token=secretvalue&x=1', {}), response);

    expect(attributes['url.path']).toBe('/v1/chat');
    expect(JSON.stringify(attributes)).not.toContain('secretvalue');
  });

  it('should skip every header that can carry a credential, and keep the others', () => {
    const attributes = requestAttributes(
      requestOf('/v1/chat', {
        'content-type': 'application/json',
        authorization: 'Bearer a',
        'x-auth-token': 'b',
        'x-api-key': 'c',
        cookie: 'd',
        'x-session-id': 'e',
      }),
      response
    );

    expect(attributes).toMatchObject({
      'http.request.header.content-type': 'application/json',
      'http.response.header.content-type': 'application/json',
    });
    expect(Object.keys(attributes).filter((key) => key.startsWith('http.request.header.'))).toEqual(['http.request.header.content-type']);
    expect(Object.keys(attributes)).not.toContain('http.response.header.set-cookie');
  });

  it('should log an error by its type and stack frames, not its message', () => {
    const error = new Error('the body said marker phrase');

    const logged = accessLogOptions.customErrorObject(requestOf('/v1/chat', {}), response, error, {});

    expect(logged).toMatchObject({ 'exception.type': 'Error' });
    expect(JSON.stringify(logged)).not.toContain('marker phrase');
  });
});

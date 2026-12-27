import { describe, it, expect, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { apiKeyAuth, apiKeyUser } from '@src/a2a/apiKeyAuth';

const KEY = 'orchestrator-key-0123456789';
const OTHER_KEY = 'orchestrator-key-rotated-42';

interface Call {
  req: Request;
  status?: number;
  challenge?: string;
  ended: boolean;
  next: NextFunction;
}

function call(headers: Record<string, string>, keys = [KEY, OTHER_KEY]): Call {
  const req = { headers: { ...headers } } as unknown as Request;
  const result: Call = { req, ended: false, next: vi.fn() };
  const res = {
    status: (code: number) => {
      result.status = code;
      return res;
    },
    set: (name: string, value: string) => {
      if (name === 'WWW-Authenticate') {
        result.challenge = value;
      }
      return res;
    },
    end: () => {
      result.ended = true;
    },
  } as unknown as Response;
  apiKeyAuth('X-Api-Key', keys)(req, res, result.next);
  return result;
}

describe('apiKeyAuth', () => {
  it.each([
    ['no key', {}],
    ['an empty key', { 'x-api-key': '' }],
    ['a wrong key', { 'x-api-key': 'orchestrator-key-012345678' }],
    ['a key in another header', { authorization: KEY }],
  ])('should end with a bare 401 for %s', (_case, headers) => {
    const result = call(headers);

    expect(result.status).toBe(401);
    // the challenge names the header, as the Agent Card does
    expect(result.challenge).toBe('ApiKey header="X-Api-Key"');
    expect(result.ended).toBe(true);
    expect(result.next).not.toHaveBeenCalled();
  });

  it('should refuse everything when no key is configured', () => {
    expect(call({ 'x-api-key': KEY }, []).status).toBe(401);
  });

  it('should let a configured key through, as a client named after the key but not containing it', async () => {
    const first = call({ 'x-api-key': KEY });
    const second = call({ 'x-api-key': OTHER_KEY });
    const firstUser = await apiKeyUser(first.req);
    const secondUser = await apiKeyUser(second.req);

    expect(first.next).toHaveBeenCalledOnce();
    expect(firstUser.isAuthenticated).toBe(true);
    expect(firstUser.userName).toMatch(/^key-[0-9a-f]{8}$/);
    expect(secondUser.userName).not.toBe(firstUser.userName);
    expect(KEY).not.toContain(firstUser.userName.slice('key-'.length));
  });

  it('should remove the key header from the request, so nothing after the check can log it', () => {
    const passed = call({ 'x-api-key': KEY, accept: 'application/json' });
    const refused = call({ 'x-api-key': 'wrong-key-0123456789' });

    expect(passed.req.headers).toEqual({ accept: 'application/json' });
    expect(refused.req.headers).toEqual({});
  });

  it('should not treat a request that skipped the check as a client', async () => {
    await expect(apiKeyUser({ headers: {} } as Request)).rejects.toThrow();
  });
});

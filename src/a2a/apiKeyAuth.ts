import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import httpStatus from 'http-status-codes';
import type { User } from '@a2a-js/sdk/server';

const CLIENT_ID_HEX_CHARS = 8;

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** An Orchestrator that presented a valid key. Its name is derived from the key (a short hash prefix), safe to log. */
class ApiKeyClient implements User {
  public constructor(private readonly clientId: string) {}

  public get isAuthenticated(): boolean {
    return true;
  }

  public get userName(): string {
    return this.clientId;
  }
}

const clients = new WeakMap<Request, ApiKeyClient>();

/**
 * The API key check of the A2A endpoint: the key in header `headerName` must equal one of `keys` (from a Secret). The comparison is
 * constant-time (SHA-256 digests compared with `timingSafeEqual`, against every key). A missing or wrong key gets a bare 401: no body,
 * nothing about what was wrong, only the challenge naming the header (spec 7.4; the Agent Card publishes the name anyway). The header is removed from the request once checked, so neither the access log nor the SDK (which
 * keeps the request headers in its call context) ever holds the key.
 */
function apiKeyAuth(headerName: string, keys: readonly string[]): RequestHandler {
  const header = headerName.toLowerCase();
  const challenge = `ApiKey header="${headerName}"`;
  const accepted = keys.map((key) => ({
    digest: sha256(key),
    client: new ApiKeyClient(`key-${sha256(key).toString('hex').slice(0, CLIENT_ID_HEX_CHARS)}`),
  }));
  return (req, res, next) => {
    const presented = req.headers[header];
    delete req.headers[header];
    let client: ApiKeyClient | undefined;
    if (typeof presented === 'string' && presented !== '') {
      const digest = sha256(presented);
      // every key is compared, whichever matches: the time does not tell which key matched, or how close a wrong one came
      for (const key of accepted) {
        if (timingSafeEqual(key.digest, digest) && client === undefined) {
          client = key.client;
        }
      }
    }
    if (client === undefined) {
      res.status(httpStatus.UNAUTHORIZED).set('WWW-Authenticate', challenge).end();
      return;
    }
    clients.set(req, client);
    next();
  };
}

/** The A2A user of a request that passed `apiKeyAuth` (the SDK's `UserBuilder`). */
async function apiKeyUser(req: Request): Promise<User> {
  const client = clients.get(req);
  if (client === undefined) {
    // unreachable behind apiKeyAuth; never treat an unchecked request as a client
    throw new Error('the request did not pass the API key check');
  }
  return Promise.resolve(client);
}

export { apiKeyAuth, apiKeyUser };

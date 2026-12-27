/* eslint-disable */
// This file was auto-generated. Do not edit manually.
// To update, run the error generation script again.

import type { TypedRequestHandlers as ImportedTypedRequestHandlers } from '@map-colonies/openapi-express-types';
export type paths = {
  '/health': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /**
     * reports the state of the service and its dependencies
     * @description Returns 200 while the database is reachable and 503 when it is not. A reachable database without the installed pgvector extension is reported as `degraded` with a 200, so the cause stays visible in the body.
     */
    get: operations['getHealth'];
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/v1/chat': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /**
     * asks a question and streams the cited answer over Server-Sent Events
     * @description The widget endpoint. Errors that happen before the stream starts are JSON `{ code, message }` with a 4xx/5xx status. Otherwise the response is `200 text/event-stream` with, in order: one `sources` event (`sourcesEvent`), any number of `text` events (`textEvent`, Markdown deltas citing sources as `[n]`), then exactly one terminal `done` (`doneEvent`) or `error` (`errorEvent`) event. Each event is `event: <name>` and `data: <json>` followed by a blank line; a `: ping` comment is sent every 15 seconds. Citations are built on the server from the retrieved passages only.
     *
     *     Conversations (follow-up questions): without `conversationId` the server starts a conversation and issues its id in the `sources` and `done` events; the client sends it back with the next message, which is then understood in the context of the latest turns (3 by default). A conversation expires 24 hours after its last activity. An unknown or expired `conversationId` is a 404 `conversation_not_found`, before the stream starts: the client starts a new conversation by sending no id. A follow-up, or a message in Hebrew, is first rewritten into a self-contained English search query, and the answer is in the language of the question (code, requests and identifiers stay English).
     */
    post: operations['postChat'];
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
};
export type webhooks = Record<string, never>;
export type components = {
  schemas: {
    error: {
      message: string;
    };
    health: {
      /**
       * @description ok when the database is up and pgvector is installed, degraded when the database is up but pgvector is not installed, down when the database is unreachable
       * @enum {string}
       */
      status: 'ok' | 'degraded' | 'down';
      /**
       * @description Whether a connection to the database could be established
       * @enum {string}
       */
      db: 'up' | 'down';
      /** @description State of the pgvector extension (both flags are false while the database is down) */
      pgvector: {
        /** @description The extension is offered by the Postgres server (listed in pg_available_extensions) */
        available: boolean;
        /** @description The extension is installed in the connected database (listed in pg_extension) */
        installed: boolean;
      };
      /** @description The active (searchable) corpus; version is null before the first ingestion or while the database is down */
      corpus: {
        /** @description The version of the ingested azimuth-corpus.json */
        version: string | null;
        /** @description The number of stored chunks of the active corpus */
        chunks: number;
      };
    };
    chatRequest: {
      /** @description The question, in Markdown or plain text */
      message: string;
      /**
       * Format: uuid
       * @description The conversation to continue, as issued by the server in an earlier sources or done event. Omit it to start a new conversation. Unknown or expired ids are rejected with 404 `conversation_not_found`.
       */
      conversationId?: string;
    };
    chatError: {
      /** @enum {string} */
      code: 'invalid_request' | 'conversation_not_found' | 'question_too_long' | 'rate_limited' | 'budget_exhausted' | 'not_ready' | 'internal';
      message: string;
    };
    source: {
      /** @description The number the answer cites as [n] */
      id: number;
      title: string;
      /** @description Heading path, "Heading > Sub" */
      section?: string;
      /** @description Absolute portal URL, the configured portal URL + path + optional */
      url: string;
      /** @enum {string} */
      kind: 'page' | 'openapi' | 'worked_example';
    };
    /** @description Data of the first event, `event: sources`: the retrieved sources offered to the LLM, numbered */
    sourcesEvent: {
      /** Format: uuid */
      conversationId: string;
      /** Format: uuid */
      messageId: string;
      sources: components['schemas']['source'][];
    };
    /** @description Data of `event: text`, a Markdown delta of the answer */
    textEvent: {
      delta: string;
    };
    /** @description Data of the terminal `event: done` */
    doneEvent: {
      /** Format: uuid */
      conversationId: string;
      /** Format: uuid */
      messageId: string;
      /** @description The sources cited in the text, deduplicated, in order of first citation; empty unless the outcome is answered */
      citations: components['schemas']['source'][];
      /**
       * @description `not_covered` also covers a pasted request the engine declines to check (an XML body, fetch or axios code): the `text` is
       *     then a one-line, server written decline asking for a curl command, a raw URL or a JSON body.
       * @enum {string}
       */
      outcome: 'answered' | 'not_covered' | 'refused' | 'handoff';
      suggestedRequest?: components['schemas']['suggestedRequest'];
    };
    /**
     * @description The corrected request the server appended to the end of the answer text (after the label "Suggested request (...)" and as a
     *     fenced code block), when the user pasted a request that has problems and a corrected one passed the engine's request check.
     *     The model never writes it. Absent when the user pasted no request, the request is fine, or no checked correction exists.
     */
    suggestedRequest: {
      /** @description The request, with `<TOKEN>` for the credential and the documented host placeholder (for example `<ELEVATION_SERVICE_URL>`), never the user's own values */
      code: string;
      /**
       * @description The language of the code block, `bash` for a curl command, `json` for a body, `text` for a URL
       * @example bash
       */
      language: string;
      /**
       * @description True when the request was checked against the OpenAPI spec named by `specId` (label "checked against the ... OpenAPI spec").
       *     False when it was built from an example of the docs, for a service without an OpenAPI spec such as an OGC key-value URL (label
       *     "not checked: built from a documented example").
       */
      checked: boolean;
      /**
       * @description Id of the OpenAPI spec of the Corpus the request was checked against (for example `elevation-openapi`); only when `checked`
       * @example elevation-openapi
       */
      specId?: string;
    };
    /** @description Data of the terminal `event: error` */
    errorEvent: {
      /** @enum {string} */
      code: 'llm_unavailable' | 'budget_exhausted' | 'internal';
      message: string;
    };
  };
  responses: never;
  parameters: never;
  requestBodies: never;
  headers: never;
  pathItems: never;
};
export type $defs = Record<string, never>;
export interface operations {
  getHealth: {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    requestBody?: never;
    responses: {
      /** @description The database is reachable */
      200: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          'application/json': components['schemas']['health'];
        };
      };
      /** @description Bad Request */
      400: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          'application/json': components['schemas']['error'];
        };
      };
      /** @description The database is unreachable */
      503: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          'application/json': components['schemas']['health'];
        };
      };
    };
  };
  postChat: {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    requestBody: {
      content: {
        'application/json': components['schemas']['chatRequest'];
      };
    };
    responses: {
      /** @description The answer stream */
      200: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          'text/event-stream':
            | components['schemas']['sourcesEvent']
            | components['schemas']['textEvent']
            | components['schemas']['doneEvent']
            | components['schemas']['errorEvent'];
        };
      };
      /** @description The body is not a valid chat request (code `invalid_request`) */
      400: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          'application/json': components['schemas']['chatError'];
        };
      };
      /** @description Unknown or expired conversationId (code `conversation_not_found`), before the stream starts. The conversation expires 24 hours after its last activity; retry without a conversationId to start a new one. */
      404: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          'application/json': components['schemas']['chatError'];
        };
      };
      /** @description The question is longer than the configured limit (code `question_too_long`), or the request body is over the payload limit. */
      413: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          'application/json': components['schemas']['chatError'];
        };
      };
      /** @description Over the per client IP rate limit or the global concurrency limit (code `rate_limited`), or the daily token budget is used up (code `budget_exhausted`, Retry-After is the time to the next UTC midnight). CORS headers are sent for allowed origins, so the browser can read this response. */
      429: {
        headers: {
          /** @description Seconds to wait before trying again */
          'Retry-After'?: number;
          [name: string]: unknown;
        };
        content: {
          'application/json': components['schemas']['chatError'];
        };
      };
      /** @description Unexpected error before the stream started (code `internal`) */
      500: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          'application/json': components['schemas']['chatError'];
        };
      };
      /** @description The documentation corpus is not ingested yet, or is being indexed again with another embedding model (code `not_ready`) */
      503: {
        headers: {
          [name: string]: unknown;
        };
        content: {
          'application/json': components['schemas']['chatError'];
        };
      };
    };
  };
}
export type TypedRequestHandlers = ImportedTypedRequestHandlers<paths, operations>;

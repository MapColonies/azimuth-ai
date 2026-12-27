import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { MissingCorpusFetcher, UrlCorpusFetcher } from '@src/corpus/corpusFetcher';
import { CorpusValidationError, validateCorpus } from '@src/corpus/validation';
import { FIXTURE_CORPUS_PATH, loadFixtureCorpus } from '../../helpers/fakes';

describe('corpus fetching', () => {
  describe('validateCorpus', () => {
    it('should accept a schemaVersion 1 corpus, including heading-only sections', () => {
      const corpus = loadFixtureCorpus();

      expect(validateCorpus(corpus)).toBe(corpus);
    });

    it('should reject an unknown schemaVersion loudly', () => {
      expect(() => validateCorpus({ ...loadFixtureCorpus(), schemaVersion: 2 })).toThrow(
        new CorpusValidationError('unsupported corpus schemaVersion 2, this engine reads schemaVersion 1')
      );
    });

    it('should accept unknown properties, a null code language and an empty section', () => {
      const corpus = {
        schemaVersion: 1,
        version: 'v',
        futureField: true,
        pages: [
          {
            path: '/p',
            title: 't',
            extra: 1,
            sections: [
              { headingPath: [], blocks: [] },
              { headingPath: ['h'], blocks: [{ type: 'code', code: 'x', language: null, tabs: ['bash'] }] },
            ],
          },
        ],
        openapi: [],
      };

      expect(validateCorpus(corpus)).toBe(corpus);
    });

    const page = (sections: unknown[]): unknown => ({ schemaVersion: 1, version: 'v', pages: [{ path: '/p', title: 't', sections }], openapi: [] });

    it.each([
      ['a non object', [], 'the corpus must be object'],
      ['null', null, 'the corpus must be object'],
      [
        'a missing schemaVersion',
        { version: 'v', pages: [], openapi: [] },
        'unsupported corpus schemaVersion undefined, this engine reads schemaVersion 1',
      ],
      ['a missing version', { schemaVersion: 1, pages: [], openapi: [] }, "the corpus must have required property 'version'"],
      ['an empty version', { schemaVersion: 1, version: '', pages: [], openapi: [] }, 'the corpus: version must NOT have fewer than 1 characters'],
      ['pages that is not an array', { schemaVersion: 1, version: 'v', pages: {}, openapi: [] }, 'the corpus: pages must be array'],
      [
        'a page path without a leading slash',
        { schemaVersion: 1, version: 'v', pages: [{ path: 'docs', title: 't', sections: [] }], openapi: [] },
        'page docs: path must match pattern "^/"',
      ],
      ['a page that is not an object', { schemaVersion: 1, version: 'v', pages: [5], openapi: [] }, 'page #0 must be object'],
      ['a heading that is not a string', page([{ headingPath: ['a', 3], blocks: [] }]), 'page /p section 0: headingPath[1] must be string'],
      ['an unknown block type', page([{ headingPath: [], blocks: [{ type: 'image' }] }]), 'page /p section 0 block 0: unknown block type "image"'],
      [
        'a block without a type',
        page([{ headingPath: [], blocks: [{ text: 'x' }] }]),
        "page /p section 0 block 0 must have required property 'type'",
      ],
      [
        'a code block without code',
        page([{ headingPath: [], blocks: [{ type: 'code', language: null }] }]),
        "page /p section 0 block 0 must have required property 'code'",
      ],
      [
        'a code language that is neither a string nor null',
        page([{ headingPath: [], blocks: [{ type: 'code', code: 'x', language: 3 }] }]),
        'page /p section 0 block 0: language must be string or null',
      ],
      [
        'a spec without its document',
        { schemaVersion: 1, version: 'v', pages: [], openapi: [{ id: 'x', title: 't', path: '/api', specFile: '/x.yaml' }] },
        "openapi spec x must have required property 'spec'",
      ],
      [
        'a spec document that is an array',
        { schemaVersion: 1, version: 'v', pages: [], openapi: [{ id: 'x', title: 't', path: '/api', specFile: '/x.yaml', spec: [] }] },
        'openapi spec x: spec must be object',
      ],
      [
        'a spec without an id',
        { schemaVersion: 1, version: 'v', pages: [], openapi: [{ title: 't', path: '/api', specFile: '/x.yaml', spec: {} }] },
        "openapi spec #0 must have required property 'id'",
      ],
    ])('should reject %s', (_, value, message) => {
      expect(() => validateCorpus(value)).toThrow(new CorpusValidationError(message));
    });
  });

  describe('UrlCorpusFetcher', () => {
    let server: Server;
    let baseUrl: string;

    beforeAll(async () => {
      const body = readFileSync(FIXTURE_CORPUS_PATH, 'utf-8');
      server = createServer((req, res) => {
        if (req.url === '/azimuth-corpus.json') {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(body);
        } else {
          res.writeHead(404).end();
        }
      });
      await new Promise<void>((resolve) => server.listen(0, resolve));
      baseUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
      await new Promise((resolve) => server.close(resolve));
    });

    it('should read a file:// URL', async () => {
      const corpus = await new UrlCorpusFetcher(pathToFileURL(FIXTURE_CORPUS_PATH).href, 1000).fetch();

      expect(corpus.version).toBe('fixture-v1');
    });

    it('should fetch an http:// URL', async () => {
      const fetcher = new UrlCorpusFetcher(`${baseUrl}/azimuth-corpus.json`, 1000);

      await expect(fetcher.fetch()).resolves.toMatchObject({ version: 'fixture-v1' });
      expect(fetcher.location).toBe(`${baseUrl}/azimuth-corpus.json`);
    });

    it('should fail on an HTTP error status', async () => {
      await expect(new UrlCorpusFetcher(`${baseUrl}/missing.json`, 1000).fetch()).rejects.toThrow('fetching the corpus failed with HTTP 404');
    });

    it('should refuse other protocols', () => {
      expect(() => new UrlCorpusFetcher('ftp://example.com/c.json', 1000)).toThrow('unsupported corpus URL protocol ftp:');
    });

    it('should explain a missing URL', async () => {
      await expect(new MissingCorpusFetcher().fetch()).rejects.toThrow('services.corpus.url (CORPUS_URL) is not configured');
    });
  });
});

/* eslint-disable @typescript-eslint/naming-convention -- the env of the Seed set is AZIMUTH_SEED_SET */
import 'reflect-metadata';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FileSeedSetSource, NoSeedSetSource, NoWorkedExamplesSource, sha256, UrlWorkedExamplesSource } from '@src/workedExamples/sources';
import { FIXTURE_WORKED_EXAMPLES_PATH, loadFixtureWorkedExamples } from '../../helpers/fakes';

describe('worked examples sources', function () {
  let directory: string;
  let server: Server;
  let baseUrl: string;
  let status = 200;

  beforeAll(async function () {
    directory = mkdtempSync(path.join(os.tmpdir(), 'azimuth-worked-examples-'));
    server = createServer((_request, response) => {
      response.statusCode = status;
      response.end(loadFixtureWorkedExamples());
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async function () {
    rmSync(directory, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  });

  describe('UrlWorkedExamplesSource', function () {
    it('should read a file:// URL outside every git work tree, with the hash of its content', async function () {
      const file = path.join(directory, 'examples.jsonl');
      writeFileSync(file, loadFixtureWorkedExamples());

      const fetched = await new UrlWorkedExamplesSource(pathToFileURL(file).href, 1000).fetch();

      expect(fetched.text).toBe(loadFixtureWorkedExamples());
      expect(fetched.hash).toBe(sha256(loadFixtureWorkedExamples()));
      expect(fetched.hash).toMatch(/^[0-9a-f]{64}$/);
    });

    it('should refuse a file inside a git work tree: real support questions do not belong in a public repository', async function () {
      const source = new UrlWorkedExamplesSource(pathToFileURL(FIXTURE_WORKED_EXAMPLES_PATH).href, 1000);

      await expect(source.fetch()).rejects.toThrow(/inside the git work tree/);
    });

    it('should fetch over http and fail on an HTTP error', async function () {
      status = 200;
      const fetched = await new UrlWorkedExamplesSource(`${baseUrl}/examples.jsonl`, 1000).fetch();
      status = 503;

      expect(fetched.hash).toBe(sha256(loadFixtureWorkedExamples()));
      await expect(new UrlWorkedExamplesSource(`${baseUrl}/examples.jsonl`, 1000).fetch()).rejects.toThrow('HTTP 503');

      status = 200;
    });

    it('should log the location without a query string, which may carry an access token', function () {
      const source = new UrlWorkedExamplesSource(`${baseUrl}/examples.jsonl?access=secret`, 1000);

      expect(source.location).toBe(`${baseUrl}/examples.jsonl`);
    });

    it('should reject another protocol', function () {
      expect(() => new UrlWorkedExamplesSource('ftp://host/examples.jsonl', 1000)).toThrow(/unsupported Worked examples URL protocol/);
    });

    it('should give nothing when no location is configured', async function () {
      await expect(new NoWorkedExamplesSource().fetch()).resolves.toBeUndefined();
    });
  });

  describe('FileSeedSetSource', function () {
    const seedLine = {
      id: 's1',
      question: 'Why 400?',
      language: 'en',
      kind: 'failing_request',
      expectedPages: ['/docs/a'],
      answerPoints: [],
      searchQueryEn: 'why 400 english',
    };

    it('should read the Seed set named by AZIMUTH_SEED_SET: ids and the question texts, with a content hash', async function () {
      const file = path.join(directory, 'seed.jsonl');
      const text = `${JSON.stringify(seedLine)}\n`;
      writeFileSync(file, text);

      const seed = await new FileSeedSetSource({ AZIMUTH_SEED_SET: file }).load();

      expect(seed).toEqual({ hash: sha256(text), entries: [{ id: 's1', texts: ['Why 400?', 'why 400 english'] }] });
    });

    it('should give nothing when AZIMUTH_SEED_SET is not set', async function () {
      await expect(new FileSeedSetSource({}).load()).resolves.toBeUndefined();
      await expect(new FileSeedSetSource({ AZIMUTH_SEED_SET: ' ' }).load()).resolves.toBeUndefined();
      await expect(new NoSeedSetSource().load()).resolves.toBeUndefined();
    });

    it('should fail, not skip the check, when the Seed set is invalid or inside a git work tree', async function () {
      const broken = path.join(directory, 'broken-seed.jsonl');
      writeFileSync(broken, 'not json\n');

      await expect(new FileSeedSetSource({ AZIMUTH_SEED_SET: broken }).load()).rejects.toThrow(/the Seed set is invalid/);
      await expect(new FileSeedSetSource({ AZIMUTH_SEED_SET: FIXTURE_WORKED_EXAMPLES_PATH }).load()).rejects.toThrow(/inside the git work tree/);
      await expect(new FileSeedSetSource({ AZIMUTH_SEED_SET: path.join(directory, 'missing.jsonl') }).load()).rejects.toThrow();
    });
  });
});

import type { Logger } from '@map-colonies/js-logger';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { PastedRequestService } from '@src/answering/pastedRequestService';
import { ActiveCorpus } from '@src/corpus/activeCorpus';
import type { CorpusRepository } from '@src/corpus/corpusRepository';
import type { StoredChunk } from '@src/retrieval/indexes';
import { loadRequestCheckCorpus } from '../../helpers/fakes';

const BROKEN_CURL = `curl -X POST https://dem.example.com/points -H 'x-api-key: abc' -d '{"positions":[{"lat":1,"lon":2}],"productType":"MIX"}'`;

const chunk = (path: string, anchor?: string): StoredChunk => ({ id: 1, path, anchor, title: path, kind: 'page', ordinal: 1, content: 'c' });

describe('PastedRequestService', () => {
  const corpus = loadRequestCheckCorpus();
  const findPageChunks = vi.fn();
  const findSpecChunks = vi.fn();
  const info = vi.fn();
  const logger = { info, warn: vi.fn(), error: vi.fn() } as unknown as Logger;
  let activeCorpus: ActiveCorpus;

  beforeEach(() => {
    info.mockReset();
    activeCorpus = new ActiveCorpus();
    activeCorpus.publish(structuredClone(corpus));
    findPageChunks.mockReset().mockImplementation(async (_id: number, path: string) => Promise.resolve([chunk(path)]));
    findSpecChunks.mockReset().mockImplementation(async (_id: number, path: string) => Promise.resolve([chunk(path)]));
  });

  function service(): PastedRequestService {
    return new PastedRequestService(logger, activeCorpus, { findPageChunks, findSpecChunks } as unknown as CorpusRepository);
  }

  const ACTIVE = { id: 7, corpusVersion: corpus.version };

  it('should check a pasted request and read the pages of the spec and of the findings', async () => {
    const found = await service().inspect(BROKEN_CURL, ACTIVE);

    expect(found?.result.status).toBe('checked');
    expect(found?.result.problems.length).toBeGreaterThan(0);
    expect(findSpecChunks).toHaveBeenCalledWith(7, '/docs/MapColonies/dem/services/elevation/api', 'POST /points');
    expect(found?.forced.map((forced) => forced.path)).toContain('/docs/MapColonies/dem/services/elevation/api');
  });

  const builds = (): number => info.mock.calls.filter(([entry]) => (entry as { msg: string }).msg === 'request checker built').length;

  it('should build the checker once per version, from the Corpus the ingestion handed over', async () => {
    const pasted = service();

    await pasted.inspect(BROKEN_CURL, ACTIVE);
    await pasted.inspect(BROKEN_CURL, ACTIVE);

    expect(builds()).toBe(1);
  });

  it('should share one build between concurrent questions', async () => {
    const pasted = service();

    await Promise.all([pasted.inspect(BROKEN_CURL, ACTIVE), pasted.inspect(BROKEN_CURL, ACTIVE), pasted.inspect(BROKEN_CURL, ACTIVE)]);

    expect(builds()).toBe(1);
  });

  it('should say nothing about a message that holds no request', async () => {
    await expect(service().inspect('How do I get heights from the DEM service?', ACTIVE)).resolves.toBeUndefined();
    expect(findSpecChunks).not.toHaveBeenCalled();
  });

  it('should not use a Corpus of another version than the active ingestion, and not rebuild anything for it on every question', async () => {
    const pasted = service();

    for (let question = 0; question < 3; question += 1) {
      await expect(pasted.inspect(BROKEN_CURL, { id: 7, corpusVersion: 'an-older-version' })).resolves.toBeUndefined();
    }

    expect(builds()).toBe(0);
  });

  it('should answer without the check until the ingestion has handed a Corpus over, then use it', async () => {
    activeCorpus = new ActiveCorpus();
    const pasted = service();

    await expect(pasted.inspect(BROKEN_CURL, ACTIVE)).resolves.toBeUndefined();

    activeCorpus.publish(structuredClone(corpus));

    await expect(pasted.inspect(BROKEN_CURL, ACTIVE)).resolves.toMatchObject({ result: { status: 'checked' } });
  });

  it('should answer without the check when reading the pages fails', async () => {
    findSpecChunks.mockRejectedValueOnce(new Error('db down'));

    await expect(service().inspect(BROKEN_CURL, ACTIVE)).resolves.toBeUndefined();
  });

  it('should report an unsupported request without reading any page', async () => {
    const found = await service().inspect("curl -X POST https://x.example.com/points -H 'Content-Type: text/xml' -d '<a><b/></a>'", ACTIVE);

    expect(found?.result.status).toBe('unsupported');
    expect(found?.forced).toEqual([]);
  });

  it('should look for the page again without the section when the section is gone', async () => {
    findPageChunks
      .mockReset()
      .mockImplementation(async (_id: number, path: string, options: { anchor?: string }) =>
        Promise.resolve(options.anchor === undefined ? [chunk(path)] : [])
      );

    const found = await service().inspect(`I get 401 Unauthorized.\n${BROKEN_CURL}`, ACTIVE);

    const authenticationCalls = findPageChunks.mock.calls.filter(([, path]) => path === '/docs/MapColonies/authentication');

    expect(authenticationCalls).toHaveLength(2);
    expect(found?.forced.some((forced) => forced.path === '/docs/MapColonies/authentication')).toBe(true);
  });
});

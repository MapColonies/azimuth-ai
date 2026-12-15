import 'reflect-metadata';
import { beforeAll, describe, expect, it } from 'vitest';
import { getConfig, initConfig } from '@common/config';
import type { AzimuthCorpus } from '@src/corpus/types';
import { parseWorkedExamples } from '@src/workedExamples/parse';
import { WorkedExamplesService, type WorkedExamplesInput } from '@src/workedExamples/workedExamplesService';
import { cosine } from '@src/workedExamples/seedOverlap';
import { sha256 } from '@src/workedExamples/sources';
import type { SeedSetData } from '@src/workedExamples/types';
import { captureLogs } from '../../helpers/captureLogs';
import {
  HashingEmbedder,
  InMemorySeedSetSource,
  InMemoryWorkedExamplesSource,
  loadFixtureCorpus,
  loadFixtureWorkedExamples,
  wordCounter,
} from '../../helpers/fakes';

const CHUNKING = { maxTokens: 480, overlapTokens: 64 };
const PORTAL = 'https://portal.test/developer-portal';

function jsonl(...entries: Record<string, unknown>[]): string {
  return ['{"format":"azimuth-worked-examples","schemaVersion":1}', ...entries.map((entry) => JSON.stringify(entry))].join('\n');
}

function example(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'ex-1',
    question: 'Why does my elevation points request fail?',
    verifiedFix: 'Send the positions as latitude and longitude objects.',
    linkedPage: '/docs/MapColonies/DEM/Services/elevation#request',
    reviewed: true,
    reviewer: 'A Reviewer',
    reviewedAt: '2026-10-29',
    ...overrides,
  };
}

describe('WorkedExamplesService', function () {
  beforeAll(async function () {
    await initConfig(true);
  });

  function service(logs = captureLogs(), seed?: Record<string, string>): { service: WorkedExamplesService; logs: ReturnType<typeof captureLogs> } {
    return {
      service: new WorkedExamplesService(
        logs.logger,
        getConfig(),
        new HashingEmbedder(),
        new InMemoryWorkedExamplesSource(''),
        new InMemorySeedSetSource(seed ?? {})
      ),
      logs,
    };
  }

  function input(text: string, seedSet?: SeedSetData): WorkedExamplesInput {
    return {
      file: { location: 'memory://x', text, hash: sha256(text) },
      parsed: parseWorkedExamples(text, { portalUrl: PORTAL }),
      ...(seedSet ? { seedSet } : {}),
    };
  }

  const corpus = (): AzimuthCorpus => loadFixtureCorpus();

  it('should ingest the examples that pass every check of the synthetic fixture, and reject each other one with its reason', async function () {
    const { service: instance } = service();

    const { chunks, report } = await instance.build(input(loadFixtureWorkedExamples()), corpus(), wordCounter, CHUNKING);

    expect(report.accepted).toEqual(['synthetic-dem-positions', 'synthetic-catalog-bbox']);
    expect(report.rejected.map(({ id, reason }) => ({ id, reason }))).toEqual([
      { id: 'synthetic-invalid', reason: 'invalid_format' },
      { id: 'synthetic-dem-positions', reason: 'duplicate_id' },
      { id: 'synthetic-unreviewed', reason: 'not_reviewed' },
      { id: 'synthetic-credential', reason: 'credential' },
      { id: 'synthetic-unknown-page', reason: 'unknown_page' },
      { id: 'synthetic-unknown-anchor', reason: 'unknown_anchor' },
    ]);
    expect(chunks).toHaveLength(2);
  });

  it.each([
    ['a host under an internal domain in the question', { question: 'Why does http://dem.corp.internal/points fail?' }, 'question'],
    ['a cluster service in the fix', { verifiedFix: 'Call elevation.geo.svc.cluster.local:8080 from inside.' }, 'verifiedFix'],
    ['a private IP in the fix', { verifiedFix: 'The service answers on 10.20.30.40.' }, 'verifiedFix'],
    ['localhost in the question', { question: 'My localhost:8080 elevation proxy fails' }, 'question'],
  ])('should reject an example with %s as internal_host, without quoting it', async function (_name, overrides, field) {
    const { service: instance, logs } = service();

    const { chunks, report } = await instance.build(input(jsonl(example(overrides))), corpus(), wordCounter, CHUNKING);

    expect(chunks).toEqual([]);
    expect(report.rejected).toEqual([
      expect.objectContaining({ id: 'ex-1', reason: 'internal_host', detail: expect.stringContaining(`"${field}"`) as string }),
    ]);
    expect(logs.text()).not.toMatch(/corp\.internal|svc\.cluster|10\.20\.30\.40|localhost:8080/);
  });

  it('should keep an example that names public and example hosts only', async function () {
    const { service: instance } = service();

    const { report } = await instance.build(
      input(jsonl(example({ verifiedFix: 'Send it to https://dem.example.test/points, see http://www.opengis.net/wmts/1.0 too.' }))),
      corpus(),
      wordCounter,
      CHUNKING
    );

    expect(report.accepted).toEqual(['ex-1']);
  });

  it('should store a chunk at the linked page, with its title and section, and a context line that marks a reviewed fix', async function () {
    const { service: instance } = service();

    const { chunks } = await instance.build(input(loadFixtureWorkedExamples()), corpus(), wordCounter, CHUNKING);

    expect(chunks[0]).toMatchObject({
      kind: 'worked_example',
      path: '/docs/MapColonies/DEM/Services/elevation',
      anchor: 'request',
      title: 'Elevation',
      section: 'Request',
    });
    expect(chunks[0]?.content.split('\n')[0]).toMatch(
      /^Reviewed fix \(Worked example\) > My points request to the elevation service answers HTTP 400/
    );
    expect(chunks[0]?.content).toContain('latitude and longitude keys');
    // a full portal URL without an anchor: the page, no section
    expect(chunks[1]).toMatchObject({
      kind: 'worked_example',
      path: '/docs/MapColonies/Raster/services/catalog/raster-catalog-service',
      title: 'Catalog',
    });
    expect(chunks[1]?.anchor).toBeUndefined();
    expect(chunks[1]?.section).toBeUndefined();
  });

  it('should link to the API reference page of an OpenAPI spec', async function () {
    const { service: instance } = service();
    const text = jsonl(example({ linkedPage: '/docs/MapColonies/dem/services/elevation/api' }));

    const { chunks } = await instance.build(input(text), corpus(), wordCounter, CHUNKING);

    expect(chunks[0]).toMatchObject({ path: '/docs/MapColonies/dem/services/elevation/api', title: 'dem-heights', kind: 'worked_example' });
  });

  it('should ingest only reviewed examples', async function () {
    const { service: instance } = service();
    const text = jsonl(example({ id: 'a', reviewed: false }), example({ id: 'b' }));

    const { report } = await instance.build(input(text), corpus(), wordCounter, CHUNKING);

    expect(report.accepted).toEqual(['b']);
    expect(report.rejected).toEqual([expect.objectContaining({ id: 'a', reason: 'not_reviewed' })]);
  });

  it.each([
    [
      'a token in a query string of the question',
      { question: 'Why does https://dem.example.test/points?token=SYNTHETICFAKEvalue0123456789 fail?' },
      'question',
    ],
    ['a bearer token in the fix', { verifiedFix: 'Send the header Authorization: Bearer SYNTHETICFAKEvalue0123456789 with it.' }, 'verifiedFix'],
    ['an api key in the fix', { verifiedFix: 'Use curl -H "x-api-key: SYNTHETICFAKEvalue0123456789" to call it.' }, 'verifiedFix'],
  ])('should reject an example with %s, because the redaction library still changes its text', async function (_name, overrides, field) {
    const { service: instance } = service();

    const { report, chunks } = await instance.build(input(jsonl(example(overrides))), corpus(), wordCounter, CHUNKING);

    expect(chunks).toEqual([]);
    expect(report.rejected).toEqual([
      expect.objectContaining({ id: 'ex-1', reason: 'credential', detail: expect.stringContaining(`"${field}"`) as string }),
    ]);
  });

  it.each([
    ['a password in prose', 'my password is Hunter2Secret!', 'a password, key, token or secret word followed by a value'],
    ['an api key in prose', 'I send api key abcd1234efgh5678 in the header', 'a long run of letters and digits'],
    ['an access token header', 'header x-access-token abcd1234efgh5678abcd', 'a long run of letters and digits'],
    ['a token hidden by a zero-width space', 'GET /points?to\u200Bken=abcd1234efgh5678abcd', 'a token, key, bearer'],
  ])('should reject an example with %s that the redaction library alone lets through', async function (_name, fix, kind) {
    const { service: instance } = service();

    const { report } = await instance.build(input(jsonl(example({ verifiedFix: fix }))), corpus(), wordCounter, CHUNKING);

    expect(report.accepted).toEqual([]);
    expect(report.rejected).toEqual([expect.objectContaining({ id: 'ex-1', reason: 'credential', detail: expect.stringContaining(kind) as string })]);
    expect(JSON.stringify(report.rejected)).not.toContain('abcd1234');
  });

  it('should accept documented placeholders where a credential belongs', async function () {
    const { service: instance } = service();
    const text = jsonl(example({ verifiedFix: 'Call POST /points?token=<TOKEN> with the header x-api-key: <TOKEN>.' }));

    const { report } = await instance.build(input(text), corpus(), wordCounter, CHUNKING);

    expect(report.accepted).toEqual(['ex-1']);
  });

  it('should reject an example that overlaps a Seed set question, by normalized text or by similarity, and name the Seed set item', async function () {
    const { service: instance } = service();
    const seedSet: SeedSetData = {
      hash: 'seed-hash',
      entries: [
        { id: 'seed-1', texts: ['WHY does my elevation points request fail'] },
        { id: 'seed-2', texts: ['the catalog GetRecords response is empty when I ask for the footprint of raster layer'] },
      ],
    };
    const text = jsonl(
      example({ id: 'text-match' }),
      example({ id: 'similar', question: 'The catalog GetRecords response is empty when I ask for the footprint of a raster layer' }),
      example({
        id: 'different',
        question: 'How are cafes drawn on the carto style?',
        linkedPage: '/docs/MapColonies/openstreetmap/osm-carto/osm-carto-symbols#amenities',
      })
    );

    const { report } = await instance.build(input(text, seedSet), corpus(), wordCounter, CHUNKING);

    expect(report.accepted).toEqual(['different']);
    expect(report.rejected).toEqual([
      expect.objectContaining({ id: 'text-match', reason: 'seed_set_overlap', detail: expect.stringContaining('Seed set item seed-1') as string }),
      expect.objectContaining({
        id: 'similar',
        reason: 'seed_set_overlap',
        detail: expect.stringContaining('similar to Seed set item seed-2') as string,
      }),
    ]);
  });

  it('should warn on every ingestion that the examples were not checked when there is no Seed set', async function () {
    const logs = captureLogs();
    const { service: instance } = service(logs);

    const { report } = await instance.build(input(jsonl(example())), corpus(), wordCounter, CHUNKING);

    expect(report.seedSetChecked).toBe(false);
    expect(logs.lines().filter((line) => line.includes('NOT checked against the Seed set'))).toHaveLength(1);
    expect(logs.text()).toContain('"seedSetChecked":false');
  });

  it('should not warn about the Seed set when the examples were checked against one', async function () {
    const logs = captureLogs();
    const { service: instance } = service(logs);

    const { report } = await instance.build(
      input(jsonl(example()), { hash: 'h', entries: [{ id: 's', texts: ['cafes in brown on the carto style please'] }] }),
      corpus(),
      wordCounter,
      CHUNKING
    );

    expect(report.seedSetChecked).toBe(true);
    expect(logs.text()).not.toContain('NOT checked');
  });

  it('should log a near miss of the Seed set by ids and score, without any text', async function () {
    const logs = captureLogs();
    const question = 'Why does my elevation points request fail?';
    const seedQuestion = 'points request elevation fail why';
    const embedder = new HashingEmbedder();
    const [a, b] = await embedder.embedPassages([question, seedQuestion]);
    const similarity = cosine(a as number[], b as number[]);
    const real = getConfig();
    const config = {
      get: (key: string): unknown => (key === 'services.workedExamples.seedSetSimilarityThreshold' ? similarity + 0.02 : real.get(key as never)),
    };
    const near = new WorkedExamplesService(
      logs.logger,
      config as never,
      embedder,
      new InMemoryWorkedExamplesSource(''),
      new InMemorySeedSetSource({})
    );

    const { report } = await near.build(
      input(jsonl(example({ question })), { hash: 'h', entries: [{ id: 'seed-9', texts: [seedQuestion] }] }),
      corpus(),
      wordCounter,
      CHUNKING
    );

    expect(report.accepted).toEqual(['ex-1']);
    expect(logs.text()).toContain('worked example is close to a Seed set question');
    expect(logs.text()).toContain('"seedId":"seed-9"');
    expect(logs.text()).not.toContain(seedQuestion);
  });

  it('should not read the Seed set when no example is left to check', async function () {
    const embedder = new HashingEmbedder();
    const instance = new WorkedExamplesService(
      captureLogs().logger,
      getConfig(),
      embedder,
      new InMemoryWorkedExamplesSource(''),
      new InMemorySeedSetSource({})
    );

    await instance.build(
      input(jsonl(example({ reviewed: false })), { hash: 'h', entries: [{ id: 's', texts: ['x y z'] }] }),
      corpus(),
      wordCounter,
      CHUNKING
    );

    expect(embedder.embedCalls).toBe(0);
  });

  it('should log every rejection by id and reason and never the text of an example', async function () {
    const logs = captureLogs();
    const { service: instance } = service(logs);

    await instance.build(input(loadFixtureWorkedExamples()), corpus(), wordCounter, CHUNKING);

    const text = logs.text();

    expect(text).toContain('worked example rejected');
    expect(text).toContain('synthetic-credential');
    expect(text).toContain('"reason":"credential"');
    expect(text).toContain('"accepted":2');
    expect(text).not.toContain('SYNTHETICFAKEvalue');
    expect(text).not.toContain('teleport');
    expect(text).not.toContain('latitude');
  });

  it('should split a long fix into several chunks that all carry the question line and the linked page', async function () {
    const { service: instance } = service();
    const fix = Array.from(
      { length: 40 },
      (_, i) => `Step ${i}: check the parameter value number ${i} of the request and compare it with the documentation.`
    ).join('\n\n');

    const { chunks } = await instance.build(input(jsonl(example({ verifiedFix: fix }))), corpus(), wordCounter, {
      maxTokens: 100,
      overlapTokens: 10,
    });

    expect(chunks.length).toBeGreaterThan(1);

    for (const chunk of chunks) {
      expect(chunk.content.split('\n')[0]).toBe('Reviewed fix (Worked example) > Why does my elevation points request fail?');
      expect(chunk).toMatchObject({ kind: 'worked_example', path: '/docs/MapColonies/DEM/Services/elevation', anchor: 'request' });
    }
  });
});

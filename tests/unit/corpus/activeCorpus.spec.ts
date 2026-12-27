import { describe, expect, it } from 'vitest';
import { ActiveCorpus } from '@src/corpus/activeCorpus';
import type { AzimuthCorpus } from '@src/corpus/types';
import { mineOgcTable, OGC_TABLE } from '@src/requestCheck';
import { captureLogs } from '../../helpers/captureLogs';
import { loadRequestCheckCorpus } from '../../helpers/fakes';

interface LogEntry {
  [key: string]: unknown;
  level: number;
  msg: string;
}

const WARN = 40;

function setup(): { active: ActiveCorpus; logs: () => LogEntry[] } {
  const capture = captureLogs();
  return {
    active: new ActiveCorpus(capture.logger),
    logs: () => capture.lines().map((line) => JSON.parse(line) as LogEntry),
  };
}

/** The Corpus with the OGC protocol pages gone, as after a docs restructure the miner does not follow. */
function withoutOgcPages(corpus: AzimuthCorpus): AzimuthCorpus {
  return { ...corpus, version: 'without-ogc-pages', pages: corpus.pages.filter((page) => !page.path.startsWith('/docs/ogc/')) };
}

describe('ActiveCorpus', () => {
  const corpus = loadRequestCheckCorpus();

  it('should mine the OGC table from the Corpus it is handed and hold it with the Corpus', () => {
    const { active, logs } = setup();

    active.publish(corpus);

    const held = active.of(corpus.version);

    expect(held?.corpus).toBe(corpus);
    expect(held?.ogcTable).toEqual(mineOgcTable(corpus));
    expect(held?.ogcTable).not.toBe(OGC_TABLE);
    expect(logs()).toEqual([expect.objectContaining({ msg: 'OGC parameters mined from the corpus', corpusVersion: corpus.version })]);
  });

  it('should mine once per version, though the ingestion hands the Corpus over on every poll', () => {
    const { active, logs } = setup();

    active.publish(corpus);
    const first = active.of(corpus.version)?.ogcTable;
    active.publish(structuredClone(corpus));

    expect(active.of(corpus.version)?.ogcTable).toBe(first);
    expect(logs()).toHaveLength(1);
  });

  it('should fall back to the checked-in table and warn, with ids and the reason only, when the mined table lacks what the standards require', () => {
    const { active, logs } = setup();
    const broken = withoutOgcPages(corpus);

    active.publish(broken);

    expect(active.of(broken.version)?.ogcTable).toBe(OGC_TABLE);

    const [entry] = logs();

    expect(entry).toMatchObject({
      level: WARN,
      msg: 'OGC parameters could not be mined from the corpus, the request check uses the checked-in table',
      corpusVersion: 'without-ogc-pages',
      reason: 'no operation table on the WMTS protocol page',
    });
    expect(Object.keys(entry ?? {}).filter((key) => !['level', 'time', 'pid', 'hostname'].includes(key))).toEqual([
      'msg',
      'corpusVersion',
      'reason',
      'durationMs',
    ]);
  });

  it('should fall back to the checked-in table when mining throws', () => {
    const { active, logs } = setup();
    const unreadable = { ...corpus, version: 'unreadable', pages: [{ path: '/docs/ogc/protocols/ogc-wfs', title: 'WFS', sections: null }] };

    active.publish(unreadable as unknown as AzimuthCorpus);

    expect(active.of('unreadable')?.ogcTable).toBe(OGC_TABLE);
    expect(logs()[0]).toMatchObject({ level: WARN, reason: 'mining threw TypeError' });
  });

  it('should hold nothing for another version, and nothing before a Corpus is handed over', () => {
    const { active } = setup();

    expect(active.of(corpus.version)).toBeUndefined();

    active.publish(corpus);

    expect(active.of('another-version')).toBeUndefined();
  });
});

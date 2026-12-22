import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  extractKvpExamples,
  mineOgcTable,
  mineOgcTableOrFallback,
  OGC_TABLE,
  ogcTableProblem,
  renderOgcTable,
  type CorpusLike,
  type OgcTable,
} from '@src/requestCheck';
import { loadRulesSlice } from './helpers';

const REAL_CORPUS = process.env.AZIMUTH_CORPUS_FILE ?? path.join(os.homedir(), '.cache', 'azimuth-ai', 'azimuth-corpus.json');
const TABLE_FILE = path.join(__dirname, '..', '..', '..', 'src', 'requestCheck', 'ogcTable.ts');

function service(name: string): (typeof OGC_TABLE.services)[number] {
  const found = OGC_TABLE.services.find((candidate) => candidate.service === name);
  if (found === undefined) {
    throw new Error(`no ${name} in the table`);
  }
  return found;
}

function operation(serviceName: string, name: string): (typeof OGC_TABLE.services)[number]['operations'][number] {
  const found = service(serviceName).operations.find((candidate) => candidate.name === name);
  if (found === undefined) {
    throw new Error(`no ${serviceName} ${name} in the table`);
  }
  return found;
}

describe('OGC parameter table', () => {
  it('should be, as the checked-in fallback, what the Corpus slice of the OGC pages mines to', () => {
    const slice = loadRulesSlice();

    if (process.env.UPDATE_OGC_TABLE === '1') {
      writeFileSync(TABLE_FILE, renderOgcTable(mineOgcTable(slice), { corpusVersion: slice.sourceCorpusVersion }));
    }

    expect(mineOgcTable(slice)).toEqual(OGC_TABLE);
  });

  it.skipIf(!existsSync(REAL_CORPUS))('should be mined from the real Corpus without falling back', () => {
    const corpus = JSON.parse(readFileSync(REAL_CORPUS, 'utf-8')) as CorpusLike;

    expect(mineOgcTableOrFallback(corpus).fallbackReason).toBeUndefined();
  });

  describe('the check of a mined table', () => {
    const mined = (): OgcTable => mineOgcTable(loadRulesSlice());
    const without = (table: OgcTable, serviceName: string, change: (entry: OgcTable['services'][number]) => void): OgcTable => {
      const copy = structuredClone(table);
      const entry = copy.services.find((candidate) => candidate.service === serviceName);
      if (entry !== undefined) {
        change(entry);
      }
      return copy;
    };

    it('should accept the checked-in table and the one mined from the slice', () => {
      expect(ogcTableProblem(OGC_TABLE)).toBeUndefined();
      expect(mineOgcTableOrFallback(loadRulesSlice())).toEqual({ table: mined() });
    });

    it('should reject an empty table, a missing service or a service whose protocol page was not read', () => {
      expect(ogcTableProblem({ services: [] })).toBe('no WMTS service');
      expect(ogcTableProblem({ services: mined().services.filter((entry) => entry.service !== 'CSW') })).toBe('no CSW service');
      expect(ogcTableProblem(without(mined(), 'WFS', (entry) => (entry.page = '')))).toBe('no operation table on the WFS protocol page');
    });

    it('should reject a table without an operation or a parameter the OGC standards require', () => {
      const dropOperation = (name: string) => (entry: OgcTable['services'][number]) => {
        entry.operations = entry.operations.filter((operation) => operation.name !== name);
      };
      const dropParam = (operationName: string, param: string) => (entry: OgcTable['services'][number]) => {
        const operation = entry.operations.find((candidate) => candidate.name === operationName);
        if (operation !== undefined) {
          operation.params = operation.params.filter((candidate) => candidate.name !== param);
        }
      };

      expect(ogcTableProblem(without(mined(), 'CSW', dropOperation('GetRecords')))).toBe('no CSW GetRecords operation');
      expect(ogcTableProblem(without(mined(), 'WMTS', dropParam('GetTile', 'TileRow')))).toBe('no TileRow parameter in WMTS GetTile');
      expect(ogcTableProblem(without(mined(), 'WFS', dropParam('GetFeature', 'typeNames')))).toBe('no typeNames parameter in WFS GetFeature');
    });

    it('should fall back to the checked-in table with the reason', () => {
      expect(mineOgcTableOrFallback({ pages: [] })).toEqual({ table: OGC_TABLE, fallbackReason: 'no WMTS service' });
    });
  });

  it('should be mined from the same documented examples whichever way the pages are ordered', () => {
    const slice = loadRulesSlice();

    expect(mineOgcTable({ pages: [...slice.pages].reverse() })).toEqual(OGC_TABLE);
  });

  it('should mine the same table from delimiter rows with one dash and any alignment', () => {
    const variants = ['-', ':-', '-:', ':-:'];
    const delimiterRow = /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/;
    const oneDash = (text: string): string =>
      text
        .split('\n')
        .map((line) => {
          if (!delimiterRow.test(line)) {
            return line;
          }
          const cells = line.trim().slice(1, -1).split('|');
          return `| ${cells.map((_, column) => variants[column % variants.length]).join(' | ')} |`;
        })
        .join('\n');
    const slice = loadRulesSlice();
    const rewritten: CorpusLike = {
      pages: slice.pages.map((page) => ({
        ...page,
        sections: page.sections.map((section) => ({
          ...section,
          blocks: section.blocks.map((block) => (block.type === 'text' && 'text' in block ? { ...block, text: oneDash(block.text) } : block)),
        })),
      })),
    };

    expect(JSON.stringify(rewritten)).not.toContain('| --- |');
    expect(mineOgcTableOrFallback(rewritten)).toEqual({ table: OGC_TABLE });
  });

  it('should hold the 24 key-value examples of the docs: 17 WFS, 6 WMTS and 1 CSW', () => {
    const examples = extractKvpExamples(loadRulesSlice());

    expect(examples).toHaveLength(24);
    expect(OGC_TABLE.services.map((entry) => [entry.service, entry.examples.length])).toEqual([
      ['WMTS', 6],
      ['WFS', 17],
      ['CSW', 1],
    ]);
  });

  it('should hold no credential parameter and no value of the docs that looks like a token', () => {
    const text = JSON.stringify(OGC_TABLE);

    expect(text).not.toMatch(/"name":"(?:token|x-api-key)"/i);
    expect(text).not.toContain('<TOKEN>');
  });

  describe('WFS, from the parameter tables of the WFS page', () => {
    it('should list the service-wide parameters with their values', () => {
      expect(service('WFS').common).toEqual([
        { name: 'service', required: true, values: ['wfs'], source: 'table' },
        { name: 'version', required: true, values: ['1.0.0', '1.1.0', '2.0.0'], source: 'table' },
        { name: 'request', required: true, source: 'table' },
      ]);
    });

    it('should list GetFeature with its required typeNames, its older alias, enums and typed values', () => {
      const getFeature = operation('WFS', 'GetFeature');
      const param = (name: string) => getFeature.params.find((candidate) => candidate.name === name);

      expect(getFeature).toMatchObject({ supported: true, kvp: true, listed: 'table' });
      expect(param('typeNames')).toMatchObject({ required: true, aliases: ['typeName'], source: 'table' });
      expect(param('count')).toMatchObject({ kind: 'integer', aliases: ['maxFeatures'] });
      expect(param('startIndex')).toMatchObject({ kind: 'integer' });
      expect(param('bbox')).toMatchObject({ kind: 'bbox' });
      expect(param('resultType')?.values).toEqual(['results', 'hits']);
      expect(param('outputFormat')?.values).toEqual(['gml2', 'gml3', 'shapefile', 'application/json', 'text/javascript', 'csv']);
      expect(param('exceptions')?.values).toEqual(['text/xml', 'application/json', 'text/javascript']);
    });

    it('should provide only the operations the read-only MapColonies services document', () => {
      const provided = service('WFS')
        .operations.filter((candidate) => candidate.supported)
        .map((candidate) => candidate.name);

      expect(provided).toEqual(['GetCapabilities', 'DescribeFeatureType', 'GetFeature']);
      expect(operation('WFS', 'Transaction').supported).toBe(false);
      expect(operation('WFS', 'GetPropertyValue')).toMatchObject({ supported: false, versions: ['2.0.0'] });
    });
  });

  describe('WMTS, from the examples of the Raster map service page', () => {
    it('should require what every GetTile example has, and nothing for GetCapabilities beyond service and request', () => {
      const required = (name: string): string[] =>
        operation('WMTS', name)
          .params.filter((candidate) => candidate.required)
          .map((candidate) => candidate.name);

      expect(required('GetTile')).toEqual(['Layer', 'Style', 'Format', 'TileMatrixSet', 'TileMatrix', 'TileRow', 'TileCol', 'version']);
      expect(required('GetCapabilities')).toEqual([]);
      expect(
        service('WMTS')
          .common.filter((candidate) => candidate.required)
          .map((candidate) => candidate.name)
      ).toEqual(['service', 'request']);
      expect(service('WMTS').versions).toEqual(['1.0.0']);
    });

    it('should provide GetCapabilities and GetTile only ("all other operations are invalid")', () => {
      expect(
        service('WMTS')
          .operations.filter((candidate) => candidate.supported)
          .map((candidate) => candidate.name)
      ).toEqual(['GetCapabilities', 'GetTile']);
    });
  });

  describe('CSW, from the operations table of the CSW page', () => {
    it('should know which operations are supported and which have a key-value binding', () => {
      expect(operation('CSW', 'Harvest').supported).toBe(false);
      expect(operation('CSW', 'GetRecords')).toMatchObject({ supported: true, kvp: true, listed: 'none' });
      expect(operation('CSW', 'GetRepositoryItem')).toMatchObject({ supported: true, kvp: true });
      expect(operation('CSW', 'Transaction')).toMatchObject({ supported: true, kvp: false });
      expect(operation('CSW', 'GetCapabilities')).toMatchObject({ listed: 'example' });
      expect(service('CSW').versions).toEqual(['2.0.2']);
    });
  });
});

import type { Logger } from '@map-colonies/js-logger';
import { inject, injectable } from 'tsyringe';
import { SERVICES } from '@common/constants';
import type { ConfigType } from '@common/config';
import { findHost, hostMatcher, type HostMatcher } from '@common/hosts';
import { packGroup, type Chunk, type ChunkGroup, type ChunkingOptions } from '@src/corpus/chunking/chunker';
import type { TokenCounter } from '@src/corpus/chunking/textSplitter';
import type { AzimuthCorpus } from '@src/corpus/types';
import type { Embedder } from '@src/embeddings/embedder';
import { findCredential } from './credentialScan';
import { parseWorkedExamples, type ParsedExample, type ParsedFile } from './parse';
import { SeedOverlapChecker } from './seedOverlap';
import type { SeedSetSource, WorkedExamplesSource } from './sources';
import { WORKED_EXAMPLE_HEADER_PREFIX, type LinkTarget, type Rejection, type SeedSetData, type WorkedExamplesFile } from './types';

/** The Worked examples file, fetched and parsed, and the Seed set it is checked against. Their hashes are part of the ingestion fingerprint. */
interface WorkedExamplesInput {
  file: WorkedExamplesFile;
  parsed: ParsedFile;
  seedSet?: SeedSetData;
}

/** What ingesting the examples did, by id (never the text of an example). */
interface WorkedExamplesReport {
  /** The ids of the ingested examples. */
  accepted: string[];
  rejected: Rejection[];
  /** Whether the examples were checked against a Seed set. Without one (`AZIMUTH_SEED_SET`) nothing keeps an example off the Seed set. */
  seedSetChecked: boolean;
}

type WorkedExampleChunk = Omit<Chunk, 'ordinal'>;

const SECTION_SEPARATOR = ' > ';
const SIMILARITY_DECIMALS = 3;
const CREDENTIAL_FINDINGS = {
  redaction: 'a token, key, bearer, password in a URL or the like',
  longMixedRun: 'a long run of letters and digits',
  credentialWord: 'a password, key, token or secret word followed by a value',
} as const;

/** Where a linked page is cited: path to title (and the sections that have a heading id) of every page and API reference page of the Corpus. */
function linkTargets(corpus: AzimuthCorpus): Map<string, { title: string; sections: Map<string, string | undefined> }> {
  const targets = new Map<string, { title: string; sections: Map<string, string | undefined> }>();
  for (const page of corpus.pages) {
    const sections = new Map<string, string | undefined>();
    for (const section of page.sections) {
      if (section.anchor !== undefined) {
        sections.set(section.anchor, section.headingPath.length > 0 ? section.headingPath.join(SECTION_SEPARATOR) : undefined);
      }
    }
    targets.set(page.path, { title: page.title, sections });
  }
  for (const spec of corpus.openapi) {
    if (!targets.has(spec.path)) {
      targets.set(spec.path, { title: spec.title, sections: new Map() });
    }
  }
  return targets;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** The chunk(s) of an example: a context line with the question, then the verified fix. The context line is what marks it as a reviewed fix. */
function exampleChunks(example: ParsedExample, target: LinkTarget, counter: TokenCounter, options: ChunkingOptions): WorkedExampleChunk[] {
  const group: ChunkGroup = {
    path: target.path,
    anchor: target.anchor,
    title: target.title,
    section: target.section,
    kind: 'worked_example',
    header: `${WORKED_EXAMPLE_HEADER_PREFIX}${oneLine(example.question)}`,
    units: [{ text: example.verifiedFix, isCode: false }],
  };
  return packGroup(group, counter, options);
}

/**
 * Loads and vets the Worked examples. An example is ingested only when it is reviewed, carries no credential (the
 * redaction library finds nothing to remove in its question and fix) and no internal host, links to a page (and heading) of the active Corpus, and does not
 * overlap a Seed set question (when `AZIMUTH_SEED_SET` is set). Every rejection is logged by id and reason, never with the text.
 */
@injectable()
class WorkedExamplesService {
  private readonly isInternalHost: HostMatcher;

  public constructor(
    @inject(SERVICES.LOGGER) private readonly logger: Logger,
    @inject(SERVICES.CONFIG) private readonly config: ConfigType,
    @inject(SERVICES.EMBEDDER) private readonly embedder: Embedder,
    @inject(SERVICES.WORKED_EXAMPLES_SOURCE) private readonly source: WorkedExamplesSource,
    @inject(SERVICES.SEED_SET_SOURCE) private readonly seedSetSource: SeedSetSource
  ) {
    this.isInternalHost = hostMatcher(config.get('services.outputGuard.internalHostPatterns'));
  }

  /**
   * Fetches and parses the file, and reads the Seed set. `undefined` when no location is configured.
   * @throws when the file or the Seed set cannot be read, or the file is not a Worked examples file of a supported version
   */
  public async load(): Promise<WorkedExamplesInput | undefined> {
    const file = await this.source.fetch();
    if (file === undefined) {
      return undefined;
    }
    const parsed = parseWorkedExamples(file.text, { portalUrl: this.config.get('services.portal.url') });
    const seedSet = await this.seedSetSource.load();
    return { file, parsed, ...(seedSet !== undefined ? { seedSet } : {}) };
  }

  /** The chunks of the examples that pass every check against `corpus`, and what became of each example. */
  public async build(
    input: WorkedExamplesInput,
    corpus: AzimuthCorpus,
    counter: TokenCounter,
    chunking: ChunkingOptions
  ): Promise<{ chunks: WorkedExampleChunk[]; report: WorkedExamplesReport }> {
    const targets = linkTargets(corpus);
    const rejected: Rejection[] = [...input.parsed.rejected];
    const accepted: { example: ParsedExample; target: LinkTarget }[] = [];

    for (const example of input.parsed.examples) {
      const problem = this.cheapChecks(example, targets);
      if ('rejection' in problem) {
        rejected.push(problem.rejection);
      } else {
        accepted.push({ example, target: problem.target });
      }
    }

    const vetted = await this.rejectSeedSetOverlaps(accepted, input.seedSet, rejected);
    const chunks = vetted.flatMap(({ example, target }) => exampleChunks(example, target, counter, chunking));
    const report: WorkedExamplesReport = {
      accepted: vetted.map(({ example }) => example.id),
      rejected,
      seedSetChecked: input.seedSet !== undefined,
    };
    this.logReport(input.file, report);
    return { chunks, report };
  }

  /** Reviewed, no credential, no internal host, page and heading in the Corpus: the checks that need no embedding. */
  private cheapChecks(example: ParsedExample, targets: ReturnType<typeof linkTargets>): { target: LinkTarget } | { rejection: Rejection } {
    const reject = (reason: Rejection['reason'], detail: string): { rejection: Rejection } => ({
      rejection: { id: example.id, line: example.line, reason, detail },
    });

    if (!example.reviewed) {
      return reject('not_reviewed', '"reviewed" is not true');
    }
    for (const field of ['question', 'verifiedFix'] as const) {
      const finding = findCredential(example[field]);
      if (finding !== undefined) {
        return reject('credential', `"${field}" looks like it has a credential (${CREDENTIAL_FINDINGS[finding]})`);
      }
    }
    for (const field of ['question', 'verifiedFix'] as const) {
      if (findHost(example[field], this.isInternalHost) !== undefined) {
        return reject('internal_host', `"${field}" names an internal host (services.outputGuard.internalHostPatterns)`);
      }
    }
    const page = targets.get(example.linkedPath);
    if (page === undefined) {
      return reject('unknown_page', 'the linked page is not in the active Corpus');
    }
    if (example.linkedAnchor === undefined) {
      return { target: { path: example.linkedPath, title: page.title } };
    }
    if (!page.sections.has(example.linkedAnchor)) {
      return reject('unknown_anchor', 'the linked page has no heading with that anchor');
    }
    return {
      target: {
        path: example.linkedPath,
        anchor: example.linkedAnchor,
        title: page.title,
        ...(page.sections.get(example.linkedAnchor) !== undefined ? { section: page.sections.get(example.linkedAnchor) } : {}),
      },
    };
  }

  private async rejectSeedSetOverlaps<T extends { example: ParsedExample }>(
    candidates: T[],
    seedSet: SeedSetData | undefined,
    rejected: Rejection[]
  ): Promise<T[]> {
    if (seedSet === undefined || candidates.length === 0) {
      return candidates;
    }
    const threshold = this.config.get('services.workedExamples.seedSetSimilarityThreshold');
    const checker = await SeedOverlapChecker.create(seedSet, this.embedder, threshold);
    const kept: T[] = [];
    for (const candidate of candidates) {
      const { overlap, nearMiss: near } = await checker.check(candidate.example.question);
      if (overlap === undefined) {
        kept.push(candidate);
        if (near !== undefined) {
          this.logger.warn({
            msg: 'worked example is close to a Seed set question',
            exampleId: candidate.example.id,
            seedId: near.seedId,
            similarity: Number(near.similarity.toFixed(SIMILARITY_DECIMALS)),
            threshold,
          });
        }
      } else {
        rejected.push({
          id: candidate.example.id,
          line: candidate.example.line,
          reason: 'seed_set_overlap',
          detail:
            overlap.by === 'text'
              ? `its question matches Seed set item ${overlap.seedId} after normalization`
              : `its question is ${(overlap.similarity ?? 0).toFixed(SIMILARITY_DECIMALS)} similar to Seed set item ${overlap.seedId}`,
        });
      }
    }
    return kept;
  }

  private logReport(file: WorkedExamplesFile, report: WorkedExamplesReport): void {
    for (const rejection of report.rejected) {
      this.logger.warn({
        msg: 'worked example rejected',
        exampleId: rejection.id,
        line: rejection.line,
        reason: rejection.reason,
        detail: rejection.detail,
      });
    }
    this.logger.info({
      msg: 'worked examples vetted',
      source: file.location,
      contentHash: file.hash,
      accepted: report.accepted.length,
      rejected: report.rejected.length,
      seedSetChecked: report.seedSetChecked,
    });
    if (!report.seedSetChecked && report.accepted.length > 0) {
      this.logger.warn({
        msg: 'worked examples were NOT checked against the Seed set: AZIMUTH_SEED_SET is not set here, so an example that overlaps it would be ingested',
        accepted: report.accepted.length,
      });
    }
  }
}

export { WorkedExamplesService };
export type { WorkedExamplesInput, WorkedExamplesReport, WorkedExampleChunk };

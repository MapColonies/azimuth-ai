import type { Logger } from '@map-colonies/js-logger';
import type { ConfigType } from '@common/config';
import { assertOutsideGitRepos } from '@common/pathGuard';
import { PROMPT_VERSION } from '@src/answering/prompt';
import { REWRITE_PROMPT_VERSION } from '@src/answering/rewrite';
import { BudgetedChatModel } from '@src/budget/budgetedChatModel';
import type { UsageRecorder } from '@src/budget/budgetService';
import { CachingChatModel, resolveCacheSettings } from './cachingChatModel';
import type { ChatModel } from './chatModel';
import { OpenAiChatModel } from './openAiChatModel';

interface CreateChatModelOptions {
  /** Forces the dev cache off, which every scored eval run does. */
  forceCacheOff?: boolean;
  /**
   * The provider client to use instead of one built from `services.llm` (the engine passes `LIMITS_SERVICES.LLM_CLIENT`, which tests
   * replace). `onAttempt` only applies to a client built here.
   */
  client?: ChatModel;
  /** Called before every request to the provider, fallback attempts included, and not on a cache hit (the eval harness counts them). */
  onAttempt?: (model: string) => void;
  /**
   * Where the token usage of every call that reaches the provider is counted: the daily budget (MAPCO-12499). The cache sits outside
   * this counting, so a cache hit costs no budget.
   */
  usage?: UsageRecorder;
}

/** The origin of the provider URL (no path, no credentials), or undefined when it is not set or not a URL. */
function originOf(baseUrl: string | undefined): string | undefined {
  try {
    return baseUrl === undefined ? undefined : new URL(baseUrl).origin;
  } catch {
    return baseUrl;
  }
}

/**
 * The engine's chat model, built as `[dev response cache] → [daily budget counting] → provider client`:
 * - the provider client: `options.client`, or the OpenAI compatible client from `services.llm`;
 * - wrapped in `BudgetedChatModel` when `options.usage` is given, so every call that reaches the provider (answer, rewrite, eval judge)
 *   counts against the daily budget;
 * - wrapped, outermost, in the dev response cache when `services.llmCache.enabled` says so (development only, never in production or a
 *   scored eval run). A hit replays a stored response without reaching the budget counting, so it costs nothing.
 * @param corpusVersion the version of the active Corpus, part of the cache key
 */
function createChatModel(
  config: ConfigType,
  logger: Logger,
  corpusVersion: () => Promise<string | undefined>,
  options: CreateChatModelOptions = {}
): ChatModel {
  const llm = config.get('services.llm');
  const client = options.client ?? new OpenAiChatModel(llm, logger, options.onAttempt);
  const counted = options.usage !== undefined ? new BudgetedChatModel(client, options.usage, logger) : client;

  const settings = resolveCacheSettings(config.get('services.llmCache'), { forceOff: options.forceCacheOff });
  if (!settings.enabled) {
    return counted;
  }
  // cache files hold full answers (to private Seed set questions in eval runs): never inside a repository
  assertOutsideGitRepos(settings.dir, 'the LLM cache directory (services.llmCache.dir)');
  logger.info({ msg: 'dev LLM response cache is on', dir: settings.dir });
  return new CachingChatModel(counted, {
    dir: settings.dir,
    model: [llm.model ?? '', ...llm.fallbackModels].join(','),
    // both prompts the engine sends: the answer prompt and the rewrite prompt of follow-ups and Hebrew questions
    promptVersion: `${PROMPT_VERSION}+${REWRITE_PROMPT_VERSION}`,
    corpusVersion,
    requestSettings: { origin: originOf(llm.baseUrl), temperature: llm.temperature, maxTokens: llm.maxTokens },
    logger,
  });
}

export { createChatModel };
export type { CreateChatModelOptions };

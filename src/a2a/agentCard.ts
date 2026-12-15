import type { AgentCard } from '@a2a-js/sdk';

/** Where the Agent Card is served (A2A 1.0 and 0.3 use the same well-known path). */
const AGENT_CARD_PATH = '/.well-known/agent-card.json';
/** Where the JSON-RPC endpoint is mounted; the Agent Card advertises it as `services.a2a.publicUrl`. */
const A2A_JSON_RPC_PATH = '/a2a';

/** The A2A protocol versions served: 1.0, and 0.3 through the SDK's compatibility layer. */
const PROTOCOL_VERSIONS = ['1.0', '0.3'] as const;

const SKILL_ID = 'answer-developer-portal-questions';
const API_KEY_SCHEME = 'apiKey';

/** The answer artifact: Markdown text with cited sources as links, and a JSON part with the structured result. */
const OUTPUT_MODES = ['text/markdown', 'application/json'];
const INPUT_MODES = ['text/plain'];

interface AgentCardOptions {
  /** The public URL of the JSON-RPC endpoint. */
  publicUrl: string;
  apiKeyHeader: string;
  /** The developer portal, the source of every answer. */
  portalUrl: string;
  version: string;
}

/**
 * The Agent Card (A2A 1.0): one skill, "Answer MapColonies developer-portal questions" (ADR-0002: the Orchestrator routes on the
 * domain only, the kind of question is AzimuthAI's concern), streaming, no push notifications, and an API key header as the one
 * security scheme. The 0.3 shape is derived from it by the SDK for clients that ask for 0.3.
 */
function buildAgentCard(options: AgentCardOptions): AgentCard {
  return {
    name: 'MapColonies AzimuthAI',
    description:
      'Answers questions about the MapColonies developer portal (services, APIs, authentication, request examples) from the portal content, ' +
      'with links to the pages it used. It explains failing requests that are pasted into the question and suggests a corrected one when it can.',
    supportedInterfaces: PROTOCOL_VERSIONS.map((protocolVersion) => ({
      url: options.publicUrl,
      protocolBinding: 'JSONRPC',
      protocolVersion,
      tenant: '',
    })),
    provider: { organization: 'MapColonies', url: options.portalUrl },
    version: options.version,
    documentationUrl: options.portalUrl,
    capabilities: { streaming: true, pushNotifications: false, extensions: [], extendedAgentCard: false },
    securitySchemes: {
      [API_KEY_SCHEME]: {
        scheme: {
          $case: 'apiKeySecurityScheme',
          value: { location: 'header', name: options.apiKeyHeader, description: 'The API key issued to the Orchestrator' },
        },
      },
    },
    securityRequirements: [{ schemes: { [API_KEY_SCHEME]: { list: [] } } }],
    defaultInputModes: INPUT_MODES,
    defaultOutputModes: OUTPUT_MODES,
    skills: [
      {
        id: SKILL_ID,
        name: 'Answer MapColonies developer-portal questions',
        description:
          'Answers a question about MapColonies services and the developer portal, in English or Hebrew, from the portal content only. ' +
          'The answer is Markdown with the cited portal pages as links, plus a JSON part with the citations, the outcome ' +
          '(answered, not_covered, refused or handoff) and a Suggested request when a pasted request was checked. ' +
          'Follow-up questions continue the conversation of the same contextId (24 hours after its last message).',
        tags: ['mapcolonies', 'developer-portal', 'documentation', 'api', 'troubleshooting'],
        examples: [
          'How do I get the elevation of a point from the DEM service?',
          'Which parameters does a WMTS GetTile request to the raster catalog need?',
          'Why does my WMTS GetCapabilities request return 401?',
          'איך מקבלים רשימה של שכבות רסטר מהקטלוג?',
        ],
        inputModes: INPUT_MODES,
        outputModes: OUTPUT_MODES,
        securityRequirements: [],
      },
    ],
    signatures: [],
  };
}

export { AGENT_CARD_PATH, A2A_JSON_RPC_PATH, PROTOCOL_VERSIONS, SKILL_ID, API_KEY_SCHEME, OUTPUT_MODES, INPUT_MODES, buildAgentCard };

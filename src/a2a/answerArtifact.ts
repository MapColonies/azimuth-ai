import { Role, type Artifact, type Message, type Part } from '@a2a-js/sdk';
import type { DoneEventData } from '@src/answering/events';
import type { Source } from '@src/retrieval/sources';

/** The one artifact of a task: the answer. Streamed chunks and the final replacement share this id. */
const ANSWER_ARTIFACT_ID = 'answer';
const ANSWER_ARTIFACT_NAME = 'answer';

function textPart(text: string, mediaType = 'text/markdown'): Part {
  return { content: { $case: 'text', value: text }, metadata: undefined, filename: '', mediaType };
}

function dataPart(data: Record<string, unknown>): Part {
  return { content: { $case: 'data', value: data }, metadata: undefined, filename: '', mediaType: 'application/json' };
}

/** An artifact chunk while the answer streams: the new text only. */
function answerChunk(delta: string): Artifact {
  return {
    artifactId: ANSWER_ARTIFACT_ID,
    name: ANSWER_ARTIFACT_NAME,
    description: '',
    parts: [textPart(delta)],
    metadata: undefined,
    extensions: [],
  };
}

/** The structured result an Orchestrator can use without parsing the Markdown. */
interface AnswerData extends Record<string, unknown> {
  conversationId: string;
  messageId: string;
  outcome: DoneEventData['outcome'];
  citations: Source[];
  suggestedRequest?: DoneEventData['suggestedRequest'];
}

/**
 * The complete answer, which replaces whatever was streamed: the Markdown text with every cited `[n]` turned into a link to its
 * source and a list of the cited sources below it, and a data part with the citations, the outcome and any Suggested request.
 */
function finalAnswerArtifact(text: string, done: DoneEventData): Artifact {
  const data: AnswerData = {
    conversationId: done.conversationId,
    messageId: done.messageId,
    outcome: done.outcome,
    citations: done.citations,
    ...(done.suggestedRequest !== undefined ? { suggestedRequest: done.suggestedRequest } : {}),
  };
  return {
    artifactId: ANSWER_ARTIFACT_ID,
    name: ANSWER_ARTIFACT_NAME,
    description: 'The answer of MapColonies AzimuthAI, with the portal pages it cites',
    parts: [textPart(withCitationLinks(text, done.citations)), dataPart(data)],
    metadata: undefined,
    extensions: [],
  };
}

// a code block or span (left alone: a `[1]` there is part of the code, not a citation), or a citation marker not already a link
const CODE_OR_MARKER = /(```[\s\S]*?(?:```|$)|`[^`\n]*`)|\[(\d+)\](?!\()/g;

/** Markdown link text must not break out of its brackets. */
function escapeLinkText(text: string): string {
  return text.replace(/([[\]\\])/g, '\\$1');
}

// characters that would end a Markdown link destination early
const LINK_URL_ESCAPES: Record<string, string> = {
  '(': '%28',
  ')': '%29',
  '<': '%3C',
  '>': '%3E',
  ' ': '%20',
  '\t': '%09',
  '\n': '%0A',
  '\r': '%0D',
};

/** A URL that cannot end a Markdown link early: parentheses, angle brackets and white space percent-encoded. */
function linkUrl(url: string): string {
  return url.replace(/[()<> \t\n\r]/g, (char) => LINK_URL_ESCAPES[char] ?? char);
}

function sourceLabel(source: Source): string {
  return source.section !== undefined ? `${source.title} > ${source.section}` : source.title;
}

/**
 * The answer text with each `[n]` of a cited source as the link `[[n]](url)`, and a "Sources" list of the cited sources at the end.
 * Markers of sources that were not cited stay as they are (the answer filter already dropped unknown ones).
 */
function withCitationLinks(text: string, citations: readonly Source[]): string {
  if (citations.length === 0) {
    return text;
  }
  const byId = new Map(citations.map((source) => [source.id, source]));
  const linked = text.replace(CODE_OR_MARKER, (match, code: string | undefined, id: string | undefined) => {
    const source = code === undefined ? byId.get(Number(id)) : undefined;
    return source !== undefined ? `[[${id}]](${linkUrl(source.url)})` : match;
  });
  const list = citations.map((source) => `${source.id}. [${escapeLinkText(sourceLabel(source))}](${linkUrl(source.url)})`);
  return `${linked.trimEnd()}\n\nSources:\n${list.join('\n')}`;
}

/** A message of the agent, e.g. the reason of a failed task. */
function agentMessage(ids: { messageId: string; taskId: string; contextId: string }, text: string, metadata?: Record<string, unknown>): Message {
  return { ...ids, role: Role.ROLE_AGENT, parts: [textPart(text, 'text/plain')], metadata, extensions: [], referenceTaskIds: [] };
}

export { ANSWER_ARTIFACT_ID, textPart, answerChunk, finalAnswerArtifact, withCitationLinks, agentMessage };

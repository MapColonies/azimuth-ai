function contentText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map((part: { text?: unknown }) => (typeof part.text === 'string' ? part.text : '')).join('');
  }
  return '';
}

function lastMessage(messages: readonly { content: unknown }[]): unknown {
  return messages[messages.length - 1]?.content;
}

const HEBREW_LETTERS = /[\u0590-\u05FF]/;

export { contentText, HEBREW_LETTERS, lastMessage };

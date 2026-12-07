-- Conversations, for follow-up questions (MAPCO-12497): the server issues the id, the widget sends it back with the next question.
--
-- Only text that went through the credential removal (src/redaction) is stored: the question as the engine saw it, never the raw
-- message, and the answer as shown to the user. A conversation expires services.conversations.ttlHours (24 h by default) after its
-- last activity; an expired one is treated as unknown (404 conversation_not_found) at once and deleted, with its messages, by the
-- periodic purge.
CREATE TABLE conversations (
  -- issued by the server (a uuid)
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- the start of the latest request, or the end of the latest answered turn
  last_activity_at timestamptz NOT NULL DEFAULT now()
);

-- the purge deletes by age
CREATE INDEX conversations_last_activity_at ON conversations (last_activity_at);

-- Both messages of a turn (the user's question and the answer shown) are written together, once the question was answered; they share
-- the message id of the turn (the one in the sources and done events and in qa_log).
CREATE TABLE messages (
  id bigserial PRIMARY KEY,
  conversation_id text NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  message_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  content text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- the history is the latest few turns of one conversation
CREATE INDEX messages_conversation ON messages (conversation_id, id);

-- The grading log also keeps the English query the search used, and the version of the rewrite prompt that produced it, for the
-- questions that were rewritten (follow-ups and non-English questions). NULL when the message was searched as it was.
ALTER TABLE qa_log ADD COLUMN search_query text;
ALTER TABLE qa_log ADD COLUMN rewrite_prompt_version text;

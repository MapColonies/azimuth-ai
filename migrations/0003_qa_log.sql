-- The grading log: one row per finished question, whatever its outcome, so answers can be graded and the Seed set improved.
--
-- It only ever holds text that went through the credential removal (src/redaction): the question as the engine saw it, never the raw
-- message. Rows are deleted by the periodic purge once they are older than services.qaLog.retentionDays (30 days by default).
CREATE TABLE qa_log (
  id bigserial PRIMARY KEY,
  conversation_id text NOT NULL,
  message_id text NOT NULL,
  -- the question with every credential replaced by <REDACTED>
  question text NOT NULL,
  -- the answer text as streamed to the user (what was shown before a failure or disconnect, for those outcomes)
  answer text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('answered', 'not_covered', 'refused', 'handoff', 'error', 'aborted')),
  -- the cited sources, as sent in the done event: [{ id, title, section?, url, kind }]
  citations jsonb NOT NULL DEFAULT '[]'::jsonb,
  corpus_version text,
  prompt_version text,
  model text,
  asked_at timestamptz NOT NULL,
  finished_at timestamptz NOT NULL DEFAULT now()
);

-- the purge deletes by age
CREATE INDEX qa_log_finished_at ON qa_log (finished_at);
CREATE INDEX qa_log_conversation ON qa_log (conversation_id);

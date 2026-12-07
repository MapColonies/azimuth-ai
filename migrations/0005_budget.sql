-- The daily LLM token budget (MAPCO-12499): one row per UTC day, shared by every replica and every adapter (widget SSE, A2A later).
--
-- Rows are only ever added to with an atomic upsert (INSERT .. ON CONFLICT DO UPDATE SET x = x + excluded.x), so concurrent calls on
-- any number of replicas never lose an update. The day is computed by the engine in UTC, not by the database session.
CREATE TABLE llm_budget_usage (
  day date PRIMARY KEY,
  prompt_tokens bigint NOT NULL DEFAULT 0 CHECK (prompt_tokens >= 0),
  completion_tokens bigint NOT NULL DEFAULT 0 CHECK (completion_tokens >= 0),
  -- LLM calls that were counted
  calls bigint NOT NULL DEFAULT 0,
  -- the part of `calls` whose usage the provider did not report (counted from an estimate of the text sizes)
  estimated_calls bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

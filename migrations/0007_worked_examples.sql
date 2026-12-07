-- Worked examples (MAPCO-12500, ADR-0003): reviewed support questions with their verified fix, embedded next to the Corpus as chunks of
-- kind 'worked_example' in the same ingestion, so a new Corpus version or a changed examples file is still one atomic swap.
--
-- A worked_example chunk is stored with the path, anchor, title and section of the portal page it links to: that page, never the chat the
-- question came from, is what an answer cites.
ALTER TABLE corpus_chunks DROP CONSTRAINT corpus_chunks_kind_check;
ALTER TABLE corpus_chunks ADD CONSTRAINT corpus_chunks_kind_check CHECK (kind IN ('page', 'openapi', 'worked_example'));

-- What the worked examples of an ingestion were built from; a change of either re-ingests (the examples only, the corpus chunks are copied
-- when the corpus itself did not change). Both are null when no examples file is configured.
--   examples_hash: sha256 of the content of the examples file
--   seed_set_hash: sha256 of the content of the Seed set file the examples were checked against (null when none is configured)
ALTER TABLE corpus_ingestions ADD COLUMN examples_hash text;
ALTER TABLE corpus_ingestions ADD COLUMN seed_set_hash text;

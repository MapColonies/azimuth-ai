-- The ingested corpus: one row per ingestion of a corpus version, and its chunks with their embeddings and full text vectors.
--
-- Exactly one ingestion is `active` at a time (partial unique index). A new corpus version is written as a `loading` ingestion, then
-- activated in one transaction (the previous one becomes `retired`) and the retired chunks are deleted afterwards, so searches always
-- see one complete corpus.
CREATE TABLE corpus_ingestions (
  id bigserial PRIMARY KEY,
  corpus_version text NOT NULL,
  -- the model id and dimensions of the stored vectors; a change of either re-ingests the corpus
  embedding_model text NOT NULL,
  embedding_dimensions integer NOT NULL,
  -- version of the chunking rules (CHUNKER_VERSION), a change re-ingests too
  chunker_version integer NOT NULL,
  status text NOT NULL CHECK (status IN ('loading', 'active', 'retired')),
  chunk_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  activated_at timestamptz
);

CREATE UNIQUE INDEX corpus_ingestions_one_active ON corpus_ingestions ((true)) WHERE status = 'active';

CREATE TABLE corpus_chunks (
  id bigserial PRIMARY KEY,
  ingestion_id bigint NOT NULL REFERENCES corpus_ingestions (id) ON DELETE CASCADE,
  ordinal integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('page', 'openapi')),
  -- the portal path (without baseUrl) and heading id the chunk is cited at
  path text NOT NULL,
  anchor text,
  title text NOT NULL,
  section text,
  content text NOT NULL,
  tokens integer NOT NULL,
  -- 'simple' configuration: identifiers such as productSubType or x-api-key are not stemmed
  tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED,
  -- no fixed dimension, so changing the embedding model needs no migration; the corpus is small enough for an exact (index-less)
  -- cosine scan, and every query filters on one ingestion, whose vectors share the model and dimensions
  embedding vector NOT NULL
);

CREATE INDEX corpus_chunks_ingestion_idx ON corpus_chunks (ingestion_id);
CREATE INDEX corpus_chunks_tsv_idx ON corpus_chunks USING gin (tsv);

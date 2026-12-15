-- Baseline of the azimuth-ai schema.
--
-- Migrations never run CREATE EXTENSION: the application role usually lacks the privilege, and the extension is provisioned by the
-- infra (CNPG Database resource / init script of docker-compose.yml). Later migrations use the vector type, so fail clearly right here
-- when it is missing instead of with an obscure "type vector does not exist".
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
    IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
      RAISE EXCEPTION 'the pgvector extension is available but not installed in database "%". A superuser (or the infra) must run: CREATE EXTENSION vector;', current_database();
    ELSE
      RAISE EXCEPTION 'the pgvector extension is not available on this Postgres server. Use an image that ships pgvector, for example pgvector/pgvector:pg15';
    END IF;
  END IF;
END
$$;

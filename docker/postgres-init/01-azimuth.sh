#!/bin/bash
# Runs once, when the data volume is first created (docker-entrypoint-initdb.d). Local development only.
#
#   azimuth         the engine database (npm run start:dev), vector extension installed
#   azimuth_test    the integration tests database, vector extension installed
#   azimuth_noext   a database WITHOUT the vector extension, to exercise the "available but not installed" paths
#
# All three are owned by the non-superuser role "azimuth" (password "azimuth"), like the application role in the dev cluster.
set -euo pipefail

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<-SQL
	CREATE ROLE azimuth LOGIN PASSWORD 'azimuth';
	CREATE DATABASE azimuth OWNER azimuth;
	CREATE DATABASE azimuth_test OWNER azimuth;
	CREATE DATABASE azimuth_noext OWNER azimuth;
SQL

for database in azimuth azimuth_test; do
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$database" -c 'CREATE EXTENSION IF NOT EXISTS vector;'
done

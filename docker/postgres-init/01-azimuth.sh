#!/bin/bash
# Runs once per new data volume, for local development and CI. azimuth_noext deliberately lacks the vector extension (the "available but
# not installed" paths). The owner role azimuth is a non-superuser, like the application role in the dev cluster.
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

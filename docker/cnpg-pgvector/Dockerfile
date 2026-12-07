# CloudNativePG compatible Postgres image with the pgvector extension, for a CloudNativePG cluster that runs the PostGIS image.
#
# The cluster runs ghcr.io/cloudnative-pg/postgis:15-3.5, which ships PostGIS but NOT pgvector, so `CREATE EXTENSION vector` fails there.
# The pgvector/pgvector images used by docker-compose.yml are not CloudNativePG operand images, so the extension is added on top of the
# CloudNativePG image instead (the PGDG apt repository is already configured in it).
#
# FROM is pinned to the digest the cluster runs right now (the status imageID of its Postgres pod), not to the moving
# tag 15-3.5. Why: changing the image of a database that holds other teams' data must change nothing but the added extension. The tag
# 15-3.5 is rebuilt upstream (new PostGIS or Postgres minor, new Debian base), and a rebuilt base can bring another glibc, which changes
# the collation order of any database that uses a glibc locale and silently corrupts its indexes (a reindex would be needed; the default
# database of this cluster was initialised with localeCollate C, which is not affected, but other databases may use other collations), or
# another Postgres minor or PostGIS version. The
# digest is the same bits that already run: Debian bullseye with glibc 2.31, PostgreSQL 15.13 and PostGIS 3.5.2. So no collation or reindex
# risk and no PostGIS upgrade; only postgresql-15-pgvector is added, pinned to the version below (the PGDG archive for bullseye is frozen, so the
# package cannot move under the pin). To move to a newer base later, do it as its own planned upgrade.
#
#   docker build -t <registry>/postgis-pgvector:15.13-3.5.2-pgvector docker/cnpg-pgvector
FROM ghcr.io/cloudnative-pg/postgis@sha256:1ba423156a7ddbbe354dead4e78e17797c3ce48fd3709851a64d751080b5b517

USER root
# the base image is Debian bullseye (EOL), whose PGDG repository moved to the archive host
RUN grep -rl 'apt.postgresql.org' /etc/apt/sources.list /etc/apt/sources.list.d 2>/dev/null \
      | xargs sed -i 's#http://apt.postgresql.org/pub/repos/apt#http://apt-archive.postgresql.org/pub/repos/apt#' \
    && apt-get update \
    && apt-get install -y --no-install-recommends postgresql-15-pgvector=0.8.6-1.pgdg11+1 \
    && rm -rf /var/lib/apt/lists/*
# back to the postgres user of the base image
USER 26

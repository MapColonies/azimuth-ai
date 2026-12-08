FROM node:24.23.0-bookworm AS build


WORKDIR /tmp/buildApp

COPY ./package*.json ./
COPY .husky/ .husky/

# CPU only: skip the CUDA provider that onnxruntime-node's install script would download from nuget.org
ENV ONNXRUNTIME_NODE_INSTALL=skip
RUN npm ci
COPY . .
RUN npm run build
# the embedding model is baked into the image, so the cluster needs no egress to the HuggingFace hub
RUN npm run model:download -- --cache-dir ./models

# Debian (glibc) and not Alpine (musl): onnxruntime-node, used by the embeddings, ships glibc-only binaries
FROM node:24.23.0-bookworm-slim AS production

RUN apt-get update \
    && apt-get install -y --no-install-recommends dumb-init \
    && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
ENV SERVER_PORT=8080
ENV ONNXRUNTIME_NODE_INSTALL=skip
ENV EMBEDDINGS_CACHE_DIR=/usr/src/app/models
ENV EMBEDDINGS_ALLOW_REMOTE_MODELS=false


WORKDIR /usr/src/app

COPY --chown=node:node package*.json ./
COPY .husky/ .husky/

# onnxruntime-node ships every platform's runtime; keep only this one. (onnxruntime-web stays: the node build of
# @huggingface/transformers imports it.) Same layer as npm ci, or the bytes stay in the image.
RUN npm ci --omit=dev \
    && npm cache clean --force \
    && arch="$(node -p process.arch)" \
    && for napi in node_modules/onnxruntime-node/bin/napi-v*; do \
         find "$napi" -mindepth 1 -maxdepth 1 ! -name linux -exec rm -rf {} + \
         && find "$napi/linux" -mindepth 1 -maxdepth 1 ! -name "$arch" -exec rm -rf {} +; \
       done

COPY --chown=node:node --from=build /tmp/buildApp/dist .
COPY --chown=node:node ./config ./config
COPY --chown=node:node --from=build /tmp/buildApp/models ./models
# DEMO ONLY: the deterministic fake LLM (plain Node, no dependencies), run by the optional `fakeLlm` sidecar of the Helm chart
COPY --chown=node:node ./scripts/fake-llm ./scripts/fake-llm


USER node
EXPOSE 8080
CMD ["dumb-init", "node", "--import", "./instrumentation.mjs", "./index.js"]

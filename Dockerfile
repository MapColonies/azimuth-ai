FROM node:24 AS build


WORKDIR /tmp/buildApp

COPY ./package*.json ./
COPY .husky/ .husky/

RUN npm ci
COPY . .
RUN npm run build
# the embedding model is baked into the image, so the cluster needs no egress to the HuggingFace hub
RUN npm run model:download -- --cache-dir ./models

# Debian (glibc) and not Alpine (musl): onnxruntime-node, used by the embeddings, ships glibc-only binaries
FROM node:24-slim AS production

RUN apt-get update \
    && apt-get install -y --no-install-recommends dumb-init \
    && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
ENV SERVER_PORT=8080
# read the model baked in below, never download it at runtime
ENV EMBEDDINGS_CACHE_DIR=/usr/src/app/models
ENV EMBEDDINGS_ALLOW_REMOTE_MODELS=false


WORKDIR /usr/src/app

COPY --chown=node:node package*.json ./
COPY .husky/ .husky/

# onnxruntime-node ships every platform plus CUDA and TensorRT providers; this CPU-only pod keeps only its own platform's runtime.
# (onnxruntime-web stays: the node build of @huggingface/transformers imports it.) Same layer as npm ci, or the bytes stay in the image.
RUN npm ci --omit=dev \
    && npm cache clean --force \
    && arch="$(node -p process.arch)" \
    && for napi in node_modules/onnxruntime-node/bin/napi-v*; do \
         find "$napi" -mindepth 1 -maxdepth 1 ! -name linux -exec rm -rf {} + \
         && find "$napi/linux" -mindepth 1 -maxdepth 1 ! -name "$arch" -exec rm -rf {} + \
         && rm -f "$napi/linux/$arch"/libonnxruntime_providers_cuda.so "$napi/linux/$arch"/libonnxruntime_providers_tensorrt.so; \
       done

# dist holds the compiled app together with ./migrations and ./openapi3.yaml
COPY --chown=node:node --from=build /tmp/buildApp/dist .
COPY --chown=node:node ./config ./config
COPY --chown=node:node --from=build /tmp/buildApp/models ./models
# DEMO ONLY: the deterministic fake LLM (plain Node, no dependencies), run by the optional `fakeLlm` sidecar of the Helm chart
COPY --chown=node:node ./scripts/fake-llm ./scripts/fake-llm


USER node
EXPOSE 8080
CMD ["dumb-init", "node", "--import", "./instrumentation.mjs", "./index.js"]

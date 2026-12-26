# YakkBot as a server: run it in the cloud (a VPS, a home server, Umbrel) and use it from your phone,
# your PC and any browser. See deploy/cloud/README.md for the one-command setup with https.
#
#   docker build -t yakkbot .
#   docker run -d -p 8787:8787 -v yakkbot-data:/data -e YAKK_PASSWORD='a long passphrase' yakkbot
#
# Settings are the same as .env.example (pass them with -e or an env file). Data lives in /data.
# LOCAL_MODELS=0 leaves out llama.cpp (cloud models only, a smaller image).

# ---- build: the chat app and the one-file server (the same file the phone app runs) ----
FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --no-audit --no-fund --loglevel=error
COPY . .
RUN npm run build -w web && node server/bundle.mjs

# ---- llama.cpp's server, for models on this machine (Settings > On-device models) ----
FROM debian:bookworm-slim AS llama
ARG TARGETARCH
ARG LLAMA_TAG=b12017
ARG LOCAL_MODELS=1
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl unzip && rm -rf /var/lib/apt/lists/*
# llama.cpp's own release files (no GitHub API, which limits anonymous calls): .tar.gz in newer releases, .zip before.
RUN mkdir -p /opt/llama /tmp/llama && cd /tmp/llama && got="" && if [ "$LOCAL_MODELS" = 1 ]; then \
      case "$TARGETARCH" in amd64) arch=x64 ;; arm64) arch=arm64 ;; *) arch='' ;; esac; \
      base="https://github.com/ggml-org/llama.cpp/releases/download/$LLAMA_TAG/llama-$LLAMA_TAG-bin-ubuntu-$arch"; \
      if [ -n "$arch" ] && curl -fsSL -o l.tgz "$base.tar.gz"; then tar -xzf l.tgz && got="$base.tar.gz"; \
      elif [ -n "$arch" ] && curl -fsSL -o l.zip "$base.zip"; then unzip -q l.zip && got="$base.zip"; fi; \
    fi; \
    if [ -n "$got" ]; then \
      bin="$(find /tmp/llama -name llama-server -type f | head -1)"; dir="$(dirname "$bin")"; \
      cp "$bin" /opt/llama/ && find "$dir" -maxdepth 1 -name '*.so*' -exec cp -P {} /opt/llama/ \; ; \
      echo "$LLAMA_TAG $got" > /opt/llama/VERSION; \
    else echo "No llama.cpp build for ${TARGETARCH:-this machine}: cloud models only" > /opt/llama/VERSION; fi; \
    rm -rf /tmp/llama

# ---- the server ----
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends tini ca-certificates curl git python3 libgomp1 libcurl4 libssl3 \
    && rm -rf /var/lib/apt/lists/* && mkdir -p /data && chown node:node /data
WORKDIR /opt/yakkbot
COPY --from=build /src/server/dist-bundle/ ./server/
COPY --from=build /src/server/box ./box
COPY --from=build /src/web/dist ./web
COPY --from=llama /opt/llama /opt/llama
COPY LICENSE THIRD_PARTY_NOTICES.md ./
ENV YAKK_PLATFORM=cloud \
    YAKK_HOME=/data \
    YAKK_WEB_DIST=/opt/yakkbot/web \
    HOST=0.0.0.0 \
    PORT=8787 \
    LD_LIBRARY_PATH=/opt/llama \
    NODE_ENV=production \
    NODE_NO_WARNINGS=1
RUN if [ -x /opt/llama/llama-server ]; then ln -s /opt/llama/llama-server /usr/local/bin/llama-server; fi
USER node
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s CMD curl -fsS http://127.0.0.1:8787/api/health >/dev/null || exit 1
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--disable-warning=ExperimentalWarning", "/opt/yakkbot/server/server.mjs"]

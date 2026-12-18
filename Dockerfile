# PopRecord: one image with the API server (Node, no dependencies) and the built web app.
#   docker build -t poprecord .        (or: docker compose up -d, see compose.yaml)
# Data (projects, takes, mixes, config.json) lives in /app/data: mount a volume there.

FROM node:24-slim AS build
WORKDIR /src
COPY package.json package-lock.json tsconfig.base.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci --no-audit --no-fund
COPY apps apps
RUN npm run build && find apps/web/dist -name '*.map' -delete

FROM node:24-slim
# flac: lossless, smaller copies of the media for listening (made on first request)
# python3: writes Logic Pro projects (server/logic/build_logicx.py, stdlib only)
RUN apt-get update && apt-get install -y --no-install-recommends flac python3 \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /src/apps/server/src /app/server
COPY --from=build /src/apps/web/dist /app/web
RUN mkdir -p /app/data && chown node:node /app/data
ENV NODE_ENV=production PORT=8080 POPRECORD_DATA=/app/data POPRECORD_WEB=/app/web
USER node
EXPOSE 8080
VOLUME /app/data
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "--disable-warning=ExperimentalWarning", "/app/server/main.ts"]

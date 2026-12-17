# PopRecord: Node server (no dependencies: type stripping + node:sqlite) serving the API and the
# built web app. Build context = the staged folder (server/, web/) written by scripts/deploy-vibe.ts.
FROM node:24-slim
# flac: lossless, smaller copies of the media for listening (made on first request)
# python3: writes Logic Pro projects (server/logic/build_logicx.py, stdlib only)
RUN apt-get update && apt-get install -y --no-install-recommends flac python3 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY server/ /app/server/
COPY web/ /app/web/
RUN mkdir -p /app/data && chown node:node /app/data
ENV NODE_ENV=production PORT=8080 POPRECORD_DATA=/app/data POPRECORD_WEB=/app/web
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "--disable-warning=ExperimentalWarning", "/app/server/main.ts"]

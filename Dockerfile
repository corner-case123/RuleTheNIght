# Night Watch: zero runtime dependencies, Node 24 runs the TypeScript sources directly (type stripping).
# Runs as root on purpose: Fly volumes mount root-owned at /data and the WAL must be writable.
FROM node:24-slim
ENV NODE_ENV=production PORT=8080 WAL_PATH=/data/wal.jsonl
WORKDIR /app
COPY package.json ./
COPY src ./src
RUN mkdir -p /data
EXPOSE 8080
CMD ["node", "--max-old-space-size=200", "src/server.ts"]

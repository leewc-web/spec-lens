FROM node:22-slim

# git: the indexer reads the commit SHA and the tracked file list of the mounted repo.
# safe.directory: the mounted repo is owned by the host user, not the container user.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && git config --system --add safe.directory '*'

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY tsconfig.json ./
COPY src ./src

CMD ["npx", "tsx", "src/bot.ts"]

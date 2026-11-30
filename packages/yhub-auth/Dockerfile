# y/hub for Primer's live documents. y/hub is installed unmodified from npm
# (AGPL-3.0, its own process); this image only adds Primer's auth plugin and
# entry script. Build context: this directory.

# y/hub depends on uWebSockets.js from GitHub (pinned to a commit in the
# lockfile), so the install stage needs git. uWS needs glibc 2.38+ (trixie).
FROM node:24-trixie AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:24-trixie-slim
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
ENV NODE_ENV=production \
    PORT=4400 \
    # Browsers send Primer's cookies on the upgrade; uws refuses header blocks
    # over 4 KiB by default. uws reads this once at load, so it must be env.
    UWS_HTTP_MAX_HEADERS_SIZE=32768
EXPOSE 4400
USER node
# init-db is idempotent: it creates y/hub's database and tables if missing.
CMD ["sh", "-c", "node node_modules/@y/hub/bin/init-db.js && exec node src/server.js"]

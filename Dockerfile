# ─── Stage 1: Install all deps + build TypeScript ────────────────────────────
FROM node:20-alpine AS builder

# Prisma's engines need OpenSSL on Alpine (musl); without it engine loading
# fails with "Error loading shared library" / libssl detection warnings.
RUN apk add --no-cache openssl

WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY prisma ./prisma
RUN npm run db:generate
COPY . .
RUN npm run build

# ─── Stage 2: Production-only image ──────────────────────────────────────────
FROM node:20-alpine AS runner

# OpenSSL for the Prisma query/schema engines at runtime (see builder stage).
RUN apk add --no-cache openssl

ENV NODE_ENV=production
ENV PORT=3000

WORKDIR /app

# The app runs Prisma schema sync on startup, so the runtime image needs the
# Prisma CLI available without downloading it via npx at container boot.
# Prisma is in dependencies so --omit=dev keeps it while omitting all test and dev tooling.
COPY package*.json ./
RUN npm ci --omit=dev

# Copy built output + Prisma schema from builder
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/prisma ./prisma

# Copy the persisted-query allow-list: in production the GraphQL endpoint
# only runs queries whose hash is in persisted-queries.json, resolved from
# the working directory — without this a Docker deploy would refuse every
# query even though the loader logic is correct.
COPY --from=builder /app/persisted-queries.json ./persisted-queries.json

# Generate the Prisma client into this stage's node_modules — the fresh `npm ci`
# above installs @prisma/client but not the generated client, so the app crashed
# on boot with "@prisma/client did not initialize yet".
RUN npm run db:generate

# Set ownership to non-root node user and switch execution context to node
RUN chown -R node:node /app
USER node

# Healthcheck against the liveness probe endpoint
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:${PORT:-3000}/healthz || exit 1

CMD ["node", "dist/index.js"]

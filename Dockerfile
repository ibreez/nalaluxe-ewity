# syntax=docker/dockerfile:1

# Stage 1: Install dependencies and build the React/Vite storefront bundle
FROM node:22-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY index.html vite.config.ts tsconfig.json ./
COPY public ./public
COPY src ./src
COPY firebase-applet-config.json ./

RUN npm run build

# Stage 2: Production runtime container
FROM node:22-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080

# Keep installed dependencies (including tsx and top-level server imports) matching the lockfile
COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/firebase-applet-config.json ./firebase-applet-config.json
COPY --from=builder /app/tsconfig.json ./tsconfig.json
COPY server.ts ./server.ts
COPY server ./server

# Ensure non-root execution (built-in node user in node:22-slim)
RUN chown -R node:node /app
USER node

EXPOSE 8080

# Invoke Node directly so Cloud Run SIGTERM triggers graceful shutdown in server.ts
CMD ["node", "--import", "tsx", "server.ts"]

# syntax=docker/dockerfile:1

# Stage 1: Install all dependencies (including build-only Vite/Tailwind/TypeScript) and build frontend
FROM node:22-slim AS builder
WORKDIR /app

COPY package.json package-lock.json .npmrc ./
RUN npm ci

COPY index.html vite.config.ts tsconfig.json ./
COPY public ./public
COPY src ./src
COPY firebase-applet-config.json ./

RUN npm run build

# Stage 2: Minimal production runtime (production dependencies + tsx loader, no Vite/TypeScript/Tailwind)
FROM node:22-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080

COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev && npm cache clean --force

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

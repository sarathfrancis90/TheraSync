# Single-container build: the API process also serves the compiled SPA.
#
# This is the deployment target for a public demo — one image, no database
# attached, no orchestration. With DATABASE_URL unset the API falls back to its
# in-memory store (see backend/store.js), which is fine for a demo and wrong for
# real intake records. Use docker-compose.yml for the full Postgres stack.

FROM node:20-alpine AS frontend
WORKDIR /app
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

FROM node:20-alpine
WORKDIR /app
COPY backend/package*.json ./
RUN npm ci --omit=dev
COPY backend/ ./
COPY --from=frontend /app/build ./public

ENV PORT=8080
EXPOSE 8080
# Run as the unprivileged user the base image already provides.
USER node
CMD ["node", "server.js"]

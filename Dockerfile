# syntax=docker/dockerfile:1
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY mock-core ./mock-core
RUN npm run build

FROM node:22-slim AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node migrations ./migrations
# Department definitions and their geometry (sos-relay-PRD.md §18.2). DEPARTMENTS_FILE picks the file.
COPY --chown=node:node departments.json departments.local.json ./
COPY --chown=node:node departments ./departments
COPY --chown=node:node data/grid3/states.json ./data/grid3/states.json
COPY --chown=node:node package.json ./
USER node
EXPOSE 3000 3001
# Override the command to migrate (node dist/src/db/migrate.js) or run the mock Core (node dist/mock-core/main.js).
CMD ["node", "dist/src/main.js"]

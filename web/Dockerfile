# Odysseus Fleet web application — Linux x86-64 runtime image.
# Build context: web/ (see .release/linux-x86.json).

FROM node:22.12-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . .
RUN npm run build

FROM node:22.12-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    ODYSSEUS_WEB_HOST=0.0.0.0 \
    ODYSSEUS_WEB_PORT=8765
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts \
    && chown -R node:node /app
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node server ./server
USER node
EXPOSE 8765
CMD ["node", "server/main.mjs"]

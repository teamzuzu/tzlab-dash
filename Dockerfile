FROM node:26-bookworm-slim

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && npm cache clean --force \
    && install -d -o node -g node /data

COPY server.js icons.js artwork.js discovery.js image-input.js ./
COPY public/ ./public/

ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 DB_FILE=/data/dashboard.sqlite
USER node
VOLUME ["/data"]
EXPOSE 3000
CMD ["node", "server.js"]

FROM node:24.21.0-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY index.html vite.config.js ./
COPY src ./src
COPY public ./public
RUN npm run build:books && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:24.21.0-bookworm-slim AS runtime
ENV NODE_ENV=production \
    NODE_OPTIONS=--max-old-space-size=512 \
    MINUTE_BOOK_HOST=0.0.0.0 \
    MINUTE_BOOK_DATA_DIR=/data \
    MINUTE_BOOK_PORT=4318
WORKDIR /app
RUN mkdir /data && chown node:node /data && chmod 700 /data
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node server ./server
COPY --chown=node:node scripts ./scripts
COPY --chown=node:node package.json ./package.json
COPY --chown=node:node artifacts/opentin-minute-book-bridge.zip ./artifacts/opentin-minute-book-bridge.zip
USER node
EXPOSE 4318
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "const u=new URL(process.env.MINUTE_BOOK_PUBLIC_ORIGIN);require('node:http').get({hostname:'127.0.0.1',port:4318,path:'/api/auth/session',headers:{Host:u.host}},r=>{r.resume();process.exit(r.statusCode===200?0:1)}).on('error',()=>process.exit(1))"
CMD ["node", "server/index.mjs"]

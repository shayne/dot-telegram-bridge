FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
WORKDIR /opt/telegram/app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit \
    && npm cache clean --force \
    && install -d -o 10001 -g 10001 -m 0700 /data \
    && ln -s /data ./data
COPY *.mjs ./

ENV LISTEN_HOST=0.0.0.0 DB_PATH=/data/bridge.sqlite
EXPOSE 3000
USER 10001:10001
CMD ["node", "server.mjs"]

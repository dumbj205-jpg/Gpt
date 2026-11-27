FROM node:24-bookworm-slim
ENV NODE_ENV=production PORT=8080
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates python3 \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global @railway/cli@5.63.4 \
    && railway --version
COPY package.json server.mjs ./
COPY lib/ ./lib/
COPY public/ ./public/
COPY scripts/ ./scripts/
EXPOSE 8080
CMD ["node", "server.mjs"]

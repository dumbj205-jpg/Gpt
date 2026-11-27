FROM node:24-bookworm-slim
ENV NODE_ENV=production PANEL_DATA_DIR=/data PORT=8080
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates python3 && rm -rf /var/lib/apt/lists/*
COPY package.json ./
COPY . .
EXPOSE 8080
CMD ["node", "server.mjs"]

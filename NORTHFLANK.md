# Discord Bot Hosting Panel — Northflank edition

This version hosts the private web panel on Northflank and deploys each Discord bot as a separate Northflank **combined service**. It does not use Railway.

## 1. Create the panel service

1. Push this folder to a GitHub repository.
2. In Northflank, create a project and create a combined service from that repository.
3. Select the Dockerfile build option and set the Dockerfile path to `/Dockerfile`.
4. Expose the panel's internal port `8080` over HTTP.
5. Attach a persistent volume mounted at `/data`; keep one panel replica so its SQLite database and drafts remain consistent.
6. Add the environment variables below, then deploy.

## 2. Panel environment variables

- `PANEL_PASSWORD`: private password, at least 14 characters.
- `PANEL_NORTHFLANK_TOKEN`: Northflank API token with permission to read project services, create builds, update service variables, restart services, view logs, and view metrics.
- `PANEL_NORTHFLANK_PROJECT_ID`: the Northflank project ID that will contain bot services.
- `PANEL_NORTHFLANK_STAGE_ID`: optional stage/environment ID. Leave blank if you do not want to restrict the panel to one stage.
- `PANEL_PUBLIC_URL`: the panel's public HTTPS URL, with no trailing slash. Northflank's builder uses a short-lived, random, one-time build-bundle URL served by the panel.
- `PANEL_DATA_DIR=/data` and `PORT=8080`.

Keep the Northflank API token private. Do not put it in a bot's environment variables or commit it to GitHub.

## 3. Create bot services

For each bot, create a separate Northflank **combined service** in the configured project/stage. Configure it to build from a Dockerfile at `/Dockerfile`, with one deployment instance and a deployment plan available to your account. Attach a persistent volume to any bot that needs files or database state to survive restarts, and mount it at the path that bot expects. Copy the service ID and paste it into the bot's Startup page in the panel. The panel can list services in the configured project to help select the ID.

Import the bot's ZIP, configure its runtime/start command, add the Discord token under Variables, and choose Deploy. The panel creates a tar build bundle and asks Northflank to build that service.

## 4. What is supported

- Separate bot services, source imports and editing, runtime detection, environment variables, Dockerfile builds, deployment history/status, runtime/build logs, service restart, and CPU/memory/network/disk metrics.
- Source snapshots remain stored in the panel's persistent volume.
- Start, stop, and restart use Northflank service controls. Northflank volume backup/restore is not implemented in this edition; manage volume backups in the Northflank dashboard.
- Northflank build/deployment states differ from Railway, so status and history details may be less granular.

## 5. Health check and storage

The panel responds to `GET /health`. Keep the panel at one replica and retain the `/data` volume; without persistent storage, drafts, sessions, and source snapshots can be lost on redeploy.

## Local development

Use Node.js 24 or newer and Python 3.11 or newer. Copy `.env.example` to `.env`, fill in the variables, then run `npm start`. Set `PANEL_LOCAL=1` for local HTTP cookie behavior.

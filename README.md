# Discord Bot Hosting Panel — Northflank edition

This password-protected web panel runs on Northflank and deploys each Discord bot as a separate Northflank **combined service**.

## 1. Create the panel service

1. Create a **Combined service** in Northflank. Select the GitHub repository `dumbj205-jpg/Gpt` and branch `main`.
2. Select **Dockerfile**. Set the Dockerfile path to `/Dockerfile` and the build context to `/`.
3. Configure a public **HTTP** port on container port `8080`. Northflank provides the HTTPS address for the panel. For an HTTP health check, use port `8080` and path `/health`.
4. Attach a persistent volume mounted at `/data` and run one panel instance. The volume stores the SQLite database, sessions, drafts, and source snapshots.
5. Set the runtime variables below, then deploy.

## 2. Panel environment variables

| Runtime variable | Value |
| --- | --- |
| `PANEL_PASSWORD` | A unique password at least 14 characters long. |
| `PANEL_NORTHFLANK_TOKEN` | An API token with access to the bot project and permission to read services, start builds, update variables, control services, and view logs and metrics. |
| `PANEL_NORTHFLANK_PROJECT_ID` | The Northflank project ID that will contain the bot services. |
| `PANEL_PUBLIC_URL` | The panel's HTTPS URL, with no trailing slash. The builder uses it to fetch short-lived bot build bundles. |
| `PANEL_NORTHFLANK_STAGE_ID` | Optional stage ID. Leave blank to use the project without a stage filter. |
| `PANEL_DATA_DIR` | `/data`, the Docker default. |
| `PORT` | `8080`, the Docker default. |

Store the panel password and API token in the panel service's **Runtime Variables**. The `.env.example` file lists the variable names.

## 3. Create bot services

For each bot, create a separate Northflank **combined service** in the configured project or stage. Set its build source to **Bundle** and its build type to **Dockerfile**, with path `/Dockerfile` and context `/`. Use one instance and a deployment plan available to your account. Attach a persistent volume at the path the bot uses if it stores files or database state. Copy the service ID into the bot's **Startup** page in the panel, or select it from the panel's service list.

Import the bot's ZIP, configure its runtime/start command, add the Discord token under Variables, and choose Deploy. The panel creates a tar build bundle and asks Northflank to build that service.

## 4. What is supported

- Separate bot services, source imports and editing, runtime detection, environment variables, Dockerfile builds, deployment history/status, runtime/build logs, service restart, and CPU/memory/network/disk metrics.
- Source snapshots remain stored in the panel's persistent volume.
- Start, stop, and restart use Northflank service controls. Manage volume backups and restores in the Northflank dashboard.

## Local development

Use Node.js 24 or newer and Python 3.11 or newer. Copy `.env.example` to `.env`, set a local `PANEL_PASSWORD`, and add `PANEL_LOCAL=1`. Set `PANEL_DATA_DIR=.panel-data` for local storage. Run `node --env-file=.env server.mjs` and open `http://localhost:8080`.

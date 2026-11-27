# Discord Bot Hosting Panel

Run a password-protected website on Railway to manage your Discord bot services. The panel handles ZIP imports, file edits, bot variables, deployments, logs, and source backups.

## Deploy the website

1. In [Railway](https://railway.com/), choose **New Project → Deploy from GitHub Repo**. Select `dumbj205-jpg/Gpt` and branch `main`. Railway builds the root `Dockerfile` and uses the settings in `railway.toml`.
2. Open the panel service's **Variables** tab. Add `PANEL_PASSWORD` with a unique password at least 14 characters long. Apply the changes.
3. Attach a volume to the panel service at `/data`. The volume stores drafts, the SQLite database, and saved source versions. The service runs with one replica.
4. In **Settings → Networking → Public Networking**, choose **Generate Domain**. Use the generated HTTPS URL to sign in. The health check is `/health`. If you specify a target port manually, set both the target port and the service variable `PORT` to `8080`.

## Connect your bot services

1. In your Railway project's production environment, add an **Empty Service** for each bot. The panel and bot services can use the same project.
2. Open the bot project's **Settings → Tokens** and create a **Project Token** for that environment. Set it as `PANEL_RAILWAY_TOKEN` in the panel service's **Variables** tab and apply the change. The panel uses Railway's service ID to keep its own service out of the bot controls.
3. Sign in to the panel, choose **Add instance**, and upload your bot ZIP under **Files**. Check the detected runtime, project root, and start command under **Startup**. Link the bot's empty Railway service there.
4. Under **Variables**, enter your Discord bot token and any required configuration. **Test Connection** verifies the Discord Application ID. Save your variables and select **Deploy Changes**.
5. Use **Console → Build logs** to follow the build. **Runtime logs** show the bot's startup. Use **Start**, **Stop**, and **Restart** to manage the linked service.

The **Deployments** tab lists saved source versions. **Backups** can create and export source snapshots, and can back up an attached bot volume when available. **Usage** shows Railway metrics.

## Storage and the Free plan

- The Railway Free plan supports one project, up to three services, and one 0.5 GB volume. Use the volume for the panel's drafts and SQLite database. A bot needs its own attached volume to keep file-based state between redeploys.
- Free services share $1 of monthly usage. Building and running extra services draws on that allowance. Railway pauses services when the allowance runs out.
- The Sentry preset uses `RAILWAY_VOLUME_MOUNT_PATH` for `SENTRY_DATA_DIR` when the bot has a volume. Set the data path a custom bot expects in that bot's variables.
- Node.js, Python, and mixed projects can choose their runtime and command in **Startup**. The Sentry and XR presets include FFmpeg. XR's optional media packages can exceed Free plan limits.

[Railway Free plan](https://docs.railway.com/pricing/free-plan) · [Railway volumes](https://docs.railway.com/volumes)

## Local preview

Install Node.js 24 or later and Python 3.11 or later. Copy `.env.example` to `.env`, fill in `PANEL_PASSWORD`, and add `PANEL_LOCAL=1`.

```bash
node --env-file=.env server.mjs
```

Open [localhost:8080](http://localhost:8080). Local drafts go in `.panel-data`. To exercise Railway deployment controls locally, install the [Railway CLI](https://docs.railway.com/cli) and set `PANEL_RAILWAY_TOKEN`.

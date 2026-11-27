import { createServer } from 'node:http';
import { createReadStream, createWriteStream } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseEnv } from 'node:util';
import { PanelError, digest, redact, safeEqual, runProcess } from './lib/common.mjs';
import { Workspace, ZIP_LIMIT, ASSET_LIMIT, MIB } from './lib/workspace.mjs';
import { Northflank } from './lib/northflank.mjs';
import { detect, validateStartup, writeRecipe } from './lib/runtime.mjs';

const publicDir = fileURLToPath(new URL('./public/', import.meta.url));
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const serviceIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9-]{1,62}$/;
const snowflake = /^\d{16,22}$/;
const pending = new Set(['INITIALIZING', 'QUEUED', 'PENDING', 'BUILDING', 'DEPLOYING', 'WAITING', 'IN_PROGRESS']);
const running = new Set(['SUCCESS', 'SLEEPING']);
const sessionLifetime = 12 * 60 * 60;

function assert(condition, message, status = 400) {
  if (!condition) throw new PanelError(status, message);
}

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function body(req, max = 256 * 1024) {
  if (Number(req.headers['content-length']) > max) throw new PanelError(413, 'The request is too large.');
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > max) throw new PanelError(413, 'The request is too large.');
    chunks.push(chunk);
  }
  let parsed;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new PanelError(400, 'Send a valid JSON request.'); }
  assert(parsed && typeof parsed === 'object' && !Array.isArray(parsed), 'Send a JSON object.');
  return parsed;
}

async function receive(req, target, max, allowEmpty = false) {
  if (Number(req.headers['content-length']) > max) throw new PanelError(413, 'The file exceeds the upload size limit.');
  let length = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, done) {
      length += chunk.length;
      if (length > max) done(new PanelError(413, 'The file exceeds the upload size limit.'));
      else done(null, chunk);
    },
  });
  await pipeline(req, limiter, createWriteStream(target, { flags: 'wx', mode: 0o600 }));
  assert(allowEmpty || length > 0, 'Choose a non-empty ZIP.');
}

function attachment(res, path, name, type, size) {
  const safeName = name.replace(/[^a-zA-Z0-9._ -]/g, '_').slice(0, 160) || 'download';
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Disposition': 'attachment; filename="' + safeName + '"',
    ...(size !== undefined ? { 'Content-Length': size } : {}),
  });
  return pipeline(createReadStream(path), res);
}

function cleanName(name) {
  const value = typeof name === 'string' ? name.trim() : '';
  assert(value.length >= 1 && value.length <= 64 && !/[\x00-\x1f]/.test(value), 'Enter a name up to 64 characters.');
  return value;
}

function emptyOrId(value, label) {
  assert(typeof value === 'string', 'Enter a valid ' + label + '.');
  const id = value.trim();
  assert(!id || snowflake.test(id), 'Enter a valid ' + label + '.');
  return id;
}

function variableKey(key) {
  return /^[A-Za-z_][A-Za-z0-9_]{0,95}$/.test(key) &&
    !/^(?:NORTHFLANK_|PANEL_)/.test(key) && !['__proto__', 'constructor', 'prototype'].includes(key);
}

async function discordApplication(token) {
  assert(typeof token === 'string' && /^[\w.-]{35,180}$/.test(token), 'Paste a Discord bot token from the Bot tab in the Developer Portal.');
  let response;
  try {
    response = await fetch('https://discord.com/api/v10/applications/@me', {
      headers: { Authorization: 'Bot ' + token }, signal: AbortSignal.timeout(10_000), redirect: 'error',
    });
  } catch {
    throw new PanelError(502, 'Discord could not be reached. Check the connection and retry.');
  }
  if (response.status === 401 || response.status === 403) throw new PanelError(400, 'Discord rejected this bot token.');
  if (response.status === 429) throw new PanelError(429, 'Discord is rate limiting checks. Wait briefly and retry.');
  if (!response.ok) throw new PanelError(502, 'Discord could not verify the application.');
  const { id, name } = await response.json();
  assert(typeof id === 'string' && snowflake.test(id), 'Discord did not return an Application ID.', 502);
  return { id, name: String(name ?? 'Discord bot').slice(0, 100) };
}

function getReadiness(lines) {
  let discord = 'Awaiting log';
  let slash = 'Awaiting log';
  for (const { message } of lines) {
    if (/XR Node\.js gateway connected|logged in as|Connected as |Discord gateway ready|bot is (?:online|ready)/i.test(message)) {
      discord = 'Connected';
    }
    if (/invalid token|token.?invalid|disallowed intents|privileged intent.*(?:missing|denied)|4014|discord.*login.*fail/i.test(message)) {
      discord = 'Connection error';
    }
    if (/Reconciled \d+ .*slash commands|Synced \d+ .*slash commands|registered \d+ .*slash commands/i.test(message)) {
      slash = 'Synced';
    }
    if (/Slash reconciliation incomplete|could not sync (?:global |guild )?commands|slash.*registration.*failed/i.test(message)) {
      slash = 'Sync error';
    }
  }
  return { discord, slash };
}

export function createPanel({ password, dataDir, local = false, provider, testDiscord = discordApplication }) {
  assert(typeof password === 'string' && password.length >= 14 && password.length <= 256,
    'Set PANEL_PASSWORD to a private password with at least 14 characters.');
  const workspace = new Workspace(dataDir);
  const jobs = new Map();
  const attempts = new Map();
  const bundleFiles = new Map();
  const publicUrl = String(process.env.PANEL_PUBLIC_URL || '').replace(/\/$/, '');
  const cookieName = local ? 'bot-panel' : '__Host-bot-panel';
  const cookieAttributes = 'Path=/; HttpOnly; SameSite=Strict' + (local ? '' : '; Secure');
  const protectedValues = [password, provider.token];
  const db = workspace.db;
  db.prepare('DELETE FROM sessions WHERE expires <= ?').run(Date.now());

  function session(req) {
    const raw = req.headers.cookie?.split(';').map(value => value.trim())
      .find(value => value.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
    if (!raw || !/^[A-Za-z0-9_-]{43}$/.test(raw)) return null;
    const id = digest(password + ':' + raw);
    const row = db.prepare('SELECT expires FROM sessions WHERE id = ?').get(id);
    return row && row.expires > Date.now() ? id : null;
  }

  function limitLogin(req) {
    const now = Date.now();
    for (const [key, item] of attempts) if (item.expires < now) attempts.delete(key);
    const key = (local ? req.socket.remoteAddress : req.headers['x-real-ip'] || req.socket.remoteAddress) ?? 'unknown';
    let record = attempts.get(key);
    if (!record) {
      record = { expires: now + 15 * 60_000, count: 0 };
      attempts.set(key, record);
    }
    assert(record.count < 8 && attempts.size <= 2_500, 'Too many sign-in attempts. Wait 15 minutes and try again.', 429);
    record.count += 1;
    return () => attempts.delete(key);
  }

  async function scopeFor(instance) {
    assert(instance.serviceId && instance.scope, 'Link an empty Northflank combined service under Startup first.', 409);
    const scope = await provider.scope();
    assert(instance.scope.projectId === scope.projectId && instance.scope.environmentId === scope.environmentId,
      'The Northflank project or stage changed. Relink this instance.', 409);
    return scope;
  }

  function northflankLink(instance) {
    if (!instance.scope || !instance.serviceId) return null;
    return 'https://app.northflank.com/s/project/' + instance.scope.projectId + '/services/' + instance.serviceId;
  }

  function reconcile(instance, deployments) {
    const known = new Map(deployments.map(row => [row.id, row]));
    for (const release of workspace.releases(instance)) {
      if (release.status === 'BACKUP' || release.status === 'UPLOAD_FAILED') continue;
      let deployment = known.get(release.deploymentId);
      if (!deployment && !release.deploymentId) {
        const label = 'Bot Panel ' + release.id;
        deployment = deployments.find(row => JSON.stringify(row.meta ?? {}).includes(label));
        if (!deployment && !jobs.has(instance.id) && ['UPLOADING', 'SUBMITTED'].includes(release.status)) {
          const prior = new Set(release.before ?? []);
          const newer = deployments.filter(row => !prior.has(row.id) &&
            Date.parse(row.createdAt) >= Date.parse(release.createdAt) - 2000 &&
            Date.parse(row.createdAt) < Date.parse(release.createdAt) + 360_000);
          if (newer.length === 1) deployment = newer[0];
        }
      }
      if (deployment && (release.status !== deployment.status || release.deploymentId !== deployment.id)) {
        workspace.updateRelease(instance, release.id, {
          deploymentId: deployment.id,
          status: deployment.status,
          successful: release.successful || running.has(deployment.status),
        });
      } else if (!deployment && !jobs.has(instance.id) &&
          ['UPLOADING', 'SUBMITTED'].includes(release.status) &&
          Date.now() - Date.parse(release.createdAt) > 360_000) {
        workspace.updateRelease(instance, release.id, {
          status: 'UNCONFIRMED',
          note: 'The panel could not match the build to a Northflank deployment. Check Northflank before deploying again.',
        });
      }
    }
  }

  async function overview(instance) {
    const result = {
      northflankUrl: northflankLink(instance), status: instance.serviceId ? 'Unavailable' : 'Draft',
      active: null, latest: null, uploading: jobs.has(instance.id),
    };
    if (!instance.serviceId || !provider.configured) return result;
    try {
      await scopeFor(instance);
      const deployments = await provider.deployments(instance.serviceId);
      reconcile(instance, deployments);
      const publicDeployment = row => row ? { id: row.id, status: row.status, createdAt: row.createdAt } : null;
      const active = deployments.find(row => row.kind !== 'build' && (row.active || running.has(row.status)));
      const latest = deployments[0];
      return { ...result, status: result.uploading ? 'UPLOADING' : active ? 'SUCCESS' : latest?.status ?? 'Ready to deploy',
        active: publicDeployment(active), latest: publicDeployment(latest) };
    } catch (error) {
      return { ...result, message: error instanceof PanelError ? error.message : 'Could not read Northflank status.' };
    }
  }

  async function deploy(instance, input) {
    await scopeFor(instance);
    assert(!jobs.has(instance.id), 'This instance is already uploading a release.', 409);
    const deployments = await provider.deployments(instance.serviceId, true);
    assert(!deployments.some(row => pending.has(row.status) || row.status === 'IN_PROGRESS'), 'A Northflank build or deployment is still in progress. Wait for it to finish first.', 409);
    reconcile(instance, deployments);
    const old = input.releaseId ? workspace.release(instance, input.releaseId) : null;
    const source = old ? join(workspace.releaseRoot(instance, old.id), 'source') : workspace.draft(instance);
    const options = old?.options ?? instance.options;
    const release = await workspace.snapshot(instance, {
      source, options, status: 'UPLOADING', label: old ? 'Redeploy ' + old.label : 'Draft ' + instance.revision,
    });
    const location = workspace.releaseRoot(instance, release.id);
    try {
      await writeRecipe(location, options, instance.variableNames);
      workspace.updateRelease(instance, release.id, { before: deployments.map(row => row.id) });
    } catch (error) {
      await workspace.deleteRelease(instance, release);
      throw error;
    }

    const job = Promise.resolve().then(async () => {
      let temporary;
      let bundleKey;
      try {
        for (const [key, item] of bundleFiles) {
          if (item.expires < Date.now()) {
            bundleFiles.delete(key);
            await rm(item.temporary, { recursive: true, force: true }).catch(() => {});
          }
        }
        temporary = await workspace.scratch();
        const archivePath = join(temporary, 'bot-release.tar');
        const packed = await runProcess('python3', [fileURLToPath(new URL('./scripts/archive.py', import.meta.url)), 'tar', location, archivePath], { timeout: 120_000 });
        if (packed.code !== 0) throw new PanelError(500, 'The bot source bundle could not be prepared.');
        if (!publicUrl || !/^https:\/\//i.test(publicUrl)) throw new PanelError(503, 'Set PANEL_PUBLIC_URL to the public HTTPS URL of this panel before deploying bots.');
        bundleKey = randomBytes(32).toString('hex');
        const bundleUrl = publicUrl + '/_bundles/' + bundleKey;
        bundleFiles.set(bundleKey, { path: archivePath, expires: Date.now() + 30 * 60_000, temporary });
        const deploymentId = await provider.upload(instance.serviceId, location, release.id, bundleUrl);
        const latest = workspace.release(instance, release.id);
        if (!latest.deploymentId) {
          workspace.updateRelease(instance, release.id, { status: 'SUBMITTED', deploymentId });
        }
      } catch (error) {
        if (bundleKey) bundleFiles.delete(bundleKey);
        if (temporary) await rm(temporary, { recursive: true, force: true }).catch(() => {});
        const latest = workspace.release(instance, release.id);
        if (!latest.deploymentId) {
          workspace.updateRelease(instance, release.id, {
            status: 'UPLOAD_FAILED',
            note: redact(error instanceof PanelError ? error.message : 'The upload did not finish.', protectedValues),
          });
        }
      } finally {
        jobs.delete(instance.id);
      }
    });
    jobs.set(instance.id, job);
    return release;
  }

  async function power(instance, action) {
    assert(['start', 'stop', 'restart'].includes(action), 'Unknown instance action.');
    await scopeFor(instance);
    assert(!jobs.has(instance.id), 'Wait for the current upload to reach Northflank.', 409);
    const deployments = await provider.deployments(instance.serviceId, true);
    reconcile(instance, deployments);
    const active = deployments.find(row => row.kind !== 'build' && (row.active || running.has(row.status)));
    const building = deployments.filter(row => pending.has(row.status));
    if (action === 'stop') {
      for (const deployment of building) await provider.action(instance.serviceId, deployment.id, 'cancel');
      const current = active;
      if (current) {
        await provider.action(instance.serviceId, current.id, 'stop');
        workspace.save(instance, { resumeId: current.id });
      }
      return;
    }
    assert(!building.length, 'A Northflank deployment is still in progress.', 409);
    if (action === 'restart') {
      assert(active, 'Start the bot before restarting it.', 409);
      await provider.action(instance.serviceId, active.id, 'restart');
      return;
    }
    if (active) return;
    const stored = workspace.releases(instance).find(release => release.successful && release.deploymentId)?.deploymentId;
    const previous = instance.resumeId || stored || deployments.find(row => row.status === 'REMOVED')?.id;
    if (previous) {
      await provider.action(instance.serviceId, previous, 'start');
    } else {
      await deploy(instance, {});
    }
  }

  async function saveVariables(instance, input) {
    await scopeFor(instance);
    const text = typeof input.envText === 'string' ? input.envText : '';
    assert(Buffer.byteLength(text) <= 64 * 1024, 'Paste up to 64 KiB of environment variables.');
    let imported;
    try { imported = parseEnv(text); } catch { throw new PanelError(400, 'Check the .env syntax and try again.'); }
    if (!Object.keys(imported).length && text.split(/\r?\n/).some(line => line.trim() && !line.trim().startsWith('#'))) {
      throw new PanelError(400, 'Use one NAME=value assignment per variable.');
    }
    let token = typeof input.token === 'string' ? input.token.trim() : '';
    let applicationId = emptyOrId(input.applicationId ?? instance.applicationId, 'Discord Application ID');
    let guildId = emptyOrId(input.guildId ?? instance.guildId, 'Discord Server ID');
    const variables = Object.create(null);
    for (const [key, value] of Object.entries(imported)) {
      assert(variableKey(key), 'One of the variable names is reserved or invalid.');
      assert(!value.includes('\x00') && Buffer.byteLength(value) <= 16_384, 'Keep each value within 16 KiB.');
      variables[key] = value;
    }
    assert(Object.keys(variables).length <= 100, 'Save at most 100 variables at a time.');
    const tokenKey = instance.options.tokenKey;
    const tokenKeys = [tokenKey, 'DISCORD_BOT_TOKEN', 'DISCORD_TOKEN', 'BOT_TOKEN'];
    const tokenAlias = tokenKeys
      .find(key => typeof variables[key] === 'string' && variables[key]);
    for (const key of tokenKeys) if (variables[key] === '') delete variables[key];
    token ||= tokenAlias ? variables[tokenAlias].trim() : '';
    if (token) {
      const application = await testDiscord(token);
      assert(!applicationId || application.id === applicationId, 'The Application ID belongs to a different bot token.');
      applicationId = application.id;
      variables[tokenKey] = token;
    }
    if (!applicationId) {
      const candidate = variables.DISCORD_APPLICATION_ID || variables.DISCORD_CLIENT_ID || '';
      applicationId = emptyOrId(candidate, 'Discord Application ID');
    }
    if (!guildId) guildId = emptyOrId(variables.DISCORD_GUILD_ID || '', 'Discord Server ID');
    if (applicationId) {
      variables.DISCORD_APPLICATION_ID = applicationId;
      variables.DISCORD_CLIENT_ID = applicationId;
    }
    if (guildId || instance.guildId) variables.DISCORD_GUILD_ID = guildId;
    if (Object.keys(variables).length) await provider.putVariables(instance.serviceId, variables);
    return workspace.save(instance, {
      applicationId, guildId,
      variableNames: [...new Set([...instance.variableNames, ...Object.keys(variables)])].sort(),
    });
  }

  async function route(req, res) {
    const url = new URL(req.url, 'http://panel.local');
    const path = url.pathname;
    const method = req.method;
    if (method === 'GET' && path.startsWith('/_bundles/')) {
      const key = path.slice('/_bundles/'.length);
      const item = bundleFiles.get(key);
      if (!item || item.expires < Date.now()) {
        if (item) { bundleFiles.delete(key); await rm(item.temporary, { recursive: true, force: true }).catch(() => {}); }
        throw new PanelError(404, 'Build bundle expired. Start the deployment again.');
      }
      res.writeHead(200, { 'Content-Type': 'application/x-tar', 'Content-Disposition': 'attachment; filename="bot-release.tar"' });
      await pipeline(createReadStream(item.path), res);
      return;
    }
    if (method === 'GET' && path === '/health') return json(res, 200, { ok: true });
    if (['GET', 'HEAD'].includes(method) && ['/', '/app.js', '/styles.css'].includes(path)) {
      const type = path === '/' ? 'text/html' : path.endsWith('.js') ? 'text/javascript' : 'text/css';
      res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
      res.end(method === 'HEAD' ? undefined : await readFile(join(publicDir, path === '/' ? 'index.html' : path.slice(1))));
      return;
    }
    if (!['GET', 'HEAD'].includes(method)) {
      assert(req.headers['x-panel-action'] === '1' && req.headers['sec-fetch-site'] !== 'cross-site',
        'Open the panel directly to submit changes.', 403);
    }

    if (method === 'POST' && path === '/api/login') {
      const clearAttempt = limitLogin(req);
      const input = await body(req, 4096);
      assert(typeof input.password === 'string' && input.password.length <= 256 && safeEqual(input.password, password),
        'Incorrect password.', 401);
      clearAttempt();
      const old = session(req);
      if (old) db.prepare('DELETE FROM sessions WHERE id = ?').run(old);
      db.prepare('DELETE FROM sessions WHERE expires <= ?').run(Date.now());
      const key = randomBytes(32).toString('base64url');
      db.prepare('INSERT INTO sessions VALUES (?, ?)').run(digest(password + ':' + key), Date.now() + sessionLifetime * 1000);
      res.setHeader('Set-Cookie', cookieName + '=' + key + '; Max-Age=' + sessionLifetime + '; ' + cookieAttributes);
      return json(res, 200, { ok: true });
    }
    const sessionId = session(req);
    assert(sessionId, 'Sign in to open your hosting panel.', 401);
    if (method === 'POST' && path === '/api/logout') {
      db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
      res.setHeader('Set-Cookie', cookieName + '=; Max-Age=0; ' + cookieAttributes);
      return json(res, 200, { ok: true });
    }
    if (method === 'GET' && path === '/api/panel') {
      return json(res, 200, { instances: workspace.list(), northflankConfigured: provider.configured, zipMiB: ZIP_LIMIT / MIB });
    }
    if (method === 'GET' && path === '/api/northflank/services') {
      const services = await provider.services();
      return json(res, 200, { services });
    }
    if (method === 'POST' && path === '/api/instances') {
      const input = await body(req);
      return json(res, 201, { instance: await workspace.create(cleanName(input.name)) });
    }

    const match = /^\/api\/instances\/([a-f0-9-]{36})(?:\/(.+))?$/.exec(path);
    assert(match && uuid.test(match[1]), 'Page not found.', 404);
    const [, id, action] = match;
    const instance = workspace.get(id);
    const lock = callback => workspace.locked(id, callback);
    if (method === 'GET' && action === 'status') return json(res, 200, await overview(instance));
    if (method === 'GET' && action === 'files') return json(res, 200, { files: await workspace.files(instance) });
    if (method === 'GET' && action === 'file') return json(res, 200, await workspace.readFile(instance, url.searchParams.get('path')));
    if (method === 'GET' && action === 'download') {
      const filePath = url.searchParams.get('path');
      const { file, size } = await workspace.downloadFile(instance, filePath);
      return attachment(res, file, basename(filePath), 'application/octet-stream', size);
    }
    if (method === 'GET' && action === 'export') {
      const temporary = await workspace.scratch();
      try {
        const releaseId = url.searchParams.get('release');
        const exportPath = join(temporary, 'project.zip');
        const name = await lock(async current => {
          const release = releaseId ? workspace.release(current, releaseId) : null;
          await workspace.export(release ? join(workspace.releaseRoot(current, release.id), 'source') :
            workspace.draft(current), exportPath);
          return current.name + (release ? '-' + release.id.slice(0, 8) : '') + '.zip';
        });
        await attachment(res, exportPath, name, 'application/zip');
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
      return;
    }
    if (method === 'GET' && action === 'releases') {
      const status = await overview(instance);
      return json(res, 200, { releases: workspace.releases(instance), status });
    }
    if (method === 'GET' && action === 'logs') {
      await scopeFor(instance);
      const type = url.searchParams.get('type') === 'build' ? 'build' : 'runtime';
      const builds = await provider.deployments(instance.serviceId);
      const deploymentId = url.searchParams.get('deployment') ||
        (type === 'runtime' ? builds.find(item => item.kind !== 'build' && item.active)?.id : builds.find(item => item.kind === 'build')?.id) || builds[0]?.id;
      if (!deploymentId) return json(res, 200, { logs: [], readiness: getReadiness([]) });
      assert(builds.some(item => item.id === deploymentId), 'That deployment does not belong to this service.', 404);
      const logs = (await provider.logs(instance.serviceId, deploymentId, type)).map(entry =>
        ({ ...entry, message: redact(entry.message, protectedValues) }));
      return json(res, 200, { logs, deploymentId, readiness: type === 'runtime' ? getReadiness(logs) : null });
    }
    if (method === 'GET' && action === 'metrics') {
      await scopeFor(instance);
      return json(res, 200, { metrics: await provider.metrics(instance.serviceId), northflankUrl: northflankLink(instance) });
    }
    if (method === 'GET' && action === 'backups') {
      await scopeFor(instance);
      const [volume] = await provider.volumesFor(instance.serviceId);
      const backups = volume ? await provider.backups(volume.id) : [];
      return json(res, 200, { volume, backups, northflankUrl: northflankLink(instance) });
    }
    if (method === 'GET' && action === 'variables') {
      await scopeFor(instance);
      const names = await provider.variableNames(instance.serviceId);
      return json(res, 200, { names: [...new Set([...names, ...instance.variableNames])].sort() });
    }

    if (method === 'POST' && action === 'link') {
      const { serviceId } = await body(req);
      assert(typeof serviceId === 'string' && serviceIdPattern.test(serviceId), 'Paste a valid Northflank Service ID.');
      return lock(async current => {
        assert(!jobs.has(id), 'Wait for the current upload before relinking.', 409);
        const scope = await provider.scope();
        await provider.service(serviceId);
        return json(res, 200, { instance: workspace.save(current, {
          serviceId, scope, resumeId: null,
          ...(current.serviceId !== serviceId ? { variableNames: [], applicationId: '', guildId: '' } : {}),
        }) });
      });
    }
    if (method === 'POST' && action === 'settings') {
      const input = await body(req);
      const options = validateStartup(input.options);
      const name = cleanName(input.name);
      return lock(async current => json(res, 200, { instance: workspace.save(current, {
        name, options, revision: current.revision + 1,
      }) }));
    }
    if (method === 'POST' && action === 'detect') {
      return lock(async current => json(res, 200, { options: await detect(workspace.draft(current)) }));
    }
    if (method === 'POST' && (action === 'import' || action === 'asset')) {
      const temporary = await workspace.scratch();
      try {
        const target = join(temporary, 'upload');
        await receive(req, target, action === 'import' ? ZIP_LIMIT : ASSET_LIMIT, action === 'asset');
        return await lock(async current => {
          if (action === 'import') {
            return json(res, 200, await workspace.import(current, target));
          }
          await workspace.uploadFile(current, url.searchParams.get('path'), target);
          return json(res, 201, { ok: true });
        });
      } finally {
        await rm(temporary, { recursive: true, force: true }).catch(() => {});
      }
    }
    if (method === 'PUT' && action === 'file') {
      const input = await body(req, 5 * MIB);
      return lock(async current => json(res, 200, await workspace.saveFile(current, input)));
    }
    if (method === 'POST' && action === 'file-action') {
      const input = await body(req);
      return lock(async current => {
        await workspace.fileAction(current, input);
        return json(res, 200, { ok: true });
      });
    }
    if (method === 'POST' && action === 'discord-test') {
      const input = await body(req, 4096);
      const app = await testDiscord(typeof input.token === 'string' ? input.token.trim() : '');
      const entered = emptyOrId(input.applicationId ?? '', 'Discord Application ID');
      assert(!entered || entered === app.id, 'The Application ID belongs to a different bot token.');
      return json(res, 200, { application: app });
    }
    if (method === 'POST' && action === 'variables') {
      const input = await body(req);
      return lock(async current => json(res, 200, { instance: await saveVariables(current, input) }));
    }
    if (method === 'POST' && action === 'deploy') {
      const input = await body(req);
      return lock(async current => json(res, 202, { release: await deploy(current, input) }));
    }
    if (method === 'POST' && action === 'power') {
      const input = await body(req);
      return lock(async current => {
        await power(current, input.action);
        return json(res, 200, { ok: true });
      });
    }
    if (method === 'POST' && action === 'snapshot') {
      const input = await body(req);
      return lock(async current => {
        const label = cleanName(input.label || 'Source backup');
        const release = await workspace.snapshot(current, {
          source: workspace.draft(current), options: current.options, label, status: 'BACKUP',
        });
        return json(res, 201, { release });
      });
    }
    if (method === 'POST' && (action === 'restore' || action === 'delete-snapshot')) {
      const input = await body(req);
      return lock(async current => {
        const release = workspace.release(current, input.releaseId);
        if (action === 'restore') return json(res, 200, await workspace.restore(current, release));
        assert(!jobs.has(id), 'Wait for the upload before deleting a snapshot.', 409);
        await workspace.deleteRelease(current, release);
        return json(res, 200, { ok: true });
      });
    }
    if (method === 'POST' && action === 'volume-backup') {
      return lock(async current => {
        await scopeFor(current);
        const [volume] = await provider.volumesFor(current.serviceId);
        assert(volume, 'Attach a Northflank volume to this bot first.', 409);
        await provider.backup(volume.id);
        return json(res, 202, { ok: true });
      });
    }
    throw new PanelError(404, 'Page not found.');
  }

  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (!local) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    route(req, res).catch(error => {
      if (res.headersSent || res.destroyed) {
        res.destroy();
        return;
      }
      if (error instanceof PanelError) return json(res, error.status, { error: redact(error.message, protectedValues) });
      console.error('Panel operation failed', error.code || error.name);
      return json(res, 500, { error: 'The panel could not complete that action. Check available storage and the panel’s Northflank logs.' });
    });
  });
  server.requestTimeout = 295_000;
  server.headersTimeout = 20_000;
  server.on('close', () => db.close());
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const local = process.env.PANEL_LOCAL === '1';
  const port = Number(process.env.PORT || 3000);
  try {
    const provider = new Northflank(process.env.PANEL_NORTHFLANK_TOKEN, process.env.PANEL_NORTHFLANK_PROJECT_ID, process.env.PANEL_NORTHFLANK_STAGE_ID || '');
    const dataDir = resolve(process.env.PANEL_DATA_DIR ?? (local ? '.panel-data' : '/data'));
    const server = createPanel({ password: process.env.PANEL_PASSWORD, dataDir, local, provider });
    server.listen(port, local ? '127.0.0.1' : '0.0.0.0', () => console.log('Bot Hosting Panel listening on port ' + port));
  } catch (error) {
    console.error(error instanceof PanelError ? error.message : 'Could not start the bot panel. Check the storage volume and environment variables.');
    process.exitCode = 1;
  }
}

import { readFile, stat, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { PanelError, redact } from './common.mjs';

export const runtimeNames = {
  node: 'Node.js', python: 'Python', hybrid: 'Node.js + Python',
  sentry: 'Sentry', xr: 'XR Original Node'
};

const nodeVersions = new Set(['22', '24', '26']);
const pythonVersions = new Set(['3.11', '3.12', '3.13', '3.14']);
const restartPolicies = new Set(['ON_FAILURE', 'NEVER', 'ALWAYS']);

export const defaults = {
  runtime: 'node', root: '', start: '', build: '', node: '24', python: '3.12',
  restart: 'ON_FAILURE', media: false, tokenKey: 'DISCORD_TOKEN', legacyEnv: false,
  xrFull: false,
};

async function isFile(root, file) {
  return (await stat(join(root, file)).catch(() => null))?.isFile() ?? false;
}

export async function detect(root) {
  let manifest = {};
  try { manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')); } catch {}
  const pythonFiles = ['requirements.txt', 'pyproject.toml', 'main.py', 'bot.py', 'start.py'];
  const python = (await Promise.all(pythonFiles.map(file => isFile(root, file)))).some(Boolean);
  const node = await isFile(root, 'package.json');
  const nodeMain = manifest.scripts?.start
    ? 'npm start'
    : 'node ' + (await isFile(root, 'index.js') ? 'index.js' : 'bot.js');
  if (manifest.name === '@workspace/sentry-bot') {
    return { ...defaults, runtime: 'sentry', start: 'npm start', node: '22', media: true };
  }
  if (manifest.name === 'xr-original-node-gateway' && python) {
    return { ...defaults, runtime: 'xr', start: 'npm start', media: true, tokenKey: 'DISCORD_BOT_TOKEN' };
  }
  if (node) return { ...defaults, runtime: python ? 'hybrid' : 'node', start: nodeMain };
  if (python) {
    for (const file of ['main.py', 'bot.py', 'start.py', 'app.py']) {
      if (await isFile(root, file)) return { ...defaults, runtime: 'python', start: 'python ' + file };
    }
    return { ...defaults, runtime: 'python', start: '' };
  }
  if (await isFile(root, 'app.py')) return { ...defaults, runtime: 'python', start: 'python app.py' };
  return { ...defaults, start: await isFile(root, 'index.js') ? 'node index.js' : '' };
}

export function validateStartup(input) {
  const fields = { ...defaults, ...input };
  if (!Object.hasOwn(runtimeNames, fields.runtime) || !nodeVersions.has(fields.node) ||
      !pythonVersions.has(fields.python) || !restartPolicies.has(fields.restart)) {
    throw new PanelError(400, 'Choose a listed runtime version and restart policy.');
  }
  const root = String(fields.root ?? '').trim();
  if (root && (root.length > 350 || /[\\:\x00-\x1f]/.test(root) ||
      root.split('/').some(part => !part || part === '..' || part === '.'))) {
    throw new PanelError(400, 'Enter a folder path inside the bot project.');
  }
  const start = String(fields.start ?? '').trim();
  const build = String(fields.build ?? '').trim();
  if (start.length > 800 || /[\x00-\x1f]/.test(start) || build.length > 8_000 || build.includes('\x00')) {
    throw new PanelError(400, 'The start command must fit on one line. The build command may be up to 8,000 characters.');
  }
  if (redact(start) !== start || redact(build) !== build) {
    throw new PanelError(400, 'Store credentials in the Variables tab and reference them from your bot.');
  }
  const tokenKey = String(fields.tokenKey ?? '').trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,95}$/.test(tokenKey) || tokenKey.startsWith('RAILWAY_') || tokenKey.startsWith('PANEL_')) {
    throw new PanelError(400, 'Enter a valid bot token variable name.');
  }
  return {
    runtime: fields.runtime, root, start, build, node: fields.node, python: fields.python,
    restart: fields.restart, tokenKey, legacyEnv: fields.legacyEnv === true,
    media: fields.media === true, xrFull: fields.xrFull === true,
  };
}

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

const envWriter = `import json
import os

keys = os.environ.get("PANEL_DOTENV_KEYS", "").split(",")
values = (f"{key}={json.dumps(os.environ[key], ensure_ascii=False)}"
          for key in keys if key and key in os.environ)
if keys and keys[0]:
    fd = os.open(".env", os.O_CREAT | os.O_TRUNC | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as target:
        target.write("\\n".join(values) + "\\n")
`;

export async function writeRecipe(releaseRoot, options, envKeys) {
  const source = join(releaseRoot, 'source');
  const project = join(source, options.root);
  if (!(await stat(project).catch(() => null))?.isDirectory()) {
    throw new PanelError(400, 'The startup project folder does not exist in the draft.');
  }
  if (!options.start) throw new PanelError(400, 'Set a start command under Startup before deploying.');
  const python = ['python', 'hybrid', 'xr'].includes(options.runtime);
  const node = options.runtime !== 'python';
  const mixed = python && node;
  const media = options.media || ['sentry', 'xr'].includes(options.runtime);
  const setup = [];
  if (node) {
    setup.push('if [ -f package-lock.json ] || [ -f npm-shrinkwrap.json ]; then npm ci --include=dev; elif [ -f package.json ]; then npm install --include=dev; fi');
  }
  if (options.runtime === 'xr') {
    setup.push(options.xrFull
      ? 'python install.py --cpu'
      : 'python install.py --core');
  } else if (python) {
    setup.push('if [ -f requirements.txt ]; then python -m pip install --no-cache-dir -r requirements.txt; elif [ -f pyproject.toml ]; then python -m pip install --no-cache-dir .; fi');
  }
  if (options.build) setup.push(options.build);
  const workingDir = posix.join('/app', options.root);
  const docker = [];
  if (mixed) docker.push('FROM node:' + options.node + '-bookworm-slim AS node_runtime');
  docker.push(python
    ? 'FROM python:' + options.python + '-slim-bookworm'
    : 'FROM node:' + options.node + '-bookworm-slim');
  const apt = ['ca-certificates', 'tini', ...(media ? ['ffmpeg', 'fontconfig', 'fonts-dejavu-core'] : []),
    ...(options.legacyEnv && !python ? ['python3'] : [])];
  docker.push('RUN apt-get update && apt-get install -y --no-install-recommends ' + apt.join(' ') + ' && rm -rf /var/lib/apt/lists/*');
  if (mixed) {
    docker.push('COPY --from=node_runtime /usr/local/bin/node /usr/local/bin/node',
      'COPY --from=node_runtime /usr/local/lib/node_modules /usr/local/lib/node_modules',
      'RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && ln -s /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx');
  }
  if (python && options.runtime !== 'xr') {
    docker.push('RUN python -m venv /opt/panel-venv', 'ENV PATH="/opt/panel-venv/bin:$PATH" PYTHONUNBUFFERED=1');
  }
  if (options.runtime === 'xr') {
    docker.push('ENV PYTHONUNBUFFERED=1 XR_PYTHON=' + JSON.stringify(workingDir + '/.venv/bin/python'));
  }
  if (media) docker.push('ENV FFMPEG_PATH=/usr/bin/ffmpeg FFPROBE_PATH=/usr/bin/ffprobe');
  docker.push(
    'COPY source/ /app/',
    'COPY panel-*.sh /opt/bot-panel/',
    'WORKDIR /app',
    'RUN /bin/sh /opt/bot-panel/panel-build.sh',
  );
  if (options.legacyEnv) docker.push('COPY dotenv-writer.py /opt/bot-panel/dotenv-writer.py');
  docker.push('ENTRYPOINT ["/usr/bin/tini","--"]', 'CMD ["/bin/sh","/opt/bot-panel/panel-start.sh"]', '');
  // Keep shell execution in the Railway worker image. The panel never runs a bot command.
  const prepare = [];
  if (options.runtime === 'sentry') {
    prepare.push(
      'if [ -n "${RAILWAY_VOLUME_MOUNT_PATH:-}" ]; then',
      '  export SENTRY_DATA_DIR="${SENTRY_DATA_DIR:-$RAILWAY_VOLUME_MOUNT_PATH}"',
      'fi',
    );
  }
  if (options.legacyEnv) {
    const names = [...new Set([...envKeys, options.tokenKey, 'DISCORD_APPLICATION_ID', 'DISCORD_CLIENT_ID', 'DISCORD_GUILD_ID'])]
      .filter(key => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key));
    prepare.push('export PANEL_DOTENV_KEYS=' + quote(names.join(',')),
      'python3 /opt/bot-panel/dotenv-writer.py');
  }
  await Promise.all([
    writeFile(join(releaseRoot, 'Dockerfile'), docker.join('\n')),
    writeFile(join(releaseRoot, 'panel-build.sh'), ['#!/bin/sh', 'set -eu', 'cd ' + quote(workingDir), ...setup, ''].join('\n')),
    writeFile(join(releaseRoot, 'panel-start.sh'), ['#!/bin/sh', 'set -eu', 'cd ' + quote(workingDir), ...prepare,
      'exec /bin/sh -c ' + quote(options.start), ''].join('\n')),
    writeFile(join(releaseRoot, 'railway.toml'), [
      '[build]', 'builder = "DOCKERFILE"', '', '[deploy]', 'numReplicas = 1',
      'restartPolicyType = ' + JSON.stringify(options.restart),
      ...(options.restart === 'ON_FAILURE' ? ['restartPolicyMaxRetries = 5'] : []),
      '',
    ].join('\n')),
    ...(options.legacyEnv ? [writeFile(join(releaseRoot, 'dotenv-writer.py'), envWriter)] : []),
  ]);
}

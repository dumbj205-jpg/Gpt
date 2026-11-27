import { mkdirSync } from 'node:fs';
import { mkdir, readFile, readdir, stat, lstat, writeFile, rm, cp, rename, mkdtemp } from 'node:fs/promises';
import { join, dirname, basename, extname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { PanelError, digest, redact, runProcess } from './common.mjs';
import { defaults, detect } from './runtime.mjs';

export const MIB = 1024 * 1024;
export const ZIP_LIMIT = 150 * MIB;
export const ASSET_LIMIT = 100 * MIB;
export const EDIT_LIMIT = 2 * MIB;
const TREE_LIMIT = 500 * MIB;
const ENTRY_LIMIT = 12_000;
const tools = fileURLToPath(new URL('../scripts/archive.py', import.meta.url));
const protectedNames = new Set([
  '.git', '.railway', '.npmrc', '.pypirc', '.dashboard-secret', '.dashboard-session-secret',
  'node_modules', '.venv', '__pycache__', 'id_rsa', 'id_ed25519',
]);
const envExamples = new Set(['.env.example', '.env.sample', '.env.template']);
const secretKey = /(?:token|secret|password|credentials?|api[_-]?key)$/i;
const highConfidenceSecret = /[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{5,8}\.[A-Za-z0-9_-]{20,}|(?:gsk_|sk-or-v1-|ghp_)[A-Za-z0-9_-]{15,}/;

function projectPath(path) {
  const parts = typeof path === 'string' ? path.split('/') : [];
  if (!parts.length || path.length > 768 || parts.length > 40 || /[\\:\x00-\x1f\x7f]/.test(path) ||
      parts.some(p => !p || p === '.' || p === '..' || Buffer.byteLength(p) > 240)) {
    throw new PanelError(400, 'Choose a path inside this bot project.');
  }
  for (const part of parts) {
    const name = part.toLowerCase();
    if (protectedNames.has(name) || /\.(?:pem|pfx|p12|key)$/.test(name) ||
        ((name === '.env' || name.startsWith('.env.')) && !envExamples.has(name))) {
      throw new PanelError(400, 'Use Variables for secrets and .env settings.');
    }
  }
  return parts.join('/');
}

async function fileStat(path) {
  return lstat(path).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
}

async function localFile(path) {
  const info = await fileStat(path);
  if (!info?.isFile()) throw new PanelError(404, 'That file is no longer in the draft.');
  return info;
}

async function treeAt(root, relative = '') {
  const files = [];
  async function visit(directory) {
    const content = await readdir(join(root, directory), { withFileTypes: true });
    for (const item of content) {
      const path = directory ? directory + '/' + item.name : item.name;
      if (item.isDirectory()) {
        files.push({ path, size: 0, directory: true });
        await visit(path);
      } else if (item.isFile()) {
        const info = await stat(join(root, path));
        files.push({ path, size: info.size, directory: false });
      }
    }
  }
  await visit(relative);
  return files.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
}

function verifyText(path, content) {
  if (envExamples.has(basename(path).toLowerCase())) {
    return content.split(/\r?\n/).map(line => {
      const name = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/)?.[1];
      return name ? name + '=' : line.startsWith('#') && !highConfidenceSecret.test(line) ? line : '';
    }).join('\n');
  }
  if (highConfidenceSecret.test(content)) {
    throw new PanelError(400, 'Move the credential in this file to the Variables tab before saving.');
  }
  if (basename(path).toLowerCase() === 'config.json') {
    function check(value) {
      if (!value || typeof value !== 'object') return;
      for (const [name, field] of Object.entries(value)) {
        if (secretKey.test(name) && typeof field === 'string' && field.trim() &&
            !/^(?:example|replace|placeholder|your[_-]|<|\$\{)/i.test(field)) {
          throw new PanelError(400, 'Use Variables for credential values in config.json.');
        }
        check(field);
      }
    }
    let parsed;
    try { parsed = JSON.parse(content); } catch { throw new PanelError(400, 'config.json must contain valid JSON.'); }
    check(parsed);
  }
  return content;
}

async function archive(action, source, target) {
  const result = await runProcess('python3', [tools, action, source, target], { timeout: 120_000 });
  let body;
  try { body = JSON.parse(result.stdout); } catch {}
  if (result.code !== 0 || !body || body.error) {
    throw new PanelError(400, redact(body?.error ?? 'The ZIP operation failed or timed out.'));
  }
  return body;
}

export class Workspace {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.temporary = join(dataDir, 'temporary');
    for (const path of [dataDir, this.temporary, join(dataDir, 'instances')]) {
      mkdirSync(path, { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(join(dataDir, 'panel.sqlite'));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS instances (
        id TEXT PRIMARY KEY, service_id TEXT UNIQUE, record TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS releases (
        id TEXT PRIMARY KEY, instance_id TEXT NOT NULL REFERENCES instances(id),
        created_at TEXT NOT NULL, record TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS releases_instance ON releases(instance_id, created_at);
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, expires INTEGER NOT NULL);
    `);
    this.locks = new Set();
  }

  get(id) {
    const row = this.db.prepare('SELECT record FROM instances WHERE id = ?').get(id);
    if (!row) throw new PanelError(404, 'Bot instance not found.');
    return JSON.parse(row.record);
  }

  list() {
    return this.db.prepare('SELECT record FROM instances ORDER BY rowid').all()
      .map(row => JSON.parse(row.record));
  }

  async create(name) {
    if (this.list().length >= 30) throw new PanelError(409, 'This panel supports up to 30 bot instances.');
    const id = randomUUID();
    const instance = {
      id, name, draftId: randomUUID(), revision: 0, options: defaults,
      serviceId: null, scope: null, variableNames: [], applicationId: '', guildId: '',
      createdAt: new Date().toISOString(),
    };
    await mkdir(this.draft(instance), { recursive: true, mode: 0o700 });
    this.db.prepare('INSERT INTO instances(id, service_id, record) VALUES (?, ?, ?)')
      .run(id, null, JSON.stringify(instance));
    return instance;
  }

  save(instance, changes) {
    const latest = this.get(instance.id);
    const updated = { ...latest, ...changes };
    if (updated.serviceId && this.db.prepare('SELECT id FROM instances WHERE service_id = ? AND id != ?')
      .get(updated.serviceId, updated.id)) {
      throw new PanelError(409, 'This Railway service is already linked to another instance.');
    }
    this.db.prepare('UPDATE instances SET service_id = ?, record = ? WHERE id = ?')
      .run(updated.serviceId, JSON.stringify(updated), updated.id);
    return updated;
  }

  base(instance) { return join(this.dataDir, 'instances', instance.id); }
  draft(instance) { return join(this.base(instance), 'draft-' + instance.draftId); }
  releaseRoot(instance, id) { return join(this.base(instance), 'releases', id); }

  async locked(id, operation) {
    if (this.locks.has(id)) throw new PanelError(409, 'Another change is in progress for this bot. Try again shortly.');
    this.locks.add(id);
    try { return await operation(this.get(id)); }
    finally { this.locks.delete(id); }
  }

  async scratch() { return mkdtemp(join(this.temporary, 'operation-')); }

  async replaceDraft(instance, fill, changes) {
    const draftId = randomUUID();
    const target = this.draft({ ...instance, draftId });
    await mkdir(target, { mode: 0o700 });
    let result;
    let updated;
    try {
      result = await fill(target);
      updated = this.save(instance, { draftId, revision: instance.revision + 1, ...await changes(target) });
    } catch (error) {
      await rm(target, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
    await rm(this.draft(instance), { recursive: true, force: true }).catch(() => {});
    return { instance: updated, ...result };
  }

  async import(instance, file) {
    return this.replaceDraft(instance, target => archive('import', file, target),
      async target => ({ options: await detect(target) }));
  }

  async export(root, target) { await archive('export', root, target); }

  async files(instance) { return treeAt(this.draft(instance)); }

  async quota(instance, bytes, count) {
    const files = await this.files(instance);
    const total = files.reduce((sum, file) => sum + file.size, 0);
    if (total + bytes > TREE_LIMIT || files.length + count > ENTRY_LIMIT) {
      throw new PanelError(413, 'Draft limit is 500 MiB and 12,000 files or folders.');
    }
  }

  async readFile(instance, path) {
    const file = this.resolveFile(instance, path);
    const info = await localFile(file);
    if (info.size > EDIT_LIMIT) throw new PanelError(413, 'Download this file to view it. The editor supports text up to 2 MiB.');
    const bytes = await readFile(file);
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw new PanelError(415, 'This file is binary. Use Download to open it.'); }
    if (text.includes('\x00')) throw new PanelError(415, 'This file is binary. Use Download to open it.');
    return { text, etag: digest(bytes), size: info.size };
  }

  resolveFile(instance, path) { return join(this.draft(instance), projectPath(path)); }

  async downloadFile(instance, path) {
    const file = this.resolveFile(instance, path);
    return { file, size: (await localFile(file)).size };
  }

  async saveFile(instance, { path, content, etag }) {
    const file = this.resolveFile(instance, path);
    if (typeof content !== 'string' || Buffer.byteLength(content) > EDIT_LIMIT) {
      throw new PanelError(413, 'The editor supports text files up to 2 MiB.');
    }
    const info = await fileStat(file);
    if (info && (!info.isFile() || !etag || etag !== digest(await readFile(file)))) {
      throw new PanelError(409, 'The file changed. Reopen it before saving.');
    }
    if (!info && etag) throw new PanelError(409, 'The file was moved or deleted. Reopen the folder.');
    const cleaned = verifyText(path, content);
    await this.quota(instance, Buffer.byteLength(cleaned) - (info?.size ?? 0), info ? 0 : 1);
    const temp = join(dirname(file), '.panel-write-' + randomUUID());
    if (!(await fileStat(dirname(file)))?.isDirectory()) throw new PanelError(404, 'Create the parent folder first.');
    try {
      await writeFile(temp, cleaned, { mode: info?.mode & 0o777 || 0o644, flag: 'wx' });
      await rename(temp, file);
    } finally {
      await rm(temp, { force: true }).catch(() => {});
    }
    this.save(instance, { revision: instance.revision + 1 });
    return { text: cleaned, etag: digest(cleaned), size: Buffer.byteLength(cleaned) };
  }

  async uploadFile(instance, path, source) {
    const file = this.resolveFile(instance, path);
    if (await fileStat(file)) throw new PanelError(409, 'A file or folder already has that name. Rename or remove it first.');
    if (!(await fileStat(dirname(file)))?.isDirectory()) throw new PanelError(404, 'Create the parent folder first.');
    const { size } = await stat(source);
    await this.quota(instance, size, 1);
    const textExtensions = new Set(['.json', '.js', '.mjs', '.cjs', '.ts', '.py', '.txt', '.yaml', '.yml', '.toml', '.ini', '.sh', '.md']);
    if (envExamples.has(basename(path).toLowerCase()) || textExtensions.has(extname(path).toLowerCase())) {
      if (size > EDIT_LIMIT && (basename(path).toLowerCase() === 'config.json' || envExamples.has(basename(path).toLowerCase()))) {
        throw new PanelError(413, 'Configuration files must be 2 MiB or smaller.');
      }
      if (size <= EDIT_LIMIT) await writeFile(source, verifyText(path, await readFile(source, 'utf8')));
    }
    await rename(source, file);
    this.save(instance, { revision: instance.revision + 1 });
  }

  async fileAction(instance, { action, path, target }) {
    const file = this.resolveFile(instance, path);
    const info = await fileStat(file);
    if (action === 'mkdir') {
      if (info) throw new PanelError(409, 'That name is already in use.');
      await this.quota(instance, 0, 1);
      if (!(await fileStat(dirname(file)))?.isDirectory()) throw new PanelError(404, 'Create the parent folder first.');
      await mkdir(file, { mode: 0o755 });
    } else if (action === 'move') {
      if (!info) throw new PanelError(404, 'That path is no longer in the draft.');
      const destination = this.resolveFile(instance, target);
      if (destination.startsWith(file + '/')) throw new PanelError(400, 'A folder cannot be moved into itself.');
      if (await fileStat(destination)) throw new PanelError(409, 'Choose a name that is not already in use.');
      if (!(await fileStat(dirname(destination)))?.isDirectory()) throw new PanelError(404, 'Create the destination folder first.');
      if (info.isFile() && ['config.json', ...envExamples].includes(basename(target).toLowerCase())) {
        if (info.size > EDIT_LIMIT) throw new PanelError(413, 'Configuration files must be 2 MiB or smaller.');
        const content = await readFile(file, 'utf8');
        if (verifyText(target, content) !== content) throw new PanelError(400, 'Clear values from the environment template before renaming.');
      }
      await rename(file, destination);
    } else if (action === 'remove') {
      if (!info) throw new PanelError(404, 'That path is no longer in the draft.');
      await rm(file, { recursive: info.isDirectory() });
    } else {
      throw new PanelError(400, 'Unknown file action.');
    }
    this.save(instance, { revision: instance.revision + 1 });
  }

  releases(instance) {
    return this.db.prepare('SELECT record FROM releases WHERE instance_id = ? ORDER BY created_at DESC, rowid DESC')
      .all(instance.id).map(row => JSON.parse(row.record));
  }

  release(instance, id) {
    const row = this.db.prepare('SELECT record FROM releases WHERE instance_id = ? AND id = ?')
      .get(instance.id, id);
    if (!row) throw new PanelError(404, 'Source version not found.');
    return JSON.parse(row.record);
  }

  async snapshot(instance, { source, options, label, status }) {
    const id = randomUUID();
    const directory = this.releaseRoot(instance, id);
    const release = {
      id, status, label, options, deploymentId: null, createdAt: new Date().toISOString(),
      revision: instance.revision,
    };
    if (this.releases(instance).length >= 24) {
      throw new PanelError(409, 'Download and delete an old source snapshot before creating another (24 per bot).');
    }
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await cp(source, join(directory, 'source'), { recursive: true, errorOnExist: true, force: false });
      this.db.prepare('INSERT INTO releases(id, instance_id, created_at, record) VALUES (?, ?, ?, ?)')
        .run(id, instance.id, release.createdAt, JSON.stringify(release));
    } catch (error) {
      await rm(directory, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
    return release;
  }

  updateRelease(instance, id, changes) {
    const release = { ...this.release(instance, id), ...changes };
    this.db.prepare('UPDATE releases SET record = ? WHERE id = ? AND instance_id = ?')
      .run(JSON.stringify(release), id, instance.id);
    return release;
  }

  async deleteRelease(instance, release) {
    this.db.prepare('DELETE FROM releases WHERE id = ? AND instance_id = ?').run(release.id, instance.id);
    await rm(this.releaseRoot(instance, release.id), { recursive: true, force: true });
  }

  async restore(instance, release) {
    return this.replaceDraft(instance, async target => {
      await cp(join(this.releaseRoot(instance, release.id), 'source'), target,
        { recursive: true, force: false });
      return {};
    }, async () => ({ options: release.options }));
  }
}

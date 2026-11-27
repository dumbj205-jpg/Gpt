import { createHash, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';

export class PanelError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function safeEqual(left, right) {
  return timingSafeEqual(Buffer.from(digest(left)), Buffer.from(digest(right)));
}

export const discordTokenPattern = /[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{5,8}\.[A-Za-z0-9_-]{20,}/g;
export const apiTokenPattern = /(?:gsk_|sk-or-v1-|ghp_)[A-Za-z0-9_-]{15,}/g;

export function redact(input, protectedValues = []) {
  let value = String(input ?? '');
  for (const secret of protectedValues) {
    if (secret && secret.length >= 8) value = value.replaceAll(secret, '[redacted]');
  }
  return value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(discordTokenPattern, '[redacted]')
    .replace(apiTokenPattern, '[redacted]')
    .replace(/(\w+:\/\/)[^/\s@]+:[^/\s@]+@/g, '$1[redacted]@')
    .replace(/(\b(?:\w*TOKEN|\w*SECRET|\w*PASSWORD|\w*API_KEY)\b\s*[=:]\s*)[^\s,;]+/gi, '$1[redacted]');
}

export function runProcess(executable, args, { cwd, env, timeout = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(executable, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.stdout.on('data', chunk => { stdout = (stdout + chunk.toString()).slice(-1_000_000); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-256_000); });
    child.on('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code, signal });
    });
  });
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { normalizeModelHost, runMode, updateEnvironment } from '../scripts/setup.js';

test('Model addresses accept IPs and URLs but reject unsafe input', () => {
  assert.equal(normalizeModelHost(' 192.168.1.10 '), 'http://192.168.1.10:11434');
  assert.equal(normalizeModelHost('192.168.1.10:8000'), 'http://192.168.1.10:8000');
  assert.equal(normalizeModelHost('192.168.1.10:80'), 'http://192.168.1.10');
  assert.equal(normalizeModelHost('https://models.example/v1/'), 'https://models.example/v1');
  assert.equal(normalizeModelHost('[::1]:11434'), 'http://[::1]:11434');
  for (const value of ['', 'ftp://example.com', 'http://user:pass@example.com', 'http://x/?q=1', 'x\nEVIL=true', 'http://$HOST']) {
    assert.throws(() => normalizeModelHost(value));
  }
  assert.equal(runMode(' Docker '), 'compose');
  assert.equal(runMode('npm'), 'node');
  assert.throws(() => runMode('kubernetes'), /compose or node/);
});

test('Setup replaces duplicate settings without changing other settings', () => {
  const original = '# Keep this\nTOKEN=secret\nexport SITEMIND_CHAT_HOST="http://old"\nSITEMIND_CHAT_HOST=http://duplicate\n';
  const values = { SITEMIND_CHAT_HOST: 'http://chat:8000', SITEMIND_EMBED_HOST: 'http://embed:11434' };
  const updated = updateEnvironment(original, values);
  assert.match(updated, /^# Keep this\nTOKEN=secret\n/);
  assert.equal(updated.match(/^SITEMIND_CHAT_HOST=/gm)?.length, 1);
  assert.match(updated, /^SITEMIND_EMBED_HOST=http:\/\/embed:11434$/m);
  assert.equal(updateEnvironment(updated, values), updated);
});

test('Setup fills the commented line of .env.example, next to its explanation', () => {
  // Appending left "# SITEMIND_CHAT_HOST=..." with its comment at the top and
  // the real value at the bottom, where nobody looks for it.
  const example = '# The chat server.\n# SITEMIND_CHAT_HOST=http://127.0.0.1:11434\n# SITEMIND_CHAT_MODEL=x\n# SITEMIND_CHAT_HOST=again\n';
  assert.equal(updateEnvironment(example, { SITEMIND_CHAT_HOST: 'http://c' }),
    '# The chat server.\nSITEMIND_CHAT_HOST=http://c\n# SITEMIND_CHAT_MODEL=x\n# SITEMIND_CHAT_HOST=again\n');
  // With an active line, the commented one stays a comment.
  assert.equal(updateEnvironment('# SITEMIND_CHAT_HOST=x\nSITEMIND_CHAT_HOST=old\n', { SITEMIND_CHAT_HOST: 'new' }),
    '# SITEMIND_CHAT_HOST=x\nSITEMIND_CHAT_HOST=new\n');
});

test('Setup prompts, creates .env from the example, keeps a token and reuses defaults', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-setup-'));
  const script = resolve('scripts/setup.js');
  const run = (input: string) => new Promise<string>((resolveRun, reject) => {
    const child = spawn(process.execPath, [script], { cwd: dir, stdio: 'pipe' });
    let output = '';
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.on('data', (data) => { output += data; });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolveRun(output) : reject(new Error(output)));
    child.stdin.end(input);
  });
  try {
    // No .env: it starts from .env.example, the defaults follow the mode, and
    // a token is generated because without one uploads do not exist.
    writeFileSync(join(dir, '.env.example'), '# Upload token.\n# SITEMIND_ACCESS_TOKEN=\n# Chat.\n# SITEMIND_CHAT_HOST=http://127.0.0.1:11434\n');
    const created = await run('node\n\n\n');
    assert.match(created, /Creating \.env from \.env\.example/);
    const fresh = readFileSync(join(dir, '.env'), 'utf8');
    assert.match(fresh, /^# Upload token\.\nSITEMIND_ACCESS_TOKEN=[0-9a-f]{64}\n# Chat\.\nSITEMIND_CHAT_HOST=http:\/\/127\.0\.0\.1:11434\n/);
    assert.match(fresh, /^SITEMIND_EMBED_HOST=http:\/\/127\.0\.0\.1:11434$/m);
    assert.equal(statSync(join(dir, '.env')).mode & 0o777, 0o600);

    // An existing world-readable .env is tightened, and its token is kept.
    writeFileSync(join(dir, '.env'), 'SITEMIND_ACCESS_TOKEN=keep-me\n', { mode: 0o644 });
    chmodSync(join(dir, '.env'), 0o644);
    const out = await run('\n192.168.1.10:8000\n192.168.1.20\n');
    assert.doesNotMatch(out, /Generated/);
    assert.equal(statSync(join(dir, '.env')).mode & 0o777, 0o600);
    const saved = readFileSync(join(dir, '.env'), 'utf8');
    assert.match(saved, /SITEMIND_ACCESS_TOKEN=keep-me/);
    assert.match(saved, /SITEMIND_CHAT_HOST=http:\/\/192.168.1.10:8000/);
    assert.match(saved, /SITEMIND_EMBED_HOST=http:\/\/192.168.1.20:11434/);
    await run('\n\n\n');
    assert.equal(readFileSync(join(dir, '.env'), 'utf8'), saved);
    await assert.rejects(run('compose\n192.168.1.30\n'), /No answer received/);
    assert.equal(readFileSync(join(dir, '.env'), 'utf8'), saved);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Setup refuses to overwrite or chmod a symlinked .env', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-setup-sym-'));
  const outside = join(dir, 'outside.txt');
  const script = resolve('scripts/setup.js');
  try {
    writeFileSync(outside, 'ORIGINAL=1\n', { mode: 0o644 });
    chmodSync(outside, 0o644);
    symlinkSync(outside, join(dir, '.env'));
    const code = await new Promise<number>((resolveCode) => {
      const child = spawn(process.execPath, [script], { cwd: dir, stdio: 'pipe' });
      child.on('close', (c) => resolveCode(c ?? 1));
      child.stdin.end('node\n\n\n');
    });
    assert.notEqual(code, 0, 'setup should fail when .env is a symlink');
    assert.equal(readFileSync(outside, 'utf8'), 'ORIGINAL=1\n');
    assert.equal(statSync(outside).mode & 0o777, 0o644);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


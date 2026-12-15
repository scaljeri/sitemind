import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { askSettings, expandHome, readRuns, savedRun, saveRun } from '../scripts/run-settings.js';

test('Run settings replace one source, preserve others and wait for an active writer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-run-settings-'));
  const file = join(dir, '.crawl.json');
  try {
    await saveRun(file, 'docs', { new: 2, skipped: 0 }, 'http://a.test');
    await saveRun(file, 'other', { new: 3, skipped: 0 });
    assert.equal(readRuns(file).url, 'http://a.test', 'a run without a url keeps the default');
    writeFileSync(`${file}.lock`, 'another writer');
    const release = setTimeout(() => {
      writeFileSync(file, JSON.stringify({ docs: { new: 2, skipped: 0 }, other: { new: 4, skipped: 0 } }));
      rmSync(`${file}.lock`);
    }, 40);
    try {
      await saveRun(file, 'docs', { new: 0, skipped: 2 });
    } finally { clearTimeout(release); }
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      sources: { docs: { new: 0, skipped: 2 }, other: { new: 4, skipped: 0 } },
    }, 'a file without a sources key is read as the sources');
    await saveRun(file, 'url', { new: 1 }, 'http://b.test');
    await saveRun(file, '__proto__', { new: 1 });
    const runs = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(runs.url, 'http://b.test');
    assert.deepEqual(runs.sources.url, { new: 1 }, 'a source may be called url');
    assert.equal(Object.hasOwn(runs.sources, '__proto__'), true);
    assert.deepEqual(readdirSync(dir), ['.crawl.json'], 'no temporary files or locks remain');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Run settings refuse a corrupt file without overwriting it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-run-settings-invalid-'));
  const file = join(dir, '.crawl.json');
  try {
    for (const invalid of ['{broken', '[]', 'null', '{"sources":[]}', '{"url":1,"sources":{}}']) {
      writeFileSync(file, invalid);
      await assert.rejects(saveRun(file, 'docs', { new: 1 }), /repair|move/i);
      assert.equal(readFileSync(file, 'utf8'), invalid);
      assert.deepEqual(readdirSync(dir), ['.crawl.json']);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Run settings questions default from the chosen source and repeat until valid', async () => {
  const runs = { docs: { title: 'Docs', folder: '/srv/docs' } };
  const answers = ['docs', '', 'bad', '', 'http://x.test'];
  const asked: string[] = [];
  const log: string[] = [];
  const result = await askSettings([
    { key: 'source', text: 'Source ID' },
    { key: 'title', text: 'Title', fallback: (a: Record<string, string>) => savedRun(runs, a.source).title ?? a.source },
    { key: 'folder', text: 'Folder', fallback: (a: Record<string, string>) => savedRun(runs, a.source).folder,
      check: (path: string) => (path.startsWith('/') ? undefined : 'Use an absolute path.') },
    { key: 'api', text: 'API' },
  ], async (text: string, fallback: string) => { asked.push(`${text}[${fallback}]`); return answers.shift()!; },
  (line: string) => log.push(line));
  assert.deepEqual(result, { source: 'docs', title: 'Docs', folder: '/srv/docs', api: 'http://x.test' });
  assert.deepEqual(asked, ['Source ID[]', 'Title[Docs]', 'Folder[/srv/docs]', 'Folder[/srv/docs]', 'API[]']);
  assert.deepEqual(log, ['Use an absolute path.']);
  await assert.rejects(askSettings([{ key: 'source', text: 'Source ID' }],
    async () => { if (answers.length) return answers.shift()!; throw new Error('asked again'); }, () => {}), /asked again/,
  'an empty answer without a default is asked again');
});

test('Run settings helpers ignore prototype keys and expand home paths', () => {
  assert.deepEqual(savedRun({}, 'toString'), {});
  assert.deepEqual(savedRun({ docs: [] }, 'docs'), {});
  assert.equal(expandHome('~/notes'), join(homedir(), 'notes'));
  assert.equal(expandHome('~'), homedir());
  assert.equal(expandHome('./~/x'), './~/x');
});

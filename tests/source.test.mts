import '../scripts/isolate-fixture-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { readSourceRegistration } from '../src/source.js';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';

test('Source registration validates identity, title and optional metadata URL', () => {
  assert.deepEqual(readSourceRegistration({ id: ' docs ', title: ' Documentation ', url: 'https://docs.example/' }),
    { id: 'docs', title: 'Documentation', url: 'https://docs.example/' });
  assert.deepEqual(readSourceRegistration({ id: 'jira', title: 'Issues' }), { id: 'jira', title: 'Issues' });
  for (const body of [null, [], {}, { id: '../docs', title: 'Docs' }, { id: '.', title: 'Docs' },
    { id: 'docs', title: '' }, { id: 'docs', title: '\ud800' }, { id: 'docs', title: 'Docs', url: 'javascript:alert(1)' },
    { id: 'docs', title: 'Docs', url: 'https://user:password@example.com/' }]) {
    assert.throws(() => readSourceRegistration(body));
  }
});

test('Configuration can start with an empty source list for API-managed sources', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-sources-config-'));
  try {
    const file = join(dir, 'config.json');
    writeFileSync(file, '{"sources":[]}');
    assert.deepEqual((await loadConfig(file)).sources, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Omitting sources accepts API registrations but never silently prunes legacy pages', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-api-default-'));
  try {
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ dbPath: join(dir, 'index.db') }));
    const cfg = await loadConfig(file);
    const first = await createApp(cfg);
    try {
      first.store.registerSource({ id: 'api', title: 'Uploaded' });
    } finally { await first.app.close(); }
    const second = await createApp(await loadConfig(file));
    try {
      assert.equal(second.store.sourceTitle('api'), 'Uploaded');
      second.store.upsertPage({ source: 'old', title: 'Legacy', url: 'https://example.test/old',
        description: '', language: null, embedModel: '' }, [], []);
    } finally { await second.app.close(); }
    await assert.rejects(createApp(cfg), /restore.*sources.*old/i);
    const store = new Store(cfg.dbPath);
    try { assert.equal(store.countPages('old'), 1); } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const writer of [undefined, 'thread'] as const) {
  test(`API sources survive reopening and share titles across connections (${writer ?? 'inline'})`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sitemind-sources-'));
    const path = join(dir, 'index.db');
    let store = new Store(path, { writer });
    const reader = new Store(path);
    try {
      store.setSources([{ id: 'config', title: 'Configured' }]);
      store.warmWriter();
      reader.stats();
      const source = { id: 'docs', title: 'Documentation', url: 'https://docs.example/' };
      const results = await Promise.all([store.registerSourceAsync(source), store.registerSourceAsync(source)]);
      assert.equal(results.filter((result) => result.created).length, 1);
      assert.equal(reader.sourceTitle('docs'), 'Documentation');
      assert.deepEqual(reader.stats().sources, [{ ...source, pages: 0 }]);
      assert.deepEqual(store.sources(), [{ id: 'config', title: 'Configured' }, source]);
      const again = await store.registerSourceAsync({ ...source, title: 'Do not rename on retry' });
      assert.equal(again.created, false);
      assert.equal(again.source.title, 'Documentation');
      assert.equal(store.detailedStats().find((row) => row.id === 'docs')?.inConfig, true);
      store.close();
      store = new Store(path);
      assert.deepEqual(store.sources(), [source]);
      assert.equal(store.sourceTitle('docs'), 'Documentation');
      store.setSources([{ id: 'docs', title: 'Config takes precedence' }]);
      assert.equal(store.sourceTitle('docs'), 'Config takes precedence');
    } finally {
      reader.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

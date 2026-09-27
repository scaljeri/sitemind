/**
 * The write side of the store, as the performance review of 2026-09-26 found
 * it: every re-index rewrote every chunk, every skipped item took the write
 * lock, the keyword index stored the text twice, common terms scanned whole
 * posting lists, and a changed chunk setting was invisible to the hashes.
 *
 * The pure decisions come first, then the store on temporary databases.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Chunk } from '../src/chunk.js';
import {
  Store, ftsSchema, ftsNeedsRecreate, pruneCommonTerms, planChunkRewrite, metadataWrite,
  statsCacheUsable, indexFingerprintAction, STATS_TTL_MS, SCHEMA_VERSION, schemaIsCurrent,
} from '../src/store.js';
import { EXTRACTOR_VERSION, indexFingerprint } from '../src/ingest.js';

const chunk = (url: string, ordinal: number, text: string, heading = `Heading ${ordinal}`): Chunk => ({
  url, anchorUrl: `${url}#s${ordinal}`, pageTitle: 'Title', heading, ordinal, text,
});

const vec = (i: number) => Float32Array.from([Math.cos(i), Math.sin(i)]);

function put(store: Store, id: string, texts: string[], title = `Page ${id}`, source = 'a'): void {
  const url = `https://example.test/${source}/${id}`;
  const rows = texts.map((text, i) => chunk(url, i, text));
  store.upsertPage(
    { url, source, title, description: '', language: null, embedModel: 'stub', externalId: id, contentHash: `h-${id}`, inputHash: `i-${id}` },
    rows, rows.map((row) => vec(row.text.length)),
  );
}

const chunkRows = (store: Store, pageId: number) =>
  (store['db'].prepare('SELECT id, ordinal, text FROM chunks WHERE page_id = ? ORDER BY ordinal').all(pageId) as
    { id: number; ordinal: number; text: string }[]);

const revisionOf = (store: Store, pageId: number) =>
  (store['db'].prepare('SELECT revision FROM vector_changes WHERE page_id = ?').get(pageId) as { revision: number } | undefined)?.revision;

test('Storage — write side, FTS and WAL', async (t) => {

  /* ================= pure decisions ================= */

  await t.test('ftsSchema: contentless from SQLite 3.43 on, the old table before it', () => {
    assert.equal(ftsSchema('3.43.0').contentless, true);
    assert.match(ftsSchema('3.53.2').sql, /content='', contentless_delete=1/);
    assert.equal(ftsSchema('3.42.9').contentless, false);
    assert.doesNotMatch(ftsSchema('3.42.9').sql, /content=/);
    assert.equal(ftsSchema('4.0.0').contentless, true);
  });

  await t.test('ftsNeedsRecreate: an old keyword table is replaced, a matching one is left alone', () => {
    const old = "CREATE VIRTUAL TABLE chunks_fts USING fts5(text, heading, title, tokenize='unicode61')";
    assert.equal(ftsNeedsRecreate(old, true), true);
    assert.equal(ftsNeedsRecreate(ftsSchema('3.53.0').sql, true), false);
    assert.equal(ftsNeedsRecreate(old, false), false);
    assert.equal(ftsNeedsRecreate(null, true), false);
  });

  await t.test('pruneCommonTerms: a term in half the chunks goes, the rarest always stays', () => {
    // BM25 clamps the IDF of df >= N/2 to ~0: scanning it changes no score.
    assert.deepEqual(pruneCommonTerms(['plugin', 'the', 'rare'], [10, 60, 1], 100), ['plugin', 'rare']);
    assert.deepEqual(pruneCommonTerms(['half'], [50], 100), ['half']);
    assert.deepEqual(pruneCommonTerms(['a', 'b', 'c'], [90, 50, 70], 100), ['b'], 'never an empty query');
    // Unknown to the vocabulary (a folded or split term): kept.
    assert.deepEqual(pruneCommonTerms(['proj-123', 'common'], [0, 80], 100), ['proj-123']);
    assert.deepEqual(pruneCommonTerms([], [], 100), []);
  });

  await t.test('planChunkRewrite: an unchanged passage keeps its row, only the difference is written', () => {
    const existing = [
      { id: 1, ordinal: 0, heading: 'A', text: 'one', anchorUrl: 'u#a' },
      { id: 2, ordinal: 1, heading: 'B', text: 'two', anchorUrl: 'u#b' },
      { id: 3, ordinal: 2, heading: 'C', text: 'same', anchorUrl: 'u#c' },
      { id: 4, ordinal: 3, heading: 'C', text: 'same', anchorUrl: 'u#c' },
    ];
    const next = [
      { heading: 'A', text: 'one', anchorUrl: 'u#a', ordinal: 0 },
      { heading: 'N', text: 'new', anchorUrl: 'u#n', ordinal: 1 },
      { heading: 'C', text: 'same', anchorUrl: 'u#c', ordinal: 2 },
      { heading: 'B', text: 'two', anchorUrl: 'u#b', ordinal: 3 },
    ];
    const plan = planChunkRewrite(existing, next);
    assert.deepEqual(plan.keep, [
      { index: 0, id: 1, ordinalChanged: false },
      { index: 2, id: 3, ordinalChanged: false },
      { index: 3, id: 2, ordinalChanged: true },
    ]);
    assert.deepEqual(plan.insert, [1]);
    // Two identical passages were two rows; one of them is left over.
    assert.deepEqual(plan.remove, [4]);
    // The anchor is part of the identity: the same text in a moved section is new.
    const moved = planChunkRewrite(existing.slice(0, 1), [{ heading: 'A', text: 'one', anchorUrl: 'v#a', ordinal: 0 }]);
    assert.deepEqual([moved.keep, moved.insert, moved.remove], [[], [0], [1]]);
  });

  await t.test('metadataWrite: nothing to write means no transaction at all', () => {
    const row = { url: 'u', source_updated: 5, external_id: 'X', input_hash: 'h' };
    assert.equal(metadataWrite(row, 'u', 5, 'X', 'h'), 'none');
    assert.equal(metadataWrite(row, 'u', 5, 'X'), 'none');
    assert.equal(metadataWrite(row, 'u', 5, 'X', 'h2'), 'hash');
    assert.equal(metadataWrite(row, 'v', 5, 'X', 'h'), 'full');
    assert.equal(metadataWrite(row, 'u', 6, 'X', 'h'), 'full');
  });

  await t.test('statsCacheUsable: a commit does not force a recompute for two seconds, an empty index does', () => {
    const at = 1_000_000;
    assert.equal(statsCacheUsable(null, 1, at), false);
    assert.equal(statsCacheUsable({ version: 1, at, stale: false, chunks: 5 }, 1, at + 60_000), true);
    assert.equal(statsCacheUsable({ version: 1, at, stale: true, chunks: 5 }, 1, at + STATS_TTL_MS - 1), true);
    assert.equal(statsCacheUsable({ version: 1, at, stale: false, chunks: 5 }, 2, at + 10), true, 'foreign commit, within TTL');
    assert.equal(statsCacheUsable({ version: 1, at, stale: true, chunks: 5 }, 1, at + STATS_TTL_MS), false);
    // The ask route refuses a question on chunks === 0; the first upload must
    // not be refused for two seconds after it landed.
    assert.equal(statsCacheUsable({ version: 1, at, stale: true, chunks: 0 }, 1, at + 1), false);
  });

  await t.test('indexFingerprint: a changed chunk setting or extractor version is a different index', () => {
    const base = { targetChars: 1400, overlapChars: 200, minChars: 120 };
    const same = indexFingerprint({ ...base });
    assert.equal(indexFingerprint(base), same);
    assert.notEqual(indexFingerprint({ ...base, targetChars: 1000 }), same);
    assert.notEqual(indexFingerprint({ ...base, overlapChars: 0 }), same);
    assert.notEqual(indexFingerprint({ ...base, minChars: 40 }), same);
    assert.notEqual(indexFingerprint(base, EXTRACTOR_VERSION + 1), same);
    assert.equal(indexFingerprintAction(same, same), 'keep');
    assert.equal(indexFingerprintAction(null, same), 'record');
    assert.equal(indexFingerprintAction(indexFingerprint({ ...base, targetChars: 1000 }), same), 'reset');
  });

  await t.test('schemaIsCurrent: only the exact migration level skips the checks', () => {
    assert.equal(schemaIsCurrent(SCHEMA_VERSION), true);
    // 0 is every index from before `user_version` was used.
    assert.equal(schemaIsCurrent(0), false);
    // A newer build that was rolled back: check again rather than trust it.
    assert.equal(schemaIsCurrent(SCHEMA_VERSION + 1), false);
  });

  /* ================= the store itself ================= */

  const dir = mkdtempSync(join(tmpdir(), 'sitemind-storage-'));
  const dbPath = (name: string) => join(dir, `${name}.db`);
  try {
    await t.test('Store: WAL with synchronous NORMAL and a raised autocheckpoint', () => {
      const store = new Store(dbPath('pragmas'));
      try {
        assert.equal((store['db'].prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous, 1);
        assert.equal((store['db'].prepare('PRAGMA wal_autocheckpoint').get() as { wal_autocheckpoint: number }).wal_autocheckpoint, 10000);
      } finally { store.close(); }
    });

    const userVersion = (path: string) => {
      const raw = new DatabaseSync(path);
      try { return (raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version; } finally { raw.close(); }
    };
    const hasIndex = (path: string, name: string) => {
      const raw = new DatabaseSync(path);
      try { return raw.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(name) !== undefined; } finally { raw.close(); }
    };

    await t.test('Store: an index from before user_version runs every migration once and is then stamped', () => {
      // UNIQUE(url), no input_hash column, and the duplicate identity the old
      // URL index left behind: every step of `migrateSchema` has work to do.
      const path = dbPath('schema-legacy');
      const raw = new DatabaseSync(path);
      raw.exec(`CREATE TABLE pages(id INTEGER PRIMARY KEY,url TEXT NOT NULL UNIQUE,source TEXT NOT NULL,
        title TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',language TEXT,fetched_at INTEGER NOT NULL,
        embed_model TEXT NOT NULL DEFAULT '',source_updated INTEGER,content_hash TEXT,external_id TEXT);
        CREATE TABLE chunks(id INTEGER PRIMARY KEY,page_id INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL,heading TEXT NOT NULL DEFAULT '',anchor_url TEXT NOT NULL,text TEXT NOT NULL,embedding BLOB);
        INSERT INTO pages VALUES(1,'https://example.test/old','a','Old','','nl',100,'embed',null,'h1','PROJ-1');
        INSERT INTO pages VALUES(2,'https://example.test/new','a','New','','nl',200,'embed',null,'h2','PROJ-1');
        INSERT INTO chunks VALUES(5,2,0,'','https://example.test/new','plugins survive the migration',null);`);
      raw.close();
      assert.equal(userVersion(path), 0);
      const store = new Store(path);
      try {
        assert.equal(store.stats().pages, 1);
        assert.equal(store.pageState({ source: 'a', externalId: 'PROJ-1' })?.url, 'https://example.test/new');
        assert.equal(store.getChunks([5]).get(5)?.text, 'plugins survive the migration');
        const columns = (store['db'].prepare('PRAGMA table_info(pages)').all() as { name: string }[]).map((c) => c.name);
        assert(columns.includes('input_hash'), 'the missing column was added');
        const uniqueUrl = (store['db'].prepare('PRAGMA index_list(pages)').all() as { name: string; unique: number }[])
          .filter((index) => index.unique && index.name.startsWith('sqlite_autoindex'));
        assert.equal(uniqueUrl.length, 0, 'UNIQUE(url) is gone');
        if (store.hasFts) assert.equal(store.keywordSearch('plugins', 5).length, 1);
      } finally { store.close(); }
      assert(hasIndex(path, 'pages_source_extid_idx'));
      assert.equal(userVersion(path), SCHEMA_VERSION);
    });

    await t.test('Store: a stamped index skips the migration checks, an unstamped one runs them again', () => {
      const path = dbPath('schema-stamped');
      new Store(path).close();
      assert.equal(userVersion(path), SCHEMA_VERSION);
      // Take away something only the checks would put back. Its absence after
      // the next open is the proof that they were skipped.
      const raw = new DatabaseSync(path);
      raw.exec('DROP INDEX pages_source_extid_idx');
      raw.close();
      new Store(path).close();
      assert.equal(hasIndex(path, 'pages_source_extid_idx'), false, 'a stamped open ran the checks');
      const reset = new DatabaseSync(path);
      reset.exec('PRAGMA user_version = 0');
      reset.close();
      new Store(path).close();
      assert.equal(hasIndex(path, 'pages_source_extid_idx'), true, 'an unstamped open skipped the checks');
      assert.equal(userVersion(path), SCHEMA_VERSION);
    });

    await t.test('Store: stamping an existing index does not wait for the write lock', () => {
      // An index written by the build before `user_version`: fully migrated,
      // stamped 0. Its first open must not block on a bulk upload any more
      // than every later open does; the stamp is left for the next one.
      const path = dbPath('schema-locked');
      const first = new Store(path);
      put(first, 'p', ['alpha block']);
      first.close();
      const reset = new DatabaseSync(path);
      reset.exec('PRAGMA user_version = 0');
      reset.close();
      const other = new DatabaseSync(path, { timeout: 5000 });
      other.exec('BEGIN IMMEDIATE');
      other.prepare("INSERT INTO meta(key,value) VALUES('probe','1') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
      try {
        const started = Date.now();
        const second = new Store(path);
        const elapsed = Date.now() - started;
        try {
          assert(elapsed < 1000, `opening took ${elapsed} ms; it waited for the write lock`);
          assert.equal(second.stats().pages, 1);
        } finally { second.close(); }
      } finally { other.exec('ROLLBACK'); other.close(); }
      assert.equal(userVersion(path), 0, 'no stamp while the lock was held');
      new Store(path).close();
      assert.equal(userVersion(path), SCHEMA_VERSION);
    });

    await t.test('Store: the keyword index stores no second copy of the text', () => {
      const store = new Store(dbPath('contentless'));
      try {
        if (!store.hasFts) return;
        put(store, 'p', ['plugins are managed here', 'another block of text']);
        const sql = (store['db'].prepare("SELECT sql FROM sqlite_master WHERE name='chunks_fts'").get() as { sql: string }).sql;
        assert.match(sql, /content=''/);
        const hits = store.keywordSearch('plugins', 5);
        assert.equal(hits.length, 1);
        // Search still resolves through `chunks`, where the text lives.
        assert.equal(store.getChunks([hits[0]!.id]).get(hits[0]!.id)?.text, 'plugins are managed here');
        assert.equal((store['db'].prepare('SELECT text FROM chunks_fts LIMIT 1').get() as { text: unknown }).text, null);
      } finally { store.close(); }
    });

    await t.test('Store: an index with the old keyword table is migrated and rebuilt on open', () => {
      const path = dbPath('fts-migrate');
      const first = new Store(path);
      if (!first.hasFts) { first.close(); return; }
      put(first, 'p', ['plugins are managed here', 'workspace permissions']);
      first.close();
      const raw = new DatabaseSync(path);
      raw.exec(`DROP TABLE chunks_fts;
        CREATE VIRTUAL TABLE chunks_fts USING fts5(text, heading, title, tokenize='unicode61');
        INSERT INTO chunks_fts(rowid, text, heading, title) SELECT c.id, c.text, c.heading, p.title FROM chunks c JOIN pages p ON p.id = c.page_id;`);
      raw.close();
      const second = new Store(path);
      try {
        const sql = (second['db'].prepare("SELECT sql FROM sqlite_master WHERE name='chunks_fts'").get() as { sql: string }).sql;
        assert.match(sql, /contentless_delete=1/);
        assert.equal(second.keywordSearch('workspace', 5).length, 1);
        assert.equal(second.getMeta('ftsDirty'), '0');
        assert.equal((second['db'].prepare('SELECT COUNT(*) n FROM chunks_fts_docsize').get() as { n: number }).n, 2);
      } finally { second.close(); }
    });

    await t.test('Store: re-indexing a page keeps the unchanged chunk rows and their keyword rows', () => {
      const store = new Store(dbPath('diff'));
      try {
        put(store, 'p', ['alpha block', 'bravo block', 'charlie block', 'delta block']);
        const pageId = store.pageWithChunks(1)!.pageId;
        const before = chunkRows(store, pageId);
        const revision = revisionOf(store, pageId)!;
        put(store, 'p', ['alpha block', 'bravo block', 'changed zulu block', 'delta block']);
        const after = chunkRows(store, pageId);
        assert.deepEqual([after[0]!.id, after[1]!.id, after[3]!.id], [before[0]!.id, before[1]!.id, before[3]!.id]);
        assert.notEqual(after[2]!.id, before[2]!.id);
        assert.deepEqual(after.map((r) => r.text), ['alpha block', 'bravo block', 'changed zulu block', 'delta block']);
        if (store.hasFts) {
          assert.deepEqual(store.keywordSearch('charlie', 5), []);
          assert.deepEqual(store.keywordSearch('zulu', 5).map((h) => h.id), [after[2]!.id]);
          assert.equal((store['db'].prepare('SELECT COUNT(*) n FROM chunks_fts_docsize').get() as { n: number }).n, 4);
        }
        // A vector changed, so the search worker has to drop this page.
        assert(revisionOf(store, pageId)! > revision);
      } finally { store.close(); }
    });

    await t.test('Store: a re-index that changes no vector does not evict the page from the vector cache', () => {
      const store = new Store(dbPath('same'));
      try {
        put(store, 'p', ['alpha block', 'bravo block']);
        const pageId = store.pageWithChunks(1)!.pageId;
        const marked = revisionOf(store, pageId)!;
        const vectorRevision = Number(store.getMeta('vectorRevision'));
        put(store, 'p', ['alpha block', 'bravo block']);
        assert.equal(revisionOf(store, pageId), marked);
        // But the revision moves, or the worker reads the commit as a stranger.
        assert(Number(store.getMeta('vectorRevision')) > vectorRevision);
        // A reordering (same anchors) moves ordinals only; the ids survive.
        const ids = chunkRows(store, pageId).map((r) => r.id);
        const url = 'https://example.test/a/p';
        const swapped = [{ ...chunk(url, 1, 'bravo block'), ordinal: 0 }, { ...chunk(url, 0, 'alpha block'), ordinal: 1 }];
        store.upsertPage({ url, source: 'a', title: 'Page p', description: '', language: null, embedModel: 'stub', externalId: 'p' },
          swapped, swapped.map((row) => vec(row.text.length)));
        const rows = chunkRows(store, pageId);
        assert.deepEqual(rows.map((r) => r.text), ['bravo block', 'alpha block']);
        assert.deepEqual(rows.map((r) => r.id), [...ids].reverse());
      } finally { store.close(); }
    });

    await t.test('Store: a new page title rewrites the keyword rows, which carry the title', () => {
      const store = new Store(dbPath('title'));
      try {
        if (!store.hasFts) return;
        put(store, 'p', ['alpha block'], 'Old heading words');
        put(store, 'p', ['alpha block'], 'Kubernetes guide');
        assert.equal(store.keywordSearch('kubernetes', 5).length, 1);
        assert.deepEqual(store.keywordSearch('old', 5), []);
      } finally { store.close(); }
    });

    await t.test('Store: a metadata skip takes no write lock', () => {
      const path = dbPath('skip');
      const store = new Store(path);
      put(store, 'p', ['alpha block']);
      store.updatePageMetadata({ source: 'a', externalId: 'p' }, 'https://example.test/a/p', null, 'i-p');
      const other = new DatabaseSync(path);
      other.exec('BEGIN IMMEDIATE');
      try {
        const start = Date.now();
        // With the lock held elsewhere this used to wait for the 5 s busy
        // timeout and then throw "database is locked".
        assert.equal(store.updatePageMetadata({ source: 'a', externalId: 'p' }, 'https://example.test/a/p', null, 'i-p'), false);
        assert(Date.now() - start < 1000, `${Date.now() - start} ms`);
      } finally { other.exec('ROLLBACK'); other.close(); store.close(); }
    });

    await t.test('Store: a common term is pruned from the keyword query without changing the top hits', () => {
      const path = dbPath('prune');
      const pruning = new Store(path, { ftsPruneMinDocs: 0 });
      const exact = new Store(path, { ftsPruneMinDocs: Number.MAX_SAFE_INTEGER });
      try {
        if (!pruning.hasFts) return;
        for (let i = 0; i < 60; i++) {
          const words = [`common filler text ${i}`];
          if (i % 7 === 0) words.push(`rare plugin note ${i}`);
          if (i % 3 === 0) words.push('plugin plugin');
          put(pruning, `p${i}`, [words.join(' ')], `Page ${i}`, i % 2 ? 'a' : 'b');
        }
        const question = 'common plugin rare';
        for (const limit of [3, 5]) {
          assert.deepEqual(pruning.keywordSearch(question, limit).map((h) => h.id), exact.keywordSearch(question, limit).map((h) => h.id));
          const only = new Set(['b']);
          assert.deepEqual(pruning.keywordSearch(question, limit, only).map((h) => h.id), exact.keywordSearch(question, limit, only).map((h) => h.id));
        }
        // Short of the limit: rows matching only "common" still come back.
        assert.equal(pruning.keywordSearch(question, 100).length, 60);
        // Every term common: the rarest stays, so there are hits at all.
        assert.equal(pruning.keywordSearch('common filler', 5).length, 5);
      } finally { pruning.close(); exact.close(); }
    });

    await t.test('Store: stats are not recomputed on every commit, but the first chunk shows at once', () => {
      const store = new Store(dbPath('stats'));
      try {
        assert.equal(store.stats().chunks, 0);
        put(store, 'p', ['alpha block']);
        assert.equal(store.stats().chunks, 1, 'an empty index is never served from cache');
        put(store, 'q', ['bravo block']);
        assert.equal(store.stats().pages, 1, 'within the TTL the cached count stands');
        store.setSources([{ id: 'a', title: 'A' }]);
        assert.equal(store.stats().pages, 2, 'a config change clears the cache');
      } finally { store.close(); }
    });

    await t.test('Store: a changed chunk fingerprint clears the hashes so the next push re-chunks', () => {
      const store = new Store(dbPath('fingerprint'));
      try {
        put(store, 'p', ['alpha block']);
        assert.equal(store.applyIndexFingerprint('one'), 0, 'an unknown fingerprint is recorded, not a reason to reset');
        assert.equal(store.pageState({ source: 'a', externalId: 'p' })?.hash, 'h-p');
        assert.equal(store.applyIndexFingerprint('one'), 0);
        const revision = Number(store.getMeta('vectorRevision'));
        assert.equal(store.applyIndexFingerprint('two'), 1);
        const state = store.pageState({ source: 'a', externalId: 'p' })!;
        assert.deepEqual([state.hash, state.inputHash], [null, null]);
        assert.equal(store.getMeta('indexFingerprint'), 'two');
        assert(Number(store.getMeta('vectorRevision')) > revision, 'metadata only, but not a foreign write');
      } finally { store.close(); }
    });

    await t.test('Store: the WAL is checkpointed on a timer after writes, and the timer stops on close', async () => {
      const store = new Store(dbPath('checkpoint'), { checkpointMs: 20 });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(store.checkpoints, 0, 'no writes, no checkpoint');
      put(store, 'p', ['alpha block']);
      const deadline = Date.now() + 5000;
      while (store.checkpoints === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      assert(store.checkpoints >= 1);
      const after = store.checkpoints;
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(store.checkpoints, after, 'nothing new written, nothing to checkpoint');
      store.close();
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(store['checkpointTimer'], null);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

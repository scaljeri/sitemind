/**
 * The write side of the store, as a performance measurement found
 * it: every re-index rewrote every chunk, every skipped item took the write
 * lock, the keyword index stored the text twice, common terms scanned whole
 * posting lists, and a changed chunk setting was invisible to the hashes.
 *
 * The pure decisions come first, then the store on temporary databases.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Chunk } from '../src/chunk.js';
import {
  Store, pruneCommonTerms, planChunkRewrite, metadataWrite,
  statsCacheUsable, indexFingerprintAction, STATS_TTL_MS, EmbedDimensionConflict,
} from '../src/store.js';
import { ftsSchema, ftsNeedsRecreate, SCHEMA_VERSION, schemaIsCurrent } from '../src/store-schema.js';
import { EXTRACTOR_VERSION, indexFingerprint, withItemLock } from '../src/ingest.js';
import { Checkpointer, CHECKPOINTER_DEFAULTS } from '../src/checkpointer.js';
import { describeError } from '../src/request.js';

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

const pageIdOf = (store: Store, externalId: string) =>
  (store['db'].prepare('SELECT id FROM pages WHERE external_id = ?').get(externalId) as { id: number }).id;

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
    const base = { targetChars: 1400, overlapChars: 200, minChars: 120, stripTopLevelChrome: true };
    const same = indexFingerprint({ ...base });
    assert.equal(indexFingerprint(base), same);
    assert.notEqual(indexFingerprint({ ...base, targetChars: 1000 }), same);
    assert.notEqual(indexFingerprint({ ...base, overlapChars: 0 }), same);
    assert.notEqual(indexFingerprint({ ...base, minChars: 40 }), same);
    assert.notEqual(indexFingerprint({ ...base, stripTopLevelChrome: false }), same);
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

    for (const history of ['new', 'legacy with a delete marker', 'legacy with pruned markers']) {
      await t.test(`Store: deleted page handles stay retired after reopening (${history})`, () => {
        const path = dbPath(`page-handles-${history}`);
        if (history !== 'new') {
          const raw = new DatabaseSync(path);
          try {
            raw.exec(`CREATE TABLE pages(id INTEGER PRIMARY KEY,url TEXT NOT NULL,source TEXT NOT NULL,
              title TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',language TEXT,fetched_at INTEGER NOT NULL,
              embed_model TEXT NOT NULL DEFAULT '',source_updated INTEGER,content_hash TEXT,input_hash TEXT,external_id TEXT);
              CREATE TABLE vector_changes(page_id INTEGER PRIMARY KEY,revision INTEGER NOT NULL);
              CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
              INSERT INTO pages(id,url,source,title,fetched_at) VALUES(36,'https://example.test/keep','a','Keep',0);
              PRAGMA user_version = 3;`);
            // Handle 37 was deleted; its marker may have aged out before migration.
            if (history === 'legacy with a delete marker') raw.exec('INSERT INTO vector_changes VALUES(37,8)');
            else raw.exec("INSERT INTO meta VALUES('vectorRevision','100')");
          } finally { raw.close(); }
        }
        const first = new Store(path);
        let retired: number;
        try {
          put(first, 'old', ['original passage']);
          retired = pageIdOf(first, 'old');
          if (history !== 'new') assert(retired > 37, 'migration recycled a legacy page handle');
          assert(first.removePage({ source: 'a', externalId: 'old' }));
        } finally { first.close(); }
        const next = new Store(path);
        try {
          put(next, 'replacement', ['different passage']);
          assert(pageIdOf(next, 'replacement') > retired, 'a stale page handle now addresses the replacement');
        } finally { next.close(); }
      });
    }

    await t.test('Store: an index from before sources is refused with the next step, not a closed-connection error', () => {
      const path = dbPath('schema-site');
      const raw = new DatabaseSync(path);
      raw.exec(`CREATE TABLE pages(id INTEGER PRIMARY KEY,url TEXT NOT NULL,site TEXT NOT NULL,
        title TEXT NOT NULL,fetched_at INTEGER NOT NULL);`);
      raw.close();
      assert.throws(() => new Store(path), /predates the conversion to sources.*Remove the index/s);
    });

    await t.test('Store: a migration that fails halfway is not stamped and runs again on the next open', () => {
      const path = dbPath('schema-interrupted');
      const raw = new DatabaseSync(path);
      // A legacy index (no input_hash) plus an object that makes the last step,
      // the unique id index, fail after every earlier step has already run.
      raw.exec(`CREATE TABLE pages(id INTEGER PRIMARY KEY,url TEXT NOT NULL,source TEXT NOT NULL,
        title TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',language TEXT,fetched_at INTEGER NOT NULL,
        embed_model TEXT NOT NULL DEFAULT '',source_updated INTEGER,content_hash TEXT,external_id TEXT);
        INSERT INTO pages(id,url,source,title,fetched_at,external_id) VALUES(7,'https://example.test/p','a','P',1,'P-1');
        CREATE TABLE pages_source_extid_idx(x);`);
      raw.close();
      assert.throws(() => new Store(path), /cannot be converted/);
      assert.equal(userVersion(path), 0, 'a failed migration was stamped as done');
      const fix = new DatabaseSync(path);
      fix.exec('DROP TABLE pages_source_extid_idx');
      fix.close();
      const store = new Store(path);
      try {
        assert.equal(store.pageState({ source: 'a', externalId: 'P-1' })?.url, 'https://example.test/p');
        const columns = (store['db'].prepare('PRAGMA table_info(pages)').all() as { name: string }[]).map((c) => c.name);
        assert(columns.includes('input_hash'));
      } finally { store.close(); }
      assert(hasIndex(path, 'pages_source_extid_idx'), 'the retried migration did not finish');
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

    await t.test('Store: the keyword index stores no second copy of the text', (st) => {
      const store = new Store(dbPath('contentless'));
      try {
        if (!store.hasFts) return st.skip('no FTS5 in this Node build');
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

    await t.test('Store: an index with the old keyword table is migrated and rebuilt on open', (st) => {
      const path = dbPath('fts-migrate');
      const first = new Store(path);
      if (!first.hasFts) { first.close(); return st.skip('no FTS5 in this Node build'); }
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

    await t.test('Store: a new page title rewrites the keyword rows, which carry the title', (st) => {
      const store = new Store(dbPath('title'));
      try {
        if (!store.hasFts) return st.skip('no FTS5 in this Node build');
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

    await t.test('Store: a common term is pruned from the keyword query without changing the top hits', (st) => {
      const path = dbPath('prune');
      const pruning = new Store(path, { ftsPruneMinDocs: 0 });
      const exact = new Store(path, { ftsPruneMinDocs: Number.MAX_SAFE_INTEGER });
      try {
        if (!pruning.hasFts) return st.skip('no FTS5 in this Node build');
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

    // 30 s, not 5: these wait for "a checkpoint happens", not for how fast.
    // A checkpoint ends in an fsync, and on a Raspberry Pi 5's SD card under load one
    // took 2-21 s, so 5 s failed "the paused writer got its checkpoint" while
    // nothing was wrong. A passing check returns as soon as it holds.
    const until = async (condition: () => boolean, ms = 30_000) => {
      const deadline = Date.now() + ms;
      while (!condition() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      return condition();
    };
    const autocheckpoint = (store: Store) =>
      (store['db'].prepare('PRAGMA wal_autocheckpoint').get() as { wal_autocheckpoint: number }).wal_autocheckpoint;
    const grouped = (store: Store, id: string, texts: string[], dim = 2) => {
      const url = `https://example.test/a/${id}`;
      const rows = texts.map((text, i) => chunk(url, i, text));
      const vectors = rows.map((row) => Float32Array.from({ length: dim }, (_, d) => Math.cos(row.text.length + d)));
      return store.upsertPageGrouped(
        { url, source: 'a', title: `Page ${id}`, description: '', language: null, embedModel: 'stub', externalId: id, embedDim: dim },
        rows, vectors,
      );
    };

    await t.test('Store: the WAL is checkpointed off the main thread after writes, and a commit never checkpoints', async () => {
      // quietMs 0: the burst rule has a test of its own below, and here it
      // would only hold the first checkpoint back for a second.
      const store = new Store(dbPath('checkpoint'), { checkpointMs: 20, checkpoint: { quietMs: 0 } });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(store.checkpoints, 0, 'no writes, no checkpoint');
      assert.equal(store['checkpointer'], null, 'a store that never writes starts no worker');
      put(store, 'p', ['alpha block']);
      // The automatic checkpoint inside COMMIT froze the main thread for
      // 1.5-6.5 s once the WAL crossed its threshold; with the worker running
      // no commit on this connection checkpoints any more.
      assert.equal(autocheckpoint(store), 0);
      assert(await until(() => store.checkpoints >= 1), 'the worker checkpointed');
      const after = store.checkpoints;
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(store.checkpoints, after, 'nothing new written, nothing to checkpoint');
      store.close();
      assert.equal(store['checkpointer'], null);
      assert.equal(store['checkpointTimer'], null);
    });

    await t.test('Store: no checkpoint while the writer is in a burst or inside a transaction; one once it pauses', async () => {
      // Every checkpoint ends in an fsync, and on ext4 that is a journal
      // commit the main thread's WAL appends wait behind: on a Raspberry Pi 5's SD card
      // a checkpoint every second cost 2-3.5 s per 1000 items, and up to 21 s
      // when the card was slow. See `nextCheckpoint`.
      // quietMs is far above the 20 ms between commits, so a test process
      // stalled for a moment on a loaded machine does not look like a pause.
      const burst = new Store(dbPath('burst'), { checkpointMs: 20, checkpoint: { quietMs: 1500 } });
      try {
        put(burst, 'p0', ['block 0 alpha']);
        // A burst written before the worker runs would prove nothing: wait
        // for its first heartbeat.
        const beat = () => Number(Atomics.load(burst['checkpointer']!['beat'], 0));
        const born = beat();
        assert(await until(() => beat() > born), 'the checkpoint worker started');
        const burstEnd = Date.now() + 300;
        for (let i = 1; Date.now() < burstEnd; i++) {
          put(burst, `p${i}`, [`block ${i} alpha`]);
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.equal(burst.checkpoints, 0, 'no checkpoint during the burst');
      } finally { burst.close(); }
      // A short quietMs, so that the pause below is reached quickly.
      const paused = new Store(dbPath('paused'), { checkpointMs: 20, checkpoint: { quietMs: 200 } });
      try {
        put(paused, 'p0', ['block 0 alpha']);
        // A writer stuck in the kernel commits nothing, but is not idle.
        paused['checkpointer']!.noteTransaction(true);
        // Three times quietMs: without the flag this would be a pause.
        await new Promise((r) => setTimeout(r, 600));
        assert.equal(paused.checkpoints, 0, 'no checkpoint while a transaction is open');
        paused['checkpointer']!.noteTransaction(false);
        assert(await until(() => paused.checkpoints >= 1), 'the paused writer got its checkpoint');
      } finally { paused.close(); }
    });

    await t.test('Store: a clean close still leaves one index.db, with the checkpoint worker running', async () => {
      const path = dbPath('clean-close');
      const store = new Store(path, { checkpointMs: 20, checkpoint: { quietMs: 0 } });
      for (let i = 0; i < 20; i++) put(store, `p${i}`, [`block ${i} alpha`, `block ${i} bravo`]);
      assert(await until(() => store.checkpoints >= 1));
      store.close();
      // The worker's connection closes first, so the store's is the last one:
      // SQLite checkpoints and deletes the WAL, and `index.db` is complete.
      assert.equal(existsSync(`${path}-wal`), false, 'no WAL left behind');
      assert.equal(existsSync(`${path}-shm`), false, 'no shared-memory file left behind');
      const raw = new DatabaseSync(path);
      try { assert.equal((raw.prepare('SELECT COUNT(*) n FROM pages').get() as { n: number }).n, 20); } finally { raw.close(); }
    });

    await t.test('Store: the checkpoint worker catches up with a busy writer, holding group commits only briefly', async () => {
      // A catch-up on every checkpoint: a WAL that passive checkpoints never
      // reset grew to ~100 MiB per 1000 Confluence items.
      // `quietMs: 0`: without it the burst rule would defer every checkpoint until
      // the writes stop, and then there is nothing left to catch up with.
      const store = new Store(dbPath('catch-up'), { checkpointMs: 20, checkpoint: { catchUpAboveBytes: 0, quietMs: 0 } });
      try {
        // The worker starts on the first commit and only catches up once a
        // checkpoint has measured the WAL in use (`walUsedBytes`) *and* a
        // commit came after it. On a loaded Raspberry Pi 5 the worker thread took longer
        // to start than the whole burst below took to write: its first tick
        // saw all of it at once, one passive pass copied everything, no commit
        // followed, and "the worker never caught up" while nothing was wrong.
        // So the worker is up and has measured before the burst begins.
        await grouped(store, 'warm', ['warm block']);
        assert(await until(() => store.checkpoints >= 1), 'the worker started');
        const writes: Promise<void>[] = [];
        for (let i = 0; i < 60; i++) {
          writes.push(grouped(store, `p${i}`, [`block ${i} alpha`, `block ${i} bravo`]));
          await new Promise((r) => setTimeout(r, 5));
        }
        await Promise.all(writes);
        assert(await until(() => (store['checkpointer']?.resets ?? 0) >= 1), 'the worker never caught up');
        assert.equal(store['checkpointer']!.holding(), false, 'the hold is released');
        assert.equal((store['db'].prepare('SELECT COUNT(*) n FROM pages').get() as { n: number }).n, 61);
      } finally { store.close(); }
    });

    await t.test('Store: a WAL above the hard limit moves checkpointing back to the main thread', () => {
      const warn = console.warn;
      const warnings: string[] = [];
      console.warn = (message: string) => { warnings.push(message); };
      const store = new Store(dbPath('backstop'), { checkpointMs: 60_000, checkpoint: { hardLimitBytes: 0 } });
      try {
        put(store, 'first', ['alpha block']);
        assert.equal(autocheckpoint(store), 0);
        // The backstop looks every 64 commits.
        for (let i = 0; i < 64; i++) put(store, `p${i}`, [`block ${i}`]);
        assert.equal(store['checkpointMode'], 'inline');
        assert.equal(autocheckpoint(store), 10000, 'SQLite checkpoints inside a commit again');
        assert.match(warnings.join('\n'), /move back to the main thread/);
      } finally { store.close(); console.warn = warn; }
    });

    /* ================= group commit ================= */


    await t.test('Group commit: pages share one commit, each caller gets its own outcome, a failing page rolls back alone', async () => {
      const store = new Store(dbPath('group'), { groupCommit: { maxItems: 32, maxDelayMs: 20 } });
      try {
        await grouped(store, 'pin', ['pinned first']);
        const groups = store.groupCommits;
        const results = await Promise.allSettled([
          grouped(store, 'one', ['alpha block']),
          // Pinned at 2 dimensions: this page must fail, and only this page.
          grouped(store, 'odd', ['bravo block'], 3),
          grouped(store, 'two', ['charlie block']),
        ]);
        assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled']);
        assert((results[1] as PromiseRejectedResult).reason instanceof EmbedDimensionConflict);
        assert.equal(store.groupCommits, groups + 1, 'three pages, one commit');
        assert.equal(store.pageState({ source: 'a', externalId: 'odd' }), null, 'the failed page left nothing behind');
        const one = pageIdOf(store, 'one');
        const two = pageIdOf(store, 'two');
        // Every page still marks its own change, with its own revision, just as
        // it would in a commit of its own.
        assert(revisionOf(store, one) !== undefined && revisionOf(store, two) !== undefined);
        assert.notEqual(revisionOf(store, one), revisionOf(store, two));
        assert.equal(store.getMeta('embedDim:stub'), '2');
      } finally { store.close(); }
    });

    await t.test('Group commit: a full disk fails the whole group with "database or disk is full", not "no such savepoint"', async () => {
      // SQLite rolls the whole transaction back on SQLITE_FULL, savepoints
      // included. `ROLLBACK TO item` then threw "no such savepoint", and the
      // outer `ROLLBACK` "cannot rollback - no transaction is active": every
      // caller and the log got that instead of the real cause.
      const store = new Store(dbPath('group-full'), { groupCommit: { maxItems: 32, maxDelayMs: 20 } });
      try {
        await grouped(store, 'before', ['committed earlier']);
        const pages = (store['db'].prepare('PRAGMA page_count').get() as { page_count: number }).page_count;
        // Room for the small page, not for the large one after it.
        store['db'].exec(`PRAGMA max_page_count = ${pages + 8}`);
        const results = await Promise.allSettled([
          grouped(store, 'small', ['fits']),
          grouped(store, 'large', ['x'.repeat(200_000)]),
        ]);
        assert.deepEqual(results.map((r) => r.status), ['rejected', 'rejected'], 'the rollback took the small page with it');
        for (const r of results) {
          const reason = (r as PromiseRejectedResult).reason as { message: string; errcode?: number };
          assert.equal(reason.message, 'database or disk is full');
          assert.equal(reason.errcode, 13);
          assert.match(describeError(reason).message, /^the disk is full/);
        }
        assert.equal(store['db'].isTransaction, false);
        assert.equal(store.pageState({ source: 'a', externalId: 'small' }), null);
        assert.notEqual(store.pageState({ source: 'a', externalId: 'before' }), null, 'an earlier commit stays');
        // With room again the same store writes on.
        store['db'].exec('PRAGMA max_page_count = 1073741823');
        await grouped(store, 'small', ['fits']);
        assert.notEqual(store.pageState({ source: 'a', externalId: 'small' }), null);
      } finally { store.close(); }
    });

    await t.test('Group commit: the item lock is held until the group commits, so a DELETE of that item waits for it', async () => {
      const store = new Store(dbPath('group-lock'), { groupCommit: { maxItems: 32, maxDelayMs: 150 } });
      try {
        const order: string[] = [];
        const upload = withItemLock(store, 'a', 'x', async () => {
          await grouped(store, 'x', ['alpha block']);
          order.push('committed');
        });
        // Queued behind the upload on the same (source, id).
        const del = withItemLock(store, 'a', 'x', async () => {
          order.push('delete');
          return store.removePage({ source: 'a', externalId: 'x' });
        });
        await upload;
        assert.equal(await del, true, 'the delete found the committed page');
        assert.deepEqual(order, ['committed', 'delete']);
        assert.equal(store.pageState({ source: 'a', externalId: 'x' }), null);
      } finally { store.close(); }
    });

    await t.test('Group commit: close() writes the pending group before the connection goes', async () => {
      const path = dbPath('group-close');
      const store = new Store(path, { groupCommit: { maxItems: 32, maxDelayMs: 60_000 } });
      const pending = grouped(store, 'late', ['alpha block']);
      store.close();
      await pending;
      const reopened = new Store(path);
      try { assert.notEqual(reopened.pageState({ source: 'a', externalId: 'late' }), null); } finally { reopened.close(); }
    });

    /* ================= bugs from the upload review ================= */

    await t.test('Store: embedDim is pinned inside the page transaction, never as a commit of its own', async () => {
      const store = new Store(dbPath('embed-dim'));
      try {
        const setMeta = store.setMeta.bind(store);
        const outside: string[] = [];
        store.setMeta = (key, value) => {
          if (!store['db'].isTransaction) outside.push(key);
          return setMeta(key, value);
        };
        await grouped(store, 'p', ['alpha block']);
        assert.equal(store.getMeta('embedDim:stub'), '2');
        assert.deepEqual(outside, [], 'a meta write outside a transaction reads as a foreign writer to the search worker');
        // A deviating page is refused inside its transaction: nothing of it lands.
        await assert.rejects(grouped(store, 'q', ['bravo block'], 3), EmbedDimensionConflict);
        assert.equal(store.pageState({ source: 'a', externalId: 'q' }), null);
        assert.equal(store.getMeta('embedDim:stub'), '2');
      } finally { store.close(); }
    });

    await t.test('Store: a URL-only change moves the anchors in place instead of rewriting every chunk', () => {
      const store = new Store(dbPath('moved'));
      try {
        put(store, 'p', ['alpha block', 'bravo block', 'charlie block']);
        const pageId = store.pageWithChunks(1)!.pageId;
        const before = chunkRows(store, pageId);
        const marked = revisionOf(store, pageId)!;
        const vectorRevision = Number(store.getMeta('vectorRevision'));
        const url = 'https://example.test/a/p-renamed';
        const rows = ['alpha block', 'bravo block', 'charlie block'].map((text, i) => chunk(url, i, text));
        store.upsertPage({ url, source: 'a', title: 'Page p', description: '', language: null, embedModel: 'stub', externalId: 'p' },
          rows, rows.map((row) => vec(row.text.length)));
        const after = chunkRows(store, pageId);
        assert.deepEqual(after.map((r) => r.id), before.map((r) => r.id), 'every row kept its id, and with it its keyword row');
        const anchors = (store['db'].prepare('SELECT anchor_url FROM chunks WHERE page_id = ? ORDER BY ordinal').all(pageId) as { anchor_url: string }[])
          .map((r) => r.anchor_url);
        assert.deepEqual(anchors, [`${url}#s0`, `${url}#s1`, `${url}#s2`]);
        assert.equal(store.getChunks([after[0]!.id]).get(after[0]!.id)!.anchorUrl, `${url}#s0`);
        // Not evicted from the search worker's cache: the vectors did not move.
        assert.equal(revisionOf(store, pageId), marked);
        assert(Number(store.getMeta('vectorRevision')) > vectorRevision, 'but the commit is ours');
        if (store.hasFts) assert.deepEqual(store.keywordSearch('bravo', 5).map((h) => h.id), [after[1]!.id]);
      } finally { store.close(); }
    });

    await t.test('Store: vector_changes forgets deleted pages, and a search cache older than that resets', () => {
      const path = dbPath('vector-changes');
      const writer = new Store(path, { vectorChanges: { keep: 3, every: 1 } });
      const reader = new Store(path, { vectorCacheBytes: 1024 * 1024 });
      try {
        put(writer, 'gone', ['alpha block']);
        put(writer, 'kept', ['bravo block']);
        const gone = pageIdOf(writer, 'gone');
        const goneChunk = chunkRows(writer, gone)[0]!.id;
        const query = vec('alpha block'.length);
        assert(reader.vectorSearch(query, 5, 'stub').some((h) => h.id === goneChunk), 'cached while it existed');
        writer.removePage({ source: 'a', externalId: 'gone' });
        for (let i = 0; i < 8; i++) put(writer, `later${i}`, [`later block ${i}`]);
        assert.equal(revisionOf(writer, gone), undefined, 'the marker of a long-deleted page is gone');
        assert(Number(writer.getMeta('vectorChangesFloor')) > 0);
        const kept = pageIdOf(writer, 'kept');
        assert.notEqual(revisionOf(writer, kept), undefined, 'a live page keeps its marker');
        // The reader's cache predates the floor. Invalidating would evict only
        // what the remaining markers name — and the deleted page is no longer
        // named, so its matrix would stay cached, taking budget, for as long
        // as the process runs. It has to reset instead.
        assert(!reader.vectorSearch(query, 20, 'stub').some((h) => h.id === goneChunk), 'a deleted page scored');
        const live = (writer['db'].prepare('SELECT COUNT(*) n FROM pages').get() as { n: number }).n;
        assert.equal(reader.vectorCacheStats().pages, live, 'the deleted page is still cached');
      } finally { reader.close(); writer.close(); }
    });

    await t.test('WalCheckpointer: close() still waits after release() grace timer fires', async () => {
      const path = dbPath('cp-release');
      const store = new Store(path);
      store.close();
      const cp = new Checkpointer(path, CHECKPOINTER_DEFAULTS, () => {});
      const realTerminate = cp['worker'].terminate.bind(cp['worker']);
      let terminateCalls = 0;
      try {
        // Simulate a worker stuck inside a long checkpoint: it ignores 'close'
        // and does not finish before the release grace period elapses.
        cp['worker'].postMessage = () => {};
        cp['worker'].terminate = async () => { terminateCalls++; return 0; };
        cp.release(10);
        await new Promise((r) => setTimeout(r, 40));
        assert(terminateCalls >= 1, 'release grace timer requested termination');
        const started = Date.now();
        cp.close(80);
        const waited = Date.now() - started;
        assert(waited >= 50, `close() returned after ${waited} ms without waiting for the worker`);
      } finally {
        await realTerminate();
      }
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

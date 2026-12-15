/**
 * The writer thread (`src/store-writer.ts`): the upload path's writes on a
 * thread and a connection of their own, with every rule the in-process group
 * commit had — per-item outcomes after the commit, rollback per item, the
 * embedDim conflict as its own class, revision bookkeeping per page, the item
 * lock held until the commit, a flushed group and one `index.db` at close —
 * plus the ones the thread adds: vectors move instead of being copied, the
 * main connection writes nothing once the thread runs, and a dead writer fails
 * its items and is replaced instead of taking the process down.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import type { Chunk } from '../src/chunk.js';
import { Store, EmbedDimensionConflict } from '../src/store.js';
import { MAX_WRITER_RESTARTS, deserializeWriteError, serializeWriteError, transferableVectors, writerCrashError } from '../src/store-writer.js';
import { StoreWriterError } from '../src/storage-error.js';
import { describeError } from '../src/request.js';
import { withItemLock } from '../src/ingest.js';

const chunk = (url: string, ordinal: number, text: string): Chunk => ({
  url, anchorUrl: `${url}#s${ordinal}`, pageTitle: 'Title', heading: `Heading ${ordinal}`, ordinal, text,
});

function grouped(store: Store, id: string, texts: string[], dim = 2, vectors?: Float32Array[]) {
  const url = `https://example.test/a/${id}`;
  const rows = texts.map((text, i) => chunk(url, i, text));
  return store.upsertPageGrouped(
    { url, source: 'a', title: `Page ${id}`, description: '', language: null, embedModel: 'stub', externalId: id, embedDim: dim },
    rows, vectors ?? rows.map((row) => Float32Array.from({ length: dim }, (_, d) => Math.cos(row.text.length + d))),
  );
}

const until = async (condition: () => boolean | Promise<boolean>, ms = 8000) => {
  const deadline = Date.now() + ms;
  while (!(await condition()) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  return condition();
};

test('Store writer thread', async (t) => {
  await t.test('transferableVectors: whole buffers once each, never a view on a shared one', () => {
    const own = new Float32Array([1, 2]);
    const shared = new Float32Array(4);
    const left = shared.subarray(0, 2);
    const right = shared.subarray(2, 4);
    // The same object twice: two identical passages on one page reuse one vector.
    const list = transferableVectors([own, left, own, right, undefined as never]);
    assert.deepEqual(list, [own.buffer], 'a view would take its neighbours along; a buffer twice is a DataCloneError');
  });

  await t.test('serializeWriteError: the dimension conflict keeps its class across the thread boundary', () => {
    const back = deserializeWriteError(serializeWriteError(new EmbedDimensionConflict('m', 768, 1024)));
    assert(back instanceof EmbedDimensionConflict, 'indexPage only turns this class into the error with the next step');
    assert.deepEqual([(back as EmbedDimensionConflict).model, (back as EmbedDimensionConflict).dim, (back as EmbedDimensionConflict).known], ['m', 768, 1024]);
    const other = deserializeWriteError(serializeWriteError(Object.assign(new Error('disk I/O error'), { name: 'SqliteError' })));
    assert.equal(other.message, 'disk I/O error');
    assert.equal(other.name, 'SqliteError');
    assert.match(writerCrashError('exit 1').message, /may not have been stored.*Push it again/);
  });

  const dir = mkdtempSync(join(tmpdir(), 'sitemind-writer-'));
  const dbPath = (name: string) => join(dir, `${name}.db`);
  try {
    await t.test('Writes land through the thread with per-item outcomes, one commit per group, a failing page alone', async () => {
      const store = new Store(dbPath('group'), { writer: 'thread', groupCommit: { maxItems: 32, maxDelayMs: 40 } });
      try {
        await grouped(store, 'pin', ['pinned first']);
        const before = (await store.writerHandle!.stats()).groupCommits;
        const results = await Promise.allSettled([
          grouped(store, 'one', ['alpha block']),
          // Pinned at 2 dimensions: this page must fail, and only this page.
          grouped(store, 'odd', ['bravo block'], 3),
          grouped(store, 'two', ['charlie block']),
        ]);
        assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled']);
        assert((results[1] as PromiseRejectedResult).reason instanceof EmbedDimensionConflict);
        assert.equal((await store.writerHandle!.stats()).groupCommits, before + 1, 'three pages, one commit');
        // Read back on the main connection, right after the answer: the commit
        // came before the answer.
        assert.notEqual(store.pageState({ source: 'a', externalId: 'one' }), null);
        assert.equal(store.pageState({ source: 'a', externalId: 'odd' }), null, 'the failed page left nothing behind');
        const revisions = store['db'].prepare(
          `SELECT p.external_id id, v.revision r FROM vector_changes v JOIN pages p ON p.id = v.page_id`).all() as { id: string; r: number }[];
        const rev = new Map(revisions.map((row) => [row.id, row.r]));
        assert(rev.get('one') !== undefined && rev.get('two') !== undefined && rev.get('one') !== rev.get('two'),
          'every page marks its own change, as it would in a commit of its own');
        assert.equal(store.getMeta('embedDim:stub'), '2');
        // The search worker resets its whole cache on a foreign write; the
        // writer's commits must never count as one, nor the main connection's.
        assert.equal(store.getMeta('foreignWrites'), null);
      } finally { store.close(); }
    });

    await t.test('Vectors move to the writer instead of being copied', async () => {
      const store = new Store(dbPath('transfer'), { writer: 'thread' });
      try {
        const vectors = [Float32Array.from([0.6, 0.8]), Float32Array.from([0.8, 0.6])];
        await grouped(store, 'p', ['alpha block', 'bravo block'], 2, vectors);
        assert.deepEqual(vectors.map((v) => v.length), [0, 0], 'detached: the buffers went to the writer thread');
        const stored = store.reusableEmbeddings({ source: 'a', externalId: 'p' }, 'stub');
        assert.deepEqual([...stored.values()].map((v) => [...v].map((x) => +x.toFixed(2))).sort(), [[0.6, 0.8], [0.8, 0.6]]);
      } finally { store.close(); }
    });

    await t.test('Once the writer runs, the main connection refuses to write; startup writes before it are fine', async () => {
      const store = new Store(dbPath('refuse'), { writer: 'thread' });
      try {
        store.applyIndexFingerprint('fp-1');
        store.warmWriter();
        await grouped(store, 'p', ['alpha block']);
        assert.throws(() => store.removePage({ source: 'a', externalId: 'p' }), /writer thread/);
        assert.equal(await store.removePageAsync({ source: 'a', externalId: 'p' }), true);
        assert.equal(store.pageState({ source: 'a', externalId: 'p' }), null);
        assert.equal(store.getMeta('foreignWrites'), null, 'the startup write was before the writer took its baseline');
        // The checkpoint worker the startup write started on this connection
        // is gone: it would count only this connection's commits.
        assert.equal(store['checkpointer'], null);
      } finally { store.close(); }
    });

    await t.test('Metadata: nothing to change is answered without a round trip, a move goes through the writer', async () => {
      const store = new Store(dbPath('metadata'), { writer: 'thread' });
      try {
        await grouped(store, 'p', ['alpha block']);
        const url = 'https://example.test/a/p';
        const calls: string[] = [];
        const writer = store.writerHandle!;
        const original = writer.updatePageMetadata.bind(writer);
        writer.updatePageMetadata = (...args) => { calls.push('writer'); return original(...args); };
        assert.equal(await store.updatePageMetadataAsync({ source: 'a', externalId: 'p' }, url, null), false);
        assert.deepEqual(calls, [], 'a resumed run lands here for every unchanged item');
        assert.equal(await store.updatePageMetadataAsync({ source: 'a', externalId: 'p' }, `${url}-moved`, 5), true);
        assert.deepEqual(calls, ['writer']);
        assert.equal(store.pageState({ source: 'a', externalId: 'p' })!.url, `${url}-moved`);
      } finally { store.close(); }
    });

    await t.test('The item lock is held until the writer committed, so a DELETE of that item waits for it', async () => {
      const store = new Store(dbPath('lock'), { writer: 'thread', groupCommit: { maxItems: 32, maxDelayMs: 150 } });
      try {
        const order: string[] = [];
        const upload = withItemLock(store, 'a', 'x', async () => {
          await grouped(store, 'x', ['alpha block']);
          order.push('committed');
        });
        const del = withItemLock(store, 'a', 'x', async () => {
          order.push('delete');
          return store.removePageAsync({ source: 'a', externalId: 'x' });
        });
        await upload;
        assert.equal(await del, true, 'the delete found the committed page');
        assert.deepEqual(order, ['committed', 'delete']);
      } finally { store.close(); }
    });

    await t.test('The writer store checkpoints the WAL on its commits, and close() flushes and leaves one index.db', async () => {
      const path = dbPath('close');
      const store = new Store(path, { writer: 'thread', checkpointMs: 20, checkpoint: { quietMs: 0 },
        groupCommit: { maxItems: 32, maxDelayMs: 30 } });
      await Promise.all(Array.from({ length: 20 }, (_, i) => grouped(store, `p${i}`, [`block ${i} alpha`, `block ${i} bravo`])));
      assert(await until(async () => (await store.writerHandle!.stats()).checkpoints >= 1),
        'the checkpoint worker hears about the writer thread\'s commits');
      // Pending in the writer's group when close() comes.
      const late = store.upsertPageGrouped(
        { url: 'https://example.test/a/late', source: 'a', title: 'Late', description: '', language: null, embedModel: 'stub', externalId: 'late', embedDim: 2 },
        [chunk('https://example.test/a/late', 0, 'late block')], [Float32Array.from([1, 0])]);
      store.close();
      await late;
      assert.equal(existsSync(`${path}-wal`), false, 'no WAL left behind');
      assert.equal(existsSync(`${path}-shm`), false, 'no shared-memory file left behind');
      const reopened = new Store(path);
      try {
        assert.notEqual(reopened.pageState({ source: 'a', externalId: 'late' }), null, 'the pending group was written');
        assert.equal(reopened.stats().pages, 21);
      } finally { reopened.close(); }
    });

    await t.test('close() gives up on a writer stuck behind another connection\'s lock after its timeout', async () => {
      const path = dbPath('close-stuck');
      const store = new Store(path, { writer: 'thread', groupCommit: { maxItems: 32, maxDelayMs: 60_000 } });
      const warn = console.warn;
      const warned: string[] = [];
      console.warn = (m: string) => { warned.push(m); };
      const other = new DatabaseSync(path);
      try {
        store.warmWriter();
        // Pending in the writer's group; its flush at close needs the lock held below.
        const pending = grouped(store, 'stuck', ['alpha block']).catch(() => null);
        // The thread answers messages in order: once this round trip is back,
        // the page sits in its group.
        await store.writerHandle!.stats();
        other.exec('BEGIN IMMEDIATE');
        const started = Date.now();
        store.writerHandle!.close(300);
        const elapsed = Date.now() - started;
        assert(elapsed < 2000, `close() waited ${elapsed} ms; the writer's busy timeout won over the close deadline`);
        assert(warned.some((m) => /did not close in time/.test(m)), warned.join(' | '));
        other.exec('ROLLBACK');
        await pending;
      } finally {
        console.warn = warn;
        if (other.isTransaction) other.exec('ROLLBACK');
        other.close();
        store.close();
      }
    });

    await t.test('A writer that dies fails what it had in flight and is replaced; the process carries on', async () => {
      const store = new Store(dbPath('crash'), { writer: 'thread', groupCommit: { maxItems: 32, maxDelayMs: 60_000 } });
      const warn = console.error;
      const logged: string[] = [];
      console.error = (m: string) => { logged.push(m); };
      try {
        store.warmWriter();
        // Held in the writer's group (a minute's delay) when the thread dies.
        const inFlight = grouped(store, 'lost', ['alpha block']);
        await store.writerHandle!.stats();
        await store.writerHandle!.crashForTest();
        await assert.rejects(inFlight, /store writer stopped.*Push it again/);
        assert.equal(store.pageState({ source: 'a', externalId: 'lost' }), null, 'rolled back with the thread');
        const next = store.upsertPageGrouped(
          { url: 'https://example.test/a/next', source: 'a', title: 'Next', description: '', language: null, embedModel: 'stub', externalId: 'next', embedDim: 2 },
          [chunk('https://example.test/a/next', 0, 'next block')], [Float32Array.from([1, 0])]);
        // The new writer has the same minute's delay; close() flushes it.
        await store.writerHandle!.stats();
        assert.equal(store.writerHandle!.crashes, 1);
        store.close();
        await next;
        assert(logged.some((m) => /store writer stopped/.test(m)));
      } finally { console.error = warn; }
      const reopened = new Store(dbPath('crash'));
      try { assert.notEqual(reopened.pageState({ source: 'a', externalId: 'next' }), null); } finally { reopened.close(); }
    });
    await t.test('A writer that stopped for good shows in its health and refuses writes with a reason, not "internal"', async () => {
      // After five crashes in a row every write was refused, the uploader got
      // "Something went wrong internally" and /api/status said all was well.
      const store = new Store(dbPath('stopped'), { writer: 'thread' });
      const warn = console.error;
      console.error = () => {};
      try {
        assert.deepEqual(store.writerHealth(), { thread: true, ok: true, crashes: 0, lastCrash: null, stopped: null });
        for (let n = 1; n <= MAX_WRITER_RESTARTS + 1; n++) {
          store.warmWriter();
          await store.writerHandle!.crashForTest();
          assert(await until(() => store.writerHandle!.crashes === n), `crash ${n} handled`);
        }
        const health = store.writerHealth();
        assert.equal(health.ok, false);
        assert.equal(health.crashes, MAX_WRITER_RESTARTS + 1);
        assert.match(health.lastCrash!, /^exit \d/);
        assert.match(health.stopped!, /refused until the app restarts/);
        const refused = await grouped(store, 'refused', ['alpha block']).then(() => null, (err: unknown) => err);
        assert(refused instanceof StoreWriterError);
        const reason = describeError(refused);
        assert.equal(reason.code, undefined);
        assert.match(reason.message, /store writer stopped 6× in a row.*refused until the app restarts/);
      } finally { console.error = warn; store.close(); }
      // A store that writes on its own connection has no thread to lose.
      const inline = new Store(dbPath('inline-health'));
      try { assert.deepEqual(inline.writerHealth(), { thread: false, ok: true, crashes: 0, lastCrash: null, stopped: null }); } finally { inline.close(); }
    });

    await t.test('A thread that dies inside a write transaction takes its lock and its rows with it', async () => {
      // What the restart relies on: otherwise the next writer's BEGIN
      // IMMEDIATE would wait for a lock nobody will ever release.
      const path = dbPath('dead-tx');
      const db = new DatabaseSync(path);
      try {
        db.exec('PRAGMA journal_mode = WAL; CREATE TABLE t(x)');
        const worker = new Worker(`
          const { DatabaseSync } = require('node:sqlite');
          const db = new DatabaseSync(${JSON.stringify(path)});
          db.exec('BEGIN IMMEDIATE'); db.exec("INSERT INTO t VALUES('half')");
          require('node:worker_threads').parentPort.postMessage('inside');
          setInterval(() => {}, 1000);`, { eval: true });
        await new Promise((r) => worker.once('message', r));
        await worker.terminate();
        db.exec('PRAGMA busy_timeout = 2000');
        db.exec('BEGIN IMMEDIATE');
        db.exec('COMMIT');
        assert.deepEqual(db.prepare('SELECT x FROM t').all(), []);
      } finally { db.close(); }
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

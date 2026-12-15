/**
 * `src/connection.ts`: the connection to the model servers, without Fastify
 * and without a model server. `connect` is a stub; the store only answers what
 * `runConnect` logs. The console is muted because `runConnect` prints its
 * startup lines there.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initialStatus } from '../src/provider.js';
import { ModelConnection } from '../src/connection.js';
import { ModelError } from '../src/model.js';

const connCfg = { chat: { host: 'http://h', model: 'chat', protocol: 'openai' },
  embed: { host: 'http://h', model: 'e', protocol: 'openai' } } as never;
const connStore = { hasFts: true,
  stats: () => ({ pages: 0, chunks: 0, lastIndexedAt: null, sources: [] }) } as never;
const okStatus = { ...initialStatus(connCfg, ''), ok: true };
const muted = async <T,>(fn: () => Promise<T>): Promise<T> => {
  const { log, error } = console;
  console.log = () => {};
  console.error = () => {};
  try { return await fn(); } finally { console.log = log; console.error = error; }
};

test('ModelConnection', async (t) => {
  await t.test('ModelConnection: a failure from before a successful reconnect does not mark offline', () => muted(async () => {
    // A question that hit its deadline after 120 s while the reconnect had
    // already succeeded put the app offline for everybody, on an error that
    // proved nothing about the current connection.
    const conn = new ModelConnection(connCfg, connStore, true, {
      describe: (e) => ({ message: (e as Error).message }),
      connect: async () => okStatus,
    });
    try {
      const before = conn.generation;
      assert((await conn.connect()).ok);
      assert.equal(conn.generation, before + 1);
      conn.noteFailure(new ModelError('refused'), before);
      assert.equal(conn.status.ok, true, 'an old generation put the app offline');
      assert.equal(conn.reconnectPending, false);
      // The same error on the current generation does count.
      conn.noteFailure(new ModelError('refused'));
      assert.equal(conn.status.ok, false);
      assert.equal(conn.status.message, 'refused');
      assert.equal(conn.reconnectPending, true);
    } finally {
      conn.close();
    }
  }));

  await t.test('ModelConnection: a non-ModelError from connect is caught and retried, not thrown', () => muted(async () => {
    // `connect()` rethrows everything that is not a ModelError, and the retry
    // timer calls this with `void`: an escaping rejection ends the process
    // without the onClose hook, so with an uncheckpointed WAL. Reachable with
    // a QueueFullError from the warmup during a bulk upload.
    let calls = 0;
    const conn = new ModelConnection(connCfg, connStore, true, {
      describe: (e) => ({ message: (e as Error).message }),
      connect: async () => {
        calls++;
        if (calls === 1) throw new TypeError('queue full');
        return okStatus;
      },
      reconnectIntervalMs: 5,
    });
    try {
      const status = await conn.connect();
      assert.equal(status.ok, false);
      assert.equal(status.message, 'queue full');
      assert.equal(conn.reconnectPending, true, 'no retry was scheduled');
      for (let i = 0; i < 100 && !conn.status.ok; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(calls, 2);
      assert.equal(conn.status.ok, true);
      assert.equal(conn.generation, 1);
    } finally {
      conn.close();
    }
  }));

  await t.test('ModelConnection: after close() a failed attempt schedules nothing', () => muted(async () => {
    // A retry timer after shutdown would reconnect against a closed store.
    const conn = new ModelConnection(connCfg, connStore, true, {
      describe: (e) => ({ message: (e as Error).message }),
      connect: async () => { throw new TypeError('boom'); },
    });
    conn.close();
    await conn.connect();
    assert.equal(conn.reconnectPending, false);
  }));
});

test('ModelConnection — embed timeouts', async (t) => {
  const timedOut = (call?: 'chat' | 'embed') =>
    new ModelError('did not answer', undefined, null, true, call ? { call } : {});
  const setup = () => {
    const asked: string[] = [];
    const conn = new ModelConnection(connCfg, connStore, true, {
      describe: (e) => ({ message: (e as Error).message }),
      connect: async () => okStatus,
      // The chat host answers, the embed host hangs.
      serverAnswers: async (_cfg, kind = 'chat') => { asked.push(kind); return kind === 'chat'; },
    });
    return { conn, asked };
  };
  const settle = () => new Promise((r) => setTimeout(r, 10));

  await t.test('a hung embed host goes offline even while chat streams fine', () => muted(async () => {
    // The embed timeout used to probe the chat host and be excused by a recent
    // chat token, so the embed host never went offline.
    const { conn, asked } = setup();
    try {
      await conn.connect();
      conn.noteProgress();
      conn.noteFailure(timedOut(), conn.generation, 'embed');
      await settle();
      assert.deepEqual(asked, ['embed']);
      assert.equal(conn.status.ok, false);
    } finally { conn.close(); }
  }));

  await t.test('the kind the error carries counts when the caller names none', () => muted(async () => {
    const { conn, asked } = setup();
    try {
      await conn.connect();
      conn.noteFailure(timedOut('embed'));
      await settle();
      assert.deepEqual(asked, ['embed']);
      assert.equal(conn.status.ok, false);
    } finally { conn.close(); }
  }));

  await t.test('a chat timeout keeps the recent-progress shortcut and the chat probe', () => muted(async () => {
    const { conn, asked } = setup();
    try {
      await conn.connect();
      conn.noteProgress();
      conn.noteFailure(timedOut());
      await settle();
      assert.deepEqual(asked, [], 'a recent chat token should have excused it');
      conn.lastModelProgressAt = null;
      conn.noteFailure(timedOut());
      await settle();
      assert.deepEqual(asked, ['chat']);
      assert.equal(conn.status.ok, true);
    } finally { conn.close(); }
  }));
});

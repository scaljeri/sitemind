import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import { baseConfig } from './helpers.mjs';
import { Store } from '../src/store.js';
import { inputHash, readItems } from '../src/upload.js';

test('Source registration is token protected, immediately usable and durable across startup cleanup', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-source-routes-'));
  const cfg = await baseConfig();
  cfg.dbPath = join(dir, 'index.db');
  cfg.embed = null;
  cfg.sources = [{ id: 'configured', title: 'Configured' }];
  const headers = { authorization: 'Bearer write-token' };
  const source = { id: 'new-docs', title: 'New documentation', url: 'https://docs.example/' };
  let context = await createApp(cfg, 'write-token', 'read-token');
  try {
    await t.test('rejects anonymous, malformed and read-token requests before parsing', async () => {
      for (const authorization of [undefined, 'Bearer read-token']) {
        const reply = await context.app.inject({ method: 'POST', url: '/api/upload',
          headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
          payload: '{not json' });
        assert.equal(reply.statusCode, 401);
      }
      const invalid = await context.app.inject({ method: 'POST', url: '/api/upload', headers, payload: { id: '../bad' } });
      assert.equal(invalid.statusCode, 400);
    });
    await t.test('creates an empty source and lists it in config and upload discovery', async () => {
      const reply = await context.app.inject({ method: 'POST', url: '/api/upload', headers, payload: source });
      assert.equal(reply.statusCode, 201, reply.body);
      assert.deepEqual(reply.json().source, source);
      const retry = await context.app.inject({ method: 'POST', url: '/api/upload', headers, payload: source });
      assert.equal(retry.statusCode, 200);
      for (const url of ['/api/config', '/api/upload']) {
        const response = await context.app.inject({ url, headers });
        assert.ok(response.json().sources.some((entry: { id: string; pages: number }) => entry.id === source.id && entry.pages === 0));
      }
    });
    await t.test('uploads, checks and deletes items under a dynamically registered source', async () => {
      const item = { id: 'page', url: 'https://docs.example/page', format: 'html',
        body: '<main><h1>Runtime registration</h1><p>Dynamically registered documentation is immediately searchable.</p></main>' };
      const reply = await context.app.inject({ method: 'POST', url: `/api/upload/${source.id}`, headers, payload: item });
      assert.equal(reply.json().new, 1, reply.body);
      const page = context.store.pageState({ source: source.id, externalId: item.id });
      assert.ok(page);
      assert.equal(context.store.sourceTitle(source.id), source.title);
      const check = await context.app.inject({ method: 'POST', url: `/api/upload/${source.id}/check`, headers,
        payload: [{ id: item.id, url: item.url, hash: inputHash(readItems(item).items[0]!), lastUpdated: null }] });
      assert.equal(check.statusCode, 200, check.body);
      assert.equal(check.json().results[0].needed, false);
      if (context.store.hasFts) {
        await context.app.inject({ method: 'POST', url: '/api/upload/configured', headers,
          payload: { ...item, id: 'other', body: '<h1>Documentation</h1><p>Documentation for a different source.</p>' } });
        const search = await context.app.inject(`/api/search?q=documentation&sources=${source.id}`);
        assert.equal(search.statusCode, 200, search.body);
        const hits = search.json().hits as { sourceId: string; source: string }[];
        assert.ok(hits.length > 0);
        assert.ok(hits.every((hit) => hit.sourceId === source.id && hit.source === source.title));
      }
      const unknown = await context.app.inject({ method: 'DELETE', url: '/api/upload/still-unknown/page', headers });
      assert.equal(unknown.statusCode, 404);
      const remove = await context.app.inject({ method: 'DELETE', url: `/api/upload/${source.id}/page`, headers });
      assert.equal(remove.statusCode, 200);
      await context.app.inject({ method: 'POST', url: `/api/upload/${source.id}`, headers, payload: item });
    });

    await t.test('deleting a source drains admitted writes before removing it', async () => {
      const url = '/api/upload/racing';
      await context.app.inject({ method: 'POST', url: '/api/upload', headers, payload: { id: 'racing', title: 'Racing' } });
      let markEntered!: () => void, release!: () => void;
      const entered = new Promise<void>(resolve => { markEntered = resolve; });
      const paused = new Promise<void>(resolve => { release = resolve; });
      const original = context.store.upsertPageGrouped.bind(context.store);
      context.store.upsertPageGrouped = async (...args) => {
        markEntered();
        await paused;
        return original(...args);
      };
      const payload = { id: 'one', url: 'https://docs.example/racing', body: 'This document belongs to a source being deleted during an active upload.' };
      const upload = context.app.inject({ method: 'POST', url, headers, payload }).then(reply => reply.json());
      try {
        await Promise.race([entered, upload.then(() => { throw new Error('upload did not reach the writer'); })]);
        const deletion = context.app.inject({ method: 'DELETE', url, headers }).then(reply => reply.json());
        await new Promise<void>(resolve => setImmediate(resolve));
        const late = await context.app.inject({ method: 'POST', url, headers, payload });
        assert.equal(late.statusCode, 409);
        const check = await context.app.inject({
          method: 'POST', url: `${url}/check`, headers,
          payload: [{ id: 'one', url: payload.url, hash: 'a'.repeat(64), lastUpdated: null }],
        });
        assert.equal(check.statusCode, 409);
        release();
        assert.equal((await upload).new, 1);
        assert.equal((await deletion).pages, 1);
        assert.equal(context.store.countPages('racing'), 0);
      } finally {
        release();
        context.store.upsertPageGrouped = original;
      }
    });

    await t.test('startup keeps API-source pages while removing orphaned config-source pages', async () => {
      await context.app.close();
      const store = new Store(cfg.dbPath);
      try {
        store.upsertPage({ source: 'removed-config', url: 'https://old.example/', title: 'Old', description: '',
          language: null, externalId: 'old', embedModel: '' }, [], []);
      } finally { store.close(); }
      context = await createApp(cfg, 'write-token', 'read-token');
      assert.equal(context.store.countPages(source.id), 1);
      assert.equal(context.store.countPages('removed-config'), 0);
      assert.equal(context.store.sourceTitle(source.id), source.title);
      assert.ok((await context.app.inject('/api/config')).json().sources.some((entry: { id: string }) => entry.id === source.id));
    });

    await t.test('DELETE /api/upload/:source unregisters an API source and removes its pages', async () => {
      const anonymous = await context.app.inject({ method: 'DELETE', url: `/api/upload/${source.id}` });
      assert.equal(anonymous.statusCode, 401);
      const reader = await context.app.inject({ method: 'DELETE', url: `/api/upload/${source.id}`,
        headers: { authorization: 'Bearer read-token' } });
      assert.equal(reader.statusCode, 401);
      // A config source would be declared again at the next start.
      const configured = await context.app.inject({ method: 'DELETE', url: '/api/upload/configured', headers });
      assert.equal(configured.statusCode, 409, configured.body);
      assert.match(configured.json().error, /config file/);
      const pagesBefore = context.store.countPages(source.id);
      assert.ok(pagesBefore > 0);
      const remove = await context.app.inject({ method: 'DELETE', url: `/api/upload/${source.id}`, headers });
      assert.equal(remove.statusCode, 200, remove.body);
      assert.deepEqual(remove.json(), { source: source.id, status: 'deleted', pages: pagesBefore });
      assert.equal(context.store.countPages(source.id), 0);
      for (const url of ['/api/config', '/api/upload']) {
        const listed = (await context.app.inject({ url, headers })).json().sources as { id: string }[];
        assert.ok(!listed.some((entry) => entry.id === source.id), url);
      }
      const again = await context.app.inject({ method: 'DELETE', url: `/api/upload/${source.id}`, headers });
      assert.equal(again.statusCode, 404);
      const push = await context.app.inject({ method: 'POST', url: `/api/upload/${source.id}`, headers,
        payload: { id: 'late', url: 'https://docs.example/late', body: 'Too late.' } });
      assert.equal(push.statusCode, 404);
      // Survives a restart: nothing comes back from the registration table.
      await context.app.close();
      context = await createApp(cfg, 'write-token', 'read-token');
      assert.ok(!context.store.sources().some((entry) => entry.id === source.id));
      assert.equal(context.store.countPages('configured') > 0 || !context.store.hasFts, true);
    });
  } finally {
    await context.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Source registration follows the machine port split', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-sources-port-'));
  const cfg = await baseConfig();
  cfg.dbPath = join(dir, 'index.db');
  const { app, machine } = await createApp(cfg, 'write-token', null, 0);
  try {
    const request = { method: 'POST' as const, url: '/api/upload',
      headers: { authorization: 'Bearer write-token' }, payload: { id: 'docs', title: 'Docs' } };
    assert.equal((await app.inject(request)).statusCode, 404);
    assert.equal((await machine!.inject(request)).statusCode, 201);
  } finally {
    await machine!.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Source registration does not exist when uploading is disabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-sources-off-'));
  const cfg = await baseConfig();
  cfg.dbPath = join(dir, 'index.db');
  const { app } = await createApp(cfg);
  try {
    assert.equal((await app.inject({ method: 'POST', url: '/api/upload', payload: {} })).statusCode, 404);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

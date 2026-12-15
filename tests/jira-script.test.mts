import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { baseConfig, close, listen } from './helpers.mjs';
import { createApp } from '../src/app.js';
import {
  buildJql, importJira, issueToItem, jiraBase, jiraGet, jiraHeaders, jiraIssues, jiraSettings, projectKey, sinceMinutes, trustCaFile,
} from '../scripts/jira.js';

const issue = (n: number, extra: Record<string, unknown> = {}) => ({
  id: String(10000 + n),
  key: `PROJ-${n}`,
  fields: {
    summary: `Issue number ${n}`,
    issuetype: { name: 'Bug' }, status: { name: 'Open' }, resolution: null, priority: { name: 'Major' },
    labels: ['plugins'], components: [{ name: 'Loader' }], fixVersions: [],
    updated: '2026-08-05T14:22:00.000+0200',
    description: `Raw description ${n}`,
    comment: { total: 0, maxResults: 0, comments: [] },
  },
  renderedFields: { description: `<p>Rendered description of issue ${n} about the extension loader.</p>`, comment: { comments: [] } },
  ...extra,
});

test('Jira settings, JQL and headers validate their input', () => {
  assert.equal(jiraBase(' https://jira.example.com/ '), 'https://jira.example.com');
  assert.equal(jiraBase('https://example.com/jira'), 'https://example.com/jira');
  // A terminal paste left a border glyph after padding; the message must show it.
  assert.throws(() => jiraBase('https://jira.local' + ' '.repeat(80) + '┃ ** **'), /"https:\/\/jira\.local +┃ \*\* \*\*"/);
  for (const bad of ['', 'jira.example.com', 'ftp://jira.example.com', 'https://u:p@jira.example.com', 'https://j.example/?x=1']) {
    assert.throws(() => jiraBase(bad), /JIRA_URL/);
  }
  assert.equal(jiraHeaders(' secret-pat ').authorization, 'Bearer secret-pat');
  for (const bad of ['', 'Bearer secret-pat', 'secret\r\nX: y']) {
    assert.throws(() => jiraHeaders(bad), (error: Error) => /JIRA_TOKEN/.test(error.message) && !/secret/.test(error.message));
  }
  assert.equal(projectKey(' proj '), 'PROJ');
  for (const bad of ['', '1AB', 'PR OJ', 'P") OR project = X']) assert.throws(() => projectKey(bad));

  assert.equal(buildJql('PROJ'), 'project = "PROJ" ORDER BY key ASC');
  assert.equal(buildJql('PROJ', { after: 'PROJ-9', sinceMinutes: 90 }),
    'project = "PROJ" AND updated >= -90m AND key > "PROJ-9" ORDER BY key ASC');

  const now = Date.parse('2026-11-27T12:00:00Z');
  assert.equal(sinceMinutes('2026-11-27T11:00:00Z', now), 120);
  assert.equal(sinceMinutes('2026-11-27T11:00:00Z', now, true), null);
  assert.equal(sinceMinutes(undefined, now), null);
  assert.equal(sinceMinutes('not a date', now), null);
  assert.equal(sinceMinutes('2026-11-28T00:00:00Z', now), null);

  const env = { JIRA_PROJECT: 'proj' };
  const settings = jiraSettings({}, env);
  assert.equal(settings.project, 'PROJ');
  assert.equal(settings.source, 'jira-proj');
  assert.equal(settings.title, 'Jira PROJ');
  assert.equal(jiraSettings({ project: 'OTHER' }, env).project, 'OTHER');
  const saved = { project: 'PROJ', base: 'https://app.test', jiraUrl: 'https://jira.test', syncedAt: '2026-11-27T11:00:00Z' };
  const checkpoint = (base: string, jiraUrl: string, record: object = saved) =>
    jiraSettings({ url: base }, { ...env, JIRA_URL: jiraUrl }, () => record).syncedAt;
  assert.equal(checkpoint(saved.base + '/', saved.jiraUrl + '/'), saved.syncedAt);
  assert.equal(checkpoint('https://new-app.test', saved.jiraUrl), undefined);
  assert.equal(checkpoint(saved.base, 'https://new-jira.test'), undefined);
  assert.equal(checkpoint(saved.base, saved.jiraUrl, { project: 'PROJ', syncedAt: saved.syncedAt }), undefined);
  assert.throws(() => jiraSettings({}, {}), /--project/);
  assert.throws(() => jiraSettings({ source: 'bad id' }, env), /source/i);
  assert.throws(() => jiraSettings({}, env, () => ({ project: 'OTHER' })), /holds Jira project OTHER/);
  assert.throws(() => jiraSettings({ 'batch-size': '0' }, env), /batch-size/);
});

test('Jira keyset pages keep the initial modification cutoff during a long import', async (t) => {
  const start = Date.parse('2026-11-27T12:00Z');
  let now = start;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const jql = new URL(url).searchParams.get('jql')!;
    const minutes = Number(/updated >= -(\d+)m/.exec(jql)?.[1]);
    const eligible = now - minutes * 60_000 <= start - 110 * 60_000;
    return Response.json({ issues: !jql.includes('key >') ? [issue(1)]
      : eligible && jql.includes('"PROJ-1"') ? [issue(2)] : [] });
  });
  const keys = [];
  for await (const { issue } of jiraIssues({ url: 'https://jira.test' }, 'PROJ', 120)) {
    keys.push(issue.key);
    now = start + 90 * 60_000;
  }
  assert.deepEqual(keys, ['PROJ-1', 'PROJ-2']);
});

test('--ca adds the PEM certificates to the built-in CAs', () => {
  // An internal CA gave SELF_SIGNED_CERT_IN_CHAIN; the file must add to the
  // trust store, not replace it, or SiteMind on a public CA stops working.
  const cert = (n: number) => `-----BEGIN CERTIFICATE-----\nAAA${n}\n-----END CERTIFICATE-----`;
  let set: string[] = [];
  const target = { getCACertificates: () => ['builtin'], setDefaultCACertificates: (certs: string[]) => { set = certs; } };
  const read = (() => `junk\n${cert(1)}\ntext\n${cert(2)}\n`) as never;
  assert.equal(trustCaFile('ca.pem', read, target as never), 2);
  assert.deepEqual(set, ['builtin', cert(1), cert(2)]);
  assert.throws(() => trustCaFile('ca.pem', (() => 'no cert') as never, target as never), /holds no PEM certificate/);
  const missing = (() => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); }) as never;
  assert.throws(() => trustCaFile('nope.pem', missing, target as never), /cannot read nope\.pem \(ENOENT\)/);
  assert.throws(() => trustCaFile('ca.pem', read, { getCACertificates: () => [] } as never), /Node 24\.5.*NODE_EXTRA_CA_CERTS=ca\.pem/);
  const broken = { getCACertificates: () => [], setDefaultCACertificates: () => { throw new Error('bad base64'); } };
  assert.throws(() => trustCaFile('ca.pem', read, broken as never), /cannot read \(bad base64\)/);
});

test('An issue becomes one HTML item with a heading and an anchor per comment', () => {
  const item = issueToItem(issue(5, {
    fields: { ...issue(5).fields, labels: ['a<b'], fixVersions: [{ name: '3.0' }], resolution: { name: "Won't Fix" } },
  }), 'https://jira.example.com', [
    { id: '88412', author: 'Peters', created: '2026-08-03T10:00:00.000+0200', html: '<p>This is intentional.</p>' },
    { id: '88530', author: 'De <Vries>', created: '2026-08-05T10:00:00.000+0200', body: 'Raw *wiki* <tag>\n\nSecond' },
    { id: '88600', author: 'Empty', created: '2026-08-06', body: '' },
  ]);
  assert.equal(item.id, '10005');
  assert.equal(item.url, 'https://jira.example.com/browse/PROJ-5');
  assert.equal(item.title, 'PROJ-5 — Issue number 5');
  assert.equal(item.lastUpdated, '2026-08-05T14:22:00.000+0200');
  assert.equal(item.format, 'html');
  assert.match(item.body, /^<p>PROJ-5 · Bug · Open · Won&#39;t Fix · Major · labels: a&lt;b · components: Loader · fix: 3\.0<\/p>/);
  assert.match(item.body, /<h2>Description<\/h2>\n<p>Rendered description of issue 5/);
  assert.match(item.body, /<h2 id="comment-88412">Comment — Peters, 2026-08-03<\/h2>\n<p>This is intentional\.<\/p>/);
  // Without a rendered body the raw text is escaped, never passed through as HTML.
  assert.match(item.body, /<h2 id="comment-88530">Comment — De &lt;Vries&gt;, 2026-08-05<\/h2>\n<p>Raw \*wiki\* &lt;tag&gt;<\/p>\n<p>Second<\/p>/);
  assert.doesNotMatch(item.body, /comment-88600/);

  const bare = issueToItem({ id: 1, key: 'X-1', fields: { summary: '' } }, 'https://j.example', []);
  assert.equal(bare.title, 'X-1');
  assert.equal(bare.lastUpdated, undefined);
  assert.doesNotMatch(bare.body, /Description/);
});

test('Jira requests retry a busy server, refuse redirects and name a refused token', async () => {
  let calls = 0;
  let mode = 'busy';
  const server = http.createServer((_req, res) => {
    calls++;
    if (mode === 'busy' && calls < 3) { res.writeHead(429, { 'retry-after': '1' }); return res.end('{}'); }
    if (mode === 'redirect') { res.writeHead(302, { location: 'https://sso.example/login' }); return res.end(); }
    if (mode === 'denied') { res.writeHead(401); return res.end('{}'); }
    if (mode === 'bad') { res.writeHead(400, { 'content-type': 'application/json' }); return res.end('{"errorMessages":["The value \'NOPE\' does not exist for the field \'project\'."]}'); }
    res.setHeader('content-type', 'application/json');
    res.end('{"ok":true}');
  });
  const url = `http://127.0.0.1:${await listen(server)}/rest/api/2/x`;
  const sleeps: number[] = [];
  const jira = { headers: jiraHeaders('t'), timeoutMs: 2000, sleep: async (ms: number) => { sleeps.push(ms); } };
  try {
    assert.deepEqual(await jiraGet(url, jira), { ok: true });
    assert.deepEqual(sleeps, [1000, 1000]);
    mode = 'redirect';
    await assert.rejects(jiraGet(url, jira), /redirected to https:\/\/sso\.example\/login/);
    mode = 'denied';
    await assert.rejects(jiraGet(url, jira), /HTTP 401.*JIRA_TOKEN/);
    mode = 'bad';
    await assert.rejects(jiraGet(url, jira), /HTTP 400.*'NOPE' does not exist/);
  } finally {
    await close(server);
  }
});

test('Jira import against the real app', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-jira-'));
  const searches: URLSearchParams[] = [];
  const commentPages: string[] = [];
  let stopAfterFirstPage = false;
  let issues = Array.from({ length: 3 }, (_, i) => issue(i + 1));
  // Issue 2 has more comments than the search hit carries.
  const longComments = Array.from({ length: 3 }, (_, i) => ({
    id: String(500 + i), author: { displayName: `Author ${i}` }, created: '2026-08-0' + (i + 1) + 'T10:00:00.000+0000',
    body: `raw ${i}`, renderedBody: `<p>Workaround number ${i}: set the legacy flag.</p>`,
  }));
  issues[1]!.fields.comment = { total: 3, maxResults: 1, comments: [longComments[0]!] } as never;
  const jira = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer jira-pat');
    const url = new URL(req.url!, 'http://x');
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/rest/api/2/project/PROJ') return res.end('{"key":"PROJ"}');
    if (url.pathname === '/rest/api/2/project/NOPE') { res.statusCode = 404; return res.end('{"errorMessages":["No project could be found with key \'NOPE\'."]}'); }
    if (url.pathname === '/rest/api/2/search') {
      searches.push(url.searchParams);
      const after = /key > "PROJ-(\d+)"/.exec(url.searchParams.get('jql')!)?.[1];
      if (after && stopAfterFirstPage) { res.statusCode = 400; return res.end('{"errorMessages":["stopped"]}'); }
      // A server that caps maxResults at 2 without saying so.
      const page = issues.filter((x) => !after || Number(x.key.split('-')[1]) > Number(after)).slice(0, 2);
      return res.end(JSON.stringify({ startAt: 0, maxResults: 2, total: issues.length, issues: page }));
    }
    if (url.pathname === '/rest/api/2/issue/10002/comment') {
      commentPages.push(url.search);
      const start = Number(url.searchParams.get('startAt'));
      return res.end(JSON.stringify({ startAt: start, total: 3, comments: longComments.slice(start, start + 2) }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
  const jiraUrl = `http://127.0.0.1:${await listen(jira)}`;
  const cfg = await baseConfig();
  cfg.dbPath = join(dir, 'index.db');
  cfg.embed = null;
  const context = await createApp(cfg, 'write-token');
  await context.app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${(context.app.server.address() as { port: number }).port}`;
  const options = { project: 'PROJ', base, token: 'write-token', jiraUrl, jiraToken: 'jira-pat', uploadTimeoutMs: 10_000 };
  const log = () => {};
  try {
    await t.test('registers the source and uploads every issue with all its comments', async () => {
      const counts = await importJira({ ...options, since: 120 }, log);
      assert.deepEqual(counts, { new: 3, updated: 0, skipped: 0, failed: 0, fetched: 3 });
      assert.equal(context.store.sourceTitle('jira-proj'), 'Jira PROJ');
      // Keyset paging: the second request continues after the last key, never with an offset.
      assert.deepEqual(searches.map((s) => s.get('jql')), [
        'project = "PROJ" ORDER BY key ASC',
        'project = "PROJ" AND key > "PROJ-2" ORDER BY key ASC',
        'project = "PROJ" AND key > "PROJ-3" ORDER BY key ASC',
      ]);
      assert.equal(searches[0]!.get('expand'), 'renderedFields');
      assert.equal(commentPages.length, 2);
      const page = context.store.pageState({ source: 'jira-proj', externalId: '10002' });
      assert.ok(page);
      if (context.store.hasFts) {
        const search = await context.app.inject('/api/search?q=workaround%20legacy&sources=jira-proj');
        const hits = search.json().hits as { url: string }[];
        assert.ok(hits.some((hit) => /\/browse\/PROJ-2#comment-50[012]$/.test(hit.url)), JSON.stringify(hits));
      }
    });
    await t.test('a rerun skips unchanged issues and an edited one is updated', async () => {
      issues = issues.map((x) => (x.key === 'PROJ-3'
        ? { ...x, renderedFields: { ...x.renderedFields, description: '<p>Changed description.</p>' } } : x));
      const counts = await importJira({ ...options, since: 120 }, log);
      assert.deepEqual(counts, { new: 0, updated: 1, skipped: 2, failed: 0, fetched: 3 });
      // Round relative minutes outward: even a fraction of a minute spent
      // uploading the first page must not narrow the window.
      assert.match(searches.at(-1)!.get('jql')!, /updated >= -12[01]m/);
    });
    await t.test('an unknown project fails before a source is registered', async () => {
      await assert.rejects(importJira({ ...options, project: 'NOPE' }, log), /HTTP 404.*No project could be found/);
      assert.equal(context.store.isDeclaredSource('jira-nope'), false);
      const sources = (await context.app.inject({ url: '/api/upload', headers: { authorization: 'Bearer write-token' } })).json().sources;
      assert.ok(!sources.some((s: { id: string }) => s.id === 'jira-nope'));
    });
    await t.test('a failed refill of a recreated source resumes in full before using a new checkpoint', async () => {
      const source = 'jira-restored';
      writeFileSync(join(dir, '.jira.json'), JSON.stringify({ sources: { [source]: {
        project: 'PROJ', jiraUrl, base, syncedAt: new Date().toISOString(),
      } } }));
      const run = () => promisify(execFile)(process.execPath, [
        fileURLToPath(new URL('../scripts/jira.js', import.meta.url)), '--project', 'PROJ', '--source', source, '--url', base,
      ], { cwd: dir, env: { ...process.env, JIRA_URL: jiraUrl, JIRA_TOKEN: 'jira-pat', SITEMIND_ACCESS_TOKEN: 'write-token' } });
      stopAfterFirstPage = true;
      try { await assert.rejects(run(), /stopped/); } finally { stopAfterFirstPage = false; }
      assert.equal(context.store.countPages(source), 2);
      searches.length = 0;
      await run();
      assert.doesNotMatch(searches[0]!.get('jql')!, /updated >=/);
      searches.length = 0;
      await run();
      assert.match(searches[0]!.get('jql')!, /updated >=/);
    });
  } finally {
    await context.app.close();
    await close(jira);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('jiraGet aborts a Retry-After sleep promptly when its signal fires', async () => {
  const { jiraGet } = await import('../scripts/jira.js');
  const server = http.createServer((_req, res) => {
    res.writeHead(429, { 'retry-after': '2' });
    res.end('slow down');
  });
  const url = `http://127.0.0.1:${await listen(server)}/rest/api/2/search`;
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error('interrupted')), 40);
  const started = Date.now();
  try {
    await assert.rejects(jiraGet(url, { headers: {}, signal: ac.signal } as never), /interrupted/);
    assert(Date.now() - started < 1000, 'retry sleep did not stop when aborted');
  } finally {
    await close(server);
  }
});


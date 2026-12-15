/**
 * The MCP side, over real HTTP.
 *
 * Deliberately not via `app.inject`: the Streamable HTTP transport writes on
 * the raw `ServerResponse` and talks SSE back. What an MCP client does is a
 * POST with an `Accept` that allows both forms, and that is the only form that
 * counts here. An injected request would test right past the headers that the
 * transport in fact needs.
 *
 * There is no MCP client package in the dependencies and that stays that way:
 * the server side is what this app delivers, and installing a client alongside
 * it just to check it makes the install heavier for everyone who only runs it.
 * JSON-RPC over `fetch` is a few lines here.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { joinChunks, longestOverlap } from '../src/mcp.js';
import { SECURITY_HEADERS } from '../src/request.js';
import { listen, close, fakeModel } from './helpers.mjs';

interface RpcResponse {
  status: number;
  body: {
    result?: {
      tools?: {
        name: string;
        annotations?: {
          readOnlyHint?: boolean; destructiveHint?: boolean;
          idempotentHint?: boolean; openWorldHint?: boolean;
        };
      }[];
      content?: { type: string; text: string }[];
      structuredContent?: Record<string, unknown>;
      isError?: boolean;
    };
    error?: { message: string };
  } | null;
}

test('MCP', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-mcp-'));
  const model = fakeModel();
  const modelPort = await listen(model);
  const host = `http://127.0.0.1:${modelPort}`;
  const configFile = join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({
    sources: [{ id: 'handbook', title: 'Handbook' }, { id: 'empty', title: 'Nothing yet' }],
    chat: { host, protocol: 'openai', model: 'chat', warmup: false },
    embed: { host, protocol: 'openai', model: 'embed' },
    dbPath: join(dir, 'app.db'),
  }));
  const cfg = await loadConfig(configFile);

  const { app, machine } = await createApp(cfg, 'write-token', 'read-token');
  const port = await listenFastify(app);
  const base = `http://127.0.0.1:${port}`;

  let sequence = 0;
  async function rpc(method: string, params: unknown, token: string | null = 'read-token', url = `${base}/mcp`): Promise<RpcResponse> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: ++sequence, method, params }),
    });
    const text = await res.text();
    return { status: res.status, body: parseRpc(text) };
  }
  /** The response is JSON or SSE; from SSE the last `data:` line counts. */
  function parseRpc(text: string): RpcResponse['body'] {
    if (!text.trim()) return null;
    if (text.startsWith('data:') || text.includes('\ndata:')) {
      const lines = text.split('\n').filter((l) => l.startsWith('data:'));
      const last = lines.at(-1);
      return last ? JSON.parse(last.slice(5).trim()) : null;
    }
    try { return JSON.parse(text); } catch { return null; }
  }
  const callTool = async (name: string, args: Record<string, unknown> = {}) =>
    rpc('tools/call', { name, arguments: args });

  const longBody = Array.from({ length: 30 }, (_, i) =>
    `## Section ${i} {#s${i}}\n\nThis is paragraph ${i} about requesting leave through the portal, with enough text to cut up here.`).join('\n\n');
  const upload = async (source: string, payload: object) => (await app.inject({
    method: 'POST', url: `/api/upload/${source}`,
    headers: { authorization: 'Bearer write-token' }, payload,
  })).json();
  try {
    await t.test('Uploading fills the index that MCP searches', async () => {
      const result = await upload('handbook', [
        { id: 'leave', url: 'https://wiki.test/leave', title: 'Requesting leave', format: 'markdown',
          lastUpdated: '2026-03-11T09:14:00Z', body: longBody },
        { id: 'plugins', url: 'https://wiki.test/plugins', title: 'Plugins', format: 'markdown',
          body: '## Plugins {#plugins}\n\nPlugins are no longer supported since version 3.0.' },
      ]);
      assert.equal(result.failed, 0, JSON.stringify(result));
      assert.equal(result.new, 2);
    });

    await t.test('tools/list gives exactly the three tools, all three read-only', async () => {
      const { status, body } = await rpc('tools/list', {});
      assert.equal(status, 200);
      const names = (body?.result?.tools ?? []).map((t) => t.name).sort();
      assert.deepEqual(names, ['sitemind_get_page', 'sitemind_list_sources', 'sitemind_search_passages']);
      assert(body!.result!.tools!.every((t) => t.annotations?.readOnlyHint === true));
    });

    await t.test('All four annotations are stated, not left on their defaults', async () => {
      const { body } = await rpc('tools/list', {});
      for (const tool of body!.result!.tools ?? []) {
        const a = tool.annotations ?? {};
        // `destructiveHint` and `openWorldHint` default to `true`. Omitting them
        // announced the opposite of the truth on both counts: nothing here
        // writes, and the index is a closed local database, not the open web.
        assert.deepEqual(
          { readOnlyHint: a.readOnlyHint, destructiveHint: a.destructiveHint,
            idempotentHint: a.idempotentHint, openWorldHint: a.openWorldHint },
          { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          `${tool.name} annotations: ${JSON.stringify(a)}`,
        );
      }
    });

    await t.test('search delivers passages with page id, anchor URL and provenance', async () => {
      const { body } = await callTool('sitemind_search_passages', { query: 'plugins supported', limit: 5 });
      assert.equal(body?.result?.isError, undefined);
      const passages = (body!.result!.structuredContent as { passages: Record<string, unknown>[] }).passages;
      assert(passages.length >= 1, 'not a single passage');
      const hit = passages.find((p) => String(p.title) === 'Plugins');
      assert(hit, `Plugins not found: ${passages.map((p) => p.title).join(', ')}`);
      assert(Number.isInteger(hit!.pageId) && (hit!.pageId as number) > 0);
      assert.equal(hit!.source, 'handbook');
      assert.equal(hit!.sourceTitle, 'Handbook');
      assert.match(String(hit!.url), /^https:\/\/wiki\.test\/plugins/);
      // `sourceUpdated` is null if the source said nothing — never the upload date.
      assert.equal(hit!.sourceUpdated, null);
      // As plain text as well, for a client that only reads text blocks.
      assert.match(body!.result!.content![0]!.text, /Plugins/);
    });

    await t.test('A date from the source comes back as ISO, not as a number', async () => {
      const { body } = await callTool('sitemind_search_passages', { query: 'requesting leave portal', limit: 5 });
      const passages = (body!.result!.structuredContent as { passages: { title: string; sourceUpdated: string | null }[] }).passages;
      const hit = passages.find((p) => p.title === 'Requesting leave');
      assert(hit, 'leave page not found');
      assert.equal(hit!.sourceUpdated, '2026-03-11T09:14:00.000Z');
    });

    await t.test('An unknown source id is an error that names the known ids', async () => {
      const { body } = await callTool('sitemind_search_passages', { query: 'plugins', sources: ['handbok'] });
      assert.equal(body?.result?.isError, true);
      const text = body!.result!.content![0]!.text;
      assert.match(text, /handbok/);
      assert.match(text, /handbook/);
      assert.match(text, /empty/);
    });

    await t.test('The source filter sits inside the search query: an empty source gives nothing', async () => {
      const { body } = await callTool('sitemind_search_passages', { query: 'plugins supported', sources: ['empty'], limit: 5 });
      assert.equal(body?.result?.isError, undefined);
      const passages = (body!.result!.structuredContent as { passages: unknown[] }).passages;
      assert.equal(passages.length, 0);
      assert.match(body!.result!.content![0]!.text, /No passages matched/);
    });

    await t.test('An empty source and an empty answer are two different messages', async () => {
      // The source holds nothing: the text names it and says the index itself
      // is not empty. Without this an agent reports "not documented" where the
      // truth is "nothing was ever pushed here".
      const nothing = await callTool('sitemind_search_passages', { query: 'plugins supported', sources: ['empty'] });
      const emptySource = nothing.body!.result!.content![0]!.text;
      assert.match(emptySource, /hold no pages at all/);
      assert.match(emptySource, /empty \(0 pages\)/);
      // Running off the end of the ranking is a third case again, and it names
      // the last usable offset instead of leaving the agent to bisect.
      const past = await callTool('sitemind_search_passages', { query: 'plugins supported', offset: 100 });
      const tail = past.body!.result!.content![0]!.text;
      assert.equal((past.body!.result!.structuredContent as { count: number }).count, 0);
      assert.match(tail, /No passages at offset 100/);
      assert.match(tail, /last usable offset/);
      assert(!/hold no pages at all/.test(tail), tail);
    });

    await t.test('An empty query is an error and not an empty result', async () => {
      const { body } = await callTool('sitemind_search_passages', { query: '   ' });
      assert.equal(body?.result?.isError, true);
    });

    await t.test('limit stays under the ceiling', async () => {
      const { body } = await callTool('sitemind_search_passages', { query: 'leave', limit: 500 });
      // Zod rejects it before the handler: that is a protocol error, not a tool error.
      assert(body?.error || body?.result?.isError, JSON.stringify(body));
    });

    await t.test('offset stays under the ceiling too', async () => {
      const { body } = await callTool('sitemind_search_passages', { query: 'leave', offset: 100_000 });
      assert(body?.error || body?.result?.isError, JSON.stringify(body));
    });

    await t.test('query and sources are bounded like the HTTP API, and nothing too long is embedded', async () => {
      let largestEmbed = 0;
      const watch = (req: http.IncomingMessage) => {
        largestEmbed = Math.max(largestEmbed, Number(req.headers['content-length'] ?? 0));
      };
      model.on('request', watch);
      try {
        // Over the HTTP API's 1000 code points: a tool error that says the limit.
        const over = await callTool('sitemind_search_passages', { query: 'x'.repeat(1001) });
        assert.equal(over.body?.result?.isError, true, JSON.stringify(over.body));
        assert.match(over.body!.result!.content![0]!.text, /1001 characters; 1000 is the maximum/);
        // 1000 emoji are 2000 UTF-16 units and still one allowed question.
        const emoji = await callTool('sitemind_search_passages', { query: '\u{1F600}'.repeat(1000) });
        assert.equal(emoji.body?.result?.isError, undefined, JSON.stringify(emoji.body));
        largestEmbed = 0;
        // Megabytes are refused by the schema before anything is embedded.
        const huge = await callTool('sitemind_search_passages', { query: 'x'.repeat(2_000_000) });
        assert(huge.body?.error || huge.body?.result?.isError, JSON.stringify(huge.body).slice(0, 300));
        const many = await callTool('sitemind_search_passages', {
          query: 'leave', sources: Array.from({ length: 5000 }, () => 'handbook'),
        });
        assert(many.body?.error || many.body?.result?.isError, JSON.stringify(many.body).slice(0, 300));
        const longId = await callTool('sitemind_search_passages', { query: 'leave', sources: ['h'.repeat(100_000)] });
        assert(longId.body?.error || longId.body?.result?.isError, JSON.stringify(longId.body).slice(0, 300));
        assert.equal(largestEmbed, 0, 'a refused query must not reach the embedder');
      } finally {
        model.off('request', watch);
      }
    });

    await t.test('an MCP response carries the same security headers as every other route', async () => {
      const res = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
          authorization: 'Bearer read-token' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++sequence, method: 'tools/list', params: {} }),
      });
      await res.text();
      assert.equal(res.status, 200);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) assert.equal(res.headers.get(name), value, name);
    });

    await t.test('search reports how far the ranking goes and how to continue', async () => {
      const first = await callTool('sitemind_search_passages', { query: 'leave portal paragraph', limit: 3 });
      const page1 = first.body!.result!.structuredContent as {
        passages: { text: string; score: number }[];
        offset: number; count: number; total: number; hasMore: boolean; nextOffset: number | null;
      };
      assert.equal(page1.offset, 0);
      assert.equal(page1.count, 3);
      assert.equal(page1.passages.length, 3);
      // The long page is cut into far more than three chunks, so there is
      // certainly a rank 4 — and that is exactly what used to be invisible.
      assert.equal(page1.hasMore, true);
      assert.equal(page1.nextOffset, 3);
      assert(page1.total > 3, `total ${page1.total} does not exceed the page`);
      assert.match(first.body!.result!.content![0]!.text, /call again with offset=3/);

      const second = await callTool('sitemind_search_passages', { query: 'leave portal paragraph', limit: 3, offset: 3 });
      const page2 = second.body!.result!.structuredContent as {
        passages: { text: string }[]; offset: number; count: number;
      };
      assert.equal(page2.offset, 3);
      assert.equal(page2.count, 3);
      // Page 2 is ranks 4-6 of the same ranking: no passage may come back twice.
      const overlap = page2.passages.filter((p) => page1.passages.some((q) => q.text === p.text));
      assert.equal(overlap.length, 0, `page 2 repeats ${overlap.length} passage(s) from page 1`);
      // Rank numbering in the text block is absolute, not per page.
      assert.match(second.body!.result!.content![0]!.text, /^\[4\] /m);
    });

    await t.test('The score sits in the text block as well as in structuredContent', async () => {
      const { body } = await callTool('sitemind_search_passages', { query: 'plugins supported', limit: 3 });
      const { passages } = body!.result!.structuredContent as { passages: { score: number }[] };
      const text = body!.result!.content![0]!.text;
      // Every structured score has to appear in the text, otherwise a text-only
      // client ranks on something a structured client cannot see.
      for (const p of passages) assert.match(text, new RegExp(`Score: ${p.score.toFixed(5)}\\b`));
      assert.match(text, /relative to this response only/);
      // Descending, so the numbers in the text block actually order the list.
      for (let i = 1; i < passages.length; i++) assert(passages[i - 1]!.score >= passages[i]!.score);
    });

    await t.test('Paging reaches the last page, and the last page says so', async () => {
      // Walk with the tool's own `nextOffset` until it stops handing one out.
      // That loop terminating at all is the point: before this change rank 26
      // was unreachable and nothing said it existed.
      const seen = new Set<string>();
      let offset: number | null = 0;
      let last: { total: number; count: number; hasMore: boolean; nextOffset: number | null } | null = null;
      let text = '';
      let pages = 0;
      while (offset !== null) {
        const { body } = await callTool('sitemind_search_passages', { query: 'paragraph portal leave', limit: 5, offset });
        const page = body!.result!.structuredContent as {
          passages: { text: string; heading: string }[];
          total: number; count: number; hasMore: boolean; nextOffset: number | null;
        };
        for (const p of page.passages) seen.add(`${p.heading}\u0000${p.text}`);
        offset = page.nextOffset;
        last = page;
        text = body!.result!.content![0]!.text;
        assert(++pages < 60, 'paging does not terminate');
      }
      assert(pages > 2, `only ${pages} page(s): this proved nothing about paging`);
      assert.equal(last!.hasMore, false);
      assert.equal(last!.nextOffset, null);
      // On the last page the total is exact, and nothing came back twice.
      assert.equal(last!.total, seen.size);
      assert.match(text, /that is all of them/);
    });

    let pageId = 0;
    await t.test('get_page rebuilds the page without repeating the overlap', async () => {
      const found = await callTool('sitemind_search_passages', { query: 'requesting leave portal', limit: 5 });
      const passages = (found.body!.result!.structuredContent as { passages: { title: string; pageId: number }[] }).passages;
      pageId = passages.find((p) => p.title === 'Requesting leave')!.pageId;
      const { body } = await callTool('sitemind_get_page', { pageId });
      const result = body!.result!.structuredContent as { text: string; truncated: boolean; url: string; sourceUpdated: string };
      assert.equal(result.truncated, false);
      assert.equal(result.url, 'https://wiki.test/leave');
      assert.equal(result.sourceUpdated, '2026-03-11T09:14:00.000Z');
      assert.match(result.text, /Section 0/);
      assert.match(result.text, /Section 29/);
      // Every section heading exactly once: if the overlap repeats itself, it
      // stands there twice and the agent reads the same thing twice.
      for (const i of [1, 7, 15, 28]) {
        const count = result.text.split(`This is paragraph ${i} about`).length - 1;
        assert.equal(count, 1, `paragraph ${i} appears ${count} times in the rebuilt page`);
      }
    });

    await t.test('get_page truncates at maxChars and says how much page there is', async () => {
      const { body } = await callTool('sitemind_get_page', { pageId, maxChars: 500 });
      const result = body!.result!.structuredContent as {
        text: string; truncated: boolean; offset: number; count: number; totalChars: number; nextOffset: number | null;
      };
      assert.equal(result.truncated, true);
      assert.equal(result.text.length, 500);
      assert.equal(result.offset, 0);
      assert.equal(result.count, 500);
      assert.equal(result.nextOffset, 500);
      // The size of the whole page, so the agent can judge what it is missing
      // instead of only learning that something was cut off.
      assert(result.totalChars > 500, `totalChars ${result.totalChars}`);
      assert.match(body!.result!.content![0]!.text, new RegExp(`characters 0-500 of ${result.totalChars}`));
      assert.match(body!.result!.content![0]!.text, /call again with offset=500/);
    });

    await t.test('get_page windows reach the end of the page and join up exactly', async () => {
      const whole = (await callTool('sitemind_get_page', { pageId })).body!.result!
        .structuredContent as { text: string; totalChars: number; nextOffset: number | null };
      assert.equal(whole.nextOffset, null);
      let offset: number | null = 0;
      let rebuilt = '';
      let windows = 0;
      // Walk it with the tool's own `nextOffset`: this is the loop an agent
      // writes, and before this change it could not be written at all.
      while (offset !== null) {
        const step: { text: string; offset: number; totalChars: number; nextOffset: number | null } =
          (await callTool('sitemind_get_page', { pageId, maxChars: 500, offset })).body!.result!
            .structuredContent as never;
        assert.equal(step.offset, offset);
        assert.equal(step.totalChars, whole.totalChars);
        rebuilt += step.text;
        offset = step.nextOffset;
        windows++;
        assert(windows < 50, 'the offset loop does not terminate');
      }
      assert(windows > 1, 'the page fitted in one window, so this proved nothing');
      // No characters lost, none doubled: the windows tile the page exactly.
      assert.equal(rebuilt, whole.text);
    });

    await t.test('An offset past the end of the page is clamped, not an error', async () => {
      const { body } = await callTool('sitemind_get_page', { pageId, offset: 10_000_000 });
      const result = body!.result!.structuredContent as {
        text: string; truncated: boolean; offset: number; totalChars: number; nextOffset: number | null;
      };
      assert.equal(body?.result?.isError, undefined);
      assert.equal(result.text, '');
      assert.equal(result.truncated, false);
      assert.equal(result.nextOffset, null);
      // Clamped to the length, so the response still says how long the page is.
      assert.equal(result.offset, result.totalChars);
      assert.match(body!.result!.content![0]!.text, /end of page/);
    });

    await t.test('A page id that does not exist is a readable error', async () => {
      const { body } = await callTool('sitemind_get_page', { pageId: 999999 });
      assert.equal(body?.result?.isError, true);
      assert.match(body!.result!.content![0]!.text, /999999/);
    });

    await t.test('list_sources also shows the source that is still empty', async () => {
      const { body } = await callTool('sitemind_list_sources', {});
      const sources = (body!.result!.structuredContent as { sources: { id: string; title: string; pages: number }[] }).sources;
      assert.deepEqual(sources.map((s) => s.id).sort(), ['empty', 'handbook']);
      assert.equal(sources.find((s) => s.id === 'empty')!.pages, 0);
      assert.equal(sources.find((s) => s.id === 'handbook')!.pages, 2);
      assert.equal(sources.find((s) => s.id === 'empty')!.title, 'Nothing yet');
    });

    await t.test('A wrong token gives 401 before any tool runs', async () => {
      assert.equal((await rpc('tools/list', {}, 'wrong-token')).status, 401);
      assert.equal((await rpc('tools/list', {}, null)).status, 401);
      // The write token is not the same token: reading and writing are separate.
      assert.equal((await rpc('tools/list', {}, 'write-token')).status, 401);
    });

    await t.test('API sources appear and can be searched without restarting MCP', async () => {
      const source = { id: 'runtime-docs', title: 'Runtime docs', url: 'https://runtime.example/' };
      const registration = await app.inject({ method: 'POST', url: '/api/upload',
        headers: { authorization: 'Bearer write-token' }, payload: source });
      assert.equal(registration.statusCode, 201, registration.body);
      const listing = await callTool('sitemind_list_sources');
      const sources = listing.body?.result?.structuredContent?.sources as { id: string; title: string; url?: string }[];
      assert.ok(sources.some((entry) => entry.id === source.id && entry.title === source.title && entry.url === source.url));
      const result = await upload(source.id, { id: 'runtime-page', url: `${source.url}page`, format: 'html',
        body: '<h1>Runtime plugins</h1><p>Plugins can be registered while the server is running.</p>' });
      assert.equal(result.new, 1, JSON.stringify(result));
      const search = await callTool('sitemind_search_passages', { query: 'plugins', sources: [source.id] });
      assert.notEqual(search.body?.result?.isError, true);
      const passages = search.body?.result?.structuredContent?.passages as { source: string; sourceTitle: string }[];
      assert.ok(passages.length > 0);
      assert.ok(passages.every((entry) => entry.source === source.id && entry.sourceTitle === source.title));
    });

    await t.test('A query string on /mcp does not walk past the token check', async () => {
      // The guard compared `req.url`, which carries the query string, so
      // `POST /mcp?x=1` was unequal to `/mcp`, returned early from the hook and
      // was then routed to the handler anyway: the whole index, unauthenticated.
      // Every test only ever asked for the bare path, so nothing caught it.
      for (const suffix of ['?x=1', '?', '?a=1&b=2', '#frag']) {
        const url = `${base}/mcp${suffix}`;
        assert.equal((await rpc('tools/list', {}, null, url)).status, 401, `no token, ${suffix}`);
        assert.equal((await rpc('tools/list', {}, 'wrong-token', url)).status, 401, `wrong token, ${suffix}`);
        // And with the right token it still works, so the fix did not just
        // break the path for everyone.
        const ok = await rpc('tools/list', {}, 'read-token', url);
        assert.equal(ok.status, 200, `good token, ${suffix}`);
        assert.equal((ok.body?.result?.tools ?? []).length, 3, `tools missing on ${suffix}`);
      }
    });

    await t.test('A client handshake works end to end: initialize, initialized, list, call', async () => {
      // What an AI client really does on connect. The other cases jump straight
      // to tools/list, which a stateless server allows; a client does not.
      const init = await rpc('initialize', {
        protocolVersion: '2025-11-25', capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      });
      assert.equal(init.status, 200);
      const info = init.body?.result as unknown as {
        protocolVersion: string; serverInfo: { name: string }; capabilities: { tools?: object };
      };
      assert.equal(info.serverInfo.name, 'sitemind');
      assert.ok(info.capabilities.tools, 'tools capability missing');
      assert.equal(typeof info.protocolVersion, 'string');

      const initialized = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
          authorization: 'Bearer read-token' },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });
      await initialized.arrayBuffer();
      assert.equal(initialized.status, 202, 'a notification gets 202 and no body');

      const tools = await rpc('tools/list', {});
      assert.deepEqual((tools.body?.result?.tools ?? []).map((tool) => tool.name).sort(),
        ['sitemind_get_page', 'sitemind_list_sources', 'sitemind_search_passages']);
      const search = await callTool('sitemind_search_passages', { query: 'plugins', limit: 3 });
      const passages = (search.body?.result?.structuredContent as { passages: { pageId: number }[] }).passages;
      const page = await callTool('sitemind_get_page', { pageId: passages[0]!.pageId });
      assert.notEqual(page.body?.result?.isError, true);
      assert.ok(page.body?.result?.content?.[0]?.text, 'get_page returned no text');
    });

    await t.test('The Bearer scheme is case-insensitive, the token is not', async () => {
      const send = async (authorization: string) => {
        const res = await fetch(`${base}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++sequence, method: 'tools/list' }),
        });
        await res.arrayBuffer();
        return res.status;
      };
      assert.equal(await send('bearer read-token'), 200);
      assert.equal(await send('BEARER   read-token  '), 200);
      assert.equal(await send('Bearer READ-TOKEN'), 401);
      assert.equal(await send('Basic read-token'), 401);
      assert.equal(await send('read-token'), 401);
      assert.equal(await send('Bearer read-token-and-more'), 401);
    });

    await t.test('Only POST exists: GET and DELETE on /mcp still need the token', async () => {
      // Stateless means no server-sent stream to GET and no session to DELETE.
      for (const method of ['GET', 'DELETE']) {
        const anonymous = await fetch(`${base}/mcp`, { method });
        await anonymous.arrayBuffer();
        assert.notEqual(anonymous.status, 200, `${method} without a token`);
        const authed = await fetch(`${base}/mcp`, { method, headers: { authorization: 'Bearer read-token' } });
        await authed.arrayBuffer();
        assert.notEqual(authed.status, 200, `${method} with a token`);
      }
    });

    await t.test('Without a machinePort there stays one instance', () => {
      assert.equal(machine, null);
    });

    await t.test('joinChunks takes the overlap out and no more than that', () => {
      // Overlap found: the chunks join up, so no blank line.
      assert.equal(joinChunks([{ text: 'One two three' }, { text: 'two three four' }]), 'One two three four');
      // No overlap: take nothing out.
      assert.equal(joinChunks([{ text: 'Cat' }, { text: 'Dog' }]), 'Cat\n\nDog');
      assert.equal(joinChunks([]), '');
      assert.equal(joinChunks([{ text: '  Only this  ' }]), 'Only this');
      // The heading does not sit in `text`; it is added as markdown, once per section.
      assert.equal(
        joinChunks([{ heading: 'Leave › Deadlines', text: 'One' }, { heading: 'Leave › Deadlines', text: 'Two' }]),
        '### Deadlines\n\nOne\n\nTwo',
      );
    });

    await t.test('joinChunks: the linear version gives the same page as the quadratic one', () => {
      // Same output as the original on the fixtures above and on generated
      // pages with real overlap, section changes and chunks without overlap.
      const fixtures: { heading?: string; text: string }[][] = [
        [{ text: 'One two three' }, { text: 'two three four' }],
        [{ text: 'Cat' }, { text: 'Dog' }],
        [],
        [{ text: '  Only this  ' }],
        [{ heading: 'Leave › Deadlines', text: 'One' }, { heading: 'Leave › Deadlines', text: 'Two' }],
        [{ heading: 'A', text: 'x y' }, { heading: 'B', text: 'y z' }, { heading: 'B', text: 'y z w' }],
      ];
      let seed = 7;
      const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
      const word = () => Math.floor(random() * 1e9).toString(36);
      for (let page = 0; page < 20; page++) {
        const chunks: { heading?: string; text: string }[] = [];
        let tail = '';
        for (let i = 0; i < 60; i++) {
          let text = Array.from({ length: 150 }, word).join(' ').slice(0, 1400);
          if (tail && random() < 0.7) text = tail + text.slice(200);
          tail = text.slice(-200);
          chunks.push({ heading: i % 17 ? (i > 17 ? 'Guide › Setup' : '') : `Guide › Part ${i}`, text });
        }
        fixtures.push(chunks);
      }
      for (const chunks of fixtures) {
        assert.equal(joinChunks(chunks), quadraticJoin(chunks));
      }
    });

    await t.test('longestOverlap: agrees with trying every length', () => {
      // A two-letter alphabet is where a failure function goes wrong: lots of
      // partial matches that have to fall back.
      let seed = 11;
      const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
      const text = () => Array.from({ length: Math.floor(random() * 12) }, () => (random() < 0.5 ? 'a' : 'b')).join('');
      for (let i = 0; i < 3000; i++) {
        const previous = text(), next = text();
        let expected = 0;
        for (let n = Math.min(previous.length, next.length); n > 0; n--) {
          if (previous.endsWith(next.slice(0, n))) { expected = n; break; }
        }
        assert.equal(longestOverlap(previous, next), expected, `${JSON.stringify(previous)} + ${JSON.stringify(next)}`);
      }
    });

    await t.test('joinChunks: 5000 chunks join in bounded time, repetitive text included', () => {
      // `out += …; out.endsWith(…)` flattened the string on every chunk: 5000
      // chunks took 7-9 s on the main thread, reachable with the read-only
      // MCP token. One sentence repeated is the worst case for trying every
      // overlap length (1.5 s even without the string building); linear it is
      // tens of milliseconds, and the bound leaves room for a busy machine.
      const chunks = Array.from({ length: 5000 }, (_, i) => ({
        heading: i % 50 ? '' : `Part › ${i}`,
        text: `${'lorem ipsum dolor sit amet '.repeat(50)}${i}`,
      }));
      const started = performance.now();
      const page = joinChunks(chunks);
      const ms = performance.now() - started;
      assert(page.length > 5000 * 1300, 'the page came out too short');
      assert(ms < 2000, `joinChunks took ${Math.round(ms)} ms for 5000 chunks`);
    });
  } finally {
    await app.close();
    await close(model);
  }

  // Two instances with a lifetime of their own: a separate app per case, because
  // `createApp` opens a store and a worker and those belong to one app.
  await t.test('Without an MCP token /mcp does not exist', async () => {
    const model2 = fakeModel();
    await listen(model2);
    const { app: without } = await createApp({ ...cfg, dbPath: join(dir, 'without.db') }, 'write-token', null);
    try {
      const res = await without.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
      assert.equal(res.statusCode, 404);
    } finally { await without.close(); await close(model2); }
  });

  await t.test('A token of only whitespace keeps /mcp off, it does not open it', async () => {
    // Compose passes `${SITEMIND_MCP_TOKEN:-}`: an unset variable arrives as an
    // empty string. That must mean "off", never "every token matches".
    for (const token of ['', '   ']) {
      const { app: blank } = await createApp({ ...cfg, dbPath: join(dir, `blank-${token.length}.db`) }, 'write-token', token);
      try {
        const res = await blank.inject({ method: 'POST', url: '/mcp',
          headers: { authorization: `Bearer ${token}` }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
        assert.equal(res.statusCode, 404, JSON.stringify(token));
      } finally { await blank.close(); }
    }
  });

  await t.test('compose.yaml passes SITEMIND_MCP_TOKEN into the container', () => {
    // It passed only the upload token, so MCP stayed off in Docker however the
    // .env was filled in, and nothing said why.
    const compose = readFileSync(new URL('../compose.yaml', import.meta.url), 'utf8');
    assert.match(compose, /^\s+SITEMIND_MCP_TOKEN: "\$\{SITEMIND_MCP_TOKEN:-\}"$/m);
  });

  await t.test('With a machine port both /mcp and /api/upload move to the second instance', async () => {
    const model3 = fakeModel();
    await listen(model3);
    // A port of its own, drawn rather than hard-coded: a fixed port makes this
    // suite collide with whatever else happens to be listening on the machine.
    const machinePort = await freePort();
    const split = await createApp({ ...cfg, dbPath: join(dir, 'split.db') }, 'write-token', 'read-token', machinePort);
    try {
      assert(split.machine, 'no second instance');
      assert.equal(split.machinePort, machinePort);
      // The website knows nothing about the machine side any more.
      for (const url of ['/mcp', '/api/upload']) {
        const res = await split.app.inject({ method: url === '/mcp' ? 'POST' : 'GET', url });
        assert.equal(res.statusCode, 404, `${url} is still on the main port`);
      }
      // And the machine side knows nothing about the website.
      const site = await split.machine!.inject({ method: 'GET', url: '/api/status' });
      assert.equal(site.statusCode, 404);
      const withoutToken = await split.machine!.inject({ method: 'GET', url: '/api/upload' });
      assert.equal(withoutToken.statusCode, 401);
      const withToken = await split.machine!.inject({
        method: 'GET', url: '/api/upload', headers: { authorization: 'Bearer write-token' },
      });
      assert.equal(withToken.statusCode, 200);
    } finally {
      await split.machine?.close();
      await split.app.close();
      await close(model3);
    }
  });

  rmSync(dir, { recursive: true, force: true });
});

/** A port the OS just handed out and gave back: good enough, and never fixed. */
async function freePort(): Promise<number> {
  const probe = http.createServer();
  const port = await listen(probe);
  await close(probe);
  return port;
}

/** Fastify listens on port 0 and then tells which port that became. */
async function listenFastify(app: { listen(o: { port: number; host: string }): Promise<string>; server: http.Server }): Promise<number> {
  await app.listen({ port: 0, host: '127.0.0.1' });
  return (app.server.address() as { port: number }).port;
}

/**
 * `joinChunks` as it was before it went linear: the reference the new version
 * has to match. Quadratic, so only for small fixtures.
 */
function quadraticJoin(chunks: { heading?: string; text: string }[]): string {
  let out = '';
  let previousHeading: string | null = null;
  for (const { heading, text } of chunks) {
    const currentHeading = heading || '';
    if (currentHeading && currentHeading !== previousHeading) {
      const path = currentHeading.split(' › ');
      out += `${out ? '\n\n' : ''}${'#'.repeat(Math.min(path.length + 1, 6))} ${path[path.length - 1]}\n\n${text}`;
    } else if (!out) {
      out = text;
    } else {
      let overlap = 0;
      for (let n = Math.min(out.length, text.length); n > 0; n--) {
        if (out.endsWith(text.slice(0, n))) { overlap = n; break; }
      }
      out += overlap > 0 ? text.slice(overlap) : `\n\n${text}`;
    }
    previousHeading = currentHeading;
  }
  return out.trim();
}

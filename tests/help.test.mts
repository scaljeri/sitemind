/**
 * The built-in help source (`src/help.ts`): its pure decisions, the shipped
 * files themselves, and the startup indexing against a real app.
 *
 * The help is the one source the app fills on its own, and the one source
 * every search includes whatever was selected. Both are exceptions to rules
 * the rest of the suite pins down, so every case here checks that the
 * exception stays exactly as wide as intended: searched always, listed never,
 * counted never, indexed once.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  declaredSources, HELP_SOURCE_ID, HELP_SOURCE_TITLE, loadConfig, readHelpFlag, type AppConfig,
} from '../src/config.js';
import { ANONYMOUS, canRead, effectiveFilter, visibleIds, visibleSources, withHelpSource } from '../src/auth.js';
import { readSourceFilter } from '../src/request.js';
import {
  HELP_DIR, helpItem, helpLogLine, helpName, helpPageHtml, helpRetryDelayMs, isHelpName, readHelpFiles, staleHelpIds,
  type HelpRun,
} from '../src/help.js';
import { helpRule } from '../src/answer.js';
import { createApp } from '../src/app.js';
import { itemAsDocument } from '../src/upload.js';
import { extractPage } from '../src/extract.js';
import { chunkPage } from '../src/chunk.js';
import { close, closedPort, listen } from './helpers.mjs';

const run = (over: Partial<HelpRun> = {}): HelpRun =>
  ({ new: 0, updated: 0, skipped: 0, removed: 0, failed: [], retry: null, ...over });

async function configFrom(dir: string, extra: Record<string, unknown>): Promise<AppConfig> {
  const file = join(dir, `config-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, JSON.stringify(extra));
  return loadConfig(file);
}

test('Help — pure decisions', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-help-unit-'));
  try {
    await t.test('the "help" key: absent is on, a boolean is itself, anything else is an error', () => {
      assert.equal(readHelpFlag(undefined, 'x'), true);
      assert.equal(readHelpFlag(false, 'x'), false);
      assert.equal(readHelpFlag(true, 'x'), true);
      // "false" as a string is truthy; read loosely it would keep the help on.
      for (const bad of ['false', 0, null, {}]) assert.throws(() => readHelpFlag(bad, 'x'), /"help" in x must be true or false/);
    });

    await t.test('loadConfig: "help" is a known top-level key and defaults to true', async () => {
      assert.equal((await configFrom(dir, { sources: [{ id: 'a', title: 'A' }] })).help, true);
      assert.equal((await configFrom(dir, { sources: [{ id: 'a', title: 'A' }], help: false })).help, false);
      await assert.rejects(configFrom(dir, { sources: [{ id: 'a', title: 'A' }], help: 'no' }), /must be true or false/);
    });

    await t.test('a configured source with the reserved id is a startup error that names it', async () => {
      await assert.rejects(
        configFrom(dir, { sources: [{ id: HELP_SOURCE_ID, title: 'Mine' }] }),
        /sources\[0\]\.id "sitemind-help" is reserved for SiteMind's built-in help/,
      );
    });

    await t.test('declaredSources: the help comes last, hidden, and only while it is on', () => {
      const sources = [{ id: 'a', title: 'A', roles: ['hr'] }];
      assert.deepEqual(declaredSources({ sources, help: true }), [
        { id: 'a', title: 'A' }, { id: HELP_SOURCE_ID, title: HELP_SOURCE_TITLE, hidden: true },
      ]);
      assert.deepEqual(declaredSources({ sources, help: false }), [{ id: 'a', title: 'A' }]);
    });

    await t.test('withHelpSource: every filter gets the help, "no filter" stays no filter', () => {
      assert.equal(withHelpSource(null, true), null, 'null already includes it, and keeps the cheap query');
      assert.deepEqual(withHelpSource(new Set(['a']), true), new Set(['a', HELP_SOURCE_ID]));
      // An anonymous visitor on an installation where every source has roles
      // sees nothing of the content — and still the help.
      assert.deepEqual(withHelpSource(new Set(), true), new Set([HELP_SOURCE_ID]));
      assert.deepEqual(withHelpSource(new Set(['a']), false), new Set(['a']), 'off: nothing rides along');
    });

    await t.test('the whole chain: subset, restricted and anonymous visitors all keep the help', () => {
      const sources = [{ id: 'pub', title: 'P' }, { id: 'hr', title: 'H', roles: ['hr'] }, { id: 'eng', title: 'E', roles: ['eng'] }];
      const chain = (raw: string | undefined, roles: string[]) => {
        const visible = visibleSources(sources, roles.length ? { ...ANONYMOUS, kind: 'user', roles: new Set(roles) } : ANONYMOUS);
        return withHelpSource(effectiveFilter(readSourceFilter(raw, visibleIds(sources, visible)), visible), true);
      };
      assert.deepEqual(chain(undefined, []), new Set(['pub', HELP_SOURCE_ID]), 'anonymous');
      assert.deepEqual(chain('hr', []), new Set(['pub', HELP_SOURCE_ID]), 'anonymous asking for hr: dropped, help kept');
      assert.deepEqual(chain('hr', ['hr']), new Set(['hr', HELP_SOURCE_ID]), 'a subset');
      assert.deepEqual(chain(undefined, ['hr']), new Set(['pub', 'hr', HELP_SOURCE_ID]), 'restricted, everything');
      assert.equal(chain(undefined, ['hr', 'eng']), null, 'sees everything: no filter at all');
      assert.equal(chain('pub,hr,eng', ['hr', 'eng']), null, 'everything selected is still no filter');
      // The help can never be selected, so it can never make a selection look partial.
      assert.equal(readSourceFilter(`pub,hr,eng,${HELP_SOURCE_ID}`, ['pub', 'hr', 'eng']), null);
    });

    await t.test('canRead: the help page opens for everyone, other pages keep their roles', () => {
      assert.equal(canRead(new Set(['pub']), HELP_SOURCE_ID, true), true);
      assert.equal(canRead(new Set(['pub']), HELP_SOURCE_ID, false), false);
      assert.equal(canRead(new Set(['pub']), 'hr', true), false);
      assert.equal(canRead(null, 'hr', true), true);
    });

    await t.test('helpName and isHelpName: only plain lowercase names, never a path', () => {
      assert.equal(helpName('sitemind.md'), 'sitemind');
      assert.equal(helpName('keycloak.md'), 'keycloak');
      for (const file of ['README.MD', 'notes.txt', '.hidden.md', 'Upper.md', 'a b.md', '-x.md']) assert.equal(helpName(file), null, file);
      for (const bad of ['../etc', 'a/b', '', 'A', 'x.md', undefined, 3]) assert.equal(isHelpName(bad), false, String(bad));
      assert.equal(isHelpName('keycloak'), true);
    });

    await t.test('staleHelpIds: what the index has and the files no longer do', () => {
      assert.deepEqual(staleHelpIds(['a', 'b', 'c'], ['a', 'c', 'd']), ['b']);
      assert.deepEqual(staleHelpIds([], ['a']), []);
    });

    await t.test('helpRetryDelayMs: doubles from 5 s and stops at a minute', () => {
      assert.deepEqual([0, 1, 2, 3, 4, 10].map(helpRetryDelayMs), [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
    });

    await t.test('helpLogLine: one line for the outcome, one for the first wait, silence in between', () => {
      assert.equal(helpLogLine(run({ new: 2 }), 0), '  Help → 2 new, 0 updated, 0 unchanged');
      assert.equal(helpLogLine(run({ skipped: 1, removed: 1 }), 3), '  Help → 0 new, 0 updated, 1 unchanged, 1 removed (after 3 retries)');
      assert.match(helpLogLine(run({ retry: 'connection refused' }), 0)!, /not fully indexed yet \(connection refused\); retrying/);
      assert.equal(helpLogLine(run({ retry: 'connection refused' }), 1), null);
      assert.match(helpLogLine(run({ failed: [{ id: 'x', reason: 'no text' }] }), 0)!, /1 failed \(x: no text\)/);
    });

    await t.test('helpRule: only when a help passage is among the candidates', () => {
      assert.equal(helpRule([{ source: 'docs' }]), '');
      const rule = helpRule([{ source: 'docs' }, { source: HELP_SOURCE_ID }]);
      assert.match(rule, /"SiteMind help" describe this question-answering application itself/);
      assert.match(rule, /Never present them as content of the site/);
    });

    await t.test('helpPageHtml: the file rendered with its anchors, titled by its heading', () => {
      const html = helpPageHtml('# Getting <around> {#top}\n\n## Logging in {#login}\n\nPress the button.');
      assert.match(html, /<title>Getting &lt;around&gt;<\/title>/);
      assert.match(html, /<h2 id="login">Logging in<\/h2>/);
      assert.match(html, /<link rel="stylesheet" href="\/page\.css">/);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Help — the shipped files', async (t) => {
  const files = await readHelpFiles(HELP_DIR);
  const cfg = { chunk: { targetChars: 1400, overlapChars: 200, minChars: 120, stripTopLevelChrome: true } };

  await t.test('help/ ships sitemind.md and keycloak.md', () => {
    assert.deepEqual(files.map((f) => f.name), ['keycloak', 'sitemind']);
  });

  for (const { name, body } of files) {
    await t.test(`help/${name}.md: a valid item whose every chunk has a heading and a deep link`, () => {
      const item = helpItem(name, body);
      assert.equal(item.url, `sitemind:help/${name}`);
      const chunks = chunkPage(extractPage(item.url, itemAsDocument(item)), cfg);
      assert(chunks.length >= 10, `${chunks.length} chunks`);
      for (const chunk of chunks) {
        assert(chunk.heading, `a chunk without a heading: ${chunk.text.slice(0, 60)}`);
        assert.match(chunk.anchorUrl, new RegExp(`^sitemind:help/${name}#[a-z0-9-]+$`), chunk.heading);
        // One section, one chunk: a section cut in two makes a citation that
        // opens at the right heading but holds half the answer.
        assert(chunk.text.length <= cfg.chunk.targetChars, `${chunk.heading}: ${chunk.text.length} chars`);
        // Markup the renderer does not know stays literal, in the chunk, the
        // embedding and the answer: **`code`** did.
        assert.doesNotMatch(chunk.text, /\*\*/, `${chunk.heading}: literal ** in the text`);
      }
    });

    await t.test(`help/${name}.md: no secret and no demo password in the text`, () => {
      assert.doesNotMatch(body, /sitemind-demo-secret|demo-session-secret|sitemind-service-secret|demo-upload-token|demo-mcp-token/);
      assert.doesNotMatch(body, /alice\/alice|password[:=]\s*\w/i);
    });
  }

  await t.test('every config key and environment variable the help names exists', async () => {
    // A cheap guard against the help ageing: a renamed setting would leave the
    // help telling people to set something that does nothing.
    const text = files.map((f) => f.body).join('\n');
    const dir = mkdtempSync(join(tmpdir(), 'sitemind-help-keys-'));
    try {
      const defaults = await configFrom(dir, { sources: [{ id: 'a', title: 'A', roles: ['r'] }],
        auth: { provider: 'keycloak', keycloak: { issuer: 'https://k.test/realms/r', clientId: 'c', publicUrl: 'https://s.test' } } });
      const keys = new Set<string>();
      const walk = (prefix: string, value: unknown) => {
        if (Array.isArray(value)) for (const element of value) walk(prefix, element);
        else if (value && typeof value === 'object') {
          for (const [k, v] of Object.entries(value)) { keys.add(k); keys.add(prefix + k); walk(`${prefix}${k}.`, v); }
        }
      };
      walk('', defaults);
      for (const [, dotted] of text.matchAll(/`((?:chat|embed|search|server|chunk|auth\.keycloak)\.[A-Za-z]+)`/g)) {
        assert(keys.has(dotted!), `${dotted} is not a config key`);
      }
      // Inline settings such as `"help": false` or `"embed": null`.
      for (const [, key] of text.matchAll(/`"([a-zA-Z]+)":/g)) assert(keys.has(key!), `"${key}" is not a config key`);
      // Bare names the help explains as settings.
      for (const key of ['rolesClaim', 'publicUrl', 'backchannelUrl', 'audience', 'issuer', 'clientId', 'answerLanguage', 'help']) {
        if (text.includes(`\`${key}\``)) assert(keys.has(key), `${key} is not a config key`);
      }
      const src = ['config.ts', 'server.ts', 'app.ts'].map((f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8')).join('\n') +
        readFileSync(new URL('../scripts/upload.js', import.meta.url), 'utf8');
      for (const [variable] of text.matchAll(/SITEMIND_[A-Z_]+/g)) {
        const name = variable.slice('SITEMIND_'.length);
        assert(src.includes(`'${name}'`) || src.includes(variable), `${variable} is read nowhere`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * A vector per word, summed: two texts are close only when they share words.
 * With a constant vector every chunk is everyone's nearest neighbour, and a
 * test could not tell "found" from "found because everything is".
 */
function bagOfWords(text: string): number[] {
  const v = new Array<number>(256).fill(0);
  for (const word of text.toLowerCase().match(/[a-z]{4,}/g) ?? []) {
    let h = 0;
    for (const c of word) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    v[h % 256]! += 1;
  }
  return v.some(Boolean) ? v : [1, ...v.slice(1)];
}

/** Embeddings plus a chat that records its prompts. */
function modelServer() {
  const prompts: string[] = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'embed' }, { id: 'chat' }] }));
    if (req.url === '/v1/embeddings') {
      return res.end(JSON.stringify({ data: body.input.map((text: string, index: number) => ({ index, embedding: bagOfWords(text) })) }));
    }
    if (req.url === '/v1/chat/completions') {
      if (!body.stream) return res.end('{}');
      prompts.push(JSON.stringify(body.messages));
      res.setHeader('content-type', 'text/event-stream');
      res.write('data: {"choices":[{"delta":{"content":"See [1]."}}]}\n\n');
      res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    res.statusCode = 404; res.end('{}');
  });
  return { server, prompts };
}

const ALPHA = '# Alpha guide {#top}\n\n## Zebrafinch setting {#zebra}\n\nThe zebrafinch setting decides how the alpha guide behaves in every case.';
const BETA = '# Beta guide {#top}\n\n## Quokka mode {#quokka}\n\nQuokka mode is explained here, with every detail of the quokka switch.';

for (const writer of [true, false]) {
  test(`Help — startup indexing ${writer ? 'on the writer thread' : 'on the main connection'}`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'sitemind-help-app-'));
    const helpDir = join(dir, 'help');
    mkdirSync(helpDir);
    writeFileSync(join(helpDir, 'alpha.md'), ALPHA);
    writeFileSync(join(helpDir, 'beta.md'), BETA);
    const model = modelServer();
    const host = `http://127.0.0.1:${await listen(model.server)}`;
    const cfg = await configFrom(dir, {
      sources: [{ id: 'docs', title: 'Docs' }, { id: 'notes', title: 'Notes' }],
      chat: { host, protocol: 'openai', model: 'chat', warmup: false },
      embed: { host, protocol: 'openai', model: 'embed' },
      // Only close texts from the vector half, so a hit means a match.
      search: { minVectorScore: 0.6 },
      dbPath: join(dir, 'app.db'),
    });
    const token = writer ? 'write-token' : null;
    const open = (c: AppConfig = cfg) => createApp(c, token, 'read-token', null, {}, { helpDir });
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);

    try {
      await t.test('the first start indexes every file, through the store the app writes with', async () => {
        const app = await open();
        try {
          assert.equal(app.store.writerHealth().thread, writer);
          const outcome = await app.startHelp({ log })!.done;
          assert.deepEqual(outcome, run({ new: 2 }));
          assert.equal(lines.at(-1), '  Help → 2 new, 0 updated, 0 unchanged');
          assert.equal(app.store.countPages(HELP_SOURCE_ID), 2);
        } finally { await app.app.close(); }
      });

      await t.test('the help is searched, labelled, and hidden from the picker, the statistics and MCP', async () => {
        const app = await open();
        try {
          const hits = (await app.app.inject('/api/search?q=zebrafinch')).json().hits;
          assert.equal(hits[0].sourceId, HELP_SOURCE_ID);
          assert.equal(hits[0].source, 'SiteMind help');
          assert.equal(hits[0].url, 'sitemind:help/alpha#zebra');
          // A subset selection keeps it.
          const subset = (await app.app.inject('/api/search?q=zebrafinch&sources=docs')).json().hits;
          assert.equal(subset[0]?.sourceId, HELP_SOURCE_ID, 'a subset selection lost the help');

          const config = (await app.app.inject('/api/config')).json();
          assert.deepEqual(config.sources.map((s: { id: string }) => s.id), ['docs', 'notes']);
          const stats = (await app.app.inject('/api/stats')).json();
          assert.deepEqual(stats.sources.map((s: { id: string }) => s.id), ['docs', 'notes'], 'no help row, no "not in config" row');
          assert.equal(stats.index.pages, 0);
          assert.equal(stats.index.chunks, 0);
          const status = (await app.app.inject('/api/status')).json();
          assert.equal(status.index.pages, 0, 'the status pill counts the help');
          assert.equal(status.index.lastIndexedAt, null);

          // With no content of their own, the visitor still hears that the index is empty.
          await app.connectModels({ quiet: true });
          const empty = await app.app.inject('/api/ask?q=zebrafinch&refs=true');
          assert.match(empty.body, /error\.empty/);
        } finally { await app.app.close(); }
      });

      await t.test('a citation from the help carries its label, and the prompt says what it is', async () => {
        if (!writer) return; // content arrives through the upload route, which needs the token
        const app = await open();
        try {
          const up = await app.app.inject({ method: 'POST', url: '/api/upload/docs', headers: { authorization: 'Bearer write-token' },
            payload: [{ id: 'p1', url: 'https://docs.test/p1', format: 'markdown',
              body: '## Zebrafinch care {#care}\n\nFeed the zebrafinch twice a day and keep the cage clean at all times.' }] });
          assert.equal(up.json().failed, 0, up.body);
          await app.connectModels({ quiet: true });
          model.prompts.length = 0;
          const res = await app.app.inject('/api/ask?q=zebrafinch&refs=true');
          const sources = JSON.parse(/event: sources\ndata: (.*)\n/.exec(res.body)![1]!) as { sourceId: string; source: string }[];
          assert.deepEqual(new Set(sources.map((s) => s.sourceId)), new Set(['docs', HELP_SOURCE_ID]));
          assert.equal(sources.find((s) => s.sourceId === HELP_SOURCE_ID)!.source, 'SiteMind help');
          assert.match(model.prompts[0]!, /Source: \\"SiteMind help\\"/);
          assert.match(model.prompts[0]!, /describe this question-answering application itself/);
          // The status now counts the uploaded page and nothing else.
          assert.equal((await app.app.inject('/api/status')).json().index.pages, 1);
          // A question that finds no help passage pays nothing for the rule.
          model.prompts.length = 0;
          await app.app.inject('/api/ask?q=cage&refs=true&sources=docs');
          assert.doesNotMatch(model.prompts[0] ?? '', /question-answering application itself/);
          // Uploading into the help source is refused like any unknown source.
          const into = await app.app.inject({ method: 'POST', url: `/api/upload/${HELP_SOURCE_ID}`,
            headers: { authorization: 'Bearer write-token' }, payload: [{ id: 'x', url: 'https://x.test', body: 'x' }] });
          assert.equal(into.statusCode, 404, into.body);
        } finally { await app.app.close(); }
      });

      await t.test('MCP: searched with any filter, readable by page id, never listed', async () => {
        const app = await open();
        await app.app.ready();
        const port = await listen(app.app.server);
        const call = async (name: string, args: Record<string, unknown>) => {
          const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer read-token' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
          });
          const line = (await res.text()).split('\n').filter((l) => l.startsWith('data:')).at(-1)!;
          return JSON.parse(line.slice(5)).result as { structuredContent: Record<string, any>; isError?: boolean };
        };
        try {
          const list = await call('sitemind_list_sources', {});
          assert.deepEqual(list.structuredContent.sources.map((s: { id: string }) => s.id), ['docs', 'notes']);
          const found = await call('sitemind_search_passages', { query: 'quokka', sources: ['notes'] });
          const passage = found.structuredContent.passages[0];
          assert.equal(passage.source, HELP_SOURCE_ID);
          const page = await call('sitemind_get_page', { pageId: passage.pageId });
          assert(!page.isError);
          assert.match(JSON.stringify(page.structuredContent), /quokka switch/);
          const unknown = await call('sitemind_search_passages', { query: 'quokka', sources: [HELP_SOURCE_ID] });
          assert(unknown.isError, 'the help id is not selectable');
        } finally { await app.app.close(); }
      });

      await t.test('GET /help/:name serves the rendered file, and nothing outside the directory', async () => {
        const app = await open();
        try {
          const page = await app.app.inject('/help/alpha');
          assert.equal(page.statusCode, 200);
          assert.match(String(page.headers['content-type']), /^text\/html/);
          assert.match(page.body, /<h2 id="zebra">Zebrafinch setting<\/h2>/);
          assert.match(String(page.headers['content-security-policy']), /default-src 'self'/);
          for (const url of ['/help/missing', '/help/..%2Fapp.db', '/help/ALPHA', '/help/alpha.md']) {
            assert.equal((await app.app.inject(url)).statusCode, 404, url);
          }
        } finally { await app.app.close(); }
      });

      await t.test('a second start skips, a changed file is indexed again, a removed one is removed', async () => {
        const again = await open();
        try {
          assert.deepEqual(await again.startHelp({ log })!.done, run({ skipped: 2 }));
        } finally { await again.app.close(); }

        writeFileSync(join(helpDir, 'alpha.md'), ALPHA.replace('every case', 'every narwhal case'));
        unlinkSync(join(helpDir, 'beta.md'));
        const changed = await open();
        try {
          assert.deepEqual(await changed.startHelp({ log })!.done, run({ updated: 1, removed: 1 }));
          assert.equal(changed.store.countPages(HELP_SOURCE_ID), 1);
          assert.equal((await changed.app.inject('/api/search?q=narwhal')).json().hits[0]?.sourceId, HELP_SOURCE_ID);
          assert.equal((await changed.app.inject('/api/search?q=quokka')).json().hits.length, 0, 'the removed file is still found');
        } finally { await changed.app.close(); }
      });

      await t.test('"help": false removes the pages at startup, and the route and the indexing are gone', async () => {
        const warnings: string[] = [];
        const warn = console.warn;
        console.warn = (line: string) => { warnings.push(line); };
        let off;
        try { off = await open({ ...cfg, help: false }); } finally { console.warn = warn; }
        try {
          assert.deepEqual(warnings.filter((w) => /help/i.test(w)), ['  Help is off ("help": false); removed its 1 page(s).']);
          assert.equal(off.store.countPages(HELP_SOURCE_ID), 0);
          assert.equal(off.startHelp(), null);
          assert.equal((await off.app.inject('/help/alpha')).statusCode, 404);
          assert.equal((await off.app.inject('/api/search?q=narwhal')).json().hits.length, 0);
        } finally { await off.app.close(); }
      });
    } finally {
      await close(model.server);
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('Help — a model that is not up yet does not hold the startup back', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-help-down-'));
  const helpDir = join(dir, 'help');
  mkdirSync(helpDir);
  writeFileSync(join(helpDir, 'alpha.md'), ALPHA);
  const model = modelServer();
  const port = await closedPort();
  const host = `http://127.0.0.1:${port}`;
  const cfg = await configFrom(dir, {
    sources: [{ id: 'docs', title: 'Docs' }],
    chat: { host, protocol: 'openai', model: 'chat', warmup: false },
    embed: { host, protocol: 'openai', model: 'embed' },
    dbPath: join(dir, 'app.db'),
  });
  const app = await createApp(cfg, 'write-token', null, null, {}, { helpDir });
  const lines: string[] = [];
  try {
    await t.test('the first run waits and says so once; the app answers meanwhile; the retry indexes', async () => {
      let attempts = 0;
      const help = app.startHelp({ log: (line) => lines.push(line), delayMs: () => { attempts++; return 20; } })!;
      let settled = false;
      void help.done.then(() => { settled = true; });
      // The site is up while the help waits.
      assert.equal((await app.app.inject('/api/config')).statusCode, 200);
      while (attempts < 2) await new Promise((r) => setTimeout(r, 10));
      assert.equal(settled, false);
      assert.equal(app.store.countPages(HELP_SOURCE_ID), 0);
      assert.equal(lines.length, 1, lines.join('\n'));
      assert.match(lines[0]!, /Help not fully indexed yet .*retrying in the background/);

      await listen(model.server, port);
      const outcome = await help.done;
      assert.deepEqual(outcome, run({ new: 1 }));
      assert.match(lines.at(-1)!, /^ {2}Help → 1 new, 0 updated, 0 unchanged \(after \d+ retr(y|ies)\)$/);
      assert.equal(lines.length, 2, 'the retries in between were not quiet');
      assert.equal(app.store.countPages(HELP_SOURCE_ID), 1);
    });

    await t.test('close stops a help run that is still waiting', async () => {
      const other = await createApp({ ...cfg, dbPath: join(dir, 'other.db'),
        embed: { ...cfg.embed!, host: `http://127.0.0.1:${await closedPort()}` } }, null, null, null, {}, { helpDir });
      // What this proves is an ordering — close ends the wait instead of
      // sitting it out — so it is measured against the retry timer itself, not
      // against a fixed budget. The old bound was 5 s against a 60 s timer, and
      // on a loaded Pi with an SD card under fsync load a correct close took
      // 27 s (the store's checkpoint on close is an fsync). Now the run is
      // known to be *in* the wait (`delayMs` was asked) before close starts,
      // and close must finish before a watchdog of the same length as the
      // retry delay, started after it, fires: a close that waited for the
      // timer cannot beat it.
      const RETRY_MS = 120_000;
      let waiting!: () => void;
      const inWait = new Promise<void>((resolve) => { waiting = resolve; });
      const help = other.startHelp({ log: () => {}, delayMs: () => { waiting(); return RETRY_MS; } })!;
      await inWait;
      let watchdog: NodeJS.Timeout | undefined;
      const timerFired = new Promise<'timer'>((resolve) => { watchdog = setTimeout(() => resolve('timer'), RETRY_MS); });
      try {
        const first = await Promise.race([other.app.close().then(() => 'closed' as const), timerFired]);
        assert.equal(first, 'closed', 'close waited for the retry timer');
      } finally { clearTimeout(watchdog); }
      assert.equal(await help.done, null);
    });
  } finally {
    await app.app.close();
    await close(model.server);
    rmSync(dir, { recursive: true, force: true });
  }
});

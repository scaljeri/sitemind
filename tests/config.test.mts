/**
 * `src/config.ts`: what loads, what is refused, and which variable wins.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, readToken, type AppConfig } from '../src/config.js';
import { checkedTest } from './helpers.mjs';

/** A source is `{ id, title }` and nothing more: the app fetches nothing. */
checkedTest('Config sources', async (check) => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-crawl-section-'));
  const cfgPath = join(dir, 'config.json');
  const load = async (extra: Record<string, unknown>) => {
    writeFileSync(cfgPath, JSON.stringify({ sources: [{ id: 'x', title: 'X' }], ...extra }));
    try {
      return await loadConfig(cfgPath);
    } catch (err) {
      return (err as Error).message;
    }
  };

  try {
    const withUrl = await load({ sources: [{ id: 'x', title: 'X', url: 'https://x.test/' }] });
    check(
      'a source with "url" is refused with the next step included',
      typeof withUrl === 'string' && withUrl.includes('uploads'),
      String(withUrl),
    );

    const withoutTitle = await load({ sources: [{ id: 'x' }] });
    check(
      '"title" is required, because there is nothing to fall back on',
      typeof withoutTitle === 'string' && withoutTitle.includes('title'),
      String(withoutTitle),
    );

    const good = await load({});
    check(
      'a source with only id and title loads',
      typeof good !== 'string' && good.sources.length === 1 && good.sources[0]!.id === 'x',
      String(good),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- 16. config validation ---------------- */

/**
 * The config loader only checked `sites`. Everything else came into `cfg`
 * unseen and only worked its way through silently much later:
 * `concurrency: "vier"` gave `Array.from({ length: NaN })` and therefore zero
 * workers, after which the diagnosis reported a network problem for a typo in
 * the config.
 */
checkedTest('Config validation', async (check) => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-val-'));
  const loads = async (extra: Record<string, unknown>): Promise<string | null> => {
    const cfgPath = join(dir, `c-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(cfgPath, JSON.stringify({ sources: [{ id: 'x', title: 'X' }], ...extra }));
    try {
      await loadConfig(cfgPath);
      return null;
    } catch (err) {
      return (err as Error).message;
    }
  };

  try {
    const cases: [string, Record<string, unknown>, string][] = [
      ['targetChars at 0', { chunk: { targetChars: 0 } }, 'chunk.targetChars'],
      ['topK at 0', { search: { topK: 0 } }, 'search.topK'],
      ['half-life at 0', { search: { recencyHalfLifeDays: 0 } }, 'search.recencyHalfLifeDays'],
      ['maxUploadBytes at 0', { server: { maxUploadBytes: 0 } }, 'server.maxUploadBytes'],
      ['numCtx as text', { chat: { numCtx: '8k' } }, 'chat.numCtx'],
      ['a typo in a key', { chunk: { targetchars: 1 } }, 'chunk.targetchars'],
      // At the top level a typo was silently ignored: `serach` loaded without a
      // single word with the default topK, and `dbpath` put the index back on
      // the default path instead of on the volume.
      ['a typo at the top level', { serach: { topK: 20 } }, 'serach'],
      ['dbPath with a lowercase p', { dbpath: '/data/index.db' }, 'dbpath'],
      ['a source without an id', { sources: [{ title: 'X' }] }, 'id'],
      ['a source id with a space', { sources: [{ id: 'two words', title: 'X' }] }, 'id'],
      ['two sources with the same id', { sources: [{ id: 'x', title: 'A' }, { id: 'x', title: 'B' }] }, 'unique'],
    ];

    for (const [name, extra, expected] of cases) {
      const error = await loads(extra);
      check(
        `${name} is refused and names the field`,
        error !== null && error.includes(expected),
        error ?? 'no error',
      );
    }

    // Zero is meaningful elsewhere; those may not be dragged along.
    // `recencyBoost: 0` is the knob that turns the recency weighting off and
    // therefore simply has to load.
    for (const [name, extra] of [
      ['minScore 0', { search: { minScore: 0 } }],
      ['recencyBoost 0', { search: { recencyBoost: 0 } }],
    ] as [string, Record<string, unknown>][]) {
      check(`${name} stays allowed`, (await loads(extra)) === null, String(await loads(extra)));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * The `ollama` section has been split into `chat` and `embed`. Ignoring it
 * silently would let a complete model configuration evaporate; the generic
 * "unknown key" error would go off all right but would not say what has to
 * happen.
 */
checkedTest('Split model config', async (check) => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-split-'));

  const load = async (extra: Record<string, unknown>): Promise<AppConfig | string> => {
    const cfgPath = join(dir, `${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(cfgPath, JSON.stringify({ sources: [{ id: 'x', title: 'X' }], ...extra }));
    try {
      return await loadConfig(cfgPath);
    } catch (err) {
      return (err as Error).message;
    }
  };

  try {
    const withoutEmbed = await load({ embed: null });
    const { hasEmbedProvider } = await import('../src/provider.js');
    check(
      '"embed": null is a valid choice and not a mistake',
      typeof withoutEmbed !== 'string' && withoutEmbed.embed === null,
      String(withoutEmbed),
    );
    if (typeof withoutEmbed !== 'string') {
      check('without an embed endpoint there is no vector search', !hasEmbedProvider(withoutEmbed));
    }

    // Leaving it out is something else than switching it off explicitly: then
    // the default applies.
    const byDefault = await load({});
    check(
      'leaving the section out simply gives the local default',
      typeof byDefault !== 'string' && byDefault.embed?.model === 'bge-m3',
      String(byDefault),
    );

    const badProtocol = await load({ chat: { protocol: 'grpc' } });
    check(
      'an unknown protocol is refused and names the valid values',
      typeof badProtocol === 'string' && badProtocol.includes('auto'),
      String(badProtocol),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * `OLLAMA_HOST` is the general knob, `SITEMIND_EMBED_HOST` the specific one.
 * The chat branch had a `!chatHost` guard, the embed branch did not — so
 * whoever pointed at a remote embedder and had a local Ollama in `OLLAMA_HOST`
 * embedded silently against the wrong server. No message, and the difference is
 * only visible in vectors that mean nothing.
 */
checkedTest('Precedence between host variables', async (check) => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-hosts-'));
  const saved = {
    OLLAMA_HOST: process.env.OLLAMA_HOST,
    SITEMIND_EMBED_HOST: process.env.SITEMIND_EMBED_HOST,
    SITEMIND_CHAT_HOST: process.env.SITEMIND_CHAT_HOST,
    SITEMIND_DB_PATH: process.env.SITEMIND_DB_PATH,
  };
  const set = (name: keyof typeof saved, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };

  const cfgPath = join(dir, 'config.json');
  writeFileSync(cfgPath, JSON.stringify({ sources: [{ id: 'x', title: 'X' }] }));

  try {
    set('OLLAMA_HOST', 'http://general.test:11434');
    set('SITEMIND_EMBED_HOST', 'http://embedder.test:8000');
    set('SITEMIND_CHAT_HOST', undefined);
    const mixed = await loadConfig(cfgPath);
    check(
      'SITEMIND_EMBED_HOST wins over OLLAMA_HOST',
      mixed.embed?.host === 'http://embedder.test:8000',
      String(mixed.embed?.host),
    );
    check(
      'and OLLAMA_HOST fills in the chat host that nobody set separately',
      mixed.chat.host === 'http://general.test:11434',
      mixed.chat.host,
    );

    // Without the specific variable OLLAMA_HOST simply keeps applying; that
    // branch may not perish while repairing the one above.
    set('SITEMIND_EMBED_HOST', undefined);
    const onlyGeneral = await loadConfig(cfgPath);
    check(
      'without SITEMIND_EMBED_HOST, OLLAMA_HOST does apply to embedding',
      onlyGeneral.embed?.host === 'http://general.test:11434',
      String(onlyGeneral.embed?.host),
    );

    set('SITEMIND_CHAT_HOST', 'http://chatter.test:8000');
    const chatSeparate = await loadConfig(cfgPath);
    check(
      'SITEMIND_CHAT_HOST wins over OLLAMA_HOST',
      chatSeparate.chat.host === 'http://chatter.test:8000',
      chatSeparate.chat.host,
    );

    // The Dockerfile puts the index on /data through this variable, so that a
    // Kubernetes deployment does one volumeMount and the config does not have
    // to come along.
    set('SITEMIND_DB_PATH', undefined);
    check('without SITEMIND_DB_PATH the dbPath from the config applies', (await loadConfig(cfgPath)).dbPath === 'data/index.db');
    set('SITEMIND_DB_PATH', '/data/index.db');
    check('SITEMIND_DB_PATH wins over dbPath in the config', (await loadConfig(cfgPath)).dbPath === '/data/index.db');
    set('SITEMIND_DB_PATH', '   ');
    const empty = await loadConfig(cfgPath).then(() => null, (err: Error) => err.message);
    check('an empty SITEMIND_DB_PATH is an error, not a silent fallback', typeof empty === 'string' && empty.includes('SITEMIND_DB_PATH'), String(empty));

    // Same rule for the model hosts: a blank override used to be dropped, so
    // the host from the config file was used without a word.
    set('SITEMIND_DB_PATH', undefined);
    for (const name of ['SITEMIND_CHAT_HOST', 'SITEMIND_EMBED_HOST'] as const) {
      set('SITEMIND_CHAT_HOST', undefined);
      set('SITEMIND_EMBED_HOST', undefined);
      set(name, '   ');
      const blank = await loadConfig(cfgPath).then(() => null, (err: Error) => err.message);
      check(`a blank ${name} is an error, not a silent fallback`, typeof blank === 'string' && blank.includes(name), String(blank));
    }
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      set(name as keyof typeof saved, value);
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * The vector cache budget is the one search setting that belongs to the host
 * and not to the repository: the same index runs on a laptop and on a server
 * with room to keep all of it resident, and on a board with unified memory it
 * competes with the models on the same GPU. So it gets an env override, with
 * the same rules as `SITEMIND_DB_PATH`: empty is an error and not a silent
 * fallback, and `0` is a real choice that switches vector caching off.
 */
checkedTest('SITEMIND_VECTOR_CACHE_MIB overrides the config, and refuses nonsense', async (check) => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-cache-'));
  const cfgPath = join(dir, 'config.json');
  const saved = process.env.SITEMIND_VECTOR_CACHE_MIB;
  const set = (value: string | undefined) => {
    if (value === undefined) delete process.env.SITEMIND_VECTOR_CACHE_MIB;
    else process.env.SITEMIND_VECTOR_CACHE_MIB = value;
  };

  writeFileSync(cfgPath, JSON.stringify({ sources: [{ id: 'x', title: 'X' }], search: { vectorCacheMiB: 512 } }));

  try {
    set(undefined);
    check(
      'without the variable the config value applies',
      (await loadConfig(cfgPath)).search.vectorCacheMiB === 512,
      String((await loadConfig(cfgPath)).search.vectorCacheMiB),
    );

    set('4096');
    check(
      'SITEMIND_VECTOR_CACHE_MIB wins over search.vectorCacheMiB',
      (await loadConfig(cfgPath)).search.vectorCacheMiB === 4096,
      String((await loadConfig(cfgPath)).search.vectorCacheMiB),
    );

    // Zero is not a missing value: it switches vector caching off, which leaves
    // keyword search. So it may not be read as "nothing set".
    set('0');
    check(
      'zero is a real choice and turns caching off',
      (await loadConfig(cfgPath)).search.vectorCacheMiB === 0,
      String((await loadConfig(cfgPath)).search.vectorCacheMiB),
    );

    for (const bad of ['', '   ', '-1', '4096.5', 'lots']) {
      set(bad);
      const message = await loadConfig(cfgPath).then(() => null, (err: Error) => err.message);
      check(
        `${JSON.stringify(bad)} is refused by name`,
        typeof message === 'string' && message.includes('SITEMIND_VECTOR_CACHE_MIB'),
        String(message),
      );
    }
  } finally {
    set(saved);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readToken trims and treats a blank token as off', () => {
  const saved = process.env.SITEMIND_TEST_TOKEN;
  try {
    delete process.env.SITEMIND_TEST_TOKEN;
    assert.equal(readToken('TEST_TOKEN'), null);
    process.env.SITEMIND_TEST_TOKEN = '   ';
    assert.equal(readToken('TEST_TOKEN'), null);
    process.env.SITEMIND_TEST_TOKEN = ' secret\n';
    assert.equal(readToken('TEST_TOKEN'), 'secret');
  } finally {
    if (saved === undefined) delete process.env.SITEMIND_TEST_TOKEN;
    else process.env.SITEMIND_TEST_TOKEN = saved;
  }
});

test('config file port > 65535 and invalid env model hosts are refused at startup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-cfg-bounds-'));
  const saved = {
    CHAT: process.env.SITEMIND_CHAT_HOST,
    EMBED: process.env.SITEMIND_EMBED_HOST,
    OLLAMA: process.env.OLLAMA_HOST,
  };
  const reset = () => {
    for (const [k, v] of [['SITEMIND_CHAT_HOST', saved.CHAT], ['SITEMIND_EMBED_HOST', saved.EMBED], ['OLLAMA_HOST', saved.OLLAMA]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const portCfg = join(dir, 'port.json');
    writeFileSync(portCfg, JSON.stringify({ sources: [{ id: 'x', title: 'X' }], server: { port: 70000 } }));
    await assert.rejects(loadConfig(portCfg), /65535|port/i);

    const okCfg = join(dir, 'ok.json');
    writeFileSync(okCfg, JSON.stringify({ sources: [{ id: 'x', title: 'X' }] }));

    delete process.env.SITEMIND_CHAT_HOST;
    delete process.env.SITEMIND_EMBED_HOST;
    delete process.env.OLLAMA_HOST;

    process.env.SITEMIND_CHAT_HOST = 'ftp://example.test:11434';
    await assert.rejects(loadConfig(okCfg), /http/i);
    delete process.env.SITEMIND_CHAT_HOST;

    process.env.SITEMIND_EMBED_HOST = 'http://bad host:11434';
    await assert.rejects(loadConfig(okCfg), /URL|host/i);
    delete process.env.SITEMIND_EMBED_HOST;

    process.env.OLLAMA_HOST = 'ftp://example.test:11434';
    await assert.rejects(loadConfig(okCfg), /http/i);
  } finally {
    reset();
    rmSync(dir, { recursive: true, force: true });
  }
});


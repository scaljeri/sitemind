/**
 * An agent-style evaluation of the MCP server, as a test.
 *
 * `tests/mcp.test.mts` tests mechanics: schemas, the token, the source filter,
 * paging arithmetic. All of that can be green while the three tools are still
 * useless, because the thing that actually decides the quality of an MCP server
 * is whether an agent holding nothing but these tools can finish a job. That is
 * what this file measures: ten questions, each answered here by a program that
 * may only call `sitemind_search_passages`, `sitemind_get_page` and
 * `sitemind_list_sources` over real HTTP, and nothing else. No store, no config
 * object, no knowledge of page ids — every id used here came out of a search.
 *
 * Questions, answers and the fixture corpus live in `docs/MCP.md` and
 * `docs/mcp-evaluation.xml` and are read from there rather than duplicated.
 * Documentation nobody executes ages in silence, and an evaluation that lives
 * beside the code it grades drifts from the document people actually read.
 *
 * A solver returning the wrong answer and a solver that cannot find the answer
 * at all are the same failure here, deliberately: "the tools cannot get there"
 * is exactly the finding this file exists to surface.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { listen, close, fakeModel } from './helpers.mjs';

/** One passage, as the tool hands it over. Only the fields a solver may use. */
interface Passage {
  pageId: number;
  text: string;
  title: string;
  heading: string;
  url: string;
  source: string;
  sourceTitle: string;
  sourceUpdated: string | null;
  score: number;
}

interface SearchResult {
  passages: Passage[];
  offset: number;
  count: number;
  total: number;
  hasMore: boolean;
  nextOffset: number | null;
}

interface PageWindow {
  pageId: number;
  title: string;
  url: string;
  source: string;
  sourceTitle: string;
  sourceUpdated: string | null;
  text: string;
  offset: number;
  count: number;
  totalChars: number;
  truncated: boolean;
  nextOffset: number | null;
}

/** Everything a solver is allowed to touch: the three tools, nothing else. */
interface Tools {
  search(args: { query: string; sources?: string[]; limit?: number; offset?: number }): Promise<SearchResult>;
  getPage(args: { pageId: number; maxChars?: number; offset?: number }): Promise<PageWindow>;
  listSources(): Promise<{ id: string; title: string; pages: number }[]>;
  /** The raw text block, for the two places where the prose is the answer. */
  searchText(args: { query: string; sources?: string[]; limit?: number; offset?: number }): Promise<string>;
}

/** A fixture item as it is written in docs/MCP.md, with its source alongside. */
interface FixtureItem {
  id: string;
  url: string;
  title: string;
  format: string;
  lastUpdated?: string;
  source: string;
  body: string;
}

/**
 * The corpus out of the document itself.
 *
 * Reading it rather than repeating it is the whole point: an edit to the
 * fixture in `docs/MCP.md` that invalidates one of the ten answers has to fail
 * here, not sit in the document being quietly wrong.
 */
function readFixture(): FixtureItem[] {
  const text = readFileSync(new URL('../docs/MCP.md', import.meta.url), 'utf8');
  for (const match of text.matchAll(/```json\n([\s\S]*?)```/g)) {
    const parsed: unknown = JSON.parse(match[1]!);
    if (Array.isArray(parsed) && parsed.length && 'body' in (parsed[0] as object)) {
      return parsed as FixtureItem[];
    }
  }
  throw new Error('no fixture corpus (a JSON array of items) found in docs/MCP.md');
}

/** The ten questions and their answers, from the evaluation file. */
function readEvaluation(): { question: string; answer: string }[] {
  const xml = readFileSync(new URL('../docs/mcp-evaluation.xml', import.meta.url), 'utf8');
  return [...xml.matchAll(/<qa_pair>\s*<question>([\s\S]*?)<\/question>\s*<answer>([\s\S]*?)<\/answer>\s*<\/qa_pair>/g)]
    .map((m) => ({ question: m[1]!.trim(), answer: m[2]!.trim() }));
}

/**
 * The whole page, walked with the tool's own `nextOffset`.
 *
 * A solver that just asked for `maxChars: 200000` would test the old behaviour;
 * this is the loop an agent has to write, and it is deliberately given a small
 * window so that it really goes round more than once.
 */
async function wholePage(tools: Tools, pageId: number, window = 400): Promise<string> {
  let offset: number | null = 0;
  let text = '';
  let guard = 0;
  while (offset !== null) {
    const step: PageWindow = await tools.getPage({ pageId, maxChars: Math.max(window, 500), offset });
    text += step.text;
    offset = step.nextOffset;
    if (++guard > 500) throw new Error(`get_page paging does not terminate for page ${pageId}`);
  }
  return text;
}

/**
 * Every passage a query yields, followed through `nextOffset`.
 *
 * Solvers that have to reason over "all of it" need this; before the paging
 * fields existed they could not have been written, because rank 26 was neither
 * reachable nor announced.
 */
async function allPassages(tools: Tools, query: string, sources?: string[]): Promise<Passage[]> {
  const out: Passage[] = [];
  let offset: number | null = 0;
  let guard = 0;
  while (offset !== null) {
    const page: SearchResult = await tools.search({ query, sources, limit: 25, offset });
    out.push(...page.passages);
    offset = page.nextOffset;
    if (++guard > 20) break;
  }
  return out;
}

/**
 * The page a query points at, chosen on the passages and not on a known id.
 *
 * Several phrasings, tried in order, because that is what an agent does when
 * the first search misses — and because it has to here: these tests run against
 * the stub embedder from `helpers.mts`, whose vectors carry no meaning at all,
 * so only the BM25 half of the hybrid does any real work. That makes this an
 * answerability test and emphatically not a retrieval-quality test.
 */
async function pageFor(
  tools: Tools,
  queries: string[],
  matches: (p: Passage) => boolean,
  sources?: string[],
): Promise<Passage> {
  for (const query of queries) {
    const found = (await allPassages(tools, query, sources)).find(matches);
    if (found) return found;
  }
  throw new Error(`none of ${queries.length} phrasing(s) produced a matching passage: ${queries.join(' | ')}`);
}

/**
 * The ten solvers, in the order of the evaluation file.
 *
 * Each one returns a string that is compared to the documented answer with
 * `===`, the same way the evaluation harness grades a model.
 */
const SOLVERS: ((tools: Tools) => Promise<string>)[] = [
  // 1. Which configured source has never been pushed to?
  async (tools) => {
    const sources = await tools.listSources();
    const empty = sources.filter((s) => s.pages === 0);
    assert.equal(empty.length, 1, `expected one empty source, got ${empty.map((s) => s.id).join(', ')}`);
    // And confirm through search that it really is empty rather than unmatched:
    // the message has to distinguish the two, which is fix 5 of this audit.
    const text = await tools.searchText({ query: 'anything at all', sources: [empty[0]!.id] });
    assert.match(text, /hold no pages at all/, text);
    return empty[0]!.id;
  },

  // 2. Which source reports no change date on any of its pages?
  async (tools) => {
    const sources = (await tools.listSources()).filter((s) => s.pages > 0);
    const undated: string[] = [];
    for (const source of sources) {
      const passages = await allPassages(tools, 'status version page section', [source.id]);
      assert(passages.length > 0, `no passages at all in ${source.id}`);
      if (passages.every((p) => p.sourceUpdated === null)) undated.push(source.title);
    }
    assert.equal(undated.length, 1, `expected one undated source, got ${undated.join(', ')}`);
    return undated[0]!;
  },

  // 3. Which dated page reports the oldest change date?
  async (tools) => {
    const sources = (await tools.listSources()).filter((s) => s.pages > 0);
    const dated = new Map<number, { title: string; at: number }>();
    for (const source of sources) {
      for (const p of await allPassages(tools, 'status version page section', [source.id])) {
        // `null` is unknown and not old: it must never win this comparison.
        if (p.sourceUpdated === null) continue;
        dated.set(p.pageId, { title: p.title, at: Date.parse(p.sourceUpdated) });
      }
    }
    const oldest = [...dated.values()].sort((a, b) => a.at - b.at)[0];
    assert(oldest, 'not a single dated page');
    return oldest.title;
  },

  // 4. Above which amount does a claim need a receipt?
  async (tools) => {
    const hit = await pageFor(tools, ['when do I have to attach proof of purchase to a claim'],
      (p) => /receipt/i.test(p.text));
    const text = await wholePage(tools, hit.pageId);
    return /above (\d+) euro/.exec(text)![1]!;
  },

  // 5. On which date does leave above the carry-over limit lapse?
  async (tools) => {
    const hit = await pageFor(tools, ['what happens to days off I did not take this year'],
      (p) => /roll into the next calendar year/i.test(p.text));
    const text = await wholePage(tools, hit.pageId);
    return /lapses on (\d{2}-\d{2})/.exec(text)![1]!;
  },

  // 6. How many numbered steps does the restore procedure have?
  async (tools) => {
    const hit = await pageFor(tools, ['putting a copy of the database back into service'],
      (p) => /backup/i.test(p.text) || /replicas/i.test(p.text));
    // The list runs past a chunk boundary, so the passage alone cannot answer
    // this: the page has to be read whole. That is the case get_page exists for.
    // Note what extraction did to it — a numbered list comes back as bullets,
    // the digits are gone — which is exactly why the question asks for a count
    // of steps and not for "the numbered ones".
    const text = await wholePage(tools, hit.pageId);
    const steps = text.slice(text.indexOf('## Steps'))
      .split('\n')
      .filter((line) => /^\s*[-*]\s/.test(line));
    return String(steps.length);
  },

  // 7. Which environment variable holds the token that is rotated first?
  async (tools) => {
    const hit = await pageFor(tools, [
      'replacing the credentials without downtime',
      'in which order should the two secrets be replaced',
    ], (p) => /Rotate the \w+ token first/.test(p.text) || /token lives in/.test(p.text));
    const text = await wholePage(tools, hit.pageId);
    // Two hops inside one page: which token goes first, then which variable
    // carries that one. Either half alone gives the wrong variable.
    const first = /Rotate the (\w+) token first/.exec(text)![1]!;
    return new RegExp(`The ${first} token lives in (\\w+)`).exec(text)![1]!;
  },

  // 8. What is the last release in the line of visual add-ons?
  async (tools) => {
    const archive = (await tools.listSources()).find((s) => /wiki/i.test(s.title))!;
    const hit = await pageFor(tools, ['the final look-and-feel bundle that shipped'],
      (p) => /published/i.test(p.text), [archive.id]);
    const text = await wholePage(tools, hit.pageId);
    return /is called (\w+)/.exec(text)![1]!;
  },

  // 9. What is the higher of the two measured throughput figures?
  async (tools) => {
    const hit = await pageFor(tools, ['how many requests in flight are worth it'],
      (p) => /items per second/i.test(p.text));
    const text = await wholePage(tools, hit.pageId);
    const numbers = [...text.matchAll(/([\d.]+) items per second/g)].map((m) => Number(m[1]));
    assert.equal(numbers.length, 2, `expected two figures, got ${numbers.join(', ')}`);
    return String(Math.max(...numbers));
  },

  // 10. What is the anchor of the section with the monthly claim deadline?
  async (tools) => {
    // Only the passage metadata carries this: the deep link is not in the text.
    const hit = await pageFor(tools, ['by when must reimbursement be submitted to make this month'],
      (p) => /before the 5th/i.test(p.text));
    return new URL(hit.url).hash.slice(1);
  },
];

test('MCP contract — fixture corpus and evaluation questions', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-audit-mcp-'));
  const model = fakeModel();
  const modelPort = await listen(model);
  const host = `http://127.0.0.1:${modelPort}`;
  const configFile = join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({
    sources: [
      { id: 'handbook', title: 'Employee handbook' },
      { id: 'runbook', title: 'Operations runbook' },
      { id: 'archive', title: 'Decommissioned wiki' },
      // Configured and deliberately never pushed to: question 1 hangs on it,
      // and so does the empty-source-versus-empty-answer distinction.
      { id: 'scratch', title: 'Not populated yet' },
    ],
    chat: { host, protocol: 'openai', model: 'chat', warmup: false },
    embed: { host, protocol: 'openai', model: 'embed' },
    dbPath: join(dir, 'audit.db'),
  }));
  const cfg = await loadConfig(configFile);
  const { app } = await createApp(cfg, 'write-token', 'read-token');
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  let sequence = 0;
  async function callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: 'Bearer read-token',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++sequence, method: 'tools/call', params: { name, arguments: args } }),
    });
    const raw = await res.text();
    const lines = raw.split('\n').filter((l) => l.startsWith('data:'));
    const body = lines.length ? JSON.parse(lines.at(-1)!.slice(5).trim()) : JSON.parse(raw);
    const result = body.result as
      | { structuredContent?: Record<string, unknown>; content?: { text: string }[]; isError?: boolean }
      | undefined;
    if (!result || result.isError) {
      throw new Error(`${name} failed: ${result?.content?.[0]?.text ?? JSON.stringify(body)}`);
    }
    return { ...result.structuredContent, __text: result.content?.[0]?.text ?? '' };
  }

  const tools: Tools = {
    search: async (args) => (await callTool('sitemind_search_passages', args)) as unknown as SearchResult,
    searchText: async (args) => String((await callTool('sitemind_search_passages', args)).__text),
    getPage: async (args) => (await callTool('sitemind_get_page', args)) as unknown as PageWindow,
    listSources: async () =>
      ((await callTool('sitemind_list_sources', {})).sources as { id: string; title: string; pages: number }[]),
  };
  try {
    const fixture = readFixture();
    const evaluation = readEvaluation();

    await t.test('The fixture corpus in docs/MCP.md uploads without a single failure', async () => {
      const bySource = new Map<string, Record<string, unknown>[]>();
      for (const { source, ...item } of fixture) {
        // `source` is how the fixture says where an item belongs; the real API
        // takes it from the URL path, so it must not be sent as a field.
        (bySource.get(source) ?? bySource.set(source, []).get(source)!).push(item);
      }
      assert.deepEqual([...bySource.keys()].sort(), ['archive', 'handbook', 'runbook']);
      for (const [source, items] of bySource) {
        const result = (await app.inject({
          method: 'POST', url: `/api/upload/${source}`,
          headers: { authorization: 'Bearer write-token' }, payload: items,
        })).json();
        assert.equal(result.failed, 0, `${source}: ${JSON.stringify(result)}`);
        assert.equal(result.new, items.length, `${source}: ${JSON.stringify(result)}`);
      }
    });

    await t.test('docs/mcp-evaluation.xml holds exactly ten question/answer pairs', () => {
      assert.equal(evaluation.length, 10, `${evaluation.length} pairs`);
      for (const { question, answer } of evaluation) {
        assert(question.length > 20, `question too short to be one: ${question}`);
        assert(answer.length > 0 && !answer.includes('\n'), `answer is not a single value: ${answer}`);
      }
      // The table in docs/MCP.md must carry the same answers, or the document
      // people read says something different from the file the harness grades.
      const doc = readFileSync(new URL('../docs/MCP.md', import.meta.url), 'utf8');
      for (const { answer } of evaluation) assert(doc.includes(`\`${answer}\``), `docs/MCP.md misses answer ${answer}`);
    });

    await t.test('The questions and the solvers have not drifted apart', () => {
      assert.equal(SOLVERS.length, evaluation.length, `${SOLVERS.length} solvers for ${evaluation.length} questions`);
    });

    for (const [index, solve] of SOLVERS.entries()) {
      const { question, answer } = evaluation[index]!;
      const short = question.length > 74 ? `${question.slice(0, 71)}...` : question;
      await t.test(`Q${index + 1} is answerable through the tools: ${short}`, async () => {
        const got = await solve(tools);
        assert.equal(got, answer, `expected "${answer}", the tools gave "${got}"`);
      });
    }
  } finally {
    await app.close();
    await close(model);
    rmSync(dir, { recursive: true, force: true });
  }
});

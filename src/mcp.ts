/**
 * The index as a set of tools for an AI client.
 *
 * This file knows no HTTP and no Fastify: it gets the store and the search
 * worker, and delivers an `McpServer`. That makes it testable without a running
 * app, and makes a move to a separate process later a matter of transport
 * rather than a rewrite.
 *
 * The three tool names carry the `sitemind_` prefix. An MCP client mounts every
 * server it is given into one flat namespace, and `search` and `get_page` are
 * what any other retrieval server would call its tools too; the model then has
 * two identically named tools and picks on a coin flip. The prefix is also what
 * the best-practices guide asks for (`{service}_{action}_{resource}`). It cost
 * nothing to do now — nothing outside this repo speaks to this server yet — and
 * it stops being free the moment someone has it in a config file.
 *
 * Three tools, and deliberately no fourth. There is no `ask`: the MCP client is
 * already a language model, and it wants the chunks, not the prose of our chat
 * model. Two models in a row boils the passages down to one paragraph and makes
 * our chat model a bottleneck inside someone else's agent. Retrieval is the
 * part an agent cannot rebuild itself; the answer is not.
 *
 * No `resources` and no `prompts`: there is no fixed list of documents to
 * address and no prompt template to hand out.
 *
 * The descriptions are in English. That is not an inconsistency but the
 * language boundary from CLAUDE.md: everything that goes over the wire is
 * English, because an MCP client reads that text and makes decisions on it.
 */
import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { AppConfig } from './config.js';
import type { Store } from './store.js';
import type { SearchWorker } from './search-worker-client.js';
import { search } from './search.js';
import { describeError } from './request.js';
import type { WorkQueue } from './work-queue.js';
import { canRead, canSee, effectiveFilter, visibleIds, withHelpSource } from './auth.js';

/** Upper bound on `limit`; more passages than this fit usefully into no window at all. */
const MAX_LIMIT = 25;
/**
 * Upper bound on `offset`.
 *
 * Retrieval is not a table scan: every extra rank costs candidates that have to
 * be fused, reweighted and joined back to their chunk rows. `search()` doubles
 * its candidate budget until it can fill the requested top-K, so a deep offset
 * silently turns one question into a much bigger query. Past a couple of
 * hundred ranks the passages have long stopped answering the question anyway —
 * a narrower query or a `sources` filter is the real fix, and the error says so.
 */
const MAX_OFFSET = 200;
/** Default and ceiling for `sitemind_get_page`. A page can be megabytes. */
const DEFAULT_PAGE_CHARS = 50_000;
const MAX_PAGE_CHARS = 200_000;

export interface McpDeps {
  cfg: AppConfig;
  store: Store;
  searchWorker: SearchWorker;
  /**
   * The same queue that `/api/search` uses. Without this one agent can occupy
   * all the answer slots and visitors get nothing any more.
   */
  questions: WorkQueue;
  /**
   * Aborts when the client hangs up. Without it a disconnected agent kept a
   * `questions` slot and a full vector scan running to completion, and that
   * queue is shared with the website's own questions.
   */
  signal?: AbortSignal;
  /**
   * The sources the caller may see; `null` (the default) is all. Every tool
   * answers as if the others did not exist: an invisible id is an unknown id,
   * an invisible page is a page that is not there, and the counts in an
   * empty-result explanation add up to the visible sources alone.
   */
  visible?: Set<string> | null;
}

/** ISO or `null`. `null` means "the source said nothing", never "old". */
function isoOrNull(ms: number | null): string | null {
  return ms !== null && Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Glues chunks together and takes the overlap out.
 *
 * `chunk.overlapChars` lets consecutive chunks share each other's tail and
 * head, so that an answer falling across a boundary is not cut in half. For
 * retrieval that is good; for "give me this page" it yields repeated sentences.
 * Per chunk we therefore cut away the longest prefix that is already the end of
 * the preceding one.
 *
 * Headings are added as markdown: they do not sit in `text` but in a field of
 * their own, and without that the page comes back as one block of paragraphs.
 *
 * That makes this a reconstruction and not an original — the source HTML is not
 * kept — and that is stated in the tool description as well.
 */
export function joinChunks(chunks: { heading?: string; text: string }[]): string {
  // Parts in an array, joined once. `out += …` followed by `out.endsWith(…)`
  // flattened the rope on every chunk and made this quadratic in the page:
  // 5000 chunks took 7-9 s on the main thread, reachable with the read-only
  // MCP token. The overlap is searched in the previous chunk's own text, which
  // is where it came from.
  const parts: string[] = [];
  let previousText = '';
  let previousHeading: string | null = null;
  for (const { heading, text } of chunks) {
    const currentHeading = heading || '';
    if (currentHeading && currentHeading !== previousHeading) {
      // The heading does not sit in `text` — the chunker keeps it separately.
      // Without this a page comes back as one block of paragraphs and there is
      // no telling where a section begins, exactly what an agent needs in order
      // to be able to cite.
      const path = currentHeading.split(' \u203a ');
      const marker = '#'.repeat(Math.min(path.length + 1, 6));
      parts.push(`${parts.length ? '\n\n' : ''}${marker} ${path[path.length - 1]}\n\n${text}`);
    } else if (!parts.length) {
      parts.push(text);
    } else {
      const overlap = longestOverlap(previousText, text);
      // If there is overlap, the chunks join up and there should be no blank
      // line between them: that would cut a paragraph that continued in two.
      parts.push(overlap > 0 ? text.slice(overlap) : `\n\n${text}`);
    }
    previousText = text;
    previousHeading = currentHeading;
  }
  return parts.join('').trim();
}

/**
 * The length of the longest suffix of `previous` that is also a prefix of
 * `next`, in time linear in their lengths (the KMP failure function).
 *
 * Trying every length with `endsWith` is quadratic per chunk on repetitive
 * text: 5000 chunks of one repeated sentence still took 1.5 s after the string
 * building was fixed, and a cap on the search length (tied to
 * `chunk.overlapChars`) only moved that to 0.6 s while missing real overlaps
 * as soon as the config changed after indexing. This takes 0.16 s for the same
 * 7 MB page on a Pi 5, and needs no cap.
 */
export function longestOverlap(previous: string, next: string): number {
  const n = Math.min(previous.length, next.length);
  if (n === 0) return 0;
  // Code units, like `endsWith` and `slice`: the overlap is cut with `slice`.
  const pattern = new Uint16Array(n);
  for (let i = 0; i < n; i++) pattern[i] = next.charCodeAt(i);
  const fail = new Int32Array(n);
  for (let i = 1, k = 0; i < n; i++) {
    while (k > 0 && pattern[i] !== pattern[k]) k = fail[k - 1]!;
    if (pattern[i] === pattern[k]) k++;
    fail[i] = k;
  }
  let k = 0;
  for (let i = previous.length - n; i < previous.length; i++) {
    const c = previous.charCodeAt(i);
    while (k > 0 && (k === n || c !== pattern[k])) k = fail[k - 1]!;
    if (k < n && c === pattern[k]) k++;
  }
  return k;
}

/** One place for "this went wrong, and this is what you can do about it". */
function toolError(message: string) {
  return { content: [{ type: 'text' as const, text: message }], isError: true };
}

const PASSAGE = z.object({
  pageId: z.number().int(),
  text: z.string(),
  title: z.string(),
  heading: z.string(),
  url: z.string(),
  source: z.string(),
  sourceTitle: z.string(),
  sourceUpdated: z.string().nullable(),
  /**
   * Kept rather than dropped, and now said out loud in the description as well.
   *
   * It is a Reciprocal Rank Fusion sum times the recency factor: roughly 0.035
   * for a top hit and never anywhere near 1. It is neither a similarity nor a
   * probability, and comparing it across two responses means nothing, because
   * RRF scores ranks and the ranks are relative to the candidate set of that
   * one query. Within one response it does carry information an agent cannot
   * get otherwise — the gap between rank 3 and rank 4 shows where the evidence
   * stops — and that is worth more than the risk of it being misread, now that
   * the risk is spelled out. What was actually wrong was that it sat only in
   * `structuredContent`, so a text-only client saw a different ranking signal
   * than a structured one; the text block now carries a `Score:` line as well.
   */
  score: z
    .number()
    .describe(
      'Relative rank-fusion score. Comparable only against the other passages in this same ' +
      'response; not a similarity, not a probability, and meaningless across responses.',
    ),
});

/**
 * The same four hints on all three tools, and all four set explicitly.
 *
 * `destructiveHint` and `openWorldHint` default to `true`, so leaving them out
 * announced the opposite of the truth: these tools only read, and they read one
 * closed SQLite index that was pushed here on purpose. Nothing is fetched from
 * the outside world at query time, which is exactly what `openWorldHint: false`
 * tells a client that decides on its own whether a call needs confirmation.
 */
const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/**
 * The schemas at module scope, not per request.
 *
 * `/mcp` builds a server per request (see `app.ts` for why that must stay), and
 * building five zod schemas every time was most of that cost: measured on a
 * Pi 5, 1.9 ms per server before and 0.7 ms after. Only the default in the
 * `limit` description depends on the config, so that one schema is built once
 * per config object and kept.
 */
const SEARCH_INPUTS = new WeakMap<AppConfig, ReturnType<typeof buildSearchInput>>();
function searchInput(cfg: AppConfig) {
  let schema = SEARCH_INPUTS.get(cfg);
  if (!schema) SEARCH_INPUTS.set(cfg, schema = buildSearchInput(cfg.search.topK));
  return schema;
}
function buildSearchInput(topK: number) {
  return z.object({
    query: z.string().describe('What you want to know, in the words you would ask a colleague.'),
    sources: z
      .array(z.string())
      .optional()
      .describe('Restrict to these source ids. Omit to search everything. Use sitemind_list_sources to see them.'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_LIMIT)
      .optional()
      .describe(`How many passages to return. Defaults to ${topK}, at most ${MAX_LIMIT}.`),
    offset: z
      .number()
      .int()
      .min(0)
      .max(MAX_OFFSET)
      .optional()
      .describe(
        `How many ranks to skip before the first returned passage. Defaults to 0, at most ${MAX_OFFSET}. ` +
        'Pass the `nextOffset` from the previous response to continue.',
      ),
  });
}

const SEARCH_OUTPUT = z.object({
  passages: z.array(PASSAGE),
  /** Which slice this is, echoed back so a response stands on its own. */
  offset: z.number().int().describe('The rank the first returned passage sits at, counting from 0.'),
  count: z.number().int().describe('How many passages are in this response.'),
  total: z
    .number()
    .int()
    .describe(
      'How many passages this query yielded. Exact when `hasMore` is false; a lower bound ' +
      'when it is true, because retrieval stops as soon as it has filled the page asked for. ' +
      'It is never the number of chunks in the index — scored retrieval has no such total.',
    ),
  hasMore: z.boolean().describe('Is there at least one more passage after this slice?'),
  nextOffset: z
    .number()
    .int()
    .nullable()
    .describe('The `offset` for the next page, or null when this was the last one.'),
});

const PAGE_INPUT = z.object({
  pageId: z.number().int().describe('From a search result. Opaque, and valid for this index only.'),
  maxChars: z
    .number()
    .int()
    .min(500)
    .max(MAX_PAGE_CHARS)
    .optional()
    .describe(`How many characters to return in this window. Defaults to ${DEFAULT_PAGE_CHARS}, at most ${MAX_PAGE_CHARS}.`),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Character to start the window at. Defaults to 0. Pass the previous `nextOffset` to read on.'),
});

const PAGE_OUTPUT = z.object({
  pageId: z.number().int(),
  title: z.string(),
  url: z.string(),
  source: z.string(),
  sourceTitle: z.string(),
  sourceUpdated: z.string().nullable(),
  text: z.string(),
  offset: z.number().int().describe('Character the returned window starts at.'),
  count: z.number().int().describe('Length of the returned window, in characters.'),
  totalChars: z.number().int().describe('Length of the whole reassembled page, in characters.'),
  truncated: z.boolean().describe('Is there more text after this window?'),
  nextOffset: z
    .number()
    .int()
    .nullable()
    .describe('`offset` for the next window, or null when this window reached the end.'),
});

const LIST_OUTPUT = z.object({
  sources: z.array(z.object({ id: z.string(), title: z.string(), pages: z.number().int() })),
});

export function createMcpServer({ cfg, store, searchWorker, questions, signal, visible = null }: McpDeps): McpServer {
  const server = new McpServer({ name: 'sitemind', version: '1.0.0' });
  /** `stats().sources`, narrowed to what the caller may see. */
  const visibleStats = () => store.stats().sources.filter((s) => canSee(visible, s.id));

  server.registerTool(
    'sitemind_search_passages',
    {
      title: 'Search the index',
      description:
        'Find passages that answer a question. Hybrid retrieval: keyword matching and ' +
        'vector similarity are fused, then weighted by how recently the source changed. ' +
        'Each passage carries the page it came from, a deep link to the heading it sits ' +
        'under, the source it belongs to, and when that source last changed. ' +
        'This returns evidence, not an answer — write the answer yourself from these passages. ' +
        'Paging is by rank, not by cursor: `offset` skips that many ranks of the same scored ' +
        'list, so offset 25 with limit 25 gives ranks 26-50 of this query and nothing else. ' +
        'The whole list is rebuilt and rescored on every call, so a page is a slice of a fresh ' +
        'ranking rather than a fixed position in a stable result set; if the index changed in ' +
        'between, the slices can overlap or skip. Relevance falls off fast, so a second page ' +
        'is usually worth less than a better query or a `sources` filter.',
      inputSchema: searchInput(cfg),
      outputSchema: SEARCH_OUTPUT,
      annotations: READ_ONLY,
    },
    async ({ query, sources, limit, offset }) => {
      const question = query.trim();
      if (!question) return toolError('The "query" argument is empty; give the question you want passages for.');

      // Reject unknown source ids by name, with the list included. Silently
      // ignoring them would give an empty result that cannot be told apart from
      // "there is nothing about this in the index".
      let requested: Set<string> | null = null;
      if (sources?.length) {
        const known = new Set(visibleIds(cfg.sources, visible));
        const unknown = sources.filter((id) => !known.has(id));
        if (unknown.length) {
          return toolError(
            `Unknown source id(s): ${unknown.join(', ')}. Known ids: ${[...known].join(', ')}.`,
          );
        }
        requested = new Set(sources);
      }
      // Nothing requested means everything the caller may see — never `null`
      // for a caller who cannot see every source.
      const filter = effectiveFilter(requested, visible);
      // The built-in help is searched whatever was asked for. Only for the
      // query: the empty-result explanation below reasons about the
      // configured sources, which the help is not one of.
      const searchFilter = withHelpSource(filter, cfg.help);

      const pageSize = Math.min(limit ?? cfg.search.topK, MAX_LIMIT);
      const from = offset ?? 0;
      // One rank deeper than the page asked for. That extra rank is the whole
      // answer to "was I cut off?": if it comes back, there is a rank 26, and
      // `hasMore` can say so without a second query and without pretending to
      // know a total that scored retrieval does not have.
      const depth = from + pageSize + 1;

      // The source filter goes into the search query; filtering afterwards would
      // let `LIMIT` apply to the unfiltered list. `null` is everything and is
      // something different from an empty set.
      const searchCfg = { ...cfg, search: { ...cfg.search, topK: depth } };
      let hits;
      try {
        hits = await questions.run(() => search(question, searchCfg, searchWorker, searchFilter, signal), signal);
      } catch (err) {
        // Through the same filter as the HTTP routes. A raw message names
        // paths, table names and sometimes a piece of a query, and this tool
        // answers whoever holds the read token.
        return toolError(describeError(err).message);
      }

      const passages = hits.slice(from, from + pageSize).map((hit) => ({
        pageId: hit.pageId ?? 0,
        text: hit.text,
        title: hit.pageTitle,
        heading: hit.heading,
        url: hit.anchorUrl,
        source: hit.source,
        sourceTitle: hit.sourceTitle,
        sourceUpdated: isoOrNull(hit.sourceUpdated),
        score: hit.score,
      }));
      const hasMore = hits.length > from + pageSize;
      const result = {
        passages,
        offset: from,
        count: passages.length,
        total: hits.length,
        hasMore,
        nextOffset: hasMore ? from + pageSize : null,
      };

      // As plain text as well: a client that only reads text blocks must not be
      // left empty-handed. Rank numbers are absolute, so `[26]` in a second page
      // is the 26th-best passage and not the first one all over again — and the
      // score rides along, so the text block ranks the same as the structured
      // one instead of quietly losing the only signal about how steep the
      // relevance drop is.
      const body = passages
        .map((p, i) => {
          const heading = [p.title, p.heading].filter(Boolean).join(' > ');
          return `[${from + i + 1}] ${heading}\nSource: ${p.sourceTitle} (${p.source})\n` +
            `Last edited: ${p.sourceUpdated ?? 'unknown'}\nURL: ${p.url}\npageId: ${p.pageId}\n` +
            `Score: ${p.score.toFixed(5)} (relative to this response only)\n\n${p.text}`;
        })
        .join('\n\n---\n\n');
      const footer = hasMore
        ? `\n\n---\n\n[ranks ${from + 1}-${from + passages.length} of at least ${hits.length}; ` +
          `call again with offset=${result.nextOffset} for the next ${pageSize}]`
        : `\n\n---\n\n[ranks ${from + 1}-${from + passages.length} of ${hits.length}; that is all of them]`;
      const text = passages.length ? body + footer : emptySearchText(from, hits.length, filter);

      return { content: [{ type: 'text', text }], structuredContent: result };
    },
  );

  /**
   * Zero passages has four causes and an agent has to be able to tell them
   * apart. "No passages matched." covered all four, which is the very ambiguity
   * the unknown-source-id branch above refuses to accept: an empty source and
   * an empty answer looked identical, so an agent could not tell "nothing was
   * ever pushed here" from "this index has nothing to say about it" and would
   * report the second when the first was true. Page counts come from `stats()`,
   * which is cached and lists configured sources including the empty ones.
   */
  function emptySearchText(from: number, total: number, filter: Set<string> | null): string {
    if (from > 0) {
      return `No passages at offset ${from}: this query yielded ${total} passage(s) in total, ` +
        `so the last usable offset is ${Math.max(0, total - 1)}.`;
    }
    const sources = visibleStats();
    const stats = { sources, pages: sources.reduce((n, s) => n + s.pages, 0) };
    if (stats.pages === 0) {
      return 'The index is empty: no source has any pages yet, so there is nothing to search. ' +
        'This is not a failed query — content has to be pushed to POST /api/upload/<source> first.';
    }
    if (filter && filter.size < sources.length) {
      const chosen = stats.sources.filter((s) => filter.has(s.id));
      const pages = chosen.reduce((n, s) => n + s.pages, 0);
      if (pages === 0) {
        return `No passages matched, because the source(s) you filtered on hold no pages at all: ` +
          `${chosen.map((s) => `${s.id} (0 pages)`).join(', ')}. The index itself has ${stats.pages} page(s) ` +
          'in other sources — drop the sources filter to search those.';
      }
      return `No passages matched this query within ${chosen.map((s) => `${s.id} (${s.pages} pages)`).join(', ')}. ` +
        'Those sources do hold content, so this is an answer and not an empty index: rephrase, or widen the filter.';
    }
    return `No passages matched this query. The index holds ${stats.pages} page(s) in ` +
      `${stats.sources.filter((s) => s.pages > 0).length} non-empty source(s), so this is an answer ` +
      'and not an empty index: try other wording, or sitemind_list_sources to see what is in here.';
  }

  server.registerTool(
    'sitemind_get_page',
    {
      title: 'Read one page',
      description:
        'Read a whole page after search pointed you at it. Pass the pageId from a search result. ' +
        'Long pages come back in windows: `offset` and `maxChars` cut out a character range, and ' +
        'the response says how long the whole page is (`totalChars`) and where the next window ' +
        'starts (`nextOffset`), so nothing is out of reach and you can tell up front how much is ' +
        'left. The offsets are into the reassembled text, which is stable for an unchanged page. ' +
        'Two caveats worth knowing. This is the indexed text, not the source file: the original ' +
        'HTML is not kept, so tables come back as markdown and navigation is gone. And it is ' +
        'reassembled from overlapping chunks with the overlap removed, so it is a faithful ' +
        'reconstruction rather than a byte-for-byte original. Call this only when a passage is ' +
        'clearly the right page but you need more of it than the passage carries.',
      inputSchema: PAGE_INPUT,
      outputSchema: PAGE_OUTPUT,
      annotations: READ_ONLY,
    },
    async ({ pageId, maxChars, offset }) => {
      const found = store.pageWithChunks(pageId);
      // A page of a source the caller may not see is not there, with the very
      // same message: a different one would confirm that the id exists.
      const page = found && canRead(visible, found.source, cfg.help) ? found : null;
      if (!page) {
        return toolError(
          `No page with id ${pageId}. It may have been removed since your search; run sitemind_search_passages again.`,
        );
      }
      const charLimit = Math.min(maxChars ?? DEFAULT_PAGE_CHARS, MAX_PAGE_CHARS);
      const full = joinChunks(page.chunks);
      // Clamp rather than reject: an agent that walked past the end with a
      // `nextOffset` of its own gets the length back and can see by how much,
      // which is more useful than an error that makes it guess.
      const start = Math.min(Math.max(offset ?? 0, 0), full.length);
      const slice = full.slice(start, start + charLimit);
      const end = start + slice.length;
      const truncated = end < full.length;
      const output = {
        pageId: page.pageId,
        title: page.title,
        url: page.url,
        source: page.source,
        sourceTitle: page.sourceTitle,
        sourceUpdated: isoOrNull(page.sourceUpdated),
        text: slice,
        offset: start,
        count: slice.length,
        totalChars: full.length,
        truncated,
        nextOffset: truncated ? end : null,
      };
      // The size goes in the text block too, and unconditionally: the old tail
      // only appeared when the page was cut off, so a client reading text alone
      // could not tell a short page from a window it had already exhausted.
      const tail = truncated
        ? `\n\n[characters ${start}-${end} of ${full.length}; call again with offset=${end} for the next ${charLimit}]`
        : `\n\n[characters ${start}-${end} of ${full.length}; end of page]`;
      return {
        content: [{ type: 'text', text: `${output.title}\n${output.url}\n\n${output.text}${tail}` }],
        structuredContent: output,
      };
    },
  );

  server.registerTool(
    'sitemind_list_sources',
    {
      title: 'List the sources',
      description:
        'Every configured source, including ones that are still empty. Call this once if you plan ' +
        'to use the sources filter on sitemind_search_passages; the list is stable for the lifetime ' +
        'of the server. A source with `pages: 0` is configured but has had nothing pushed to it yet, ' +
        'so filtering on it can only ever come back empty. Not paginated: the list is the ' +
        'configuration file, a handful of entries, and it is returned whole.',
      outputSchema: LIST_OUTPUT,
      annotations: READ_ONLY,
    },
    async () => {
      // From `stats()`, which is cached. Deliberately not `detailedStats()`:
      // that is a scan over all chunks, and an agent only needs what it can
      // filter on.
      const sources = visibleStats();
      const text = sources.length
        ? sources.map((s) => `${s.id} — ${s.title} (${s.pages} pages)`).join('\n')
        : 'No sources are configured.';
      return { content: [{ type: 'text', text }], structuredContent: { sources } };
    },
  );

  return server;
}

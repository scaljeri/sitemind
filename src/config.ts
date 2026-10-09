import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

/**
 * The id of the built-in help source: SiteMind's own documentation, shipped in
 * `help/*.md` and indexed by the app itself at startup (see `src/help.ts`).
 * Reserved, so a configured source cannot take it: the two would share their
 * pages, and the startup indexing would delete whatever was uploaded there
 * that is not one of the shipped files.
 *
 * Here and not in `help.ts`: `readSources` needs it, and this module must not
 * pull the ingest path in along with it.
 */
export const HELP_SOURCE_ID = 'sitemind-help';
/** The label on a citation that comes from the help source. */
export const HELP_SOURCE_TITLE = 'SiteMind help';

/**
 * A declared source. That is all it is: the app no longer fetches anything
 * itself, it receives. What ends up in a source is decided by the script that
 * uploads to `POST /api/upload/:source` — an export from Jira, from Confluence,
 * or from wherever else.
 *
 * That is the reason `url`, `path`, `scope`, `maxPages`, `include` and
 * `exclude` are no longer here: those are instructions for whoever fetches, and
 * that lives outside the app.
 */
export interface Source {
  /**
   * The identity of this source, chosen by you and not derived. It ends up
   * under `pages.source`, `pruneSourcesExcept` works on it, and it appears in
   * `?sources=` of a shared link.
   *
   * Explicit, because a derived key has already wiped a complete index once:
   * it was `file://` plus the absolute path, so the same config in a container
   * (working directory `/app`) gave a different key and the first run cleaned
   * up everything it did not see again — silently, because from the inside that
   * looks exactly like a source you removed from the config yourself.
   *
   * That also makes it **permanent**: change it and the content underneath is
   * orphaned, and the next start cleans it up. There is deliberately no rename
   * helper — a path that is rarely exercised is a path that is rarely correct.
   *
   * Limited to letters, digits, `.`, `_` and `-`: it goes into the query string
   * unencoded.
   */
  id: string;
  /**
   * The label in the source picker of the UI and on the citations under an
   * answer. Required: there is nothing left to fall back on now that the app no
   * longer crawls and therefore no longer "sees" a page title.
   */
  title: string;
  /**
   * Who may see this source: a user sees it when they hold at least one of
   * these roles. Absent means everyone, anonymous visitors included. Never
   * an empty array: "nobody" is not a useful source, and an empty list that
   * silently meant "everyone" would be the most expensive typo in the file.
   *
   * Only meaningful with `auth.provider` other than `none`; with `none`,
   * `loadConfig` refuses it, because "HR only" would otherwise be public.
   */
  roles?: string[];
}

/**
 * How visitors prove who they are. See `docs/AUTH.md`.
 *
 * - `none`: nobody logs in; every source is public. Today's behaviour and the
 *   default when `auth` is absent.
 * - `keycloak`: OIDC against a Keycloak realm — a browser login with a
 *   session cookie, and Bearer tokens for the API and MCP.
 * - `builtin`: SiteMind's own user store. Not built yet, but selectable so
 *   the name is reserved; choosing it fails at startup rather than running
 *   open.
 */
export type AuthProvider = 'none' | 'keycloak' | 'builtin';

export interface KeycloakConfig {
  /** The realm's issuer, exactly as it appears in `iss`: `https://kc.example/realms/acme`. */
  issuer: string;
  /** The confidential client SiteMind logs browsers in with. */
  clientId: string;
  /**
   * The audience an API or MCP token has to carry in `aud` when it was not
   * issued to `clientId` itself. Empty means `clientId`.
   */
  audience: string;
  /**
   * Where the roles sit in the access token, as a dotted path:
   * `realm_access.roles` (realm roles) or `resource_access.<client>.roles`.
   */
  rolesClaim: string;
  /**
   * SiteMind's own external base URL (`https://ask.example.com`). The
   * redirect URI, the post-logout URI, the cookie's `Secure` flag and the MCP
   * resource identifier all come from it, so it is required: deriving it
   * from a `Host` header gets every one of those wrong behind a proxy.
   */
  publicUrl: string;
  /**
   * Where SiteMind itself reaches the realm, when that differs from the
   * issuer the browser sees — in docker compose the browser uses
   * `localhost:8080` and the container `keycloak:8080`. Empty means the
   * issuer. The discovery document is fetched from here; its `issuer` must
   * still equal `issuer`.
   */
  backchannelUrl: string;
}

export interface AuthConfig {
  provider: AuthProvider;
  /** Present exactly when `provider` is `keycloak`. */
  keycloak: KeycloakConfig | null;
}

/** What every model endpoint has in common. */
interface Endpoint {
  host: string;
  /**
   * Empty = discover it at startup. If there are several, the first one wins —
   * with the choice and the list in the terminal, because a wrongly guessed
   * embed model yields vectors that mean nothing.
   */
  model: string;
  /** `auto` (discover), `ollama` (its own API) or `openai` (vLLM and relatives). */
  protocol: string;
  /**
   * How long Ollama keeps the model in memory after a request. A string must be
   * a Go duration (`10m`, `30s`); numbers are seconds, and `-1` (without
   * quotes) means unlimited. Ignored for `openai` — there the model is always
   * loaded.
   */
  keepAlive: string | number;
}

export interface ChatEndpoint extends Endpoint {
  temperature: number;
  /**
   * The context window. For Ollama we send this along as `num_ctx`; for an
   * OpenAI-compatible server it is fixed at startup (`--max-model-len`) and
   * this value is therefore an *assumption about that server*, which only
   * bounds the prompt budget. Keep it in sync, otherwise you over- or
   * underestimate it.
   */
  numCtx: number;
  /** How long to wait for the model server at startup. */
  startupTimeoutMs: number;
  /** Load the model at startup already. */
  warmup: boolean;
  /**
   * Upper bound on the length of a single answer. Without this bound a model
   * that gives no end signal keeps generating until the context window is full
   * — for minutes, with a model slot occupied.
   */
  maxTokens: number;
  /**
   * Fold the system text into the first user turn instead of sending it as its
   * own message. Needed for chat templates that do not know a system role (the
   * Gemma family); if this is off, it is still switched on automatically after
   * one HTTP 400.
   */
  foldSystemPrompt: boolean;
  /**
   * How long an answer may take to its first token: model load, queueing and
   * prompt evaluation. Separate from the 120 s per-request deadline because a
   * long prompt on a CPU easily takes longer, and Ollama sends no headers
   * before the first token. After the first token the idle limit applies.
   */
  firstTokenTimeoutMs: number;
  /**
   * Ollama only: when a question comes in, start loading the chat model while
   * the search runs, so a model that was unloaded after `keepAlive` is not
   * loaded only after retrieval. Errors are ignored.
   */
  preload: boolean;
}

export type EmbedEndpoint = Endpoint;

export interface AppConfig {
  title: string;
  subtitle: string;
  /**
   * The sources that content may fall under. Declarations only: the app no
   * longer fetches anything, so it does not say where the content comes from.
   * Pushing is only possible to an id that is listed here.
   */
  sources: Source[];
  /** The model that writes answers. May live on a remote GPU machine. */
  chat: ChatEndpoint;
  /**
   * The model that makes vectors — while indexing and again for every question,
   * because the question has to end up in the same vector space as the chunks.
   * `null` means: no vectors, keyword search only. That is a valid choice (an
   * image with a baked-in index and only a chat model), but it costs you
   * exactly the semantic search, so the app says so out loud.
   */
  embed: EmbedEndpoint | null;
  chunk: {
    targetChars: number; overlapChars: number; minChars: number;
    /**
     * Remove a `<header>`, `<aside>` or `[role="banner"]` that sits at the top
     * level of an html body, outside any `<article>`/`<main>` of its own. On by
     * default: a scraped page pushed as-is carries its site's banner and
     * related-links list exactly there, and those chunks crowd out real
     * answers. Off for an export whose top-level header or aside is content —
     * an intro or a tip — and whose producer strips site furniture itself.
     */
    stripTopLevelChrome: boolean;
  };
  search: {
    candidates: number;
    /**
     * Upper bound for cached vector matrices; 0 disables caching. A ceiling,
     * not a reservation: the cache fills lazily per page and stops here, so
     * a value above what the index needs costs nothing. `SITEMIND_VECTOR_CACHE_MIB`
     * overrides it per host, which is where it belongs — the same index runs
     * on a laptop and on a server with room to keep all of it resident.
     */
    vectorCacheMiB: number;
    topK: number;
    minScore: number;
    /** Lower bound for cosine, before RRF. Tune it with your own evaluation questions. */
    minVectorScore: number;
    /**
     * How heavily the age of a page weighs, as a factor on the RRF score:
     * `1 + boost` for something from now, `1` at the half-life, `1 - boost`
     * for something much older. `0` turns it off.
     *
     * The midpoint is deliberately at 1, so that a page without a date — every
     * crawled page — is neutral. A factor that can only go up would let every
     * dated item beat every undated page purely because it carries a date.
     *
     * Two separate fields and not a nested object: `mergeSection` is shallow
     * and `checkTypes` looks at primitives, so a nested object would come in
     * unchecked — exactly the silence the rest of this file protects against.
     */
    recencyBoost: number;
    /** After how many days the weighting comes out at 1; see `recencyBoost`. */
    recencyHalfLifeDays: number;
  };
  server: {
    port: number;
    host: string;
    /**
     * How large the whole upload request may be, in bytes.
     *
     * Fastify allows 1 MB by default, and that is too little for a long
     * Confluence page — it got a bare `Payload Too Large` back. Configurable
     * because the limit depends on your content and not on the app. For an
     * array too, this limit applies to the whole request.
     */
    maxUploadBytes: number;
    questionConcurrency: number;
    uploadConcurrency: number;
    uploadItemConcurrency: number;
    embedConcurrency: number;
    embedBatchSize: number;
    embedBatchBytes: number;
    maxQueuedRequests: number;
  };
  answerLanguage: string;
  dbPath: string;
  auth: AuthConfig;
  /**
   * Index the shipped help (`help/*.md`) as the hidden, always-searched source
   * `sitemind-help`. `false` leaves it out, and the next startup removes its
   * pages — the same rule as a source taken out of `sources[]`.
   */
  help: boolean;
}

/**
 * The environment variables were called `AI_SITE_*` before the project became
 * SiteMind. Silently ignoring the old name is the worst of three evils: whoever
 * sets `AI_SITE_INSECURE_TLS=1` and sees nothing happen thinks the flag works.
 * Silently accepting it is just as wrong — then the old name lives on forever.
 * So: one clear error that names the new name.
 */
export function readEnv(name: string): string | undefined {
  const current = process.env[`SITEMIND_${name}`];
  if (current !== undefined) return current;
  if (process.env[`AI_SITE_${name}`] !== undefined) {
    throw new Error(
      `AI_SITE_${name} no longer exists — since the rename the variable is called SITEMIND_${name}.`,
    );
  }
  return undefined;
}

const DEFAULTS: Omit<AppConfig, 'sources' | 'embed' | 'auth' | 'help'> & { embed: EmbedEndpoint } = {
  title: 'SiteMind',
  subtitle: 'Your site thinks along with you',
  chat: {
    host: 'http://127.0.0.1:11434',
    model: '',
    protocol: 'auto',
    temperature: 0.2,
    numCtx: 8192,
    startupTimeoutMs: 30_000,
    keepAlive: '10m',
    warmup: true,
    maxTokens: 1500,
    foldSystemPrompt: false,
    firstTokenTimeoutMs: 600_000,
    preload: true,
  },
  embed: {
    host: 'http://127.0.0.1:11434',
    model: 'bge-m3',
    protocol: 'auto',
    keepAlive: '10m',
  },
  chunk: { targetChars: 1400, overlapChars: 200, minChars: 120, stripTopLevelChrome: true },
  // The recency values were 0.15 and 180, reasoned but not measured. Measured
  // on 2026-09-29 (17 dated and undated chunks, 10 questions, bge-m3): RRF
  // scores near the top differ by ~1.6 % per rank, so ±15 % outweighed about
  // twenty ranks — a fresh party announcement reached top-3 for 3 of 9
  // unrelated questions, and the right page was first for 4 of 10 (6 of 10
  // with no weighting, 9 of 10 at 0.05/365). 0.05 still puts the newer of two
  // equally relevant versions first. Set `recencyBoost` to 0 to turn the
  // weighting off and get exactly the old ordering back.
  search: { vectorCacheMiB: 512, candidates: 60, topK: 8, minScore: 0, minVectorScore: 0.35, recencyBoost: 0.05, recencyHalfLifeDays: 365 },
  server: { port: 4173, host: '127.0.0.1', maxUploadBytes: 8 * 1024 * 1024,
    questionConcurrency: 2, uploadConcurrency: 4, uploadItemConcurrency: 24,
    embedConcurrency: 2, embedBatchSize: 32, embedBatchBytes: 131072, maxQueuedRequests: 16 },
  answerLanguage: 'auto',
  dbPath: 'data/index.db',
};

/** See `Source.id`: it ends up in a query string, so no free text. */
const ID_PATTERN = /^[A-Za-z0-9._-]+$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** OLLAMA_HOST may be "host:port"; our fetch needs a full URL. */
export function normalizeHost(value: string): string {
  const trimmed = value.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

/**
 * Shallow merge per section. Always returns a copy — otherwise a later change
 * (such as the OLLAMA_HOST override) would pollute the module-global DEFAULTS
 * object.
 *
 * Unknown keys are now an error instead of silence. `"timeoutms": 1` loaded
 * without a single word with the default of 20 seconds in it, and `"ollma"`
 * at the top level disappeared entirely — you then think you have configured
 * something while nothing happens, and that is indistinguishable from a bug.
 */
export function mergeSection<T extends object>(base: T, override: unknown, where: string, source: string): T {
  if (!isRecord(override)) {
    if (override !== undefined) {
      throw new Error(`${where} in ${source} must be an object (got: ${JSON.stringify(override)}).`);
    }
    return { ...base };
  }
  // `Object.hasOwn`, not `in`: `in` walks the prototype, so `"toString"`,
  // `"constructor"` and `"__proto__"` counted as known keys and loaded without
  // a word.
  const unknown = Object.keys(override).filter((k) => !Object.hasOwn(base, k));
  if (unknown.length) {
    throw new Error(
      `Unknown key${unknown.length > 1 ? 's' : ''} ${unknown.map((k) => `"${where}.${k}"`).join(', ')} ` +
        `in ${source}. Known are: ${Object.keys(base).join(', ')}.`,
    );
  }
  const merged = { ...base, ...override } as T;
  checkTypes(base, merged, where, source);
  return merged;
}

/**
 * Every field must keep the type of its default value, and numbers must be
 * usable. Without this check `concurrency: "four"` ended up as NaN in
 * `Array.from({ length: NaN })`: zero workers, zero pages, and a diagnosis that
 * sent you to the network for a typo in the config.
 */
/**
 * Fields where zero has no meaning but does quietly take effect:
 * `concurrency: 0` gave zero workers and therefore zero pages, `topK: 0` never
 * gave any sources, and `targetChars: 0` made the chunking fail on a
 * `RangeError`. Zero is meaningful elsewhere (`minScore`, `requestDelayMs`,
 * `maxAgeHours`), so this is a list and not a general rule.
 */
const AT_LEAST_ONE = new Set([
  'search.recencyHalfLifeDays',
  'chunk.targetChars',
  'chunk.minChars',
  'search.candidates',
  'search.topK',
  'chat.numCtx',
  'chat.startupTimeoutMs',
  'chat.maxTokens',
  'chat.firstTokenTimeoutMs',
  'server.port',
  'server.maxUploadBytes',
  'server.questionConcurrency',
  'server.uploadConcurrency',
  'server.uploadItemConcurrency',
  'server.embedConcurrency',
  'server.embedBatchSize',
  'server.embedBatchBytes',
]);

export function checkTypes<T extends object>(base: T, merged: T, where: string, source: string): void {
  for (const key of Object.keys(base) as (keyof T & string)[]) {
    const defaultValue = base[key];
    const value = merged[key];
    const path = `${where}.${key}`;

    if (typeof defaultValue === 'boolean' && typeof value !== 'boolean') {
      throw new Error(`${path} in ${source} must be true or false (got: ${JSON.stringify(value)}).`);
    }
    if (typeof defaultValue === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new Error(
          `${path} in ${source} must be a number of 0 or higher (got: ${JSON.stringify(value)}).`,
        );
      }
      if (AT_LEAST_ONE.has(path) && value < 1) {
        throw new Error(
          `${path} in ${source} must be at least 1 (got: ${JSON.stringify(value)}); ` +
            'with 0 the app does nothing and does not report that.',
        );
      }
      if ((path.startsWith('server.') || ['chat.numCtx', 'chat.maxTokens', 'search.topK', 'search.candidates'].includes(path)) && !Number.isInteger(value)) {
        throw new Error(`${path} must be a whole number.`);
      }
      if (['search.minVectorScore', 'search.recencyBoost'].includes(path) && value > 1) {
        throw new Error(`${path} must lie between 0 and 1.`);
      }
    }
    // Strings with a free form (host, keepAlive) are checked elsewhere; here
    // only that the type does not flip. The number exception exists for
    // `keepAlive: string | number` and applied by accident to every text field:
    // `"model": 3` got through that way and only blew up in `provider.ts` on
    // `.trim()` — a TypeError, so no ModelError, so no proper message.
    const mayBeNumber = path.endsWith('.keepAlive');
    if (typeof defaultValue === 'string' && typeof value !== 'string' && !(mayBeNumber && typeof value === 'number')) {
      throw new Error(`${path} in ${source} must be text (got: ${JSON.stringify(value)}).`);
    }
  }
}

/**
 * The `sources[]` array from the config, checked field by field.
 *
 * Every line here covers a case that went wrong silently: a bare URL string
 * from the time the app still crawled, an id with characters the query string
 * cannot bear, two sources with the same id (they then share their pages, their
 * label and their cleanup, and that is invisible in the index), a missing title
 * that makes the source picker show the bare id, and the six fields that moved
 * away along with the crawling.
 */
export function readSources(sourcesRaw: readonly unknown[]): Source[] {
  const KNOWN_KEYS = ['id', 'title', 'roles'];
  const seenIds = new Map<string, number>();
  return sourcesRaw.map((entry, i): Source => {
    if (!isRecord(entry)) {
      throw new Error(
        `sources[${i}] must be an object with "id" and "title"` +
          `${typeof entry === 'string' ? ' — a bare URL string cannot carry an "id", and the app no longer crawls itself' : ''}.`,
      );
    }
    const obj = entry;

    if (typeof obj.id !== 'string' || !obj.id.trim()) {
      throw new Error(
        `sources[${i}] has no "id". Pick one yourself (for example "handbook"); ` +
          `it is the identity of this source in the index, in shared links, and in the URL ` +
          `you push to (POST /api/upload/<id>).`,
      );
    }
    const id = obj.id.trim();
    if (!ID_PATTERN.test(id)) {
      throw new Error(
        `sources[${i}].id may only contain letters, digits, "." , "_" and "-" ` +
          `(got: ${JSON.stringify(obj.id)}). It goes into the query string unencoded.`,
      );
    }
    // Two sources with the same id share their pages, their label and their
    // cleanup — and that is invisible in the index.
    const previous = seenIds.get(id);
    if (previous !== undefined) {
      throw new Error(
        `sources[${i}].id "${id}" is already used by sources[${previous}]; an id should be unique.`,
      );
    }
    seenIds.set(id, i);
    // Reserved for the built-in help. Sharing it would put uploaded pages and
    // the shipped help under one id, and the startup indexing removes every
    // page of that source that is not a shipped file.
    if (id === HELP_SOURCE_ID) {
      throw new Error(
        `sources[${i}].id "${id}" is reserved for SiteMind's built-in help; choose another id. ` +
          `The help itself is switched with the top-level "help" key.`,
      );
    }

    // Required, unlike before. There is nothing left to fall back on: the app
    // no longer crawls and therefore never sees a page title that could serve
    // as a label. Without this requirement the source picker would show the
    // bare id.
    if (typeof obj.title !== 'string' || !obj.title.trim()) {
      throw new Error(
        `sources[${i}].title is missing or empty. It is required: it appears in the source picker ` +
          `and on every citation under an answer, and there is nothing to fall back on.`,
      );
    }

    // These fields are listed here by name, because they say something about
    // fetching — and the app does not do that. "Unknown key" would send you
    // looking for a typo that is not there.
    const moved = ['url', 'path', 'scope', 'maxPages', 'include', 'exclude'].filter(
      (k) => k in obj,
    );
    if (moved.length) {
      throw new Error(
        `sources[${i}] has ${moved.map((k) => `"${k}"`).join(', ')}. Those no longer belong in the ` +
          `app config: the app no longer fetches anything itself. Put them in the invocation of the ` +
          `script that uploads to this source.`,
      );
    }
    const unknown = Object.keys(obj).filter((k) => !KNOWN_KEYS.includes(k));
    if (unknown.length) {
      throw new Error(
        `sources[${i}] has unknown key(s) ${unknown.map((k) => `"${k}"`).join(', ')}. ` +
          `Known are: ${KNOWN_KEYS.join(', ')}.`,
      );
    }

    const roles = readRoles(obj.roles, i);
    return roles ? { id, title: obj.title.trim(), roles } : { id, title: obj.title.trim() };
  });
}

/**
 * `sources[i].roles`: absent, or a non-empty list of non-empty names.
 *
 * An empty list is refused rather than read as "everyone": a source somebody
 * meant to restrict and emptied by accident would otherwise go public without
 * a word. Leave the key out to mean everyone.
 */
function readRoles(raw: unknown, i: number): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(
      `sources[${i}].roles must be a non-empty list of role names (got: ${JSON.stringify(raw)}). ` +
        'Leave the key out to make the source visible to everyone.',
    );
  }
  const roles = raw.map((r) => (typeof r === 'string' ? r.trim() : ''));
  const bad = raw.filter((_r, j) => !roles[j]);
  if (bad.length) {
    throw new Error(
      `sources[${i}].roles may only hold non-empty text (got: ${JSON.stringify(raw)}).`,
    );
  }
  return [...new Set(roles)];
}

const KEYCLOAK_DEFAULTS: KeycloakConfig = {
  issuer: '',
  clientId: '',
  audience: '',
  rolesClaim: 'realm_access.roles',
  publicUrl: '',
  backchannelUrl: '',
};

/** An absolute http(s) URL without a trailing slash, or an error naming `where`. */
function readHttpUrl(value: string, where: string, source: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error(`${where} in ${source} must be an absolute http(s) URL (got: ${JSON.stringify(value)}).`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${where} in ${source} must be an absolute http(s) URL (got: ${JSON.stringify(value)}).`);
  }
  if (url.search || url.hash) {
    throw new Error(`${where} in ${source} must not carry a query string or a fragment (got: ${JSON.stringify(value)}).`);
  }
  return url.href.replace(/\/+$/, '');
}

/**
 * The `auth` section, plus the one rule that crosses into `sources[]`.
 *
 * Fails closed in both directions that matter: `builtin` is refused rather
 * than run open, and a source with `roles` under provider `none` is refused
 * rather than published — "HR only" must never quietly mean "everyone".
 */
export function readAuth(raw: unknown, sources: readonly Source[], source: string): AuthConfig {
  if (raw !== undefined && !isRecord(raw)) {
    throw new Error(`auth in ${source} must be an object (got: ${JSON.stringify(raw)}).`);
  }
  const obj = raw ?? {};
  const unknown = Object.keys(obj).filter((k) => !['provider', 'keycloak'].includes(k));
  if (unknown.length) {
    throw new Error(
      `Unknown key(s) ${unknown.map((k) => `"auth.${k}"`).join(', ')} in ${source}. Known are: provider, keycloak.`,
    );
  }
  const provider = obj.provider ?? 'none';
  if (provider !== 'none' && provider !== 'keycloak' && provider !== 'builtin') {
    throw new Error(
      `auth.provider in ${source} must be "none", "keycloak" or "builtin" (got: ${JSON.stringify(provider)}).`,
    );
  }
  if (provider === 'builtin') {
    throw new Error(
      `auth.provider "builtin" in ${source} is not implemented yet; use "none" or "keycloak". ` +
        'SiteMind refuses to start rather than run without the authentication you asked for.',
    );
  }
  if (provider === 'none') {
    for (const name of KEYCLOAK_ENV) {
      if (readEnv(name) !== undefined) {
        throw new Error(
          `SITEMIND_${name} is set, but auth.provider is "none" in ${source}, so it would do nothing. ` +
            'Set auth.provider to "keycloak", or unset the variable.',
        );
      }
    }
    const restricted = sources.filter((s) => s.roles);
    if (restricted.length) {
      throw new Error(
        `Source(s) ${restricted.map((s) => `"${s.id}"`).join(', ')} in ${source} carry "roles", but auth.provider ` +
          'is "none" — then nobody logs in, and the source would be visible to everyone. ' +
          'Set auth.provider to "keycloak", or remove "roles".',
      );
    }
    if (obj.keycloak !== undefined) {
      throw new Error(
        `auth.keycloak in ${source} does nothing while auth.provider is "none". ` +
          'Set auth.provider to "keycloak", or remove the section.',
      );
    }
    return { provider, keycloak: null };
  }
  if (obj.keycloak === undefined) {
    throw new Error(
      `auth.provider is "keycloak" in ${source}, but there is no auth.keycloak section ` +
        '(issuer, clientId, publicUrl). See docs/AUTH.md.',
    );
  }
  const kc = mergeSection(KEYCLOAK_DEFAULTS, obj.keycloak, 'auth.keycloak', source);
  applyKeycloakEnv(kc, readEnv);
  for (const key of ['issuer', 'clientId', 'publicUrl'] as const) {
    if (!kc[key].trim()) throw new Error(`auth.keycloak.${key} in ${source} is required.`);
  }
  kc.issuer = readHttpUrl(kc.issuer, 'auth.keycloak.issuer', source);
  kc.publicUrl = readHttpUrl(kc.publicUrl, 'auth.keycloak.publicUrl', source);
  if (kc.backchannelUrl.trim()) kc.backchannelUrl = readHttpUrl(kc.backchannelUrl, 'auth.keycloak.backchannelUrl', source);
  kc.clientId = kc.clientId.trim();
  kc.audience = kc.audience.trim();
  kc.rolesClaim = kc.rolesClaim.trim();
  if (!kc.rolesClaim || kc.rolesClaim.split('.').some((part) => !part)) {
    throw new Error(
      `auth.keycloak.rolesClaim in ${source} must be a dotted path such as "realm_access.roles" ` +
        `(got: ${JSON.stringify(kc.rolesClaim)}).`,
    );
  }
  return { provider, keycloak: kc };
}

/**
 * The Keycloak addresses that belong to the host, not to the repository.
 *
 * The issuer is the URL the *browser* uses for Keycloak, and that includes a
 * port. In the docker compose setup that port is whatever is free on the
 * machine — on one Pi 8080 was taken by another project's Adminer — so the
 * issuer in a committed config file was wrong there before anyone typed a
 * line. Same reasoning as `SITEMIND_DB_PATH`: one image, one config file, a
 * different address per host. An empty value is an error, not a fallback.
 */
export const KEYCLOAK_ENV = ['KEYCLOAK_ISSUER', 'KEYCLOAK_BACKCHANNEL_URL', 'PUBLIC_URL'] as const;

export function applyKeycloakEnv(
  kc: { issuer: string; backchannelUrl: string; publicUrl: string },
  env: (name: string) => string | undefined,
): void {
  const fields = { KEYCLOAK_ISSUER: 'issuer', KEYCLOAK_BACKCHANNEL_URL: 'backchannelUrl', PUBLIC_URL: 'publicUrl' } as const;
  for (const name of KEYCLOAK_ENV) {
    const value = env(name);
    if (value === undefined) continue;
    if (!value.trim()) {
      throw new Error(`SITEMIND_${name} is set but empty; give a URL or unset it.`);
    }
    kc[fields[name]] = value.trim();
  }
}

/**
 * What a model endpoint has to get right before a single request goes out.
 *
 * Normalizes `host` in place: `"localhost:11434"` loaded just fine and only
 * died on the first request with `Invalid URL`, presented as "start
 * `ollama serve`" — the wrong next step.
 */
export function validateEndpoint(ep: { host: string; protocol: string; keepAlive: string | number }, where: string): void {
  // Ollama parses this value with Go's time.ParseDuration: `"-1"` as a string
  // gives HTTP 400 ("missing unit in duration"), and that came out as "Start the
  // server with `ollama serve`" while Ollama was simply running. Catching it
  // here is the difference between an incomprehensible failure and one clear line.
  if (typeof ep.keepAlive === 'string' && !/^-?\d+(ms|s|m|h)$/.test(ep.keepAlive.trim())) {
    throw new Error(
      `${where}.keepAlive must be a duration with a unit ("10m", "30s") or a number in seconds ` +
        `(-1 without quotes = unlimited). Got: ${JSON.stringify(ep.keepAlive)}.`,
    );
  }
  if (!['auto', 'ollama', 'openai'].includes(String(ep.protocol))) {
    throw new Error(
      `${where}.protocol must be "auto", "ollama" or "openai" (got: ${JSON.stringify(ep.protocol)}). ` +
        '"auto" works it out itself at startup.',
    );
  }
  ep.host = normalizeHost(String(ep.host));
  try {
    const u = new URL(ep.host);
    if (!u.hostname) throw new Error('no hostname');
  } catch {
    throw new Error(`${where}.host is not a usable URL: ${JSON.stringify(ep.host)}.`);
  }
}

export async function loadConfig(path = 'sitemind.config.json'): Promise<AppConfig> {
  const abs = resolve(process.cwd(), path);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(abs, 'utf8'));
  } catch (err) {
    throw new Error(`Could not read config (${abs}): ${(err as Error).message}`);
  }
  if (!isRecord(raw)) throw new Error(`Config ${abs} must be a JSON object.`);

  // Silently accepting the old name lets two names live side by side; silently
  // ignoring it gives "no sources array" as the diagnosis of a config that looks
  // perfectly full. So one error that names the old name explicitly — the way
  // `readEnv` does for the AI_SITE_ variables.
  if (raw.sources === undefined && raw.sites !== undefined) {
    throw new Error(
      `Config ${abs} uses "sites"; that key is now called "sources". The app no longer fetches any ` +
        `content itself — a source is now only a declaration ({ "id", "title" }) that a script ` +
        `pushes to. Rename the key and give every source an "id" and a "title".`,
    );
  }

  const sourcesRaw = raw.sources;
  if (!Array.isArray(sourcesRaw) || sourcesRaw.length === 0) {
    throw new Error(`Config ${abs} has no "sources" array with at least one source.`);
  }

  const sources = readSources(sourcesRaw);

  // The single `ollama` section has been split into `chat` and `embed`, because
  // they may be two servers. Silently ignoring it would let a complete model
  // configuration evaporate; the generic "unknown key" error would fire but
  // would not tell you what has to happen now.
  // Same reason as with `sites`: silently ignoring it makes you think you have
  // configured something. `crawl.insecureTls` is the most dangerous case —
  // whoever leaves that here thinks they have arranged something about
  // certificate checking, while nothing reads that value any more.
  if (raw.crawl !== undefined) {
    throw new Error(
      `The "crawl" section in ${abs} no longer exists: the app does not fetch any content itself. ` +
        `Fetching is done by your own script, outside this project; that sends its result to ` +
        `POST /api/upload/<source>.`,
    );
  }

  if (raw.ollama !== undefined) {
    throw new Error(
      `The "ollama" section in ${abs} no longer exists: it has been split into "chat" (the model ` +
        'that answers) and "embed" (the model that makes vectors), so that they may run on ' +
        'different servers. Put host/chatModel under "chat" as host/model, and host/embedModel ' +
        'under "embed". See docs/CONFIGURATION.md.',
    );
  }

  // Unknown keys at the top level. `mergeSection` refuses them within a
  // section, and the comment there promises that for the top level too — but
  // `loadConfig` read this level by hand and checked nothing. The result:
  // `"serach": { "topK": 20 }` loaded without a single word with `topK: 8`, and
  // `"dbpath"` with a lowercase p quietly put the index back on the default
  // path instead of on the volume. After the three name-specific checks above,
  // so that those keep their own, better message.
  const TOP_LEVEL = ['title', 'subtitle', 'sources', 'chat', 'embed', 'chunk',
    'search', 'server', 'answerLanguage', 'dbPath', 'auth', 'help'];
  const unknownTop = Object.keys(raw).filter((k) => !TOP_LEVEL.includes(k));
  if (unknownTop.length) {
    throw new Error(
      `Unknown key(s) ${unknownTop.map((k) => `"${k}"`).join(', ')} in ${abs}. ` +
        `Known are: ${TOP_LEVEL.join(', ')}.`,
    );
  }

  const chat = mergeSection(DEFAULTS.chat, raw.chat, 'chat', abs);
  // `"embed": null` is a deliberate choice and not a mistake: no vectors, so
  // keyword search only. Leaving the section out gives you the default (local
  // Ollama), because that is what nearly everyone wants.
  const embed = raw.embed === null ? null : mergeSection(DEFAULTS.embed, raw.embed, 'embed', abs);

  for (const [ep, where] of [
    [chat, 'chat'],
    ...(embed ? [[embed, 'embed'] as const] : []),
  ] as const) {
    validateEndpoint(ep, where);
  }

  // Env overrides, so that one image can run against different servers without
  // the config having to go into the container.
  const chatHost = readEnv('CHAT_HOST');
  if (chatHost) chat.host = normalizeHost(chatHost);
  // Model names on `!== undefined` and not on truthiness: an empty value means
  // "discover it yourself" in the config, and `SITEMIND_CHAT_MODEL=` should do
  // exactly the same. Testing on truthiness silently dropped such an empty
  // override, after which the model from the config was looked up anyway — on a
  // server that does not have it.
  const chatModel = readEnv('CHAT_MODEL');
  if (chatModel !== undefined) chat.model = chatModel.trim();
  const embedHost = readEnv('EMBED_HOST');
  const embedModelEnv = readEnv('EMBED_MODEL');
  // Silently ignoring is the worst of three evils here — the same reasoning as
  // with `readEnv` and the AI_SITE_ variables. An image with `"embed": null` in
  // the baked-in config, deployed with SITEMIND_EMBED_HOST (exactly what the
  // k8s example sets), then did nothing: search stayed keyword-only and the only
  // knob the container offered was a no-op.
  if (!embed && (embedHost || embedModelEnv !== undefined)) {
    throw new Error(
      `SITEMIND_EMBED_HOST or SITEMIND_EMBED_MODEL is set, but ${abs} has "embed": null — ` +
        `then no vectors are made and those variables do nothing. Remove that line from the ` +
        `config, or leave the variables out.`,
    );
  }
  if (embedHost && embed) embed.host = normalizeHost(embedHost);
  if (embedModelEnv !== undefined && embed) embed.model = embedModelEnv.trim();

  const server = mergeSection(DEFAULTS.server, raw.server, 'server', abs);
  // In a container 127.0.0.1 is only reachable by the container itself, and
  // from the outside that reads as "the app does not start".
  const serverHost = readEnv('HOST');
  // Empty is an error and not a silent fallback, just as with SITEMIND_DB_PATH:
  // a variable that you set and that does nothing is indistinguishable from a
  // variable that does not work.
  if (serverHost !== undefined && !serverHost.trim()) {
    throw new Error('SITEMIND_HOST is set but empty; give an address (for example 0.0.0.0).');
  }
  if (serverHost) server.host = serverHost.trim();
  const serverPort = readEnv('PORT');
  if (serverPort !== undefined && !serverPort.trim()) {
    throw new Error('SITEMIND_PORT is set but empty; give a port number.');
  }
  if (serverPort) {
    const port = Number(serverPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`SITEMIND_PORT must be a port number (got: ${JSON.stringify(serverPort)}).`);
    }
    server.port = port;
  }
  // The same env var as the Ollama CLI. It only applies to endpoints that
  // really are Ollama; on an explicit `openai` host it would silently break the
  // address.
  // The specific variable wins over the general one: whoever sets
  // `SITEMIND_EMBED_HOST` to a remote embedder and `OLLAMA_HOST` to their local
  // Ollama silently got the local host for embedding without the `!embedHost`
  // guard. Chat already had that guard; embed did not, and that difference was
  // accidental.
  if (process.env.OLLAMA_HOST) {
    const host = normalizeHost(process.env.OLLAMA_HOST);
    if (chat.protocol !== 'openai' && !chatHost) chat.host = host;
    if (embed && embed.protocol !== 'openai' && !embedHost) embed.host = host;
  }

  // Where the index lives. In a container that should be a volume and not a
  // path under /app: the Dockerfile sets `SITEMIND_DB_PATH=/data/index.db`, so
  // that a Kubernetes deployment does one mount on `/data` and the config stays
  // untouched.
  const dbPathEnv = readEnv('DB_PATH');
  if (dbPathEnv !== undefined && !dbPathEnv.trim()) {
    throw new Error('SITEMIND_DB_PATH is set but empty; give a file path (for example /data/index.db).');
  }

  const chunk = mergeSection(DEFAULTS.chunk, raw.chunk, 'chunk', abs);
  const search = mergeSection(DEFAULTS.search, raw.search, 'search', abs);

  /**
   * The vector cache budget is the one search setting that genuinely differs
   * per machine, so it gets an env override like `SITEMIND_DB_PATH`: one image,
   * one config file, a different budget per host.
   *
   * It is a ceiling and not a reservation: the cache fills lazily, one page at
   * a time, and stops here, so a value above what the index needs costs
   * nothing. `DEFAULTS` holds 512 MiB for a config that does not mention it;
   * the shipped `sitemind.config.json` sets 4096, because 512 keeps a large
   * index at a fraction resident and that costs a full cold scan per question.
   * On a machine with room, raising this is a bigger win than any change to the
   * stored format, and it costs no recall at all. On a board with unified
   * memory it competes with the models on the same GPU, which is exactly why
   * the number belongs to the host and not to the repository. `0` switches
   * vector caching off entirely.
   */
  const cacheEnv = readEnv('VECTOR_CACHE_MIB');
  if (cacheEnv !== undefined && !cacheEnv.trim()) {
    throw new Error('SITEMIND_VECTOR_CACHE_MIB is set but empty; give a number of MiB (for example 4096).');
  }
  if (cacheEnv) {
    const mib = Number(cacheEnv);
    if (!Number.isInteger(mib) || mib < 0) {
      throw new Error(`SITEMIND_VECTOR_CACHE_MIB must be a whole number of MiB of 0 or higher (got: ${JSON.stringify(cacheEnv)}).`);
    }
    search.vectorCacheMiB = mib;
  }

  checkCrossFields(chunk, search, abs);
  const auth = readAuth(raw.auth, sources, abs);

  return {
    title: readText(raw, 'title', DEFAULTS.title, abs),
    subtitle: readText(raw, 'subtitle', DEFAULTS.subtitle, abs),
    sources,
    chat,
    embed,
    chunk,
    search,
    server,
    answerLanguage: readText(raw, 'answerLanguage', DEFAULTS.answerLanguage, abs, true),
    // The config value is checked even when the environment overrides it: the
    // mistake is still in the file, and it comes back the day the variable goes.
    dbPath: dbPathEnv?.trim() ?? readText(raw, 'dbPath', DEFAULTS.dbPath, abs, true),
    auth,
    help: readHelpFlag(raw.help, abs),
  };
}

/**
 * Every source the store has to know a title for: the configured ones, plus
 * the built-in help when it is on — marked `hidden`, so it gets a label on its
 * citations but no row in the picker, the statistics or their totals. Used by
 * the main store *and* the search worker's: a citation from the worker with
 * the bare id `sitemind-help` as its label is what this prevents.
 */
export function declaredSources(cfg: Pick<AppConfig, 'sources' | 'help'>): { id: string; title: string; hidden?: boolean }[] {
  const sources: { id: string; title: string; hidden?: boolean }[] = cfg.sources.map(({ id, title }) => ({ id, title }));
  if (cfg.help) sources.push({ id: HELP_SOURCE_ID, title: HELP_SOURCE_TITLE, hidden: true });
  return sources;
}

/**
 * The top-level `help` switch: absent means on. Anything but a boolean is an
 * error — `"help": "false"` is a non-empty string, and read as truthy it
 * would keep the help on while the file says off.
 */
export function readHelpFlag(raw: unknown, source: string): boolean {
  if (raw === undefined) return true;
  if (typeof raw !== 'boolean') {
    throw new Error(`"help" in ${source} must be true or false (got: ${JSON.stringify(raw)}).`);
  }
  return raw;
}

/**
 * A top-level text field: absent means the default, anything else has to be
 * text.
 *
 * These four fell back to their default on a wrong type, and silently.
 * `"dbPath": 42` put the index back on `data/index.db` instead of on the
 * volume — in a container a path that is gone at the next restart — and nothing
 * said so. `nonEmpty` for the fields where "" can only be a mistake.
 */
export function readText(
  raw: Record<string, unknown>,
  key: string,
  fallback: string,
  source: string,
  nonEmpty = false,
): string {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'string') {
    throw new Error(`"${key}" in ${source} must be text (got: ${JSON.stringify(value)}).`);
  }
  if (nonEmpty && !value.trim()) {
    throw new Error(`"${key}" in ${source} is empty; leave it out to get the default (${JSON.stringify(fallback)}).`);
  }
  return value;
}

/**
 * Relations between fields that `checkTypes` cannot see, because it looks at
 * one field at a time.
 *
 * - `overlapChars` at or above `targetChars`: every chunk would be carried
 *   almost whole into the next, and the index fills with near-duplicates that
 *   crowd each other out of the top-K.
 * - `topK` above `candidates`: `search()` quietly raised the candidates to
 *   `topK`, so the configured `candidates` meant nothing — a value you set and
 *   that does nothing is indistinguishable from a bug.
 */
export function checkCrossFields(
  chunk: AppConfig['chunk'],
  search: AppConfig['search'],
  source: string,
): void {
  if (chunk.overlapChars >= chunk.targetChars) {
    throw new Error(
      `chunk.overlapChars (${chunk.overlapChars}) in ${source} must be smaller than chunk.targetChars ` +
        `(${chunk.targetChars}); otherwise every chunk repeats nearly all of the previous one.`,
    );
  }
  if (search.topK > search.candidates) {
    throw new Error(
      `search.topK (${search.topK}) in ${source} must not exceed search.candidates (${search.candidates}): ` +
        'the top-K is chosen from the candidates. Raise candidates or lower topK.',
    );
  }
}

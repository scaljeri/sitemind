/**
 * What has to be shown, without showing anything.
 *
 * These decisions used to live in event listeners and render functions in
 * `app.js`, and that file touches the DOM the moment it is imported — so there
 * was no way to run them. Three of them also worked out the same rule three
 * times independently ("everything selected is the same as no filter"); that one
 * now lives in a single place.
 */

/**
 * Is this the same as "no filter"?
 *
 * `null`, nothing selected and everything selected all three mean the same
 * thing. That is not laziness: it keeps a shared link from freezing today's
 * source list, and a source added tomorrow counts along by itself.
 */
export function allSelected(selected, sourceCount) {
  return !selected || selected.size === 0 || selected.size === sourceCount;
}

/**
 * The source choice from the URL, held against the sources that exist.
 *
 * The server already drops an id it does not know (`readSourceFilter` in
 * `src/request.ts`); the picker did not. A shared link with `?sources=gone,b`
 * then searched only `b` while the button said "2 sources selected", and a lone
 * unknown id showed its bare key as the label while the server searched
 * everything. Same rule as the server: unknown ids go, and nothing left or
 * everything left means no filter. `allIds` is `undefined` while the config has
 * not loaded yet; then there is nothing to hold it against.
 */
export function knownSources(selected, allIds) {
  if (!selected || !allIds) return selected ?? null;
  const known = new Set(allIds);
  const kept = new Set([...selected].filter((id) => known.has(id)));
  return allSelected(kept, known.size) ? null : kept;
}

/**
 * The new source choice after a single checkbox has been toggled.
 *
 * Unchecking "All sources" would mean zero sources, and then there is nothing
 * left to search; that is not a usable state, so it falls back to everything.
 * The same goes for the last checkbox in the list.
 */
export function nextSources(allIds, current, id, checked) {
  if (id === '*') return null;
  const next = new Set(current ?? allIds);
  if (checked) next.add(id);
  else next.delete(id);
  return allSelected(next, allIds.length) ? null : next;
}

/** Which checkboxes should be on, per row of the menu. */
export function checkedState(selected, allIds) {
  const all = allSelected(selected, allIds.length);
  const out = new Map([['*', all]]);
  for (const id of allIds) out.set(id, all || Boolean(selected?.has(id)));
  return out;
}

/**
 * The label on the button. Three cases, and the middle one is the reason this is
 * not an ordinary `<select multiple>`: with exactly one source you want to see
 * which one, with more a count is enough and a list would make the bar expand.
 */
export function sourcePickLabel(selected, sources, translate) {
  if (allSelected(selected, sources.length)) return translate('sources.all');
  if (selected.size === 1) {
    const id = [...selected][0];
    return sources.find((s) => s.id === id)?.title ?? id;
  }
  return translate('sources.count', { n: selected.size });
}

/**
 * The language, in order of authority: what is in the URL (so that a shared link
 * gives the same answer), then what this visitor chose earlier, then the
 * language of their browser if we speak it, and otherwise Dutch.
 *
 * The three sources come in as values and are not read here: the `localStorage`
 * of a private window throws, and it is up to the caller to catch that, not to
 * this choice.
 */
export function pickLanguage({ fromUrl, stored, browserLanguages }, { isLanguage, browserLanguage, fallback }) {
  if (fromUrl && isLanguage(fromUrl)) return fromUrl;
  if (stored && isLanguage(stored)) return stored;
  return browserLanguage(browserLanguages ?? []) ?? fallback;
}

/**
 * What goes under the answer once the stream is finished.
 *
 * Keys out of four questions: did the stream end cleanly, if not did the server
 * say why, did any text come out, and how many sources are there. The copy
 * buttons should stay away on an empty answer — there is nothing to copy — and
 * so should the footer of page mode if there are no sources.
 *
 * `failed` is the difference between "the server told us what went wrong" and
 * "the connection went away". Without it every failure landed on
 * `stream.interrupted`, so a 3000-character question made the status region say
 * "The connection dropped" while the error box right next to it correctly said
 * the question was too long — two different causes for the same event, and the
 * one a screen reader hears was the invented one. It defaults to `false`, so a
 * caller that does not know keeps the old reading: a stream that stops without
 * a word is a dropped connection.
 *
 * `citationCount` is the number of *pages*, not of chunks. Four passages out of
 * one manual are one row in the list underneath, and the status used to say
 * "assembled from 8 sources" above three rows.
 */
export function finishState({ complete, failed = false, hasText, citationCount, mode }) {
  const base = mode === 'page' ? 'page' : 'answer';
  const stopped = failed ? 'stream.failed' : 'stream.interrupted';
  return {
    statusKey: !complete ? stopped : hasText ? `${base}.done` : `${base}.none`,
    n: citationCount,
    showActions: hasText,
    showFoot: hasText && citationCount > 0,
  };
}

/**
 * The text of an error message for this visitor.
 *
 * The server speaks English — that is the language of the API — but the visitor
 * reads the site in their own language. If the error carries a `code`, we look
 * that up; if `i18n.js` does not know it, the English text from the server
 * stays.
 *
 * That fallback is deliberately not a bare key on screen: a new error code from
 * a newer server should give a readable sentence, not "error.toolong".
 */
export function errorText(error, { knows, translate }) {
  if (typeof error === 'string') return error;
  if (error?.code && knows(error.code)) return translate(error.code, error.values);
  return error?.message ?? '';
}

/**
 * The schemes a browser executes or embeds. The same set as `DANGEROUS_SCHEMES`
 * in `src/upload.ts` and the list in `scripts/upload.js`; CLAUDE.md says all
 * three copies have to match.
 */
const DANGEROUS_SCHEMES = new Set(['javascript:', 'data:', 'vbscript:', 'blob:']);

/**
 * The `href` of a citation.
 *
 * The URL comes from outside and becomes an `href` here. A scheme of its own is
 * allowed — a second brain links with `obsidian://` — but anything a browser
 * executes or embeds is not. The server's check is the real boundary, this one
 * is the second line.
 *
 * It has to ask the URL parser, not the raw string. A regex on the text was
 * bypassable in every direction, measured in Chrome: `" javascript:alert(1)"`,
 * `"java\tscript:alert(1)"`, `"java\nscript:alert(1)"` and a leading `\u0001`
 * all failed the regex and yet came out of `new URL(...)` with
 * `protocol === "javascript:"` — because the parser strips leading control
 * characters and spaces and removes tabs and newlines from anywhere in the
 * string. The other two copies of this denylist already used `new URL()` and
 * caught all four.
 *
 * Something that will not parse cannot be judged, so it becomes `'#'` rather
 * than an `href` nobody has looked at. A missing url does not come from here —
 * `groupByPage` always delivers one — and is handed back untouched.
 */
export function safeSourceHref(url) {
  if (!url) return url;
  // The built-in help's own address (see `HELP_URL_PREFIX` in `src/help.ts`):
  // the server does not know its public origin, so the link is made here, on
  // this origin, where `GET /help/:name` serves the page. Only a plain name
  // and an optional fragment; anything else falls through to the check below.
  const help = /^sitemind:help\/([a-z0-9][a-z0-9-]*)(#[^\s]*)?$/.exec(url);
  if (help) return `/help/${help[1]}${help[2] ?? ''}`;
  let protocol;
  try {
    protocol = new URL(url).protocol;
  } catch {
    return '#';
  }
  return DANGEROUS_SCHEMES.has(protocol) ? '#' : url;
}

/**
 * Does a citation row name its source? With more than one configured source,
 * always: two sources can both have a "Getting started". With one, only for a
 * citation from a source that is not in the picker — the built-in help —
 * because otherwise its row looks like a page of the visitor's own site.
 */
export function showSourceOrigin(sourceId, configuredIds) {
  // Before the config has arrived nothing can be compared; that stays as it
  // was, without a label.
  if (!configuredIds) return false;
  if (configuredIds.length > 1) return true;
  return Boolean(sourceId) && !configuredIds.includes(sourceId);
}

/** Some models wrap their HTML in ```html ... ``` anyway, despite the prompt. */
export function stripCodeFence(text) {
  return text.replace(/^\s*```(?:html)?\s*\n?/i, '').replace(/```\s*$/, '');
}

/**
 * Takes `data-i18n-attr="placeholder:key,aria-label:key"` apart.
 *
 * Split on the first colon, not on every one: a key may contain one itself, and
 * with `split(':')` it silently fell away — the attribute then stayed
 * untranslated, and an untranslated placeholder is exactly what does not stand
 * out.
 */
export function parseI18nAttrs(spec) {
  const out = [];
  for (const pair of (spec ?? '').split(',')) {
    const colon = pair.indexOf(':');
    if (colon === -1) continue;
    const attr = pair.slice(0, colon).trim();
    const key = pair.slice(colon + 1).trim();
    if (attr && key) out.push([attr, key]);
  }
  return out;
}

/**
 * The source number behind a clicked citation.
 *
 * Two renderers, two shapes: `markdown.js` sets `data-cite`, and what comes out
 * of `sanitize.js` carries only `href="#source-N"`. Both have to be clickable.
 */
export function citeNumber({ dataCite, href }) {
  if (dataCite) return dataCite;
  const match = /^#source-(\d+)$/.exec(href ?? '');
  return match ? match[1] : null;
}

/**
 * How long to wait before the next render of a streaming answer.
 *
 * At least 100 ms, so ten renders a second at most even with a fast model
 * server. But a render costs more as the answer grows, and with a fixed 100 ms
 * a long page answer on a slow device spent most of every second rendering —
 * the page stopped responding to scrolling and clicks exactly while it was
 * being read. Four times the last render keeps rendering to at most a fifth of
 * the time, whatever the device.
 */
export const MIN_RENDER_INTERVAL_MS = 100;

export function renderDelay(lastRenderMs) {
  const cost = Number.isFinite(lastRenderMs) && lastRenderMs > 0 ? lastRenderMs : 0;
  return Math.max(MIN_RENDER_INTERVAL_MS, Math.ceil(4 * cost));
}

/**
 * Whether a status poll should go out now.
 *
 * Not from a hidden tab: nobody reads the status bar there, and every open tab
 * polled every 15 seconds for as long as it stayed open. `visibilitychange`
 * refreshes the moment the tab comes back. And not while the previous poll is
 * still on its way: against a server that hangs, polls piled up one per
 * interval, and the oldest answer could land last and draw a stale status.
 */
export function shouldPollStatus({ hidden, inFlight }) {
  return !hidden && !inFlight;
}

/**
 * The JSON body of a response, or an error if the status says it failed.
 *
 * `fetch` only rejects when there is no response at all; a 500 or 503 resolves
 * like any other. Reading its body as data put an error object where the
 * statistics or the config belonged: the statistics sheet stayed blank with an
 * unhandled rejection in the console, and `state.config` became `{ error }`.
 */
export async function readJson(response) {
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/**
 * What the reconnect button does with the answer to `POST /api/ollama/reconnect`.
 *
 * That route takes the access token, and a browser never has it: every click
 * got a 401, and the error body was drawn as if it were a model status. The
 * server reconnects on a schedule of its own, so without a token the honest
 * thing the button can do is fetch the current status: `'status'`. A status
 * body is drawn (`'render'`); anything else is a failure (`'error'`).
 */
export function reconnectOutcome(status) {
  if (status === 401 || status === 403) return 'status';
  return status >= 200 && status < 300 ? 'render' : 'error';
}

/**
 * What the header shows about logging in, from `auth` in `/api/config`.
 *
 * Nothing at all under provider `none` (or an older server without the
 * field): a login button that leads nowhere is worse than none. The "log in
 * to see more" hint only for an anonymous visitor, and only when the server
 * says something is hidden — it never says what or how much.
 */
export function accountView(auth) {
  if (!auth || auth.provider === 'none') {
    return { show: false, loggedIn: false, name: '', hint: false };
  }
  const loggedIn = Boolean(auth.user);
  return {
    show: true,
    loggedIn,
    name: loggedIn ? String(auth.user.name ?? '') : '',
    hint: !loggedIn && Boolean(auth.hiddenSources),
  };
}

/**
 * The login link: back to exactly this page afterwards, question, sources and
 * language included. The server accepts only a local path (`safeReturnTo`),
 * so this is a convenience and not a trust boundary.
 */
export function loginHref({ pathname, search, hash }) {
  const back = `${pathname}${withoutLoginFlag(search)}${hash ?? ''}`;
  return `/auth/login?returnTo=${encodeURIComponent(back)}`;
}

/** Did the callback send us back with `?login=failed`? */
export function loginFailed(search) {
  return new URLSearchParams(search).get('login') === 'failed';
}

/** `search` without the `login` flag, so a reload does not show the message again. */
export function withoutLoginFlag(search) {
  const params = new URLSearchParams(search);
  params.delete('login');
  const rest = params.toString();
  return rest ? `?${rest}` : '';
}

/**
 * The URL as state.
 *
 * This module stands apart from `app.js` for the same reason as `citations.js`:
 * `app.js` touches the DOM the moment it is imported and so cannot be tested.
 * Everything here takes a string or a Set and returns one.
 */

export function sameSources(a, b) {
  if (a === null || b === null) return a === b;
  if (a.size !== b.size) return false;
  for (const key of a) if (!b.has(key)) return false;
  return true;
}

/**
 * All navigation shares the same URL construction, language and source filter
 * included.
 *
 * `/api/ask` goes through here too. That used to be a second construction of its
 * own inside `ask()` with the same four parameters in a different order —
 * exactly the kind of copy this file was split off for. `route()` compared
 * against what this function builds while the stream was driven by that other
 * one.
 */
export function questionUrl(path, question, mode, language, sources) {
  const params = new URLSearchParams({ lang: language });
  if (question) params.set('q', question);
  if (mode === 'refs') params.set('refs', 'true');
  if (sources?.size) params.set('sources', [...sources].join(','));
  return `${path}?${params}`;
}

/** The question from the query string; absent and empty are the same thing. */
export function parseQuestion(search) {
  return new URLSearchParams(search).get('q')?.trim() ?? '';
}

/**
 * By default the model builds the page itself; `?refs=true` gives the bare
 * answer with source cards. `?self=true` is the explicit form of the default and
 * exists mainly so that a link can be made unambiguous.
 *
 * Both spellings, just like `parseMode` in `src/answer.ts`. If the client knew
 * only `?refs=true`, the comparison in `route()` would stay permanently false on
 * a `?mode=refs` link — and then every back or forward click would put the whole
 * question to the model again. Exactly what that guard was meant to prevent.
 */
export function parseMode(search) {
  const params = new URLSearchParams(search);
  return params.get('refs') === 'true' || params.get('mode') === 'refs' ? 'refs' : 'page';
}

/** The source choice from the URL; if it is missing, it is everything — and that is `null`. */
export function parseSources(search) {
  const raw = new URLSearchParams(search).get('sources');
  if (!raw?.trim()) return null;
  const keys = raw.split(',').map((k) => k.trim()).filter(Boolean);
  return keys.length ? new Set(keys) : null;
}

/**
 * Must this navigation put the question to the model again?
 *
 * No, as soon as everything that determines the answer has stayed the same. A
 * fragment navigation (an `#anchor` from the page, or the back button after it)
 * fires `popstate`, and without this guard that wiped the page and sent the
 * whole question to the model again — a full generation for a click that went
 * nowhere.
 *
 * The language counts along, and separately from the chosen language: `language`
 * has already been updated by the time the decision is made here, so the
 * comparison runs against the language the answer on screen is actually written
 * in. Without that, the guard returned immediately after a language switch —
 * same question, same mode, same sources — and the answer stayed in the old
 * language while the buttons around it were translated.
 */
export function shouldReask(current, url) {
  if (!url.question) return true;
  return !(
    url.question === current.question &&
    current.mode === url.mode &&
    sameSources(current.answerSources, url.sources) &&
    current.answerLanguage === current.language &&
    current.view === 'results'
  );
}

/**
 * What a change in the source picker does.
 *
 * - `stop`: an answer is being written. It is cut off rather than restarted —
 *   ticking three boxes one after another started three answers, each against
 *   a model that was still busy with the one before. The visitor searches
 *   again when the selection is done.
 * - `url`: only the URL follows. The home screen, or an answer that was cut off
 *   by an earlier change: asking now would undo the "search again yourself".
 * - `reask`: a finished answer on screen follows the new selection; a filter
 *   that only works on the next question is a filter that does nothing.
 */
export function sourceChangeAction({ busy, cancelled, question, view }) {
  if (busy) return 'stop';
  if (cancelled || !question || view !== 'results') return 'url';
  return 'reask';
}

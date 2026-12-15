import { parseMode, parseQuestion, parseSources, questionUrl, shouldReask, sourceChangeAction } from './route-state.js';
import {
  checkedState, citeNumber, errorText, finishState, knownSources, latestRequest, nextSources,
  parseI18nAttrs, pickLanguage, readJson, reconnectOutcome, renderDelay, safeSourceHref, shouldPollStatus, sourcePickLabel,
  sourceChangeSettler, stripCodeFence,
} from './view-state.js';
import { patchChildren } from './dom-patch.js';
import { renderMarkdown } from './markdown.js';
import { groupByPage, listedCitations, numberCitations, renumberCitations } from './citations.js';
import { sanitizeHtml } from './sanitize.js';
import { LANGUAGES, DEFAULT_LANGUAGE, browserLanguage, isLanguage, t } from './i18n.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const field = (name) => $$(`[data-field="${name}"]`);
const setText = (name, text) => field(name).forEach((el) => (el.textContent = text));

const els = {
  body: document.body,
  answer: $('[data-field="answer"]'),
  answerActions: $('[data-field="answer-actions"]'),
  sources: $('[data-field="sources"]'),
  sourcesTitle: $('[data-field="sources-title"]'),
  error: $('[data-field="error"]'),
  pill: $('[data-field="index-pill"]'),
  answerStatus: $('[data-field="answer-status"]'),
  offline: $('[data-field="offline"]'),
  offlineTitle: $('[data-field="offline-title"]'),
  offlineText: $('[data-field="offline-text"]'),
  page: $('[data-field="page"]'),
  pageStatus: $('[data-field="page-status"]'),
  pageFoot: $('[data-field="page-foot"]'),
  pageSources: $('[data-field="page-sources"]'),
  pageError: $('[data-field="page-error"]'),
  refsLink: $('[data-field="refs-link"]'),
  pageLink: $('[data-field="page-link"]'),
  sourcepick: $('[data-field="sourcepick"]'),
  sourcepickLabel: $('[data-field="sourcepick-label"]'),
  sourcepickMenu: $('[data-field="sourcepick-menu"]'),
  stats: $('[data-field="stats"]'),
  statsBody: $('[data-field="stats-body"]'),
  langpick: $('[data-field="langpick"]'),
  langpickFlag: $('[data-field="langpick-flag"]'),
  langpickMenu: $('[data-field="langpick-menu"]'),
};

const state = {
  raw: '',
  /**
   * The citations under the answer that is on screen right now. Called
   * `citations` and not `sources`: the latter is the source filter below, and
   * with two fields of the same name the last one wins — and then `ask()` wiped
   * your filter.
   */
  citations: [],
  citedPages: [],
  /**
   * Passage number in the model's text → page number on screen, from the last
   * render. The copy button needs it: the raw text still says `[7]` where the
   * screen says 2.
   */
  citationNumbers: new Map(),
  stream: null,
  /** The answer on screen was cut off by a source change; see `sourceChangeAction`. */
  cancelled: false,
  config: null,
  mode: 'page',
  question: '',
  /**
   * The chosen source ids, or `null` for "all". Deliberately `null` and not the
   * full list: that way a source added later counts along by itself, and the
   * URL of a shared link stays short.
   */
  sources: null,
  /** The language of the interface and of the answer the model writes. */
  language: DEFAULT_LANGUAGE,
  /**
   * The language the answer that is on screen right now is written in. Separate
   * from `language`, because that one has already been updated by the moment
   * `route()` has to decide whether to ask again.
   */
  answerLanguage: null,
  answerSources: null,
  /** The last fetched response from `/api/stats`; `null` = the fetch failed. */
  statsData: null,
};

/** Shorter than `t(state.language, …)` in twenty-five places. */
const translate = (key, values) => t(state.language, key, values);

/* ---------------- routing ---------------- */

/**
 * The title of the tab. One function, because it was worked out in three
 * places and one of them ran too early: `ask()` fires before `/api/config` has
 * answered, so a shared `?q=` link got "<question> — SiteMind" with the
 * fallback name in it, and the config handler only corrected the title
 * `if (!currentQuery())` — that is, never, when there was a question. The
 * result kept the fallback for the whole visit.
 */
function setDocumentTitle(question) {
  const site = state.config?.title ?? 'SiteMind';
  document.title = question ? `${question} — ${site}` : site;
}

function showHome() {
  els.body.dataset.view = 'home';
  setDocumentTitle('');
  $$('.search-input').forEach((el) => (el.value = ''));
  $('[data-form="hero"] .search-input')?.focus();
}

const currentQuery = () => parseQuestion(location.search);
const currentMode = () => parseMode(location.search);
// Held against the config once it is there, the way the server does it; see
// `knownSources`.
const currentSources = () => knownSources(parseSources(location.search), state.config?.sources?.map((s) => s.id));

function navigate(question, { replace = false, mode = currentMode(), sources = state.sources } = {}) {
  const url = questionUrl(location.pathname, question, mode, state.language, sources);
  history[replace ? 'replaceState' : 'pushState']({ q: question }, '', url);
  route();
}

function route({ focusAnswer = true } = {}) {
  const language = new URLSearchParams(location.search).get('lang');
  if (isLanguage(language) && language !== state.language) {
    state.language = language;
    renderLangPick();
    applyLanguage();
  }
  const q = currentQuery();
  // Do not ask the same question that is already on screen again; see `shouldReask`.
  const reask = shouldReask({
    question: state.question, mode: state.mode, answerSources: state.answerSources,
    answerLanguage: state.answerLanguage, language: state.language, view: els.body.dataset.view,
  }, { question: q, mode: currentMode(), sources: currentSources() });
  if (!reask) return;
  if (!q) {
    teardownStream();
    state.answerLanguage = null;
    state.sources = currentSources();
    if (state.config?.sources) syncSourcePick(state.config.sources);
    showHome();
    return;
  }
  ask(q, { focusAnswer });
}

/**
 * Everything a running or finished answer leaves behind that the next one —
 * or the home screen — must not inherit. One function, because the copies
 * drifted: going home left the render timer pending, `aria-busy` on true and
 * `cancelled` set, and `ask()` did not clear the timer, so the first render of
 * a new answer waited on the old answer's delay.
 */
function teardownStream() {
  state.stream?.close();
  state.stream = null;
  clearTimeout(renderTimer);
  renderTimer = null;
  sourceSettle.cancel();
  state.cancelled = false;
  els.body.dataset.busy = 'false';
  els.answer.setAttribute('aria-busy', 'false');
  els.page.setAttribute('aria-busy', 'false');
  field('cancelled').forEach((el) => (el.hidden = true));
}

/** The "show as page" and "plain answer" links, for this question and selection. */
function setModeLinks(question, sources) {
  els.refsLink.href = questionUrl(location.pathname, question, 'refs', state.language, sources);
  els.pageLink.href = questionUrl(location.pathname, question, 'page', state.language, sources);
}

/* ---------------- asking a question ---------------- */

function ask(question, { focusAnswer = true } = {}) {
  teardownStream();
  state.question = question;
  state.sources = currentSources();
  state.answerSources = state.sources ? new Set(state.sources) : null;
  // Record which language this answer gets; `route()` compares against it.
  state.answerLanguage = state.language;
  state.raw = '';
  state.citations = [];
  state.citedPages = [];
  state.citationNumbers = new Map();
  state.mode = currentMode();
  // A new answer starts small; the previous one's render cost says nothing.
  lastRenderMs = 0;
  if (state.config?.sources) syncSourcePick(state.config.sources);

  els.body.dataset.view = 'results';
  els.body.dataset.mode = state.mode;
  els.body.dataset.busy = 'true';
  setDocumentTitle(question);
  setText('question', question);
  setText('model', state.config?.chatModel ?? '');

  els.answer.innerHTML = '';
  els.answer.setAttribute('aria-busy', 'true');
  els.answerStatus.textContent = translate('answer.working');
  els.sources.innerHTML = '';
  els.sourcesTitle.hidden = true;
  els.error.hidden = true;
  els.answerActions.hidden = true;

  els.page.replaceChildren();
  els.page.setAttribute('aria-busy', 'true');
  els.pageStatus.textContent = translate('page.working');
  els.pageSources.innerHTML = '';
  els.pageFoot.hidden = true;
  els.pageError.hidden = true;
  setModeLinks(question, state.sources);

  $$('.search-input').forEach((el) => (el.value = question));
  if (focusAnswer) {
    window.scrollTo({ top: 0 });
    // The hero form disappears on submit; move focus with it, but not when a
    // filter refresh runs while the visitor is still choosing sources.
    $(state.mode === 'page' ? '[data-panel="page"]' : '[data-field="question"]')?.focus?.();
  }

  // The same builder as every navigation. There used to be a second one here
  // with the same four parameters in a different order; `route()` compared
  // against what the first one makes while the stream was driven by the second.
  const stream = new EventSource(questionUrl('/api/ask', question, state.mode, state.language, state.sources));
  state.stream = stream;

  // The server confirms which mode it answers in; that one is authoritative.
  stream.addEventListener('mode', (event) => {
    if (state.stream !== stream) return;
    state.mode = JSON.parse(event.data).mode;
    els.body.dataset.mode = state.mode;
  });

  stream.addEventListener('sources', (event) => {
    if (state.stream !== stream) return;
    // Only remember, do not show yet. The sources arrive before the first token,
    // but they sit below the answer: putting them down means they get pushed
    // downward for the whole length of the stream, line by line. They appear at
    // `finish()`, once the answer has grown out. The count is needed right away
    // though — the renderer only makes `[3]` clickable if source 3 exists.
    state.citations = JSON.parse(event.data);
  });

  stream.addEventListener('token', (event) => {
    if (state.stream !== stream) return;
    state.raw += JSON.parse(event.data).text;
    scheduleRender();
  });

  stream.addEventListener('done', () => finish(stream));

  stream.addEventListener('error', (event) => {
    if (state.stream !== stream) return;
    // An SSE 'error' without data is a dropped connection, not a server error.
    if (event.data) {
      showError(JSON.parse(event.data));
      // The error may be that Ollama has dropped out; the bar should show that.
      void refreshStatus({ force: true });
    } else {
      showError(
        state.raw
          ? translate('stream.interrupted')
          : translate('stream.lost'),
      );
    }
    // `event.data` present means the server said what went wrong; absent means
    // the connection simply went away. Two different sentences.
    finish(stream, { complete: false, failed: Boolean(event.data) });
  });
}

/**
 * How many characters of text sit in `root` before (`node`, `offset`).
 *
 * The nodes themselves do not survive a re-render, so a position inside the
 * answer is kept as a plain character count. That count stays valid while the
 * model is streaming: it only ever appends at the end, so everything before the
 * caret is the same text as a moment ago.
 */
function textOffset(root, node, offset) {
  if (!node || !root.contains(node)) return null;
  const range = document.createRange();
  range.selectNodeContents(root);
  range.setEnd(node, offset);
  return range.toString().length;
}

/** The reverse: the text node and offset that `count` characters land on. */
function nodeAtOffset(root, count) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let seen = 0;
  let last = null;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = node.nodeValue.length;
    // `>` and not `>=`: a position exactly on a boundary belongs to the start of
    // the next node, not to the end of the previous one. Both are the same spot
    // in the DOM, but Chrome serialises a selection that begins at the end of a
    // block with a line break in front of it — measured: the restored selection
    // came back as "\nEverything" where the visitor had selected "Everything".
    if (seen + length > count) return { node, offset: count - seen };
    seen += length;
    last = { node, offset: length };
  }
  // Only the very last position is left over, and that one has no next node.
  return seen === count ? last : null;
}

/**
 * What the visitor was doing inside `root`, so it can be put back if the patch
 * below had to replace the nodes it was on.
 *
 * Measured with the render timer running, before the answer was patched rather
 * than replaced: within 900 ms `document.activeElement` went from `A.ref` to
 * `BODY` and the selection was empty, with `data-busy` still on "true". A page
 * answer at ~8 tok/s streams for minutes, so for those minutes a reader could
 * not select a sentence to copy and a keyboard user could not reach a citation
 * chip at all — every 100 ms the element under their focus was thrown away.
 * `patchChildren` keeps those nodes now, so this is the fallback for when a
 * node changes shape (a paragraph that turns out to be a list, say).
 *
 * A citation is found again by its number and not by its position: the answer
 * grows between the two moments, so the third link is not the same link.
 *
 * The selection is recorded as nodes, which costs nothing; its character
 * offsets are what the fallback needs, and computing those reads all the text
 * in front of it — on every render, that made a long answer with a selection
 * in it quadratic. They are computed once per selection and remembered in
 * `selectionMemo`: while the model streams, the text before the selection does
 * not change.
 */
let selectionMemo = null;

function captureInteraction(root) {
  const active = document.activeElement;
  const focusInside = Boolean(active && root.contains(active) && active !== root);
  const cite = focusInside
    ? citeNumber({ dataCite: active.dataset?.cite, href: active.getAttribute?.('href') })
    : null;

  const selection = window.getSelection?.();
  const inside = selection && selection.rangeCount > 0 && !selection.isCollapsed
    && root.contains(selection.anchorNode) && root.contains(selection.focusNode);
  let offsets = null;
  if (inside) {
    const same = selectionMemo
      && selectionMemo.anchorNode === selection.anchorNode && selectionMemo.anchorOffset === selection.anchorOffset
      && selectionMemo.focusNode === selection.focusNode && selectionMemo.focusOffset === selection.focusOffset;
    if (!same) {
      selectionMemo = {
        anchorNode: selection.anchorNode, anchorOffset: selection.anchorOffset,
        focusNode: selection.focusNode, focusOffset: selection.focusOffset,
        start: textOffset(root, selection.anchorNode, selection.anchorOffset),
        end: textOffset(root, selection.focusNode, selection.focusOffset),
      };
    }
    offsets = selectionMemo;
  } else {
    selectionMemo = null;
  }
  return { active: focusInside ? active : null, cite, selection: offsets };
}

/**
 * Puts back what `captureInteraction` recorded, but only what the patch lost.
 * Anything it cannot find, it leaves.
 */
function restoreInteraction(root, saved) {
  if (saved.cite && saved.active && !saved.active.isConnected) {
    const again = $(`[data-cite="${saved.cite}"], a[href="#source-${saved.cite}"]`, root);
    // `preventScroll`, because the answer is still growing underneath: a focus
    // call that scrolls would yank the page back ten times a second.
    again?.focus?.({ preventScroll: true });
  }
  const sel = saved.selection;
  if (!sel || sel.start === null || sel.end === null) return;
  // Both ends still in the answer: the browser kept the selection itself.
  if (root.contains(sel.anchorNode) && root.contains(sel.focusNode)) return;
  const from = nodeAtOffset(root, sel.start);
  const to = nodeAtOffset(root, sel.end);
  const selection = window.getSelection?.();
  if (!from || !to || !selection) return;
  const range = document.createRange();
  range.setStart(from.node, from.offset);
  range.setEnd(to.node, to.offset);
  selection.removeAllRanges();
  selection.addRange(range);
  selectionMemo = null;
}

/**
 * In page mode the model delivers HTML. That never goes straight into the DOM:
 * the sanitizer keeps only the allowed tags and layout classes. Half-received
 * markup is no problem — the parser closes open tags itself, so the page builds
 * itself up while streaming.
 *
 * The render goes into a detached fragment first and is then patched into the
 * live answer (`patchChildren`) instead of replacing it: see `dom-patch.js` for
 * why and what it measured. `streaming` is set for the renders in between; the
 * final one in `finish()` renders the text as it really is.
 */
function renderAnswer({ streaming = false } = {}) {
  const root = state.mode === 'page' ? els.page : els.answer;
  const saved = captureInteraction(root);
  let fragment;
  if (state.mode === 'page') {
    fragment = sanitizeHtml(stripCodeFence(state.raw));
  } else {
    const template = document.createElement('template');
    template.innerHTML = renderMarkdown(state.raw, state.citations.length, { streaming });
    fragment = template.content;
  }
  const links = $$('a[href^="#source-"]', fragment);
  const references = links.map((link) => Number(citeNumber({ href: link.getAttribute('href') })));
  const numbered = numberCitations(state.citations, references);
  for (let i = 0; i < links.length; i++) {
    const n = numbered.numbers.get(references[i]);
    if (n === undefined) {
      // A number with no passage behind it points nowhere; left as a link it
      // looked like a citation that did nothing when clicked.
      links[i].replaceWith(document.createTextNode(links[i].textContent));
      continue;
    }
    links[i].textContent = String(n);
    links[i].href = `#source-${n}`;
    links[i].dataset.cite = String(n);
    links[i].classList.add(state.mode === 'page' ? 'ref' : 'cite');
  }
  // In a screen reader a citation is otherwise announced as just "link, 2". The
  // sanitizer strips `aria-label`, so this has to happen after sanitizing — and
  // on the fragment, before patching: set on the live nodes afterwards, every
  // chip would differ from its fresh copy and be replaced on every render.
  for (const ref of $$('.ref, .cite', fragment)) {
    if (!ref.getAttribute('aria-label')) {
      ref.setAttribute('aria-label', translate('source.aria', { n: ref.textContent }));
    }
  }
  patchChildren(root, fragment);
  state.citedPages = numbered.citations;
  state.citationNumbers = numbered.numbers;
  // After the labels: focusing a link the screen reader has yet to be told the
  // name of announces the bare number again.
  restoreInteraction(root, saved);
}

/**
 * Parsing the full output again on every token becomes noticeable on long
 * answers. The interval grows with the cost of a render: see `renderDelay`.
 */
let renderTimer = null;
let lastRenderMs = 0;
function scheduleRender() {
  if (renderTimer !== null) return;
  renderTimer = setTimeout(() => {
    renderTimer = null;
    const started = performance.now();
    renderAnswer({ streaming: true });
    lastRenderMs = performance.now() - started;
  }, renderDelay(lastRenderMs));
}

/**
 * `failed` says the server named a cause and `showError` has put it on screen;
 * without it a stream that stops is read as a dropped connection.
 */
function finish(stream, { complete = true, failed = false, cancelled = false } = {}) {
  stream.close();
  if (state.stream !== stream) return;
  state.stream = null;
  els.body.dataset.busy = 'false';
  clearTimeout(renderTimer);
  renderTimer = null;
  try {
    renderAnswer();
  } catch (err) {
    console.error(err);
    showError(translate('error.internal'));
  }
  const hasText = Boolean(state.raw);
  // Even if the final render failed, keep the sources of the last good render.
  // Nothing is put below the answer until it stops growing. An answer a source
  // change cut off gets no list: it is not the answer to anything.
  const listed = cancelled ? [] : listedCitations(state.citations, state.citedPages, hasText);
  renderCitations(listed);

  // The number of *pages*, not of chunks. The list underneath runs through
  // `groupByPage`, so four passages out of one manual are one row — and the
  // status said "assembled from 8 sources" above three of them.
  const common = { complete, failed, cancelled, hasText, citationCount: groupByPage(listed).length };
  const refs = finishState({ ...common, mode: 'refs' });
  const page = finishState({ ...common, mode: 'page' });
  field('cancelled').forEach((el) => (el.hidden = !refs.showCancelled));
  els.answer.setAttribute('aria-busy', 'false');
  els.answerStatus.textContent = translate(refs.statusKey, { n: refs.n });
  els.answerActions.hidden = !refs.showActions;

  els.page.setAttribute('aria-busy', 'false');
  els.pageStatus.textContent = translate(page.statusKey, { n: page.n });
  els.pageFoot.hidden = !page.showFoot;
}

/**
 * The server speaks English — that is the language of the API — but the visitor
 * reads the site in their own language. If the error carries a `code`, we look
 * that up; if `i18n.js` does not know it, the English text from the server
 * stays.
 *
 * That fallback is deliberately not a bare key on screen: a new error code from
 * a newer server should give a readable sentence, not "error.toolong".
 *
 * `error` may also be a bare string, for the messages the UI makes itself.
 */
function showError(error) {
  const target = state.mode === 'page' ? els.pageError : els.error;
  target.textContent = errorText(error, {
    knows: (code) => t(state.language, code) !== code,
    translate,
  });
  target.hidden = false;
}

/**
 * The source list under the answer: one clickable row per page, with the title
 * if there is one and otherwise the URL itself. This used to hold a card per
 * chunk with heading, chunk text and URL; then the same page appears in it four
 * times and the question "where does this come from?" drowns in the content you
 * have just read.
 *
 * Both modes share this list, but it only ever lives in one panel: the `source-N`
 * ids that the citations in the answer jump to have to stay unique.
 */
function renderCitations(citations) {
  const target = state.mode === 'page' ? els.pageSources : els.sources;
  els.sources.innerHTML = '';
  els.pageSources.innerHTML = '';
  els.sourcesTitle.hidden = citations.length === 0;
  els.pageFoot.hidden = citations.length === 0;

  for (const page of groupByPage(citations)) {
    const li = document.createElement('li');
    const a = document.createElement('a');
    a.className = 'source';
    // The first citation carries the id; the rest hang as an empty anchor in the
    // same row, so that a click on [3] also ends up here.
    a.id = `source-${page.numbers[0]}`;
    // The URL comes from outside and becomes an href here. A scheme of its own
    // is allowed — a second brain links with `obsidian://` — but anything a
    // browser executes or embeds is not. Same denylist as in `src/upload.ts`;
    // the server's is the real boundary, this one is the second.
    const href = safeSourceHref(page.url);
    if (href) a.href = href;
    a.target = '_blank';
    a.rel = 'noopener';
    const title = Object.assign(document.createElement('span'), {
      className: 'source-title',
      // Without a title the URL is the only thing to hold on to, and then it is
      // the text.
      textContent: page.title || page.url,
    });
    a.append(
      Object.assign(document.createElement('span'), {
        className: 'source-n',
        textContent: page.numbers.join(', '),
      }),
      title,
    );
    // Only with multiple sources: with one source every row says the same thing,
    // and then it is noise instead of answer. Two sources can both have a page
    // "Aan de slag", and then this is the only way to see where a source comes
    // from.
    if (page.source && (page.sourceId === 'sitemind-help' || (state.config?.sources?.length ?? 0) > 1)) {
      a.append(
        Object.assign(document.createElement('span'), {
          className: 'source-origin',
          textContent: page.source,
        }),
      );
    }
    // Inside the title, not as a sibling of the source name. As a direct child
    // of the row they are flex items: zero wide, but the `gap` of 8px does count
    // between them, so every extra citation pushed the source name another 8px
    // to the left. Measured with four numbers: a 37px gap on the right instead
    // of 13px, and then the right margin seems to jump around from row to row.
    for (const n of page.numbers.slice(1)) {
      title.append(
        Object.assign(document.createElement('span'), { className: 'source-anchor', id: `source-${n}` }),
      );
    }
    li.append(a);
    target.append(li);
  }
}

/* ---------------- index status ---------------- */

/**
 * The size of the index. There is no progress left to show: the app fetches
 * nothing itself, so nothing can be running here. An empty index therefore does
 * not mean "still busy" but "nothing has been pushed yet", and that is a
 * different message.
 */
function renderIndex(stats) {
  if (!stats) return;

  els.pill.hidden = false;
  els.pill.textContent = translate('index.pill', {
    'pages': stats.pages,
    chunks: stats.chunks,
  });

  const meta = $('[data-field="home-meta"]');
  if (!meta) return;
  meta.textContent =
    stats.chunks === 0
      ? translate('index.empty')
      : [
          translate('index.ready', { 'pages': stats.pages, chunks: stats.chunks }),
          state.config?.chatModel,
          // Without vectors it only finds what you type literally. Keeping quiet
          // about that makes a thin answer look like the model's fault while it
          // is the search half that is missing.
          state.config?.searchMode === 'keyword' ? translate('index.keyword') : null,
        ]
          .filter(Boolean)
          .join(' · ');
}

function renderOllama(status) {
  if (!status) return;
  els.offline.hidden = status.ok;
  if (status.ok) $('[data-field="reconnect-error"]').hidden = true;
  if (!status.ok) {
    // It may be Ollama, it may be a vLLM. "No connection to Ollama" sent you to
    // the wrong machine when you had a remote chat server.
    const who = status.chatProtocol === 'openai' ? translate('offline.model') : 'Ollama';
    els.offlineTitle.textContent = translate('offline.title', { who: who, host: status.host });
    els.offlineText.textContent = [status.message, status.hint].filter(Boolean).join(' — ');
  }
}

/** The latest readings, so that a language switch can draw them again. */
let latestStats = null;
let latestOllama = null;

/** Everything that carries translated text but does not come from the HTML. */
function renderStatus() {
  if (latestOllama) renderOllama(latestOllama);
  if (latestStats) renderIndex(latestStats);
}

/** The poll that is on its way, so a second one waits for it instead of racing it. */
let statusRequest = null;

/**
 * `force` is for the moments something has just changed — an error in the
 * stream, the Reconnect button: those poll even from a hidden tab, and after a
 * poll already on its way rather than sharing its answer, which may predate
 * the change. The interval polls only a visible tab and never twice at once.
 */
function refreshStatus({ force = false } = {}) {
  const inFlight = statusRequest !== null;
  if (force && inFlight) return statusRequest.then(() => refreshStatus({ force }));
  if (!force && !shouldPollStatus({ hidden: document.hidden, inFlight })) return statusRequest ?? Promise.resolve();
  statusRequest = (async () => {
    try {
      const data = await readJson(await fetch('/api/status'));
      latestStats = data.index;
      latestOllama = data.ollama;
      renderOllama(data.ollama);
      renderIndex(data.index);
    } catch {
      /* server not ready yet, or it answered with an error; the next poll corrects this by itself */
    } finally {
      statusRequest = null;
    }
  })();
  return statusRequest;
}

// Two things change while the page is open: the model server can come up and
// drop out, and content can be pushed. For both of these this is the only
// signal — there is no progress stream any more, because the app does not index
// by itself.
setInterval(() => void refreshStatus(), 15_000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void refreshStatus();
});

/* ---------------- statistics ---------------- */

/** Thousands with a space: more readable than 812394 and language-neutral. */
const formatNumber = (n) => Math.round(n).toLocaleString(state.language);

/** A date, short and in the visitor's language; `null` becomes "never". */
function formatDate(ms) {
  if (!ms) return translate('stats.never');
  return new Date(ms).toLocaleDateString(state.language, { year: 'numeric', month: 'short', day: 'numeric' });
}

function cell(text, cssClass) {
  const td = document.createElement('td');
  if (cssClass) td.className = cssClass;
  td.textContent = text;
  return td;
}

/**
 * Builds the table. Also called again on a language switch, so it may not hold
 * any state outside `state.statsData`.
 */
function renderStats() {
  const data = state.statsData;
  if (!els.statsBody) return;
  els.statsBody.replaceChildren();
  if (!data) {
    els.statsBody.append(
      Object.assign(document.createElement('p'), { className: 'muted', textContent: translate('stats.failed') }),
    );
    return;
  }

  const totalChunks = data.index.chunks;
  const totalPages = data.index.pages;
  const cards = [
    [translate('stats.pages'), formatNumber(totalPages)],
    [translate('stats.chunks'), formatNumber(totalChunks)],
    [translate('stats.perpage'), totalPages ? (totalChunks / totalPages).toFixed(1) : '—'],
    [translate('stats.sources'), formatNumber(data.sources.length)],
    [translate('stats.model'), data.embedModel ?? '—'],
    [translate('stats.searchmode'), translate(`stats.${data.searchMode}`)],
  ];
  const grid = document.createElement('div');
  grid.className = 'stats-grid';
  for (const [label, value] of cards) {
    const card = document.createElement('div');
    card.className = 'stats-card';
    card.append(
      Object.assign(document.createElement('span'), { className: 'stats-label', textContent: label }),
      Object.assign(document.createElement('span'), { className: 'stats-value', textContent: value }),
    );
    grid.append(card);
  }
  els.statsBody.append(grid);

  const table = document.createElement('table');
  table.className = 'stats-table';
  const headRow = document.createElement('tr');
  for (const [label, cssClass] of [
    [translate('stats.source'), ''],
    [translate('stats.pages'), 'num'],
    [translate('stats.chunks'), 'num'],
    [translate('stats.perpage'), 'num'],
    [translate('stats.updated'), 'num'],
    [translate('stats.uploaded'), 'num'],
  ]) {
    const th = document.createElement('th');
    if (cssClass) th.className = cssClass;
    th.textContent = label;
    headRow.append(th);
  }
  const thead = document.createElement('thead');
  thead.append(headRow);
  table.append(thead);

  const body = document.createElement('tbody');
  for (const source of data.sources) {
    const tr = document.createElement('tr');
    const nameCell = document.createElement('td');
    nameCell.append(Object.assign(document.createElement('span'), { className: 'stats-source', textContent: source.title }));
    // The id alongside it: that is what you type on the command line and put in
    // the config, and it often differs from the title.
    nameCell.append(Object.assign(document.createElement('code'), { textContent: source.id }));
    if (!source.inConfig) {
      const warning = Object.assign(document.createElement('span'), {
        className: 'stats-warn',
        textContent: translate('stats.notinconfig'),
      });
      nameCell.append(warning);
    }
    if (source.withoutDate > 0) {
      nameCell.append(
        Object.assign(document.createElement('span'), {
          className: 'stats-note',
          textContent: translate('stats.undated', { n: formatNumber(source.withoutDate) }),
        }),
      );
    }
    tr.append(nameCell);
    if (source.pages === 0) {
      const empty = cell(translate('stats.empty'), 'num muted');
      empty.colSpan = 5;
      tr.append(empty);
    } else {
      tr.append(
        cell(formatNumber(source.pages), 'num'),
        cell(formatNumber(source.chunks), 'num'),
        cell(source.chunksPerPage.toFixed(1), 'num'),
        cell(formatDate(source.newestUpdate), 'num'),
        cell(formatDate(source.lastUpload), 'num'),
      );
    }
    body.append(tr);
  }
  table.append(body);
  els.statsBody.append(table);
}

/**
 * Update the hash with `replaceState` and not with `location.hash = …`. The
 * latter fires `popstate`, and `route()` would then put the whole question to
 * the model again — the same reason as with highlighting a source.
 */
function setHash(value) {
  const url = new URL(location.href);
  url.hash = value;
  history.replaceState(history.state, '', url);
}

/**
 * Everything the sheet covers. `aria-modal="true"` is a promise to a screen
 * reader and nothing more: the browser kept every background control tabbable,
 * so Tab walked straight out of the dialog into the search field behind it.
 * `inert` is the part that makes the promise true — it takes the subtree out of
 * the tab order and out of the accessibility tree in one go.
 *
 * The offline bar is in this list too: it sits outside `main` and carries a
 * Reconnect button, so it is background exactly like the rest.
 */
const behindTheSheet = () => [$('.topbar'), $('main'), els.offline].filter(Boolean);

/** Who opened the sheet, so Escape can hand focus back instead of to `<body>`. */
let statsOpener = null;
const statsGate = latestRequest();

async function showStats() {
  if (!els.stats.hidden) return;
  statsOpener = document.activeElement;
  els.stats.hidden = false;
  for (const el of behindTheSheet()) el.inert = true;
  if (location.hash !== '#stats') setHash('stats');
  $('.sheet-card', els.stats)?.focus();
  const req = statsGate.start();
  let data = null;
  try {
    data = await readJson(await fetch('/api/stats', { signal: req.signal }));
  } catch {
    data = null;
  }
  if (!req.current()) return;
  state.statsData = data;
  renderStats();
}

function closeStats() {
  statsGate.cancel();
  els.stats.hidden = true;
  // Clear `inert` before the focus call: the button that opened the sheet is in
  // the header, and focusing an inert element does nothing at all.
  for (const el of behindTheSheet()) el.inert = false;
  if (location.hash === '#stats') setHash('');
  statsOpener?.focus?.();
  statsOpener = null;
}

document.addEventListener('click', (event) => {
  if (!els.stats) return;
  if (event.target.closest?.('[data-action="stats"]')) return void showStats();
  if (event.target.closest?.('[data-action="stats-close"]')) return closeStats();
  // Clicking next to the card closes it; on it does not.
  if (!els.stats.hidden && event.target === els.stats) closeStats();
});

/**
 * Escape closes whatever is open, topmost first, and puts focus back on the
 * control that opened it. It used to know only the statistics sheet: both
 * dropdowns stayed open on Escape, and since focus never entered them there was
 * no way out of either with a keyboard at all.
 */
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (els.stats && !els.stats.hidden) return closeStats();
  if (els.langpickMenu && !els.langpickMenu.hidden) {
    toggleLangPick(false);
    return void $('[data-action="langpick"]')?.focus();
  }
  if (els.sourcepickMenu && !els.sourcepickMenu.hidden) {
    toggleSourcePick(false);
    return void $('[data-action="sourcepick"]')?.focus();
  }
});

/* ---------------- events ---------------- */

for (const form of $$('.search')) {
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const question = $('.search-input', form).value.trim();
    if (question && question !== currentQuery()) navigate(question);
    else if (question) ask(question);
  });
}

$('[data-action="home"]')?.addEventListener('click', () => navigate(''));

$('[data-action="reconnect"]')?.addEventListener('click', async (event) => {
  const button = event.currentTarget;
  // Do not remember the text but the key: if the language switches while we are
  // connecting, the old text would come back.
  const restore = () => (button.textContent = translate('reconnect'));
  const error = $('[data-field="reconnect-error"]');
  error.hidden = true;
  button.disabled = true;
  button.textContent = translate('reconnect.working');
  try {
    const response = await fetch('/api/ollama/reconnect', { method: 'POST' });
    const outcome = reconnectOutcome(response.status);
    if (outcome === 'error') throw new Error(`HTTP ${response.status}`);
    if (outcome === 'render') renderOllama(await response.json());
    await refreshStatus({ force: true });
  } catch {
    // Without a catch the button flickered and nothing changed: `refreshStatus`
    // swallows its own error, so the offline panel kept showing the old message.
    // The button looked broken while it was doing its job perfectly well.
    error.hidden = false;
  } finally {
    button.disabled = false;
    restore();
  }
});

$('[data-action="copy"]')?.addEventListener('click', async (event) => {
  // Read currentTarget before the await: after it the event is handled and null.
  const button = event.currentTarget;
  try {
    // The Markdown the model wrote, with the numbers the screen shows. The
    // rendered text dropped the brackets and every bit of Markdown.
    await navigator.clipboard.writeText(renumberCitations(state.raw, state.citationNumbers));
    button.textContent = translate('copy.done');
  } catch {
    // Outside a secure context the clipboard API does not exist.
    button.textContent = translate('copy.failed');
  }
  setTimeout(() => (button.textContent = translate('copy')), 1500);
});

/** How long the highlighted source row stays lit up. */
const HIGHLIGHT_MS = 3200;
let highlightTimer = null;

/**
 * Puts the highlighted source row in the spotlight. Without this, a jump of
 * forty rows lands "somewhere in the middle" and the reader has to work out for
 * themselves which of eight rows belongs to the number they clicked.
 *
 * Note the element that comes in: with `[3]` to a page that also produced `[1]`,
 * that is the empty `span.source-anchor` inside the row — not the row itself.
 * Hence `closest('.source')`.
 */
function highlightSource(anchor) {
  const row = anchor.closest?.('.source') ?? anchor;
  clearTimeout(highlightTimer);
  for (const previous of document.querySelectorAll('.source.highlighted')) {
    previous.classList.remove('highlighted');
  }
  // Clicking the same number twice must light it up again. Without this forced
  // reflow the browser sees removing-and-re-adding within one frame as "nothing
  // has changed" and visibly nothing happens.
  void row.offsetWidth;
  row.classList.add('highlighted');
  highlightTimer = setTimeout(() => row.classList.remove('highlighted'), HIGHLIGHT_MS);
  return row;
}

// Clicking a citation scrolls to the matching row and lights it up: `.cite` in
// reference mode, `.ref` in the page built by the model.
document.addEventListener('click', (event) => {
  const cite = event.target.closest?.('.cite, .ref');
  if (!cite) return;
  const number = citeNumber({ dataCite: cite.dataset.cite, href: cite.getAttribute('href') });
  if (!number) return;
  event.preventDefault();
  const anchor = document.getElementById(`source-${number}`);
  // During streaming the source list is not there yet. Then do nothing — and
  // certainly do not point the URL at an anchor that goes nowhere.
  if (!anchor) return;
  const row = highlightSource(anchor);
  // Anyone who has set "reduce motion" does not want an animated jump here either.
  const smooth = !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  row.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'center' });
  // replaceState, not location.hash: otherwise the back button produces a
  // popstate and the whole question is put to the model again.
  history.replaceState(history.state, '', `#source-${number}`);
});

window.addEventListener('popstate', () => {
  if (!els.stats.hidden && location.hash !== '#stats') closeStats();
  route();
  if (location.hash === '#stats') void showStats();
});

/* ---------------- language choice ---------------- */

const LANGUAGE_KEY = 'sitemind.taal';

/**
 * The language, in order of authority: what is in the URL (so that a shared link
 * gives the same answer), then what this visitor chose earlier, then the
 * language of their browser if we speak it, and otherwise Dutch.
 */
function initialLanguage() {
  let stored = null;
  try {
    stored = localStorage.getItem(LANGUAGE_KEY);
  } catch {
    // Private mode or blocked storage; then just the browserLanguage.
  }
  return pickLanguage({
    fromUrl: new URLSearchParams(location.search).get('lang'),
    stored,
    browserLanguages: navigator.languages ?? [navigator.language],
  }, { isLanguage, browserLanguage, fallback: DEFAULT_LANGUAGE });
}

/**
 * Converts every marked-up text. `data-i18n` replaces the content,
 * `data-i18n-attr="placeholder:key,aria-label:key"` the attributes —
 * the latter because a placeholder and an aria-label deserve translating just as
 * much, and are exactly what does not stand out when they are not.
 */
function applyLanguage() {
  document.documentElement.lang = state.language;
  for (const el of $$('[data-i18n]')) el.textContent = translate(el.dataset.i18n);
  for (const el of $$('[data-i18n-attr]')) {
    for (const [attr, key] of parseI18nAttrs(el.dataset.i18nAttr)) {
      el.setAttribute(attr, translate(key));
    }
  }
  // These two carry translated text that does not come from the HTML. Note:
  // rebuild, not just update — `syncSourcePick` touches the checkboxes and the
  // button, but not the row "All sources" inside the menu. That one was set once
  // when the config was loaded and stayed in the old language afterwards.
  if (state.config?.sources) renderSourcePick(state.config.sources);
  // The statistics table is built in JS and so is not in the HTML; without this
  // line it stays in the old language after a language switch.
  if (els.stats && !els.stats.hidden) renderStats();
  renderStatus();
}

function renderLangPick() {
  if (!els.langpickMenu) return;
  els.langpickMenu.replaceChildren();
  for (const language of LANGUAGES) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'langpick-item';
    // Not `menuitemradio`: that role belongs to a `role="menu"` and promises the
    // APG menu keys, which this dropdown never had. `aria-pressed` on an
    // ordinary button says the same thing ("this one is on") with keys that
    // really work — Tab to it, Enter or Space to pick it.
    button.dataset.lang = language.code;
    button.setAttribute('aria-pressed', String(language.code === state.language));
    button.append(
      Object.assign(document.createElement('span'), { className: 'langpick-flag', textContent: language.flag }),
      Object.assign(document.createElement('span'), { textContent: language.label }),
    );
    els.langpickMenu.append(button);
  }
  els.langpickFlag.textContent = LANGUAGES.find((l) => l.code === state.language)?.flag ?? '';
}

/**
 * The first thing in a menu that can take focus. Opening a dropdown and leaving
 * focus on the button means a keyboard user has to guess that Tab now leads
 * somewhere new; this way the menu is simply where you are.
 */
function focusFirstIn(menu) {
  $('button, input, a[href]', menu)?.focus();
}

function toggleLangPick(open) {
  const visible = open ?? els.langpickMenu.hidden;
  els.langpickMenu.hidden = !visible;
  $('[data-action="langpick"]')?.setAttribute('aria-expanded', String(visible));
  if (visible) focusFirstIn(els.langpickMenu);
}

function chooseLanguage(code) {
  // Closing puts focus back on the button: `renderLangPick()` below throws away
  // the very item that was just clicked, and without this focus falls to
  // `<body>` — the same dead end Escape used to leave you in.
  const closeAndReturn = () => {
    toggleLangPick(false);
    $('[data-action="langpick"]')?.focus();
  };
  if (!isLanguage(code) || code === state.language) return closeAndReturn();
  state.language = code;
  try {
    localStorage.setItem(LANGUAGE_KEY, code);
  } catch {
    // We cannot remember it; the choice then only holds for this session.
  }
  renderLangPick();
  applyLanguage();
  closeAndReturn();

  // If an answer is on screen, it is still written in the old language. Asking
  // again is the only honest thing: a half-translated page with a German button
  // bar above a Dutch answer is worse than waiting.
  if (state.question && els.body.dataset.view === 'results') {
    navigate(state.question, { replace: true });
  } else {
    const url = new URL(location.href);
    url.searchParams.set('lang', code);
    history.replaceState(history.state, '', url);
  }
}

document.addEventListener('click', (event) => {
  if (!els.langpick) return;
  if (event.target.closest?.('[data-action="langpick"]')) return toggleLangPick();
  const choice = event.target.closest?.('[data-lang]');
  if (choice) return chooseLanguage(choice.dataset.lang);
  if (!event.target.closest?.('.langpick')) toggleLangPick(false);
});

/* ---------------- source choice ---------------- */

/**
 * The label on the button. Three cases, and the middle one is the reason this is
 * not an ordinary `<select multiple>`: with exactly one site you want to see
 * which one, with more a count is enough and a list would make the bar expand.
 */
/**
 * Builds the dropdown menu. Once per config load; after that only the checkboxes
 * and the label are updated, so that an open menu is not rebuilt under your
 * hands.
 */
function renderSourcePick(sources) {
  // A choice out of one is no choice; then the button stays away.
  if (!els.sourcepick || sources.length < 2) return;
  els.sourcepick.hidden = false;
  els.sourcepickMenu.replaceChildren();

  const addRow = (key, title, cssClass) => {
    const label = document.createElement('label');
    label.className = `sourcepick-item${cssClass ? ` ${cssClass}` : ''}`;
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.dataset.source = key;
    const span = document.createElement('span');
    span.textContent = title;
    label.append(input, span);
    els.sourcepickMenu.append(label);
    return input;
  };

  addRow('*', translate('sources.all'), 'sourcepick-all');
  for (const source of sources) addRow(source.id, source.title);
  syncSourcePick(sources);
}

/** Sets the checkboxes and the label to the current `state.sources`. */
function syncSourcePick(sources) {
  if (!els.sourcepick || els.sourcepick.hidden) return;
  const checks = checkedState(state.sources, sources.map((s) => s.id));
  for (const input of $$('input[data-source]', els.sourcepickMenu)) {
    input.checked = Boolean(checks.get(input.dataset.source));
  }
  els.sourcepickLabel.textContent = sourcePickLabel(state.sources, sources, translate);
}

function toggleSourcePick(open) {
  const button = $('[data-action="sourcepick"]');
  const visible = open ?? els.sourcepickMenu.hidden;
  els.sourcepickMenu.hidden = !visible;
  button?.setAttribute('aria-expanded', String(visible));
  if (visible) focusFirstIn(els.sourcepickMenu);
  // Closing the menu is the visitor saying the selection is done.
  else sourceSettle.flush();
}

document.addEventListener('click', (event) => {
  if (!els.sourcepick || els.sourcepick.hidden) return;

  if (event.target.closest?.('[data-action="sourcepick"]')) {
    toggleSourcePick();
    return;
  }
  // Clicked outside the menu: close it. Inside the menu precisely not — that is
  // where you tick several checkboxes one after another.
  if (!event.target.closest?.('.sourcepick')) toggleSourcePick(false);
});

/**
 * What a settled source change does; see `sourceChangeAction`. It runs once
 * per burst of ticks (`sourceSettle`), not per tick: per tick, the first one
 * under a finished answer asked again and the second found that new answer
 * running and cut it off.
 */
function applySourceChange() {
  const action = sourceChangeAction({
    busy: Boolean(state.stream), cancelled: state.cancelled,
    question: state.question, view: els.body.dataset.view,
  });
  if (action === 'reask') {
    // The checkbox already replaced the URL. Refresh without moving focus out
    // of an open picker halfway through a keyboard selection.
    route({ focusAnswer: !els.sourcepickMenu.contains(document.activeElement) });
  } else if (action === 'stop') {
    // Closing the EventSource drops the connection, and that stops the search
    // and the generation on the server.
    state.cancelled = true;
    finish(state.stream, { complete: false, cancelled: true });
  }
}

const sourceSettle = sourceChangeSettler({ apply: applySourceChange });

els.sourcepickMenu?.addEventListener('change', (event) => {
  const input = event.target;
  if (!input.dataset?.source) return;
  const sources = state.config?.sources ?? [];
  const allIds = sources.map((s) => s.id);

  const selected = nextSources(allIds, state.sources, input.dataset.source, input.checked);
  state.sources = selected;
  syncSourcePick(sources);

  // The URL and the links follow every tick at once, so a new question asked
  // in the meantime takes the selection along; acting on it waits.
  const url = new URL(location.href);
  if (selected?.size) url.searchParams.set('sources', [...selected].join(','));
  else url.searchParams.delete('sources');
  history.replaceState(history.state, '', url);
  if (state.question) setModeLinks(state.question, selected);
  sourceSettle.change();
});

// Element listeners, ahead of the document listener that closes the menu: a
// click here asks again itself, so the pending change has nothing left to do.
for (const button of $$('[data-action="reask"]')) {
  button.addEventListener('click', () => {
    if (state.question) ask(state.question);
  });
}

/* ---------------- start ---------------- */

// The source choice from the URL must come before `route()`: `ask()` reads it,
// and on the home screen (no `?q=`) it would otherwise never end up in `state` —
// and then the button says "All sources" while the URL says something else.
state.sources = currentSources();
// The language before everything else: `route()` may ask a question right away,
// and that one goes out with a language. If it came after, the first answer
// would be Dutch.
state.language = initialLanguage();
renderLangPick();
applyLanguage();

// First put the right view in place, only then fetch anything. The other way
// around, a shared link with `?q=…` showed the home screen for as long as the
// config and the status were on their way — the wrong screen for two round
// trips, and the question only set off after that. `ask()` does not need the
// config; it fills in the model name at most, and that happens below anyway.
route();

// If this fails, the rest of the page must not be left as a blank screen:
// searching works without the config too, only without a title and site list.
try {
  const config = await readJson(await fetch('/api/config'));
  state.config = config;
  const logout = $('[data-auth-logout]');
  if (logout) logout.hidden = !config.authEnabled;
  // `state.sources` was read before the config was there; now unknown ids can go.
  state.sources = currentSources();
  setText('title', config.title);
  setText('subtitle', config.subtitle);
  // With a question on screen the title stays "<question> — <site name>"; only
  // the site half was still the fallback, because `ask()` ran before this fetch
  // came back.
  setDocumentTitle(currentQuery());
  // The model name was not there yet when the question started.
  if (!$('[data-field="model"]')?.textContent) setText('model', config.chatModel ?? '');

  // A source id is no longer an address but a name you chose, so there is
  // nothing to click here; only the title.
  const list = $('[data-field="source-list"]');
  for (const source of config.sources) {
    const li = document.createElement('li');
    li.textContent = source.title;
    list?.append(li);
  }
  renderSourcePick(config.sources);
} catch {
  const meta = $('[data-field="home-meta"]');
  if (meta) meta.textContent = translate('server.quiet');
}

await refreshStatus();

// A shared link with #stats opens the panel right away; that makes a statistics
// page bookmarkable and shareable.
if (location.hash === '#stats') void showStats();

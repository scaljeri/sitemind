import { sameSources, questionUrl } from './route-state.js';
import { renderMarkdown } from './markdown.js';
import { groupByPage } from './citations.js';
import { sanitizeHtml } from './sanitize.js';
import { TALEN, STANDAARDTAAL, browsertaal, isTaal, t } from './i18n.js';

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
   * De verwijzingen onder het antwoord dat nú in beeld staat. Heet `citations`
   * en niet `sources`: dat laatste is het bronfilter hieronder, en met twee
   * velden van dezelfde naam wint de laatste — dan wist `ask()` je filter.
   */
  citations: [],
  stream: null,
  config: null,
  mode: 'page',
  question: '',
  /**
   * De gekozen bron-id's, of `null` voor "alle". Bewust `null` en niet de
   * volledige lijst: zo telt een bron die er later bijkomt vanzelf mee, en
   * blijft de URL van een gedeelde link kort.
   */
  sources: null,
  /** De taal van de interface én van het antwoord dat het model schrijft. */
  taal: STANDAARDTAAL,
  /**
   * De taal waarin het antwoord dat nú in beeld staat geschreven is. Apart van
   * `taal`, want die is al bijgewerkt op het moment dat `route()` moet
   * beslissen of er opnieuw gevraagd moet worden.
   */
  antwoordTaal: null,
  antwoordSources: null,
  /** Het laatst opgehaalde antwoord van `/api/stats`; `null` = ophalen mislukt. */
  statsData: null,
};

/** Korter dan `t(state.taal, …)` op vijfentwintig plekken. */
const vert = (sleutel, waarden) => t(state.taal, sleutel, waarden);

/* ---------------- routing ---------------- */

function showHome() {
  els.body.dataset.view = 'home';
  document.title = state.config?.title ?? 'SiteMind';
  $$('.search-input').forEach((el) => (el.value = ''));
  $('[data-form="hero"] .search-input')?.focus();
}

function currentQuery() {
  return new URLSearchParams(location.search).get('q')?.trim() ?? '';
}

/**
 * Standaard bouwt het model de pagina zelf; `?refs=true` geeft het kale
 * antwoord met bronkaarten. `?self=true` is de expliciete vorm van de standaard
 * en bestaat vooral om een link ondubbelzinnig te kunnen maken.
 */
function currentMode() {
  const params = new URLSearchParams(location.search);
  // Beide vormen, net als `parseMode` in src/answer.ts. Kende de client alleen
  // `?refs=true`, dan bleef `state.mode === currentMode()` op een `?mode=refs`-
  // link permanent onwaar — en dan stelde élke terug- of vooruit-klik de hele
  // vraag opnieuw aan het model. Precies wat die wachter moest voorkomen.
  if (params.get('refs') === 'true' || params.get('mode') === 'refs') return 'refs';
  return 'page';
}

/** De bronkeuze uit de URL; ontbreekt hij, dan is het alles. */
function currentSources() {
  const raw = new URLSearchParams(location.search).get('sources');
  if (!raw?.trim()) return null;
  const keys = raw.split(',').map((k) => k.trim()).filter(Boolean);
  return keys.length ? new Set(keys) : null;
}

function navigate(question, { replace = false, mode = currentMode(), sources = state.sources } = {}) {
  const url = questionUrl(location.pathname, question, mode, state.taal, sources);
  history[replace ? 'replaceState' : 'pushState']({ q: question }, '', url);
  route();
}

function route() {
  const language = new URLSearchParams(location.search).get('lang');
  if (isTaal(language) && language !== state.taal) {
    state.taal = language;
    renderLangPick();
    pasTaalToe();
  }
  const q = currentQuery();
  // Dezelfde vraag die al in beeld staat niet opnieuw stellen. Een
  // fragmentnavigatie (een `#anker` uit de pagina, of de terug-knop erna) vuurt
  // `popstate`, en dat wiste de pagina en stuurde de hele vraag opnieuw naar
  // het model — een volledige generatie voor een klik die nergens heen ging.
  // Ook de taal telt mee. Zonder dat keerde `route()` na een taalwissel meteen
  // terug — zelfde vraag, zelfde modus, zelfde bronnen — en bleef het antwoord in
  // de oude taal staan terwijl de knoppen eromheen wél waren vertaald. Dat is
  // precies het soort halve wissel dat eruitziet als een kapotte vertaling.
  if (
    q &&
    q === state.question &&
    state.mode === currentMode() &&
    sameSources(state.antwoordSources, currentSources()) &&
    state.antwoordTaal === state.taal &&
    els.body.dataset.view === 'results'
  ) {
    return;
  }
  if (!q) {
    state.stream?.close();
    state.stream = null;
    state.antwoordTaal = null;
    els.body.dataset.busy = 'false';
    showHome();
    return;
  }
  ask(q);
}

/* ---------------- vraag stellen ---------------- */

function ask(question) {
  state.stream?.close();
  state.question = question;
  state.sources = currentSources();
  state.antwoordSources = state.sources ? new Set(state.sources) : null;
  // Vastleggen wélke taal dit antwoord krijgt; `route()` vergelijkt daarop.
  state.antwoordTaal = state.taal;
  state.raw = '';
  state.citations = [];
  state.mode = currentMode();
  if (state.config?.sources) syncSourcePick(state.config.sources);

  els.body.dataset.view = 'results';
  els.body.dataset.mode = state.mode;
  els.body.dataset.busy = 'true';
  document.title = `${question} — ${state.config?.title ?? 'SiteMind'}`;
  setText('question', question);
  setText('model', state.config?.chatModel ?? '');

  els.answer.innerHTML = '';
  els.answer.setAttribute('aria-busy', 'true');
  els.answerStatus.textContent = vert('antwoord.bezig');
  els.sources.innerHTML = '';
  els.sourcesTitle.hidden = true;
  els.error.hidden = true;
  els.answerActions.hidden = true;

  els.page.replaceChildren();
  els.page.setAttribute('aria-busy', 'true');
  els.pageStatus.textContent = vert('pagina.bezig');
  els.pageSources.innerHTML = '';
  els.pageFoot.hidden = true;
  els.pageError.hidden = true;
  els.refsLink.href = questionUrl(location.pathname, question, 'refs', state.taal, state.sources);
  els.pageLink.href = questionUrl(location.pathname, question, 'page', state.taal, state.sources);

  $$('.search-input').forEach((el) => (el.value = question));
  window.scrollTo({ top: 0 });
  // Het hero-formulier verdwijnt bij deze wissel; zonder dit valt de focus
  // terug op <body> en weet een schermlezer niet dat er iets veranderd is.
  $(state.mode === 'page' ? '[data-panel="page"]' : '[data-field="question"]')?.focus?.();

  const params = new URLSearchParams({ q: question });
  if (state.mode === 'refs') params.set('refs', 'true');
  if (state.sources?.size) params.set('sources', [...state.sources].join(','));
  params.set('lang', state.taal);
  const stream = new EventSource(`/api/ask?${params}`);
  state.stream = stream;

  // De server bevestigt in welke modus hij antwoordt; die is leidend.
  stream.addEventListener('mode', (event) => {
    if (state.stream !== stream) return;
    state.mode = JSON.parse(event.data).mode;
    els.body.dataset.mode = state.mode;
  });

  stream.addEventListener('sources', (event) => {
    if (state.stream !== stream) return;
    // Alleen onthouden, nog niet tonen. De bronnen komen vóór het eerste token
    // binnen, maar ze staan ónder het antwoord: neerzetten betekent dat ze de
    // hele stream lang naar beneden geduwd worden, regel voor regel. Ze
    // verschijnen bij `finish()`, als het antwoord uitgegroeid is. Het aantal
    // is wél meteen nodig — de renderer maakt `[3]` alleen klikbaar als bron 3
    // bestaat.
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
    // Een SSE-'error' zonder data is een verbroken verbinding, geen serverfout.
    if (event.data) {
      showError(JSON.parse(event.data));
      // De fout kan zijn dat Ollama is weggevallen; dat hoort de balk te tonen.
      void refreshStatus();
    } else {
      showError(
        state.raw
          ? vert('stream.afgebroken')
          : vert('stream.weg'),
      );
    }
    finish(stream, false);
  });
}

/**
 * In pagina-modus levert het model HTML. Die gaat nooit rechtstreeks de DOM in:
 * de sanitizer houdt alleen de toegestane tags en opmaakklassen over. Half
 * binnengekomen markup is geen probleem — de parser sluit open tags zelf, dus
 * de pagina bouwt zich al streamend op.
 */
function renderAnswer() {
  if (state.mode === 'page') {
    els.page.replaceChildren(sanitizeHtml(stripCodeFence(state.raw)));
  } else {
    els.answer.innerHTML = renderMarkdown(state.raw, state.citations.length);
  }
  // Een bronverwijzing heet in een schermlezer anders alleen "link, 2". De
  // sanitizer strookt `aria-label`, dus dit moet ná het saneren gebeuren.
  for (const ref of $$('.ref, .cite')) {
    if (!ref.getAttribute('aria-label')) {
      ref.setAttribute('aria-label', vert('bron.aria', { n: ref.textContent }));
    }
  }
}

/** Sommige modellen verpakken hun HTML toch in ```html ... ``` ondanks de prompt. */
function stripCodeFence(text) {
  return text.replace(/^\s*```(?:html)?\s*\n?/i, '').replace(/```\s*$/, '');
}

/**
 * Elk token de volledige uitvoer opnieuw parsen en de DOM vervangen wordt bij
 * lange antwoorden merkbaar; één render per frame is ruim genoeg.
 */
let renderTimer = null;
function scheduleRender() {
  if (renderTimer !== null) return;
  // Maximaal tien volledige parses per seconde, ook bij snelle modelservers.
  renderTimer = setTimeout(() => {
    renderTimer = null;
    renderAnswer();
  }, 100);
}

function finish(stream, complete = true) {
  stream.close();
  if (state.stream !== stream) return;
  state.stream = null;
  els.body.dataset.busy = 'false';
  clearTimeout(renderTimer);
  renderTimer = null;
  // Bronnen vóór het antwoord, en het renderen apart afgeschermd. Stond
  // `renderAnswer()` ervóór en gooide die, dan bleef álles hieronder liggen:
  // geen bronnenlijst, `aria-busy` op "true", geen kopieerknop. Elke `[n]` in
  // het antwoord wees dan naar een `#bron-N` die niet bestond. Eén kapot
  // antwoord is acceptabel; een antwoord zonder herkomst niet.
  //
  // Het antwoord groeit niet meer, dus de lijst blijft staan waar hij komt.
  renderCitations(state.citations);
  try {
    renderAnswer();
  } catch (err) {
    console.error(err);
    showError(vert('fout.intern'));
  }

  const count = state.citations.length;
  els.answer.setAttribute('aria-busy', 'false');
  els.answerStatus.textContent = vert(!complete ? 'stream.afgebroken' : state.raw ? 'antwoord.klaar' : 'antwoord.geen', { n: count });
  els.answerActions.hidden = !state.raw;

  els.page.setAttribute('aria-busy', 'false');
  els.pageStatus.textContent = vert(!complete ? 'stream.afgebroken' : state.raw ? 'pagina.klaar' : 'pagina.geen', { n: count });
  els.pageFoot.hidden = !state.raw || count === 0;
}

/**
 * De server spreekt Engels — dat is de taal van de API — maar de bezoeker leest
 * de site in zijn eigen taal. Draagt de fout een `code`, dan zoeken we die op;
 * kent `i18n.js` hem niet, dan blijft de Engelse tekst van de server staan.
 *
 * Die terugval is met opzet géén kale sleutel in beeld: een nieuwe foutcode van
 * een nieuwere server hoort een leesbare zin te geven, niet "fout.telang".
 *
 * `fout` mag ook een kale string zijn, voor de meldingen die de UI zelf maakt.
 */
function showError(fout) {
  const target = state.mode === 'page' ? els.pageError : els.error;
  const tekst =
    typeof fout === 'string'
      ? fout
      : fout.code && t(state.taal, fout.code) !== fout.code
        ? vert(fout.code, fout.waarden)
        : fout.message;
  target.textContent = tekst;
  target.hidden = false;
}

/**
 * De bronnenlijst onder het antwoord: één klikbare regel per pagina, met de
 * titel als die er is en anders de URL zelf. Eerder stond hier per fragment een
 * kaart met kopje, fragmenttekst én URL; dan staat dezelfde pagina er vier keer
 * in en verdrinkt de vraag "waar komt dit vandaan?" in de inhoud die je net al
 * gelezen hebt.
 *
 * Beide modi delen deze lijst, maar hij staat altijd maar in één paneel: de
 * `bron-N`-ids waar de verwijzingen in het antwoord naartoe springen moeten
 * uniek blijven.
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
    // De eerste verwijzing draagt het id; de rest hangt als leeg ankertje in
    // dezelfde regel, zodat een klik op [3] hier ook uitkomt.
    a.id = `bron-${page.numbers[0]}`;
    // De URL komt van buiten en wordt hier een href. Een eigen schema mag —
    // een tweede brein linkt met `obsidian://` — maar alles wat een browser
    // uitvoert of inbedt niet. Zelfde denylist als in `src/upload.ts`; die van
    // de server is de echte grens, deze is de tweede.
    a.href = /^(javascript|data|vbscript|blob):/i.test(page.url) ? '#' : page.url;
    a.target = '_blank';
    a.rel = 'noopener';
    const titel = Object.assign(document.createElement('span'), {
      className: 'source-title',
      // Zonder titel is de URL het enige houvast, en dan is hij de tekst.
      textContent: page.title || page.url,
    });
    a.append(
      Object.assign(document.createElement('span'), {
        className: 'source-n',
        textContent: page.numbers.join(', '),
      }),
      titel,
    );
    // Alleen bij meerdere bronnen: met één bron staat er op elke regel
    // hetzelfde, en dan is het ruis in plaats van antwoord. Twee bronnen kunnen
    // wél allebei een pagina "Aan de slag" hebben, en dán is dit de enige
    // manier om te zien waar een bron vandaan komt.
    if (page.source && (state.config?.sources?.length ?? 0) > 1) {
      a.append(
        Object.assign(document.createElement('span'), {
          className: 'source-origin',
          textContent: page.source,
        }),
      );
    }
    // Ín de titel, niet als broer van de bronnaam. Als los kind van de rij zijn
    // het flex-items: nul breed, maar de `gap` van 8px telt er wél tussen, dus
    // elke extra verwijzing duwde de bronnaam nog 8px naar links. Gemeten met
    // vier nummers: 37px gat rechts in plaats van 13px, en dan lijkt de
    // rechtermarge per regel te verspringen.
    for (const n of page.numbers.slice(1)) {
      titel.append(
        Object.assign(document.createElement('span'), { className: 'source-anchor', id: `bron-${n}` }),
      );
    }
    li.append(a);
    target.append(li);
  }
}

/* ---------------- index-status ---------------- */

/**
 * De omvang van de index. Er is geen voortgang meer om te tonen: de app haalt
 * zelf niets op, dus er kan hier niets lopen. Een lege index betekent daarom
 * niet "nog bezig" maar "er is nog niets gepusht", en dat is een ander bericht.
 */
function renderIndex(stats) {
  if (!stats) return;

  els.pill.hidden = false;
  els.pill.textContent = vert('index.pil', {
    'pagina’s': stats.pages,
    fragmenten: stats.chunks,
  });

  const meta = $('[data-field="home-meta"]');
  if (!meta) return;
  meta.textContent =
    stats.chunks === 0
      ? vert('index.leeg')
      : [
          vert('index.klaar', { 'pagina’s': stats.pages, fragmenten: stats.chunks }),
          state.config?.chatModel,
          // Zonder vectoren vindt hij alleen wat je letterlijk typt. Dat
          // verzwijgen laat een mager antwoord op het model lijken terwijl
          // het de zoekhelft is die ontbreekt.
          state.config?.searchMode === 'keyword' ? vert('index.trefwoord') : null,
        ]
          .filter(Boolean)
          .join(' · ');
}

function renderOllama(status) {
  if (!status) return;
  els.offline.hidden = status.ok;
  if (!status.ok) {
    // Het kan Ollama zijn, het kan een vLLM zijn. "Geen verbinding met Ollama"
    // stuurde je bij een remote chatserver naar de verkeerde machine.
    const wie = status.chatProtocol === 'openai' ? vert('offline.model') : 'Ollama';
    els.offlineTitle.textContent = vert('offline.titel', { wie, host: status.host });
    els.offlineText.textContent = [status.message, status.hint].filter(Boolean).join(' — ');
  }
}

/** De laatste standen, zodat een taalwissel ze opnieuw kan tekenen. */
let latestStats = null;
let latestOllama = null;

/** Alles wat een vertaalde tekst draagt maar niet uit de HTML komt. */
function renderStatus() {
  if (latestOllama) renderOllama(latestOllama);
  if (latestStats) renderIndex(latestStats);
}

async function refreshStatus() {
  try {
    const res = await fetch('/api/status');
    const data = await res.json();
    latestStats = data.index;
    latestOllama = data.ollama;
    renderOllama(data.ollama);
    renderIndex(data.index);
  } catch {
    /* server nog niet klaar; de volgende poll corrigeert dit vanzelf */
  }
}

// Twee dingen veranderen terwijl de pagina openstaat: de modelserver kan
// opkomen en wegvallen, en er kan inhoud gepusht worden. Voor allebei is dit
// het enige signaal — er is geen voortgangsstroom meer, want de app indexeert
// niet zelf.
setInterval(refreshStatus, 15_000);

/* ---------------- statistieken ---------------- */

/** Duizendtallen met een spatie: leesbaarder dan 812394 en taalneutraal. */
const getal = (n) => Math.round(n).toLocaleString(state.taal);

/** Een datum kort en in de taal van de bezoeker; `null` wordt "nooit". */
function datum(ms) {
  if (!ms) return vert('stats.nooit');
  return new Date(ms).toLocaleDateString(state.taal, { year: 'numeric', month: 'short', day: 'numeric' });
}

function cel(tekst, klasse) {
  const td = document.createElement('td');
  if (klasse) td.className = klasse;
  td.textContent = tekst;
  return td;
}

/**
 * Bouwt de tabel op. Wordt ook opnieuw aangeroepen bij een taalwissel, dus hij
 * mag geen staat buiten `state.statsData` hebben.
 */
function renderStats() {
  const data = state.statsData;
  if (!els.statsBody) return;
  els.statsBody.replaceChildren();
  if (!data) {
    els.statsBody.append(
      Object.assign(document.createElement('p'), { className: 'muted', textContent: vert('stats.mislukt') }),
    );
    return;
  }

  const totaalFragmenten = data.index.chunks;
  const totaalPaginas = data.index.pages;
  const kaarten = [
    [vert('stats.pagina'), getal(totaalPaginas)],
    [vert('stats.fragmenten'), getal(totaalFragmenten)],
    [vert('stats.perpagina'), totaalPaginas ? (totaalFragmenten / totaalPaginas).toFixed(1) : '—'],
    [vert('stats.bronnen'), getal(data.sources.length)],
    [vert('stats.model'), data.embedModel ?? '—'],
    [vert('stats.zoekwijze'), vert(`stats.${data.searchMode}`)],
  ];
  const rooster = document.createElement('div');
  rooster.className = 'stats-grid';
  for (const [label, waarde] of kaarten) {
    const kaart = document.createElement('div');
    kaart.className = 'stats-card';
    kaart.append(
      Object.assign(document.createElement('span'), { className: 'stats-label', textContent: label }),
      Object.assign(document.createElement('span'), { className: 'stats-value', textContent: waarde }),
    );
    rooster.append(kaart);
  }
  els.statsBody.append(rooster);

  const tabel = document.createElement('table');
  tabel.className = 'stats-table';
  const kop = document.createElement('tr');
  for (const [label, klasse] of [
    [vert('stats.bron'), ''],
    [vert('stats.pagina'), 'num'],
    [vert('stats.fragmenten'), 'num'],
    [vert('stats.perpagina'), 'num'],
    [vert('stats.bijgewerkt'), 'num'],
    [vert('stats.geupload'), 'num'],
  ]) {
    const th = document.createElement('th');
    if (klasse) th.className = klasse;
    th.textContent = label;
    kop.append(th);
  }
  const thead = document.createElement('thead');
  thead.append(kop);
  tabel.append(thead);

  const body = document.createElement('tbody');
  for (const bron of data.sources) {
    const tr = document.createElement('tr');
    const naam = document.createElement('td');
    naam.append(Object.assign(document.createElement('span'), { className: 'stats-bron', textContent: bron.title }));
    // De id erbij: die is wat je op de opdrachtregel typt en in de config zet,
    // en hij verschilt vaak van de titel.
    naam.append(Object.assign(document.createElement('code'), { textContent: bron.id }));
    if (!bron.inConfig) {
      const waarschuwing = Object.assign(document.createElement('span'), {
        className: 'stats-warn',
        textContent: vert('stats.nietinconfig'),
      });
      naam.append(waarschuwing);
    }
    if (bron.withoutDate > 0) {
      naam.append(
        Object.assign(document.createElement('span'), {
          className: 'stats-note',
          textContent: vert('stats.zonderdatum', { n: getal(bron.withoutDate) }),
        }),
      );
    }
    tr.append(naam);
    if (bron.pages === 0) {
      const leeg = cel(vert('stats.leeg'), 'num muted');
      leeg.colSpan = 5;
      tr.append(leeg);
    } else {
      tr.append(
        cel(getal(bron.pages), 'num'),
        cel(getal(bron.chunks), 'num'),
        cel(bron.chunksPerPage.toFixed(1), 'num'),
        cel(datum(bron.newestUpdate), 'num'),
        cel(datum(bron.lastUpload), 'num'),
      );
    }
    body.append(tr);
  }
  tabel.append(body);
  els.statsBody.append(tabel);
}

/**
 * De hash bijwerken met `replaceState` en niet met `location.hash = …`.
 * Dat laatste vuurt `popstate`, en `route()` zou de hele vraag dan opnieuw aan
 * het model stellen — dezelfde reden als bij het markeren van een bron.
 */
function zetHash(waarde) {
  const url = new URL(location.href);
  url.hash = waarde;
  history.replaceState(history.state, '', url);
}

async function toonStats() {
  els.stats.hidden = false;
  zetHash('stats');
  $('.sheet-card', els.stats)?.focus();
  try {
    state.statsData = await fetch('/api/stats').then((r) => r.json());
  } catch {
    state.statsData = null;
  }
  renderStats();
}

function sluitStats() {
  els.stats.hidden = true;
  zetHash('');
}

document.addEventListener('click', (event) => {
  if (!els.stats) return;
  if (event.target.closest?.('[data-action="stats"]')) return void toonStats();
  if (event.target.closest?.('[data-action="stats-close"]')) return sluitStats();
  // Naast de kaart klikken sluit hem; erop niet.
  if (!els.stats.hidden && event.target === els.stats) sluitStats();
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && els.stats && !els.stats.hidden) sluitStats();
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
  // Niet de tekst onthouden maar de sleutel: wisselt de taal terwijl we
  // verbinden, dan zou de oude tekst terugkomen.
  const herstel = () => (button.textContent = vert('opnieuw'));
  button.disabled = true;
  button.textContent = vert('opnieuw.bezig');
  try {
    renderOllama(await fetch('/api/ollama/reconnect', { method: 'POST' }).then((r) => r.json()));
    await refreshStatus();
  } catch {
    // Zonder catch flikkerde de knop en veranderde er niets: `refreshStatus`
    // slikt zijn eigen fout, dus het offline-paneel bleef op de oude melding
    // staan. De knop leek kapot terwijl hij netjes zijn werk deed.
    showError(vert('server.stil'));
  } finally {
    button.disabled = false;
    herstel();
  }
});

$('[data-action="copy"]')?.addEventListener('click', async (event) => {
  // currentTarget vóór de await lezen: daarna is het event afgehandeld en null.
  const button = event.currentTarget;
  try {
    await navigator.clipboard.writeText(state.raw);
    button.textContent = vert('kopieer.gelukt');
  } catch {
    // Buiten een secure context bestaat de clipboard-API niet.
    button.textContent = vert('kopieer.mislukt');
  }
  setTimeout(() => (button.textContent = vert('kopieer')), 1500);
});

/** Hoe lang de aangewezen bronregel opgelicht blijft staan. */
const MARKEER_MS = 3200;
let markeerTimer = null;

/**
 * Zet de aangewezen bronregel in de verf. Zonder dit landt een sprong van
 * veertig regels "ergens in het midden" en moet de lezer zelf uitzoeken welke
 * van acht regels bij het aangeklikte nummer hoort.
 *
 * Let op het element dat binnenkomt: bij `[3]` naar een pagina die ook `[1]`
 * leverde, is dat het lege `span.source-anchor` ín de regel — niet de regel.
 * Vandaar `closest('.source')`.
 */
function markeerBron(anker) {
  const rij = anker.closest?.('.source') ?? anker;
  clearTimeout(markeerTimer);
  for (const eerder of document.querySelectorAll('.source.aangewezen')) {
    eerder.classList.remove('aangewezen');
  }
  // Twee keer op hetzelfde nummer klikken moet opnieuw oplichten. Zonder deze
  // gedwongen herberekening ziet de browser weghalen-en-terugzetten binnen één
  // frame als "er is niets veranderd" en gebeurt er zichtbaar niets.
  void rij.offsetWidth;
  rij.classList.add('aangewezen');
  markeerTimer = setTimeout(() => rij.classList.remove('aangewezen'), MARKEER_MS);
  return rij;
}

// Klik op een bronverwijzing scrollt naar de bijbehorende regel en licht hem
// op: `.cite` in referentiemodus, `.ref` in de door het model gebouwde pagina.
document.addEventListener('click', (event) => {
  const cite = event.target.closest?.('.cite, .ref');
  if (!cite) return;
  const number = cite.dataset.cite ?? cite.getAttribute('href')?.replace('#bron-', '');
  if (!number) return;
  event.preventDefault();
  const anker = document.getElementById(`bron-${number}`);
  // Tijdens het streamen staat de bronnenlijst er nog niet. Dan niets doen —
  // en zeker de URL niet naar een anker zetten dat nergens heen gaat.
  if (!anker) return;
  const rij = markeerBron(anker);
  // Wie "minder beweging" heeft ingesteld, wil ook hier geen geanimeerde sprong.
  const zacht = !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  rij.scrollIntoView({ behavior: zacht ? 'smooth' : 'auto', block: 'center' });
  // replaceState, niet location.hash: anders levert de terug-knop een popstate
  // op en wordt de hele vraag opnieuw aan het model gesteld.
  history.replaceState(history.state, '', `#bron-${number}`);
});

window.addEventListener('popstate', route);

/* ---------------- taalkeuze ---------------- */

const TAAL_BEWAARD = 'sitemind.taal';

/**
 * De taal, in volgorde van gezag: wat er in de URL staat (zodat een gedeelde
 * link hetzelfde antwoord oplevert), dan wat deze bezoeker eerder koos, dan de
 * taal van zijn browser als we die spreken, en anders het Nederlands.
 */
function beginTaal() {
  const uitUrl = new URLSearchParams(location.search).get('lang');
  if (uitUrl && isTaal(uitUrl)) return uitUrl;
  try {
    const bewaard = localStorage.getItem(TAAL_BEWAARD);
    if (bewaard && isTaal(bewaard)) return bewaard;
  } catch {
    // Privémodus of geblokkeerde opslag; dan gewoon de browsertaal.
  }
  return browsertaal(navigator.languages ?? [navigator.language]) ?? STANDAARDTAAL;
}

/**
 * Zet elke gemarkeerde tekst om. `data-i18n` vervangt de inhoud,
 * `data-i18n-attr="placeholder:sleutel,aria-label:sleutel"` de attributen —
 * die laatste omdat een placeholder en een aria-label net zo goed vertaald
 * moeten worden, en juist niet opvallen als ze het niet zijn.
 */
function pasTaalToe() {
  document.documentElement.lang = state.taal;
  for (const el of $$('[data-i18n]')) el.textContent = vert(el.dataset.i18n);
  for (const el of $$('[data-i18n-attr]')) {
    for (const paar of el.dataset.i18nAttr.split(',')) {
      const [attr, sleutel] = paar.split(':');
      if (attr && sleutel) el.setAttribute(attr.trim(), vert(sleutel.trim()));
    }
  }
  // Deze twee dragen vertaalde tekst die niet uit de HTML komt. Let op:
  // opnieuw *opbouwen*, niet alleen bijwerken — `syncSourcePick` raakt de vinkjes
  // en de knop, maar niet de regel "Alle bronnen" ín het menu. Die werd bij het
  // laden van de config één keer gezet en bleef daarna in de oude taal staan.
  if (state.config?.sources) renderSourcePick(state.config.sources);
  // De statistiekentabel wordt in JS opgebouwd en staat dus niet in de HTML;
  // zonder deze regel blijft hij na een taalwissel in de oude taal staan.
  if (els.stats && !els.stats.hidden) renderStats();
  renderStatus();
}

function renderLangPick() {
  if (!els.langpickMenu) return;
  els.langpickMenu.replaceChildren();
  for (const taal of TALEN) {
    const knop = document.createElement('button');
    knop.type = 'button';
    knop.className = 'langpick-item';
    knop.role = 'menuitemradio';
    knop.dataset.lang = taal.code;
    knop.setAttribute('aria-checked', String(taal.code === state.taal));
    knop.append(
      Object.assign(document.createElement('span'), { className: 'langpick-flag', textContent: taal.flag }),
      Object.assign(document.createElement('span'), { textContent: taal.label }),
    );
    els.langpickMenu.append(knop);
  }
  els.langpickFlag.textContent = TALEN.find((l) => l.code === state.taal)?.flag ?? '';
}

function toggleLangPick(open) {
  const zichtbaar = open ?? els.langpickMenu.hidden;
  els.langpickMenu.hidden = !zichtbaar;
  $('[data-action="langpick"]')?.setAttribute('aria-expanded', String(zichtbaar));
}

function kiesTaal(code) {
  if (!isTaal(code) || code === state.taal) return toggleLangPick(false);
  state.taal = code;
  try {
    localStorage.setItem(TAAL_BEWAARD, code);
  } catch {
    // Kunnen we niet onthouden; de keuze geldt dan alleen deze sessie.
  }
  renderLangPick();
  pasTaalToe();
  toggleLangPick(false);

  // Staat er een antwoord in beeld, dan is dat nog in de oude taal geschreven.
  // Opnieuw stellen is het enige eerlijke: een half vertaalde pagina met een
  // Duitse knoppenbalk boven een Nederlands antwoord is erger dan wachten.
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
  const keuze = event.target.closest?.('[data-lang]');
  if (keuze) return kiesTaal(keuze.dataset.lang);
  if (!event.target.closest?.('.langpick')) toggleLangPick(false);
});

/* ---------------- bronkeuze ---------------- */

/**
 * Het label op de knop. Drie gevallen, en het middelste is de reden dat dit
 * geen gewone `<select multiple>` is: bij precies één site wil je zién welke,
 * bij meer is een aantal genoeg en zou een opsomming de balk laten uitdijen.
 */
function sourcePickLabel(bronnen) {
  const gekozen = state.sources;
  if (!gekozen || gekozen.size === 0 || gekozen.size === bronnen.length) return vert('sources.alle');
  if (gekozen.size === 1) {
    const key = [...gekozen][0];
    return bronnen.find((s) => s.id === key)?.title ?? key;
  }
  return vert('sources.aantal', { n: gekozen.size });
}

/**
 * Bouwt het uitklapmenu. Eén keer per configlading; daarna worden alleen de
 * vinkjes en het label bijgewerkt, zodat een open menu niet onder je handen
 * opnieuw wordt opgebouwd.
 */
function renderSourcePick(bronnen) {
  // Een keuze uit één is geen keuze; dan blijft de knop weg.
  if (!els.sourcepick || bronnen.length < 2) return;
  els.sourcepick.hidden = false;
  els.sourcepickMenu.replaceChildren();

  const rij = (key, titel, klasse) => {
    const label = document.createElement('label');
    label.className = `sourcepick-item${klasse ? ` ${klasse}` : ''}`;
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.dataset.source = key;
    const span = document.createElement('span');
    span.textContent = titel;
    label.append(input, span);
    els.sourcepickMenu.append(label);
    return input;
  };

  rij('*', vert('sources.alle'), 'sourcepick-all');
  for (const bron of bronnen) rij(bron.id, bron.title);
  syncSourcePick(bronnen);
}

/** Zet de vinkjes en het label naar de huidige `state.sources`. */
function syncSourcePick(bronnen) {
  if (!els.sourcepick || els.sourcepick.hidden) return;
  const gekozen = state.sources;
  const alles = !gekozen || gekozen.size === 0 || gekozen.size === bronnen.length;
  for (const input of $$('input[data-source]', els.sourcepickMenu)) {
    input.checked = input.dataset.source === '*' ? alles : alles || gekozen.has(input.dataset.source);
  }
  els.sourcepickLabel.textContent = sourcePickLabel(bronnen);
}

function toggleSourcePick(open) {
  const knop = $('[data-action="sourcepick"]');
  const zichtbaar = open ?? els.sourcepickMenu.hidden;
  els.sourcepickMenu.hidden = !zichtbaar;
  knop?.setAttribute('aria-expanded', String(zichtbaar));
}

document.addEventListener('click', (event) => {
  if (!els.sourcepick || els.sourcepick.hidden) return;

  if (event.target.closest?.('[data-action="sourcepick"]')) {
    toggleSourcePick();
    return;
  }
  // Buiten het menu geklikt: dichtklappen. Binnen het menu juist niet — daar
  // zet je meerdere vinkjes achter elkaar.
  if (!event.target.closest?.('.sourcepick')) toggleSourcePick(false);
});

els.sourcepickMenu?.addEventListener('change', (event) => {
  const input = event.target;
  if (!input.dataset?.source) return;
  const bronnen = state.config?.sources ?? [];
  const alle = bronnen.map((s) => s.id);

  let gekozen;
  if (input.dataset.source === '*') {
    // "Alle bronnen" uitvinken zou nul bronnen betekenen, en dan is er niets meer
    // om te doorzoeken. Dat is geen bruikbare stand, dus hij vinkt zichzelf
    // meteen terug aan.
    gekozen = null;
  } else {
    const huidig = new Set(state.sources ?? alle);
    if (input.checked) huidig.add(input.dataset.source);
    else huidig.delete(input.dataset.source);
    // Alles aan is hetzelfde als geen filter; en de laatste uitvinken zou nul
    // bronnen geven, dus dan valt hij terug op alles.
    gekozen = huidig.size === 0 || huidig.size === alle.length ? null : huidig;
  }

  state.sources = gekozen;
  syncSourcePick(bronnen);

  // Staat er een antwoord in beeld, dan hoort dat de nieuwe selectie te volgen;
  // een filter dat pas bij de vólgende vraag werkt is een filter dat niets doet.
  // `replace`, zodat de terug-knop naar de vórige vraag gaat en niet door al je
  // filterstanden heen.
  if (state.question && els.body.dataset.view === 'results') {
    navigate(state.question, { replace: true, sources: gekozen });
  } else {
    const url = new URL(location.href);
    if (gekozen?.size) url.searchParams.set('sources', [...gekozen].join(','));
    else url.searchParams.delete('sources');
    history.replaceState(history.state, '', url);
  }
});

/* ---------------- start ---------------- */

// De bronkeuze uit de URL móet vóór `route()` staan: `ask()` leest hem, en op
// het homescherm (geen `?q=`) komt hij anders nooit in `state` terecht — dan
// staat de knop op "Alle bronnen" terwijl de URL iets anders zegt.
state.sources = currentSources();
// De taal vóór alles: `route()` kan meteen een vraag stellen, en die gaat mét
// taal de deur uit. Staat hij erna, dan is het eerste antwoord Nederlands.
state.taal = beginTaal();
renderLangPick();
pasTaalToe();

// Éérst de juiste weergave neerzetten, dán pas iets ophalen. Andersom stond bij
// een gedeelde link met `?q=…` het homescherm in beeld zolang de config en de
// status onderweg waren — twee round-trips lang het verkeerde scherm, en de
// vraag ging pas daarna op weg. `ask()` heeft de config niet nodig; die vult
// hooguit de modelnaam in, en dat gebeurt hieronder alsnog.
route();

// Faalt dit, dan mag de rest van de pagina niet blijven staan als leeg scherm:
// zoeken werkt ook zonder de config, alleen zonder titel en sitelijst.
try {
  const config = await fetch('/api/config').then((r) => r.json());
  state.config = config;
  setText('title', config.title);
  setText('subtitle', config.subtitle);
  // Niet overschrijven als er al een vraag in beeld staat: die titel is
  // "<vraag> — <sitenaam>" en is specifieker.
  if (!currentQuery()) document.title = config.title;
  // De modelnaam stond er nog niet toen de vraag begon.
  if (!$('[data-field="model"]')?.textContent) setText('model', config.chatModel ?? '');

  // Een bron-id is geen adres meer maar een naam die jij koos, dus er valt hier
  // niets aan te klikken; alleen de titel.
  const lijst = $('[data-field="source-list"]');
  for (const bron of config.sources) {
    const li = document.createElement('li');
    li.textContent = bron.title;
    lijst?.append(li);
  }
  renderSourcePick(config.sources);
} catch {
  const meta = $('[data-field="home-meta"]');
  if (meta) meta.textContent = vert('server.stil');
}

await refreshStatus();

// Een gedeelde link met #stats opent het paneel meteen; zo is een
// statistiekpagina te bookmarken en te delen.
if (location.hash === '#stats') void toonStats();

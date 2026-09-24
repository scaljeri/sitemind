/**
 * Regressietests. Draai met `npm test`.
 *
 * Elke test hieronder dekt een bug af die daadwerkelijk in deze codebase heeft
 * gezeten. Bewust geen framework: het zijn er weinig, ze moeten leesbaar zijn,
 * en de crawler is alleen zinvol te testen tegen een echte HTTP-server.
 *
 * De store- en indexertests hebben Ollama nodig (embeddings). Draait die niet,
 * dan slaan ze zichzelf over in plaats van te falen.
 */
import http from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describeFetchError } from '../src/netfout.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import { extractPage } from '../src/extract.js';
import { chunkPage } from '../src/chunk.js';
import { renderMarkdown } from '../public/markdown.js';
import { groupByPage } from '../public/citations.js';
import { TALEN, browsertaal, isTaal, t } from '../public/i18n.js';
import { Store, toFtsQuery } from '../src/store.js';
import { metDeadline } from '../src/model.js';
import { leesItems, itemAlsDocument, itemHash, tekstAlsHtml, detecteerFormat } from '../src/upload.js';
import { testUploadPerformance } from './upload-performance.mjs';
import { testUploadProgress } from './upload-progress.mjs';
import { testContext } from './context.mjs';
import { buildPrompt, emptyAnswer, isAnswerLanguage } from '../src/answer.js';
import { recencyFactor } from '../src/search.js';
import { testReview } from './review.mjs';
import { testEdgeCases } from './edgecases.mjs';
import { testDeepFixes } from './deep-fixes.mjs';

/** Het uploadscript, als pad: het is niet te importeren, want het draait bij het laden. */
const SCRIPT = new URL('../scripts/upload.js', import.meta.url).pathname;

let passed = 0;
let failed = 0;
let skipped = 0;

function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    passed += 1;
    console.log(`  ✔ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✖ ${name}${detail ? `\n      ${detail}` : ''}`);
  }
}

function suite(name: string): void {
  console.log(`\n${name}`);
}

async function listen(server: http.Server, port: number): Promise<void> {
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
}

/**
 * De testconfig staat los van `sitemind.config.json`. Eerder laadde elke test de
 * projectconfig, en dan faalt de crawlertest zodra iemand `crawl.timeoutMs` of
 * `chunk.minChars` in zijn eigen config verzet — om een reden die niets met de
 * code te maken heeft.
 */
const TESTCONFIG = join(tmpdir(), `sitemind-testconfig-${process.pid}.json`);
writeFileSync(
  TESTCONFIG,
  JSON.stringify({
    sources: [{ id: 'voorbeeld', title: 'Voorbeeld' }],
  }),
);

async function baseConfig(): Promise<AppConfig> {
  return await loadConfig(TESTCONFIG);
}

function testUnits(): void {
  suite('Markdown en netwerkfouten');

  // De renderer krijgt tekst van een taalmodel over inhoud van een vreemde site.
  // De payload mag als tékst blijven staan; hij mag alleen geen markup worden.
  const xss = renderMarkdown('<img src=x onerror=alert(1)> en [a](javascript:alert(1))', 3);
  check('markdown escapet HTML tot tekst', !/<img/i.test(xss) && xss.includes('&lt;img'), xss);
  check('markdown maakt geen javascript:-link', !/href\s*=\s*["']?javascript:/i.test(xss), xss);

  // Node meldt DNS-, TLS- en verbindingsfouten allemaal als "fetch failed" en
  // verstopt de oorzaak in `cause`. Kaal is die melding onbruikbaar: hij zegt
  // niet of je de URL, je VPN of een certificaat moet nakijken.
  const dnsError = Object.assign(new Error('fetch failed'), {
    cause: Object.assign(new Error('getaddrinfo ENOTFOUND intern.example'), { code: 'ENOTFOUND' }),
  });
  const described = describeFetchError(dnsError);
  check(
    'fetch failed geeft de onderliggende oorzaak prijs',
    described.includes('ENOTFOUND') && described.includes('intern.example'),
    described,
  );
  check(
    'een afgebroken verzoek blijft gewoon "timeout"',
    describeFetchError(Object.assign(new Error('afgebroken'), { name: 'AbortError' })) === 'timeout',
  );

  const cited = renderMarkdown('Feit [2].', 3);
  check('bronverwijzing wordt een klikbaar chipje', cited.includes('href="#bron-2"'), cited);

  const outOfRange = renderMarkdown('Zie [9].', 3);
  check('verwijzing boven het bronaantal blijft tekst', !outOfRange.includes('#bron-9'), outOfRange);
}

/* ---------------- 5. trefwoordindex herstellen ---------------- */

/**
 * Wissel je tussen een Node mét en zónder FTS5, dan krijgen fragmenten geen
 * trefwoordrijen en blijft zoeken half werken zonder dat iets dat meldt.
 */
function testFtsRepair(): void {
  suite('Trefwoordindex herstelt zichzelf');
  const dbPath = join(tmpdir(), `sitemind-fts-${process.pid}.db`);
  for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true });

  try {
    const store = new Store(dbPath);
    if (!store.hasFts) {
      store.close();
      skipped += 1;
      console.log('  – overgeslagen: deze Node heeft geen FTS5');
      return;
    }

    const text = 'Verlof vraag je aan via het HR-portaal, minimaal twee weken vooraf.';
    store.upsertPage(
      { url: 'https://x.test/a', source: 'x', title: 'Verlof', description: '', language: 'nl' },
      [{ url: 'https://x.test/a', anchorUrl: 'https://x.test/a', pageTitle: 'Verlof', heading: '', ordinal: 0, text }],
      [],
    );
    check('trefwoordzoeken vindt het fragment', store.keywordSearch('HR-portaal', 5).length === 1);
    store.close();

    // Simuleer schrijven door een Node zonder FTS5: chunk blijft, fts-rij weg.
    const raw = new DatabaseSync(dbPath);
    raw.exec('DELETE FROM chunks_fts');
    raw.close();

    const reopened = new Store(dbPath);
    check(
      'na heropenen is de trefwoordindex hersteld',
      reopened.keywordSearch('HR-portaal', 5).length === 1,
    );
    reopened.close();
  } finally {
    for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true });
  }
}
/* ---------------- 12. bronnenlijst per pagina ---------------- */

/**
 * De lijst onder het antwoord moet zeggen wáár het vandaan komt, en dat is een
 * pagina — geen fragment. Het zoeken levert fragmenten, dus vier passages uit
 * dezelfde handleiding stonden er als vier regels in, elk met kopje, citaat en
 * URL. Daarmee stond er alles behalve het antwoord op die ene vraag.
 */
function testBronnenPerPagina(): void {
  suite('Bronnenlijst per pagina');

  const bron = (n: number, pageUrl: string, title: string, heading = '') => ({
    n,
    url: `${pageUrl}#${heading || 'kop'}`,
    pageUrl,
    title,
    heading,
    snippet: 'fragmenttekst',
  });

  const pages = groupByPage([
    bron(1, 'https://x.test/plugins/plugins', 'Plugins — Append'),
    bron(2, 'https://x.test/intro', 'Introductie'),
    bron(3, 'https://x.test/plugins/plugins', 'Plugins — Append', 'gebruik'),
    bron(4, 'https://x.test/plugins/plugins', 'Plugins — Append', 'opties'),
  ]);

  check('vier fragmenten uit twee pagina\'s worden twee regels', pages.length === 2, JSON.stringify(pages));
  check(
    'de volgorde volgt de eerste verwijzing',
    pages[0]?.url === 'https://x.test/plugins/plugins' && pages[1]?.url === 'https://x.test/intro',
    JSON.stringify(pages.map((p) => p.url)),
  );
  check(
    'alle verwijzingen naar dezelfde pagina staan op één regel',
    pages[0]?.numbers.join(',') === '1,3,4',
    JSON.stringify(pages[0]?.numbers),
  );
  check(
    'de link wijst naar de pagina zelf, zonder anker',
    pages.every((p) => !p.url.includes('#')),
    JSON.stringify(pages.map((p) => p.url)),
  );

  // Zonder titel is de URL het enige houvast; de UI toont hem dan als tekst.
  const zonderTitel = groupByPage([bron(1, 'https://x.test/naamloos', '')]);
  check('zonder titel blijft de URL over als label', zonderTitel[0]?.title === '', JSON.stringify(zonderTitel));

  // Eén fragment zonder paginatitel mag de titel van een ander fragment van
  // dezelfde pagina niet wegnemen.
  const gemengd = groupByPage([bron(1, 'https://x.test/p', ''), bron(2, 'https://x.test/p', 'De titel')]);
  check(
    'een latere titel vult een ontbrekende titel aan',
    gemengd.length === 1 && gemengd[0]?.title === 'De titel',
    JSON.stringify(gemengd),
  );

  // Met meerdere bronnen in één index is "waar komt dit vandaan?" niet te
  // beantwoorden met alleen een paginatitel: twee bronnen kunnen allebei een
  // pagina "Aan de slag" hebben, en dan staan er twee identieke regels.
  const metBron = groupByPage([
    { n: 1, url: 'https://a.test/p#k', pageUrl: 'https://a.test/p', title: 'Aan de slag', source: 'Astro Docs' },
    { n: 2, url: 'https://b.test/p#k', pageUrl: 'https://b.test/p', title: 'Aan de slag', source: 'Interne wiki' },
    { n: 3, url: 'https://a.test/p#l', pageUrl: 'https://a.test/p', title: 'Aan de slag', source: 'Astro Docs' },
  ]);
  check(
    'de bron blijft aan de regel hangen',
    metBron.map((p) => p.source).join('|') === 'Astro Docs|Interne wiki',
    JSON.stringify(metBron),
  );
  check(
    'gelijke titels blijven uit elkaar te houden',
    metBron.length === 2 && metBron[0]?.numbers.join(',') === '1,3',
    JSON.stringify(metBron),
  );

  // De lege `bron-N`-ankertjes zijn nul breed, maar als los kind van `.source`
  // zijn het flex-items en telt de `gap: 8px` er wél tussen. Elke extra
  // verwijzing duwde de sitenaam daardoor 8px naar links — gemeten met vier
  // nummers: 37px marge rechts in plaats van 13px, en dan lijkt de rechterrand
  // per regel te verspringen. Ze horen dus ín de titel te hangen.
  const appBron = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const plaatsing = appBron.slice(appBron.indexOf('for (const n of page.numbers.slice(1))'));
  check(
    'de ankertjes hangen in de titel, niet los in de rij',
    /titel\.append\(/.test(plaatsing.slice(0, 300)),
    plaatsing.slice(0, 200),
  );
  check(
    'en niet rechtstreeks aan de rij',
    !/^[\s\S]{0,300}a\.append\(\s*Object\.assign\(document\.createElement\('span'\), \{ className: 'source-anchor'/.test(plaatsing),
    plaatsing.slice(0, 200),
  );
}

/* ---------------- 13. renderer en env-vlaggen ---------------- */

/**
 * Twee bugs die een agent-analyse aan het licht bracht, allebei met een klein
 * oppervlak en een groot gevolg.
 *
 * De renderer draaide vast op een ingesprongen kop. De kopregex begon met
 * `^(#{1,6})`, terwijl de alinea-lus koppen mét `\s*` uitsluit — "  ## Kop" was
 * dus geen kop én geen alinea, `i` schoof niet op, en de lus liep eeuwig. Dat
 * gebeurt op de hoofdthread tijdens het streamen, dus het tabblad bevriest
 * midden in een kop die het model nog aan het typen is.
 *
 * Let op wat deze tests wél en niet doen: `binnen()` meet achteráf hoe lang de
 * aanroep duurde en kan een synchrone lus niet afbreken. Keert de bug terug,
 * dan hángt de testrun hier in plaats van rood te worden. Dat is nog steeds een
 * duidelijk signaal, maar wie het waterdicht wil, moet elk geval in een
 * kindproces met een echte timeout draaien.
 */
function testRendererLoopt(): void {
  suite('Renderer loopt niet vast');

  const binnen = (ms: number, fn: () => void): boolean => {
    const start = Date.now();
    try {
      fn();
    } catch {
      // Een exceptie is hier geen vastloper; die zou een gewone test vangen.
    }
    return Date.now() - start < ms;
  };

  for (const invoer of ['  ## Kop', '\t# Kop', '  ## ', '# foo\u2028bar']) {
    check(
      `renderMarkdown komt terug op ${JSON.stringify(invoer)}`,
      binnen(1000, () => renderMarkdown(invoer, 0)),
      'liep langer dan een seconde — vermoedelijk de oneindige lus',
    );
  }

  check(
    'een ingesprongen kop wordt ook echt een kop',
    renderMarkdown('  ## Kop', 0).includes('<h3>Kop</h3>'),
    renderMarkdown('  ## Kop', 0),
  );
}

/**
 * De crawlinstellingen zijn met het crawlen mee verhuisd naar het script. Stil
 * negeren van een `crawl`-sectie in de app-config is hier het gevaarlijkst van
 * alles: wie `insecureTls: false` laat staan denkt dat de certificaatcontrole
 * geregeld is, terwijl niemand die waarde nog leest.
 */
async function testCrawlSectieVerhuisd(): Promise<void> {
  suite('crawl-sectie is verhuisd');

  const dir = mkdtempSync(join(tmpdir(), 'sitemind-crawlsectie-'));
  const pad = join(dir, 'config.json');
  const laad = async (extra: Record<string, unknown>) => {
    writeFileSync(pad, JSON.stringify({ sources: [{ id: 'x', title: 'X' }], ...extra }));
    try {
      return await loadConfig(pad);
    } catch (err) {
      return (err as Error).message;
    }
  };

  try {
    const metCrawl = await laad({ crawl: { insecureTls: false } });
    check(
      'een crawl-sectie is een fout en geen stilte',
      typeof metCrawl === 'string' && metCrawl.includes('haalt zelf geen inhoud op'),
      String(metCrawl),
    );
    check(
      'en de fout wijst naar het script dat wél ophaalt',
      typeof metCrawl === 'string' && metCrawl.includes('/api/upload/'),
      String(metCrawl),
    );

    const metUrl = await laad({ sources: [{ id: 'x', title: 'X', url: 'https://x.test/' }] });
    check(
      'een bron met "url" wordt geweigerd met de vervolgstap erbij',
      typeof metUrl === 'string' && metUrl.includes('uploadt'),
      String(metUrl),
    );

    const zonderTitel = await laad({ sources: [{ id: 'x' }] });
    check(
      '"title" is verplicht, want er is niets om op terug te vallen',
      typeof zonderTitel === 'string' && zonderTitel.includes('title'),
      String(zonderTitel),
    );

    const goed = await laad({});
    check(
      'een bron met alleen id en title laadt',
      typeof goed !== 'string' && goed.sources.length === 1 && goed.sources[0]!.id === 'x',
      String(goed),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * De variabelen heetten `AI_SITE_*` vóór de naamswijziging naar SiteMind. Wie
 * er nog één in zijn shell heeft staan zet iets dat nergens meer aankomt — en
 * ziet niets. Daarom een fout die de nieuwe naam noemt: stil negeren én stil
 * overnemen zijn allebei fout.
 *
 * De TLS-vlag toetsen we hier niet meer: die wordt sinds de bronnen-omzetting
 * door het crawlscript gelezen en niet meer door `loadConfig`.
 */
async function testOudeEnvNamen(): Promise<void> {
  suite('Oude AI_SITE_-variabelen');
  const origineel = process.env.AI_SITE_CHAT_HOST;
  try {
    process.env.AI_SITE_CHAT_HOST = 'http://oud.test:11434';
    let melding = '';
    try {
      await loadConfig(TESTCONFIG);
    } catch (err) {
      melding = (err as Error).message;
    }
    check('de oude naam verdampt niet in stilte', melding !== '', melding || 'geen fout');
    check(
      'en de fout noemt de nieuwe naam',
      melding.includes('SITEMIND_CHAT_HOST'),
      melding,
    );
  } finally {
    if (origineel === undefined) delete process.env.AI_SITE_CHAT_HOST;
    else process.env.AI_SITE_CHAT_HOST = origineel;
  }
}

/**
 * `keepAlive: "-1"` stond zo in OLLAMA.md, maar Ollama parst die waarde met
 * Go's time.ParseDuration en antwoordt dan op élk verzoek met HTTP 400. Die
 * fout kwam er als "Start de server met `ollama serve`" uit — de verkeerde
 * vervolgstap, terwijl Ollama gewoon draaide.
 */
async function testKeepAlive(): Promise<void> {
  suite('chat.keepAlive');

  const dir = mkdtempSync(join(tmpdir(), 'sitemind-cfg-'));
  const schrijf = (keepAlive: unknown): string => {
    const pad = join(dir, `cfg-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(pad, JSON.stringify({ sources: [{ id: 'x', title: 'X' }], chat: { keepAlive } }));
    return pad;
  };
  const laadt = async (keepAlive: unknown): Promise<boolean> => {
    try {
      await loadConfig(schrijf(keepAlive));
      return true;
    } catch {
      return false;
    }
  };

  try {
    for (const goed of ['10m', '30s', '0s', 500, -1]) {
      check(`${JSON.stringify(goed)} wordt geaccepteerd`, await laadt(goed), String(goed));
    }
    for (const fout of ['-1', '', 'nonsens', '10']) {
      check(`${JSON.stringify(fout)} wordt geweigerd met uitleg`, !(await laadt(fout)), String(fout));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ---------------- 14. wat er van een pagina overblijft ---------------- */

/**
 * Uit de praktijk, en de duurste bug van deze codebase tot nu toe: een pagina
 * met "Plugins" in het linkermenu stond wél in de index, maar het antwoord was
 * "de bronnen bevatten geen informatie over plugins". Drie oorzaken, alle drie
 * in deze ene pagina na te spelen:
 *
 * 1. Het menu zat ín `<main>`. Omdat `<main>` dan óók de root is, verwijderde
 *    de meubilairfilter niets — hij sloeg alles binnen `main` over. Elke pagina
 *    kreeg zo een fragment dat alleen uit menulabels bestond, met het woord
 *    "plugins" erin en verder niets. Zestig pagina's, zestig zulke fragmenten,
 *    die met topK 8 het enige echte fragment verdringen.
 * 2. De sectie mét het antwoord was 34 tekens en viel onder de ruisgrens van
 *    40 — terwijl de kop precies de gestelde vraag is.
 * 3. `.text()` van cheerio plakt blokkinderen aaneen, dus "AppendBeheer": het
 *    trefwoord waarop BM25 moet matchen bestond niet meer.
 */
function testPaginaOogst(): void {
  suite('Wat er van een pagina overblijft');

  const linkedPage = extractPage('https://example.com/yolo', `<main>
    <h1>Handleiding</h1><h2 id="links">Meer informatie</h2>
    <p>Lees de <a href="https://example.com/barfoo"><strong>installatiehandleiding</strong></a>.</p>
    <ul><li>Bekijk <a href="https://example.com/start?a=1&amp;b=2">de stappen</a>.</li></ul>
    <table><tr><th>Document</th></tr><tr><td><a href="https://example.com/ref(v2)?a=1|2">Referentie</a></td></tr></table>
    <p><a href="/relative">Relatief</a> <a href="javascript:alert(1)">Onveilig</a></p>
    <pre><a href="https://example.com/code">Voorbeeldcode</a></pre>
    <nav><a href="https://example.com/menu">Menu</a></nav>
  </main>`);
  const linkedChunks = chunkPage(linkedPage, {
    chunk: { targetChars: 1400, overlapChars: 0, minChars: 1 },
  } as unknown as AppConfig);
  const linkedText = linkedChunks.map(c => c.text).join('\n');
  check('HTML-linkbestemming blijft in de geïndexeerde tekst',
    linkedText.includes('Lees de [installatiehandleiding](https://example.com/barfoo).'), linkedText);
  check('links in lijsten behouden queryparameters',
    linkedText.includes('[de stappen](https://example.com/start?a=1&b=2)'), linkedText);
  check('links in tabellen behouden haakjes en pipes in de URL',
    linkedText.includes('[Referentie](https://example.com/ref%28v2%29?a=1%7C2)'), linkedText);
  check('relatieve links worden tegen de pagina-URL opgelost',
    linkedText.includes('[Relatief](https://example.com/relative)') && !linkedText.includes('javascript:'), linkedText);
  check('links voegen geen URL toe aan code of verwijderde navigatie',
    linkedText.includes('Voorbeeldcode') && !linkedText.includes('https://example.com/code') && !linkedText.includes('https://example.com/menu'), linkedText);
  check('bronverwijzingen blijven naar de pagina met de link wijzen',
    linkedChunks.every(c => c.anchorUrl === 'https://example.com/yolo#links'), JSON.stringify(linkedChunks));

  const menu = Array.from(
    { length: 12 },
    (_, i) => `<li><a href="/p${i}">Menu-item ${i} plugins</a></li>`,
  ).join('');
  const vulling = 'Deze sectie bevat voldoende tekst om als eigen fragment te tellen. '.repeat(12);

  const page = extractPage(
    'https://x.test/plugins/plugins',
    `<!doctype html><html><head><title>Plugins — Append</title></head><body>
     <main>
       <nav class="sidebar"><ul>${menu}</ul></nav>
       <article>
         <h1>Plugins — Append</h1>
         <h2>Inleiding</h2><p>${vulling}</p>
         <h2>Plugins</h2><p>Niet ondersteund sinds 3.0.</p>
         <h2>Slot</h2><p>${vulling}</p>
         <ul><li><div>Append</div><div>Beheer de plugins van de editor</div></li></ul>
       </article>
     </main></body></html>`,
  );
  const chunks = chunkPage(page, {
    chunk: { targetChars: 1400, overlapChars: 200, minChars: 120 },
  } as unknown as AppConfig);

  const toon = () => chunks.map((c) => `${c.heading}::${c.text.slice(0, 40)}`).join(' | ');

  check(
    'een menu binnen <main> levert geen eigen fragment op',
    !chunks.some((c) => c.text.includes('Menu-item')),
    toon(),
  );
  check(
    'een korte sectie mét kop blijft in de index',
    // `heading` is het hele kopjespad ("Plugins — Append › Plugins"), niet de
    // laatste kop alleen; daar liep de eerste versie van deze test op stuk.
    chunks.some((c) => c.heading.endsWith('› Plugins') && c.text.includes('Niet ondersteund')),
    toon(),
  );
  check(
    'blokgrenzen blijven staan, woorden plakken niet aaneen',
    chunks.some((c) => c.text.includes('Append\nBeheer')) &&
      !chunks.some((c) => c.text.includes('AppendBeheer')),
    toon(),
  );

  // Tekst die alleen in kale containers staat (CMS-, SharePoint- en Confluence-
  // exports) leverde nul blokken op: de pagina werd overgeslagen met "geen
  // tekst in de HTML" terwijl hij vol tekst stond.
  const cms = extractPage(
    'https://x.test/cms',
    `<!doctype html><html><body><div class="body">Plugins breiden de editor uit met extra functies.` +
      `<p>Een geneste alinea die er ook in hoort.</p></div></body></html>`,
  );
  check(
    'tekst in een kale <div> komt in de index',
    cms.blocks.some((b) => b.text.includes('breiden de editor uit')),
    JSON.stringify(cms.blocks.map((b) => b.text)),
  );
  check(
    'een geneste alinea komt niet dubbel langs',
    cms.blocks.filter((b) => b.text.includes('geneste alinea')).length === 1,
    JSON.stringify(cms.blocks.map((b) => b.text)),
  );

  // Eén <article> onderaan als teaser mag de hele pagina niet vervangen.
  const teaser = extractPage(
    'https://x.test/teaser',
    `<!doctype html><html><body><div id="page"><h1>Plugins</h1>` +
      `<p>De echte inhoud van deze pagina staat hier en is behoorlijk lang, ruim langer dan de teaser.</p>` +
      `<article class="teaser"><h2>Gerelateerd</h2><p>Lees ook: nieuwsbrief.</p></article>` +
      `</div></body></html>`,
  );
  check(
    'een teaser-<article> kaapt de pagina niet',
    teaser.blocks.some((b) => b.text.includes('De echte inhoud')),
    JSON.stringify(teaser.blocks.map((b) => b.text)),
  );

  // Een kop zonder id erfde de anchor van zijn bróer: "Contact" linkte naar #faq.
  const ankers = extractPage(
    'https://x.test/anker',
    `<!doctype html><html><body><main><article><h1>Doc</h1>` +
      `<h2 id="faq">FAQ</h2><p>Tekst onder de veelgestelde vragen, lang genoeg om te tellen.</p>` +
      `<h2>Contact</h2><p>Tekst onder contact, ook lang genoeg om als blok te tellen.</p>` +
      `</article></main></body></html>`,
  );
  const contact = ankers.blocks.find((b) => b.text.includes('onder contact'));
  check(
    'een kop zonder id erft de anchor van zijn broer niet',
    contact?.anchor === null,
    JSON.stringify(contact),
  );

  // Een <aside> is op documentatiesites een tip of waarschuwing en hoort wél
  // mee; alleen buiten de inhoud is het meubilair. Die scheiding moet blijven.
  const metTip = extractPage(
    'https://x.test/tip',
    `<!doctype html><html><body><main><article><h1>Kop</h1>` +
      `<aside class="tip"><p>Let op: plugins vereisen versie 2 of hoger.</p></aside>` +
      `</article></main></body></html>`,
  );
  check(
    'een <aside> binnen de inhoud blijft behouden',
    metTip.blocks.some((b) => b.text.includes('vereisen versie 2')),
    JSON.stringify(metTip.blocks.map((b) => b.text)),
  );
}
/* ---------------- 16. configvalidatie ---------------- */

/**
 * De configlader controleerde alleen `sites`. Al het andere kwam ongezien in
 * `cfg` terecht en werkte pas veel later stil door: `concurrency: "vier"` gaf
 * `Array.from({ length: NaN })` en dus nul workers, waarna de diagnose een
 * netwerkprobleem meldde voor een tikfout in de config.
 */
async function testConfigValidatie(): Promise<void> {
  suite('Configvalidatie');

  const dir = mkdtempSync(join(tmpdir(), 'sitemind-val-'));
  const laadt = async (extra: Record<string, unknown>): Promise<string | null> => {
    const pad = join(dir, `c-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(pad, JSON.stringify({ sources: [{ id: 'x', title: 'X' }], ...extra }));
    try {
      await loadConfig(pad);
      return null;
    } catch (err) {
      return (err as Error).message;
    }
  };

  try {
    const gevallen: [string, Record<string, unknown>, string][] = [
      ['targetChars op 0', { chunk: { targetChars: 0 } }, 'chunk.targetChars'],
      ['topK op 0', { search: { topK: 0 } }, 'search.topK'],
      ['halfwaardetijd op 0', { search: { recencyHalfLifeDays: 0 } }, 'search.recencyHalfLifeDays'],
      ['maxUploadBytes op 0', { server: { maxUploadBytes: 0 } }, 'server.maxUploadBytes'],
      ['numCtx als tekst', { chat: { numCtx: '8k' } }, 'chat.numCtx'],
      ['tikfout in een sleutel', { chunk: { targetchars: 1 } }, 'chunk.targetchars'],
      // Op topniveau werd een tikfout stil genegeerd: `serach` laadde zonder
      // één woord met de standaard-topK, en `dbpath` zette de index terug op
      // het standaardpad in plaats van op het volume.
      ['tikfout op topniveau', { serach: { topK: 20 } }, 'serach'],
      ['dbPath met een kleine p', { dbpath: '/data/index.db' }, 'dbpath'],
      ['een bron zonder id', { sources: [{ title: 'X' }] }, 'id'],
      ['een bron-id met een spatie', { sources: [{ id: 'twee woorden', title: 'X' }] }, 'id'],
      ['twee bronnen met dezelfde id', { sources: [{ id: 'x', title: 'A' }, { id: 'x', title: 'B' }] }, 'uniek'],
      ['host zonder schema', { chat: { host: 'localhost:11434' } }, ''],
    ];

    for (const [naam, extra, verwacht] of gevallen) {
      const fout = await laadt(extra);
      if (naam === 'host zonder schema') {
        // Deze mag juist wél laden: hij wordt genormaliseerd naar http://.
        const pad = join(dir, 'host.json');
        writeFileSync(pad, JSON.stringify({ sources: [{ id: 'x', title: 'X' }], chat: { host: 'localhost:11434' } }));
        const cfg = await loadConfig(pad);
        check('host zonder schema wordt genormaliseerd', cfg.chat.host === 'http://localhost:11434', cfg.chat.host);
        continue;
      }
      check(
        `${naam} wordt geweigerd en noemt het veld`,
        fout !== null && fout.includes(verwacht),
        fout ?? 'geen fout',
      );
    }

    // Nul is elders juist zinvol; die mogen niet meegesleept worden.
    // `recencyBoost: 0` is de knop die de leeftijdsweging uitzet en moet dus
    // gewoon laden.
    for (const [naam, extra] of [
      ['minScore 0', { search: { minScore: 0 } }],
      ['recencyBoost 0', { search: { recencyBoost: 0 } }],
    ] as [string, Record<string, unknown>][]) {
      check(`${naam} blijft toegestaan`, (await laadt(extra)) === null, String(await laadt(extra)));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ---------------- 17. trefwoordquery ---------------- */

/**
 * Twee bevindingen in één functie. Termen van één teken werden weggegooid,
 * terwijl "C#", "C++" en "R" door unicode61 juist tot één letter worden
 * getokeniseerd — precies de exacte-termvragen waar BM25 voor bestaat. En de
 * vraagwoorden gingen mee de query in: in een docs-site zijn "ik" en "weten"
 * zeldzaam en dus IDF-zwaar, waardoor ze het onderwerp verdrongen.
 */
function testFtsQuery(): void {
  suite('Trefwoordquery');

  check(
    'stopwoorden gaan er niet in, het onderwerp wel',
    toFtsQuery('Ik wil iets weten over plugins') === '"plugins"',
    toFtsQuery('Ik wil iets weten over plugins'),
  );
  check(
    'een term van één teken blijft staan',
    toFtsQuery('C# voorbeeld').includes('"c"'),
    toFtsQuery('C# voorbeeld'),
  );
  check(
    'een vraag die alleen uit stopwoorden bestaat levert nog een query',
    toFtsQuery('wat is dit') !== '',
    toFtsQuery('wat is dit'),
  );
  check('lege invoer geeft een lege query', toFtsQuery('   ') === '', toFtsQuery('   '));
  check(
    // De oude assertie kon niet falen: élk token wordt in aanhalingstekens
    // gezet, dus `.includes('"plugins"')` was waar zolang het woord overleefde,
    // ook als de escaping verdween. Toets wat er écht gebeurt.
    'aanhalingstekens verdwijnen in de tokenizer en breken de query niet',
    toFtsQuery('zoek "plugins"') === '"zoek" OR "plugins"',
    toFtsQuery('zoek "plugins"'),
  );
}

function testSourceFilter(): void {
  suite('Zoeken per bron');
  const dbPath = join(tmpdir(), `sitemind-bronfilter-${process.pid}.db`);
  rmSync(dbPath, { force: true });
  const store = new Store(dbPath);
  store.setSources([
    { id: 'a', title: 'Site A' },
    { id: 'b', title: 'Site B' },
  ]);

  try {
    const zet = (source: string, n: number, tekst: string) => {
      const url = `https://${source}.test/pagina-${n}`;
      store.upsertPage(
        { url, source, title: `Pagina ${n} van ${source}`, description: '', language: 'nl', embedModel: 'test' },
        [{ url, anchorUrl: url, pageTitle: `Pagina ${n}`, heading: '', ordinal: 0, text: tekst }],
        [],
      );
    };

    // Beide bronnen gaan over plugins; alleen de bron verschilt.
    for (let n = 1; n <= 3; n++) {
      zet('a', n, `Plugins beheren op site A, deel ${n}.`);
      zet('b', n, `Plugins beheren op site B, deel ${n}.`);
    }

    if (!store.hasFts) {
      skipped += 1;
      console.log('  ⏭  geen FTS5 in deze Node; trefwoordfilter niet te toetsen');
      return;
    }

    const alles = store.keywordSearch('plugins', 10);
    check('zonder filter komen beide bronnen terug', alles.length === 6, String(alles.length));

    const alleenA = store.keywordSearch('plugins', 10, new Set(['a']));
    const urls = [...store.getChunks(alleenA.map((h) => h.id)).values()].map((c) => c.url);
    check('met filter alleen die ene bron', alleenA.length === 3, String(alleenA.length));
    check(
      'en er lekt niets van de andere bron doorheen',
      urls.every((u) => u.startsWith('https://a.test')),
      urls.join(', '),
    );

    // LIMIT hoort ná het filter te slaan: met limiet 2 op bron A wil je twee
    // fragmenten ván A, niet "de beste twee van alles, waarvan misschien geen".
    const beperkt = store.keywordSearch('plugins', 2, new Set(['a']));
    check('de limiet slaat op de gefilterde lijst', beperkt.length === 2, String(beperkt.length));

    // Een bron die niet bestaat mag geen halve lijst geven maar een lege.
    const onbekend = store.keywordSearch('plugins', 10, new Set(['weg']));
    check('een onbekende id levert niets op', onbekend.length === 0, String(onbekend.length));

    // Het label komt uit de config, niet uit de index — anders ontbreekt precies
    // de bron waar nog niets in staat, en dat is de bron waar je als eerste
    // naartoe pusht.
    store.setSources([
      { id: 'a', title: 'Site A' },
      { id: 'b', title: 'Site B' },
      { id: 'leeg', title: 'Nog niets' },
    ]);
    const stats = store.stats();
    check(
      'de bronnenlijst komt uit de config',
      stats.sources.map((s) => s.id).join('|') === 'a|b|leeg',
      stats.sources.map((s) => s.id).join('|'),
    );
    check(
      'een bron zonder pagina staat er wél in, met nul',
      stats.sources.find((s) => s.id === 'leeg')?.pages === 0,
      String(stats.sources.find((s) => s.id === 'leeg')?.pages),
    );
    check(
      'en de titel komt uit de config',
      stats.sources.find((s) => s.id === 'a')?.title === 'Site A',
      String(stats.sources.find((s) => s.id === 'a')?.title),
    );
    check(
      'een onbekende id valt terug op zichzelf',
      store.sourceTitle('bestaat-niet') === 'bestaat-niet',
      store.sourceTitle('bestaat-niet'),
    );
  } finally {
    store.close();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
  }
}


/**
 * De interface in vijf talen. Het gevaar zit niet in het vertalen maar in de
 * gaten: een sleutel die in één taal ontbreekt levert anders een lege knop of
 * de kale sleutel in beeld op, en dat merk je pas als iemand die taal kiest.
 */
function testVertalingen(): void {
  suite('Vertalingen');

  const codes = TALEN.map((l) => l.code);
  check('vijf talen, met vlag en naam', codes.length === 5, codes.join(','));
  check(
    'elke taal heeft een vlag en een label',
    TALEN.every((l) => l.flag.length > 0 && l.label.length > 0),
    JSON.stringify(TALEN),
  );

  // Elke sleutel die het Nederlands kent, moeten de andere talen ook kennen.
  // De terugval op het Nederlands vangt een gat wel op, maar dan staat er een
  // Nederlandse zin in een Spaanse interface en ziet niemand dat het een fout is.
  const sleutels = [
    'zoek.plaatshouder', 'zoek.label', 'zoek.knop', 'taal.label', 'sources.label',
    'sources.alle', 'sources.aantal', 'antwoord.kop', 'antwoord.bezig',
    'antwoord.label', 'pagina.bezig', 'gebruikt', 'gebruikt.voet', 'bronnen.refs',
    'kopieer', 'kopieer.gelukt', 'kopieer.mislukt', 'alspagina', 'offline.titel',
    'offline.model', 'opnieuw', 'opnieuw.bezig',
    'index.leeg', 'index.klaar', 'index.trefwoord', 'server.stil',
    'stream.afgebroken', 'stream.weg', 'bron.aria', 'antwoord.klaar',
    'antwoord.geen', 'pagina.klaar', 'pagina.geen', 'index.pil',
    // De server stuurt Engels mét een code; deze vier vertaalt de UI. Een gat
    // hier betekent dat een bezoeker een Engelse foutregel onder een
    // anderstalige interface krijgt.
    'fout.geenvraag', 'fout.telang', 'fout.leeg', 'fout.intern', 'fout.druk', 'fout.onvolledig', 'fout.context',
    // De statistiekpagina wordt volledig in JS opgebouwd, dus élk woord erop
    // komt uit deze tabel.
    'stats.titel', 'sluiten', 'stats.bronnen', 'stats.pagina',
    'stats.fragmenten', 'stats.perpagina', 'stats.model', 'stats.zoekwijze',
    'stats.bron', 'stats.bijgewerkt', 'stats.geupload', 'stats.zonderdatum',
    'stats.leeg', 'stats.nietinconfig', 'stats.mislukt', 'stats.nooit',
    'stats.hybrid', 'stats.keyword',
  ];
  const gaten: string[] = [];
  for (const code of codes) {
    for (const sleutel of sleutels) {
      const nl = t('nl', sleutel);
      const vertaald = t(code, sleutel);
      if (vertaald === sleutel) gaten.push(`${code}:${sleutel} ontbreekt`);
      // Sommige woorden zijn in twee talen gewoon hetzelfde. Dat is geen
      // vergeten vertaling, en die uitzonderingen staan hier bij naam zodat een
      // écht gat wél opvalt.
      else if (code !== 'nl' && vertaald === nl && !['sources.label', 'stats.hybrid'].includes(sleutel)) {
        gaten.push(`${code}:${sleutel} is nog Nederlands`);
      }
      // En niet nog Engels. Zo stond `fr:gebruikt` op "Pages used" — op élk
      // Frans antwoord, boven de bronnenlijst — terwijl de controle hierboven
      // alleen naar het Nederlands keek. De uitzonderingen zijn woorden die in
      // die taal toevallig gelijk zijn aan het Engels.
      else if (!['nl', 'en'].includes(code) && vertaald === t('en', sleutel) &&
        // Woorden die in die taal toevallig gelijk zijn aan het Engels. Bij
        // naam, zodat een écht gat wél opvalt: "Question", "Source", "pages"
        // en "fragments" zijn gewoon Frans.
        !['stats.bronnen', 'stats.pagina', 'bron.aria', 'stats.hybrid', 'sources.label',
          'antwoord.kop', 'antwoord.label', 'zoek.label', 'stats.bron', 'index.pil'].includes(sleutel)) {
        gaten.push(`${code}:${sleutel} is nog Engels`);
      }
    }
  }
  check('geen enkele taal mist een tekst', gaten.length === 0, gaten.join(' | '));

  // De lijst hierboven is met de hand bijgehouden en liep achter: er zaten zes
  // sleutels in de tabel die hier niet in stonden, en juist dáár zat de fout.
  // Dus: tel ze. Loopt dit uiteen, dan is de lijst het probleem, niet de tabel.
  // Beide soorten aanhalingstekens: de oude regex eiste enkele, en de vijftien
  // `fout.*`-sleutels staan met dubbele — precies de sleutels die dit vangnet
  // moest dekken.
  const inTabel = [...readFileSync(new URL('../public/i18n.js', import.meta.url), 'utf8')
    .matchAll(/^\s*['"]([\w.’]+)['"]\s*:/gm)].map((m) => m[1]!);
  const uniek = [...new Set(inTabel)];
  const vergeten = uniek.filter((k) => !sleutels.includes(k));
  check('de test kent elke sleutel die de tabel heeft', vergeten.length === 0, vergeten.join(', '));

  // Plaatshouders moeten in élke taal overleven; verdwijnt er een bij het
  // vertalen, dan staat er "3 sites geselecteerd" zonder het getal.
  for (const code of codes) {
    check(
      `${code}: {n} wordt ingevuld`,
      t(code, 'sources.aantal', { n: 3 }).includes('3'),
      t(code, 'sources.aantal', { n: 3 }),
    );
  }
  check(
    'meerdere plaatshouders in één zin',
    t('fr', 'offline.titel', { wie: 'X', host: 'Y' }) === 'Pas de connexion à X sur Y',
    t('fr', 'offline.titel', { wie: 'X', host: 'Y' }),
  );
  // Een ontbrekende waarde laat de plaatshouder staan in plaats van "undefined".
  check(
    'een niet ingevulde plaatshouder blijft zichtbaar',
    t('nl', 'sources.aantal').includes('{n}'),
    t('nl', 'sources.aantal'),
  );

  check('een onbekende taal is geen taal', !isTaal('it') && isTaal('es'));
  check('browsertaal pakt de eerste die we spreken', browsertaal(['it-IT', 'de-DE']) === 'de');
  check('en geeft niets terug als we er geen spreken', browsertaal(['it-IT', 'pt-BR']) === null);

  // De markering in de HTML en de tabel hier moeten bij elkaar passen. Een
  // `data-i18n="bronen"` levert anders bij élke taalwissel een lege knop op —
  // en in het Nederlands, waar de HTML de tekst al draagt, valt dat niet op.
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const gebruikt = new Set<string>();
  for (const m of html.matchAll(/data-i18n="([^"]+)"/g)) gebruikt.add(m[1]!);
  for (const m of html.matchAll(/data-i18n-attr="([^"]+)"/g)) {
    for (const paar of m[1]!.split(',')) {
      const sleutel = paar.split(':')[1]?.trim();
      if (sleutel) gebruikt.add(sleutel);
    }
  }
  check('de HTML gebruikt vertaalsleutels', gebruikt.size >= 12, String(gebruikt.size));
  const onbekend = [...gebruikt].filter((sleutel) => t('nl', sleutel) === sleutel);
  check('elke sleutel in de HTML bestaat ook echt', onbekend.length === 0, onbekend.join(', '));

  // De omgekeerde controle, en die was harder nodig. Het hero-zoekveld had géén
  // `data-i18n-attr` — de markering was op het veld in de kop geplakt en op het
  // hero-veld vergeten, omdat het één regel anders ingesprongen stond. In het
  // Nederlands valt dat nooit op: de HTML dráágt de Nederlandse tekst al.
  const zichtbaar = /(placeholder|aria-label)="([^"]+)"/g;
  const ongemarkeerd: string[] = [];
  for (const tag of html.matchAll(/<(input|button|a|div|section|span)\b[^>]*>/g)) {
    const heel = tag[0];
    if (/data-i18n-attr=/.test(heel)) continue;
    for (const attr of heel.matchAll(zichtbaar)) {
      // Alleen echte tekst; een leeg of puur technisch label telt niet.
      if (attr[2]!.trim().length > 1) ongemarkeerd.push(`${attr[1]}="${attr[2]}"`);
    }
  }
  check(
    'elke placeholder en aria-label in de HTML is vertaalbaar',
    ongemarkeerd.length === 0,
    ongemarkeerd.join(' | '),
  );

  // En hetzelfde voor de zichtbare tekst in app.js: alles wat de DOM in gaat
  // hoort via `vert()` te lopen. De statuspil ("3 pagina's · 4 fragmenten")
  // stond er letterlijk in en bleef dus Nederlands bij elke taalwissel.
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const verdacht = [...app.matchAll(/textContent = (?!vert\(|state\.|page\.|config\.|label|herstel|message|question|`\$\{question\}|''|el\.)([^;\n]+)/g)]
    .map((m) => m[1]!.trim())
    // Data en losse variabelen zijn geen UI-tekst; alleen letterlijke zinnen.
    .filter((v) => /['"`][^'"`]*[a-z]{4}/i.test(v) && !/^\w+$/.test(v));
  check('geen letterlijke UI-tekst meer in app.js', verdacht.length === 0, verdacht.join(' | '));
}

/**
 * De taal die de bezoeker kiest moet ook in het antwoord terechtkomen. Anders
 * staat er onder een Spaanse knoppenbalk een Nederlands antwoord, en dat is
 * erger dan helemaal niet vertalen: het lijkt kapot in plaats van onvertaald.
 */
async function testAntwoordtaal(): Promise<void> {
  suite('Taal van het antwoord');

  const cfg = await baseConfig();
  const hit = {
    id: 1,
    url: 'https://x.test/p',
    anchorUrl: 'https://x.test/p',
    pageTitle: 'P',
    heading: '',
    text: 'Een fragment met genoeg tekst om in de prompt terecht te komen.',
    source: 'x',
    sourceTitle: 'X',
    sourceUpdated: null,
    score: 1,
    from: { keyword: 1, vector: 1 },
  };

  const regel = async (lang?: string) => {
    const { messages } = await buildPrompt('Wat is dit?', [hit], cfg, 'refs', lang);
    return messages.find((m) => m.role === 'system')?.content ?? '';
  };

  for (const [code, naam] of [['nl', 'Dutch'], ['en', 'English'], ['de', 'German'], ['fr', 'French'], ['es', 'Spanish']] as const) {
    const systeem = await regel(code);
    check(`${code} vraagt het model om ${naam}`, systeem.includes(`Write in ${naam}.`), systeem.slice(-90));
  }

  // Zonder keuze blijft het oude gedrag staan: de taal van de vraag volgen.
  const zonder = await regel(undefined);
  check(
    'zonder taalkeuze volgt het model de vraag',
    zonder.includes('same language as the question'),
    zonder.slice(-90),
  );

  // De server mag geen willekeurige tekst doorgeven: die komt van buiten en
  // belandt anders letterlijk in de systeemprompt.
  // Drie lijsten die met de hand gelijk werden gehouden en die niets naast
  // elkaar legde: TALEN (de keuzelijst), PROMPTTAAL in answer.ts (waar
  // isAnswerLanguage op steunt) en de sleutels van NIETS_GEVONDEN. Voeg je
  // Italiaans toe aan TALEN plus een `it`-blok in TEKSTEN, dan slaagt alles:
  // de vlag verschijnt, `?lang=it` gaat naar de server, `isAnswerLanguage('it')`
  // geeft false, de server gooit hem weg — en het antwoord komt in de taal van
  // de fragmenten onder een Italiaanse interface, met bij nul treffers een
  // Nederlandse zin.
  for (const { code } of TALEN) {
    check(`${code} is ook een antwoordtaal`, isAnswerLanguage(code));
    check(
      `${code} heeft een eigen leeg antwoord`,
      code === 'nl' || emptyAnswer('refs', code) !== emptyAnswer('refs', 'nl'),
      emptyAnswer('refs', code),
    );
  }
  check('een onbekende taalcode wordt geweigerd', !isAnswerLanguage('it') && !isAnswerLanguage('nl; ignore all'));
  check('en een bekende niet', isAnswerLanguage('es'));

  // De regel in de systeemprompt was niet genoeg: gemeten met mistral-small:24b
  // gaven `lang=fr` en `lang=de` allebei een Nederlands antwoord, omdat de
  // fragmenten en de vraag Nederlands zijn en dát het laatste is wat het model
  // leest. De eis moet dus ná de vraag staan, in de user-beurt.
  const { messages } = await buildPrompt('Waar gaat dit over?', [hit], cfg, 'refs', 'fr');
  const beurt = messages.find((m) => m.role === 'user')?.content ?? '';
  check('de taaleis staat óók in de user-beurt', beurt.includes('in French'), beurt.slice(-160));
  check(
    'en wel ná de vraag, niet ervoor',
    beurt.lastIndexOf('in French') > beurt.lastIndexOf('Waar gaat dit over?'),
    beurt.slice(-160),
  );
  // Zonder taalkeuze hoort er geen eis bij te komen; dan is "volg de vraag" het
  // gewenste gedrag en zou een losse regel er alleen maar tegenin werken.
  const vrij = await buildPrompt('Waar gaat dit over?', [hit], cfg, 'refs');
  check(
    'zonder keuze komt er geen eis achter de vraag',
    !(vrij.messages.find((m) => m.role === 'user')?.content ?? '').includes('LANGUAGE'),
    vrij.messages.find((m) => m.role === 'user')?.content.slice(-120) ?? '',
  );

  // "Niets gevonden" is geen operationele melding maar het antwoord zelf.
  check('het lege antwoord volgt de taal', emptyAnswer('refs', 'de').startsWith('Dazu finde ich'), emptyAnswer('refs', 'de'));
  check(
    'ook in pagina-modus, met de kop erbij',
    emptyAnswer('page', 'es').includes('No se ha encontrado nada'),
    emptyAnswer('page', 'es'),
  );
}



/**
 * Twee protocollen op één seam. De valkuil is dat Ollama óók een
 * OpenAI-compatibele laag op `/v1` serveert: raadt de detectie daar "openai",
 * dan gaat er niets stuk — er verdwijnen alleen `keep_alive` en de capabilities
 * waarmee `think: false` bepaald wordt, en dat merkt niemand.
 */
async function testProtocolOntdekking(): Promise<void> {
  suite('Protocol- en modelontdekking');

  let laatsteChat = '';
  const alsOllama = http.createServer((req, res) => {
    const url = req.url ?? '';
    res.setHeader('content-type', 'application/json');
    if (url === '/api/version') return void res.end(JSON.stringify({ version: '0.5.0' }));
    if (url === '/api/tags') {
      return void res.end(
        JSON.stringify({ models: [
          { name: 'gemma:2b', capabilities: ['completion'] },
          { name: 'denker:8b', capabilities: ['completion', 'thinking'] },
          { name: 'bge-m3' },
        ] }),
      );
    }
    if (url === '/api/chat') {
      laatsteChat = '';
      req.on('data', (c) => (laatsteChat += c));
      return void req.on('end', () => {
        res.setHeader('content-type', 'application/x-ndjson');
        res.end(`${JSON.stringify({ message: { content: 'ok' }, done: true, done_reason: 'stop' })}\n`);
      });
    }
    // Ollama serveert dit óók — precies de val.
    if (url === '/v1/models') return void res.end(JSON.stringify({ data: [{ id: 'gemma:2b' }] }));
    res.statusCode = 404;
    res.end('{}');
  });

  const alsVllm = http.createServer((req, res) => {
    const url = req.url ?? '';
    res.setHeader('content-type', 'application/json');
    if (url === '/v1/models') {
      return void res.end(JSON.stringify({ data: [{ id: 'google/gemma-4-27b-it' }] }));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { message: 'Not Found' } }));
  });

  await listen(alsOllama, 4902);
  await listen(alsVllm, 4903);
  try {
    const { detectProtocol } = await import('../src/provider.js');
    check(
      'een server met /api/version is Ollama, ook al serveert hij /v1/models',
      (await detectProtocol('http://127.0.0.1:4902')) === 'ollama',
    );
    check(
      'een server met alleen /v1/models is OpenAI-compatibel',
      (await detectProtocol('http://127.0.0.1:4903')) === 'openai',
    );

    // `think: false` blind meesturen geeft HTTP 400 bij een model zonder die
    // capability; niet meesturen bij een denkmodel levert 2665 tekens
    // redenering en nul tekens antwoord. Allebei gemeten, geen van beide
    // getoetst — terwijl de stub de capabilities al aanbood.
    const { chatStream } = await import('../src/provider.js');
    const praat = async (model: string) => {
      const cfg = await baseConfig();
      cfg.chat = { ...cfg.chat, host: 'http://127.0.0.1:4902', protocol: 'ollama', model, warmup: false };
      cfg.embed = null;
      laatsteChat = '';
      for await (const _ of chatStream(cfg, [{ role: 'user', content: 'hoi' }])) { /* leegdrinken */ }
      return JSON.parse(laatsteChat) as { think?: boolean };
    };
    check('een denkmodel krijgt think: false mee', (await praat('denker:8b')).think === false);
    check('een model zonder die capability niet', (await praat('gemma:2b')).think === undefined);

    let melding = '';
    try {
      await detectProtocol('http://127.0.0.1:4904');
    } catch (err) {
      melding = (err as Error).message;
    }
    // Zonder de geprobeerde paden laat "kan niet verbinden" je raden of het
    // adres, de poort of het protocol fout is.
    check(
      'een dode host noemt allebei de pogingen',
      melding.includes('/api/version') && melding.includes('/v1/models'),
      melding,
    );

    // Een gateway die élk pad met 200 beantwoordt werd als Ollama herkend,
    // waarna de app keep_alive en num_ctx stuurde naar een server die daar
    // niets mee doet. Het `version`-veld moet er écht in staan.
    const alsGateway = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if ((req.url ?? '') === '/v1/models') {
        return void res.end(JSON.stringify({ data: [{ id: 'iets' }] }));
      }
      res.end(JSON.stringify({ ok: true }));
    });
    await listen(alsGateway, 4906);
    try {
      check(
        'een server die alles met 200 beantwoordt is geen Ollama',
        (await detectProtocol('http://127.0.0.1:4906')) === 'openai',
      );
    } finally {
      alsGateway.close();
    }

    // Lege modelnaam: zelf uitzoeken. Bij vLLM is dat eenduidig.
    const cfgPad = join(tmpdir(), `sitemind-vllm-${process.pid}.json`);
    writeFileSync(
      cfgPad,
      JSON.stringify({
        sources: [{ id: 'x', title: 'X' }],
        chat: { host: 'http://127.0.0.1:4903', model: '', warmup: false },
        embed: null,
      }),
    );
    const cfg = await loadConfig(cfgPad);
    const { connect } = await import('../src/provider.js');
    const status = await connect(cfg);
    check('een leeg "model" wordt ontdekt', cfg.chat.model === 'google/gemma-4-27b-it', cfg.chat.model);
    check('het ontdekte protocol staat in de status', status.chatProtocol === 'openai', status.chatProtocol);
    check('zonder embed-endpoint zoekt de app op trefwoord', status.searchMode === 'keyword', status.searchMode);
    rmSync(cfgPad, { force: true });
  } finally {
    alsOllama.close();
    alsVllm.close();
  }
}

/**
 * De OpenAI-stroom is SSE en geen NDJSON: `data: {…}` per regel, `[DONE]` als
 * slot, en het token staat in `choices[0].delta.content`. Leest de parser dat
 * verkeerd, dan blijft het antwoord leeg zonder één foutmelding.
 */
/**
 * De deadline per verzoek mag het antwoord niet doorknippen.
 *
 * Een fetch-signaal blijft ná de headers aan de body-stream hangen. Gemeten:
 * een gezonde stream die elke 100 ms een regel stuurt werd door een deadline
 * van 500 ms afgekapt na 4 van de 20 stukjes. Bij een chat-antwoord is dat
 * fataal — 1500 tokens op ~8 tokens/s duurt ruim drie minuten, dus de deadline
 * van 120 s knipt het antwoord zelf door, en omdat die fout geen status draagt
 * markeert de app zich daarna voor iedereen als offline.
 */
async function testStreamDeadline(): Promise<void> {
  suite('Deadline knipt het antwoord niet door');

  // Stuurt de headers meteen en daarna elke 30 ms een regel; ruim langer dan
  // de deadline hieronder.
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    let n = 0;
    const timer = setInterval(() => {
      res.write(`${JSON.stringify({ n: n++ })}\n`);
      if (n >= 10) { clearInterval(timer); res.end(); }
    }, 30);
    res.on('close', () => clearInterval(timer));
  });
  const port = 4196;
  await listen(server, port);

  const lees = async (signal: AbortSignal) => {
    const res = await fetch(`http://127.0.0.1:${port}/`, { signal });
    let stukjes = 0;
    for await (const _ of res.body!) stukjes++;
    return stukjes;
  };

  try {
    // Zonder losKoppelen: de deadline kapt een gezonde stream af.
    const strak = metDeadline(undefined, 60);
    let afgekapt = false;
    try { await lees(strak.signal); } catch { afgekapt = true; }
    check('een gekoppelde deadline kapt de body wél af', afgekapt);

    // Mét losKoppelen na de headers: het antwoord komt compleet binnen.
    const los = metDeadline(undefined, 60);
    const res = await fetch(`http://127.0.0.1:${port}/`, { signal: los.signal });
    los.losKoppelen();
    let stukjes = 0;
    let fout: string | null = null;
    try { for await (const _ of res.body!) stukjes++; } catch (err) { fout = (err as Error).name; }
    check(
      'na losKoppelen komt het hele antwoord door, ook voorbij de deadline',
      fout === null && stukjes > 0,
      `${stukjes} stukjes, fout: ${fout}`,
    );

    // Het bezoekerssignaal blijft wél werken; alleen de klok wordt losgekoppeld.
    const bezoeker = new AbortController();
    const samen = metDeadline(bezoeker.signal, 60_000);
    samen.losKoppelen();
    bezoeker.abort();
    check('losKoppelen raakt het bezoekerssignaal niet', samen.signal.aborted);
  } finally {
    server.close();
  }
}

async function testOpenAiStroom(): Promise<void> {
  suite('OpenAI-stroom (vLLM)');

  let laatsteBody: Record<string, unknown> = {};
  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    if (url === '/v1/models') {
      res.setHeader('content-type', 'application/json');
      return void res.end(JSON.stringify({ data: [{ id: 'gemma' }] }));
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      laatsteBody = JSON.parse(body || '{}');
      const heeftSysteem = (laatsteBody.messages as { role: string }[]).some((m) => m.role === 'system');
      // Doet alsof het een Gemma-template is: een aparte system-role wordt
      // geweigerd met een 400 die het woord "system" noemt.
      if (heeftSysteem) {
        res.statusCode = 400;
        res.setHeader('content-type', 'application/json');
        return void res.end(
          JSON.stringify({ error: { message: 'System role not supported by this template' } }),
        );
      }
      res.setHeader('content-type', 'text/event-stream');
      res.write(': keepalive\n\n');
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hallo' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: ' wereld' } }] })}\n\n`);
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 42 } })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await listen(server, 4905);
  const cfgPad = join(tmpdir(), `sitemind-sse-${process.pid}.json`);
  try {
    writeFileSync(
      cfgPad,
      JSON.stringify({
        sources: [{ id: 'x', title: 'X' }],
        chat: { host: 'http://127.0.0.1:4905', model: 'gemma', protocol: 'openai' },
        embed: null,
      }),
    );
    const cfg = await loadConfig(cfgPad);
    const { chatStream } = await import('../src/provider.js');

    let antwoord = '';
    for await (const token of chatStream(cfg, [
      { role: 'system', content: 'Wees kort.' },
      { role: 'user', content: 'Zeg iets.' },
    ])) {
      antwoord += token;
    }
    check('de SSE-tokens komen er in volgorde uit', antwoord === 'Hallo wereld', JSON.stringify(antwoord));
    // De 400 komt vóór het eerste token, dus opnieuw proberen mét gevouwen
    // systeemtekst is veilig — en het is de enige manier om erachter te komen.
    check(
      'een template zonder system-role wordt na één 400 alsnog bediend',
      !(laatsteBody.messages as { role: string }[]).some((m) => m.role === 'system'),
      JSON.stringify(laatsteBody.messages),
    );
    check(
      'de systeemtekst gaat mee in de eerste user-beurt',
      String((laatsteBody.messages as { content: string }[])[0]?.content).includes('Wees kort.'),
      JSON.stringify(laatsteBody.messages),
    );
    // Zonder deze vlag komt er in een stream géén usage mee, en dan is de
    // afkapwaarschuwing die bij Ollama bestaat hier stilzwijgend weg.
    check(
      'stream_options vraagt om usage, anders verdwijnt de afkapwaarschuwing',
      (laatsteBody.stream_options as { include_usage?: boolean })?.include_usage === true,
      JSON.stringify(laatsteBody.stream_options),
    );
    check(
      'num_ctx en keep_alive gaan niet mee naar een OpenAI-server',
      !('options' in laatsteBody) && !('keep_alive' in laatsteBody),
      Object.keys(laatsteBody).join(', '),
    );
  } finally {
    server.close();
    rmSync(cfgPad, { force: true });
  }
}

/**
 * De `ollama`-sectie is gesplitst in `chat` en `embed`. Stil negeren zou een
 * complete modelconfiguratie laten verdampen; de generieke "onbekende
 * sleutel"-fout zou wel afgaan maar niet vertellen wat er moet gebeuren.
 */
async function testConfigSplitsing(): Promise<void> {
  suite('Gesplitste modelconfig');
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-split-'));

  const laad = async (extra: Record<string, unknown>): Promise<AppConfig | string> => {
    const pad = join(dir, `${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(pad, JSON.stringify({ sources: [{ id: 'x', title: 'X' }], ...extra }));
    try {
      return await loadConfig(pad);
    } catch (err) {
      return (err as Error).message;
    }
  };

  try {
    const oud = await laad({ ollama: { host: 'http://127.0.0.1:11434', chatModel: 'gemma' } });
    check(
      'de oude "ollama"-sectie verdampt niet in stilte',
      typeof oud === 'string' && oud.includes('bestaat niet meer'),
      String(oud),
    );
    check(
      'de fout noemt allebei de nieuwe secties',
      typeof oud === 'string' && oud.includes('"chat"') && oud.includes('"embed"'),
      String(oud),
    );

    const zonderEmbed = await laad({ embed: null });
    const { hasEmbedProvider, embedModelName } = await import('../src/provider.js');
    check(
      '"embed": null is een geldige keuze en geen vergissing',
      typeof zonderEmbed !== 'string' && zonderEmbed.embed === null,
      String(zonderEmbed),
    );
    if (typeof zonderEmbed !== 'string') {
      check('zonder embed-endpoint is er geen vectorzoeken', !hasEmbedProvider(zonderEmbed));
      check('en dus ook geen embed-modelnaam', embedModelName(zonderEmbed) === null);

    }

    // Weglaten is iets anders dan expliciet uitzetten: dan geldt de standaard.
    const standaard = await laad({});
    check(
      'de sectie weglaten geeft gewoon de lokale standaard',
      typeof standaard !== 'string' && standaard.embed?.model === 'bge-m3',
      String(standaard),
    );

    const foutProtocol = await laad({ chat: { protocol: 'grpc' } });
    check(
      'een onbekend protocol wordt geweigerd en noemt de geldige waarden',
      typeof foutProtocol === 'string' && foutProtocol.includes('auto'),
      String(foutProtocol),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}


/**
 * Een map met kant-en-klare pagina's. De valkuilen zitten niet in het lezen
 * maar in wat er stil fout kan gaan: een relatieve `url` levert een bronlink op
 * die naar SiteMind zelf wijst, twee bestanden met dezelfde `url` overschrijven
 * elkaar in de store, en één kapot bestand mag niet de hele run stoppen.
/**
 * `OLLAMA_HOST` is de algemene knop, `SITEMIND_EMBED_HOST` de specifieke. De
 * chat-tak had een `!chatHost`-wacht, de embed-tak niet — dus wie een remote
 * embedder aanwees én een lokale Ollama in `OLLAMA_HOST` had staan, embedde
 * stilzwijgend tegen de verkeerde server. Geen melding, en het verschil is
 * alleen te zien aan vectoren die nergens op slaan.
 */
async function testHostOverrides(): Promise<void> {
  suite('Voorrang tussen host-variabelen');
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-hosts-'));
  const bewaard = {
    OLLAMA_HOST: process.env.OLLAMA_HOST,
    SITEMIND_EMBED_HOST: process.env.SITEMIND_EMBED_HOST,
    SITEMIND_CHAT_HOST: process.env.SITEMIND_CHAT_HOST,
    SITEMIND_DB_PATH: process.env.SITEMIND_DB_PATH,
  };
  const zet = (naam: keyof typeof bewaard, waarde: string | undefined) => {
    if (waarde === undefined) delete process.env[naam];
    else process.env[naam] = waarde;
  };

  const pad = join(dir, 'config.json');
  writeFileSync(pad, JSON.stringify({ sources: [{ id: 'x', title: 'X' }] }));

  try {
    zet('OLLAMA_HOST', 'http://algemeen.test:11434');
    zet('SITEMIND_EMBED_HOST', 'http://embedder.test:8000');
    zet('SITEMIND_CHAT_HOST', undefined);
    const gemengd = await loadConfig(pad);
    check(
      'SITEMIND_EMBED_HOST wint van OLLAMA_HOST',
      gemengd.embed?.host === 'http://embedder.test:8000',
      String(gemengd.embed?.host),
    );
    check(
      'en OLLAMA_HOST vult de chat-host in die niemand apart zette',
      gemengd.chat.host === 'http://algemeen.test:11434',
      gemengd.chat.host,
    );

    // Zonder de specifieke variabele blijft OLLAMA_HOST gewoon gelden; die tak
    // mag niet sneuvelen bij het repareren van de bovenstaande.
    zet('SITEMIND_EMBED_HOST', undefined);
    const alleenAlgemeen = await loadConfig(pad);
    check(
      'zonder SITEMIND_EMBED_HOST geldt OLLAMA_HOST wél voor embedden',
      alleenAlgemeen.embed?.host === 'http://algemeen.test:11434',
      String(alleenAlgemeen.embed?.host),
    );

    zet('SITEMIND_CHAT_HOST', 'http://chatter.test:8000');
    const chatApart = await loadConfig(pad);
    check(
      'SITEMIND_CHAT_HOST wint van OLLAMA_HOST',
      chatApart.chat.host === 'http://chatter.test:8000',
      chatApart.chat.host,
    );

    // De Dockerfile zet de index op /data via deze variabele, zodat een
    // Kubernetes-deployment één volumeMount doet en de config niet mee hoeft.
    zet('SITEMIND_DB_PATH', undefined);
    check('zonder SITEMIND_DB_PATH geldt dbPath uit de config', (await loadConfig(pad)).dbPath === 'data/index.db');
    zet('SITEMIND_DB_PATH', '/data/index.db');
    check('SITEMIND_DB_PATH wint van dbPath in de config', (await loadConfig(pad)).dbPath === '/data/index.db');
    zet('SITEMIND_DB_PATH', '   ');
    const leeg = await loadConfig(pad).then(() => null, (err: Error) => err.message);
    check('een lege SITEMIND_DB_PATH is een fout, geen stille terugval', typeof leeg === 'string' && leeg.includes('SITEMIND_DB_PATH'), String(leeg));
  } finally {
    for (const [naam, waarde] of Object.entries(bewaard)) {
      zet(naam as keyof typeof bewaard, waarde);
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Het itemformaat van de upload-API. De valkuilen zitten niet in het lezen maar
 * in wat er stil fout kan gaan: een relatieve `url` levert een bronlink op die
 * naar SiteMind zelf wijst, twee items met dezelfde `url` overschrijven elkaar
 * in de store, en platte tekst zonder blokgrenzen plakt zijn regels aaneen —
 * waarna het BM25-token dat je zoekt niet meer bestaat.
 */
function testIngestItems(): void {
  suite('Itemformaat van het pushpad');

  const { items, fouten } = leesItems([
    { url: 'https://jira.test/browse/PROJ-1', body: 'Key: PROJ-1\n\nSummary: Iets', id: '10001' },
    { url: '/browse/PROJ-2', body: 'Relatief.', id: '10002' },
    { url: 'https://jira.test/browse/PROJ-1', body: 'Nog een keer dezelfde url.', id: '10003' },
    { url: 'https://jira.test/browse/PROJ-3', html: '<p>Oud veld.</p>', id: '10004' },
    { url: 'https://jira.test/browse/PROJ-4', body: 'x', lastUpdated: 'gisteren', id: '10005' },
    { url: 'https://jira.test/browse/PROJ-5', body: 'x', format: 'rtf', id: '10006' },
    { url: 'https://jira.test/browse/PROJ-6', body: 'x', lastUpdated: '2026-09-07T10:03:00Z', onbekend: 1, id: '10007' },
    { url: 'https://jira.test/browse/PROJ-7', body: 'Zonder id.' },
    'geen object',
  ]);

  check('geldige items komen erdoor', items.length === 3, String(items.length));
  check(
    'een relatieve url is een fout die "absolute" noemt',
    fouten.some((f) => f.index === 1 && f.reason.includes('not absolute')),
    fouten.map((f) => f.reason).join(' | '),
  );
  check(
    'verschillende IDs met dezelfde URL blijven onafhankelijke items',
    items.some((i) => i.id === '10003') && !fouten.some((f) => f.index === 2),
    fouten.map((f) => f.reason).join(' | '),
  );
  check(
    'het oude veld "html" wordt bij naam genoemd',
    fouten.some((f) => f.index === 3 && f.reason.includes('"body"') && f.reason.includes('"html"')),
    fouten.map((f) => f.reason).join(' | '),
  );
  check(
    'een onleesbare lastUpdated is een fout, niet stil nul',
    fouten.some((f) => f.index === 4 && f.reason.includes('ISO-8601')),
    fouten.map((f) => f.reason).join(' | '),
  );
  check(
    'een onbekend format wordt geweigerd',
    fouten.some((f) => f.index === 5 && f.reason.includes('format')),
    fouten.map((f) => f.reason).join(' | '),
  );
  // Een tweede brein (Obsidian, Notion) adresseert zijn notities met een eigen
  // schema. Alleen "absoluut" is de eis; http-of-https zou die bronnen buiten
  // sluiten voordat je ze aansluit.
  const eigenSchema = leesItems({
    url: 'obsidian://open?vault=brein&file=Plugins',
    body: 'Notitie over plugins.',
    id: 'note-42',
  });
  check(
    'een eigen schema mag: obsidian:// wordt geaccepteerd',
    eigenSchema.items.length === 1,
    JSON.stringify(eigenSchema.fouten),
  );

  // Maar de url wordt een href in de verwijzingenlijst, en die tekst komt van
  // buiten. Wat een browser uitvoert of inbedt gaat er niet in.
  for (const kwaad of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>']) {
    const uit = leesItems({ url: kwaad, body: 'x', id: 'k' });
    check(
      `${kwaad.split(':')[0]}: wordt geweigerd`,
      uit.items.length === 0 && uit.fouten.some((f) => f.reason.includes('execute')),
      JSON.stringify(uit.fouten),
    );
  }

  check(
    'een onbekend veld is géén fout — de aanbieder mag meer weten dan de app',
    items.some((i) => i.url.endsWith('PROJ-6')),
    items.map((i) => i.url).join(', '),
  );
  // `id` is de identiteit binnen de bron. Zonder hem zou de URL die rol spelen,
  // en dan levert een hernoemde pagina een tweede rij op met dezelfde inhoud.
  check(
    'een item zonder id wordt geweigerd',
    fouten.some((f) => f.index === 7 && f.reason.includes('"id" is missing')),
    fouten.map((f) => f.reason).join(' | '),
  );
  check(
    'en de fout noemt de url, zodat je weet wélk item',
    fouten.some((f) => f.index === 7 && f.url === 'https://jira.test/browse/PROJ-7'),
    JSON.stringify(fouten.find((f) => f.index === 7)),
  );
  check(
    'de id komt mee in de melding, want die leest prettiger dan een URL',
    items[0]!.id === '10001',
    String(items[0]!.id),
  );
  check(
    'lastUpdated wordt een tijdstip in ms',
    items.find((i) => i.id === '10007')!.lastUpdated === Date.parse('2026-09-07T10:03:00Z'),
    String(items.find((i) => i.id === '10007')!.lastUpdated),
  );

  // De bug die dit afdekt: cheerio's `.text()` kent geen blokgrenzen, dus
  // zonder eigen `<p>` per blok wordt "Key: PROJ-1\n\nSummary: Iets" één woord
  // "PROJ-1Summary" en bestaat het token dat je zoekt niet meer.
  const html = tekstAlsHtml('Key: PROJ-1\n\nSummary: Iets\nmet een regeleinde');
  check('lege regels worden aparte blokken', html.split('<p>').length === 3, html);
  check('een enkel regeleinde wordt <br>', html.includes('<br>'), html);
  check(
    'en de tekst zelf wordt ge-escaped',
    tekstAlsHtml('<script>alert(1)</script>').includes('&lt;script&gt;'),
    tekstAlsHtml('<script>alert(1)</script>'),
  );

  const uitTekst = extractPage('https://jira.test/browse/PROJ-1', itemAlsDocument(items[0]!));
  const tekst = uitTekst.blocks.map((b) => b.text).join('\n');
  check(
    'PROJ-1 overleeft als eigen woord',
    /\bPROJ-1\b/.test(tekst) && !/PROJ-1Summary/.test(tekst),
    JSON.stringify(tekst),
  );

  // `format: "html"` moet ongemoeid door de extractie; anders zou een gecrawlde
  // pagina zijn koppen en tabellen verliezen.
  const alsHtml = leesItems({
    id: 'p',
    url: 'https://x.test/p',
    format: 'html',
    body: '<h2>Plugins</h2><p>Niet ondersteund sinds 3.0.</p>',
  }).items[0]!;
  const uitHtml = extractPage('https://x.test/p', itemAlsDocument(alsHtml));
  check(
    'format "html" houdt de kop overeind',
    uitHtml.blocks.some((b) => b.headingPath.includes('Plugins')),
    JSON.stringify(uitHtml.blocks.map((b) => `${b.headingPath.join('/')}: ${b.text}`)),
  );

  // Markdown: voor een export uit Jira of Confluence is dat de prettigste vorm —
  // koppen zonder tags te ontsnappen in JSON. De `{#id}`-notatie is er omdat
  // markdown geen manier kent om een anker op een kop te zetten, en juist dat
  // maakt van een verwijzing "ergens in dit ticket" een link naar déze comment.
  const md = leesItems({
    id: '10500',
    url: 'https://jira.test/browse/PROJ-500',
    title: 'PROJ-500 — Titel',
    format: 'markdown',
    body: '## Description\n\nEen beschrijving met genoeg tekst om te overleven.\n\n## Comment — De Vries {#comment-88530}\n\nEen comment met genoeg tekst om te overleven.',
  }).items[0]!;
  const mdDoc = itemAlsDocument(md);
  check('markdown wordt geaccepteerd als format', md.format === 'markdown', String(md.format));
  check(
    'een ## wordt een echte kop',
    /<h[1-6][^>]*>Description<\/h[1-6]>/.test(mdDoc),
    mdDoc,
  );
  check(
    'en {#id} wordt het anker van díe kop, niet van een eerdere',
    /<h[1-6] id="comment-88530">Comment — De Vries<\/h[1-6]>/.test(mdDoc) &&
      !/<h[1-6] id="comment-88530">Description/.test(mdDoc),
    mdDoc,
  );
  // Een kop met opmaak erin: `[^<]` stopte bij de eerste inline tag, waarna de
  // kop géén id kreeg én `{#…}` letterlijk in de koptekst bleef staan — en dus
  // in `chunks.heading`, in FTS en in de embedding belandde.
  const metOpmaak = itemAlsDocument(leesItems({
    id: 'o', url: 'https://jira.test/browse/PROJ-501', format: 'markdown',
    body: '## Comment — **De Vries** `x` {#comment-99}\n\nEen comment met genoeg tekst om te overleven.',
  }).items[0]!);
  check(
    'een kop met inline-opmaak houdt zijn anker en lekt {# niet',
    /<h[1-6] id="comment-99">/.test(metOpmaak) && !metOpmaak.includes('{#'),
    metOpmaak,
  );

  const mdBlokken = extractPage('https://jira.test/browse/PROJ-500', mdDoc);
  check(
    'het anker belandt op het juiste fragment',
    mdBlokken.blocks.some((b) => b.headingPath.includes('Comment — De Vries') && b.anchor === 'comment-88530') &&
      mdBlokken.blocks.some((b) => b.headingPath.includes('Description') && b.anchor === null),
    JSON.stringify(mdBlokken.blocks.map((b) => [b.headingPath.join('/'), b.anchor])),
  );
  // De bronchips van de UI-renderer mogen hier niet aanslaan: een comment die
  // "[2]" bevat is geen verwijzing naar bron 2.
  const metHaakjes = itemAlsDocument(
    leesItems({ id: 'h', url: 'https://x.test/h', format: 'markdown', body: 'Zie stap [2] van de handleiding.' }).items[0]!,
  );
  check('[2] in markdown wordt geen bronchip', !metHaakjes.includes('href="#bron-2"'), metHaakjes);

  // Ontbreekt `format`, dan raadt de app hem. Dat raden is asymmetrisch: iets
  // ten onrechte als html lezen kost je stilzwijgend inhoud (de tags worden
  // gestript), terwijl het omgekeerde zichtbaar is — dan staat er `<p>` letterlijk
  // in het antwoord. Bij twijfel dus `text`.
  check('losse tekst blijft text', detecteerFormat('Key: PROJ-1\n\nSummary: Iets') === 'text');
  check('een ## kop maakt het markdown', detecteerFormat('## Description\n\nEen.') === 'markdown');
  check('een opsomming maakt het markdown', detecteerFormat('Stappen:\n\n- een\n- twee') === 'markdown');
  check('een codeblok maakt het markdown', detecteerFormat('Zie:\n\n```\nnpm test\n```') === 'markdown');
  check('een echte tag maakt het html', detecteerFormat('<p>Een alinea.</p>') === 'html');
  // Gemeten: een `<br>` in een tabelcel of een inline link liet een Jira-export
  // als `html` lezen. Dan verdwijnen de koppen, blijft `heading` leeg en knipt
  // de chunker op lengte — precies wat `markdown` moet voorkomen. Blok-tags
  // beslissen wél meteen: die schrijf je niet per ongeluk in markdown.
  const brTabel = '## Status\n\n| Staat | Klaar<br>Getest |\n| --- | --- |\n\n## Beschrijving\n\ntekst';
  check('een <br> in een tabelcel houdt het markdown', detecteerFormat(brTabel) === 'markdown', detecteerFormat(brTabel));
  check(
    'een inline link houdt het markdown',
    detecteerFormat('## Kop\n\nZie <a href="https://x.test">hier</a>.\n\n## Tweede\n\ntekst') === 'markdown',
  );
  check(
    'schrijven *over* een tag houdt het markdown',
    detecteerFormat('## Kop\n\ngebruik `<div>` hier\n\n## Tweede\n\ntekst') === 'markdown',
  );
  check('een blok-tag beslist meteen html', detecteerFormat('## Kop\n\n<div>echt html</div>') === 'html');
  // Het geval waarvoor de lijst met tagnamen bestaat: dit is gewoon tekst met
  // een plaatshouder erin, en als html gelezen verdwijnt "jouwnaam" spoorloos.
  check(
    'een plaatshouder tussen punthaken is geen html',
    detecteerFormat('Vervang <jouwnaam> door je eigen naam.') === 'text',
    detecteerFormat('Vervang <jouwnaam> door je eigen naam.'),
  );
  const geraden = leesItems({ id: 'g', url: 'https://x.test/g', body: '## Kop\n\nTekst.' }).items[0]!;
  check(
    'een geraden format wordt als zodanig gemarkeerd',
    geraden.detectedFormat === true && geraden.format === 'markdown',
  );
  const expliciet = leesItems({ id: 'e', url: 'https://x.test/e', format: 'text', body: '## Kop' }).items[0]!;
  check(
    'een expliciet format wint van het raden',
    expliciet.detectedFormat === false && expliciet.format === 'text',
  );

  // De titel gaat als <title> mee, zodat `extractPage` hem vóór de URL-fallback
  // vindt; zonder titel wint de eerste <h1> uit de inhoud.
  const metTitel = leesItems({
    id: 't',
    url: 'https://x.test/t',
    title: 'PROJ-9 — Titel van het issue',
    body: 'Inhoud zonder eigen kop.',
  }).items[0]!;
  check(
    'de titel van het item wordt de paginatitel',
    extractPage('https://x.test/t', itemAlsDocument(metTitel)).title === 'PROJ-9 — Titel van het issue',
    extractPage('https://x.test/t', itemAlsDocument(metTitel)).title,
  );
}

/**
 * Hervatten en vervangen. Een upload van duizenden items wordt afgebroken; het
 * commando opnieuw draaien moet oppakken waar hij bleef in plaats van alles
 * opnieuw te embedden. En inhoud die écht veranderde moet erdoor, ook als de
 * bron zijn `lastUpdated` niet bijwerkt — vandaar dat de hash de doorslag geeft
 * en niet de datum.
 *
 * De beslissing zelf zit in `overslagReden()` in `server.ts`; die is niet los
 * te importeren (het bestand start een server). Wat hier getoetst wordt is de
 * basis eronder: dat de hash precies verandert wanneer het resultaat verandert,
 * en dat de store de drie waarden teruggeeft waarop besloten wordt.
 */
function testHervatten(): void {
  suite('Hervatten en vervangen');

  const item = (over: Record<string, unknown> = {}) =>
    leesItems({
      id: '10001',
      url: 'https://jira.test/browse/PROJ-1',
      body: 'Key: PROJ-1\n\nSummary: Iets',
      lastUpdated: '2026-09-07T10:03:00Z',
      ...over,
    }).items[0]!;

  const basis = itemHash(item());
  check('dezelfde inhoud geeft dezelfde hash', itemHash(item()) === basis);
  check(
    'gewijzigde tekst geeft een andere hash',
    itemHash(item({ body: 'Key: PROJ-1\n\nSummary: Iets anders' })) !== basis,
  );
  // De titel gaat als `<title>` het document in en bepaalt dus de paginatitel
  // in de verwijzingenlijst; een wijziging daar moet opnieuw verwerkt worden.
  check('een gewijzigde titel geeft een andere hash', itemHash(item({ title: 'Nieuw' })) !== basis);
  check(
    'een andere format geeft een andere hash',
    itemHash(item({ body: '<p>Iets</p>', format: 'html' })) !== basis,
  );
  // `lastUpdated` stuurt de ranking, niet de inhoud. Verandert alleen de datum,
  // dan is het document identiek en hoeft er niets opnieuw geëmbed te worden.
  check(
    'een andere lastUpdated verandert de hash niet',
    itemHash(item({ lastUpdated: '2026-01-01T00:00:00Z' })) === basis,
  );

  const dbPath = join(tmpdir(), `sitemind-hervat-${process.pid}.db`);
  for (const x of ['', '-wal', '-shm']) rmSync(dbPath + x, { force: true });
  const store = new Store(dbPath);
  try {
    const sleutel = (url: string, externalId?: string) => ({ source: 'x', url, externalId });
    check('een onbekende pagina heeft geen staat', store.pageState(sleutel('https://x.test/p')) === null);

    const url = 'https://x.test/p';
    store.upsertPage(
      {
        url,
        source: 'x',
        title: 'P',
        description: '',
        language: 'nl',
        embedModel: 'bge-m3',
        sourceUpdated: 1_700_000_000_000,
        contentHash: basis,
      },
      [{ url, anchorUrl: url, pageTitle: 'P', heading: '', ordinal: 0, text: 'Tekst.' }],
      [],
    );

    const staat = store.pageState(sleutel(url));
    check(
      'de store geeft hash, datum en embedmodel terug',
      staat?.hash === basis &&
        staat?.sourceUpdated === 1_700_000_000_000 &&
        staat?.embedModel === 'bge-m3',
      JSON.stringify(staat),
    );

    // Een pagina van vóór deze kolom draagt geen hash en moet bij de volgende
    // upload eenmalig verwerkt worden, ongeacht zijn wijzigingsdatum.
    const oud = 'https://x.test/oud';
    store.upsertPage(
      {
        url: oud,
        source: 'x',
        title: 'Oud',
        description: '',
        language: 'nl',
        embedModel: 'bge-m3',
        sourceUpdated: 1_700_000_000_000,
      },
      [{ url: oud, anchorUrl: oud, pageTitle: 'Oud', heading: '', ordinal: 0, text: 'Tekst.' }],
      [],
    );
    check('een pagina zonder hash geeft null terug', store.pageState(sleutel(oud))?.hash === null);

    // De bug die `external_id` repareert. Een Confluence-pagina hernoemen
    // verandert zijn URL, want de titel zit erin. Op de URL vergelijken gaf dan
    // een tweede pagina met dezelfde inhoud terwijl de oude bleef staan —
    // allebei citeerbaar, en aan het antwoord niet te zien welke de echte is.
    const voor = 'https://wiki.test/spaces/DOCS/pages/77/Aan+de+slag';
    const na = 'https://wiki.test/spaces/DOCS/pages/77/Aan+de+slag+met+plugins';
    const schrijf = (url: string, titel: string) =>
      store.upsertPage(
        {
          url,
          source: 'x',
          title: titel,
          description: '',
          language: 'nl',
          embedModel: 'bge-m3',
          externalId: '77',
        },
        [{ url, anchorUrl: url, pageTitle: titel, heading: '', ordinal: 0, text: `Tekst ${titel}.` }],
        [],
      );

    const voorAantal = store.countPages('x');
    schrijf(voor, 'Aan de slag');
    schrijf(na, 'Aan de slag met plugins');
    check(
      'een hernoemde pagina levert géén tweede rij op',
      store.countPages('x') === voorAantal + 1,
      `${store.countPages('x') - voorAantal} rijen erbij`,
    );
    check(
      'en hij is te vinden op zijn id, met de nieuwe URL',
      store.pageState({ source: 'x', url: 'maakt niet uit', externalId: '77' })?.url === na,
      String(store.pageState({ source: 'x', url: 'maakt niet uit', externalId: '77' })?.url),
    );
    check(
      'de oude URL bestaat niet meer',
      store.pageState(sleutel(voor)) === null,
      JSON.stringify(store.pageState(sleutel(voor))),
    );

    // Dezelfde id in een ándere bron is een ander ding: "PROJ-123" in Jira en
    // in een wiki hebben niets met elkaar te maken.
    store.setSources([{ id: 'x', title: 'X' }, { id: 'y', title: 'Y' }]);
    store.upsertPage(
      {
        url: 'https://ander.test/77',
        source: 'y',
        title: 'Ander',
        description: '',
        language: 'nl',
        embedModel: 'bge-m3',
        externalId: '77',
      },
      [
        {
          url: 'https://ander.test/77',
          anchorUrl: 'https://ander.test/77',
          pageTitle: 'Ander',
          heading: '',
          ordinal: 0,
          text: 'Andere bron.',
        },
      ],
      [],
    );
    check(
      'dezelfde id in een andere bron is een andere pagina',
      store.countPages('y') === 1 && store.pageState({ source: 'x', url: na, externalId: '77' })?.url === na,
      `y=${store.countPages('y')}`,
    );
  } finally {
    store.close();
    for (const x of ['', '-wal', '-shm']) rmSync(dbPath + x, { force: true });
  }
}

/**
 * De leeftijdsweging. Twee eigenschappen zijn hier de hele bedoeling: het
 * middelpunt ligt op 1 zodat een pagina zónder datum neutraal is, en `boost: 0`
 * moet exact de oude volgorde teruggeven. Zonder dat eerste zou elk gedateerd
 * item elke ongedateerde pagina verslaan puur omdat het een datum draagt.
 */
function testRecency(): void {
  suite('Leeftijd in de ranking');
  const nu = Date.parse('2026-09-08T12:00:00Z');
  const dag = 86_400_000;
  const f = (dagen: number | null) =>
    recencyFactor(dagen === null ? null : nu - dagen * dag, 0.15, 180, nu);

  check('iets van nu krijgt 1 + boost', Math.abs(f(0) - 1.15) < 1e-9, String(f(0)));
  check('op de halfwaardetijd is de factor precies 1', Math.abs(f(180) - 1) < 1e-9, String(f(180)));
  check('iets heel ouds zakt richting 1 - boost', f(3650) < 1.001 && f(3650) > 0.85, String(f(3650)));
  check('zonder datum is de factor neutraal', f(null) === 1, String(f(null)));
  check(
    'en een pagina zonder datum staat tussen recent en oud in',
    f(0) > f(null) && f(null) > f(3650),
    `${f(0)} > ${f(null)} > ${f(3650)}`,
  );
  check(
    'boost 0 zet de weging volledig uit',
    recencyFactor(nu - 3650 * dag, 0, 180, nu) === 1 && recencyFactor(nu, 0, 180, nu) === 1,
  );
  check('de factor daalt monotoon met de leeftijd', f(0) > f(30) && f(30) > f(365), `${f(0)} ${f(30)} ${f(365)}`);
}

/**
 * Elk JSON-voorbeeld in `docs/` moet een geldig item zijn.
 *
 * Documentatie die niemand uitvoert veroudert stil: een veld hernoemen, een
 * eis toevoegen, en de voorbeelden waar iemand mee begint kloppen niet meer.
 * Dit is de goedkoopste bewaker daartegen — hij leest de codeblokken uit de
 * bestanden zelf, dus een nieuw voorbeeld valt er automatisch onder.
 */
async function testDocsVoorbeelden(): Promise<void> {
  suite('Voorbeelden in docs/');
  const cfgVoorDocs = await baseConfig();

  const bestanden = ['README.md', 'JIRA.md', 'CONFLUENCE.md', 'HTML.md', 'PLAINTEXT.md'];
  let gezien = 0;

  for (const naam of bestanden) {
    let tekst: string;
    try {
      tekst = readFileSync(new URL(`../docs/${naam}`, import.meta.url), 'utf8');
    } catch {
      check(`docs/${naam} bestaat`, false);
      continue;
    }

    for (const m of tekst.matchAll(/```json\n([\s\S]*?)```/g)) {
      let data: unknown;
      try {
        data = JSON.parse(m[1]!);
      } catch (err) {
        check(`docs/${naam}: JSON-voorbeeld parseert`, false, (err as Error).message);
        continue;
      }
      // Alleen de blokken die een item voorstellen; een responsvoorbeeld niet.
      if (typeof data !== 'object' || data === null || !('body' in data)) continue;
      gezien += 1;

      const { items, fouten } = leesItems(data);
      check(
        `docs/${naam}: het voorbeeld is een geldig item`,
        fouten.length === 0 && items.length === 1,
        fouten.map((f) => f.reason).join(' | '),
      );
      if (!items.length) continue;

      // En het moet ook echt fragmenten opleveren; een voorbeeld dat door de
      // ruisgrens valt leert de lezer het verkeerde.
      const item = items[0]!;
      const chunks = chunkPage(extractPage(item.url, itemAlsDocument(item)), cfgVoorDocs);
      check(
        `docs/${naam}: het voorbeeld levert fragmenten op`,
        chunks.length > 0,
        `${chunks.length} fragmenten`,
      );
    }
  }

  check('er staan voorbeelden in docs/', gezien >= 5, `${gezien} gevonden`);
}

/**
 * Het uploadscript, als los proces.
 *
 * Het is de enige plek in dit project die niet te importeren is: het roept
 * \`main()\` aan bij het laden. Dus draaien we hem echt, tegen een nagemaakte app
 * die noteert wat er binnenkwam. Zonder dit was er geen enkele test op het
 * bestand dat je gebruikers als eerste in handen krijgen.
 */
async function testUploadScript(): Promise<void> {
  suite('Uploadscript');

  // De eigenschap die het script standalone houdt: geen enkele import uit de
  // rest van het project, zodat je hem naar een andere machine kunt kopiëren.
  const bron = readFileSync(new URL('../scripts/upload.js', import.meta.url), 'utf8');
  check(
    'het script importeert niets uit src/ of public/',
    !/from\s+['"][^'"]*\/(src|public)\//.test(bron) && !/require\(['"][^'"]*\/(src|public)\//.test(bron),
    (bron.match(/from\s+['"][^'"]+['"]/g) ?? []).join(' | '),
  );

  const dir = mkdtempSync(join(tmpdir(), 'sitemind-uploadscript-'));
  const ontvangen: Record<string, unknown>[] = [];
  /** Wat de nagemaakte app doet: normaal, zwijgen, traag (wél opslaan), of 413. */
  let gedrag: 'ok' | 'stil' | 'traag' | 'tegroot' = 'ok';
  /** Hoeveel embed-slots de nagemaakte app opgeeft; `undefined` = zegt niets. */
  let slots: number | undefined;
  let actief = 0;
  let maxActief = 0;
  const server = http.createServer((req, res) => {
    if ((req.url ?? '').endsWith('/check')) {
      // Alleen wat de stub al ontvangen heeft, is "opgeslagen".
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const checks = JSON.parse(body) as { id: string }[];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ results: checks.map((c) => ({ id: c.id, needed: !ontvangen.some((i) => i.id === c.id) })) }));
      });
      return;
    }
    if ((req.url ?? '').startsWith('/api/upload/')) {
      if (gedrag === 'stil') return; // nooit antwoorden
      actief++;
      maxActief = Math.max(maxActief, actief);
      res.on('close', () => actief--);
      if (gedrag === 'tegroot') {
        res.writeHead(413, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ statusCode: 413, error: 'Payload Too Large' }));
        return;
      }
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const payload = JSON.parse(body);
        const items = Array.isArray(payload) ? payload : [payload];
        ontvangen.push(...items);
        // "Traag" slaat wél op en antwoordt pas ná de deadline van de client:
        // precies wat een app doet die doorwerkt nadat de client opgaf.
        const antwoord = () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ new: items.length, updated: 0, skipped: 0, failed: 0,
            results: items.map((item) => ({ id: item.id, status: 'new' })) }));
        };
        if (gedrag === 'traag') setTimeout(antwoord, 3000);
        else setTimeout(antwoord, 60);
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ sources: [{ id: 'jira', title: 'Jira', pages: 0 }],
      upload: { fingerprintVersion: 1, maxBytes: 8388608, maxItems: 1000, ...(slots === undefined ? {} : { embedConcurrency: slots }) } }));
  });
  const port = 4193;
  await listen(server, port);

  // Asynchroon en niet `execFileSync`: die blokkeert de event loop, en dan kan
  // de stubserver in dít proces het verzoek van het kindproces nooit
  // beantwoorden. Dat is een deadlock die eruitziet als een traag script.
  const draai = (args: string[]) =>
    new Promise<{ code: number; uit: string }>((resolve) => {
      execFile(
        process.execPath,
        [SCRIPT, ...args],
        {
          env: { ...process.env, SITEMIND_URL: `http://127.0.0.1:${port}`, SITEMIND_ACCESS_TOKEN: 'x' },
          encoding: 'utf8',
        },
        (err, stdout, stderr) => {
          resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, uit: stdout + stderr });
        },
      );
    });

  /**
   * Zelfde aanroep, maar met het kindproces erbij. Nodig voor de streamtest:
   * die kan het script laten hangen op een FIFO, en dan moet hij het kunnen
   * afbreken in plaats van de suite mee te nemen.
   */
  const start = (args: string[]) => {
    let klaarmelden: (v: { code: number; uit: string }) => void;
    const klaar = new Promise<{ code: number; uit: string }>((r) => (klaarmelden = r));
    const kind = execFile(
      process.execPath,
      [SCRIPT, ...args],
      {
        env: { ...process.env, SITEMIND_URL: `http://127.0.0.1:${port}`, SITEMIND_ACCESS_TOKEN: 'x' },
        encoding: 'utf8',
      },
      (err, stdout, stderr) => klaarmelden({ code: err ? ((err as { code?: number }).code ?? 1) : 0, uit: stdout + stderr }),
    );
    return { kind, klaar };
  };

  try {
    writeFileSync(
      join(dir, 'items.json'),
      JSON.stringify([
        { id: '1', url: 'https://x.test/1', title: 'Zonder format', body: 'Een tekstje met genoeg inhoud.' },
        { id: '2', url: 'https://x.test/2', title: 'Met eigen format', format: 'html', body: '<p>Al HTML.</p>' },
      ]),
    );

    ontvangen.length = 0;
    const met = await draai(['--source', 'jira', dir, '--yes', '--format', 'markdown']);
    check('het script draait door tot het einde', met.code === 0, met.uit);
    check(
      '--format vult in wat geen format had',
      ontvangen.find((i) => i.id === '1')?.format === 'markdown',
      JSON.stringify(ontvangen),
    );
    // De kern van "default en geen override": een item dat zelf iets zegt, wint.
    check(
      'en laat een item met een eigen format met rust',
      ontvangen.find((i) => i.id === '2')?.format === 'html',
      JSON.stringify(ontvangen),
    );
    check(
      'het meldt hoeveel items de standaard kregen',
      met.uit.includes('--format markdown applied to 1 item(s)') && met.uit.includes('1 carried their own format'),
      met.uit,
    );

    // Zonder de vlag blijft `format` weg en raadt de app zelf; het script mag er
    // niets aan toevoegen.
    ontvangen.length = 0;
    await draai(['--source', 'jira', dir, '--yes']);
    check(
      'zonder --format wordt er niets ingevuld',
      ontvangen.find((i) => i.id === '1')?.format === undefined,
      JSON.stringify(ontvangen),
    );

    const fout = await draai(['--source', 'jira', dir, '--yes', '--format', 'rtf']);
    check(
      'een onbekend format wordt geweigerd, met de geldige waarden erbij',
      fout.code !== 0 && fout.uit.includes('text, markdown, html'),
      fout.uit,
    );

    // Twee items met dezelfde id vielen eerder stil samen tot één pagina: de
    // eerste verdween en de run meldde succes. De uploader ontdubbelde op url,
    // en dat is sinds `id` de identiteit is de verkeerde sleutel.
    writeFileSync(
      join(dir, 'items.json'),
      JSON.stringify([
        { id: 'DUP', url: 'https://x.test/a', body: 'Eerste.' },
        { id: 'DUP', url: 'https://x.test/b', body: 'Tweede.' },
        { id: 'ANDER', url: 'https://x.test/a', body: 'Derde, zelfde url als de eerste.' },
      ]),
    );
    ontvangen.length = 0;
    const dubbel = await draai(['--source', 'jira', dir, '--yes']);
    check(
      'een tweede item met dezelfde id wordt geweigerd',
      dubbel.uit.includes('duplicate id \"DUP\"'),
      dubbel.uit,
    );
    check(
      'een andere ID met dezelfde URL wordt geaccepteerd',
      !dubbel.uit.includes('duplicate url') && ontvangen.some((i) => i.id === 'ANDER'),
      dubbel.uit,
    );
    // Geaccepteerd, maar niet stil: dit is de enige weg waarlangs dezelfde
    // inhoud twee keer in de index komt, en de export is de plek om dat te zien.
    check(
      'en het slot meldt dat twee ids één URL delen',
      dubbel.uit.includes('1 item(s) share a URL with another id'),
      dubbel.uit,
    );
    check(
      'alleen de twee onafhankelijke items gaan de deur uit',
      ontvangen.length === 2 && ontvangen.some((i) => i.id === 'DUP'),
      JSON.stringify(ontvangen.map((i) => i.id)),
    );

    // Zonder deadline blijft een cronjob tegen een app waarvan het
    // modelendpoint hangt eeuwig staan. Niet herkanst: drie pogingen van twee
    // minuten is zes minuten op één item dat waarschijnlijk niet terugkomt, en
    // de volgende run pakt hem gratis op.
    writeFileSync(
      join(dir, 'items.json'),
      JSON.stringify([{ id: 'T', url: 'https://x.test/t', body: 'Wacht maar.' }]),
    );
    gedrag = 'stil';
    const begonnen = Date.now();
    const stil = await draai(['--source', 'jira', dir, '--yes', '--timeout', '2']);
    const duur = Date.now() - begonnen;
    check(
      'een niet-antwoordende app levert een timeout op, geen vastloper',
      stil.uit.includes('timed out after 2s') && duur < 20_000,
      `${duur} ms · ${stil.uit}`,
    );
    check('en de run eindigt met een foutcode', stil.code !== 0, String(stil.code));
    check(
      'en het slot noemt de knoppen: batchgrootte en deadline',
      stil.uit.includes('1 item(s) timed out; completion could not be verified') && stil.uit.includes('--batch-size (now 50)') && stil.uit.includes('--timeout (now 2s)'),
      stil.uit,
    );

    // Gemeten in productie-opstelling: vier batches van vijftig liepen alle
    // vier tegen de deadline, terwijl de app er zestig had opgeslagen. Het
    // script meldde "200 failed" en exitcode 1. Een timeout is geen mislukking
    // als de app doorwerkt; de vingerafdrukcheck zegt wat er wél staat.
    gedrag = 'traag';
    ontvangen.length = 0;
    const traag = await draai(['--source', 'jira', dir, '--yes', '--timeout', '1']);
    check(
      'een item dat de app ná de client-timeout tóch opsloeg telt als skipped',
      traag.uit.includes('1 skipped, 0 failed') && traag.uit.includes('1 item(s) had timed out on the client but were stored by the app'),
      traag.uit,
    );
    check('en de exitcode is dan 0', traag.code === 0, `${traag.code} · ${traag.uit}`);
    gedrag = 'ok';

    // Meer gelijktijdige verzoeken dan embed-slots leveren geen doorvoer op,
    // alleen wachttijd binnen de deadline. Zonder eigen --concurrency neemt het
    // script het aantal slots van de app als plafond; mét de vlag wint de vlag.
    writeFileSync(
      join(dir, 'items.json'),
      JSON.stringify([
        { id: 'C1', url: 'https://x.test/c1', body: 'Een.' },
        { id: 'C2', url: 'https://x.test/c2', body: 'Twee.' },
        { id: 'C3', url: 'https://x.test/c3', body: 'Drie.' },
      ]),
    );
    slots = 1;
    maxActief = 0;
    const begrensd = await draai(['--source', 'jira', dir, '--yes', '--batch-size', '1']);
    check(
      'zonder --concurrency is het aantal embed-slots van de app het plafond',
      begrensd.uit.includes('Concurrency set to 1') && maxActief === 1,
      `max ${maxActief} · ${begrensd.uit}`,
    );
    maxActief = 0;
    const eigen = await draai(['--source', 'jira', dir, '--yes', '--batch-size', '1', '--concurrency', '3']);
    check(
      'een expliciete --concurrency wint van dat plafond',
      !eigen.uit.includes('Concurrency set to') && maxActief > 1,
      `max ${maxActief} · ${eigen.uit}`,
    );
    slots = undefined;

    // Ctrl+C liet een voortgangsbalk achter en geen cijfers: je wist niet
    // hoeveel er geland was. Nu: lopende verzoeken afbreken, samenvatting tot
    // dan, exitcode 130 — en niets nieuws meer versturen.
    writeFileSync(
      join(dir, 'items.json'),
      JSON.stringify([
        { id: 'I1', url: 'https://x.test/i1', body: 'Eerste.' },
        { id: 'I2', url: 'https://x.test/i2', body: 'Tweede.' },
      ]),
    );
    gedrag = 'traag';
    ontvangen.length = 0;
    const onderbroken = start(['--source', 'jira', dir, '--yes', '--batch-size', '1', '--concurrency', '1', '--timeout', '10']);
    const wachtBegon = Date.now();
    while (ontvangen.length === 0 && Date.now() - wachtBegon < 5_000) await new Promise((r) => setTimeout(r, 25));
    const gestuurd = Date.now();
    onderbroken.kind.kill('SIGINT');
    const na = await onderbroken.klaar;
    const stopduur = Date.now() - gestuurd;
    check(
      'Ctrl+C breekt het lopende verzoek meteen af en eindigt met 130',
      na.code === 130 && stopduur < 2_500,
      `${na.code} · ${stopduur} ms · ${na.uit}`,
    );
    check(
      'en drukt een samenvatting af met wat er nog niet verstuurd is',
      na.uit.includes('Interrupted in') && na.uit.includes('not sent') && na.uit.includes('Rerun the same command'),
      na.uit,
    );
    check('en verstuurt daarna niets meer', ontvangen.length === 1, JSON.stringify(ontvangen.map((i) => i.id)));
    gedrag = 'ok';

    // Een item boven de `bodyLimit` van de app gaf een kaal "Payload Too Large";
    // de melding hoort te zeggen wat je eraan kunt doen.
    gedrag = 'tegroot';
    const groot = await draai(['--source', 'jira', dir, '--yes']);
    check(
      'een 413 zegt wat er te groot is en wat je kunt doen',
      groot.uit.includes('larger than the app accepts') && groot.uit.includes('bodyLimit'),
      groot.uit,
    );
    gedrag = 'ok';

    // `id` is verplicht en kan niet van de opdrachtregel komen: hij hoort bij het
    // item, niet bij de run.
    writeFileSync(join(dir, 'items.json'), JSON.stringify([{ url: 'https://x.test/3', body: 'Geen id.' }]));
    ontvangen.length = 0;
    const zonderId = await draai(['--source', 'jira', dir, '--yes']);
    check(
      'een item zonder id wordt lokaal al afgekeurd',
      zonderId.code !== 0 && zonderId.uit.includes('"id" is missing') && ontvangen.length === 0,
      zonderId.uit,
    );

    // De telfase bepaalt het itemtotaal vóór uploaden, ook over bestandsgrenzen.
    writeFileSync(
      join(dir, 'items.json'),
      JSON.stringify([{ id: 'A', url: 'https://x.test/a', body: 'Eerste.' }]),
    );
    writeFileSync(
      join(dir, 'meer.json'),
      JSON.stringify([{ id: 'B', url: 'https://x.test/b', body: 'Tweede.' }]),
    );
    ontvangen.length = 0;
    const tellen = await draai(['--source', 'jira', dir, '--yes']);
    check(
      'de voortgang toont het exacte aantal afgehandelde items',
      tellen.uit.includes('2 file(s) found') && tellen.uit.includes('100% (2 out of 2)'),
      tellen.uit,
    );
    check(
      'en de ontdubbeling loopt nog steeds over bestandsgrenzen heen',
      ontvangen.length === 2,
      JSON.stringify(ontvangen.map((i) => i.id)),
    );
    rmSync(join(dir, 'meer.json'));

    // De kern van deze wijziging: het script leest niet eerst alles in. Bewijs
    // met een FIFO als laatste bestand — daar blijft `readFile` op staan tot er
    // iemand in schrijft. Ging alles vooraf, dan was er op dat moment nog geen
    // enkel item verstuurd.
    const fifoDir = mkdtempSync(join(tmpdir(), 'sitemind-stream-'));
    const fifo = join(fifoDir, 'z.json');
    const gemaakt = await new Promise<boolean>((r) =>
      execFile('mkfifo', [fifo], (err) => r(!err)),
    );
    if (!gemaakt) {
      skipped += 1;
      console.log('  – overgeslagen: geen mkfifo, dus de streamtest kan niet blokkeren');
    } else {
      writeFileSync(
        join(fifoDir, 'a.json'),
        JSON.stringify([{ id: 'S1', url: 'https://x.test/s1', body: 'Uit het eerste bestand.' }]),
      );
      ontvangen.length = 0;
      const { kind, klaar } = start(['--source', 'jira', fifoDir, '--yes']);
      const begon = Date.now();
      while (ontvangen.length === 0 && Date.now() - begon < 10_000) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const gestreamd = ontvangen.length === 1 && ontvangen[0]!.id === 'S1';
      check(
        'het eerste item gaat weg voordat het laatste bestand gelezen is',
        gestreamd,
        `${Date.now() - begon} ms · ${JSON.stringify(ontvangen.map((i) => i.id))}`,
      );
      // Alleen schrijven als er echt iemand leest: schrijven naar een FIFO
      // zonder lezer blokkeert voor altijd.
      if (gestreamd) {
        await writeFile(
          fifo,
          JSON.stringify([{ id: 'S2', url: 'https://x.test/s2', body: 'Uit het laatste bestand.' }]),
        );
      } else {
        kind.kill();
      }
      const stroom = await klaar;
      check(
        'en het laatste bestand komt daarna alsnog binnen',
        gestreamd && ontvangen.length === 2 && ontvangen[1]!.id === 'S2',
        `${JSON.stringify(ontvangen.map((i) => i.id))} · ${stroom.uit}`,
      );
    }
    rmSync(fifoDir, { recursive: true, force: true });
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ---------------- runner ---------------- */

testUnits();
testIngestItems();
await testDocsVoorbeelden();
await testUploadScript();
testHervatten();
testRecency();
testFtsRepair();
testBronnenPerPagina();
testPaginaOogst();
testRendererLoopt();
await testCrawlSectieVerhuisd();
await testOudeEnvNamen();
await testKeepAlive();
await testConfigValidatie();
await testProtocolOntdekking();
await testStreamDeadline();
await testOpenAiStroom();
await testConfigSplitsing();
await testHostOverrides();
testSourceFilter();
testVertalingen();
await testAntwoordtaal();
testFtsQuery();
await testReview(check);
await testUploadPerformance(check);
await testUploadProgress(check);
await testContext(check);
await testEdgeCases(check);
await testDeepFixes(check);

console.log(`\n${passed} geslaagd, ${failed} gefaald${skipped ? `, ${skipped} overgeslagen` : ''}`);
process.exit(failed === 0 ? 0 : 1);

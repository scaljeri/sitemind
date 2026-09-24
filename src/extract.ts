import * as cheerio from 'cheerio';
import type { AnyNode, Element } from 'domhandler';

export interface Block {
  /** Volledig kopjespad tot aan dit blok, bv. ['Installatie', 'Vereisten']. */
  headingPath: string[];
  /** Dichtstbijzijnde kop-id, voor een deeplink naar #anchor. */
  anchor: string | null;
  text: string;
  /** Code behoudt alle witruimte, ook wanneer het over fragmenten wordt verdeeld. */
  code?: boolean;
}

export interface ExtractedPage {
  url: string;
  title: string;
  description: string;
  language: string | null;
  blocks: Block[];
}

/** Nooit inhoud: scripts, styling en decoratie. */
const NOISE = [
  'script', 'style', 'noscript', 'template', 'svg', 'iframe', 'form',
  '[aria-hidden="true"]', '.skip-link', '.cookie', '.cookie-banner', '.advertisement',
].join(',');

/**
 * Sitebrede omlijsting. Wordt alleen weggegooid buiten `article`/`main`: een
 * `<header>` binnen een artikel bevat juist de titel en de intro.
 */
/**
 * Sitemeubilair dat áltijd weg mag, ook binnen `<main>`. Dat onderscheid is
 * niet cosmetisch: zit het linkermenu ín `main` — en `main` is dan de root —
 * dan verwijderde de oude filter niets, en kreeg élke pagina een fragment dat
 * alleen uit menulabels bestond. Op een site met "Plugins" in het menu levert
 * dat zestig fragmenten op die het woord bevatten zonder er iets over te
 * zeggen; die verdringen in de top-K het ene fragment dat het antwoord heeft.
 */
const CHROME_ALTIJD = [
  'nav', 'footer',
  '[role="navigation"]', '[role="contentinfo"]', '[role="search"]',
  '.sidebar', '.toc', '.breadcrumb', '.breadcrumbs',
].join(',');

/**
 * Deze twee zijn dubbelzinnig: buiten de inhoud is het meubilair, binnen de
 * inhoud is het vaak juist tekst — een `<aside>` is op documentatiesites een
 * waarschuwing of tip, en die hoort mee de index in.
 */
const CHROME_BUITEN_INHOUD = ['header', 'aside', '[role="banner"]'].join(',');

const MAIN_CANDIDATES = ['main', 'article', '[role="main"]', '#content', '.content', '.markdown-body'];

/**
 * Elementen waar een regelovergang hoort; zie de toelichting in `extractPage`.
 *
 * `th` en `td` staan er bewust bij. Zonder die twee plakte de celtekst van een
 * tabel binnen een `li` of `blockquote` aaneen tot "NaamStatus" — dezelfde bug
 * als bij cheerio's `.text()` op blokkinderen, en daarmee bestonden de
 * BM25-tokens van die cellen niet meer.
 */
const BLOKELEMENTEN =
  'p,div,li,tr,th,td,dd,dt,h1,h2,h3,h4,h5,h6,pre,blockquote,figcaption,summary,section,article';

/** Containers waarvan we de tekst als geheel pakken; kinderen niet nog eens. */
const CONTAINERS = 'pre,table,blockquote,dd,dt,figcaption';

export class ExtractionError extends Error {}

// Grenzen gelden vóór het uitklappen/padden: een kleine HTML-body kan anders
// via colspan vele gigabytes uitvoer produceren. Geen stil afgekapt document.
const MAX_TABLE_COLUMNS = 256;
const MAX_TABLE_ROWS = 10_000;
const MAX_TABLE_CELLS = 100_000;
const MAX_TABLE_CHARS = 2_000_000;
const MAX_EXTRACTED_CHARS = 8_000_000;

function squash(text: string): string {
  return text.replace(/ /g, ' ').replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
}

/** Een fence die ook code met letterlijke backticks veilig omsluit. */
export function fenceCode(text: string): string {
  let longest = 2;
  for (const match of text.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
  const fence = '`'.repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
}

/** Zet een <table> om naar Markdown zodat de LLM de kolomrelaties nog ziet. */
function tableToMarkdown($: cheerio.CheerioAPI, table: Element): string {
  const rows: string[][] = [];
  const sourceRows = $(table).find('tr').filter((_, tr) => $(tr).closest('table')[0] === table).toArray();
  if (sourceRows.length > MAX_TABLE_ROWS) throw new ExtractionError('Table exceeds 10000 rows. Split the item into smaller documents.');
  const groups = sourceRows.map(tr => $(tr).parent()[0]);
  const groupEnd = new Map<AnyNode | undefined, number>();
  groups.forEach((group, i) => groupEnd.set(group, i));
  const carried = new Map<number, { until: number; text: string }>();
  let width = 0;
  let textChars = 0;
  const countText = (text: string) => {
    textChars += text.length;
    if (textChars > MAX_TABLE_CHARS) throw new ExtractionError('Table text exceeds 2000000 characters. Split the item into smaller documents.');
  };
  sourceRows.forEach((tr, rowIndex) => {
    const cells: string[] = [];
    for (const [column, cell] of carried) {
      if (cell.until < rowIndex) { carried.delete(column); continue; }
      cells[column] = cell.text;
      countText(cell.text);
    }
    let column = 0;
    $(tr).children('th,td').each((_, cell) => {
      while (cells[column] !== undefined) column++;
      const span = Number($(cell).attr('colspan') ?? '1');
      const rawRows = Number($(cell).attr('rowspan') ?? '1');
      if (!Number.isSafeInteger(span) || span < 1 || column + span > MAX_TABLE_COLUMNS) {
        throw new ExtractionError('Invalid colspan or table exceeds 256 columns. Split or simplify the table.');
      }
      if (!Number.isSafeInteger(rawRows) || rawRows < 0 || rawRows > MAX_TABLE_ROWS) {
        throw new ExtractionError('Invalid rowspan or table exceeds 10000 rows. Split or simplify the table.');
      }
      // rowspan=0 geldt tot het einde van de rijgroep, nooit over tbody/thead heen.
      const remaining = groupEnd.get(groups[rowIndex])! - rowIndex + 1;
      const rowSpan = rawRows === 0 ? remaining : Math.min(rawRows, remaining);
      const text = squash($(cell).text()).replace(/\|/g, '\\|').replace(/\n/g, ' ');
      for (let offset = 0; offset < span; offset++) {
        const at = column + offset;
        if (cells[at] !== undefined) throw new ExtractionError('Overlapping table spans. Simplify the table.');
        const value = offset === 0 ? text : '';
        cells[at] = value;
        countText(value);
        if (rowSpan > 1) carried.set(at, { until: rowIndex + rowSpan - 1, text: value });
      }
      column += span;
    });
    width = Math.max(width, cells.length);
    const expandedCells = width * (rows.length + 2);
    if (expandedCells > MAX_TABLE_CELLS || textChars + expandedCells * 6 > MAX_TABLE_CHARS) {
      throw new ExtractionError('Expanded table is too large. Split the item into smaller documents.');
    }
    rows.push(Array.from({ length: cells.length }, (_, i) => cells[i] ?? ''));
  });
  if (!rows.length) return '';

  const pad = (cells: string[]) => [...cells, ...Array(width - cells.length).fill('')];
  const [head, ...body] = rows as [string[], ...string[][]];
  const line = (cells: string[]) => `| ${pad(cells).join(' | ')} |`;
  return [line(head), `| ${Array(width).fill('---').join(' | ')} |`, ...body.map(line)].join('\n');
}

export function extractPage(url: string, html: string): ExtractedPage {
  const $ = cheerio.load(html);
  const language = $('html').attr('lang')?.split('-')[0] ?? null;
  const metaTitle = squash($('meta[property="og:title"]').attr('content') ?? '');
  const description = squash(
    $('meta[name="description"]').attr('content') ??
      $('meta[property="og:description"]').attr('content') ??
      '',
  );

  // Eerst de hoofdcontainer kiezen, dan pas strippen: op sommige sites staat de
  // inhoud in een element dat anders al weggegooid zou zijn. Bij meerdere
  // kandidaten (bv. een overzicht met tien <article>s) is <body> veiliger.
  // Kandidaat op inhoud kiezen, niet alleen op "er is er precies één". Een
  // `<article class="teaser">` onderaan een pagina is óók één article: die
  // kaapte de root, en dan bleef van een hele handleiding alleen "Lees ook:
  // nieuwsbrief" over. De helft van de body-tekst is de ondergrens.
  const bodyLengte = squash($('body').text()).length;
  const root =
    MAIN_CANDIDATES.map((sel) => $(sel)).find(
      (el) => el.length === 1 && (bodyLengte === 0 || squash(el.text()).length >= bodyLengte / 2),
    ) ?? $('body');

  /**
   * `find()` mét context sorteert het resultaat met `compareDocumentPosition`,
   * en dat zoekt per knoop zijn index op in de kinderlijst van de ouder:
   * kwadratisch zodra één element duizenden directe kinderen heeft. Gemeten op
   * een vlakke pagina met 8000 alinea's: 542 ms voor `extractPage`, tegen 77 ms
   * met dezelfde tekst in `<section>`-groepen. Per aanroep geïsoleerd was het
   * 67 ms tegen 1 ms — ook voor een selector met nul treffers, want de kosten
   * zitten in het sorteren en niet in het matchen. Deze functie deed dat zes
   * keer per pagina.
   *
   * `$(sel)` zoekt documentbreed en sorteert niet; de filter houdt alleen wat
   * binnen de root valt.
   */
  const rootEl = root[0];
  const zoek = (sel: string): cheerio.Cheerio<Element> =>
    (rootEl
      ? $(sel).filter((_, el) => {
          for (let n: AnyNode | null = el; n; n = n.parent) if (n === rootEl) return true;
          return false;
        })
      : root.find(sel)) as cheerio.Cheerio<Element>;

  zoek(NOISE).remove();
  zoek(CHROME_ALTIJD).remove();
  zoek(CHROME_BUITEN_INHOUD)
    .filter((_, el) => $(el).parents('article,main').length === 0)
    .remove();

  // Blokgrenzen als regeleinde markeren vóór het wandelen. `.text()` van
  // cheerio plakt blokkinderen aan elkaar: `<li><div>Plugins</div><div>Beheer
  // de plugins</div></li>` werd "PluginsBeheer de plugins", en het trefwoord
  // waarop BM25 moet matchen bestond dan niet meer. `squash` ruimt de extra
  // regeleinden weer op, en `tableToMarkdown` maakt er in cellen spaties van.
  zoek('br').replaceWith('\n');
  zoek(BLOKELEMENTEN).each((_, el) => {
    if (el.tagName !== 'pre' && $(el).parents('pre').length === 0) $(el).prepend('\n').append('\n');
  });

  const title = metaTitle || squash(root.find('h1').first().text()) || squash($('title').text()) || url;

  // Bewaar de bestemming vóór `.text()` de HTML stript, zodat het model de
  // verwijzing kan overnemen. Het downloadscript maakt relatieve hrefs al
  // absoluut; `new URL(..., url)` is hier een vangnet voor aanbieders die dat
  // niet doen. Absolute URL's worden inhoudelijk ongemoeid gelaten.
  zoek('a[href]').each((_, el) => {
    const link = $(el);
    if (link.parents('pre,code').length) return;
    // De blokmarkeringen zijn hierboven al gezet, dus `link.text()` kan
    // regeleinden bevatten. Een markdown-link mag niet over regels lopen; dan
    // staat de haakjesnotatie letterlijk in het antwoord. Komt voor bij
    // Confluence-"card"-links en teaserblokken.
    const label = squash(link.text()).replace(/\s+/g, ' ');
    if (!label) return;
    const rawHref = link.attr('href')!;
    // Een kale fragmentlink verwijst naar een anker op dezelfde pagina; die
    // voegt voor de inhoud geen externe bestemming toe.
    if (rawHref.startsWith('#')) return;
    let target: URL;
    try { target = new URL(rawHref, url); } catch { return; }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return;
    // Haakjes mogen de Markdown-link niet vroegtijdig afsluiten. Pipes
    // moeten ook binnen een tabel deel van de URL blijven.
    const href = (/^[a-z][a-z\d+.-]*:/i.test(rawHref) ? rawHref : target.href)
      .replace(/[()|]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    link.text(`[${label.replace(/[\\[\]]/g, '\\$&')}](${href})`);
  });

  const blocks: Block[] = [];
  const headingPath: string[] = [];
  let anchor: string | null = null;
  /** Op welk kopniveau `anchor` is gezet; zie de toelichting bij de koppen. */
  let anchorLevel = 0;
  let extractedChars = 0;

  const push = (text: string, code = false) => {
    const clean = code ? text : squash(text);
    extractedChars += clean.length;
    if (extractedChars > MAX_EXTRACTED_CHARS) throw new ExtractionError('Extracted text exceeds 8000000 characters. Split the item into smaller documents.');
    if (clean) blocks.push({ headingPath: [...headingPath], anchor, text: clean, ...(code ? { code: true } : {}) });
  };

  // Wandel in documentvolgorde, inclusief root-tekst en inline-elementen.
  // Een tekstbuffer verbindt inline siblings zonder woorden of kopcontext te
  // verliezen. De expliciete stack voorkomt recursie bij diep geneste exports.
  const boundaries = new Set((BLOKELEMENTEN + ',main,body,aside,header,ul,ol,dl,figure').split(','));
  const atomic = new Set((CONTAINERS + ',p,li').split(','));
  const stack: (AnyNode | null)[] = [...root.contents().toArray()].reverse();
  let inline = '';
  const flushInline = () => { push(inline); inline = ''; };
  while (stack.length) {
    const node = stack.pop();
    if (!node) { flushInline(); continue; }
    if (node.type === 'text') { inline += node.data; continue; }
    if (node.type !== 'tag') continue;
    const el = node;
    const tag = el.tagName.toLowerCase();
    const $el = $(el);
    if (boundaries.has(tag) || atomic.has(tag)) flushInline();

    if (/^h[1-6]$/.test(tag)) {
      const level = Number(tag[1]);
      const text = squash($el.text());
      if (!text) continue;
      headingPath.length = Math.min(headingPath.length, level - 1);
      while (headingPath.length < level - 1) headingPath.push('');
      headingPath[level - 1] = text;
      // Zonder eigen id houden we de anchor van de omváttende sectie aan: die
      // brengt de lezer dichter bij de juiste plek dan de kale URL. Maar alleen
      // van een omvattende sectie — een kop op hetzelfde of een hoger niveau
      // begint iets nieuws, en erfde eerder de anchor van zijn bróer: een
      // "Contact"-fragment linkte dan naar `#faq`.
      const eigen = $el.attr('id') ?? $el.find('[id]').first().attr('id');
      if (eigen) {
        anchor = eigen;
        anchorLevel = level;
      } else if (level <= anchorLevel) {
        anchor = null;
        anchorLevel = 0;
      }
      continue;
    }

    // Een quote of lijstitem met code, een tabel of een kop mag niet als één
    // gewone tekst worden samengevouwen: bezoek de kinderen afzonderlijk.
    //
    // Alleen `pre` stond hier. Een tabel binnen een `li` of `blockquote` ging
    // daardoor via `$el.text()` in plaats van via `tableToMarkdown`: cellen
    // plakten aaneen en de kolomrelatie verdween. En een kop binnen zo'n
    // container bereikte `headingPath` nooit, want de kopafhandeling hierboven
    // kwam er niet aan te pas — Confluence-panels renderen regelmatig als
    // `blockquote`, dus dan miste het fragment zijn kopcontext én zijn
    // deeplink, en gold de kop-uitzondering op de ruisgrens niet.
    if (tag !== 'table' && tag !== 'pre' && atomic.has(tag) && $el.find('pre,table,h1,h2,h3,h4,h5,h6').length) {
      stack.push(null);
      for (let i = el.children.length - 1; i >= 0; i--) stack.push(el.children[i]!);
      continue;
    }
    if (tag === 'table') push(tableToMarkdown($, el));
    else if (tag === 'pre') {
      // Een lege `<pre>` gaf ```\n\n``` — zeven tekens die zowel de
      // `if (clean)`-controle als de lengtefilter passeerden en zo in het
      // fragment, de prompt en de embedding belandden.
      const ruw = $el.text();
      if (ruw.trim()) push(fenceCode(ruw), true);
    }
    // Geneste lijsten komen als eigen <li> langs; hier alleen de eigen tekst.
    else if (tag === 'li') {
      push(`- ${squash($el.clone().find('ul,ol').remove().end().text())}`);
      const nested = $el.find('ul,ol').filter((_, list) => $(list).parents('li').first()[0] === el).toArray();
      stack.push(...nested.reverse());
    } else if (atomic.has(tag)) push($el.text());
    else {
      if (boundaries.has(tag)) stack.push(null);
      for (let i = el.children.length - 1; i >= 0; i--) stack.push(el.children[i]!);
    }
  }
  flushInline();

  return { url, title, description, language, blocks: blocks.filter((b) => b.text.length > 1) };
}

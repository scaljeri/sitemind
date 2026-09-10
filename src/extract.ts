import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';

export interface Block {
  /** Volledig kopjespad tot aan dit blok, bv. ['Installatie', 'Vereisten']. */
  headingPath: string[];
  /** Dichtstbijzijnde kop-id, voor een deeplink naar #anchor. */
  anchor: string | null;
  text: string;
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

/** Elementen waar een regelovergang hoort; zie de toelichting in `extractPage`. */
const BLOKELEMENTEN =
  'p,div,li,tr,dd,dt,h1,h2,h3,h4,h5,h6,pre,blockquote,figcaption,summary,section,article';

/** Containers waarvan we de tekst als geheel pakken; kinderen niet nog eens. */
const CONTAINERS = 'pre,table,blockquote,dd,dt,figcaption';

function squash(text: string): string {
  return text.replace(/ /g, ' ').replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
}

/** Zet een <table> om naar Markdown zodat de LLM de kolomrelaties nog ziet. */
function tableToMarkdown($: cheerio.CheerioAPI, table: Element): string {
  const rows: string[][] = [];
  $(table)
    .find('tr')
    // Rijen van een geneste tabel horen bij díe tabel, niet bij deze.
    .filter((_, tr) => $(tr).closest('table').is($(table)))
    .each((_, tr) => {
      const cells: string[] = [];
      $(tr)
        .children('th,td')
        .each((__, cell) => {
          const text = squash($(cell).text()).replace(/\|/g, '\\|').replace(/\n/g, ' ');
          cells.push(text);
          // Een samengevoegde cel vult meerdere kolommen; anders schuiven alle
          // volgende kolommen een plek op en klopt de tabel niet meer.
          const span = Number.parseInt($(cell).attr('colspan') ?? '1', 10);
          for (let i = 1; i < (Number.isFinite(span) ? span : 1); i++) cells.push('');
        });
      if (cells.length) rows.push(cells);
    });
  if (!rows.length) return '';

  const width = Math.max(...rows.map((r) => r.length));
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

  root.find(NOISE).remove();
  root.find(CHROME_ALTIJD).remove();
  root
    .find(CHROME_BUITEN_INHOUD)
    .filter((_, el) => $(el).parents('article,main').length === 0)
    .remove();

  // Blokgrenzen als regeleinde markeren vóór het wandelen. `.text()` van
  // cheerio plakt blokkinderen aan elkaar: `<li><div>Plugins</div><div>Beheer
  // de plugins</div></li>` werd "PluginsBeheer de plugins", en het trefwoord
  // waarop BM25 moet matchen bestond dan niet meer. `squash` ruimt de extra
  // regeleinden weer op, en `tableToMarkdown` maakt er in cellen spaties van.
  root.find('br').replaceWith('\n');
  root.find(BLOKELEMENTEN).each((_, el) => {
    $(el).prepend('\n').append('\n');
  });

  const title = metaTitle || squash(root.find('h1').first().text()) || squash($('title').text()) || url;

  const blocks: Block[] = [];
  const headingPath: string[] = [];
  let anchor: string | null = null;
  /** Op welk kopniveau `anchor` is gezet; zie de toelichting bij de koppen. */
  let anchorLevel = 0;

  const push = (text: string) => {
    const clean = squash(text);
    if (clean) blocks.push({ headingPath: [...headingPath], anchor, text: clean });
  };

  root.find('h1,h2,h3,h4,h5,h6,p,li,pre,blockquote,dd,dt,table,figcaption,div,section,summary').each((_, el) => {
    const tag = el.tagName?.toLowerCase() ?? '';
    const $el = $(el);

    // Zit dit element in een container die we al als geheel pakken, dan zou het
    // hier voor de tweede keer langskomen. Een <li> binnen een <li> is de
    // uitzondering: geneste lijstitems zijn eigen inhoud, geen herhaling.
    if (tag === 'li') {
      if ($el.parents(CONTAINERS).length > 0) return;
    } else if ($el.parents(`${CONTAINERS},li`).length > 0) {
      return;
    }

    if (/^h[1-6]$/.test(tag)) {
      const level = Number(tag[1]);
      const text = squash($el.text());
      if (!text) return;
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
      return;
    }

    // Kale containers leverden nul blokken op: een pagina waarvan de tekst in
    // `<div>`s staat (CMS-, SharePoint- en Confluence-exports) werd overgeslagen
    // met "geen tekst in de HTML" terwijl hij vol tekst stond. Alleen de eigen
    // tekstknopen pakken, anders komt elke geneste <p> hier dubbel langs.
    if (tag === 'div' || tag === 'section' || tag === 'summary') {
      const eigenTekst = $el
        .contents()
        .filter((__, n) => n.type === 'text' && (n as unknown as { data: string }).data.trim() !== '')
        .text();
      push(eigenTekst);
      return;
    }

    if (tag === 'table') push(tableToMarkdown($, el));
    else if (tag === 'pre') push('```\n' + $el.text().trim() + '\n```');
    // Geneste lijsten komen als eigen <li> langs; hier alleen de eigen tekst.
    else if (tag === 'li') push(`- ${squash($el.clone().find('ul,ol').remove().end().text())}`);
    else push($el.text());
  });

  return { url, title, description, language, blocks: blocks.filter((b) => b.text.length > 1) };
}

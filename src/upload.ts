import { createHash } from 'node:crypto';
// Bewust dezelfde renderer als de UI gebruikt voor modeluitvoer, in plaats van
// een tweede markdown-implementatie die er langzaam vanaf gaat wijken. De
// `[2]`-bronchips zitten achter `sourceCount` en blijven hier dus uit.
// `public/` valt buiten de typecheck; deze import is daarmee `any`.
import { renderMarkdown } from '../public/markdown.js';

/**
 * Het formaat waarin inhoud de app binnenkomt, en de omzetting naar iets wat
 * `extractPage` begrijpt.
 *
 * Bewust zonder enige productkennis. Wat een item vult — een Jira-export, een
 * export, een wiki — is de zaak van het script dat uploadt; de app kent alleen
 * "een pagina die zijn eigen URL noemt".
 */

export interface UploadItem {
  /**
   * Absoluut. Dit wordt `pages.url`: metadata voor de
   * link in de verwijzingenlijst, en de basis voor het `#anchor`-deeplink. Een
   * relatief pad zou de lezer naar SiteMind zelf sturen in plaats van naar de
   * bron, en dat is aan de klik niet te zien.
   */
  url: string;
  /** De inhoud. Platte tekst, tenzij `format` iets anders zegt. */
  body: string;
  /**
   * Hoe `body` gelezen moet worden.
   *
   * - `text` (standaard) — platte tekst. Lege regels scheiden alinea's, verder
   *   geen structuur. Bruikbaar voor korte inhoud; een lange pagina wordt dan
   *   één fragment zonder kopjes.
   * - `markdown` — `## Kop` wordt een echte kop, plus lijsten, tabellen en
   *   code. Voor een export uit Jira of Confluence is dit meestal de prettigste
   *   vorm: geen tags te ontsnappen in JSON.
   * - `html` — voor wat al HTML ís, zoals een gescrapte pagina of Confluence
   *   DC's `renderedFields`.
   */
  format: 'text' | 'markdown' | 'html';
  /** Optioneel; zonder titel valt `extractPage` terug op de eerste <h1>. */
  title?: string;
  /** Laatste wijziging volgens de bron, in ms sinds epoch. */
  lastUpdated: number | null;
  /** `true` als `format` niet meegestuurd was en dus geraden is. */
  detectedFormat: boolean;
  /**
   * De id van het item in het bronsysteem. **Verplicht.**
   *
   * Dit is de identiteit binnen de bron: hierop wordt een bestaande pagina
   * teruggevonden, ook als zijn URL intussen veranderd is (een hernoemde
   * wikipagina). Zonder id zou de URL die rol spelen, en dan levert elke
   * hernoeming een tweede pagina op met dezelfde inhoud — allebei citeerbaar,
   * en aan het antwoord niet te zien welke de echte is. Die terugval is er nog
   * wél in de store, voor rijen van vóór deze eis; nieuwe items moeten hem
   * meesturen.
   */
  id: string;
}

/**
 * Schema's die een browser als code kan uitvoeren of als inhoud kan inbedden.
 * De `url` van een item wordt een `href` in de verwijzingenlijst, en die tekst
 * komt van buiten — dus dit is een denylist en geen smaakkwestie.
 *
 * Bewust een denylist en geen allowlist van http/https: een tweede brein
 * (Obsidian, Notion, Logseq) adresseert zijn notities met een eigen schema
 * (`obsidian://open?vault=…`), en dat is een prima link. Alleen "absoluut"
 * blijft de eis: een relatief pad stuurt de lezer naar SiteMind zelf.
 */
const GEVAARLIJKE_SCHEMAS = new Set(['javascript:', 'data:', 'vbscript:', 'blob:']);

/**
 * Eén afgekeurd item, met de reden.
 *
 * De redenen zijn **Engels**, in tegenstelling tot de rest van deze codebase.
 * Ze gaan over de HTTP-draad naar `scripts/upload.js`, en dat is een
 * los te distribueren open-source tool. De grens ligt bij het protocol: wat de
 * app zelf in de terminal of de UI zegt blijft Nederlands.
 *
 * Nooit een `throw`: zie `leesItems`.
 */
export interface UploadFout {
  index: number;
  id?: string;
  url?: string;
  reason: string;
}

function escape(tekst: string): string {
  return tekst.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Een echte HTML-tag, en niet zomaar een `<`. De naam moet uit de lijst komen,
 * anders leest `vervang <jouwnaam> door…` als HTML en verdwijnt die tekst bij
 * het strippen — stil, want er blijft een leesbare zin over.
 *
 * Gesplitst in blok en inline, en dat onderscheid is het hele punt. Blok-tags
 * schrijf je niet per ongeluk in markdown, dus die beslissen meteen. Inline
 * komt juist wél in markdown voor: `<br>` in een tabelcel is de gangbare truc
 * voor een regeleinde, en een inline link in een Jira-comment is normaal. Eén
 * gezamenlijke lijst liet `## Kop … | Klaar<br>Getest |` als `html` lezen —
 * gemeten — waarna de koppen verdwenen, `heading` leeg bleef en de chunker op
 * lengte knipte in plaats van op sectie.
 */
const HTML_BLOK =
  /<(p|div|h[1-6]|ul|ol|li|table|thead|tbody|tr|td|th|pre|blockquote|section|article|figure|dl|dt|dd|hr)\b[^>]*>/i;
const HTML_INLINE = /<(br|strong|em|b|i|a|code)\b[^>]*>/i;

/** Markdown-signalen aan het begin van een regel: kop, lijst, codeblok, tabel. */
const MARKDOWN_MARKERS = [
  /^#{1,6}\s+\S/m,
  /^\s*[-*+]\s+\S/m,
  /^\s*\d+\.\s+\S/m,
  /^\s*```/m,
  /^\s*\|.*\|\s*$/m,
  /^\s*>\s+\S/m,
];

/**
 * Raadt de vorm van `body` als `format` ontbreekt.
 *
 * Het raden is asymmetrisch en daarom conservatief: iets ten onrechte als
 * `html` lezen kost je stilzwijgend inhoud (de tags worden gestript), terwijl
 * het omgekeerde zichtbaar is — dan staat er `<p>` letterlijk in het antwoord.
 * Bij twijfel dus `text`.
 *
 * Wat er geraden is gaat mee terug in het antwoord van de API, zodat een
 * verkeerde gok niet stil blijft.
 */
export function detecteerFormat(body: string): UploadItem['format'] {
  // Code eerst weg: op een documentatiesite is schrijven *over* HTML gewoon,
  // en `` `<div>` `` in een markdown-alinea is geen HTML-document. Voor echte
  // HTML is dit onschadelijk — die tags staan niet tussen backticks.
  const zonderCode = body.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
  if (HTML_BLOK.test(zonderCode)) return 'html';
  // Markdown vóór inline-HTML: een `<br>` of een `<a>` maakt van een document
  // met koppen en tabellen geen HTML-document.
  if (MARKDOWN_MARKERS.some((re) => re.test(body))) return 'markdown';
  if (HTML_INLINE.test(zonderCode)) return 'html';
  return 'text';
}

/**
 * Een kop met een expliciet anker: `## Comment — De Vries {#comment-88530}`.
 *
 * Markdown kent geen manier om een id op een kop te zetten, en dat is precies
 * wat een verwijzing van "ergens in dit ticket" naar "deze comment" maakt:
 * `extractPage` gebruikt het id voor de `#anchor` achter de bron-URL. De
 * `{#…}`-notatie komt uit kramdown en pandoc; `renderMarkdown` escapet hem tot
 * gewone tekst, dus we halen hem er hierna weer uit.
 *
 * De inhoud mag inline-opmaak bevatten. Met `[^<]` stopte de match bij de
 * eerste inline tag, en dan gebeurden er twee dingen tegelijk — gemeten met
 * `## Comment — **De Vries** {#comment-88531}`: de kop kreeg geen `id`, dus de
 * verwijzing landde op de paginatop in plaats van op déze comment, én
 * `{#comment-88531}` bleef letterlijk in de koptekst staan en kwam zo in
 * `chunks.heading`, in de FTS-kolom én in de embedding terecht.
 *
 * De waarschuwing uit CLAUDE.md blijft gelden: niet `[\s\S]` gebruiken, want
 * dan loopt de match over de volgende kop heen. Vandaar de negatieve
 * vooruitblik op een kopgrens in plaats van op elke `<`.
 */
const KOP_ANKER =
  /<(h[1-6])>((?:(?!<\/?h[1-6][\s>])[\s\S])*?)\s*\{#([A-Za-z0-9_:.-]+)\}\s*<\/\1>/g;

function markdownAlsHtml(tekst: string): string {
  return renderMarkdown(tekst).replace(
    KOP_ANKER,
    (_m: string, tag: string, inhoud: string, id: string) => `<${tag} id="${id}">${inhoud}</${tag}>`,
  );
}

/**
 * Platte tekst naar HTML: lege regels scheiden blokken, enkele regeleinden
 * worden `<br>`.
 *
 * Zonder die splitsing plakt `Key: PHOPSPAC-123` aan `Summary: …` — cheerio's
 * `.text()` kent geen blokgrenzen, en dan bestaat het BM25-token `PHOPSPAC-123`
 * niet meer. Dezelfde bug als bij `<li><div>a</div><div>b</div></li>`.
 */
export function tekstAlsHtml(tekst: string): string {
  return tekst
    .split(/\n[ \t]*\n+/)
    .map((blok) => blok.trim())
    .filter(Boolean)
    .map((blok) => `<p>${escape(blok).replace(/\n/g, '<br>')}</p>`)
    .join('\n');
}

/**
 * Het item als volledig document, klaar voor `extractPage`.
 *
 * De titel gaat in `<title>`: die staat vaak niet als kop in de inhoud zelf, en
 * `extractPage` kijkt naar `<title>` voordat hij op de URL terugvalt. Zonder
 * titel doen we niets — dan wint de eerste `<h1>`, en dat is de bedoeling.
 */
export function itemAlsDocument(item: UploadItem): string {
  const inhoud =
    item.format === 'html'
      ? item.body
      : item.format === 'markdown'
        ? markdownAlsHtml(item.body)
        : tekstAlsHtml(item.body);
  if (!item.title?.trim()) {
    return `<!doctype html><html><body><main>${inhoud}</main></body></html>`;
  }
  return (
    `<!doctype html><html><head><meta charset="utf-8"><title>${escape(item.title)}</title></head>` +
    `<body><main>${inhoud}</main></body></html>`
  );
}

/**
 * De vingerafdruk van dit item: SHA-256 over precies dát wat het resultaat
 * bepaalt — het volledige document zoals `extractPage` het krijgt.
 *
 * Hij wordt over `itemAlsDocument()` genomen en niet over `body` alleen, zodat
 * een gewijzigde `title` of een omgezette `format` ook als wijziging telt: die
 * veranderen de fragmenten, dus ook de vectoren.
 *
 * Dit is de basis onder hervatten en vervangen. Een hash is een feit; het
 * `lastUpdated` van de bron is een bewering, en niet elke export werkt die bij.
 */
export function itemHash(item: UploadItem, document = itemAlsDocument(item)): string {
  return createHash('sha256').update(document).digest('hex');
}

/** Versie 1 van de transportvingerafdruk; ook door het zelfstandige script berekend. */
export function inputHash(item: UploadItem): string {
  return createHash('sha256').update(JSON.stringify([
    1, item.title ?? null, item.detectedFormat ? null : item.format, item.body,
  ])).digest('hex');
}

/** Leest één item en geeft de reden terug als het niet deugt. */
function leesItem(waarde: unknown, index: number): UploadItem | UploadFout {
  const fout = (reason: string, extra: Partial<UploadFout> = {}): UploadFout => ({
    index,
    reason,
    ...extra,
  });

  if (typeof waarde !== 'object' || waarde === null || Array.isArray(waarde)) {
    return fout(`item is not an object (got: ${Array.isArray(waarde) ? 'an array' : typeof waarde})`);
  }
  const obj = waarde as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim() : undefined;

  if (typeof obj.url !== 'string' || !obj.url.trim()) return fout('field "url" is missing', { id });
  let url: URL;
  try {
    url = new URL(obj.url);
  } catch {
    return fout(
      `"url" is not absolute: ${JSON.stringify(obj.url)} — include the scheme (https://…, ` +
        `obsidian://…), otherwise the citation link points at SiteMind itself`,
      { id },
    );
  }
  if (GEVAARLIJKE_SCHEMAS.has(url.protocol)) {
    return fout(`"url" has scheme ${url.protocol}, which a browser would execute`, { id });
  }

  // Ná de url-controle: een item zonder url én zonder id hoort de url te melden,
  // want dat is de fundamentelere fout.
  if (!id) {
    return fout(
      'field "id" is missing — it is the identity of this item within the source, so a ' +
        'renamed page updates instead of appearing twice',
      { url: obj.url },
    );
  }

  // Het oude veld bij naam noemen. "veld body ontbreekt" zou je naar een
  // typefout laten zoeken in een bestand dat gewoon van vóór deze wijziging is.
  if (obj.html !== undefined && obj.body === undefined) {
    return fout('field "html" no longer exists; use "body" with "format": "html"', {
      id,
      url: obj.url,
    });
  }
  if (typeof obj.body !== 'string') return fout('field "body" is missing', { id, url: obj.url });
  if (!obj.body.trim()) return fout('field "body" is empty', { id, url: obj.url });

  let format: UploadItem['format'];
  let geraden = false;
  if (obj.format === undefined) {
    format = detecteerFormat(obj.body);
    geraden = true;
  } else if (obj.format !== 'text' && obj.format !== 'markdown' && obj.format !== 'html') {
    return fout(
      `"format" must be "text", "markdown" or "html" (got: ${JSON.stringify(obj.format)})`,
      { id, url: obj.url },
    );
  } else {
    format = obj.format;
  }

  if (obj.title !== undefined && typeof obj.title !== 'string') {
    return fout('field "title" must be a string', { id, url: obj.url });
  }

  // Niet stil op nul zetten: dat is niet "onbekend" maar 1 januari 1970, en dan
  // duwt de leeftijdsweging het item zo ver mogelijk naar beneden.
  let lastUpdated: number | null = null;
  if (obj.lastUpdated !== undefined && obj.lastUpdated !== null) {
    if (typeof obj.lastUpdated !== 'string' && typeof obj.lastUpdated !== 'number') {
      return fout('"lastUpdated" must be an ISO-8601 string', { id, url: obj.url });
    }
    const ms = new Date(obj.lastUpdated).getTime();
    if (!Number.isFinite(ms)) {
      return fout(
        `"lastUpdated" is not a readable date: ${JSON.stringify(obj.lastUpdated)} — expected ISO-8601 ` +
          `(2026-09-07T10:03:00Z)`,
        { id, url: obj.url },
      );
    }
    // Een getal is milliseconden. Seconden-sinds-epoch is de gangbare
    // vergissing (veel export-API's geven dat) en landt in 1970: eindig, dus
    // geen fout, maar het item zakt permanent naar de bodem van de
    // leeftijdsweging en toont 1970 in de statistieken. Dat is exact wat de
    // regel hierboven verbiedt, alleen via een andere deur. Alles vóór 1973 is
    // hier geen echte datum.
    if (typeof obj.lastUpdated === 'number' && Math.abs(ms) < 1e11) {
      return fout(
        `"lastUpdated" looks like seconds since the epoch (${obj.lastUpdated}); it must be ` +
          `milliseconds, or an ISO-8601 string (2026-09-07T10:03:00Z)`,
        { id, url: obj.url },
      );
    }
    lastUpdated = ms;
  }

  return {
    url: obj.url,
    body: obj.body,
    format,
    detectedFormat: geraden,
    title: typeof obj.title === 'string' ? obj.title : undefined,
    lastUpdated,
    id,
  };
}

/**
 * Leest een object of een array van objecten. Eén kapot item is één fout en
 * geen afgebroken verzoek: de aanbieder stuurt duizenden items en moet weten
 * wélke afvielen, niet dat "het" mislukte.
 */
export function leesItems(body: unknown): { items: UploadItem[]; fouten: UploadFout[] } {
  const ruw = Array.isArray(body) ? body : [body];
  const items: UploadItem[] = [];
  const fouten: UploadFout[] = [];
  const ids = new Map<string, number>();

  ruw.forEach((waarde, i) => {
    const uitkomst = leesItem(waarde, i);
    if ('reason' in uitkomst) {
      fouten.push(uitkomst);
      return;
    }
    const dubbelId = ids.get(uitkomst.id);
    if (dubbelId !== undefined) {
      fouten.push({ index: i, id: uitkomst.id, url: uitkomst.url,
        reason: `duplicate id, already seen in item ${dubbelId} of this request` });
      return;
    }
    ids.set(uitkomst.id, i);
    items.push(uitkomst);
  });

  return { items, fouten };
}

import type { AppConfig } from './config.js';
import { fenceCode, type Block, type ExtractedPage } from './extract.js';

export interface Chunk {
  url: string;
  /** Deeplink naar de kop waaronder dit fragment staat. */
  anchorUrl: string;
  pageTitle: string;
  /** Kopjespad, gebruikt als context-prefix bij het embedden. */
  heading: string;
  ordinal: number;
  text: string;
}

const headingLabel = (path: string[]) => path.filter(Boolean).join(' › ');

/** Korter dan dit kan geen antwoord bevatten; het is sitemeubilair. */
const NOISE_FLOOR_CHARS = 40;

/**
 * Eén tekstblok kan op zichzelf al groter zijn dan een heel fragment — denk aan
 * een lang codeblok of een grote tabel. Ongesplitst vreet zo'n blok het halve
 * contextbudget op en wordt de embedding afgekapt, dus knippen we op regel- en
 * anders op zingrenzen.
 */
function splitOversized(block: Block, limit: number): Block[] {
  if (block.text.length <= limit) return [block];
  if (block.code) {
    const match = /^(`+)\n([\s\S]*)\n\1$/.exec(block.text)!;
    const raw = match[2]!;
    const size = Math.max(2, limit - match[1]!.length * 2 - 2);
    const parts: Block[] = [];
    let start = 0;
    while (start < raw.length) {
      let end = Math.min(raw.length, start + size);
      if (end < raw.length) {
        const newline = raw.lastIndexOf('\n', end - 1);
        if (newline >= start) end = newline + 1;
        else if (/[\uD800-\uDBFF]/.test(raw[end - 1]!)) end--;
      }
      parts.push({ ...block, text: fenceCode(raw.slice(start, end)) });
      start = end;
    }
    return parts;
  }

  // Een tabel die niet in één fragment past, verliest zijn kopregel in elk
  // stuk behalve het eerste: de regels erna zijn dan geen tabel meer en het
  // model kan niet zien wat kolom 3 betekent. Bij Confluence-exports is een
  // tabel van tientallen rijen de normale vorm, niet de uitzondering. Dus:
  // kopregel plus scheidingsregel afsplitsen en vóór elk volgend stuk
  // herhalen, hetzelfde patroon als `fenceCode` per stuk bij code.
  const regels = block.text.split('\n');
  const isTabel = regels.length > 2 && /^\s*\|.*\|\s*$/.test(regels[0]!) &&
    /^\s*\|[\s|:-]+\|\s*$/.test(regels[1]!);
  const tabelKop = isTabel ? `${regels[0]}\n${regels[1]}\n` : '';
  const romp = isTabel ? regels.slice(2).join('\n') : block.text;
  const ruimte = Math.max(40, limit - tabelKop.length);

  const pieces: string[] = [];
  let current = '';
  const units = romp.split(/(?<=\n)|(?<=\. )/);
  for (const unit of units) {
    if (current && current.length + unit.length > ruimte) {
      pieces.push(current);
      current = '';
    }
    // Een enkele regel die zelf al te lang is: afkappen. Niet kaal op `limit`,
    // want dat splijt een surrogaatpaar (emoji worden dan losse halve tekens en
    // het fragment is geen geldige UTF-16 meer) en hakt woorden doormidden,
    // waardoor het trefwoord verdwijnt waarop BM25 moet matchen.
    if (unit.length > ruimte) {
      let i = 0;
      while (i < unit.length) {
        let eind = Math.min(i + ruimte, unit.length);
        if (eind < unit.length) {
          // Niet tussen een high en low surrogate knippen.
          const code = unit.charCodeAt(eind - 1);
          if (code >= 0xd800 && code <= 0xdbff) eind -= 1;
          // Liever op de laatste spatie, zolang dat niet het halve stuk kost.
          const spatie = unit.lastIndexOf(' ', eind);
          if (spatie > i + ruimte / 2) eind = spatie;
        }
        pieces.push(unit.slice(i, eind));
        i = eind;
      }
      continue;
    }
    current += unit;
  }
  if (current) pieces.push(current);

  return pieces
    .map((text, i) => ({ ...block, text: (i === 0 ? tabelKop + text : tabelKop + text).trim() }))
    .filter((piece) => piece.text.length > tabelKop.trim().length);
}

/**
 * Groepeert blokken tot fragmenten van ~targetChars, met overlap zodat een
 * antwoord dat over een grens valt niet halveert. Blokken met een ander
 * kopjespad starten een nieuw fragment: dat houdt de context zuiver.
 */
export function chunkPage(page: ExtractedPage, cfg: AppConfig): Chunk[] {
  const { targetChars, overlapChars, minChars } = cfg.chunk;
  const chunks: Chunk[] = [];

  let buffer: Block[] = [];
  /** Hoeveel blokken vooraan in de buffer al in een vorig fragment zaten. */
  let carried = 0;
  let currentHeading: string | null = null;
  let currentAnchor: string | null = null;

  const flush = () => {
    // Bevat de buffer alleen nog de overlap-staart van het vorige fragment, dan
    // zou dit fragment een letterlijk duplicaat zijn.
    if (buffer.length === 0 || buffer.length === carried) return;

    const text = buffer.map((b) => b.text).join('\n');
    chunks.push({
      url: page.url,
      anchorUrl: currentAnchor ? `${page.url}#${currentAnchor}` : page.url,
      pageTitle: page.title,
      heading: currentHeading ?? '',
      ordinal: chunks.length,
      text,
    });

    // Overlap: neem de staartblokken mee als opening van het volgende fragment.
    const tail: Block[] = [];
    let size = 0;
    for (let i = buffer.length - 1; i >= 0 && size < overlapChars; i--) {
      const block = buffer[i]!;
      // Een blok dat zelf veel groter is dan de gewenste overlap zou in zijn
      // geheel herhaald worden: gemeten leverde één blok van 1300 tekens een
      // volgend fragment op dat voor 176% uit duplicaat bestond. Twee bijna
      // identieke fragmenten bezetten dan twee plekken in de top-K.
      if (block.code || block.text.length > overlapChars * 2) break;
      tail.unshift(block);
      size += block.text.length;
    }
    buffer = tail.length < buffer.length ? tail : [];
    carried = buffer.length;
  };

  const startSection = (block: Block, label: string) => {
    currentHeading = label;
    currentAnchor = block.anchor;
  };

  let previous: Block | null = null;
  for (const raw of page.blocks) {
    // Sommige sites renderen dezelfde regel twee keer (een zichtbare en een
    // schermlezer-variant); één keer in de index is genoeg. Kop én anchor horen
    // in de vergelijking: twee secties mogen dezelfde zin bevatten, en dan is de
    // kop juist het onderscheid — op alléén de tekst vergelijken liet de tweede
    // sectie volledig uit de index verdwijnen.
    //
    // `vorige` als eigen const, want TypeScript versmalt `previous` niet ín de
    // `every`-callback (TS18047).
    const vorige = previous;
    if (!raw.code && vorige && !vorige.code && raw.text === vorige.text &&
      raw.anchor === vorige.anchor && raw.headingPath.length === vorige.headingPath.length &&
      raw.headingPath.every((heading, i) => heading === vorige.headingPath[i])) continue;
    previous = raw;

    for (const block of splitOversized(raw, targetChars)) {
      const label = headingLabel(block.headingPath);
      // Ook de anchor telt mee: twee secties kunnen dezelfde kop hebben.
      const sameSection = currentHeading === label && currentAnchor === block.anchor;
      if (currentHeading === null) {
        startSection(block, label);
      } else if (!sameSection) {
        flush();
        buffer = []; // nieuwe sectie: geen overlap over de grens heen
        carried = 0;
        startSection(block, label);
      }

      // Flushen vóór het toevoegen. Erna liep elk fragment met de volle lengte
      // van het laatste blok over `targetChars` heen — gemeten 2851 tekens bij
      // een grens van 1400 — en maakte `chunkPage` het knipwerk van
      // `splitOversized` weer ongedaan.
      const huidig = buffer.reduce((n, b) => n + b.text.length + 1, 0);
      if (buffer.length > carried && huidig + block.text.length + 1 > targetChars) flush();
      buffer.push(block);
      if (buffer.reduce((n, b) => n + b.text.length + 1, 0) >= targetChars) flush();
    }
  }
  flush();

  return mergeTinyChunks(chunks, minChars).map((c, i) => ({ ...c, ordinal: i }));
}

/**
 * Losse kopjes met één zin leveren ruis op; plak ze aan hun buur vast. Alleen
 * binnen dezelfde sectie: anders zou de bronverwijzing van het samengevoegde
 * fragment naar het verkeerde kopje deeplinken.
 */
function mergeTinyChunks(chunks: Chunk[], minChars: number): Chunk[] {
  const out: Chunk[] = [];
  for (const chunk of chunks) {
    const prev = out[out.length - 1];
    const mergeable =
      prev && prev.url === chunk.url && prev.anchorUrl === chunk.anchorUrl && prev.heading === chunk.heading;
    if (mergeable && chunk.text.length < minChars) {
      prev.text = `${prev.text}\n${chunk.text}`;
    } else {
      out.push({ ...chunk });
    }
  }
  // Wat na het samenvoegen nóg onder de ruisgrens zit is meestal een banner of
  // knoplabel. Maar een eigen kopje verandert dat: `<h2>Plugins</h2><p>Niet
  // ondersteund sinds 3.0.</p>` is 34 tekens en verdween hier volledig uit de
  // index — terwijl de kop precies de vraag is die gesteld wordt, en het
  // antwoord kort mag zijn. Een kop is het bewijs dat dit een echte sectie is;
  // meubilair heeft er geen. `minChars` blijft hier bewust buiten: dat stuurt
  // het samenvoegen, niet het weggooien.
  const kept = out.filter((c) => c.heading !== '' || c.text.length >= NOISE_FLOOR_CHARS);
  return kept.length ? kept : out;
}

/** Wat er daadwerkelijk geëmbed wordt: kopcontext helpt de retrieval flink. */
export function embeddableText(chunk: Pick<Chunk, 'pageTitle' | 'heading' | 'text'>): string {
  const context = [chunk.pageTitle, chunk.heading].filter(Boolean).join(' › ');
  return context ? `${context}\n\n${chunk.text}` : chunk.text;
}

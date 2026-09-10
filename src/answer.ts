import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { AppConfig } from './config.js';
import type { ChatMessage } from './provider.js';
import type { Hit } from './search.js';

/**
 * `page`: het model bouwt een complete pagina met onze opmaakklassen.
 * `refs`: één antwoord in Markdown met een bronnenlijst eronder.
 */
export type AnswerMode = 'page' | 'refs';

export const DEFAULT_MODE: AnswerMode = 'page';

export function parseMode(query: Record<string, unknown>): AnswerMode {
  // ?refs=true schakelt terug naar de klassieke weergave; ?self=true is de
  // expliciete vorm van wat toch al standaard is.
  if (query.refs === 'true' || query.mode === 'refs') return 'refs';
  return DEFAULT_MODE;
}

// De prompt staat bewust in het Engels: kleinere modellen volgen Engelse
// instructies beter, en antwoorden anders ongevraagd in de prompttaal.
const REFS_SYSTEM = `You are the search assistant of a website. You answer questions using ONLY the numbered excerpts you are given.

Rules:
- Use only information from the excerpts. Never invent details, not even plausible-sounding ones.
- If the answer is not in the excerpts, say plainly that you cannot find it on this site, and mention what related information the site does contain.
- Cite every claim with the source numbers in square brackets, right after the sentence they support: "Run npm create astro@latest to scaffold a project [1]." Multiple sources look like [2][3].
- Every paragraph must carry at least one citation.
- Answer in Markdown: short paragraphs, bullet lists where they help, fenced code blocks for code. Never use a level-1 heading.
- Be concise and concrete. Lead with the direct answer, then the nuance.
- Do not restate the question, and never refer to "the excerpts", "the context" or "the sources provided" — write as if you know the site yourself.`;

const SKILL_PATH = 'skills/page-render.md';
let skillCache: { text: string; mtimeMs: number } | null = null;
let warnedAboutSkill = false;

/**
 * Genoeg om een leesbare pagina te krijgen als het skill-bestand ontbreekt of
 * leeg is. De standaardmodus mag daar niet op stukvallen — dat zou elke vraag
 * beantwoorden met een ENOENT in beeld.
 */
const FALLBACK_PAGE_SKILL = `You are a page builder. You receive numbered excerpts from a website and a visitor's question, and you return one finished HTML page that answers it.

- Return HTML only: start with <article class="doc"> and end with </article>. No markdown, no code fences.
- Use only these tags: article section div p h1 h2 h3 ul ol li table thead tbody tr th td blockquote pre code strong em a span hr br. The only attributes allowed are class, href, colspan and rowspan.
- Use only these classes: doc, eyebrow, title, lede, stack, muted, small, divider, steps, grid, grid-2, grid-3, card, callout, callout-info, callout-warn, callout-ok, quote, kv, tags, tag, ref.
- Open with <p class="eyebrow">, then <h1 class="title">, then <p class="lede"> answering the question in one or two sentences.
- Use only what the excerpts say; invent nothing. If they do not answer the question, say plainly in the lede that you cannot find it on this site.
- Never state that something does not exist or is unsupported unless an excerpt says so; missing from the excerpts is not missing from the product.
- Never refer to "the excerpts", "the sources" or "the context". The reader sees a page, not your input.
- Cite with <a class="ref" href="#bron-N">N</a> right after the sentence it supports, where N is the excerpt number.
- Be concise: 200-450 words.`;

/**
 * Laadt de pagina-skill van schijf en cachet op mtime: zo kun je de opmaaktaal
 * bijschaven en het effect zien bij de volgende vraag, zonder herstart.
 */
async function loadPageSkill(): Promise<string> {
  try {
    const path = resolve(process.cwd(), SKILL_PATH);
    const { mtimeMs } = await stat(path);
    if (skillCache?.mtimeMs === mtimeMs) return skillCache.text;

    const raw = await readFile(path, 'utf8');
    // Alles vóór de eerste `---`-regel is toelichting voor onszelf, niet voor
    // het model; die hoeft geen contextruimte te kosten.
    const marker = raw.search(/^---\s*$/m);
    const text = (marker === -1 ? raw : raw.slice(marker + 4)).trim();
    if (!text) throw new Error('het bestand bevat geen instructies');

    skillCache = { text, mtimeMs };
    warnedAboutSkill = false;
    return text;
  } catch (err) {
    if (!warnedAboutSkill) {
      warnedAboutSkill = true;
      console.warn(
        `⚠️  ${SKILL_PATH} onbruikbaar (${(err as Error).message}); ingebouwde opmaakinstructie gebruikt.`,
      );
    }
    return FALLBACK_PAGE_SKILL;
  }
}

/**
 * De talen die de UI aanbiedt, met de naam zoals hij in de prompt moet staan.
 * Engels, want de rest van de systeemprompt is dat ook en kleine modellen
 * volgen dat merkbaar beter. Houd deze lijst gelijk aan `TALEN` in
 * `public/i18n.js`.
 */
const PROMPTTAAL: Record<string, string> = {
  nl: 'Dutch',
  en: 'English',
  de: 'German',
  fr: 'French',
  es: 'Spanish',
};

/**
 * `lang` is de taal die de bezoeker in de hoek koos en weegt het zwaarst: hij
 * kijkt naar een Franse interface, dus een Nederlands antwoord eronder is
 * onzin — ook als hij zijn vraag in het Nederlands typte.
 */
function languageRule(cfg: AppConfig, lang?: string): string {
  const gekozen = lang ? PROMPTTAAL[lang] : undefined;
  if (gekozen) return `Write in ${gekozen}.`;
  if (cfg.answerLanguage === 'auto') {
    // Bewust zonder voorbeeldtaal: een genoemde taal duwt kleine modellen
    // ernaartoe, ook als de vraag in een andere taal gesteld is.
    return 'Write in the same language as the question.';
  }
  return `Write in ${cfg.answerLanguage}.`;
}

/**
 * De eis die ná de vraag komt.
 *
 * Als bullet in de systeemprompt was hij niet genoeg. Gemeten met
 * `mistral-small:24b`: `lang=fr` en `lang=de` gaven allebei een keurig
 * Nederlands antwoord. Het laatste wat het model leest vóór het begint te
 * schrijven zijn de fragmenten en de vraag, en die zijn Nederlands — dus
 * spiegelt het die taal. Recentheid wint hier van een regel dertig regels
 * eerder.
 *
 * Let op het verschil met de `auto`-regel hierboven: dáár mag geen taal
 * genoemd worden, want een voorbeeldtaal duwt kleine modellen ernaartoe. Hier
 * ís de taal juist expliciet gekozen door de bezoeker, en dan is hem noemen
 * precies de bedoeling. Haal deze regel niet weg omdat hij op die
 * waarschuwing lijkt.
 */
function languageDemand(taal: string): string {
  return (
    `IMPORTANT — LANGUAGE: Write your entire answer in ${taal}. ` +
    `The excerpts and the question are probably in a different language; ` +
    `translate whatever you need. Do not mirror the language of the question. ` +
    `Every sentence you write must be in ${taal}.`
  );
}

/** Kent de app deze taal? De server mag geen willekeurige tekst doorgeven. */
export function isAnswerLanguage(code: unknown): code is string {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(PROMPTTAAL, code);
}

/**
 * Kiest hoeveel fragmenten er in de prompt passen (~4 tekens per token). De
 * server gebruikt exact deze selectie ook voor de bronnenlijst in de UI: anders
 * ziet de lezer bronnen die het model nooit gekregen heeft.
 */
export function selectContext(
  question: string,
  hits: Hit[],
  cfg: AppConfig,
  systemChars: number,
): Hit[] {
  // Systeemprompt, de vraag zelf en ruimte voor het antwoord gaan van het
  // budget af voordat er ook maar één fragment in mag.
  //
  // Twee getallen zijn hier gemeten en niet gekozen. Vier tekens per token
  // klopt voor Nederlands proza (3,84–3,98), maar níet voor code: daar is het
  // 3,26, en met code-zware fragmenten liep de prompt zo tot 7986 van 8192
  // tokens. Nog iets meer, en Ollama kapt de prompt af aan de vóórkant — dan
  // verdwijnt de systeemprompt en negeert het model zijn instructies, zonder
  // dat iets dat meldt. Vandaar 3,3 als deler. En 2500 tekens reserve is
  // ongeveer 610 tokens antwoord, te weinig voor de 200–450 woorden HTML die de
  // pagina-modus vraagt; 4000 tekens geeft ruim 1000 tokens.
  const reserved = systemChars + question.length + 4000;
  const budgetChars = Math.max(2000, Math.floor(cfg.chat.numCtx * 3.3) - reserved);
  const kept: Hit[] = [];
  let used = 0;
  for (const hit of hits) {
    const overhead = hit.pageTitle.length + hit.heading.length + hit.anchorUrl.length + 20;
    const cost = hit.text.length + overhead;
    if (used + cost > budgetChars) {
      if (kept.length > 0) break;
      // Eén fragment dat in zijn eentje het budget overschrijdt: afkappen. Laten
      // we het heel, dan kapt Ollama zelf af — en dat treft mogelijk juist de
      // instructies bovenaan de prompt.
      kept.push({ ...hit, text: hit.text.slice(0, Math.max(500, budgetChars - overhead)) });
      break;
    }
    kept.push(hit);
    used += cost;
  }
  return kept;
}

export interface Prompt {
  messages: ChatMessage[];
  /** De fragmenten die daadwerkelijk in de prompt zitten. */
  used: Hit[];
}

export async function buildPrompt(
  question: string,
  hits: Hit[],
  cfg: AppConfig,
  mode: AnswerMode,
  lang?: string,
): Promise<Prompt> {
  const base = mode === 'page' ? await loadPageSkill() : REFS_SYSTEM;
  const system = `${base}\n- ${languageRule(cfg, lang)}`;
  const gekozen = lang ? PROMPTTAAL[lang] : undefined;
  const eis = gekozen ? `\n\n${languageDemand(gekozen)}` : '';
  // De eis telt mee in het budget: hij staat in de user-beurt en neemt dus
  // ruimte af van de fragmenten.
  const used = selectContext(question, hits, cfg, system.length + eis.length);

  const context = used
    .map((hit, i) => {
      const where = [hit.pageTitle, hit.heading].filter(Boolean).join(' > ');
      return `[${i + 1}] ${where}\nURL: ${hit.anchorUrl}\n---\n${hit.text}`;
    })
    .join('\n\n');

  return {
    messages: [
      { role: 'system', content: system },
      {
        role: 'user',
        content: `Excerpts from the site:\n\n${context}\n\n---\n\nQuestion: ${question}${eis}`,
      },
    ],
    used,
  };
}

/** Wat de gebruiker ziet als er niets gevonden is — per modus in het juiste formaat. */
/**
 * Dit is geen operationele melding maar het antwoord zelf, dus het hoort in de
 * taal van de bezoeker te staan — anders staat er onder een Spaanse interface
 * ineens een Nederlandse zin. De configfouten en de terminalregels blijven wél
 * Nederlands: die zijn voor wie de app draait.
 */
const NIETS_GEVONDEN: Record<string, { kop: string; tekst: string }> = {
  nl: {
    kop: 'Niets gevonden',
    tekst:
      'Ik vind hier niets over in de geïndexeerde pagina’s. Probeer andere woorden, of kijk of je de juiste bron hebt geselecteerd.',
  },
  en: {
    kop: 'Nothing found',
    tekst:
      'I cannot find anything about this in the indexed pages. Try different words, or check whether you have the right source selected.',
  },
  de: {
    kop: 'Nichts gefunden',
    tekst:
      'Dazu finde ich nichts in den indexierten Seiten. Versuche andere Wörter, oder prüfe, ob die richtige Quelle ausgewählt ist.',
  },
  fr: {
    kop: 'Rien trouvé',
    tekst:
      'Je ne trouve rien à ce sujet dans les pages indexées. Essayez d’autres mots, ou vérifiez que la bonne source est sélectionnée.',
  },
  es: {
    kop: 'No se ha encontrado nada',
    tekst:
      'No encuentro nada sobre esto en las páginas indexadas. Prueba con otras palabras, o comprueba si has seleccionado la fuente correcta.',
  },
};

export function emptyAnswer(mode: AnswerMode, lang?: string): string {
  const { kop, tekst: text } = NIETS_GEVONDEN[lang ?? 'nl'] ?? NIETS_GEVONDEN.nl!;
  return mode === 'page'
    ? `<article class="doc"><h1 class="title">${kop}</h1><p class="lede">${text}</p></article>`
    : text;
}

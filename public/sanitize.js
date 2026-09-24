/**
 * Whitelist-sanitizer voor de HTML die het model produceert.
 *
 * De inhoud komt uit een gecrawlde website via een taalmodel: twee schakels die
 * we geen van beide vertrouwen. Alles wat niet expliciet is toegestaan gaat
 * eruit — tags, attributen én klassenamen. De klassecontrole is niet alleen
 * hygiëne: hij houdt de opmaaktaal uit skills/page-render.md en public/page.css
 * synchroon, zodat verzonnen klassen zichtbaar niets doen in plaats van
 * onopgemerkt door te sijpelen.
 */

// H4 stond hier wél, maar niet in `skills/page-render.md` en niet in
// `page.css`: hij overleefde dus met kale browseropmaak, midden in een pagina
// die verder een eigen stijl heeft. De drie plekken moeten synchroon blijven.
const ALLOWED_TAGS = new Set([
  'ARTICLE', 'SECTION', 'DIV', 'P', 'H1', 'H2', 'H3',
  'UL', 'OL', 'LI', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD',
  'BLOCKQUOTE', 'PRE', 'CODE', 'STRONG', 'EM', 'A', 'SPAN', 'HR', 'BR',
]);

const ALLOWED_CLASSES = new Set([
  'doc', 'eyebrow', 'title', 'lede', 'stack', 'muted', 'small', 'divider',
  'steps', 'grid', 'grid-2', 'grid-3', 'card',
  'callout', 'callout-info', 'callout-warn', 'callout-ok',
  'quote', 'kv', 'tags', 'tag', 'ref',
]);

/** Tags waarvan we de inhoud óók weggooien, niet alleen de tag zelf. */
const STRIP_CONTENT = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'IFRAME', 'OBJECT', 'EMBED', 'SVG']);

function safeHref(value) {
  const href = String(value ?? '').trim();
  // Alleen de bronverwijzingen, geen willekeurige ankers. Elk ander `#anker`
  // gaat nergens heen (alle id's worden gestript) maar levert wél een
  // fragmentnavigatie op — en die vuurt `popstate`, waarna de hele vraag
  // opnieuw aan het model wordt gesteld en de pagina leeg begint.
  if (/^#bron-\d+$/.test(href)) return href;
  if (/^https?:\/\//i.test(href)) return href;
  return null;
}

function cleanElement(el) {
  for (const attr of [...el.attributes]) {
    const name = attr.name.toLowerCase();
    if (name === 'class') {
      const kept = attr.value.split(/\s+/).filter((c) => ALLOWED_CLASSES.has(c));
      if (kept.length) el.setAttribute('class', kept.join(' '));
      else el.removeAttribute('class');
    } else if (name === 'href' && el.tagName === 'A') {
      const href = safeHref(attr.value);
      if (href) el.setAttribute('href', href);
      else el.removeAttribute('href');
    } else if ((name === 'colspan' || name === 'rowspan') && /^(TH|TD)$/.test(el.tagName)) {
      if (!/^\d{1,2}$/.test(attr.value)) el.removeAttribute(name);
    } else {
      // Ook `target` en `rel`: die stonden eerder op élk element toegestaan,
      // dus een `<span target="...">` uit het model kwam er ongewijzigd uit.
      el.removeAttribute(name);
    }
  }

  // Ná de lus, niet erin: de lus loopt over een momentopname van de attributen,
  // dus een `target` dát ín de tag ná de href stond wiste zijn eigen zojuist
  // gezette waarde weer. Externe links openen in een nieuw tabblad;
  // bronverwijzingen binnen de pagina niet.
  if (el.tagName === 'A') {
    const href = el.getAttribute('href');
    if (href && !href.startsWith('#')) {
      el.setAttribute('target', '_blank');
      el.setAttribute('rel', 'noopener noreferrer');
    }
  }
}

function walk(node, out, doc) {
  for (const child of [...node.childNodes]) {
    if (child.nodeType === Node.TEXT_NODE) {
      out.append(doc.createTextNode(child.nodeValue));
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;

    const tag = child.tagName.toUpperCase();
    if (STRIP_CONTENT.has(tag)) continue;

    if (!ALLOWED_TAGS.has(tag)) {
      // Onbekende tag: de inhoud is mogelijk prima, de verpakking niet.
      walk(child, out, doc);
      continue;
    }

    const clone = doc.createElement(tag);
    for (const attr of [...child.attributes]) {
      // De HTML-parser accepteert attribuutnamen die `setAttribute` weigert:
      // `<span>3<span 4</span>` levert een toegestane tag `span` met een
      // attribuut dat letterlijk `4<` heet, en dat geeft een
      // `InvalidCharacterError`. Die zou hier de hele render omgooien, terwijl
      // `cleanElement` het attribuut twee regels later toch weghaalt.
      try { clone.setAttribute(attr.name, attr.value); } catch { /* ongeldige naam */ }
    }
    cleanElement(clone);
    walk(child, clone, doc);
    out.append(clone);
  }
}

/**
 * Parseert de (mogelijk nog onafgemaakte) HTML en geeft een schoongemaakt
 * fragment terug. Onafgesloten tags zijn geen probleem: de parser sluit ze zelf,
 * waardoor progressief renderen tijdens het streamen vanzelf werkt.
 */
export function sanitizeHtml(html) {
  const doc = new DOMParser().parseFromString(String(html ?? ''), 'text/html');
  const fragment = document.createDocumentFragment();
  walk(doc.body, fragment, document);
  return fragment;
}

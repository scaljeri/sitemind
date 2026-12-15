/**
 * Whitelist sanitizer for the HTML that the model produces.
 *
 * The content comes from a crawled website by way of a language model: two links
 * in the chain, neither of which we trust. Anything not explicitly allowed is
 * removed — tags, attributes and class names alike. The class check is not just
 * hygiene: it keeps the markup vocabulary in src/prompts/page-render.md and
 * public/page.css in sync, so that invented classes visibly do nothing instead
 * of seeping through unnoticed.
 */

// H4 was listed here, but not in `src/prompts/page-render.md` and not in `page.css`:
// so it survived with bare browser styling, in the middle of a page that
// otherwise has a style of its own. The three places must stay in sync.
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

/** Tags whose content we throw away too, not just the tag itself. */
const STRIP_CONTENT = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'IFRAME', 'OBJECT', 'EMBED', 'SVG']);

function safeHref(value) {
  const href = String(value ?? '').trim();
  // Only the citations, not arbitrary anchors. Any other `#anchor` goes nowhere
  // (all ids are stripped) but does produce a fragment navigation — and that
  // fires `popstate`, after which the whole question is put to the model again
  // and the page starts out empty.
  if (/^#source-\d+$/.test(href)) return href;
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
      // `target` and `rel` too: those used to be allowed on every element, so a
      // `<span target="...">` from the model came out unchanged.
      el.removeAttribute(name);
    }
  }

  // After the loop, not inside it: the loop runs over a snapshot of the
  // attributes, so a `target` that stood in the tag after the href wiped the
  // value it had just set itself. External links open in a new tab; citations
  // within the page do not.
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
      // Unknown tag: the content may well be fine, the wrapper is not.
      walk(child, out, doc);
      continue;
    }

    const clone = doc.createElement(tag);
    for (const attr of [...child.attributes]) {
      // The HTML parser accepts attribute names that `setAttribute` refuses:
      // `<span>3<span 4</span>` yields an allowed tag `span` with an attribute
      // literally called `4<`, and that gives an `InvalidCharacterError`. That
      // would bring down the whole render here, while `cleanElement` removes the
      // attribute two lines later anyway.
      try { clone.setAttribute(attr.name, attr.value); } catch { /* invalid name */ }
    }
    cleanElement(clone);
    walk(child, clone, doc);
    out.append(clone);
  }
}

/**
 * Parses the (possibly still unfinished) HTML and returns a cleaned-up fragment.
 * Unclosed tags are not a problem: the parser closes them itself, which makes
 * progressive rendering during streaming work by itself.
 */
export function sanitizeHtml(html) {
  const doc = new DOMParser().parseFromString(String(html ?? ''), 'text/html');
  const fragment = document.createDocumentFragment();
  walk(doc.body, fragment, document);
  return fragment;
}

/**
 * `public/i18n.js` and the markers in the HTML and `app.js` that use it.
 */
import { readFileSync } from 'node:fs';
import { LANGUAGES, browserLanguage, isLanguage, t } from '../public/i18n.js';
import { checkedTest } from './helpers.mjs';

/**
 * The interface in five languages. The danger is not in the translating but in
 * the gaps: a key that is missing in one language otherwise yields an empty
 * button or the bare key on screen, and you only notice that once somebody
 * picks that language.
 */
checkedTest('Translations', async (check) => {
  const codes = LANGUAGES.map((l) => l.code);
  check('five languages, with a flag and a name', codes.length === 5, codes.join(','));
  check(
    'every language has a flag and a label',
    LANGUAGES.every((l) => l.flag.length > 0 && l.label.length > 0),
    JSON.stringify(LANGUAGES),
  );

  // Every key that English knows, the other languages have to know too. The
  // fallback to English does catch a gap, but then there is an English sentence
  // in a Spanish interface and nobody sees that it is a mistake.
  const keys = [
    'search.placeholder', 'search.label', 'search.button', 'language.label', 'sources.label',
    'sources.all', 'sources.count', 'answer.heading', 'answer.working',
    'answer.label', 'page.working', 'used', 'used.foot', 'sources.refs',
    'copy', 'copy.done', 'copy.failed', 'aspage', 'offline.title',
    'offline.model', 'reconnect', 'reconnect.working',
    'index.empty', 'index.ready', 'index.keyword', 'server.quiet',
    'stream.interrupted', 'stream.failed', 'stream.lost', 'source.aria', 'answer.done',
    'answer.none', 'page.done', 'page.none', 'index.pill',
    // The server sends English with a code; the UI translates these four. A gap
    // here means a visitor gets an English error line under an interface in
    // another language.
    'error.noquestion', 'error.toolong', 'error.empty', 'error.internal', 'error.busy', 'error.incomplete', 'error.context',
    // The statistics page is built entirely in JS, so every single word on it
    // comes from this table.
    'stats.title', 'close', 'stats.sources', 'stats.pages',
    'stats.chunks', 'stats.perpage', 'stats.model', 'stats.searchmode',
    'stats.source', 'stats.updated', 'stats.uploaded', 'stats.undated',
    'stats.empty', 'stats.notinconfig', 'stats.failed', 'stats.never',
    'stats.hybrid', 'stats.keyword',
    // Logging in: the header control, the hint for anonymous visitors, and the
    // three error codes the auth routes send.
    'auth.login', 'auth.logout', 'auth.account', 'auth.more', 'auth.failed',
    'error.auth', 'error.authunavailable', 'error.csrf',
  ];
  // Words that in that language happen to be identical to the English. By name,
  // so that a real gap does stand out: "Question", "Source", "pages" and
  // "fragments" are simply French.
  const sameAsEnglish = ['stats.sources', 'stats.pages', 'source.aria', 'stats.hybrid', 'sources.label',
    'answer.heading', 'answer.label', 'search.label', 'stats.source', 'index.pill', 'auth.account'];
  // The same for words that in that language happen to be identical to the
  // Dutch. That is not a forgotten translation.
  const sameAsDutch = ['sources.label', 'stats.hybrid'];
  const gaps: string[] = [];
  for (const code of codes) {
    for (const key of keys) {
      const english = t('en', key);
      const dutch = t('nl', key);
      const translated = t(code, key);
      if (translated === key) gaps.push(`${code}:${key} is missing`);
      // A gap falls back to English (DEFAULT_LANGUAGE), so a text that is still
      // literally the English one is either a gap or a forgotten translation.
      // That is how `fr:used` stood at "Pages used" — on every French answer,
      // right above the source list.
      else if (code !== 'en' && translated === english && !sameAsEnglish.includes(key)) {
        gaps.push(`${code}:${key} is still English`);
      }
      // And not still Dutch either: this table was Dutch first, so a
      // copy-pasted line is the other way a translation goes missing.
      else if (!['nl', 'en'].includes(code) && translated === dutch && !sameAsDutch.includes(key)) {
        gaps.push(`${code}:${key} is still Dutch`);
      }
    }
  }
  check('not a single language is missing a text', gaps.length === 0, gaps.join(' | '));

  // The list above is kept by hand and lagged behind: there were six keys in
  // the table that were not in it, and that is exactly where the bug was. So:
  // count them. If these diverge, the list is the problem, not the table.
  // Both kinds of quote: the old regex demanded single ones, and the fifteen
  // `error.*` keys are written with double ones — precisely the keys this
  // safety net had to cover.
  const inTable = [...readFileSync(new URL('../public/i18n.js', import.meta.url), 'utf8')
    .matchAll(/^\s*['"]([\w.’]+)['"]\s*:/gm)].map((m) => m[1]!);
  const unique = [...new Set(inTable)];
  const forgotten = unique.filter((k) => !keys.includes(k));
  check('the test knows every key the table has', forgotten.length === 0, forgotten.join(', '));

  // Placeholders have to survive in every language; if one disappears while
  // translating, the screen says "3 sites selected" without the number.
  for (const code of codes) {
    check(
      `${code}: {n} is filled in`,
      t(code, 'sources.count', { n: 3 }).includes('3'),
      t(code, 'sources.count', { n: 3 }),
    );
  }
  check(
    'several placeholders in one sentence',
    t('fr', 'offline.title', { who: 'X', host: 'Y' }) === 'Pas de connexion à X sur Y',
    t('fr', 'offline.title', { who: 'X', host: 'Y' }),
  );
  // A missing value leaves the placeholder standing instead of "undefined".
  check(
    'a placeholder that is not filled in stays visible',
    t('nl', 'sources.count').includes('{n}'),
    t('nl', 'sources.count'),
  );

  check('an unknown language is not a language', !isLanguage('it') && isLanguage('es'));
  check('browserLanguage takes the first one we speak', browserLanguage(['it-IT', 'de-DE']) === 'de');
  check('and returns nothing if we speak none of them', browserLanguage(['it-IT', 'pt-BR']) === null);

  // The markup in the HTML and the table here have to match. A
  // `data-i18n="bronen"` otherwise yields an empty button on every language
  // switch — and in Dutch, where the HTML already carries the text, that does
  // not stand out.
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const used = new Set<string>();
  for (const m of html.matchAll(/data-i18n="([^"]+)"/g)) used.add(m[1]!);
  for (const m of html.matchAll(/data-i18n-attr="([^"]+)"/g)) {
    for (const pair of m[1]!.split(',')) {
      const key = pair.split(':')[1]?.trim();
      if (key) used.add(key);
    }
  }
  check('the HTML uses translation keys', used.size >= 12, String(used.size));
  const unknown = [...used].filter((key) => t('nl', key) === key);
  check('every key in the HTML really exists', unknown.length === 0, unknown.join(', '));

  // The reverse check, and that one was needed more. The hero search field had
  // no `data-i18n-attr` — the markup was stuck on the field in the header and
  // forgotten on the hero field, because the two are indented one line
  // differently. In Dutch that never stands out: the HTML already carries the
  // Dutch text.
  const visible = /(placeholder|aria-label)="([^"]+)"/g;
  const unmarked: string[] = [];
  for (const tag of html.matchAll(/<(input|button|a|div|section|span)\b[^>]*>/g)) {
    const whole = tag[0];
    if (/data-i18n-attr=/.test(whole)) continue;
    for (const attr of whole.matchAll(visible)) {
      // Only real text; an empty or purely technical label does not count.
      if (attr[2]!.trim().length > 1) unmarked.push(`${attr[1]}="${attr[2]}"`);
    }
  }
  check(
    'every placeholder and aria-label in the HTML is translatable',
    unmarked.length === 0,
    unmarked.join(' | '),
  );

  // And the same for the visible text in app.js: everything that goes into the
  // DOM belongs on the `translate()` path. The status pill ("3 pages · 4
  // chunks") was in there literally and therefore stayed Dutch on every
  // language switch.
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const suspicious = [...app.matchAll(/textContent = (?!translate\(|state\.|page\.|config\.|label|message|question|`\$\{question\}|''|el\.)([^;\n]+)/g)]
    .map((m) => m[1]!.trim())
    // Data and loose variables are not UI text; only literal sentences.
    .filter((v) => /['"`][^'"`]*[a-z]{4}/i.test(v) && !/^\w+$/.test(v));
  check('no literal UI text left in app.js', suspicious.length === 0, suspicious.join(' | '));
});

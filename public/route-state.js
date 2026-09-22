export function sameSources(a, b) {
  if (a === null || b === null) return a === b;
  if (a.size !== b.size) return false;
  for (const key of a) if (!b.has(key)) return false;
  return true;
}

/** Alle navigatie deelt dezelfde URL-opbouw, inclusief taal en bronfilter. */
export function questionUrl(path, question, mode, language, sources) {
  const params = new URLSearchParams({ lang: language });
  if (question) params.set('q', question);
  if (mode === 'refs') params.set('refs', 'true');
  if (sources?.size) params.set('sources', [...sources].join(','));
  return `${path}?${params}`;
}

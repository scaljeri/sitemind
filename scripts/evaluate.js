import { readFile } from 'node:fs/promises';

// Read-only evaluation against the running app. Supply ground truth for your own index.
const path = process.argv[2];
if (!path) throw new Error('Usage: node scripts/evaluate.js <questions.json> [http://127.0.0.1:4173]');
const base = process.argv[3] ?? 'http://127.0.0.1:4173';
const cases = JSON.parse(await readFile(path, 'utf8'));
if (!Array.isArray(cases) || !cases.length) throw new Error('Expected a non-empty array of questions.');
let correct = 0;
let expected = 0;
let retrieved = 0;
let unanswerable = 0;
let abstained = 0;
let elapsed = 0;
for (const entry of cases) {
  if (typeof entry.question !== 'string' || !Array.isArray(entry.expectedUrls)) {
    throw new Error('Each case needs question and expectedUrls (empty for an unanswerable question).');
  }
  const params = new URLSearchParams({ q: entry.question });
  if (entry.sources?.length) params.set('sources', entry.sources.join(','));
  const start = performance.now();
  const res = await fetch(new URL(`/api/search?${params}`, base), { signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`Search failed: HTTP ${res.status} ${await res.text()}`);
  const { hits } = await res.json();
  elapsed += performance.now() - start;
  const urls = new Set(hits.map((h) => h.pageUrl));
  const found = entry.expectedUrls.filter((url) => urls.has(url)).length;
  expected += entry.expectedUrls.length;
  retrieved += found;
  if (!entry.expectedUrls.length) { unanswerable++; if (!hits.length) abstained++; }
  const ok = entry.expectedUrls.length ? found === entry.expectedUrls.length : hits.length === 0;
  if (ok) correct++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${entry.question}`);
}
console.log(JSON.stringify({ cases: cases.length, correct,
  recallAtK: expected ? retrieved / expected : null,
  unanswerableAccuracy: unanswerable ? abstained / unanswerable : null,
  meanRetrievalMs: Math.round(elapsed / cases.length) }, null, 2));
process.exitCode = correct === cases.length ? 0 : 1;

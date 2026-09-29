/**
 * The recency weighting in `src/search.ts`.
 */
import { recencyFactor } from '../src/search.js';
import { baseConfig, checkedTest } from './helpers.mjs';

/**
 * The recency weighting. Two properties are the whole point here: the midpoint
 * lies at 1 so that a page without a date is neutral, and `boost: 0` has to
 * give back exactly the old order. Without that first one, every dated item
 * would beat every undated page purely because it carries a date.
 */
checkedTest('Age in the ranking', async (check) => {
  const now = Date.parse('2026-09-08T12:00:00Z');
  const day = 86_400_000;
  const f = (days: number | null) =>
    recencyFactor(days === null ? null : now - days * day, 0.15, 180, now);

  check('something from now gets 1 + boost', Math.abs(f(0) - 1.15) < 1e-9, String(f(0)));
  check('at the half-life the factor is exactly 1', Math.abs(f(180) - 1) < 1e-9, String(f(180)));
  check('something very old sinks toward 1 - boost', f(3650) < 1.001 && f(3650) > 0.85, String(f(3650)));
  check('without a date the factor is neutral', f(null) === 1, String(f(null)));
  check(
    'and a page without a date sits between recent and old',
    f(0) > f(null) && f(null) > f(3650),
    `${f(0)} > ${f(null)} > ${f(3650)}`,
  );
  check(
    'boost 0 turns the weighting off entirely',
    recencyFactor(now - 3650 * day, 0, 180, now) === 1 && recencyFactor(now, 0, 180, now) === 1,
  );
  check('the factor falls monotonically with age', f(0) > f(30) && f(30) > f(365), `${f(0)} ${f(30)} ${f(365)}`);
});

/**
 * What the *default* weighting may do. It multiplies RRF scores, and near the
 * top those differ by only ~1.6 % per rank (2/61 against 2/62). The old
 * default of 0.15 over 180 days made a fresh page worth about twenty ranks:
 * measured on 2026-09-29, a brand-new party announcement reached the top-3 for
 * 3 of 9 unrelated questions. The weighting is meant to order equals, not to
 * outrank relevance.
 */
checkedTest('Age in the ranking, with the defaults', async (check) => {
  const { recencyBoost, recencyHalfLifeDays } = (await baseConfig()).search;
  const now = Date.parse('2026-09-29T12:00:00Z');
  const day = 86_400_000;
  const f = (days: number | null) => recencyFactor(days === null ? null : now - days * day, recencyBoost, recencyHalfLifeDays, now);
  // Rank r in both lists, standard RRF with k = 60.
  const rrf = (rank: number) => 2 / (60 + rank);

  check(
    'of two equally relevant versions, the newer one is first',
    rrf(1) * f(90) > rrf(1) * f(5 * 365),
    `${rrf(1) * f(90)} vs ${rrf(1) * f(5 * 365)}`,
  );
  check(
    'the newer version still wins when the older one is one rank ahead',
    rrf(2) * f(90) > rrf(1) * f(5 * 365),
    `${rrf(2) * f(90)} vs ${rrf(1) * f(5 * 365)}`,
  );
  check(
    'a brand-new page ranked 8th by both retrievers does not overtake a page ranked 1st by both, however old',
    rrf(8) * f(0) < rrf(1) * f(10 * 365),
    `${rrf(8) * f(0)} vs ${rrf(1) * f(10 * 365)}`,
  );
});

/**
 * The recency weighting in `src/search.ts`.
 */
import { recencyFactor } from '../src/search.js';
import { checkedTest } from './helpers.mjs';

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

/*
  Works out which gameweek a late stat correction belongs to, from Sleeper's season totals alone.

  A club's correction changes its own points for, and the points against of whoever it played THAT week. So the
  opponent whose points against moved tells us the week, even when we don't have the club's full starting XI.
  (While a gameweek is being derived, the correction also ends up, wrongly, inside that new week's score.)

  solveCorrections({ games, pf, pa, pending, support }) →
    { status: "clean" }                          totals already agree
    { status: "solved", fixes: [{ who, week, d }] }   one clear, smallest explanation
    { status: "unclear", residual }              nothing, or more than one thing, explains it: change nothing
  games   [{ week, h, a, hp, ap }] logged so far     pending  [{ h, a }] pairings of the week being derived, or null
  pf, pa  Sleeper's season totals per club
  support (who, week, newScore) => 1 if the full XI on file adds up to the new score, -1 if it adds up to the
          score already logged (so that score can't be the wrong one), 0 if we can't tell
*/
const EPS = 0.006;
export function solveCorrections({ games, pf, pa, pending = null, support = () => 0, back = 3, maxFixes = 4, maxSize = 10 }) {
  const clubs = Object.keys(pf), n = clubs.length, at = Object.fromEntries(clubs.map((c, i) => [c, i]));
  const f = Object.fromEntries(clubs.map((c) => [c, 0])), g = { ...f };
  for (const m of games) { f[m.h] += m.hp; g[m.h] += m.ap; f[m.a] += m.ap; g[m.a] += m.hp; }
  const oppNow = {};
  if (pending) for (const { h, a } of pending) {
    oppNow[h] = a; oppNow[a] = h;
    g[h] += pf[a] - f[a]; g[a] += pf[h] - f[h];
  }
  // residual: points for (nil by construction while a week is pending), then points against
  const b = new Array(2 * n).fill(0);
  for (const c of clubs) { b[at[c]] = pending ? 0 : pf[c] - f[c]; b[n + at[c]] = pa[c] - g[c]; }
  if (b.every((x) => Math.abs(x) < EPS)) return { status: "clean", fixes: [] };
  const weeks = [...new Set(games.map((m) => m.week))].sort((x, y) => y - x).slice(0, back);
  const cols = [];
  for (const w of weeks) for (const m of games.filter((x) => x.week === w)) for (const [who, opp, from] of [[m.h, m.a, m.hp], [m.a, m.h, m.ap]]) {
    const v = new Array(2 * n).fill(0);
    if (!pending) v[at[who]] += 1;
    v[n + at[opp]] += 1;
    if (pending) v[n + at[oppNow[who]]] -= 1;
    if (v.some((x) => x)) cols.push({ who, week: w, from, v });
  }
  const found = [];
  const attempt = (set) => {   // solve the corrections in `set` exactly, or give up
    const A = b.map((y, r) => [...set.map((c) => c.v[r]), y]), k = set.length;
    for (let c = 0, r = 0; c < k; c++, r++) {
      const p = A.findIndex((row, i) => i >= r && Math.abs(row[c]) > 1e-9);
      if (p < 0) return;
      [A[r], A[p]] = [A[p], A[r]];
      for (let i = 0; i < A.length; i++) if (i !== r && Math.abs(A[i][c]) > 1e-9) { const q = A[i][c] / A[r][c]; for (let j = c; j <= k; j++) A[i][j] -= q * A[r][j]; }
    }
    for (let i = k; i < A.length; i++) if (Math.abs(A[i][k]) > EPS) return;
    const d = set.map((_, i) => Math.round((A[i][k] / A[i][i]) * 100) / 100);
    if (d.some((x) => Math.abs(x) < EPS || Math.abs(x) > maxSize)) return;
    const fixes = set.map((c, i) => ({ who: c.who, week: c.week, from: c.from, to: Math.round((c.from + d[i]) * 100) / 100, d: d[i] }));
    if (!fixes.some((x) => support(x.who, x.week, x.to) < 0)) found.push(fixes);
  };
  const pick = (k, start, set) => { if (!k) return attempt(set); for (let i = start; i <= cols.length - k; i++) pick(k - 1, i + 1, [...set, cols[i]]); };
  for (let k = 1; k <= maxFixes && !found.length; k++) pick(k, 0, []);
  if (!found.length) return { status: "unclear", residual: b, options: 0 };
  // several equally small explanations: only accept one if the recorded XIs back it more than any other
  const score = (s) => s.filter((x) => support(x.who, x.week, x.to) > 0).length;
  found.sort((x, y) => score(y) - score(x));
  if (found.length > 1 && score(found[0]) === score(found[1])) return { status: "unclear", residual: b, options: found.length };
  return { status: "solved", fixes: found[0] };
}

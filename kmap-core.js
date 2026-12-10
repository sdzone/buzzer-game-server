/* =====================================================================
   ICTWorld K-map engine — shared by the K-map simulator and the quiz server
   Created by Supun Dulanga, 0778424667

   Minterm numbering: variables A, B, C, D; A is the most significant bit.
   A "cube" is a group written as { mask, val }:
     mask = which variables stay the same inside the group (1 = stays)
     val  = their values
   ===================================================================== */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.KMap = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const NAMES = 'ABCD';
  const GRAY = { 0: [''], 1: ['0', '1'], 2: ['00', '01', '11', '10'] };

  const popcount = (x) => { let c = 0; while (x) { c += x & 1; x >>= 1; } return c; };
  const bit = (n, i) => 1 << (n - 1 - i);          // bit of variable i (A = 0)

  /* ---------- Layouts ----------
     L1: A | B        A | BC         AB | CD     (numbers go across)
     L2: B | A        C | AB         CD | AB     (numbers go down)      */
  function layout(n, id) {
    const L1 = { 2: [[0], [1]], 3: [[0], [1, 2]], 4: [[0, 1], [2, 3]] };
    const L2 = { 2: [[1], [0]], 3: [[2], [0, 1]], 4: [[2, 3], [0, 1]] };
    const [rows, cols] = (id === 'L2' ? L2 : L1)[n];
    return { n, id: id === 'L2' ? 'L2' : 'L1', rows, cols, nr: 1 << rows.length, nc: 1 << cols.length };
  }
  function rowLabel(L, r) { return GRAY[L.rows.length][r]; }
  function colLabel(L, c) { return GRAY[L.cols.length][c]; }
  function cellMinterm(L, r, c) {
    const bits = new Array(L.n).fill(0);
    const rb = GRAY[L.rows.length][r], cb = GRAY[L.cols.length][c];
    L.rows.forEach((v, i) => { bits[v] = +rb[i]; });
    L.cols.forEach((v, i) => { bits[v] = +cb[i]; });
    return bits.reduce((m, b) => m * 2 + b, 0);
  }
  function mintermCell(L, m) {
    for (let r = 0; r < L.nr; r++) for (let c = 0; c < L.nc; c++) if (cellMinterm(L, r, c) === m) return [r, c];
    return null;
  }
  function varsLabel(list) { return list.map((v) => NAMES[v]).join(''); }

  /* ---------- Cubes ---------- */
  function cubeCells(n, cube) {
    const out = [];
    for (let m = 0; m < (1 << n); m++) if ((m & cube.mask) === cube.val) out.push(m);
    return out;
  }
  /* The cells form a valid group only if they are exactly one cube (this
     automatically covers rectangles, wrap-around and the four corners). */
  function cubeOf(n, cells) {
    const uniq = [...new Set(cells)];
    if (!uniq.length) return null;
    let mask = (1 << n) - 1;
    const first = uniq[0];
    for (const m of uniq) mask &= ~(m ^ first);
    const free = n - popcount(mask);
    if (uniq.length !== (1 << free)) return null;
    return { mask, val: first & mask };
  }
  const literals = (cube) => popcount(cube.mask);
  const cubeKey = (c) => c.mask + ':' + c.val;
  const contains = (big, small) => (big.mask & small.mask) === big.mask && (small.val & big.mask) === big.val;

  /* ---------- Prime implicants & minimal cover ---------- */
  function allCubesInside(n, set) {
    const S = new Set(set), out = [];
    for (let mask = 0; mask < (1 << n); mask++) {
      for (let val = 0; val < (1 << n); val++) {
        if ((val & ~mask) !== 0) continue;
        const cube = { mask, val };
        if (cubeCells(n, cube).every((m) => S.has(m))) out.push(cube);
      }
    }
    return out;
  }
  function primes(n, set) {
    const cubes = allCubesInside(n, set);
    return cubes.filter((c) => !cubes.some((d) => d !== c && contains(d, c) && cubeKey(d) !== cubeKey(c)));
  }
  /* Smallest number of groups, then fewest letters (branch and bound) */
  function minCover(n, set) {
    const target = [...new Set(set)];
    if (!target.length) return [];
    const P = primes(n, target);
    const covers = P.map((p) => new Set(cubeCells(n, p)));
    let best = null, bestCost = [Infinity, Infinity];
    const better = (a, b) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
    function go(chosen, uncovered) {
      const cost = [chosen.length, chosen.reduce((s, i) => s + literals(P[i]), 0)];
      if (!uncovered.length) { if (better(cost, bestCost)) { bestCost = cost; best = chosen.slice(); } return; }
      if (chosen.length + 1 > bestCost[0]) return;
      // branch on the uncovered cell with the fewest choices
      let pick = null, opts = null;
      for (const m of uncovered) {
        const o = P.map((_, i) => i).filter((i) => covers[i].has(m));
        if (!opts || o.length < opts.length) { pick = m; opts = o; }
      }
      for (const i of opts) {
        chosen.push(i);
        go(chosen, uncovered.filter((m) => !covers[i].has(m)));
        chosen.pop();
      }
    }
    go([], target);
    return best.map((i) => P[i]).sort((a, b) => literals(a) - literals(b) || b.mask - a.mask || b.val - a.val);
  }
  function cost(cubes) { return [cubes.length, cubes.reduce((s, c) => s + literals(c), 0)]; }

  /* SOP groups the 1s, POS groups the 0s */
  function targetSet(n, ones, kind) {
    const S = new Set(ones);
    const out = [];
    for (let m = 0; m < (1 << n); m++) if (kind === 'POS' ? !S.has(m) : S.has(m)) out.push(m);
    return out;
  }

  /* ---------- Checking one group against the rules ----------
     returns { ok, cube, rule, canGrow }  (rule = number of the broken rule) */
  function checkGroup(n, ones, kind, cells) {
    const T = new Set(targetSet(n, ones, kind));
    const uniq = [...new Set(cells)];
    if (!uniq.length) return { ok: false, rule: 0 };
    if (uniq.some((m) => !T.has(m))) return { ok: false, rule: 1 };
    if ((uniq.length & (uniq.length - 1)) !== 0) return { ok: false, rule: 3 };
    const cube = cubeOf(n, uniq);
    if (!cube) return { ok: false, rule: 2 };
    const canGrow = primes(n, [...T]).some((p) => contains(p, cube) && cubeKey(p) !== cubeKey(cube));
    return { ok: true, cube, canGrow };
  }

  /* ---------- Checking a full answer ----------
     cubes must already be valid groups */
  function checkAnswer(n, ones, kind, cubes) {
    const T = targetSet(n, ones, kind);
    const sets = cubes.map((c) => new Set(cubeCells(n, c)));
    const uncovered = T.filter((m) => !sets.some((s) => s.has(m)));
    const redundant = cubes.map((c, i) => i).filter((i) =>
      [...sets[i]].every((m) => sets.some((s, j) => j !== i && s.has(m))));
    const P = primes(n, T);
    const small = cubes.map((c, i) => i).filter((i) => P.some((p) => contains(p, cubes[i]) && cubeKey(p) !== cubeKey(cubes[i])));
    const best = minCover(n, T);
    const mine = cost(cubes), opt = cost(best);
    const minimal = !uncovered.length && mine[0] === opt[0] && mine[1] === opt[1];
    return { uncovered, redundant, small, tooMany: mine[0] > opt[0], minimal, best, optimalCost: opt };
  }

  /* ---------- Writing terms ----------
     SOP: 1 → A, 0 → Ā (product term)    POS: 0 → A, 1 → Ā (sum term) */
  function termParts(n, cube, kind) {
    const parts = [];
    for (let i = 0; i < n; i++) {
      const b = bit(n, i);
      if (!(cube.mask & b)) continue;
      const one = !!(cube.val & b);
      parts.push({ v: NAMES[i], bar: kind === 'POS' ? one : !one });
    }
    return parts;
  }
  const lit = (p, html) => html ? (p.bar ? `<span class="ov">${p.v}</span>` : p.v) : (p.bar ? p.v + '̄' : p.v);
  function termText(n, cube, kind, html) {
    const parts = termParts(n, cube, kind);
    if (!parts.length) return kind === 'POS' ? '0' : '1';
    if (kind === 'POS') return parts.length > 1 ? '(' + parts.map((p) => lit(p, html)).join(' + ') + ')' : lit(parts[0], html);
    return parts.map((p) => lit(p, html)).join('');
  }
  function exprText(n, cubes, kind, html) {
    if (!cubes.length) return kind === 'POS' ? '1' : '0';
    const t = cubes.map((c) => termText(n, c, kind, html));
    return kind === 'POS' ? t.join('') : t.join(' + ');
  }

  /* ---------- Random problems for practice and the challenge ---------- */
  function randomProblem(n, kind, rnd) {
    rnd = rnd || Math.random;
    for (let tries = 0; tries < 400; tries++) {
      const ones = [];
      const density = 0.3 + rnd() * 0.35;
      for (let m = 0; m < (1 << n); m++) if (rnd() < density) ones.push(m);
      const T = targetSet(n, ones, kind);
      if (T.length < 2 || T.length > (1 << n) - 2) continue;
      const best = minCover(n, T);
      const minTerms = n === 2 ? 1 : 2, maxTerms = n === 4 ? 4 : 3;
      if (best.length < minTerms || best.length > maxTerms) continue;
      return { n, kind, ones: ones.sort((a, b) => a - b) };
    }
    return { n, kind, ones: n === 4 ? [0, 2, 5, 7, 8, 10, 13, 15] : [1, 3, 6, 7] };
  }

  return {
    NAMES, GRAY, layout, rowLabel, colLabel, cellMinterm, mintermCell, varsLabel,
    cubeCells, cubeOf, literals, contains, primes, minCover, cost, targetSet,
    checkGroup, checkAnswer, termParts, termText, exprText, randomProblem, popcount,
  };
});

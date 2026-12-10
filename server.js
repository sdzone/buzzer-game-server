/* =====================================================================
   ICTWorld Quiz Buzzer — real-time server (v3)
   Created by Supun Dulanga, 0778424667

   Fair "who was first" logic:
   - The server never trusts "who reached the server first" (network
     delay differs from phone to phone).
   - Every phone measures its OWN reaction time:
        reaction = (moment the student tapped) - (moment the buzzer /
                   answer options appeared on THAT phone)
     using the phone's own clock, so network delay cancels out.
   - After the first valid tap reaches the server we wait a short window
     (to let slower phones' messages arrive) and then pick the smallest
     reaction time.
   ===================================================================== */
'use strict';

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const KMap = require('./kmap-core.js');

// ---- Settings -------------------------------------------------------
// Set ADMIN_KEY in Render → Environment. It must be the same password
// as QUIZ_PASSWORD in config.php on your website.
const ADMIN_KEY = process.env.ADMIN_KEY || 'ChangeThisPassword123';

const BUZZ_WINDOW_MS = 600;       // minimum wait after first buzz before choosing winner
const MCQ_WINDOW_MS = 800;        // minimum wait after first correct answer
const MAX_WINDOW_MS = 2000;       // never wait longer than this
const PREPARE_TIMEOUT_MS = 3000;  // max wait for phones to load a question image
const MIN_BUZZ_RT_MS = 90;        // faster than this = guessed / false start
const MIN_MCQ_RT_MS = 250;        // faster than this = did not read the options
const SUSPICIOUS_SLACK_MS = 2500; // reported time impossible by more than this → server estimate
const MAX_SELFIE_CHARS = 150000;
const MAX_TEAMS = 8;

const app = express();
app.get('/', (req, res) => res.type('text').send('ICTWorld Quiz Buzzer server v3 is live'));
app.get('/health', (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.json({ ok: true, version: 3, online: onlineCount() });
});

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  maxHttpBufferSize: 2e6,
});

// ---- Game state (kept in memory) -------------------------------------
let mode = 'teams';        // 'teams' or 'solo' (every student plays alone)
let teams = [];            // ['Red', 'Blue', ...]
let scores = {};           // { Red: 0, Blue: 10 }
const players = new Map(); // pid -> { pid, name, team, selfie, socketId, online, rtt, rtts }
let round = null;          // the current buzz / MCQ round
let roundSeq = 0;
let lastResult = null;     // last finished round (for screens that connect late)
let lastFinal = null;      // final results of the game (after "Show final results")
let played = 0;            // questions finished in this game
let challenge = null;      // the running K-map challenge (individual, timed)
let lastChallenge = null;  // results of the last challenge

const now = () => Date.now();
const byRt = (a, b) => a.rt - b.rt || a.arrivedAt - b.arrivedAt;

const solo = () => mode === 'solo';
/* the key used to lock a team (teams mode) or one student (solo mode) out of a re-opened buzzer */
function lockKey(p) { return solo() ? 'p:' + p.pid : p.team; }
function lockName(k) { return k.startsWith('p:') ? ((players.get(k.slice(2)) || {}).name || '') : k; }
/* give points to a team, or to the student in solo mode */
function award(e, n) {
  if (solo()) { const p = players.get(e.pid); if (p) p.points = (p.points || 0) + n; return true; }
  if (!Object.prototype.hasOwnProperty.call(scores, e.team)) return false;
  scores[e.team] += n;
  return true;
}
function leaders(limit) {
  return [...players.values()].filter((p) => (p.points || 0) !== 0 || (p.stats && p.stats.answered))
    .map((p) => ({ pid: p.pid, name: p.name, points: p.points || 0, correct: p.stats ? p.stats.correct : 0,
      avgRt: p.stats && p.stats.correct ? Math.round(p.stats.rtSum / p.stats.correct) : null }))
    .sort((a, b) => b.points - a.points || b.correct - a.correct || (a.avgRt || 1e9) - (b.avgRt || 1e9))
    .slice(0, limit);
}

function onlineCount() {
  let n = 0;
  for (const p of players.values()) if (p.online) n++;
  return n;
}
function staffPlayer(p) {
  return { pid: p.pid, name: p.name, team: p.team, selfie: p.selfie, online: p.online };
}
function clampInt(v, min, max, def) {
  v = parseInt(v, 10);
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : def;
}
function clampNum(v, min, max, def) {
  v = Number(v);
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : def;
}
function str(v, max) {
  return String(v == null ? '' : v).trim().slice(0, max);
}

function publicQuestion(q) {
  if (!q) return null;
  return { id: q.id, text: q.text, image: q.image, options: q.options, timeLimit: q.timeLimit, num: q.num, total: q.total };
}
function entryPublic(e, withChoice) {
  const p = players.get(e.pid);
  const o = {
    pid: e.pid,
    name: p ? p.name : e.name,
    team: e.team,
    rt: Number.isFinite(e.rt) ? Math.round(e.rt) : null,
    adjusted: !!e.adjusted,
  };
  if (withChoice) { o.choice = e.choice; o.correct = !!e.correct; }
  return o;
}
function publicRound() {
  if (!round) return null;
  return {
    id: round.id,
    type: round.type,
    phase: round.phase,
    q: round.type === 'mcq' ? publicQuestion(round.q) : null,
    readTime: round.readTime,
    winner: round.winner ? entryPublic(round.winner, round.phase === 'closed') : null,
    judged: round.judged || null,
    lockedTeams: [...round.lockedTeams].map(lockName),
  };
}
function state() {
  return { mode, gameOn: solo() || teams.length > 0, teams, scores, leaders: solo() ? leaders(10) : null, round: publicRound(), online: onlineCount(), lastResult, final: lastFinal, played,
    challenge: challenge ? { id: challenge.id, count: challenge.problems.length, remainingMs: Math.max(0, challenge.endAt - now()) } : null,
    challengeEnd: !challenge && lastChallenge ? lastChallenge : null };
}
function broadcastState() { io.emit('state', state()); }

function socketOf(pid) {
  const p = players.get(pid);
  return p && p.socketId ? io.sockets.sockets.get(p.socketId) : null;
}
function emitToPids(pids, ev, data) {
  for (const pid of pids) { const s = socketOf(pid); if (s) s.emit(ev, data); }
}
function waitReason(p) {
  if (!solo() && teams.length && !teams.includes(p.team)) return 'team';
  if (round && round.lockedTeams.has(lockKey(p))) return 'locked';
  return 'late';
}
function emitToNonEligible() {
  for (const p of players.values()) {
    if (!p.online || round.eligible.has(p.pid)) continue;
    const s = socketOf(p.pid);
    if (s) s.emit('round-wait', { id: round.id, reason: waitReason(p) });
  }
}
function eligiblePids(excludeTeams) {
  const s = new Set();
  for (const p of players.values()) {
    if (!p.online) continue;
    if (!solo() && teams.length && !teams.includes(p.team)) continue;
    if (excludeTeams && excludeTeams.has(lockKey(p))) continue;
    s.add(p.pid);
  }
  return s;
}

function normSettings(st) {
  st = st || {};
  return {
    points: clampInt(st.points, 1, 1000, 10),
    penalty: clampInt(st.penalty, 0, 1000, 5),
    bonus: clampInt(st.bonus, 0, 1000, 5),
    scoring: 'fastest', // only the fastest correct answer earns points
    readTime: clampNum(st.readTime, 0, 30, 3),
  };
}
function normQuestion(q) {
  if (!q || typeof q !== 'object') return null;
  const options = Array.isArray(q.options) ? q.options.map((o) => str(o, 400)).filter((o) => o.length) : [];
  if (options.length < 2 || options.length > 6) return null;
  const correct = parseInt(q.correct, 10);
  if (!(correct >= 0 && correct < options.length)) return null;
  const image = str(q.image, 600);
  return {
    id: str(q.id, 64) || String(now()),
    text: str(q.text, 3000),
    image: /^(https?:)?\/\//i.test(image) || image.startsWith('/') ? image : '',
    options,
    correct,
    timeLimit: clampInt(q.timeLimit, 5, 300, 20),
    explanation: str(q.explanation, 2000),
    num: clampInt(q.num, 0, 999, 0),
    total: clampInt(q.total, 0, 999, 0),
  };
}

function baseRound(type, st) {
  const s = normSettings(st);
  return {
    id: ++roundSeq,
    type,
    ...s,
    readTime: type === 'mcq' ? s.readTime : 0,
    phase: '',
    q: null,
    eligible: new Set(),
    ready: new Set(),
    entries: new Map(),
    falseStarts: new Set(),
    lockedTeams: new Set(),
    winner: null,
    judged: null,
    goAt: 0,
    timers: {},
  };
}
function clearTimers(r) {
  if (!r) return;
  for (const k of Object.keys(r.timers)) { clearTimeout(r.timers[k]); r.timers[k] = null; }
}
function endRound() {
  clearTimers(round);
  round = null;
}

function progress(forAdmin) {
  if (!round) return null;
  const o = {
    id: round.id,
    type: round.type,
    phase: round.phase,
    eligible: round.eligible.size,
    ready: round.ready.size,
    answered: round.entries.size,
    falseStarts: round.falseStarts.size,
  };
  if (forAdmin && round.type === 'mcq') {
    o.counts = round.q.options.map((_, i) => [...round.entries.values()].filter((e) => e.choice === i).length);
  }
  if (forAdmin) {
    o.falseStartNames = [...round.falseStarts].map((pid) => (players.get(pid) || {}).name).filter(Boolean);
  }
  return o;
}
function sendProgress() {
  io.to('admins').emit('progress', progress(true));
  io.to('screens').emit('progress', progress(false));
}
/* How long to wait after the first tap arrives: long enough for the
   slowest connected phone's tap to arrive too (its round-trip time). */
function collectWindow(base) {
  let maxRtt = 0;
  for (const pid of round.eligible) {
    const p = players.get(pid);
    if (p && p.online) maxRtt = Math.max(maxRtt, p.rtt || 0);
  }
  return Math.min(MAX_WINDOW_MS, Math.max(base, maxRtt + 200));
}
function allResponded() {
  if (!round || round.eligible.size === 0) return false;
  for (const pid of round.eligible) {
    const p = players.get(pid);
    if (p && p.online && !round.entries.has(pid) && !round.falseStarts.has(pid)) return false;
  }
  return round.entries.size > 0;
}

/* Build an entry from the reaction time the phone reported.
   elapsed = time the server has seen pass since the buzzer/options opened.
   A reaction time can never be longer than elapsed; if it is impossibly
   short (by more than the slack) we replace it with a server estimate. */
function makeEntry(p, rtRaw, elapsed, minRt, extra) {
  let rt = Number(rtRaw);
  let adjusted = false;
  if (!Number.isFinite(rt) || rt < 0) { rt = Math.max(0, elapsed - p.rtt); adjusted = true; }
  if (rt > elapsed + 50) { rt = Math.max(0, elapsed - p.rtt / 2); adjusted = true; }
  if (rt < elapsed - p.rtt - SUSPICIOUS_SLACK_MS) { rt = Math.max(0, elapsed - p.rtt); adjusted = true; }
  const e = { pid: p.pid, name: p.name, team: p.team, rt, arrivedAt: now(), adjusted, ...(extra || {}) };
  if (rt < minRt) e.invalid = true;
  return e;
}

// ---- Player statistics & final results -------------------------------
function freshStats() { return { answered: 0, correct: 0, wins: 0, rtSum: 0 }; }
function stat(pid) {
  const p = players.get(pid);
  if (!p) return null;
  if (!p.stats) p.stats = freshStats();
  return p.stats;
}
function playerRanking() {
  return [...players.values()]
    .filter((p) => p.stats && p.stats.answered > 0)
    .map((p) => ({
      pid: p.pid, name: p.name, team: p.team,
      correct: p.stats.correct, answered: p.stats.answered, wins: p.stats.wins,
      avgRt: p.stats.correct ? Math.round(p.stats.rtSum / p.stats.correct) : null,
    }))
    .sort((a, b) => b.correct - a.correct || b.wins - a.wins || (a.avgRt || 1e9) - (b.avgRt || 1e9));
}
function showFinal() {
  endRound();
  const teamRank = teams.map((t) => ({ team: t, score: scores[t] || 0 })).sort((a, b) => b.score - a.score);
  let place = 0, prev = null;
  teamRank.forEach((t, i) => { if (t.score !== prev) { place = i + 1; prev = t.score; } t.place = place; });
  const ranking = playerRanking();
  const soloRank = solo() ? leaders(1000) : null;
  // ties are already broken by correct answers, then by average time
  if (soloRank) soloRank.forEach((x, i) => { x.place = i + 1; });
  lastFinal = solo() ? { mode, teams: [], players: soloRank.slice(0, 10), top: soloRank.slice(0, 10), count: soloRank.length, played }
    : { mode, teams: teamRank, top: ranking.slice(0, 5), played };
  io.emit('final', lastFinal);
  for (const p of players.values()) {
    const s = socketOf(p.pid);
    if (!s) continue;
    const st = p.stats || freshStats();
    const tr = teamRank.find((t) => t.team === p.team);
    const idx = ranking.findIndex((r) => r.pid === p.pid);
    const me = soloRank ? soloRank.find((r) => r.pid === p.pid) : null;
    s.emit('your-final', {
      mode, points: p.points || 0, soloPlace: me ? me.place : null, soloCount: soloRank ? soloRank.length : 0,
      team: p.team, teamPlace: tr ? tr.place : null, teamScore: tr ? tr.score : null, teamsCount: teamRank.length,
      correct: st.correct, answered: st.answered, wins: st.wins,
      avgRt: st.correct ? Math.round(st.rtSum / st.correct) : null,
      place: idx >= 0 ? idx + 1 : null, players: ranking.length, played,
    });
  }
  broadcastState();
}

// ---- K-map challenge (each student alone, against the clock) -----------
let chSeq = 0, boardTimer = null;
function publicProblems(c) { return c.problems.map((p) => ({ n: p.n, kind: p.kind, layout: p.layout, ones: p.ones })); }
function chRanking(c) {
  return [...c.results.entries()]
    .map(([pid, r]) => { const p = players.get(pid) || {}; return { pid, name: p.name || r.name, team: p.team || '', score: r.score, answered: r.answered, time: r.lastAt }; })
    .sort((a, b) => b.score - a.score || a.time - b.time || b.answered - a.answered);
}
function sendBoard() {
  if (boardTimer || !challenge) return;
  boardTimer = setTimeout(() => {
    boardTimer = null;
    if (!challenge) return;
    const rk = chRanking(challenge);
    io.to('staff').emit('ch-board', { id: challenge.id, top: rk.slice(0, 10), players: rk.length, online: onlineCount() });
  }, 300);
}
function challengePayload(c, pid) {
  const r = pid && c.results.get(pid);
  return { id: c.id, problems: publicProblems(c), durationMs: c.endAt - c.startAt, remainingMs: Math.max(0, c.endAt - now()),
    mine: r ? { score: r.score, done: r.done } : { score: 0, done: {} } };
}
function startChallenge(o) {
  endRound();
  if (challenge) endChallenge();
  lastFinal = null; lastChallenge = null;
  o = o || {};
  const minutes = clampNum(o.minutes, 1, 60, 10), count = clampInt(o.count, 1, 40, 12);
  const problems = [];
  for (let i = 0; i < count; i++) {
    const n = o.vars === '3' ? 3 : o.vars === '4' ? 4 : (i % 2 ? 4 : 3);
    const kind = o.kind === 'SOP' ? 'SOP' : o.kind === 'POS' ? 'POS' : (Math.floor(i / 2) % 2 ? 'POS' : 'SOP');
    const p = KMap.randomProblem(n, kind);
    p.layout = Math.random() < 0.5 ? 'L1' : 'L2';
    problems.push(p);
  }
  challenge = { id: ++chSeq, problems, startAt: now(), endAt: now() + minutes * 60000, results: new Map() };
  challenge.timer = setTimeout(endChallenge, minutes * 60000 + 1500);
  for (const p of players.values()) { const s = socketOf(p.pid); if (s) s.emit('challenge', challengePayload(challenge, p.pid)); }
  io.to('staff').emit('challenge', challengePayload(challenge));
  broadcastState();
  sendBoard();
}
function endChallenge() {
  if (!challenge) return;
  const c = challenge;
  clearTimeout(c.timer);
  challenge = null;
  const rk = chRanking(c);
  lastChallenge = { id: c.id, top: rk.slice(0, 10), players: rk.length, count: c.problems.length };
  io.emit('challenge-end', lastChallenge);
  rk.forEach((r, i) => { const s = socketOf(r.pid); if (s) s.emit('ch-your', { id: c.id, rank: i + 1, of: rk.length, score: r.score, answered: r.answered, count: c.problems.length }); });
  broadcastState();
}
/* Grade one answer: the loops must be real loops of 1s (SOP) or 0s (POS), cover them all, and be the simplest */
function gradeAnswer(p, groups) {
  const target = new Set(KMap.targetSet(p.n, p.ones, p.kind));
  const best = KMap.minCover(p.n, [...target]);
  const bestInfo = { expr: KMap.exprText(p.n, best, p.kind, false), groups: best.map((c) => KMap.cubeCells(p.n, c)) };
  if (!Array.isArray(groups) || !groups.length || groups.length > 16) return Object.assign({ correct: false, reason: 'empty' }, bestInfo);
  const cubes = [];
  for (const g of groups) {
    const cells = (Array.isArray(g) ? g : []).map((x) => parseInt(x, 10)).filter((x) => x >= 0 && x < (1 << p.n));
    const r = KMap.checkGroup(p.n, p.ones, p.kind, cells);
    if (!r.ok) return Object.assign({ correct: false, reason: 'bad-group', rule: r.rule }, bestInfo);
    cubes.push(r.cube);
  }
  const a = KMap.checkAnswer(p.n, p.ones, p.kind, cubes);
  if (a.uncovered.length) return Object.assign({ correct: false, reason: 'uncovered', expr: KMap.exprText(p.n, cubes, p.kind, false) }, bestInfo, { mine: KMap.exprText(p.n, cubes, p.kind, false) });
  if (!a.minimal) return Object.assign({ correct: false, reason: 'not-simplest' }, bestInfo, { mine: KMap.exprText(p.n, cubes, p.kind, false) });
  return Object.assign({ correct: true }, bestInfo, { mine: KMap.exprText(p.n, cubes, p.kind, false) });
}

// ---- Round flow ------------------------------------------------------
function startMcq(qRaw, st) {
  const q = normQuestion(qRaw);
  if (!q) return { ok: false, error: 'Invalid question' };
  endRound();
  if (challenge) endChallenge();
  lastFinal = null;
  round = baseRound('mcq', st);
  round.q = q;
  round.eligible = eligiblePids();
  round.phase = 'preparing';
  const id = round.id;
  const msg = { id, type: 'mcq', q: publicQuestion(q), readTime: round.readTime };
  emitToPids(round.eligible, 'prepare', msg);
  io.to('staff').emit('prepare', msg);
  emitToNonEligible();
  round.timers.prep = setTimeout(() => go(id), PREPARE_TIMEOUT_MS);
  broadcastState();
  sendProgress();
  if (round.eligible.size === 0) go(id);
  return { ok: true, id };
}

function startBuzz(st, reopen) {
  const locked = new Set();
  if (reopen && round && round.type === 'buzz') {
    round.lockedTeams.forEach((t) => locked.add(t));
    if (round.winner) { const wp = players.get(round.winner.pid); locked.add(wp ? lockKey(wp) : round.winner.team); }
  }
  endRound();
  if (challenge) endChallenge();
  lastFinal = null;
  round = baseRound('buzz', st);
  round.lockedTeams = locked;
  round.eligible = eligiblePids(locked);
  round.phase = 'armed';
  const id = round.id;
  const msg = { id, type: 'buzz', lockedTeams: [...locked].map(lockName) };
  emitToPids(round.eligible, 'arm', msg);
  io.to('staff').emit('arm', msg);
  emitToNonEligible();
  // "Ready... set... GO" — a random delay stops students tapping early
  round.timers.arm = setTimeout(() => go(id), 700 + Math.random() * 1100);
  broadcastState();
  sendProgress();
  return { ok: true, id };
}

function go(id) {
  if (!round || round.id !== id) return;
  if (round.type === 'mcq' && round.phase !== 'preparing') return;
  if (round.type === 'buzz' && round.phase !== 'armed') return;
  clearTimeout(round.timers.prep);
  clearTimeout(round.timers.arm);
  round.phase = 'open';
  round.goAt = now();
  const msg = {
    id,
    type: round.type,
    readTime: round.readTime,
    timeLimit: round.type === 'mcq' ? round.q.timeLimit : 0,
  };
  emitToPids(round.eligible, 'go', msg);
  io.to('staff').emit('go', msg);
  if (round.type === 'mcq') {
    round.timers.end = setTimeout(() => closeMcq(id), (round.readTime + round.q.timeLimit) * 1000 + 2000);
  }
  broadcastState();
  sendProgress();
}

function decideBuzz(id) {
  if (!round || round.id !== id || round.type !== 'buzz' || round.phase !== 'open') return;
  clearTimeout(round.timers.window);
  const arr = [...round.entries.values()].filter((e) => !e.invalid).sort(byRt);
  if (!arr.length) return;
  round.winner = arr[0];
  round.phase = 'judging';
  io.emit('winner', {
    id,
    type: 'buzz',
    winner: entryPublic(arr[0]),
    ranking: arr.slice(0, 5).map((e) => entryPublic(e)),
  });
  broadcastState();
  sendProgress();
}

function judge(result) {
  if (!round || round.type !== 'buzz' || round.phase !== 'judging' || !round.winner) return;
  const team = round.winner.team;
  const delta = result === 'correct' ? round.points : -round.penalty;
  award(round.winner, delta);
  const wp = players.get(round.winner.pid);
  if (result !== 'correct') round.lockedTeams.add(wp ? lockKey(wp) : team);
  const ws = stat(round.winner.pid);
  if (ws) { ws.answered++; if (result === 'correct') { ws.correct++; ws.wins++; ws.rtSum += round.winner.rt; } }
  if (result === 'correct') played++;
  round.phase = 'closed';
  round.judged = result;
  const payload = { id: round.id, type: 'buzz', mode, result, winner: entryPublic(round.winner), team, delta,
    points: solo() && wp ? wp.points || 0 : null };
  lastResult = payload;
  io.emit('judged', payload);
  broadcastState();
}

function decideMcq(id) {
  if (!round || round.id !== id || round.type !== 'mcq' || round.winner) return;
  clearTimeout(round.timers.window);
  round.timers.window = null;
  const arr = [...round.entries.values()].filter((e) => e.correct && !e.invalid).sort(byRt);
  if (!arr.length) return;
  round.winner = arr[0];
  if (round.scoring === 'fastest') award(round.winner, round.points);
  // The choice is NOT sent here, so the correct answer is not leaked early
  io.emit('winner', { id, type: 'mcq', winner: entryPublic(round.winner) });
  broadcastState();
}

function closeMcq(id) {
  if (!round || round.id !== id || round.type !== 'mcq' || round.phase === 'closed') return;
  if (round.phase === 'preparing') go(id);
  if (!round.winner) decideMcq(id);
  clearTimers(round);
  round.phase = 'closed';

  const entries = [...round.entries.values()];
  const counts = round.q.options.map((_, i) => entries.filter((e) => e.choice === i).length);
  const correctSorted = entries.filter((e) => e.correct && !e.invalid).sort(byRt);
  correctSorted.forEach((e, i) => { e.rank = i + 1; });
  for (const e of entries) {
    const s = stat(e.pid);
    if (!s) continue;
    s.answered++;
    if (e.correct && !e.invalid) { s.correct++; s.rtSum += e.rt; }
  }
  if (round.winner) { const s = stat(round.winner.pid); if (s) s.wins++; }
  played++;

  const teamGain = {}, gain = {}; // gain: points per student (solo mode)
  const note = (e, n) => {
    if (solo()) gain[e.pid] = (gain[e.pid] || 0) + n;
    else teamGain[e.team] = (teamGain[e.team] || 0) + n;
  };
  const add = (e, n) => { if (award(e, n)) note(e, n); };
  if (round.scoring === 'all') {
    correctSorted.forEach((e) => add(e, round.points));
    if (round.winner && round.bonus) add(round.winner, round.bonus);
  } else if (round.winner) {
    note(round.winner, round.points); // already added in decideMcq
  }

  const result = {
    id,
    type: 'mcq',
    q: publicQuestion(round.q),
    correct: round.q.correct,
    explanation: round.q.explanation,
    counts,
    total: round.eligible.size,
    answered: entries.length,
    ranking: correctSorted.slice(0, 10).map((e) => entryPublic(e, true)),
    // everyone who answered correctly, fastest first (the screen shows their photos)
    correctAll: correctSorted.slice(0, 80).map((e) => ({ pid: e.pid, name: (players.get(e.pid) || {}).name || e.name, rt: Number.isFinite(e.rt) ? Math.round(e.rt) : null })),
    mode,
    gains: Object.entries(gain).map(([pid, n]) => ({ pid, name: (players.get(pid) || {}).name || '', n, points: (players.get(pid) || {}).points || 0 })),
    winner: round.winner ? entryPublic(round.winner, true) : null,
    teamGain,
    scoring: round.scoring,
  };
  lastResult = result;
  io.emit('round-result', result);

  for (const pid of round.eligible) {
    const e = round.entries.get(pid);
    const s = socketOf(pid);
    if (!s) continue;
    s.emit('your-result', {
      id,
      answered: !!e,
      choice: e ? e.choice : null,
      correct: !!(e && e.correct && !e.invalid),
      invalid: !!(e && e.invalid),
      rt: e && Number.isFinite(e.rt) ? Math.round(e.rt) : null,
      rank: (e && e.rank) || null,
      correctIndex: round.q.correct,
      mode,
      gain: solo() ? gain[pid] || 0 : null,
      points: solo() ? (players.get(pid) || {}).points || 0 : null,
    });
  }
  broadcastState();
  sendProgress();
}

// ---- Measure each phone's round-trip time every few seconds ----------
setInterval(() => {
  for (const p of players.values()) {
    if (!p.online) continue;
    const s = socketOf(p.pid);
    if (!s) continue;
    const t = now();
    s.timeout(4000).emit('pg', t, (err) => {
      if (err) return;
      p.rtts.push(now() - t);
      if (p.rtts.length > 5) p.rtts.shift();
      const sorted = [...p.rtts].sort((a, b) => a - b);
      p.rtt = sorted[Math.floor(sorted.length / 2)];
    });
  }
}, 4000);

// ---- Connections -----------------------------------------------------
io.on('connection', (socket) => {
  socket.emit('state', state());

  // ===== Students =====
  socket.on('join', (data, ack) => {
    if (!data || typeof data.pid !== 'string' || !data.pid) return;
    const pid = data.pid.slice(0, 64);
    const selfie = typeof data.selfie === 'string' && data.selfie.startsWith('data:image/') &&
      data.selfie.length < MAX_SELFIE_CHARS ? data.selfie : '';
    const old = players.get(pid);
    const p = old || { pid, rtt: 200, rtts: [] };
    p.name = str(data.name, 40) || 'Student';
    p.selfie = selfie || p.selfie || '';
    const wanted = str(data.team, 30);
    p.team = teams.includes(wanted) ? wanted : (old && teams.includes(old.team) ? old.team : '');
    p.socketId = socket.id;
    p.online = true;
    players.set(pid, p);
    socket.data.pid = pid;
    socket.join('players');
    io.to('staff').emit('player', staffPlayer(p));

    // A page that reloaded in the middle of a round lost its timer: it waits for the next one.
    let eligible = false;
    if (round && round.phase !== 'closed') {
      if (round.eligible.has(pid) && data.curRound === round.id) {
        eligible = true;
      } else {
        round.eligible.delete(pid);
        socket.emit('round-wait', { id: round.id, reason: waitReason(p) });
      }
    }
    if (typeof ack === 'function') ack({ ok: true, team: p.team, points: p.points || 0, state: state(), eligible });
    if (challenge) socket.emit('challenge', challengePayload(challenge, pid));
  });

  socket.on('set-team', (team, ack) => {
    const p = players.get(socket.data.pid);
    if (!p) return;
    team = str(team, 30);
    const busy = round && round.phase !== 'closed' && round.eligible.has(p.pid);
    if (!busy && !solo() && (teams.includes(team) || teams.length === 0)) {
      p.team = team;
      io.to('staff').emit('player', staffPlayer(p));
    }
    if (typeof ack === 'function') ack({ ok: !busy, team: p.team });
  });

  socket.on('ready', (d) => {
    if (!round || !d || round.id !== d.id || round.phase !== 'preparing') return;
    const pid = socket.data.pid;
    if (!round.eligible.has(pid)) return;
    round.ready.add(pid);
    sendProgress();
    let all = true;
    for (const x of round.eligible) {
      const p = players.get(x);
      if (p && p.online && !round.ready.has(x)) { all = false; break; }
    }
    if (all) go(round.id);
  });

  socket.on('false-start', (d) => {
    if (!round || !d || round.id !== d.id || round.type !== 'buzz') return;
    const pid = socket.data.pid;
    if (!round.eligible.has(pid) || round.entries.has(pid)) return;
    round.falseStarts.add(pid);
    sendProgress();
  });

  socket.on('buzz', (d, ack) => {
    const reply = (o) => { if (typeof ack === 'function') ack(o); };
    if (!round || !d || round.id !== d.id || round.type !== 'buzz' || round.phase !== 'open') return reply({ ok: false, reason: 'closed' });
    const p = players.get(socket.data.pid);
    if (!p || !round.eligible.has(p.pid) || round.falseStarts.has(p.pid) || round.entries.has(p.pid)) return reply({ ok: false, reason: 'locked' });
    const e = makeEntry(p, d.rt, now() - round.goAt, MIN_BUZZ_RT_MS);
    if (e.invalid) { round.falseStarts.add(p.pid); sendProgress(); return reply({ ok: false, reason: 'too-fast' }); }
    round.entries.set(p.pid, e);
    reply({ ok: true, rt: Math.round(e.rt) });
    if (!round.timers.window) {
      const id = round.id;
      round.timers.window = setTimeout(() => decideBuzz(id), collectWindow(BUZZ_WINDOW_MS));
    }
    sendProgress();
    if (allResponded()) decideBuzz(round.id);
  });

  socket.on('answer', (d, ack) => {
    const reply = (o) => { if (typeof ack === 'function') ack(o); };
    if (!round || !d || round.id !== d.id || round.type !== 'mcq' || round.phase !== 'open') return reply({ ok: false, reason: 'closed' });
    const p = players.get(socket.data.pid);
    if (!p || !round.eligible.has(p.pid)) return reply({ ok: false, reason: 'not-eligible' });
    if (round.entries.has(p.pid)) return reply({ ok: false, reason: 'dup' });
    const choice = parseInt(d.choice, 10);
    if (!(choice >= 0 && choice < round.q.options.length)) return reply({ ok: false, reason: 'bad' });
    const elapsed = now() - round.goAt - round.readTime * 1000;
    if (elapsed < -500) return reply({ ok: false, reason: 'early' });
    const correct = choice === round.q.correct;
    const e = makeEntry(p, d.rt, Math.max(0, elapsed), MIN_MCQ_RT_MS, { choice, correct });
    round.entries.set(p.pid, e);
    reply({ ok: true, invalid: !!e.invalid });
    if (correct && !e.invalid && !round.winner && !round.timers.window) {
      const id = round.id;
      round.timers.window = setTimeout(() => decideMcq(id), collectWindow(MCQ_WINDOW_MS));
    }
    sendProgress();
    if (allResponded()) closeMcq(round.id);
  });

  socket.on('pg', (t, cb) => { if (typeof cb === 'function') cb(); });

  socket.on('ch-answer', (d, ack) => {
    const reply = (o) => { if (typeof ack === 'function') ack(o); };
    const p = players.get(socket.data.pid);
    if (!p || !challenge || !d || d.id !== challenge.id) return reply({ ok: false, reason: 'over' });
    if (now() > challenge.endAt + 3000) return reply({ ok: false, reason: 'over' });
    const idx = parseInt(d.idx, 10);
    const prob = challenge.problems[idx];
    if (!prob) return reply({ ok: false, reason: 'bad' });
    let r = challenge.results.get(p.pid);
    if (!r) { r = { name: p.name, score: 0, answered: 0, lastAt: 0, done: {} }; challenge.results.set(p.pid, r); }
    if (r.done[idx] != null) return reply({ ok: false, reason: 'dup' });
    const g = gradeAnswer(prob, d.groups);
    r.done[idx] = g.correct ? 1 : 0;
    r.answered++;
    if (g.correct) { r.score++; r.lastAt = now() - challenge.startAt; }
    reply(Object.assign({ ok: true, score: r.score }, g));
    sendBoard();
  });

  // ===== Projector screen =====
  socket.on('screen-hello', () => {
    socket.join('staff');
    socket.join('screens');
    socket.emit('players', [...players.values()].map(staffPlayer));
    socket.emit('state', state());
    socket.emit('progress', progress(false));
    if (challenge) { socket.emit('challenge', challengePayload(challenge)); sendBoard(); }
  });

  // ===== Teacher (admin) =====
  socket.on('admin-auth', (key, ack) => {
    const ok = typeof key === 'string' && key === ADMIN_KEY;
    if (ok) {
      socket.data.admin = true;
      socket.join('staff');
      socket.join('admins');
      socket.emit('players', [...players.values()].map(staffPlayer));
      socket.emit('state', state());
      socket.emit('progress', progress(true));
      if (round && round.q) socket.emit('admin-question', { id: round.id, q: round.q });
      if (challenge) { socket.emit('challenge', challengePayload(challenge)); sendBoard(); }
    }
    if (typeof ack === 'function') ack({ ok });
  });

  const admin = (fn) => (...args) => {
    if (!socket.data.admin) return;
    try { fn(...args); } catch (err) { console.error(err); }
  };

  socket.on('start-game', admin((list, ack) => {
    // list: ['Red','Blue'] for a team game, or { mode: 'solo' } for every student alone
    const wantSolo = !!(list && !Array.isArray(list) && list.mode === 'solo');
    if (list && !Array.isArray(list) && Array.isArray(list.teams)) list = list.teams;
    if (wantSolo) {
      endRound();
      mode = 'solo'; teams = []; scores = {};
      lastResult = null; lastFinal = null; played = 0;
      for (const p of players.values()) { p.team = ''; p.points = 0; p.stats = freshStats(); const s = socketOf(p.pid); if (s) s.emit('team-set', ''); }
      io.emit('idle');
      io.to('staff').emit('players', [...players.values()].map(staffPlayer));
      broadcastState();
      return typeof ack === 'function' && ack({ ok: true });
    }
    const names = [];
    (Array.isArray(list) ? list : []).forEach((n) => {
      n = str(n, 30);
      if (n && !names.includes(n) && names.length < MAX_TEAMS) names.push(n);
    });
    if (names.length < 1) return typeof ack === 'function' && ack({ ok: false });
    endRound();
    mode = 'teams';
    teams = names;
    scores = {};
    teams.forEach((t) => { scores[t] = 0; });
    lastResult = null;
    lastFinal = null;
    played = 0;
    for (const p of players.values()) {
      if (!teams.includes(p.team)) p.team = '';
      p.points = 0;
      p.stats = freshStats();
    }
    io.emit('idle');
    io.to('staff').emit('players', [...players.values()].map(staffPlayer));
    broadcastState();
    if (typeof ack === 'function') ack({ ok: true });
  }));

  // If the server restarted, the teacher's browser restores teams + scores
  socket.on('restore', admin((d) => {
    if (solo() || teams.length || !d || !Array.isArray(d.teams)) return;
    teams = d.teams.map((t) => str(t, 30)).filter(Boolean).slice(0, MAX_TEAMS);
    scores = {};
    teams.forEach((t) => { scores[t] = clampInt(d.scores && d.scores[t], -100000, 100000, 0); });
    broadcastState();
  }));

  socket.on('show-question', admin((d, ack) => {
    const r = startMcq(d && d.q, d && d.settings);
    if (r.ok) io.to('admins').emit('admin-question', { id: round.id, q: round.q });
    if (typeof ack === 'function') ack(r);
  }));
  socket.on('close-question', admin(() => { if (round && round.type === 'mcq') closeMcq(round.id); }));
  socket.on('open-buzzer', admin((d, ack) => {
    const r = startBuzz(d && d.settings, !!(d && d.reopen));
    if (typeof ack === 'function') ack(r);
  }));
  socket.on('judge', admin((result) => judge(result === 'correct' ? 'correct' : 'wrong')));
  socket.on('show-final', admin(() => showFinal()));
  socket.on('start-challenge', admin((o, ack) => { startChallenge(o); if (typeof ack === 'function') ack({ ok: true }); }));
  socket.on('stop-challenge', admin(() => endChallenge()));
  socket.on('clear-round', admin(() => {
    endRound();
    lastFinal = null;
    lastChallenge = null;
    io.emit('idle');
    broadcastState();
  }));
  socket.on('adjust-score', admin((d) => {
    if (!d || !Object.prototype.hasOwnProperty.call(scores, d.team)) return;
    scores[d.team] += clampInt(d.delta, -1000, 1000, 0);
    broadcastState();
  }));
  socket.on('set-player-team', admin((d) => {
    const p = d && players.get(d.pid);
    if (!p) return;
    const team = str(d.team, 30);
    if (solo() || (team && !teams.includes(team))) return;
    p.team = team;
    const s = socketOf(p.pid);
    if (s) s.emit('team-set', team);
    io.to('staff').emit('player', staffPlayer(p));
  }));
  socket.on('remove-player', admin((pid) => {
    const p = players.get(pid);
    if (!p) return;
    const s = socketOf(pid);
    if (s) s.emit('removed');
    players.delete(pid);
    if (round) round.eligible.delete(pid);
    io.to('staff').emit('player-removed', pid);
    broadcastState();
  }));

  socket.on('disconnect', () => {
    const pid = socket.data.pid;
    const p = pid && players.get(pid);
    if (!p || p.socketId !== socket.id) return;
    p.online = false;
    io.to('staff').emit('player', staffPlayer(p));
    if (round && round.phase === 'open' && allResponded()) {
      if (round.type === 'mcq') closeMcq(round.id); else decideBuzz(round.id);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`ICTWorld Quiz Buzzer server running on port ${PORT}`);
  if (!process.env.ADMIN_KEY) console.warn('WARNING: ADMIN_KEY is not set — using the default password. Set it in Render → Environment.');
});

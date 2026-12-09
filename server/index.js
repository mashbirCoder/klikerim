/* קליקרים — server: static files, quiz REST API, and the live game over WebSocket.
   The game state machine (Room) is the server-side twin of the demo's HostEngine: the server owns the clock,
   validates who may run a room, and keeps the correct answer and the vote split hidden until reveal. */
'use strict';
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');
const db = require('./db');

const PORT = process.env.PORT || 10000;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const DEFAULT_SECONDS = 20;
const BOT_NAMES = ['נועה', 'איתי', 'מאיה', 'יובל', 'תמר', 'עומר', 'שירה', 'דניאל', 'ליאור', 'הילה', 'אורי', 'רוני', 'עדי', 'אלון', 'יעל', 'נדב', 'מיכל', 'גיא', 'רותם', 'אביב', 'שני', 'עידו', 'טל', 'ניר'];
const uid = () => crypto.randomBytes(8).toString('hex');
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));

/* ---------- quiz validation & snapshot ---------- */
function cleanQuiz(input) {
  const q = input && typeof input === 'object' ? input : {};
  const questions = Array.isArray(q.questions) ? q.questions.slice(0, 100).map(x => ({
    id: String(x.id || uid()).slice(0, 40),
    text: String(x.text || '').slice(0, 500),
    options: (Array.isArray(x.options) ? x.options : []).slice(0, 4).map(o => ({ text: String((o && o.text) || '').slice(0, 200) })),
    correct: Number.isInteger(x.correct) ? x.correct : null,
    seconds: clamp(Number(x.seconds) || DEFAULT_SECONDS, 5, 300),
    image: typeof x.image === 'string' && x.image.startsWith('data:image/') && x.image.length < 1_500_000 ? x.image : null,
    explanation: String(x.explanation || '').slice(0, 1000),
  })) : [];
  while (questions.length && questions[0].options.length < 2) questions[0].options.push({ text: '' });
  return { id: String(q.id || uid()).slice(0, 40), name: String(q.name || '').slice(0, 120), questions, sample: !!q.sample, createdAt: Number(q.createdAt) || Date.now(), updatedAt: Date.now() };
}
function questionIssues(q) {
  const issues = [];
  if (!q.text.trim()) issues.push('חסר נוסח שאלה');
  if (q.options.filter(o => o.text.trim()).length < 2) issues.push('נדרשות לפחות שתי תשובות מלאות');
  if (q.correct == null || !q.options[q.correct] || !q.options[q.correct].text.trim()) issues.push('לא סומנה תשובה נכונה');
  return issues;
}
function snapshotQuiz(quiz) {
  return quiz.questions.map(q => {
    const idx = q.options.map((o, i) => o.text.trim() ? i : -1).filter(i => i >= 0);
    return { text: q.text.trim(), options: idx.map(i => q.options[i].text.trim()), correct: idx.indexOf(q.correct), seconds: q.seconds, image: q.image, explanation: (q.explanation || '').trim() };
  });
}
function rankList(room) {
  const rows = Object.entries(room.participants).map(([pid, p]) => ({ pid, name: p.name, score: room.scores[pid] || 0 }));
  rows.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'he'));
  rows.forEach(r => { r.rank = 1 + rows.filter(o => o.score > r.score).length; });
  return rows;
}

/* ---------- live rooms ---------- */
const rooms = new Map(); // code -> Room
class Room {
  constructor(data) { this.r = data; this.sockets = new Set(); this.botQueue = []; this.saveTimer = null; }
  get code() { return this.r.code; }
  publicState() {
    const r = this.r; const q = r.questions[r.qIndex]; const a = r.answers[r.qIndex] || {};
    const revealed = r.qIndex >= 0 && r.revealedUpTo >= r.qIndex;
    return {
      code: r.code, quizName: r.quizName, phase: r.phase, total: r.questions.length, qIndex: r.qIndex, openedAt: r.openedAt, closesAt: r.closesAt, serverNow: Date.now(),
      participants: Object.entries(r.participants).map(([pid, p]) => ({ pid, name: p.name })),
      answeredCount: Object.keys(a).length,
      question: q ? { index: r.qIndex, text: q.text, options: q.options, seconds: q.seconds, image: q.image } : null,
      reveal: revealed ? { correct: q.correct, counts: q.options.map((_, i) => Object.values(a).filter(v => v === i).length), explanation: q.explanation } : null,
      leaderboard: r.revealedUpTo >= 0 ? rankList(r) : [],
    };
  }
  hostView() { const { hostToken, ...rest } = this.r; return rest; }
  send(ws, msg) { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); }
  publish() {
    const state = this.publicState(); const hostRoom = this.hostView();
    for (const ws of this.sockets) {
      if (ws.readyState !== 1) { this.sockets.delete(ws); continue; }
      this.send(ws, ws.isHost ? { type: 'hostRoom', room: hostRoom, state } : { type: 'state', state });
    }
    clearTimeout(this.saveTimer); this.saveTimer = setTimeout(() => db.rooms.save(this.r).catch(e => console.error('save room', e.message)), 150);
  }
  join(pid, name, bot) {
    const r = this.r; if (!pid) return;
    const clean = String(name || '').trim().slice(0, 20) || 'משתתף';
    if (!r.participants[pid]) { if (Object.keys(r.participants).length >= 500) return; r.participants[pid] = { name: clean, joinedAt: Date.now(), bot: !!bot }; r.scores[pid] = r.scores[pid] || 0; }
    else if (!bot) r.participants[pid].name = clean;
    this.publish();
  }
  answer(pid, qIndex, option, ws) {
    const r = this.r; if (!r.participants[pid]) return;
    const a = r.answers[qIndex] = r.answers[qIndex] || {};
    const q = r.questions[qIndex];
    const open = r.phase === 'question' && qIndex === r.qIndex && Date.now() < r.closesAt;
    if (open && a[pid] == null && q && Number.isInteger(option) && option >= 0 && option < q.options.length) { a[pid] = option; this.publish(); }
    if (ws) this.send(ws, { type: 'ack', code: r.code, pid, qIndex, option: a[pid] ?? null, accepted: a[pid] != null });
  }
  ackFor(pid, ws) { const r = this.r; const a = r.answers[r.qIndex]; if (a && a[pid] != null) this.send(ws, { type: 'ack', code: r.code, pid, qIndex: r.qIndex, option: a[pid], accepted: true }); }
  openQuestion(i) {
    const r = this.r; const q = r.questions[i]; if (!q) return;
    r.qIndex = i; r.phase = 'question'; r.openedAt = Date.now(); r.closesAt = r.openedAt + q.seconds * 1000; r.answers[i] = r.answers[i] || {};
    this.scheduleBots(); this.publish();
  }
  lock() { if (this.r.phase === 'question') { this.r.phase = 'locked'; this.botQueue = []; this.publish(); } }
  reveal() {
    const r = this.r; if (!['question', 'locked'].includes(r.phase)) return;
    r.phase = 'reveal'; this.botQueue = [];
    if (r.revealedUpTo < r.qIndex) {
      const q = r.questions[r.qIndex]; const a = r.answers[r.qIndex] || {};
      for (const [pid, opt] of Object.entries(a)) if (opt === q.correct) r.scores[pid] = (r.scores[pid] || 0) + 1;
      r.revealedUpTo = r.qIndex;
    }
    this.publish();
  }
  showLeaderboard() { if (this.r.phase === 'reveal') { this.r.phase = 'leaderboard'; this.publish(); } }
  backToReveal() { if (this.r.phase === 'leaderboard') { this.r.phase = 'reveal'; this.publish(); } }
  next() { const r = this.r; if (!['reveal', 'leaderboard'].includes(r.phase)) return; if (r.qIndex + 1 < r.questions.length) this.openQuestion(r.qIndex + 1); else this.end(); }
  end() { this.r.phase = 'ended'; this.botQueue = []; this.publish(); }
  tick() {
    const r = this.r;
    if (r.phase !== 'question') return;
    if (Date.now() >= r.closesAt) { this.lock(); return; }
    const now = Date.now(); const due = this.botQueue.filter(b => b.at <= now);
    if (due.length) { this.botQueue = this.botQueue.filter(b => b.at > now); due.forEach(b => this.answer(b.pid, b.qIndex, b.option, null)); }
  }
  addBots(n) {
    const r = this.r; const used = new Set(Object.values(r.participants).map(p => p.name));
    const pool = BOT_NAMES.filter(x => !used.has(x));
    for (let i = 0; i < clamp(n, 1, 24); i++) { const name = pool[i] || `משתתף ${Object.keys(r.participants).length + 1}`; this.join('bot-' + uid(), name, true); }
    if (r.phase === 'question') this.scheduleBots();
  }
  scheduleBots() {
    const r = this.r; if (!r.botsAuto) { this.botQueue = []; return; }
    const q = r.questions[r.qIndex]; const dur = r.closesAt - r.openedAt; const a = r.answers[r.qIndex] || {};
    this.botQueue = [];
    for (const [pid, p] of Object.entries(r.participants)) {
      if (!p.bot || a[pid] != null) continue;
      if (Math.random() < 0.08) continue;
      let option = q.correct;
      if (Math.random() >= 0.62) { const others = q.options.map((_, i) => i).filter(i => i !== q.correct); option = others[Math.floor(Math.random() * others.length)]; }
      this.botQueue.push({ pid, qIndex: r.qIndex, option, at: Date.now() + dur * (0.1 + Math.random() * 0.8) });
    }
  }
  handleHost(cmd, arg) {
    switch (cmd) {
      case 'open': return this.openQuestion(Number.isInteger(arg) ? arg : 0);
      case 'lock': return this.lock();
      case 'reveal': return this.reveal();
      case 'board': return this.showLeaderboard();
      case 'backReveal': return this.backToReveal();
      case 'next': return this.next();
      case 'end': return this.end();
      case 'bots': return this.addBots(Number(arg) || 12);
      case 'botsAuto': this.r.botsAuto = !!arg; if (this.r.phase === 'question') this.scheduleBots(); return this.publish();
      case 'kick': { if (this.r.participants[arg]) { delete this.r.participants[arg]; this.publish(); } return; }
    }
  }
}
async function getRoom(code) {
  if (!/^\d{6}$/.test(String(code || ''))) return null;
  if (rooms.has(code)) return rooms.get(code);
  const data = await db.rooms.get(code);
  if (!data) return null;
  const room = new Room(data); rooms.set(code, room); return room;
}
async function newCode() { for (let i = 0; i < 20; i++) { const c = String(Math.floor(100000 + Math.random() * 900000)); if (!rooms.has(c) && !(await db.rooms.exists(c))) return c; } throw new Error('no free code'); }
setInterval(() => { for (const room of rooms.values()) room.tick(); }, 200);
setInterval(() => { // drop idle rooms from memory, clean old rows
  const cutoff = Date.now() - 6 * 3600 * 1000;
  for (const [code, room] of rooms) if (room.sockets.size === 0 && (room.r.lastActive || room.r.createdAt) < cutoff) rooms.delete(code);
  db.rooms.cleanup().catch(() => { });
}, 10 * 60 * 1000);

/* ---------- HTTP ---------- */
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '12mb' }));
const owner = req => { const o = String(req.get('x-owner') || ''); return /^[a-z0-9-]{8,64}$/i.test(o) ? o : null; };

app.get('/api/health', (req, res) => res.json({ ok: true, db: db.hasDb, time: Date.now() }));
app.get('/api/quizzes', async (req, res) => { const o = owner(req); if (!o) return res.status(400).json({ error: 'missing owner' }); res.json(await db.quizzes.list(o)); });
app.put('/api/quizzes/:id', async (req, res) => {
  const o = owner(req); if (!o) return res.status(400).json({ error: 'missing owner' });
  const quiz = cleanQuiz({ ...req.body, id: req.params.id });
  await db.quizzes.upsert(quiz.id, o, quiz); res.json(quiz);
});
app.delete('/api/quizzes/:id', async (req, res) => { const o = owner(req); if (!o) return res.status(400).json({ error: 'missing owner' }); await db.quizzes.remove(req.params.id, o); res.json({ ok: true }); });
app.post('/api/rooms', async (req, res) => {
  const o = owner(req); if (!o) return res.status(400).json({ error: 'missing owner' });
  const quiz = await db.quizzes.get(String(req.body.quizId || ''), o);
  if (!quiz) return res.status(404).json({ error: 'החידון לא נמצא' });
  const issues = quiz.questions.map((q, i) => ({ index: i, issues: questionIssues(q) })).filter(x => x.issues.length);
  if (issues.length || !quiz.questions.length) return res.status(422).json({ error: 'החידון לא מוכן', issues });
  const code = await newCode();
  const data = { code, quizId: quiz.id, quizName: quiz.name || 'חידון ללא שם', questions: snapshotQuiz(quiz), phase: 'lobby', qIndex: -1, openedAt: null, closesAt: null, participants: {}, answers: {}, scores: {}, revealedUpTo: -1, hostToken: uid() + uid(), createdAt: Date.now(), lastActive: Date.now(), botsAuto: true };
  const room = new Room(data); rooms.set(code, room); await db.rooms.save(data);
  res.json({ code, hostToken: data.hostToken });
});
app.get('/api/rooms/:code', async (req, res) => { const room = await getRoom(req.params.code); if (!room) return res.status(404).json({ error: 'לא נמצא חדר' }); res.json(room.publicState()); });
app.use(express.static(PUBLIC_DIR, { maxAge: '1h', setHeaders: (res, p) => { if (p.endsWith('index.html') || p.endsWith('sw.js')) res.setHeader('Cache-Control', 'no-cache'); } }));
/* deep links: the page is a single index.html with hash routes, so /j/CODE and /s/CODE redirect to the root with a query */
app.get('/j/:code', (req, res) => res.redirect(302, '/?j=' + encodeURIComponent(String(req.params.code).replace(/\D/g, '').slice(0, 6))));
app.get('/s/:code', (req, res) => res.redirect(302, '/?s=' + encodeURIComponent(String(req.params.code).replace(/\D/g, '').slice(0, 6))));
app.get(['/host', '/screen', '/join', '/play', '/demo', '/quizzes', '/editor'], (req, res) => res.redirect(302, '/#' + req.path.slice(1)));

/* ---------- WebSocket ---------- */
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });
wss.on('connection', ws => {
  ws.isAlive = true; ws.isHost = false; ws.room = null;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', async raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    try {
      const room = await getRoom(m.code);
      if (!room) { if (m.type === 'hello' || m.type === 'join') ws.send(JSON.stringify({ type: 'noRoom', code: m.code })); return; }
      room.r.lastActive = Date.now();
      if (ws.room && ws.room !== room) ws.room.sockets.delete(ws);
      ws.room = room; room.sockets.add(ws);
      if (m.hostToken) ws.isHost = m.hostToken === room.r.hostToken;
      switch (m.type) {
        case 'hello':
          room.send(ws, ws.isHost ? { type: 'hostRoom', room: room.hostView(), state: room.publicState() } : { type: 'state', state: room.publicState() });
          if (m.pid) room.ackFor(String(m.pid), ws);
          break;
        case 'join': room.join(String(m.pid || '').slice(0, 40), m.name, false); break;
        case 'answer': room.answer(String(m.pid || '').slice(0, 40), Number(m.qIndex), Number.isInteger(m.option) ? m.option : Number(m.option), ws); break;
        case 'host':
          if (!ws.isHost) { room.send(ws, { type: 'error', msg: 'אין הרשאה לנהל את החדר הזה' }); return; }
          room.handleHost(String(m.cmd), m.arg); break;
      }
    } catch (e) { console.error('ws message', e); }
  });
  ws.on('close', () => { if (ws.room) ws.room.sockets.delete(ws); });
});
setInterval(() => { for (const ws of wss.clients) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; ws.ping(); } }, 30000);

db.init().then(() => server.listen(PORT, () => console.log('קליקרים listening on ' + PORT))).catch(e => { console.error('db init failed', e); process.exit(1); });

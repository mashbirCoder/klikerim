/* קליקרים — אפליקציית חידונים חיים (שלב א׳: דמו ללא שרת)
   The game state machine lives in HostEngine. In this phase it runs in the host's browser and
   talks to the projector and the phones over a Bus (BroadcastChannel across tabs, in-memory inside a tab).
   In phase B the same engine moves to the server and the Bus becomes a WebSocket; the views stay as they are. */
'use strict';

/* ===================== utilities ===================== */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
const LETTERS = ['א׳', 'ב׳', 'ג׳', 'ד׳'];
const DEFAULT_SECONDS = 20;
const BOT_NAMES = ['נועה', 'איתי', 'מאיה', 'יובל', 'תמר', 'עומר', 'שירה', 'דניאל', 'ליאור', 'הילה', 'אורי', 'רוני', 'עדי', 'אלון', 'יעל', 'נדב', 'מיכל', 'גיא', 'רותם', 'אביב', 'שני', 'עידו', 'טל', 'ניר'];

const DB = {
  get(k, d = null) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } },
  del(k) { try { localStorage.removeItem(k); } catch { } },
};
const K = {
  quizzes: 'klikerim.quizzes', currentQuiz: 'klikerim.currentQuiz', currentQ: 'klikerim.currentQ',
  hostRoom: 'klikerim.hostRoom', demoRoom: 'klikerim.demoRoom', hostToken: c => `klikerim.host.${c}`, room: c => `klikerim.room.${c}`, me: c => `klikerim.me.${c}`, lastJoin: 'klikerim.lastJoin', seeded: 'klikerim.seeded',
};

/* Bus: message transport. Online (served by the קליקרים server) it is a WebSocket with reconnect;
   offline (static demo) it is in-tab + cross-tab messaging and the host engine runs in the browser. */
const CLOCK = { offset: 0 };
const now = () => Date.now() + CLOCK.offset;
const CONN = { down: false, everOpen: false }; // online mode: is the socket currently disconnected (phones show "מתחבר מחדש")
const Bus = (() => {
  const target = new EventTarget();
  let bc = null, ws = null, online = false, queue = [];
  const local = msg => target.dispatchEvent(new CustomEvent('msg', { detail: msg }));
  try { bc = new BroadcastChannel('klikerim'); bc.onmessage = e => local(e.data); } catch { }
  function connect() {
    const url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws';
    try { ws = new WebSocket(url); } catch { setTimeout(connect, 3000); return; }
    ws.onopen = () => { CONN.down = false; CONN.everOpen = true; const q = queue; queue = []; q.forEach(m => ws.send(JSON.stringify(m))); local({ type: '_open' }); };
    ws.onmessage = e => { try { local(JSON.parse(e.data)); } catch { } };
    ws.onclose = () => { ws = null; CONN.down = true; local({ type: '_closed' }); setTimeout(connect, 1500); };
    ws.onerror = () => { };
  }
  return {
    get online() { return online; },
    get connected() { return !!ws && ws.readyState === 1; },
    setOnline() { if (!online) { online = true; connect(); } },
    send(msg) {
      if (online) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); else { queue.push(msg); if (queue.length > 50) queue.shift(); } return; }
      local(msg);
      try { bc && bc.postMessage(msg); } catch { }
    },
    on(fn) { const h = e => fn(e.detail); target.addEventListener('msg', h); return () => target.removeEventListener('msg', h); },
    emit(msg) { local(msg); }, // deliver a message to the listeners in this tab only
    dropConnection() { if (ws) ws.close(); }, // simulate a network drop (acceptance tests); the socket reconnects by itself
  };
})();

/* NET: the server API (quizzes, rooms). Falls back to the local demo when no server answers. */
const QZ = { list: null };
const NET = {
  online: false, owner: null,
  headers() { return { 'Content-Type': 'application/json', 'X-Owner': this.owner }; },
  async init() {
    if (!/^https?:/.test(location.protocol)) return;
    try { const r = await fetch('/api/health', { cache: 'no-store' }); if (!r.ok) return; const j = await r.json(); if (!j || !j.ok) return; } catch { return; }
    this.online = true;
    this.owner = DB.get('klikerim.owner') || null;
    if (!this.owner || !/^[a-z0-9-]{8,64}$/i.test(this.owner)) { this.owner = uid() + uid(); DB.set('klikerim.owner', this.owner); }
    Bus.setOnline();
    try { await this.loadQuizzes(); } catch { QZ.list = []; }
  },
  async loadQuizzes() { const r = await fetch('/api/quizzes', { headers: this.headers(), cache: 'no-store' }); QZ.list = r.ok ? await r.json() : []; },
  async json(url, opts) { const r = await fetch(url, opts); const j = await r.json().catch(() => ({})); if (!r.ok) { const e = new Error(j.error || ('http ' + r.status)); e.status = r.status; e.body = j; throw e; } return j; },
  /* PUT returns the stored quiz (with its new revision); 409 means someone else saved a newer revision */
  putQuiz(q) { return this.json('/api/quizzes/' + encodeURIComponent(q.id), { method: 'PUT', headers: this.headers(), body: JSON.stringify(q) }); },
  delQuiz(id) { return this.json('/api/quizzes/' + encodeURIComponent(id), { method: 'DELETE', headers: this.headers() }); },
  createRoom(quizId, demo = false) { return this.json('/api/rooms', { method: 'POST', headers: this.headers(), body: JSON.stringify({ quizId, demo }) }); },
  handoff(code, hostToken) { return this.json('/api/rooms/' + code + '/handoff', { method: 'POST', headers: { ...this.headers(), 'X-Host-Token': hostToken } }); },
  claim(code, token) { return this.json('/api/rooms/' + code + '/claim', { method: 'POST', headers: this.headers(), body: JSON.stringify({ token }) }); },
};

/* toast with an optional action button (used for "בטל" after deleting a question) */
function toast(text, kind = '', { action = null, ms = 2600 } = {}) {
  const el = document.createElement('div');
  el.className = 'toast ' + kind; el.textContent = text;
  if (action) { const b = document.createElement('button'); b.className = 'toast-action'; b.type = 'button'; b.textContent = action.label; b.onclick = () => { el.remove(); action.fn(); }; el.appendChild(b); el.classList.add('has-action'); }
  $('#toast-root').appendChild(el);
  setTimeout(() => el.remove(), action ? Math.max(ms, 7000) : ms);
  return el;
}
function openModal(html, { wide = false } = {}) {
  closeModal();
  const back = document.createElement('div');
  back.className = 'modal-back';
  back.innerHTML = `<div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">${html}</div>`;
  back.addEventListener('click', e => { if (e.target === back) closeModal(); });
  $('#modal-root').appendChild(back);
  return back;
}
function closeModal() { $('#modal-root').innerHTML = ''; }
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeModal(); });

const ICON = {
  mark: `<svg viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="17" fill="none" stroke="#2fe3c8" stroke-width="7"/><circle cx="32" cy="32" r="7" fill="#ffb627"/></svg>`,
  check: `<svg class="check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12.5l5 5L20 6.5"/></svg>`,
  scan: `<svg class="scan-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M3 8V5a2 2 0 0 1 2-2h3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M8 21H5a2 2 0 0 1-2-2v-3M3 12h18"/></svg>`,
  crown: `<svg class="crown" viewBox="0 0 24 24" fill="#ffb627" aria-hidden="true"><path d="M3 8l4.5 4L12 5l4.5 7L21 8l-2 11H5z"/></svg>`,
};

/* ===================== models ===================== */
function newQuestion() { return { id: uid(), text: '', options: [{ text: '' }, { text: '' }], correct: null, seconds: DEFAULT_SECONDS, image: null, explanation: '' }; }
function newQuiz(name = '') { return { id: uid(), name, questions: [newQuestion()], createdAt: Date.now(), updatedAt: Date.now() }; }
function questionIssues(q) {
  const issues = [];
  if (!q.text.trim()) issues.push('חסר נוסח שאלה');
  if (q.options.filter(o => o.text.trim()).length < 2) issues.push('נדרשות לפחות שתי תשובות מלאות');
  if (q.correct == null || !q.options[q.correct] || !q.options[q.correct].text.trim()) issues.push('לא סומנה תשובה נכונה');
  return issues;
}
function quizIssues(quiz) { return quiz.questions.map((q, i) => ({ index: i, issues: questionIssues(q) })).filter(x => x.issues.length); }
function loadQuizzes() { return NET.online ? (QZ.list || []) : DB.get(K.quizzes, []); }
function saveQuizzes(list) { if (NET.online) QZ.list = list; else DB.set(K.quizzes, list); }
function getQuiz(id) { return loadQuizzes().find(q => q.id === id) || null; }
/* SAVER: one server write at a time per browser. While a write is in flight, further edits are coalesced into a
   single follow-up write that always sends the latest state, so an older snapshot can never land after a newer one.
   Each quiz carries a revision; the server refuses a write based on a revision it has already moved past (another tab). */
const SAVER = { running: false, next: null, nextWaiters: [], status: 'idle', error: null, listeners: new Set() };
function saveStatus(status, error = null) { SAVER.status = status; SAVER.error = error; SAVER.listeners.forEach(fn => { try { fn(status, error); } catch { } }); }
function persistQuiz(quiz) {
  if (!NET.online) { saveStatus('saved'); return Promise.resolve(true); }
  if (SAVER.running) { SAVER.next = quiz; return new Promise(res => SAVER.nextWaiters.push(res)); }
  return runSave(quiz);
}
async function runSave(quiz) {
  SAVER.running = true; saveStatus('saving');
  let ok = false;
  try {
    const stored = await NET.putQuiz(quiz);
    if (stored && typeof stored.rev === 'number') quiz.rev = stored.rev;
    ok = true; saveStatus('saved');
  } catch (e) {
    if (e && e.status === 409) { const cur = e.body && e.body.quiz; saveStatus('stale', 'החידון עודכן ממקום אחר'); if (cur && !SAVER.next) openModal(`<h2>החידון עודכן במקום אחר</h2><p class="hint">נשמרה גרסה חדשה יותר של החידון הזה (למשל מלשונית אחרת). כדי לא לדרוס אותה, העריכה הנוכחית לא נשמרה.</p><div class="modal-actions"><button class="btn btn-primary" data-action="ed-reload" data-id="${esc(quiz.id)}">טען את הגרסה העדכנית</button><button class="btn" data-action="ed-force" data-id="${esc(quiz.id)}" data-rev="${Number(cur.rev) || 0}">שמור את הגרסה שלי בכל זאת</button></div>`); }
    else saveStatus('error', (e && e.status === 403) ? 'אין הרשאה לערוך את החידון הזה' : 'השמירה נכשלה');
  }
  SAVER.running = false;
  if (SAVER.next) { const q = SAVER.next, waiters = SAVER.nextWaiters; SAVER.next = null; SAVER.nextWaiters = []; runSave(q).then(r => waiters.forEach(w => w(r))); }
  return ok;
}
function upsertQuiz(quiz) {
  const list = loadQuizzes(); const i = list.findIndex(q => q.id === quiz.id);
  quiz.updatedAt = Date.now();
  if (i >= 0) list[i] = quiz; else list.unshift(quiz);
  saveQuizzes(list);
  return persistQuiz(quiz);
}
/* remove locally at once; if the server refuses, put the quiz back and say so */
async function deleteQuiz(id) {
  const list = loadQuizzes(); const i = list.findIndex(q => q.id === id); const qz = list[i]; if (!qz) return false;
  saveQuizzes(list.filter(q => q.id !== id));
  if (!NET.online) return true;
  try { await NET.delQuiz(id); return true; }
  catch (e) { const l = loadQuizzes(); if (!l.some(q => q.id === id)) l.splice(Math.min(i, l.length), 0, qz); saveQuizzes(l); toast((e && e.message) || 'המחיקה בשרת נכשלה', 'err'); return false; }
}
async function seedSample() {
  if (DB.get(K.seeded)) return;
  if (NET.online && loadQuizzes().length) { DB.set(K.seeded, true); return; }
  const sample = {
    id: 'sample-' + uid(), name: 'חידון לדוגמה: ישראל וקצת טריוויה', sample: true, createdAt: Date.now(), updatedAt: Date.now(),
    questions: [
      { id: uid(), text: 'איזו עיר היא הגבוהה ביותר בישראל?', options: [{ text: 'ירושלים' }, { text: 'צפת' }, { text: 'מצפה רמון' }, { text: 'חיפה' }], correct: 1, seconds: 20, image: null, explanation: 'צפת שוכנת בגובה של כ־900 מטר מעל פני הים, גבוה יותר מירושלים.' },
      { id: uid(), text: 'כמה שחקנים יש בקבוצת כדורסל על המגרש?', options: [{ text: '4' }, { text: '5' }, { text: '6' }], correct: 1, seconds: 15, image: null, explanation: '' },
      { id: uid(), text: 'מהו הים הנמוך בעולם?', options: [{ text: 'ים המלח' }, { text: 'הכנרת' }], correct: 0, seconds: 10, image: null, explanation: 'חופי ים המלח נמצאים כ־430 מטר מתחת לפני הים.' },
    ],
  };
  const list = loadQuizzes(); list.push(sample); saveQuizzes(list); DB.set(K.seeded, true);
  if (NET.online) await NET.putQuiz(sample).then(s => { if (s && typeof s.rev === 'number') sample.rev = s.rev; }).catch(() => { });
}

/* ===================== rooms & engine ===================== */
function genCode() { return String(Math.floor(100000 + Math.random() * 900000)); }
function snapshotQuiz(quiz) {
  return quiz.questions.map(q => {
    const idx = q.options.map((o, i) => o.text.trim() ? i : -1).filter(i => i >= 0);
    return { text: q.text.trim(), options: idx.map(i => q.options[i].text.trim()), correct: idx.indexOf(q.correct), seconds: clamp(Number(q.seconds) || DEFAULT_SECONDS, 5, 300), image: q.image || null, explanation: (q.explanation || '').trim() };
  });
}
function createRoom(quiz) {
  return { code: genCode(), quizId: quiz.id, quizName: quiz.name || 'חידון ללא שם', questions: snapshotQuiz(quiz), phase: 'lobby', qIndex: -1, openedAt: null, closesAt: null, participants: {}, answers: {}, scores: {}, revealedUpTo: -1, hostToken: uid(), createdAt: Date.now(), botsAuto: true };
}
function rankList(room) {
  const rows = Object.entries(room.participants).map(([pid, p]) => ({ pid, name: p.name, score: room.scores[pid] || 0 }));
  rows.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'he'));
  rows.forEach(r => { r.rank = 1 + rows.filter(o => o.score > r.score).length; });
  return rows;
}
const PHASES = [['lobby', 'לובי'], ['question', 'שאלה פתוחה'], ['locked', 'מענה נעול'], ['reveal', 'חשיפה'], ['leaderboard', 'דירוג'], ['ended', 'סיום']];
const phaseLabel = p => (PHASES.find(x => x[0] === p) || [])[1] || p;

class HostEngine {
  constructor(room) {
    this.room = room; this.listeners = new Set(); this.botQueue = [];
    this.off = Bus.on(m => this.onMessage(m));
    this.timer = setInterval(() => this.tick(), 200);
    this.publish();
  }
  destroy() { clearInterval(this.timer); this.off(); }
  subscribe(fn) { this.listeners.add(fn); fn(this.room); return () => this.listeners.delete(fn); }
  onMessage(m) {
    if (!m || typeof m !== 'object') return;
    if (m.type === 'hello') { if (!m.code || m.code === this.room.code) { this.publish(); if (m.pid) this.ackFor(m.pid); } return; }
    if (m.code !== this.room.code) return;
    if (m.type === 'join') this.join(m.pid, m.name, false);
    if (m.type === 'answer') this.answer(m.pid, m.qIndex, m.option);
  }
  join(pid, name, bot) {
    const r = this.room; if (!pid) return;
    const clean = String(name || '').trim().slice(0, 20) || 'משתתף';
    if (!r.participants[pid]) { r.participants[pid] = { name: clean, joinedAt: Date.now(), bot: !!bot }; r.scores[pid] = r.scores[pid] || 0; }
    else if (!bot) r.participants[pid].name = clean;
    this.publish();
  }
  answer(pid, qIndex, option) {
    const r = this.room; if (!r.participants[pid]) return;
    const a = r.answers[qIndex] = r.answers[qIndex] || {};
    const q = r.questions[qIndex];
    const open = r.phase === 'question' && qIndex === r.qIndex && Date.now() < r.closesAt;
    if (open && a[pid] == null && q && Number.isInteger(option) && option >= 0 && option < q.options.length) { a[pid] = option; this.publish(); }
    Bus.send({ type: 'ack', code: r.code, pid, qIndex, option: a[pid] ?? null, accepted: a[pid] != null });
  }
  ackFor(pid) { const r = this.room; const a = r.answers[r.qIndex]; if (a && a[pid] != null) Bus.send({ type: 'ack', code: r.code, pid, qIndex: r.qIndex, option: a[pid], accepted: true }); }
  openQuestion(i) {
    const r = this.room; const q = r.questions[i]; if (!q) return;
    r.qIndex = i; r.phase = 'question'; r.openedAt = Date.now(); r.closesAt = r.openedAt + q.seconds * 1000; r.answers[i] = r.answers[i] || {};
    this.scheduleBots(); this.publish();
  }
  lock() { if (this.room.phase === 'question') { this.room.phase = 'locked'; this.botQueue = []; this.publish(); } }
  reveal() {
    const r = this.room; if (!['question', 'locked'].includes(r.phase)) return;
    r.phase = 'reveal'; this.botQueue = [];
    if (r.revealedUpTo < r.qIndex) {
      const q = r.questions[r.qIndex]; const a = r.answers[r.qIndex] || {};
      for (const [pid, opt] of Object.entries(a)) if (opt === q.correct) r.scores[pid] = (r.scores[pid] || 0) + 1;
      r.revealedUpTo = r.qIndex;
    }
    this.publish();
  }
  showLeaderboard() { if (this.room.phase === 'reveal') { this.room.phase = 'leaderboard'; this.publish(); } }
  backToReveal() { if (this.room.phase === 'leaderboard') { this.room.phase = 'reveal'; this.publish(); } }
  setBotsAuto(v) { this.room.botsAuto = !!v; if (v && this.room.phase === 'question') this.scheduleBots(); else if (!v) this.botQueue = []; this.publish(); }
  next() { const r = this.room; if (r.qIndex + 1 < r.questions.length) this.openQuestion(r.qIndex + 1); else this.end(); }
  end() { this.room.phase = 'ended'; this.botQueue = []; this.publish(); }
  tick() {
    const r = this.room;
    if (r.phase === 'question') {
      if (Date.now() >= r.closesAt) { this.lock(); return; }
      const now = Date.now(); const due = this.botQueue.filter(b => b.at <= now);
      if (due.length) { this.botQueue = this.botQueue.filter(b => b.at > now); due.forEach(b => this.answer(b.pid, b.qIndex, b.option)); }
    }
  }
  addBots(n) {
    const r = this.room; const used = new Set(Object.values(r.participants).map(p => p.name));
    const pool = BOT_NAMES.filter(x => !used.has(x));
    for (let i = 0; i < n; i++) { const name = pool[i] || `משתתף ${Object.keys(r.participants).length + 1}`; this.join('bot-' + uid(), name, true); }
    if (r.phase === 'question') this.scheduleBots();
  }
  scheduleBots() {
    const r = this.room; if (!r.botsAuto) return;
    const q = r.questions[r.qIndex]; const dur = r.closesAt - r.openedAt; const a = r.answers[r.qIndex] || {};
    this.botQueue = [];
    for (const [pid, p] of Object.entries(r.participants)) {
      if (!p.bot || a[pid] != null) continue;
      if (Math.random() < 0.08) continue; // some never answer
      const correct = Math.random() < 0.62;
      let option = q.correct;
      if (!correct) { const others = q.options.map((_, i) => i).filter(i => i !== q.correct); option = others[Math.floor(Math.random() * others.length)]; }
      this.botQueue.push({ pid, qIndex: r.qIndex, option, at: Date.now() + dur * (0.1 + Math.random() * 0.8) });
    }
  }
  publicState() {
    const r = this.room; const q = r.questions[r.qIndex]; const a = r.answers[r.qIndex] || {};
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
  publish() {
    DB.set(K.room(this.room.code), this.room);
    this.listeners.forEach(fn => fn(this.room));
    Bus.send({ type: 'state', state: this.publicState() });
  }
}

/* RemoteHost: the host console's handle on a room that lives on the server (same method names as HostEngine) */
class RemoteHost {
  constructor(code, hostToken) {
    this.code = code; this.hostToken = hostToken; this.room = null; this.state = null; this.listeners = new Set(); this.noRoom = false; this.revoked = false;
    this.off = Bus.on(m => {
      if (!m) return;
      if (m.type === 'hostRoom' && m.room && m.room.code === code) {
        this.room = m.room; this.state = m.state; this.noRoom = false; if (m.state) CLOCK.offset = m.state.serverNow - Date.now(); this.listeners.forEach(fn => fn(this.room));
        /* the server sends a host socket hostRoom instead of state; followers in this tab (the demo's projector and phone frames) still need the public state */
        if (m.state && Bus.online) Bus.emit({ type: 'state', state: m.state });
      }
      if (m.type === '_open') this.hello();
      if (m.type === 'noRoom' && m.code === code) { this.noRoom = true; this.listeners.forEach(fn => fn(null)); }
      if (m.type === 'hostRevoked' && m.code === code) { this.revoked = true; this.listeners.forEach(fn => fn(null)); } // another device took over hosting
      if (m.type === 'error' && m.msg) toast(m.msg, 'err');
    });
    this.hello(); this.helloTimer = setInterval(() => { if (!this.room) this.hello(); }, 2000);
  }
  hello() { if (!this.revoked) Bus.send({ type: 'hello', code: this.code, hostToken: this.hostToken }); }
  cmd(c, arg) { if (!this.revoked) Bus.send({ type: 'host', code: this.code, hostToken: this.hostToken, cmd: c, arg }); }
  async handoff() { return NET.handoff(this.code, this.hostToken); }
  openQuestion(i) { this.cmd('open', i); }
  lock() { this.cmd('lock'); }
  reveal() { this.cmd('reveal'); }
  showLeaderboard() { this.cmd('board'); }
  backToReveal() { this.cmd('backReveal'); }
  next() { this.cmd('next'); }
  end() { this.cmd('end'); }
  addBots(n) { this.cmd('bots', n); }
  setBotsAuto(v) { this.cmd('botsAuto', !!v); }
  publicState() { return this.state; }
  subscribe(fn) { this.listeners.add(fn); fn(this.room); return () => this.listeners.delete(fn); }
  destroy() { this.off(); clearInterval(this.helloTimer); }
}

/* Follower: what a projector or a phone does — listen for state, say hello until it arrives */
class Follower {
  constructor({ code = null, pid = null, onState, onAck, onNoRoom, onConn }) {
    this.code = code; this.pid = pid; this.state = null;
    this.off = Bus.on(m => {
      if (!m) return;
      if (m.type === 'state' && m.state && (!this.code || m.state.code === this.code)) { this.code = m.state.code; this.state = m.state; if (Bus.online) CLOCK.offset = m.state.serverNow - Date.now(); onState && onState(m.state); }
      if (m.type === 'ack' && m.pid === this.pid && m.code === this.code) onAck && onAck(m);
      if (m.type === '_open') { this.hello(); onConn && onConn(true); }
      if (m.type === '_closed') onConn && onConn(false);
      if (m.type === 'noRoom' && m.code === this.code) onNoRoom && onNoRoom();
    });
    this.hello(); this.helloTimer = setInterval(() => { if (!this.state) this.hello(); }, 1500);
  }
  hello() { Bus.send({ type: 'hello', code: this.code, pid: this.pid }); }
  destroy() { this.off(); clearInterval(this.helloTimer); }
}

/* ===================== shared stage renderers ===================== */
const stageBg = () => `<div class="stage-bg"><div class="grid"></div><div class="orb"></div><div class="orb"></div><div class="orb"></div></div>`;
/* the two permanent event links: participants open /join (the QR adds the room code: /join/CODE); the host opens /m/KEY */
const joinBase = () => NET.online ? `${location.origin}/join` : location.href.split('#')[0] + '#join';
const joinUrl = (code) => NET.online ? `${location.origin}/join/${code || ''}` : joinBase();
const joinUrlShort = () => (NET.online ? `${location.host}/join` : joinBase().replace(/^https?:\/\//, '').replace(/\/$/, '').replace(/#join$/, '')).slice(0, 42);
const hostLink = () => NET.online && NET.owner ? `${location.origin}/m/${NET.owner}` : location.href.split('#')[0] + '#quizzes';
const screenUrl = (code) => NET.online ? `${location.origin}/s/${code}` : '#screen';
const SCREEN = { qrZoom: false }; // projector: the QR can be blown up to fill the screen (click it, or press Q)

/* static markup (no time-dependent values) so re-renders compare equal; updateTimers fills the live values */
function timerHtml(state, cls = 'timer') {
  const q = state.question; const total = (q ? q.seconds : DEFAULT_SECONDS) * 1000;
  const locked = state.phase !== 'question';
  return `<div class="${cls} ${locked ? 'locked' : ''}" data-total="${total}">
    <svg viewBox="0 0 100 100"><circle class="track" cx="50" cy="50" r="45"/><circle class="arc" cx="50" cy="50" r="45" style="stroke-dashoffset:0"/></svg>
    <div class="tval num">${locked ? 'נעול' : ''}</div></div>`;
}
function updateTimers(root, state) {
  $$('.timer, .ptimer', root).forEach(el => {
    const total = Number(el.dataset.total) || 1;
    const left = state.phase === 'question' ? clamp(state.closesAt - now(), 0, total) : 0;
    const secs = Math.ceil(left / 1000);
    el.classList.toggle('warn', secs <= 5 && state.phase === 'question');
    const arc = $('.arc', el); if (arc) arc.style.strokeDashoffset = (283 * (1 - (state.phase === 'question' ? left / total : 0))).toFixed(1);
    const v = $('.tval', el); if (v && state.phase === 'question') v.textContent = secs;
  });
}

function renderScreen(state, { mePid = null } = {}) {
  if (!state) return `${stageBg()}<div class="stage"><div class="lobby-empty" style="margin:auto"><span class="pulse-dot"></span> ${mePid === 'noRoom' ? 'לא נמצא חדר עם הקוד הזה' : 'מחפשים את החדר…'}</div></div>`;
  const head = `<div class="stage-head"><div class="stage-title"><span class="brand-mark">${ICON.mark}</span> קליקרים</div><div class="stage-code">קוד חדר <b class="num">${state.code}</b></div></div>`;
  let body = '';
  if (state.phase === 'lobby') {
    const n = state.participants.length;
    const digits = state.code.split('').map((d, i) => `<span class="num" style="--i:${i}">${d}</span>`).join('');
    const pills = state.participants.slice(-24).map((p, i) => `<span class="player-pill ${p.pid === mePid ? 'me' : ''}" data-pid="${esc(p.pid)}" style="animation-delay:${Math.min(i, 12) * 40}ms">${esc(p.name)}</span>`).join('');
    body = `<div class="lobby">
      <div class="lobby-left">
        <div class="lobby-quiz">${esc(state.quizName)}</div>
        <div class="lobby-sub">היכנסו מהטלפון והקלידו את הקוד</div>
        <div class="code-digits">${digits}</div>
        <div class="join-url">או גלשו אל <b>${esc(joinUrlShort())}</b></div>
        ${n ? `<div class="count-big"><b class="num">${n}</b><span>${n === 1 ? 'משתתף הצטרף' : 'משתתפים הצטרפו'}</span></div><div class="players-cloud">${pills}</div>` : `<div class="lobby-empty"><span class="pulse-dot"></span> מחכים למשתתפים הראשונים…</div>`}
      </div>
      <div class="lobby-right">
        <div class="qr-card" data-qr="${esc(joinUrl(state.code))}" data-action="screen-qr" role="button" tabindex="0" title="הגדלה / הקטנה של ה־QR"><div class="qr-fallback num">${state.code}</div></div>
        <div class="qr-label">${ICON.scan} סרקו עם מצלמת הטלפון</div>
        <div class="qr-zoom-code">קוד חדר <b class="num">${state.code}</b> · <span dir="ltr">${esc(joinUrlShort())}</span></div>
        <button class="btn btn-sm btn-ghost qr-zoom-btn" data-action="screen-qr">${SCREEN.qrZoom ? 'חזרה למסך הרגיל' : 'הגדל QR'}</button>
      </div></div>`;
  } else if (state.phase === 'question' || state.phase === 'locked') {
    const q = state.question; const n = state.participants.length; const a = state.answeredCount;
    const tiles = q.options.map((o, i) => `<div class="opt-tile" data-i="${i}" style="--i:${i}"><span class="ltr">${LETTERS[i]}</span><span class="txt">${esc(o)}</span></div>`).join('');
    body = `<div class="qstage">
      <div class="qmeta"><div class="qcount">שאלה <b class="num">${q.index + 1}</b> מתוך <b class="num">${state.total}</b></div>
        <div class="answered"><span class="bar"><i style="width:${n ? Math.round(a / n * 100) : 0}%"></i></span><b class="num">${a}</b> מתוך <b class="num">${n}</b> ענו</div></div>
      <div class="qbody ${q.image ? 'has-image' : ''}">${timerHtml(state)}<div class="qtext ${q.text.length > 70 ? 'long' : ''}">${esc(q.text)}</div>${q.image ? `<img class="qimage" src="${q.image}" alt="">` : ''}</div>
      ${state.phase === 'locked' ? `<div class="locked-banner">המענה ננעל · המנחה חושף את התוצאות</div>` : ''}
      <div class="options-stage n${q.options.length}">${tiles}</div></div>`;
  } else if (state.phase === 'reveal') {
    const q = state.question; const r = state.reveal; const max = Math.max(1, ...r.counts);
    const cols = q.options.map((o, i) => `<div class="bar-col ${i === r.correct ? 'correct' : ''}" data-i="${i}"><div class="bar-wrap"><div class="bar" data-h="${Math.max(6, Math.round(r.counts[i] / max * 100))}"><span class="cnt num">${r.counts[i]}</span></div></div><div class="lbl"><span class="ltr">${LETTERS[i]}</span><span class="txt">${esc(o)}</span></div></div>`).join('');
    body = `<div class="qstage">
      <div class="qmeta"><div class="qcount">שאלה <b class="num">${q.index + 1}</b> מתוך <b class="num">${state.total}</b> · תוצאות</div><div class="answered"><b class="num">${state.answeredCount}</b> מתוך <b class="num">${state.participants.length}</b> ענו</div></div>
      <div class="qtext ${q.text.length > 70 ? 'long' : ''}" style="font-size:4.6cqmin">${esc(q.text)}</div>
      <div class="reveal"><div class="chart">${cols}</div>
        <div class="reveal-side"><div class="correct-card"><div class="eyebrow">${ICON.check} התשובה הנכונה</div><div class="ans">${LETTERS[r.correct]} ${esc(q.options[r.correct])}</div></div>
        ${r.explanation ? `<div class="explain-card"><div class="eyebrow">הסבר</div>${esc(r.explanation)}</div>` : ''}</div></div></div>`;
  } else if (state.phase === 'leaderboard') {
    const rows = state.leaderboard.slice(0, 10).map((r, i) => `<div class="board-row top${r.rank} ${r.pid === mePid ? 'me' : ''}" style="--i:${i}"><span class="rank num">${r.rank}</span><span class="name">${esc(r.name)}</span><span class="score num">${r.score}</span></div>`).join('');
    body = `<div class="board"><h2>דירוג אחרי ${state.qIndex + 1} ${state.qIndex + 1 === 1 ? 'שאלה' : 'שאלות'}</h2>${rows || '<div class="lobby-empty">אין עדיין משתתפים</div>'}</div>`;
  } else if (state.phase === 'ended') {
    const lb = state.leaderboard; const top = [lb.find(r => r.rank === 2 && lb.indexOf(r) === 1), lb[0], lb[2]];
    const slots = [{ cls: 'p2', r: lb[1] }, { cls: 'p1', r: lb[0] }, { cls: 'p3', r: lb[2] }];
    const pods = slots.map(s => `<div class="pod ${s.cls} ${s.r ? '' : 'empty'}">${s.cls === 'p1' && s.r ? ICON.crown : ''}<div class="pname">${s.r ? esc(s.r.name) : ''}</div><div class="pscore num">${s.r ? s.r.score + ' נק׳' : ''}</div><div class="block num">${s.r ? s.r.rank : ''}</div></div>`).join('');
    body = `<div class="podium-wrap"><h2 class="podium-title">כל הכבוד! אלה שלושת המקומות הראשונים</h2><div class="podium">${pods}</div></div>`;
    void top;
  }
  return `${stageBg()}<div class="stage">${head}${body}</div>`;
}

function mountQr(root) {
  $$('.qr-card[data-qr]', root).forEach(card => {
    if (card.dataset.done) return; card.dataset.done = '1';
    const text = card.dataset.qr; const size = 512;
    try {
      if (window.QRCodeStyling) {
        const qr = new QRCodeStyling({ width: size, height: size, type: 'canvas', data: text, margin: 6, qrOptions: { errorCorrectionLevel: 'M' }, dotsOptions: { type: 'rounded', color: '#0a1633' }, cornersSquareOptions: { type: 'extra-rounded', color: '#0a1633' }, cornersDotOptions: { type: 'dot', color: '#5b6cff' }, backgroundOptions: { color: '#ffffff' } });
        card.innerHTML = ''; qr.append(card); return;
      }
      if (window.QRCode) { card.innerHTML = ''; new QRCode(card, { text, width: size, height: size, colorDark: '#0a1633', colorLight: '#ffffff', correctLevel: QRCode.CorrectLevel.M }); }
    } catch { }
  });
}
/* ScreenView: full re-render only when the scene changes; counters and new participants are patched in place
   so the entrance animations do not replay on every incoming answer. */
class ScreenView {
  constructor(root, { mePid = null, confetti = true } = {}) { this.root = root; this.mePid = mePid; this.confetti = confetti; this.key = ''; this.phase = ''; }
  update(st) {
    if (!st) { this.root.innerHTML = renderScreen(null); this.key = ''; return; }
    const key = JSON.stringify([st.phase, st.qIndex, st.phase === 'leaderboard' || st.phase === 'ended' ? st.leaderboard : 0, st.phase === 'lobby' && st.participants.length === 0]);
    if (key !== this.key) {
      this.key = key; this.root.innerHTML = renderScreen(st, { mePid: this.mePid }); mountQr(this.root); updateTimers(this.root, st);
      this.root.classList.toggle('qr-zoom', st.phase === 'lobby' && SCREEN.qrZoom);
      if (st.phase === 'reveal') { animateBars(this.root); if (this.confetti && this.phase !== 'reveal') setTimeout(() => fireConfetti('reveal'), 700); }
      if (st.phase === 'ended' && this.confetti && this.phase !== 'ended') setTimeout(() => fireConfetti('podium'), 900);
      this.phase = st.phase; return;
    }
    const n = st.participants.length;
    if (st.phase === 'lobby') {
      const cb = $('.count-big b', this.root); if (cb) { cb.textContent = n; cb.nextElementSibling.textContent = n === 1 ? 'משתתף הצטרף' : 'משתתפים הצטרפו'; }
      const cloud = $('.players-cloud', this.root);
      if (cloud) st.participants.slice(-24).forEach(p => { if (!cloud.querySelector(`[data-pid="${p.pid}"]`)) { const s = document.createElement('span'); s.className = 'player-pill' + (p.pid === this.mePid ? ' me' : ''); s.dataset.pid = p.pid; s.textContent = p.name; cloud.appendChild(s); } });
    } else if (st.phase === 'question' || st.phase === 'locked') {
      const bs = $$('.answered b', this.root); if (bs[0]) bs[0].textContent = st.answeredCount; if (bs[1]) bs[1].textContent = n;
      const bar = $('.answered .bar i', this.root); if (bar) bar.style.width = (n ? Math.round(st.answeredCount / n * 100) : 0) + '%';
    }
  }
}
function animateBars(root) { requestAnimationFrame(() => requestAnimationFrame(() => $$('.bar[data-h]', root).forEach(b => { b.style.height = b.dataset.h + '%'; }))); }
function fireConfetti(kind) {
  if (!window.confetti) return;
  const canvas = $('#confetti-canvas'); const c = confetti.create(canvas, { resize: true, useWorker: false });
  const colors = ['#2fe3c8', '#ffb627', '#7c8cff', '#ff6b81', '#ffffff'];
  if (kind === 'podium') { c({ particleCount: 160, spread: 100, origin: { y: .6 }, colors }); setTimeout(() => c({ particleCount: 90, angle: 60, spread: 70, origin: { x: 0 }, colors }), 300); setTimeout(() => c({ particleCount: 90, angle: 120, spread: 70, origin: { x: 1 }, colors }), 500); }
  else c({ particleCount: 70, spread: 80, origin: { y: .7 }, colors, scalar: .9 });
}

/* paint the phone; when the scene (phase+question) is unchanged, mark the root "settled" so entrance animations do not replay */
function paintPhone(root, html, state) {
  if (!root || html === root.dataset.last) return;
  const scene = state ? `${state.phase === 'locked' ? 'question' : state.phase}:${state.qIndex}` : 'none';
  const settled = root.dataset.scene === scene;
  root.innerHTML = html; root.dataset.last = html; root.dataset.scene = scene;
  root.classList.toggle('settled', settled);
  if (state) updateTimers(root, state);
}
/* phone renderer. me = {pid,name}; local = {pending:{qIndex,option,sentAt,retries,failed,reason}, acks:{qIndex:option}, joinError, offline} */
function renderPlayer(state, me, local) {
  const conn = local.offline ? `<div class="pconn"><span class="spinner"></span> מתחבר מחדש…</div>` : '';
  const head = (score) => `${conn}<div class="phead"><div class="me"><span class="avatar">${esc((me.name || '?').slice(0, 1))}</span><span>${esc(me.name)}</span></div>${score != null ? `<div class="pscore-pill"><b class="num">${score}</b> נק׳</div>` : `<div class="pstatus">חדר <b class="num">${esc(state?.code || '')}</b></div>`}</div>`;
  if (!state) return `${stageBg()}<div class="pwrap">${head(null)}<div class="pcenter"><div class="plogo">${ICON.mark}</div><h2>${local.joinError ? 'החדר לא נמצא' : 'מתחברים לחדר…'}</h2><p class="lead">${local.joinError ? '' : 'מחפשים את המנחה. אם המשחק טרם נפתח, חכו רגע.'}</p><div class="pstatus ${local.joinError ? 'err' : ''}">${local.joinError ? `לא נמצא חדר עם הקוד <b class="num" dir="ltr">${esc(me.code || '')}</b>. בדקו את הקוד שעל המסך, או שהמנחה טרם פתח את המשחק.` : '<span class="spinner"></span> מנסים שוב…'}</div>${local.joinError ? `<button class="btn btn-ghost" data-action="player-back">חזרה להזנת קוד</button>` : ''}</div></div>`;
  const myRow = state.leaderboard.find(r => r.pid === me.pid);
  const score = myRow ? myRow.score : (state.leaderboard.length ? 0 : null);
  const joined = state.participants.some(p => p.pid === me.pid);
  if (!joined) return `${stageBg()}<div class="pwrap">${head(null)}<div class="pcenter"><div class="plogo">${ICON.mark}</div><h2>מצטרפים…</h2><div class="pstatus"><span class="spinner"></span> שולחים את השם שלך למנחה</div></div></div>`;
  if (state.phase === 'lobby') {
    return `${stageBg()}<div class="pwrap">${head(null)}<div class="pcenter"><div class="plogo">${ICON.mark}</div><h2>הצטרפת!</h2><p class="lead">${esc(state.quizName)}</p><p class="lead">השם שלך מופיע על המסך הגדול. ממתינים לשאלה הראשונה מהמנחה.</p><div class="pstatus"><b class="num">${state.participants.length}</b> ${state.participants.length === 1 ? 'משתתף בחדר' : 'משתתפים בחדר'}</div><div class="waiting-dots"><span></span><span></span><span></span></div></div></div>`;
  }
  const q = state.question; const my = local.acks[q.index]; const pend = local.pending && local.pending.qIndex === q.index ? local.pending : null;
  if (state.phase === 'question' || state.phase === 'locked') {
    const chosen = my != null ? my : (pend && !pend.failed ? pend.option : null);
    const locked = state.phase === 'locked';
    const saveFailed = pend && pend.failed && pend.reason === 'save' && !locked;
    const opts = q.options.map((o, i) => {
      const cls = [i === chosen ? 'selected' : '', chosen != null && i !== chosen ? 'faded' : '', pend && my == null && !pend.failed && i === chosen ? 'sending' : ''].join(' ');
      return `<button class="popt ${cls}" data-i="${i}" style="--i:${i}" data-action="player-answer" data-option="${i}" aria-label="תשובה ${LETTERS[i]}: ${esc(o)}" ${chosen != null || locked ? 'disabled' : ''}><span class="ltr">${LETTERS[i]}</span><span class="txt">${esc(o)}</span><span class="mark">${pend && my == null && !pend.failed && i === chosen ? '<span class="spinner"></span>' : ICON.check}</span></button>`;
    }).join('');
    let foot = '';
    if (my != null) foot = `<div class="ack">${ICON.check} התשובה נקלטה</div>`;
    else if (saveFailed) foot = `<div class="ack warn">התשובה לא נשמרה · <button class="btn btn-sm btn-amber" data-action="player-retry">נסה שוב</button></div>`;
    else if (pend && pend.failed) foot = `<div class="ack warn">המענה כבר ננעל, התשובה לא נקלטה</div>`;
    else if (pend) foot = `<div class="ack pending"><span class="spinner"></span> ${local.offline ? 'מתחבר מחדש, התשובה תישלח מיד…' : pend.retries ? 'אין תגובה מהשרת, מנסים שוב…' : 'שולח…'}</div>`;
    else if (locked) foot = `<div class="ack pending">המענה ננעל · לא נשלחה תשובה</div>`;
    else foot = `<div class="pstatus">בחרו תשובה אחת</div>`;
    return `${stageBg()}<div class="pwrap">${head(score)}<div class="ptop"><div class="qn">שאלה <b class="num">${q.index + 1}</b> מתוך <b class="num">${state.total}</b></div>${timerHtml(state, 'timer ptimer')}</div><div class="pquestion ${q.text.length > 60 ? 'small' : ''}">${q.image ? `<img src="${q.image}" alt="">` : ''}${esc(q.text)}</div><div class="poptions">${opts}</div><div class="pfoot">${foot}</div></div>`;
  }
  if (state.phase === 'reveal' || state.phase === 'leaderboard') {
    const r = state.reveal; const ok = my != null && my === r.correct;
    const opts = q.options.map((o, i) => `<div class="popt ${i === r.correct ? 'correct' : ''} ${my === i && i !== r.correct ? 'wrong' : ''} ${i !== r.correct && my !== i ? 'faded' : ''}" data-i="${i}" style="--i:${i}"><span class="ltr">${LETTERS[i]}</span><span class="txt">${esc(o)}</span><span class="mark">${i === r.correct ? ICON.check : '✕'}</span></div>`).join('');
    const card = my == null ? `<div class="result-card none"><h2>לא ענית הפעם</h2><div class="pts">הניקוד שלך: <b class="num">${score ?? 0}</b></div></div>`
      : ok ? `<div class="result-card ok"><h2>צדקת! ✓</h2><div class="pts">+1 · הניקוד שלך: <b class="num">${score ?? 0}</b></div></div>`
        : `<div class="result-card bad"><h2>לא נכון</h2><div class="pts">הניקוד שלך: <b class="num">${score ?? 0}</b></div></div>`;
    const place = state.phase === 'leaderboard' && myRow ? `<div class="pstatus" style="justify-content:center">המקום שלך כרגע: <b class="num">${myRow.rank}</b> מתוך <b class="num">${state.participants.length}</b></div>` : '';
    return `${stageBg()}<div class="pwrap">${head(score)}${card}${place}${r.explanation ? `<div class="pquestion small" style="font-family:var(--font-body);font-size:.95em;text-align:start">${esc(r.explanation)}</div>` : ''}<div class="poptions">${opts}</div></div>`;
  }
  if (state.phase === 'ended') {
    const rank = myRow ? myRow.rank : '-';
    return `${stageBg()}<div class="pwrap">${head(score)}<div class="pcenter"><p class="lead">המשחק הסתיים</p><div class="place-big num">${rank}<br><small>המקום שלך מתוך ${state.participants.length}</small></div><div class="result-card none" style="width:100%"><div class="pts">סיימת עם <b class="num">${score ?? 0}</b> ${score === 1 ? 'נקודה' : 'נקודות'} מתוך ${state.total}</div></div><button class="btn btn-ghost" data-action="player-back">חזרה למסך ההצטרפות</button></div></div>`;
  }
  return '';
}

/* ===================== app shell & router ===================== */
const app = $('#app');
let current = { destroy: null };
function go(hash) { if (location.hash === '#' + hash) route(); else location.hash = hash; }
function topbar(crumb = '') {
  return `<header class="topbar"><a class="brand" href="#quizzes"><span class="brand-mark">${ICON.mark}</span> קליקרים</a>${crumb ? `<span class="crumb">/ ${crumb}</span>` : ''}<span class="spacer"></span>${NET.online ? `<span class="chip chip-ok">מחובר לשרת</span>` : `<span class="chip chip-demo">דמו · ללא שרת</span>`}</header>`;
}
function route() {
  if (current.destroy) { try { current.destroy(); } catch { } current = { destroy: null }; }
  closeModal();
  const h = (location.hash || '#quizzes').slice(1);
  const views = { quizzes: viewQuizzes, editor: viewEditor, host: viewHost, screen: viewScreen, join: viewJoin, play: viewPlay, demo: viewDemo };
  (views[h] || viewQuizzes)();
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', route);

/* ===================== view: my quizzes ===================== */
function viewQuizzes() {
  const list = loadQuizzes().slice().sort((a, b) => b.updatedAt - a.updatedAt);
  const cards = list.map((qz, i) => {
    const issues = quizIssues(qz); const n = qz.questions.length;
    const status = issues.length ? `<span class="chip chip-warn">טיוטה · ${issues.length} ${issues.length === 1 ? 'שאלה חסרה' : 'שאלות חסרות'}</span>` : `<span class="chip chip-ok">מוכן להפעלה</span>`;
    return `<article class="quiz-card" style="--i:${i}"><h3>${esc(qz.name) || '<span style="color:var(--muted)">חידון ללא שם</span>'}</h3>
      <div class="meta"><span>${n} ${n === 1 ? 'שאלה' : 'שאלות'}</span>${status}${qz.sample ? '<span class="chip">דוגמה</span>' : ''}</div>
      <div class="actions"><button class="btn btn-primary" data-action="start-game" data-id="${qz.id}">▶ הפעלת משחק</button><button class="btn" data-action="edit-quiz" data-id="${qz.id}">עריכה</button><button class="btn" data-action="dup-quiz" data-id="${qz.id}">שכפול</button><button class="btn btn-ghost btn-danger" data-action="del-quiz" data-id="${qz.id}">מחיקה</button></div></article>`;
  }).join('');
  app.innerHTML = `${topbar()}<main class="page">
    <div class="page-head"><div><h1>החידונים שלי</h1><p class="sub">כתבו שאלות, פתחו חדר, והקהל עונה מהטלפון. <a href="#demo" style="color:var(--teal)">הדגמה חיה של המסכים</a></p></div><button class="btn btn-primary btn-lg" data-action="new-quiz">＋ חידון חדש</button></div>
    ${cards ? `<div class="quiz-grid">${cards}</div>` : `<div class="empty">אין עדיין חידונים. לחצו על ״חידון חדש״ כדי להתחיל.</div>`}
    ${NET.online ? `<section class="card event-links"><h2>הקישורים לאירוע</h2>
      <div class="event-link"><div><b>קישור מנחה</b> <span class="hint">רק לכם · במחשב או בטלפון · פותח את ״החידונים שלי״ עם אותם חידונים בכל מכשיר. אל תשלחו אותו לקהל.</span></div><div class="link-row"><input class="input" readonly value="${esc(hostLink())}" id="host-link"><button class="btn btn-sm" data-action="copy-text" data-target="host-link">העתק</button></div></div>
      <div class="event-link"><div><b>קישור משתתפים</b> <span class="hint">לכל הקהל · בדפדפן של הטלפון · קוד חדר + שם, בלי חשבון ובלי התקנה.</span></div><div class="link-row"><input class="input" readonly value="${esc(joinBase())}" id="join-base-link"><button class="btn btn-sm" data-action="copy-text" data-target="join-base-link">העתק</button></div></div></section>` : ''}
    <p class="hint" style="margin-top:20px">${NET.online ? 'החידונים נשמרים בשרת. כדי לראות אותם ממכשיר אחר, פתחו שם את קישור המנחה.' : 'בדמו ללא שרת החידונים נשמרים בדפדפן הזה בלבד.'}</p></main>`;
}

/* ===================== view: editor ===================== */
const ED = { quiz: null, qi: 0, saveTimer: null, undo: null };
/* every save sends the whole current quiz; the promise resolves true once the server confirmed this state (or at once offline) */
function edSave() { if (!ED.quiz) return Promise.resolve(true); clearTimeout(ED.saveTimer); ED.saveTimer = null; return upsertQuiz(ED.quiz); }
function edSaveSoon() { clearTimeout(ED.saveTimer); ED.saveTimer = setTimeout(edSave, 400); }
function edStatusHtml(status = SAVER.status, err = SAVER.error) {
  if (!NET.online) return `<span class="save-status ok">נשמר בדפדפן</span>`;
  if (ED.saveTimer) status = 'pending';
  if (status === 'saving') return `<span class="save-status busy"><span class="spinner"></span> שומר…</span>`;
  if (status === 'saved') return `<span class="save-status ok">נשמר ✓</span>`;
  if (status === 'pending') return `<span class="save-status">שינויים לא נשמרו עדיין…</span>`;
  if (status === 'error' || status === 'stale') return `<span class="save-status err">${esc(err || 'השמירה נכשלה')} · <button class="btn btn-sm btn-amber" data-action="ed-retry">נסה שוב</button></span>`;
  return `<span class="save-status"></span>`;
}
function edPaintStatus() { const el = $('#save-status'); if (el) el.innerHTML = edStatusHtml(); const b = $('#ed-save-btn'); if (b) { b.disabled = SAVER.status === 'saving'; b.textContent = SAVER.status === 'saving' ? 'שומר…' : 'שמור שאלה'; } }
function viewEditor() {
  const id = DB.get(K.currentQuiz); ED.quiz = id ? getQuiz(id) : null;
  if (!ED.quiz) { go('quizzes'); return; }
  ED.qi = clamp(DB.get(K.currentQ, 0), 0, ED.quiz.questions.length - 1);
  app.innerHTML = `${topbar('עורך חידון')}<main class="page">
    <div class="page-head"><div style="flex:1;min-width:260px"><label class="sr-only" for="quiz-name">שם החידון</label><input id="quiz-name" class="input input-title" placeholder="שם החידון" value="${esc(ED.quiz.name)}" data-field="quiz-name"><div id="save-status" class="save-status-row">${edStatusHtml()}</div></div>
      <div class="row"><button class="btn" data-action="back-list">לרשימה</button><button class="btn btn-teal" data-action="start-game" data-id="${ED.quiz.id}">▶ הפעלת משחק</button></div></div>
    <div class="editor"><aside class="editor-side" id="ed-side"></aside><section id="ed-form"></section></div></main>`;
  renderEdSide(); renderEdForm();
  const onStatus = () => edPaintStatus(); SAVER.listeners.add(onStatus);
  const tick = setInterval(edPaintStatus, 500);
  current.destroy = () => { SAVER.listeners.delete(onStatus); clearInterval(tick); if (ED.saveTimer) edSave(); };
}
function renderEdSide() {
  const side = $('#ed-side'); if (!side) return; const open = side.classList.contains('open');
  const items = ED.quiz.questions.map((q, i) => {
    const iss = questionIssues(q);
    return `<div class="qitem ${i === ED.qi ? 'active' : ''} ${iss.length ? 'invalid' : ''}" role="button" tabindex="0" data-action="ed-select" data-i="${i}">
      <span class="qnum num">${i + 1}</span><div style="min-width:0"><div class="qtitle ${q.text.trim() ? '' : 'placeholder'}">${esc(q.text.trim()) || 'שאלה ללא נוסח'}</div><div class="qsub"><span class="num">${q.seconds} שנ׳</span>${iss.length ? `<span style="color:var(--amber)">· ${iss.length === 1 ? 'פרט חסר' : iss.length + ' פרטים חסרים'}</span>` : '<span style="color:var(--teal)">· מלאה</span>'}</div></div>
      <div class="qtools"><button class="btn btn-icon" title="למעלה" data-action="ed-move" data-i="${i}" data-d="-1" ${i === 0 ? 'disabled' : ''}>↑</button><button class="btn btn-icon" title="למטה" data-action="ed-move" data-i="${i}" data-d="1" ${i === ED.quiz.questions.length - 1 ? 'disabled' : ''}>↓</button><button class="btn btn-icon" title="שכפול" data-action="ed-dup" data-i="${i}">⧉</button><button class="btn btn-icon btn-danger" title="מחיקה" data-action="ed-del" data-i="${i}">✕</button></div></div>`;
  }).join('');
  const bad = quizIssues(ED.quiz).length;
  side.innerHTML = `<button class="btn drawer-toggle btn-block" data-action="ed-drawer">${open ? 'הסתר' : 'הצג'} שאלות (${ED.quiz.questions.length})</button>
    <div class="qlist-wrap"><div class="row row-between" style="margin-bottom:8px"><strong>סדר השאלות</strong><span class="hint">${bad ? `<span style="color:var(--amber)">${bad} חסרות</span>` : 'כולן מלאות'}</span></div><div class="qlist">${items}</div><button class="btn btn-block" style="margin-top:10px" data-action="ed-add">＋ הוסף שאלה</button><button class="btn btn-block btn-ghost" style="margin-top:8px" data-action="ed-import">⤓ ייבוא שאלות מטקסט</button></div>`;
}
/* ---- import questions from pasted text ----
   One paragraph per question (blank line between questions). First line: the question. Then one option per line;
   the correct one starts (or ends) with * or ✓. Optional lines: "הסבר: …", "זמן: 30", "תשובה: …" (names the correct option,
   or becomes the only option when no options were given). A one-line form also works: שאלה | אפשרות | *נכונה | אפשרות */
const IMPORT_EXAMPLE = `באיזו שנה נולד סבא?\n1950\n*1952\n1955\n1960\nהסבר: סבא נולד בחורף 1952.\n\nמי אמר ״נמאס לי מהחומוס״?\nדודי | *אבא | ארי | שרה\n\nכמה נרות מדליקים בלילה האחרון של חנוכה?\nתשובה: שמונה`;
function parseImport(text) {
  const blocks = String(text || '').replace(/\r/g, '').split(/\n[ \t]*\n+/).map(b => b.trim()).filter(Boolean);
  const bullet = /^(?:[-•–]\s*|[א-ד][.)׳']\s*|[a-dA-D][.)]\s*|\d{1,2}[.)]\s+)/;
  const markHead = /^[*✓✔]\s*/, markTail = /\s*(?:[*✓✔]|\(נכון\)|\(נכונה\))\s*$/;
  return blocks.map(b => {
    const lines = b.split('\n').map(l => l.trim()).filter(Boolean);
    const q = newQuestion(); q.options = []; let answer = null;
    const first = lines.shift();
    if (first.includes('|')) { const parts = first.split('|').map(s => s.trim()).filter(Boolean); q.text = parts.shift(); lines.unshift(...parts); } else q.text = first;
    q.text = q.text.replace(/^(?:שאלה\s*\d*\s*[:.)]\s*|\d{1,2}[.)]\s+)/, '');
    for (const raw of lines) {
      let m;
      if ((m = raw.match(/^(?:הסבר|explanation)\s*[:：]\s*(.+)$/i))) { q.explanation = m[1].trim(); continue; }
      if ((m = raw.match(/^(?:זמן|שניות|time)\s*[:：]\s*(\d+)/i))) { q.seconds = clamp(Number(m[1]), 5, 300); continue; }
      if ((m = raw.match(/^(?:תשובה(?:\s*נכונה)?|נכון|answer)\s*[:：]\s*(.+)$/i))) { answer = m[1].trim().replace(markTail, '').replace(markHead, ''); continue; }
      const parts = raw.includes('|') ? raw.split('|').map(s => s.trim()) : [raw];
      for (let t of parts) {
        t = t.replace(bullet, ''); let correct = false;
        if (markHead.test(t)) { correct = true; t = t.replace(markHead, ''); }
        if (markTail.test(t)) { correct = true; t = t.replace(markTail, ''); }
        t = t.trim(); if (!t || q.options.length >= 4) continue;
        q.options.push({ text: t }); if (correct) q.correct = q.options.length - 1;
      }
    }
    if (answer != null) { const i = q.options.findIndex(o => o.text === answer); if (i >= 0) q.correct = i; else if (!q.options.length) { q.options.push({ text: answer }); q.correct = 0; } else if (q.correct == null && q.options.length < 4) { q.options.push({ text: answer }); q.correct = q.options.length - 1; } }
    while (q.options.length < 2) q.options.push({ text: '' });
    return q;
  });
}
function renderImportPreview(qs) {
  if (!qs.length) return `<div class="empty" style="padding:18px">הדביקו טקסט כדי לראות תצוגה מקדימה.</div>`;
  const bad = qs.filter(q => questionIssues(q).length).length;
  return `<div class="row row-between" style="margin-bottom:8px"><strong>${qs.length} ${qs.length === 1 ? 'שאלה' : 'שאלות'}</strong><span class="hint">${bad ? `<span style="color:var(--amber)">${bad} ${bad === 1 ? 'טיוטה להשלמה' : 'טיוטות להשלמה'}</span>` : 'כולן מלאות'}</span></div>
    <ol class="import-preview">${qs.map(q => { const iss = questionIssues(q); return `<li class="${iss.length ? 'invalid' : ''}"><div class="t">${esc(q.text) || '<span class="hint">שאלה ללא נוסח</span>'}</div><ul>${q.options.map((o, i) => `<li class="${q.correct === i ? 'correct' : ''}"><span class="ltr">${LETTERS[i]}</span>${esc(o.text) || '<span class="hint">—</span>'}${q.correct === i ? ' ✓' : ''}</li>`).join('')}</ul><div class="qsub"><span class="num">${q.seconds} שנ׳</span>${q.explanation ? ` · הסבר: ${esc(q.explanation)}` : ''}${iss.length ? ` · <span style="color:var(--amber)">${iss.join(', ')}</span>` : ''}</div></li>`; }).join('')}</ol>`;
}
function renderEdForm() {
  const q = ED.quiz.questions[ED.qi]; const form = $('#ed-form'); if (!form || !q) return;
  const opts = q.options.map((o, i) => `<div class="opt-row"><span class="opt-letter" data-i="${i}">${LETTERS[i]}</span>
    <input class="input" placeholder="אפשרות ${LETTERS[i]}" value="${esc(o.text)}" data-field="opt" data-i="${i}" aria-label="אפשרות ${LETTERS[i]}">
    <button class="correct-toggle ${q.correct === i ? 'on' : ''}" data-action="ed-correct" data-i="${i}" aria-pressed="${q.correct === i}"><span class="dot">${q.correct === i ? '✓' : ''}</span><span class="lbl">${q.correct === i ? 'התשובה הנכונה' : 'סמן כנכונה'}</span></button>
    <button class="btn btn-icon opt-remove" title="הסר אפשרות" data-action="ed-opt-del" data-i="${i}" ${q.options.length <= 2 ? 'disabled' : ''}>✕</button></div>`).join('');
  const iss = questionIssues(q);
  form.innerHTML = `<div class="card">
    <div class="row row-between" style="margin-bottom:14px"><h2 style="font-size:1.5rem">שאלה ${ED.qi + 1} <span class="hint">מתוך ${ED.quiz.questions.length}</span></h2><div class="issues" id="ed-issues">${iss.map(x => `<span class="issue">${x}</span>`).join('')}</div></div>
    <div class="field"><label for="q-text">נוסח השאלה</label><textarea id="q-text" class="input input-xl" rows="3" placeholder="מה השאלה שלכם?" data-field="q-text">${esc(q.text)}</textarea></div>
    <div class="field"><span class="label">אפשרויות תשובה (2 עד 4) · סמנו תשובה נכונה אחת</span><div class="options-edit" id="opts">${opts}</div>${q.options.length < 4 ? `<div><button class="btn btn-sm" data-action="ed-opt-add">＋ הוסף אפשרות</button></div>` : ''}</div>
    <div class="grid-2">
      <div class="field"><label for="q-seconds">זמן למענה</label><div class="seconds-input"><input id="q-seconds" class="input num" type="number" min="5" max="300" step="5" value="${q.seconds}" data-field="q-seconds"><span>שניות</span></div><span class="hint">ברירת מחדל 20 שניות. אפשר לשנות לכל שאלה.</span></div>
      <div class="field"><label for="q-image">תמונה לשאלה (לבחירה)</label><div class="img-drop">${q.image ? `<img src="${q.image}" alt=""><button class="btn btn-sm btn-ghost" data-action="ed-img-del">הסר תמונה</button>` : `<label class="btn btn-sm" for="q-image">בחר תמונה</label><input id="q-image" class="sr-only" type="file" accept="image/*" data-field="q-image"><span class="hint">תוצג ליד השאלה במקרן ובטלפון</span>`}</div></div>
    </div>
    <div class="field"><label for="q-explain">הסבר קצר אחרי החשיפה (לבחירה)</label><textarea id="q-explain" class="input" rows="2" placeholder="למה זו התשובה הנכונה?" data-field="q-explain">${esc(q.explanation)}</textarea></div>
    <div class="editor-actions"><button class="btn btn-primary" id="ed-save-btn" data-action="ed-save">שמור שאלה</button><button class="btn" data-action="ed-save-add">שמור והוסף עוד שאלה</button><button class="btn btn-ghost" data-action="ed-preview">תצוגה מקדימה</button><span class="spacer"></span><button class="btn btn-ghost btn-danger" data-action="ed-del" data-i="${ED.qi}">מחק שאלה</button></div>
    <p class="hint" style="margin-top:12px">השינויים נשמרים אוטומטית כטיוטה. אפשר לצאת ולחזור אחר כך.</p></div>`;
  edPaintStatus();
}
function edUpdateIssues() {
  const q = ED.quiz.questions[ED.qi]; const iss = questionIssues(q);
  const el = $('#ed-issues'); if (el) el.innerHTML = iss.map(x => `<span class="issue">${x}</span>`).join('');
  renderEdSide();
}
function previewQuestion(q, quizName) {
  const snap = snapshotQuiz({ questions: [q] })[0];
  if (!snap.options.length) snap.options = ['', ''];
  const fake = { code: '482913', quizName, phase: 'question', total: ED.quiz ? ED.quiz.questions.length : 1, qIndex: 0, openedAt: Date.now(), closesAt: Date.now() + snap.seconds * 1000, participants: [{ pid: 'me', name: 'אתם' }, ...BOT_NAMES.slice(0, 23).map((n, i) => ({ pid: 'b' + i, name: n }))], answeredCount: 18, question: { index: ED.qi, text: snap.text || 'נוסח השאלה יופיע כאן', options: snap.options.map(o => o || '…'), seconds: snap.seconds, image: snap.image }, reveal: null, leaderboard: [] };
  fake.total = Math.max(fake.total, ED.qi + 1);
  const me = { pid: 'me', name: 'אתם' };
  const back = openModal(`<div class="row row-between" style="margin-bottom:10px"><h2>תצוגה מקדימה</h2><div class="preview-tabs"><button class="btn btn-sm on" data-pv="phone">טלפון</button><button class="btn btn-sm" data-pv="screen">מקרן</button><button class="btn btn-sm" data-pv="reveal">חשיפה</button></div></div>
    <div id="pv-body"></div><div class="modal-actions"><button class="btn" data-action="modal-close">סגור</button></div>`, { wide: true });
  const body = $('#pv-body', back);
  const draw = (mode) => {
    $$('[data-pv]', back).forEach(b => b.classList.toggle('on', b.dataset.pv === mode));
    if (mode === 'phone') body.innerHTML = `<div class="frame-phone"><div class="player">${renderPlayer(fake, me, { acks: {}, pending: null })}</div></div>`;
    else if (mode === 'screen') body.innerHTML = `<div class="frame-projector"><div class="screen">${renderScreen(fake)}</div></div>`;
    else { const counts = snap.options.map((_, i) => i === snap.correct ? 11 : [4, 2, 1][i % 3]); const rv = { ...fake, phase: 'reveal', reveal: { correct: Math.max(0, snap.correct), counts, explanation: snap.explanation } }; body.innerHTML = `<div class="frame-projector"><div class="screen">${renderScreen(rv)}</div></div>`; animateBars(body); }
    updateTimers(body, fake);
  };
  draw('phone');
  $$('[data-pv]', back).forEach(b => b.addEventListener('click', () => draw(b.dataset.pv)));
  const t = setInterval(() => { if (!document.body.contains(back)) return clearInterval(t); updateTimers(back, fake); if (fake.closesAt - Date.now() <= 0) { fake.openedAt = Date.now(); fake.closesAt = Date.now() + snap.seconds * 1000; } }, 200);
}
async function readImage(file) {
  const url = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(file); });
  const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
  const max = 1280; const s = Math.min(1, max / Math.max(img.width, img.height));
  const c = document.createElement('canvas'); c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.82);
}
function startGame(id) {
  const quiz = getQuiz(id); if (!quiz) return;
  const issues = quizIssues(quiz);
  if (issues.length || !quiz.questions.length) {
    const rows = issues.map(x => `<li class="issue-row"><div><b>שאלה ${x.index + 1}</b>${quiz.questions[x.index].text.trim() ? ` · ${esc(quiz.questions[x.index].text.trim().slice(0, 40))}` : ''}<div class="issues" style="margin-top:4px">${x.issues.map(s => `<span class="issue">${s}</span>`).join('')}</div></div><button class="btn btn-sm" data-action="fix-first" data-id="${id}" data-i="${x.index}">לעריכה</button></li>`).join('');
    openModal(`<h2>החידון עדיין לא מוכן</h2><p class="hint">אפשר לשמור טיוטה, אבל כדי לפתוח משחק צריך להשלים בכל שאלה את הפרטים האלה:</p><ul class="issue-list">${rows || '<li>אין שאלות בחידון</li>'}</ul>
      <div class="modal-actions"><button class="btn btn-primary" data-action="fix-first" data-id="${id}" data-i="${issues[0] ? issues[0].index : 0}">לעריכת השאלה הראשונה שחסרה</button><button class="btn" data-action="modal-close">ביטול</button></div>`);
    return;
  }
  if (NET.online) {
    toast('פותחים חדר…');
    persistQuiz(quiz).then(ok => { if (!ok) throw new Error('החידון לא נשמר בשרת, נסו שוב'); return NET.createRoom(quiz.id); }).then(({ code, hostToken }) => {
      DB.set(K.hostRoom, code); DB.set(K.hostToken(code), hostToken);
      if (hostEngine) { hostEngine.destroy(); hostEngine = null; }
      go('host');
    }).catch(e => toast((e && e.message) || 'לא ניתן לפתוח חדר, בדקו את החיבור', 'err'));
    return;
  }
  const room = createRoom(quiz);
  DB.set(K.room(room.code), room); DB.set(K.hostRoom, room.code);
  go('host');
}

/* ===================== view: host console ===================== */
let hostEngine = null;  // the host's live room
let demoEngine = null;  // the demo page's own room: never the same object as hostEngine, so the demo cannot touch a live game
function getHostEngine() {
  const code = DB.get(K.hostRoom); if (!code) return null;
  if (hostEngine && hostEngine.code === code && hostEngine.alive !== false) return hostEngine;
  if (hostEngine) hostEngine.destroy();
  if (NET.online) { const token = DB.get(K.hostToken(code)); if (!token) return null; hostEngine = new RemoteHost(code, token); return hostEngine; }
  const room = DB.get(K.room(code)); if (!room) return null;
  hostEngine = new HostEngine(room); hostEngine.code = code; return hostEngine;
}
/* host actions (h-*) drive the demo's engine on the demo page and the live engine everywhere else */
const activeEngine = () => location.hash === '#demo' ? demoEngine : hostEngine;
function viewHost() {
  const eng = getHostEngine();
  if (!eng) { app.innerHTML = `${topbar('מסך המנחה')}<div class="center-box"><div class="card"><h2>אין משחק פעיל</h2><p class="hint" style="margin:10px 0 18px">הפעילו משחק מרשימת החידונים.</p><a class="btn btn-primary" href="#quizzes">לרשימת החידונים</a></div></div>`; return; }
  app.innerHTML = `${topbar('מסך המנחה')}<main class="page"><div class="host"><div id="host-main"><div class="card"><div class="pstatus"><span class="spinner" style="width:18px;height:18px;border-width:3px"></span> מתחברים לחדר…</div></div></div><aside id="host-side" class="card"></aside></div></main>`;
  let mini = null;
  const unsub = eng.subscribe(room => {
    if (!room) {
      if (eng.revoked) { $('#host-main').innerHTML = `<div class="card"><h2>הניהול עבר למכשיר אחר</h2><p class="hint" style="margin:10px 0 18px">החדר <b class="num">${eng.code}</b> מנוהל עכשיו מהטלפון. המסך הזה כבר לא שולט במשחק, אבל מסך ההקרנה ממשיך לעבוד כרגיל.</p><div class="row"><a class="btn btn-teal" href="${esc(screenUrl(eng.code))}">פתח מסך הקרנה כאן</a><a class="btn" href="#quizzes">לרשימת החידונים</a></div></div>`; $('#host-side').innerHTML = ''; }
      else if (eng.noRoom) $('#host-main').innerHTML = `<div class="card"><h2>החדר לא נמצא</h2><p class="hint" style="margin:10px 0 18px">ייתכן שהחדר נסגר. פתחו משחק חדש מרשימת החידונים.</p><a class="btn btn-primary" href="#quizzes">לרשימת החידונים</a></div>`;
      return;
    }
    renderHost(room, eng); const st = eng.publicState(); const mp = $('#host-mini .screen'); if (mp && st) { if (!mini || mini.root !== mp) mini = new ScreenView(mp, { confetti: false }); mini.update(st); }
  });
  const t = setInterval(() => { const r = eng.room; if (!r) return; const el = $('#host-left'); if (el && r.phase === 'question') el.textContent = Math.max(0, Math.ceil((r.closesAt - now()) / 1000)); const mp = $('#host-mini'); const st = eng.publicState(); if (mp && st) updateTimers(mp, st); }, 250);
  current.destroy = () => { unsub(); clearInterval(t); };
}
function renderHost(room, eng) {
  const main = $('#host-main'), side = $('#host-side'); if (!main) return;
  const n = Object.keys(room.participants).length; const a = Object.keys(room.answers[room.qIndex] || {}).length;
  const q = room.questions[room.qIndex]; const last = room.qIndex + 1 >= room.questions.length;
  const phases = PHASES.filter(p => p[0] !== 'leaderboard').map(([k, l]) => `<span class="${room.phase === k || (k === 'reveal' && room.phase === 'leaderboard') ? 'on' : ''}">${l}</span>`).join('');
  /* one primary action per phase, always first; the rest are secondary */
  let controls = '';
  if (room.phase === 'lobby') controls = `<button class="btn btn-primary btn-lg" data-action="h-open" ${!room.questions.length ? 'disabled' : ''}>פתח שאלה <span class="k">${n} ${n === 1 ? 'משתתף' : 'משתתפים'} בחדר</span></button>`;
  else if (room.phase === 'question') controls = `<button class="btn btn-amber btn-lg" data-action="h-lock">נעל מענה <span class="k num" id="host-left">${Math.max(0, Math.ceil((room.closesAt - now()) / 1000))}</span></button><button class="btn" data-action="h-reveal">חשוף תוצאות <span class="k">נועל וחושף</span></button>`;
  else if (room.phase === 'locked') controls = `<button class="btn btn-teal btn-lg" data-action="h-reveal">חשוף תוצאות <span class="k">${a} מתוך ${n} ענו</span></button>`;
  else if (room.phase === 'reveal') controls = `<button class="btn btn-primary btn-lg" data-action="h-next">${last ? 'סיים משחק · פודיום' : `השאלה הבאה <span class="k">${room.qIndex + 2} מתוך ${room.questions.length}</span>`}</button><button class="btn" data-action="h-board">הצג דירוג</button>`;
  else if (room.phase === 'leaderboard') controls = `<button class="btn btn-primary btn-lg" data-action="h-next">${last ? 'סיים משחק · פודיום' : `השאלה הבאה <span class="k">${room.qIndex + 2} מתוך ${room.questions.length}</span>`}</button><button class="btn" data-action="h-back-reveal">חזרה לתוצאות</button>`;
  else if (room.phase === 'ended') controls = `<button class="btn btn-primary" data-action="h-again" data-id="${room.quizId}">משחק חדש עם אותו חידון</button><a class="btn" href="#quizzes">חזרה לחידונים</a>`;
  if (room.phase !== 'ended' && room.phase !== 'lobby') controls += `<button class="btn btn-ghost btn-danger btn-sm" data-action="h-end">סיים משחק עכשיו</button>`;
  const participantUrl = joinUrl(room.code);
  const projectorUrl = screenUrl(room.code);
  main.innerHTML = `<div class="card room-card"><div class="room-code num">${room.code}</div><div>
      <h2 style="font-size:1.5rem">${esc(room.quizName)}</h2><p class="hint" style="margin:4px 0 0">הקהל פותח את קישור המשתתפים של החדר או סורק את ה־QR שבטלוויזיה, ומקליד שם.</p>
      <div class="host-links"><a class="btn btn-teal btn-lg" id="open-screen" href="${esc(projectorUrl)}" target="_blank" rel="noopener">📺 פתח מסך הקרנה</a>${NET.online && room.phase !== 'ended' ? `<button class="btn" data-action="h-handoff">📱 העבר ניהול לטלפון</button>${room.transferPending ? '<span class="chip chip-warn">קישור העברה פעיל</span>' : ''}` : ''}</div>
      <p class="hint" style="margin:0 0 8px">״פתח מסך הקרנה״ פותח חלון נפרד, במחשב שמחובר למקרן. הוא ממשיך לעבוד גם אם תעבירו את הניהול לטלפון.</p>
      <div class="link-row"><input class="input" type="url" dir="ltr" readonly aria-label="קישור ישיר למשתתפים" value="${esc(participantUrl)}" id="join-link"><button class="btn" data-action="copy-text" data-target="join-link">העתק קישור משתתפים</button></div>
      ${NET.online ? `<div class="link-row" style="margin-top:8px"><input class="input" type="url" dir="ltr" readonly aria-label="קישור ישיר למסך הטלוויזיה" value="${esc(projectorUrl)}" id="projector-link"><button class="btn" data-action="copy-text" data-target="projector-link">העתק קישור לטלוויזיה</button></div>` : ''}
      </div></div>
    <div class="card" style="margin-top:16px"><div class="row row-between"><div class="phase-strip">${phases}</div><span class="chip">${phaseLabel(room.phase)}${room.qIndex >= 0 ? ` · שאלה ${room.qIndex + 1}/${room.questions.length}` : ''}</span></div>
      <div class="stat-row" style="margin:16px 0"><div class="stat"><div class="v num">${n}</div><div class="l">הצטרפו</div></div><div class="stat"><div class="v num">${room.qIndex >= 0 ? a : '–'}</div><div class="l">ענו לשאלה הנוכחית</div></div><div class="stat"><div class="v num">${room.revealedUpTo + 1}</div><div class="l">שאלות נחשפו</div></div></div>
      ${q ? `<div class="host-q"><div class="t">${room.qIndex + 1}. ${esc(q.text)}</div><ol>${q.options.map((o, i) => `<li data-i="${i}" class="${i === q.correct ? 'correct' : ''}"><span class="ltr">${LETTERS[i]}</span>${esc(o)}${i === q.correct ? ' ✓' : ''}</li>`).join('')}</ol></div>` : `<div class="host-q"><div class="t">השאלה הראשונה: ${esc(room.questions[0]?.text || '')}</div></div>`}
      <div class="controls host-controls" style="margin-top:16px">${controls}</div></div>`;
  const answered = room.answers[room.qIndex] || {};
  side.innerHTML = `<h3 style="font-size:1.2rem;margin-bottom:10px">תצוגת המקרן</h3><div class="mini-preview" id="host-mini"><div class="screen"></div></div>
    <h3 style="font-size:1.2rem;margin:18px 0 10px">משתתפים <span class="hint">(${n})</span></h3><div class="plist">${Object.entries(room.participants).map(([pid, p]) => `<span class="chip ${answered[pid] != null ? 'answered' : ''}">${esc(p.name)}${answered[pid] != null ? ' ✓' : ''}</span>`).join('') || '<span class="hint">עדיין אין משתתפים</span>'}</div>`;
}

/* ===================== view: projector ===================== */
function viewScreen() {
  const code = DB.get('klikerim.screenRoom') || DB.get(K.hostRoom);
  if (NET.online && !code) {
    app.innerHTML = `<div class="screen screen-full">${stageBg()}<div class="center-box" style="position:relative"><form class="card" id="screen-form"><h2>מסך הקרנה</h2><p class="hint" style="margin:8px 0 16px">הקלידו את קוד החדר שמופיע אצל המנחה.</p><label class="sr-only" for="screen-code">קוד חדר</label><input id="screen-code" class="input input-title num" inputmode="numeric" maxlength="6" placeholder="000000" style="text-align:center;letter-spacing:.2em;direction:ltr" required><button class="btn btn-primary btn-block" style="margin-top:12px" type="submit">הצג</button></form></div></div>`;
    $('#screen-form').addEventListener('submit', e => { e.preventDefault(); const c = $('#screen-code').value.replace(/\D/g, ''); if (c.length !== 6) { toast('קוד החדר הוא 6 ספרות', 'err'); return; } DB.set('klikerim.screenRoom', c); viewScreen(); });
    return;
  }
  app.innerHTML = `<div class="screen screen-full" id="screen-root">${renderScreen(null)}</div>`;
  const root = $('#screen-root'); const sv = new ScreenView(root);
  const f = new Follower({ code, onState: st => sv.update(st), onNoRoom: () => { root.innerHTML = renderScreen(null, { mePid: 'noRoom' }) + `<div style="position:absolute;bottom:4cqmin;inset-inline:0;text-align:center"><button class="btn" data-action="screen-reset">הזנת קוד אחר</button></div>`; } });
  const t = setInterval(() => { if (f.state) updateTimers(root, f.state); }, 200);
  const onKey = e => { if (e.key === 'q' || e.key === 'Q' || e.key === '/' || (e.key === 'Escape' && SCREEN.qrZoom)) actions['screen-qr'](); };
  document.addEventListener('keydown', onKey);
  current.destroy = () => { f.destroy(); clearInterval(t); document.removeEventListener('keydown', onKey); };
}

/* ===================== view: join & play ===================== */
function viewJoin() {
  const last = DB.get(K.lastJoin, {}) || {};
  app.innerHTML = `<div class="player player-full">${stageBg()}<div class="pwrap"><div class="phead"><div class="me"><span class="brand-mark" style="width:28px;height:28px">${ICON.mark}</span><span>קליקרים</span></div></div>
    <div class="pcenter"><div class="plogo">${ICON.mark}</div><h2>הצטרפות לחידון</h2><p class="lead">הקלידו את קוד החדר שמופיע על המסך הגדול ובחרו שם.</p>
    <form class="pform" id="join-form"><label class="sr-only" for="join-code">קוד חדר</label><input id="join-code" class="input code num" inputmode="numeric" pattern="[0-9]*" maxlength="6" placeholder="000000" autocomplete="off" value="${esc(last.code || '')}" required>
    <label class="sr-only" for="join-name">השם שלך</label><input id="join-name" class="input" maxlength="20" placeholder="השם שלך" autocomplete="nickname" value="${esc(last.name || '')}" required>
    <button class="btn btn-primary" type="submit">הצטרפות</button></form>${NET.online ? '' : '<a class="btn btn-ghost btn-sm" href="#quizzes">אני המנחה</a>'}</div></div></div>`;
  $('#join-form').addEventListener('submit', e => {
    e.preventDefault();
    const code = $('#join-code').value.replace(/\D/g, ''); const name = $('#join-name').value.trim();
    if (code.length !== 6) { toast('קוד החדר הוא 6 ספרות', 'err'); return; }
    if (!name) { toast('בחרו שם', 'err'); return; }
    const me = DB.get(K.me(code)) || { pid: uid(), acks: {} }; me.name = name; me.code = code;
    DB.set(K.me(code), me); DB.set(K.lastJoin, { code, name });
    go('play');
  });
}
const PLAY = { me: null, local: null, follower: null, root: null, state: null };
function viewPlay() {
  const last = DB.get(K.lastJoin); const me = last ? DB.get(K.me(last.code)) : null;
  if (!me) { go('join'); return; }
  PLAY.me = me; PLAY.local = { acks: me.acks || {}, pending: null, joinError: false, offline: NET.online && CONN.down };
  app.innerHTML = `<div class="player player-full" id="play-root"></div>`;
  PLAY.root = $('#play-root'); PLAY.state = null;
  const draw = () => { if (PLAY.root) paintPhone(PLAY.root, renderPlayer(PLAY.state, PLAY.me, PLAY.local), PLAY.state); };
  let joinSent = 0; let lastPhase = '';
  PLAY.follower = new Follower({ code: me.code, pid: me.pid, onState: st => {
    PLAY.state = st; PLAY.local.joinError = false;
    if (!st.participants.some(p => p.pid === me.pid) && Date.now() - joinSent > 1200) { joinSent = Date.now(); Bus.send({ type: 'join', code: me.code, pid: me.pid, name: me.name }); }
    if (st.phase === 'reveal' && lastPhase !== 'reveal' && st.reveal && PLAY.local.acks[st.qIndex] === st.reveal.correct) setTimeout(() => fireConfetti('reveal'), 200);
    lastPhase = st.phase; draw();
  }, onNoRoom: () => { if (!PLAY.state) { PLAY.local.joinError = true; draw(); } }, onConn: up => { PLAY.local.offline = !up; draw(); }, onAck: m => onPlayerAck(m, draw) });
  draw();
  const t0 = Date.now();
  const t = setInterval(() => {
    if (!PLAY.state && Date.now() - t0 > 7000 && !PLAY.local.joinError) { PLAY.local.joinError = true; draw(); }
    playerResend(me.code);
    if (PLAY.state) updateTimers(PLAY.root, PLAY.state);
  }, 250);
  current.destroy = () => { PLAY.follower.destroy(); clearInterval(t); PLAY.root = null; };
}
/* the server's ack is the only thing that turns "שולח…" into "נקלטה": accepted means the vote was written to storage */
function onPlayerAck(m, draw) {
  const L = PLAY.local; const pend = L.pending && L.pending.qIndex === m.qIndex ? L.pending : null;
  if (m.accepted) { L.acks[m.qIndex] = m.option; if (PLAY.me) { PLAY.me.acks = L.acks; if (PLAY.me.code) DB.set(K.me(PLAY.me.code), PLAY.me); } if (pend) L.pending = null; }
  else if (pend) { pend.failed = true; pend.reason = m.reason || 'locked'; }
  draw();
}
/* no ack within 2.5s (or the socket dropped): send the same answer again; the server treats repeats as one vote */
function playerResend(code) {
  const p = PLAY.local.pending; if (!p || p.failed) return;
  if (Date.now() - p.sentAt > 2500 && !CONN.down) { p.retries++; p.sentAt = Date.now(); Bus.send({ type: 'answer', code, pid: PLAY.me.pid, qIndex: p.qIndex, option: p.option }); if (PLAY.root) paintPhone(PLAY.root, renderPlayer(PLAY.state, PLAY.me, PLAY.local), PLAY.state); }
}
function playerAnswer(option) {
  const st = PLAY.state; if (!st || st.phase !== 'question') return;
  if (PLAY.local.acks[st.qIndex] != null || (PLAY.local.pending && PLAY.local.pending.qIndex === st.qIndex && !PLAY.local.pending.failed)) return;
  PLAY.local.pending = { qIndex: st.qIndex, option, sentAt: Date.now(), retries: 0, failed: false, reason: null };
  Bus.send({ type: 'answer', code: PLAY.me.code, pid: PLAY.me.pid, qIndex: st.qIndex, option });
  paintPhone(PLAY.root, renderPlayer(st, PLAY.me, PLAY.local), st);
}

/* ===================== view: demo (all three screens in one page) ===================== */
async function viewDemo() {
  let quiz = getQuiz(DB.get(K.currentQuiz)) || loadQuizzes().find(q => !quizIssues(q).length);
  if (!quiz) { await seedSample(); quiz = loadQuizzes()[0]; }
  if (!quiz || quizIssues(quiz).length) quiz = loadQuizzes().find(q => !quizIssues(q).length) || quiz;
  if (!quiz) { go('quizzes'); return; }
  app.innerHTML = `${topbar('הדגמה חיה')}<main class="page"><div class="card"><div class="pstatus"><span class="spinner" style="width:18px;height:18px;border-width:3px"></span> פותחים חדר להדגמה…</div></div></main>`;
  /* the demo gets a room of its own (K.demoRoom, demoEngine); the host's live room (K.hostRoom, hostEngine) is left untouched */
  let code;
  if (NET.online) {
    try { const ok = await persistQuiz(quiz); if (!ok) throw new Error('החידון לא נשמר בשרת'); const r = await NET.createRoom(quiz.id, true); code = r.code; DB.set(K.hostToken(code), r.hostToken); }
    catch (e) { toast((e && e.message) || 'לא ניתן לפתוח חדר', 'err'); go('quizzes'); return; }
  } else { const room = createRoom(quiz); DB.set(K.room(room.code), room); code = room.code; }
  DB.set(K.demoRoom, code);
  if (location.hash !== '#demo') return;
  if (demoEngine) { demoEngine.destroy(); demoEngine = null; }
  if (NET.online) demoEngine = new RemoteHost(code, DB.get(K.hostToken(code)));
  else { demoEngine = new HostEngine(DB.get(K.room(code))); demoEngine.code = code; }
  const eng = demoEngine; eng.addBots(11); eng.setBotsAuto(true);
  const room = { code };
  const me = { pid: 'demo-' + uid(), name: 'אתם', code: room.code, acks: {} };
  app.innerHTML = `${topbar('הדגמה חיה')}<main class="page">
    <div class="page-head"><div><h1>כך זה נראה במשחק</h1><p class="sub">המקרן למעלה, הטלפון שלכם משמאל, ושלט המנחה מימין. 11 משתתפים לדוגמה עונים לבד. אפשר גם לפתוח את <a href="${esc(screenUrl(code))}" target="_blank" style="color:var(--teal)">מסך ההקרנה</a> ואת <a href="${esc(joinUrl(code))}" target="_blank" style="color:var(--teal)">מסך המשתתף</a> בחלונות נפרדים (או בטלפון) עם הקוד <b class="num">${room.code}</b>. ההדגמה רצה בחדר נפרד ולא נוגעת במשחק חי.</p></div></div>
    <div class="frame-projector"><div class="screen" id="demo-screen"></div></div>
    <div class="demo-grid" style="margin-top:24px"><div class="demo-phones"><div class="frame-phone"><div class="player" id="demo-phone"></div></div></div>
      <div class="card"><h3 style="font-size:1.2rem;margin-bottom:12px">שלט המנחה</h3><div class="controls" id="demo-controls"></div><label class="switch" style="margin-top:14px"><input type="checkbox" data-action="h-bots-auto" checked> המשתתפים לדוגמה עונים אוטומטית</label><p class="demo-note" style="margin-top:14px">במשחק אמיתי השלט הזה הוא מסך המנחה בטלפון או במחשב, והמקרן מחובר למחשב אחר.</p></div></div></main>`;
  const screenEl = $('#demo-screen'), phoneEl = $('#demo-phone'), ctrlEl = $('#demo-controls');
  const sv = new ScreenView(screenEl, { mePid: me.pid });
  const fScreen = new Follower({ code: room.code, onState: st => sv.update(st) });
  PLAY.me = me; PLAY.local = { acks: {}, pending: null, joinError: false, offline: false }; PLAY.root = phoneEl; PLAY.state = null;
  const drawPhone = () => paintPhone(phoneEl, renderPlayer(PLAY.state, me, PLAY.local), PLAY.state);
  let joinSent = 0;
  PLAY.follower = new Follower({ code: room.code, pid: me.pid, onState: st => {
    PLAY.state = st;
    if (!st.participants.some(p => p.pid === me.pid) && Date.now() - joinSent > 1000) { joinSent = Date.now(); Bus.send({ type: 'join', code: room.code, pid: me.pid, name: me.name }); }
    drawPhone();
  }, onAck: m => onPlayerAck(m, drawPhone) });
  const unsub = eng.subscribe(r => {
    if (!r) return;
    const last = r.qIndex + 1 >= r.questions.length; let c = '';
    if (r.phase === 'lobby') c = `<button class="btn btn-primary btn-lg" data-action="h-open">פתח שאלה</button><button class="btn" data-action="h-bots">הוסף עוד 6 משתתפים לדוגמה</button>`;
    else if (r.phase === 'question') c = `<button class="btn btn-amber btn-lg" data-action="h-lock">נעל מענה <span class="k num" id="host-left"></span></button>`;
    else if (r.phase === 'locked') c = `<button class="btn btn-teal btn-lg" data-action="h-reveal">חשוף תוצאות</button>`;
    else if (r.phase === 'reveal') c = `<button class="btn btn-primary btn-lg" data-action="h-next">${last ? 'סיים משחק · פודיום' : 'השאלה הבאה'}</button><button class="btn" data-action="h-board">הצג דירוג</button>`;
    else if (r.phase === 'leaderboard') c = `<button class="btn btn-primary btn-lg" data-action="h-next">${last ? 'סיים משחק · פודיום' : 'השאלה הבאה'}</button><button class="btn" data-action="h-back-reveal">חזרה לתוצאות</button>`;
    else if (r.phase === 'ended') c = `<button class="btn btn-primary" data-action="demo-restart">הפעל שוב</button><a class="btn" href="#quizzes">לרשימת החידונים</a>`;
    ctrlEl.innerHTML = `<div class="phase-strip" style="margin-bottom:6px">${PHASES.filter(p => p[0] !== 'leaderboard').map(([k, l]) => `<span class="${r.phase === k || (k === 'reveal' && r.phase === 'leaderboard') ? 'on' : ''}">${l}</span>`).join('')}</div>${c}`;
  });
  const t = setInterval(() => { const st = fScreen.state; if (st) { updateTimers(screenEl, st); updateTimers(phoneEl, st); } const l = $('#host-left'); if (l && eng.room && eng.room.phase === 'question') l.textContent = Math.max(0, Math.ceil((eng.room.closesAt - now()) / 1000)); playerResend(room.code); }, 200);
  current.destroy = () => { fScreen.destroy(); PLAY.follower.destroy(); unsub(); clearInterval(t); PLAY.root = null; if (demoEngine === eng) { eng.destroy(); demoEngine = null; } };
}

/* ===================== actions (event delegation) ===================== */
const actions = {
  'new-quiz'() { const qz = newQuiz(''); upsertQuiz(qz); DB.set(K.currentQuiz, qz.id); DB.set(K.currentQ, 0); go('editor'); },
  'edit-quiz'(el) { DB.set(K.currentQuiz, el.dataset.id); DB.set(K.currentQ, 0); go('editor'); },
  'dup-quiz'(el) { const src = getQuiz(el.dataset.id); if (!src) return; const copy = JSON.parse(JSON.stringify(src)); copy.id = uid(); copy.sample = false; copy.name = (src.name || 'חידון') + ' (עותק)'; copy.questions.forEach(q => q.id = uid()); copy.createdAt = Date.now(); upsertQuiz(copy); toast('החידון שוכפל'); viewQuizzes(); },
  'del-quiz'(el) { const qz = getQuiz(el.dataset.id); if (!qz) return; openModal(`<h2>למחוק את ״${esc(qz.name || 'חידון ללא שם')}״?</h2><p class="hint">הפעולה לא ניתנת לביטול.</p><div class="modal-actions"><button class="btn btn-danger" data-action="del-quiz-confirm" data-id="${qz.id}">מחק</button><button class="btn" data-action="modal-close">ביטול</button></div>`); },
  async 'del-quiz-confirm'(el) { closeModal(); const p = deleteQuiz(el.dataset.id); viewQuizzes(); const ok = await p; if (ok) toast('החידון נמחק'); if (location.hash === '#quizzes' || !location.hash) viewQuizzes(); },
  'screen-reset'() { DB.del('klikerim.screenRoom'); DB.del(K.hostRoom); viewScreen(); },
  'screen-qr'() { SCREEN.qrZoom = !SCREEN.qrZoom; const root = $('#screen-root'); if (root) { root.classList.toggle('qr-zoom', SCREEN.qrZoom); const b = $('.qr-zoom-btn', root); if (b) b.textContent = SCREEN.qrZoom ? 'חזרה למסך הרגיל' : 'הגדל QR'; } },
  'start-game'(el) { if (ED.quiz && ED.quiz.id === el.dataset.id) edSave(); startGame(el.dataset.id); },
  'fix-first'(el) { DB.set(K.currentQuiz, el.dataset.id); DB.set(K.currentQ, Number(el.dataset.i)); closeModal(); go('editor'); if (location.hash === '#editor') viewEditor(); },
  'modal-close'() { closeModal(); },
  'back-list'() { edSave(); go('quizzes'); },
  'ed-drawer'() { $('#ed-side').classList.toggle('open'); renderEdSide(); },
  'ed-select'(el) { edSave(); ED.qi = Number(el.dataset.i); DB.set(K.currentQ, ED.qi); renderEdSide(); renderEdForm(); },
  'ed-add'() { ED.quiz.questions.push(newQuestion()); ED.qi = ED.quiz.questions.length - 1; DB.set(K.currentQ, ED.qi); edSave(); renderEdSide(); renderEdForm(); $('#q-text')?.focus(); },
  'ed-move'(el) { const i = Number(el.dataset.i), d = Number(el.dataset.d), j = i + d; const qs = ED.quiz.questions; if (j < 0 || j >= qs.length) return;[qs[i], qs[j]] = [qs[j], qs[i]]; if (ED.qi === i) ED.qi = j; else if (ED.qi === j) ED.qi = i; DB.set(K.currentQ, ED.qi); edSave(); renderEdSide(); renderEdForm(); },
  'ed-dup'(el) { const i = Number(el.dataset.i); const copy = JSON.parse(JSON.stringify(ED.quiz.questions[i])); copy.id = uid(); ED.quiz.questions.splice(i + 1, 0, copy); ED.qi = i + 1; DB.set(K.currentQ, ED.qi); edSave(); renderEdSide(); renderEdForm(); toast('השאלה שוכפלה'); },
  'ed-del'(el) {
    const i = Number(el.dataset.i); const qs = ED.quiz.questions; if (!qs[i]) return;
    const removed = qs[i]; const wasOnly = qs.length === 1; const quizId = ED.quiz.id;
    if (wasOnly) qs[0] = newQuestion(); else qs.splice(i, 1);
    ED.qi = clamp(ED.qi > i ? ED.qi - 1 : ED.qi, 0, qs.length - 1); DB.set(K.currentQ, ED.qi); edSave(); renderEdSide(); renderEdForm();
    toast(`השאלה ${i + 1} נמחקה`, '', { action: { label: 'בטל', fn: () => {
      const quiz = getQuiz(quizId); if (!quiz) return;
      if (wasOnly) quiz.questions[0] = removed; else quiz.questions.splice(Math.min(i, quiz.questions.length), 0, removed);
      if (ED.quiz && ED.quiz.id === quizId) { ED.qi = i; DB.set(K.currentQ, i); edSave(); if (location.hash === '#editor') { renderEdSide(); renderEdForm(); } }
      else upsertQuiz(quiz);
      toast('המחיקה בוטלה');
    } } });
  },
  'ed-retry'() { edSave().then(ok => { if (ok) toast('נשמר ✓'); }); },
  'ed-import'() {
    const back = openModal(`<h2>ייבוא שאלות מטקסט</h2><p class="hint">כל שאלה בפסקה נפרדת (שורה ריקה בין השאלות). שורה ראשונה: השאלה. אחריה האפשרויות, שורה לכל אחת (או מופרדות ב־|), והנכונה מסומנת בכוכבית * או ב־✓. אפשר להוסיף ״הסבר: …״, ״זמן: 30״, או ״תשובה: …״ כשיש רק תשובה נכונה. שום דבר לא נשמר עד שתלחצו ״הוסף לחידון״.</p>
      <div class="import-grid"><div><label class="label" for="import-text">הטקסט</label><textarea id="import-text" class="input" rows="14" dir="rtl" placeholder="${esc(IMPORT_EXAMPLE)}"></textarea><div class="row" style="margin-top:8px"><button class="btn btn-sm btn-ghost" data-action="ed-import-example">הדבק דוגמה</button></div></div>
      <div><span class="label">תצוגה מקדימה</span><div id="import-preview">${renderImportPreview([])}</div></div></div>
      <div class="modal-actions"><button class="btn btn-primary" id="import-add" data-action="ed-import-add" disabled>הוסף לחידון</button><button class="btn" data-action="modal-close">ביטול</button></div>`, { wide: true });
    const ta = $('#import-text', back);
    const refresh = () => { const qs = parseImport(ta.value); $('#import-preview', back).innerHTML = renderImportPreview(qs); const b = $('#import-add', back); b.disabled = !qs.length; b.textContent = qs.length ? `הוסף ${qs.length} ${qs.length === 1 ? 'שאלה' : 'שאלות'} לחידון` : 'הוסף לחידון'; };
    ta.addEventListener('input', refresh); back.refreshImport = refresh; ta.focus();
  },
  'ed-import-example'() { const ta = $('#import-text'); if (!ta) return; ta.value = IMPORT_EXAMPLE; ta.dispatchEvent(new Event('input')); },
  'ed-import-add'() {
    const ta = $('#import-text'); if (!ta || !ED.quiz) return; const qs = parseImport(ta.value); if (!qs.length) return;
    const only = ED.quiz.questions.length === 1 && !ED.quiz.questions[0].text.trim() && ED.quiz.questions[0].options.every(o => !o.text.trim());
    if (only) ED.quiz.questions = qs; else ED.quiz.questions.push(...qs);
    ED.qi = only ? 0 : ED.quiz.questions.length - qs.length; DB.set(K.currentQ, ED.qi);
    closeModal(); renderEdSide(); renderEdForm();
    edSave().then(ok => toast(ok ? `${qs.length} ${qs.length === 1 ? 'שאלה נוספה' : 'שאלות נוספו'} ונשמרו ✓` : 'השאלות נוספו אבל השמירה נכשלה, נסה שוב', ok ? '' : 'err'));
  },
  async 'copy-text'(el) {
    const input = document.getElementById(el.dataset.target);
    if (!input) return;
    try { await navigator.clipboard.writeText(input.value); toast('הקישור הועתק ✓'); }
    catch { input.select(); toast('סמנו והעתיקו את הקישור', 'err'); }
  },
  'ed-reload'(el) { closeModal(); if (NET.online) NET.loadQuizzes().then(() => { if (location.hash === '#editor') viewEditor(); else route(); }); },
  'ed-force'(el) { closeModal(); if (ED.quiz && ED.quiz.id === el.dataset.id) { ED.quiz.rev = Number(el.dataset.rev) || 0; edSave(); } },
  'ed-correct'(el) { const q = ED.quiz.questions[ED.qi]; const i = Number(el.dataset.i); q.correct = q.correct === i ? null : i; edSaveSoon(); renderEdForm(); edUpdateIssues(); },
  'ed-opt-add'() { const q = ED.quiz.questions[ED.qi]; if (q.options.length < 4) q.options.push({ text: '' }); edSaveSoon(); renderEdForm(); $$('[data-field="opt"]').pop()?.focus(); edUpdateIssues(); },
  'ed-opt-del'(el) { const q = ED.quiz.questions[ED.qi]; const i = Number(el.dataset.i); if (q.options.length <= 2) return; q.options.splice(i, 1); if (q.correct === i) q.correct = null; else if (q.correct > i) q.correct--; edSaveSoon(); renderEdForm(); edUpdateIssues(); },
  'ed-img-del'() { ED.quiz.questions[ED.qi].image = null; edSaveSoon(); renderEdForm(); },
  /* "שמור שאלה": the button shows שומר… and the toast appears only once the server confirmed; on failure the text stays and a retry is offered */
  async 'ed-save'() { const q = ED.quiz.questions[ED.qi]; const ok = await edSave(); if (!ok) { toast('השמירה נכשלה, נסה שוב', 'err', { action: { label: 'נסה שוב', fn: () => actions['ed-save']() } }); return; } const iss = questionIssues(q); toast(iss.length ? `נשמר ✓ כטיוטה · חסר: ${iss.join(', ')}` : 'נשמר ✓'); renderEdSide(); },
  async 'ed-save-add'() { const q = ED.quiz.questions[ED.qi]; const ok = await edSave(); if (!ok) { toast('השמירה נכשלה, נסה שוב', 'err', { action: { label: 'נסה שוב', fn: () => actions['ed-save-add']() } }); return; } const iss = questionIssues(q); toast(iss.length ? `נשמר ✓ כטיוטה · חסר: ${iss.join(', ')}` : 'נשמר ✓'); if (location.hash === '#editor' && ED.quiz) actions['ed-add'](); },
  'ed-preview'() { edSave(); previewQuestion(ED.quiz.questions[ED.qi], ED.quiz.name || 'חידון ללא שם'); },
  'h-open'() { activeEngine()?.openQuestion(0); },
  'h-lock'() { activeEngine()?.lock(); },
  'h-reveal'() { activeEngine()?.reveal(); },
  'h-board'() { activeEngine()?.showLeaderboard(); },
  'h-back-reveal'() { activeEngine()?.backToReveal(); },
  'h-next'() { activeEngine()?.next(); },
  'h-end'() { openModal(`<h2>לסיים את המשחק עכשיו?</h2><p class="hint">יוצג הפודיום לפי הניקוד הנוכחי.</p><div class="modal-actions"><button class="btn btn-primary" data-action="h-end-confirm">סיים</button><button class="btn" data-action="modal-close">ביטול</button></div>`); },
  'h-end-confirm'() { closeModal(); activeEngine()?.end(); },
  'h-bots'() { if (location.hash === '#demo') demoEngine?.addBots(6); },
  'h-bots-auto'(el) { if (location.hash === '#demo') demoEngine?.setBotsAuto(el.checked); },
  'h-again'(el) { startGame(el.dataset.id); if (!NET.online && location.hash === '#host') viewHost(); },
  /* move hosting to the phone: a private one-time link (10 minutes) shown as QR; opening it on the phone takes over the room */
  async 'h-handoff'() {
    const eng = hostEngine; if (!eng || !eng.handoff) return;
    openModal(`<h2>העברת הניהול לטלפון</h2><div class="pstatus"><span class="spinner"></span> מכינים קישור…</div>`);
    try {
      const r = await eng.handoff(); const url = location.origin + r.path;
      openModal(`<h2>העברת הניהול לטלפון</h2><p class="hint">סרקו את הקוד עם הטלפון שלכם (לא עם טלפון של משתתף). הקישור פרטי, לשימוש חד־פעמי, ותקף ל־10 דקות. ברגע שהטלפון ייכנס, המסך הזה יפסיק לשלוט במשחק ומסך ההקרנה ימשיך כרגיל.</p>
        <div class="handoff-qr"><div class="qr-card" data-qr="${esc(url)}"><div class="qr-fallback num">${esc(eng.code)}</div></div></div>
        <div class="link-row" style="margin-top:12px"><input class="input" readonly value="${esc(url)}" id="handoff-link"><button class="btn" data-action="copy-handoff">העתק</button></div>
        <div class="modal-actions"><button class="btn" data-action="modal-close">סגור</button></div>`);
      mountQr($('#modal-root'));
    } catch (e) { openModal(`<h2>לא ניתן להכין קישור</h2><p class="hint">${esc((e && e.message) || 'בדקו את החיבור ונסו שוב')}</p><div class="modal-actions"><button class="btn" data-action="modal-close">סגור</button></div>`); }
  },
  'copy-handoff'() { const v = $('#handoff-link')?.value || ''; navigator.clipboard?.writeText(v).then(() => toast('הקישור הועתק ✓')).catch(() => { $('#handoff-link')?.select(); toast('סמנו והעתיקו את הקישור', 'err'); }); },
  'demo-restart'() { viewDemo(); },
  'player-answer'(el) { playerAnswer(Number(el.dataset.option)); },
  'player-retry'() { const p = PLAY.local.pending; if (!p) return; PLAY.local.pending = null; playerAnswer(p.option); },
  'player-back'() { go('join'); },
};
document.addEventListener('click', e => {
  const el = e.target.closest('[data-action]'); if (!el) return;
  const fn = actions[el.dataset.action]; if (!fn) return;
  if (el.tagName === 'INPUT' && el.type === 'checkbox') return; // handled on change
  if (el.disabled) return;
  e.preventDefault(); fn(el, e);
});
document.addEventListener('change', e => {
  const el = e.target;
  if (el.dataset.action === 'h-bots-auto') actions['h-bots-auto'](el);
  if (el.dataset.field === 'q-image' && el.files && el.files[0]) {
    readImage(el.files[0]).then(url => { ED.quiz.questions[ED.qi].image = url; edSaveSoon(); renderEdForm(); toast('התמונה נוספה'); }).catch(() => toast('לא ניתן לקרוא את התמונה', 'err'));
  }
});
document.addEventListener('keydown', e => { const el = e.target.closest?.('.qitem[data-action]'); if (el && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); actions['ed-select'](el); } });
document.addEventListener('input', e => {
  const el = e.target; const f = el.dataset.field; if (!f || !ED.quiz) return;
  const q = ED.quiz.questions[ED.qi];
  if (f === 'quiz-name') ED.quiz.name = el.value;
  else if (f === 'q-text') q.text = el.value;
  else if (f === 'opt') { q.options[Number(el.dataset.i)].text = el.value; }
  else if (f === 'q-seconds') q.seconds = clamp(Number(el.value) || DEFAULT_SECONDS, 5, 300);
  else if (f === 'q-explain') q.explanation = el.value;
  edSaveSoon(); if (f !== 'quiz-name') edUpdateIssues();
});

/* ===================== boot ===================== */
(async () => {
  // deep links served by the server: /j/CODE (participant) and /s/CODE (projector)
  const qs = new URLSearchParams(location.search); const mj = (qs.get('j') || '').match(/^\d{6}$/); const ms = (qs.get('s') || '').match(/^\d{6}$/);
  if (mj) { const last = DB.get(K.lastJoin) || {}; DB.set(K.lastJoin, { code: mj[0], name: last.name || '' }); try { history.replaceState(null, '', location.pathname + '#join'); } catch { } }
  if (ms) { DB.set('klikerim.screenRoom', ms[0]); try { history.replaceState(null, '', location.pathname + '#screen'); } catch { } }
  const mh = (qs.get('h') || '').match(/^\d{6}$/); const mt = (qs.get('t') || '').match(/^[a-f0-9]{16,64}$/i);
  const mm = (qs.get('m') || '').match(/^[a-z0-9-]{8,64}$/i); // /m/KEY: the host's permanent link signs this browser in as that owner
  if (mm) { DB.set('klikerim.owner', mm[0]); try { history.replaceState(null, '', location.pathname + '#quizzes'); } catch { } }
  app.innerHTML = `<div class="center-box"><div class="pstatus"><span class="spinner" style="width:22px;height:22px;border-width:3px"></span> טוענים…</div></div>`;
  await NET.init();
  await seedSample();
  if (NET.online && 'serviceWorker' in navigator) { try { navigator.serviceWorker.register('/sw.js').catch(() => { }); } catch { } }
  if (mh && mt) { // /h/CODE/TOKEN: this device takes over hosting of the room
    try { history.replaceState(null, '', location.pathname + '#host'); } catch { }
    if (NET.online) {
      try { const r = await NET.claim(mh[0], mt[0]); DB.set(K.hostRoom, r.code); DB.set(K.hostToken(r.code), r.hostToken); if (hostEngine) { hostEngine.destroy(); hostEngine = null; } toast('הניהול עבר למכשיר הזה ✓'); }
      catch (e) { toast((e && e.message) || 'לא ניתן להעביר את הניהול', 'err'); location.hash = '#quizzes'; }
    }
  }
  route();
})();

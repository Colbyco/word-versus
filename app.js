(() => {
'use strict';
const SUPA_URL = 'https://qcnyqoaqizhlnokulnxh.supabase.co';
const SUPA_KEY = 'sb_publishable_Ufn5c14m6In5aKE-LwmCdA_rdrPl7qb'; // public browser key; tables are locked behind functions
const TITLE = 'Word Versus';

const $ = s => document.querySelector(s);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const store = {
  get(k, d) { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

let player = store.get('wv_player', null);
const settings = Object.assign({ nudge: true, sound: true }, store.get('wv_settings', {}));
let watching = false, wState = null;
let state = null, code = null, cur = '', busy = false, channel = null, pollT = null, finishedAt = 0, kbT = null, stT = null;
let client = null, liveCh = null, typeT = null; const typing = {}; // typing: player id -> { round, row, text } as they type

// ---------- backend ----------
async function rpc(fn, body, keepalive) {
  const r = await fetch(`${SUPA_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST', keepalive: !!keepalive,
    headers: { apikey: SUPA_KEY, Authorization: `Bearer ${SUPA_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok) { let m = 'Something went wrong'; try { m = (await r.json()).message || m; } catch {} throw new Error(m); }
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}
const nice = e => ({
  'room not found': 'No room with that code', 'room full': 'That room is full', 'waiting': 'Hold on — waiting on your opponent',
  'round over': 'That round is over', 'unknown player': 'Player not recognised', 'Failed to fetch': 'Connection problem — retrying',
}[e.message] || e.message);

// ---------- toasts, sound ----------
function toast(msg, cls) {
  const t = el('div', 'toast' + (cls ? ' ' + cls : ''), msg);
  $('#toasts').append(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 320); }, 2600);
}
let actx;
function blip() {
  if (!settings.sound) return;
  try {
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    const t = actx.currentTime;
    [[660, 0], [880, .09]].forEach(([f, d]) => {
      const o = actx.createOscillator(), g = actx.createGain();
      o.type = 'sine'; o.frequency.value = f;
      g.gain.setValueAtTime(0, t + d); g.gain.linearRampToValueAtTime(.12, t + d + .015); g.gain.exponentialRampToValueAtTime(.001, t + d + .22);
      o.connect(g).connect(actx.destination); o.start(t + d); o.stop(t + d + .25);
    });
  } catch {}
}

// ---------- state helpers ----------
const meOf = s => s.players.find(p => p.id === s.me);
const othersOf = s => s.players.filter(p => p.id !== s.me);
const cnt = p => p.count ?? p.guesses.length; // guesses locked in, including rows not revealed to us yet
const isDone = p => p.solved || cnt(p) >= 6;
function waitingOn(s) {
  const me = meOf(s);
  if (!me || isDone(me) || s.finished) return [];
  return othersOf(s).filter(p => p.online && !p.solved && cnt(p) < me.guesses.length);
}
const canGuess = s => { const me = meOf(s); return !!me && !s.finished && !isDone(me) && waitingOn(s).length === 0; };
const list = a => a.length < 2 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1];

// ---------- tiles ----------
function setTile(t, ch, mark, i, anim) {
  const k = (ch || '') + '|' + (mark || '');
  if (t._k === k) return false;
  t._k = k;
  t.textContent = ch ? ch.toUpperCase() : '';
  t.classList.remove('flip', 'pop', 'wave');
  if (mark) {
    t.dataset.mark = mark; t.classList.remove('filled');
    t.style.animationDelay = anim ? i * 130 + 'ms' : '';
    if (anim) { void t.offsetWidth; t.classList.add('flip'); }
  } else {
    delete t.dataset.mark; t.style.animationDelay = '';
    t.classList.toggle('filled', !!ch);
    if (ch && anim) { void t.offsetWidth; t.classList.add('pop'); }
  }
  return true;
}

function buildBoard() {
  const b = $('#board'); b.replaceChildren();
  for (let i = 0; i < 30; i++) b.append(el('div', 'tile'));
  const kb = $('#kb'); kb.replaceChildren();
  ['qwertyuiop', 'asdfghjkl', '>zxcvbnm<'].forEach(r => {
    const row = el('div', 'krow');
    [...r].forEach(c => {
      const k = el('button', 'key' + (c === '>' || c === '<' ? ' wide' : ''), c === '>' ? 'ENTER' : c === '<' ? '⌫' : c.toUpperCase());
      k.type = 'button'; k.dataset.key = c === '>' ? 'Enter' : c === '<' ? 'Backspace' : c;
      if (c === '<') k.setAttribute('aria-label', 'Delete');
      row.append(k);
    });
    kb.append(row);
  });
}

// ---------- render ----------
function render(opts = {}) {
  const s = state, me = meOf(s), anim = !opts.noAnim;
  $('#roomCode').textContent = s.code;
  $('#roundTag').textContent = 'Round ' + s.round;
  const tiles = $('#board').children, n = me.guesses.length;
  let revealed = false;
  for (let r = 0; r < 6; r++) for (let c = 0; c < 5; c++) {
    const t = tiles[r * 5 + c];
    if (r < n) { if (setTile(t, me.guesses[r].word[c], me.guesses[r].marks[c], c, anim) && anim) revealed = true; }
    else if (r === n && !isDone(me)) setTile(t, cur[c] || '', '', c, anim);
    else setTile(t, '', '', c, false);
  }
  const wait = revealed ? 5 * 130 + 380 : 0;
  clearTimeout(kbT); kbT = setTimeout(renderKeys, wait);
  clearTimeout(stT); stT = setTimeout(() => { renderStatus(); renderRecord(); }, wait);
  renderOpps(anim);
}

function renderKeys() {
  const best = {}, rank = { x: 1, y: 2, g: 3 };
  meOf(state).guesses.forEach(g => [...g.word].forEach((ch, i) => { if ((rank[g.marks[i]] || 0) > (rank[best[ch]] || 0)) best[ch] = g.marks[i]; }));
  document.querySelectorAll('.key').forEach(k => { const m = best[k.dataset.key]; if (m) k.dataset.mark = m; else delete k.dataset.mark; });
}

function outcome(s) {
  const me = meOf(s), others = othersOf(s).filter(isDone);
  const score = p => p.solved ? p.guesses.length : 99;
  if (!isDone(me)) return { head: 'Round over', tone: '' };
  if (!others.length) return { head: me.solved ? `Solved in ${me.guesses.length}` : 'Missed it this time', tone: '' };
  const bestOther = Math.min(...others.map(score)), mine = score(me);
  if (mine === 99 && bestOther === 99) return { head: 'Nobody got it — tie' };
  if (mine < bestOther) return { head: 'You win the round!' };
  if (mine === bestOther) return { head: `Tie round — both in ${mine}` };
  const winners = others.filter(p => score(p) === bestOther).map(p => p.name);
  return { head: `${list(winners)} ${winners.length > 1 ? 'win' : 'wins'} the round` };
}

// Rebuild a status line off-screen and swap it in only when it changed, so polls and tab-ins do not replay its entrance animation.
function commit(real, build) {
  const tmp = document.createElement('div'); build(tmp);
  if (tmp.innerHTML !== real.innerHTML) real.replaceChildren(...tmp.childNodes);
}
function renderStatus() { commit($('#status'), buildStatus); }
function buildStatus(box) {
  const s = state, me = meOf(s);
  if (s.finished) {
    if (!finishedAt) finishedAt = Date.now();
    const wrap = el('div', 'result');
    wrap.append(el('span', 'head', outcome(s).head));
    if (s.answer) {
      const a = el('a', 'word', s.answer.toUpperCase());
      a.href = 'https://en.wiktionary.org/wiki/' + encodeURIComponent(s.answer); a.target = '_blank'; a.rel = 'noopener'; a.title = 'Look up this word';
      wrap.append(a);
    }
    const b = el('button', 'btn primary', 'Next round →'); b.id = 'nextBtn'; b.type = 'button'; b.onclick = nextRound;
    wrap.append(b); box.append(wrap);
    if (s.answer) showDef($('#defn'), s.answer);
    return;
  }
  finishedAt = 0; hideDef($('#defn'));
  const others = othersOf(s);
  if (isDone(me)) {
    const left = others.filter(p => p.online && !isDone(p)).map(p => p.name);
    const sp = el('span', 'dots');
    sp.append(el('strong', '', me.solved ? 'Solved! ' : `It was ${(s.answer || '').toUpperCase()}. `), `Waiting for ${list(left) || 'the round to close'}`);
    box.append(sp);
  } else {
    const w = waitingOn(s);
    if (w.length) box.append(el('span', 'dots', `Waiting on ${list(w.map(p => p.name))}`));
    else { const sp = el('span'); sp.append(el('strong', '', 'Your move'), ` — guess ${me.guesses.length + 1} of 6`); box.append(sp); }
  }
  if (!others.length) { const l = el('button', 'linkbtn', 'Copy invite link'); l.type = 'button'; l.onclick = copyLink; box.append(l); }
}

function renderOpps(anim) {
  const s = state, box = $('#opps'), others = othersOf(s), seen = new Set();
  box.querySelector('.lonely')?.remove();
  others.forEach(p => {
    seen.add(p.id);
    let card = box.querySelector(`[data-id="${p.id}"]`);
    if (!card) {
      card = el('div', 'opp'); card.dataset.id = p.id;
      const grid = el('div', 'mini'); for (let i = 0; i < 30; i++) grid.append(el('i'));
      card.append(el('div', 'name'), el('div', 'st'), grid); box.append(card);
    }
    card.classList.toggle('off', !p.online);
    card.querySelector('.name').textContent = p.name;
    const n = cnt(p), shown = p.guesses.length, open = s.finished || isDone(meOf(s));
    card.querySelector('.st').textContent = p.solved ? `Solved in ${shown}` : n >= 6 && open ? 'Out of guesses' : !p.online ? 'Away' : s.finished ? 'Sat this one out'
      : n > shown ? `Guess ${n} locked in` : n ? `${n} of 6 played` : 'Thinking…';
    const cells = card.querySelector('.mini').children, live = open ? liveText(p, s.round) : '';
    for (let i = 0; i < 30; i++) {
      const g = p.guesses[Math.floor(i / 5)], c = cells[i], m = g ? g.marks[i % 5] : '';
      if (!anim) c.classList.remove('wave');
      if (m) c.dataset.mark = m; else delete c.dataset.mark;
      c.classList.toggle('lock', !g && Math.floor(i / 5) < n);
      const lv = !g && Math.floor(i / 5) === n ? live[i % 5] || '' : '';
      c.classList.toggle('live', !!lv);
      c.textContent = g && g.word ? g.word[i % 5] : lv;
    }
  });
  [...box.querySelectorAll('.opp')].forEach(c => { if (!seen.has(c.dataset.id)) c.remove(); });
  if (!others.length) box.append(el('div', 'lonely', 'No rival yet. Send them the room link — you can warm up solo in the meantime.'));
}

function renderRecord() {
  const s = state, me = meOf(s), others = othersOf(s);
  const h = $('#h2h'); h.replaceChildren();
  if (!others.length) h.append(el('p', 'empty', 'Your record against each rival shows up here once they join.'));
  others.forEach(p => {
    const r = s.h2h[p.id] || { w: 0, l: 0, t: 0 }, total = r.w + r.l + r.t;
    const v = el('div', 'vs'); v.append(el('div', 'who', `You vs ${p.name}`));
    const g = el('div', 'wtl');
    [['w', 'Wins', r.w], ['t', 'Ties', r.t], ['l', 'Losses', r.l]].forEach(([c, lab, val]) => { const d = el('div', c); d.append(el('b', '', val), el('span', '', lab)); g.append(d); });
    v.append(g);
    const bar = el('div', 'split'); bar.setAttribute('role', 'img'); bar.setAttribute('aria-label', `${r.w} wins, ${r.t} ties, ${r.l} losses`);
    if (total) ['w', 't', 'l'].forEach(c => { if (r[c]) { const i = el('i', c); i.style.flex = r[c]; bar.append(i); } });
    v.append(bar); h.append(v);
  });

  const hist = s.hist || {}, keys = ['1', '2', '3', '4', '5', '6', 'x'];
  const max = Math.max(1, ...keys.map(k => hist[k] || 0));
  const now = s.finished && isDone(me) ? (me.solved ? String(me.guesses.length) : 'x') : null;
  const box = $('#hist');
  if (!box.children.length) keys.forEach(k => { const r = el('div', 'hrow'); r.dataset.k = k; r.append(el('span', '', k === 'x' ? '✕' : k), el('div', 'bar', '0')); r.lastChild.style.width = '0%'; box.append(r); });
  let played = 0, solved = 0, sum = 0;
  keys.forEach(k => {
    const c = hist[k] || 0, r = box.querySelector(`[data-k="${k}"]`), bar = r.lastChild;
    played += c; if (k !== 'x') { solved += c; sum += c * +k; }
    r.className = 'hrow' + (k === now ? ' now' : '') + (k === 'x' ? ' fail' : '');
    bar.textContent = c; requestAnimationFrame(() => { bar.style.width = (c ? Math.max(10, c / max * 100) : 0) + '%'; });
    r.title = k === 'x' ? `Missed: ${c}` : `Solved in ${k}: ${c}`;
  });
  $('#histSum').textContent = played ? `${played} played · ${Math.round(solved / played * 100)}% solved${solved ? ' · avg ' + (sum / solved).toFixed(1) : ''}` : 'Finish a round to start your record.';
}

// ---------- definition card ----------
const defCache = {};
const plain = h => new DOMParser().parseFromString(h || '', 'text/html').body.textContent.replace(/\s+/g, ' ').trim();
async function lookup(word) {
  if (word in defCache) return defCache[word];
  let out = null;
  try {
    const r = await fetch('https://api.dictionaryapi.dev/api/v2/entries/en/' + encodeURIComponent(word));
    if (r.ok) {
      const cands = [];
      for (const e of await r.json()) for (const m of e.meanings || []) (m.definitions || []).slice(0, 3).forEach(d => cands.push({ pos: m.partOfSpeech || '', def: d.definition, ex: d.example || '' }));
      out = cands.find(c => c.def && c.ex) || cands.find(c => c.def) || null;
    }
  } catch {}
  if (!out) try {
    const r = await fetch('https://en.wiktionary.org/api/rest_v1/page/definition/' + encodeURIComponent(word));
    if (r.ok) {
      const cands = [];
      for (const m of (await r.json()).en || []) (m.definitions || []).slice(0, 3).forEach(d => cands.push({ pos: (m.partOfSpeech || '').toLowerCase(), def: plain(d.definition), ex: plain((d.examples || [])[0]) }));
      out = cands.find(c => c.def && c.ex) || cands.find(c => c.def) || null;
    }
  } catch {}
  if (out) { out.def = out.def.slice(0, 260); out.ex = out.ex.slice(0, 200); }
  return defCache[word] = out;
}
async function showDef(box, word) {
  if (box.dataset.word === word) return;
  box.dataset.word = word;
  const d = await lookup(word);
  if (box.dataset.word !== word) return;
  const x = el('button', 'x', '×'); x.type = 'button'; x.setAttribute('aria-label', 'Close definition'); x.onclick = () => hideDef(box, true);
  const head = el('div'); head.append(el('span', 'w', word.toUpperCase())); if (d && d.pos) head.append(el('span', 'pos', d.pos));
  const kids = [x, head];
  if (d) { kids.push(el('p', '', d.def)); if (d.ex) kids.push(el('p', 'ex', '“' + d.ex + '”')); }
  else kids.push(el('p', 'ex', 'No definition found for this one.'));
  const a = el('a', '', 'More on Wiktionary ↗'); a.href = 'https://en.wiktionary.org/wiki/' + encodeURIComponent(word); a.target = '_blank'; a.rel = 'noopener';
  const foot = el('p'); foot.append(a); kids.push(foot);
  box.replaceChildren(...kids); box.classList.remove('out'); box.hidden = false;
}
function hideDef(box, keepWord) {
  if (!keepWord) delete box.dataset.word;
  if (box.hidden) return;
  box.classList.add('out');
  setTimeout(() => { if (box.classList.contains('out')) { box.hidden = true; box.classList.remove('out'); } }, 260);
}

// ---------- next-round sweep ----------
function prepareSweep() {
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const tiles = [...$('#board').children], ghosts = [], fx = $('#fx');
  const delayOf = i => (i % 5) * 70 + Math.floor(i / 5) * 45;
  if (!reduce) tiles.forEach((t, i) => {
    if (!t.textContent && !t.dataset.mark) return;
    const r = t.getBoundingClientRect(), g = t.cloneNode(true), col = i % 5;
    g.className = 'tile ghost'; g.style.cssText = `left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;animation:none`;
    fx.append(g);
    const dir = col < 2 ? -1 : col > 2 ? 1 : (Math.random() < .5 ? -1 : 1);
    ghosts.push({ el: g, t0: delayOf(i), x: 0, y: 0, vx: dir * (240 + Math.random() * 460), vy: -(280 + Math.random() * 340),
      rot: 0, vr: dir * (160 + Math.random() * 560), flip: 0, vf: 820 + Math.random() * 620 });
  });
  return () => {
    tiles.forEach((t, i) => { t.classList.remove('flip', 'pop', 'wave'); t.style.animationDelay = delayOf(i) + 'ms'; void t.offsetWidth; t.classList.add('wave'); });
    document.querySelectorAll('.mini').forEach(m => [...m.children].forEach((c, i) => { c.classList.remove('wave'); c.style.animationDelay = delayOf(i) + 'ms'; void c.offsetWidth; c.classList.add('wave'); }));
    if (!ghosts.length) return;
    const start = performance.now(); let last = start;
    const step = now => {
      const dt = Math.min(.034, (now - last) / 1000), t = now - start; last = now; let alive = false;
      for (const g of ghosts) {
        if (g.dead) continue; alive = true;
        if (t < g.t0) continue;
        g.vy += 2500 * dt; g.x += g.vx * dt; g.y += g.vy * dt; g.rot += g.vr * dt; g.flip += g.vf * dt;
        g.el.style.transform = `translate(${g.x}px,${g.y}px) perspective(500px) rotate(${g.rot}deg) rotateX(${g.flip}deg)`;
        if (g.y > innerHeight + 200 || t > 4000) { g.el.remove(); g.dead = true; }
      }
      if (alive) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  };
}

// ---------- state application ----------
function applyState(s, initial) {
  const prev = state;
  if (prev && !initial) {
    if (s.round < prev.round) return;
    if (s.round === prev.round && (meOf(s).guesses.length < meOf(prev).guesses.length || (prev.finished && !s.finished))) return;
  }
  const newRound = prev && !initial && s.round > prev.round;
  let launch = null;
  if (newRound) { cur = ''; launch = prepareSweep(); }
  state = s; syncLive();
  render({ noAnim: initial || newRound });
  if (launch) { launch(); toast(`Round ${s.round} — go!`); }
  else if (prev && !initial) nudges(prev, s);
}

function nudges(prev, s) {
  const couldBefore = canGuess(prev), canNow = canGuess(s);
  othersOf(s).forEach(p => {
    const p0 = prev.players.find(q => q.id === p.id);
    if (!p0) { toast(`${p.name} joined the room`); return; }
    const n = cnt(p);
    if (n <= cnt(p0) || !settings.nudge) return;
    let msg = p.solved ? `${p.name} solved it in ${n}!` : `${p.name} locked in guess ${n}`;
    if (canNow && !couldBefore) msg += ' — your move';
    toast(msg, 'nudge'); blip();
    if (navigator.vibrate) try { navigator.vibrate(40); } catch {}
    const card = document.querySelector(`.opp[data-id="${p.id}"]`);
    if (card) { card.classList.add('pulse'); setTimeout(() => card.classList.remove('pulse'), 1200); }
    if (document.hidden) document.title = (canNow ? '● Your move' : `● ${p.name} played`) + ' · ' + TITLE;
  });
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) { document.title = TITLE; refresh(); } });

// ---------- actions ----------
async function refresh() {
  if (watching) return refreshWatch();
  if (!code || !player) return;
  try { applyState(await rpc('wv_state', { p_secret: player.secret, p_code: code })); } catch {}
}
const poke = () => { try { channel && channel.send({ type: 'broadcast', event: 'poke', payload: {} }); } catch {} };
function shake(msg) {
  const tiles = $('#board').children, r = Math.min(5, meOf(state).guesses.length);
  for (let c = 0; c < 5; c++) { const t = tiles[r * 5 + c]; t.classList.remove('shake'); void t.offsetWidth; t.classList.add('shake'); }
  if (msg) toast(msg);
}
async function submit() {
  if (busy || !state) return;
  if (state.finished) { if (finishedAt && Date.now() - finishedAt > 1200) nextRound(); return; }
  const me = meOf(state);
  if (isDone(me)) return;
  if (cur.length < 5) return shake('Not enough letters');
  if (!window.WV_WORDS.has(cur)) return shake('Not in the word list');
  const w = waitingOn(state);
  if (w.length) return shake(`Waiting on ${list(w.map(p => p.name))}`);
  busy = true;
  try {
    const s = await rpc('wv_guess', { p_secret: player.secret, p_code: code, p_word: cur });
    cur = ''; applyState(s); poke();
  } catch (e) { toast(nice(e)); refresh(); }
  busy = false;
}
async function nextRound() {
  if (busy || !state || !state.finished) return;
  busy = true;
  try { applyState(await rpc('wv_next', { p_secret: player.secret, p_code: code, p_round: state.round })); poke(); }
  catch (e) { toast(nice(e)); }
  busy = false;
}
function press(k) {
  if (!state || $('#game').hidden || $('#settings').open) return;
  if (k === 'Enter') return submit();
  const me = meOf(state);
  if (state.finished || isDone(me) || busy) return;
  if (k === 'Backspace') cur = cur.slice(0, -1);
  else if (/^[a-z]$/i.test(k) && cur.length < 5) cur += k.toLowerCase();
  else return;
  const tiles = $('#board').children, r = me.guesses.length;
  for (let c = 0; c < 5; c++) setTile(tiles[r * 5 + c], cur[c] || '', '', c, true);
  sendTyping();
}
document.addEventListener('keydown', e => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.target.closest && e.target.closest('input,dialog')) return;
  if (e.key === 'Enter' && e.target.closest && e.target.closest('button,a')) return;
  press(e.key);
});
$('#kb').addEventListener('click', e => { const k = e.target.closest('.key'); if (k) { press(k.dataset.key); k.blur(); } });

async function copyLink(e, watch) {
  const url = location.origin + location.pathname + '?room=' + code + (watch ? '&watch=1' : '');
  try { await navigator.clipboard.writeText(url); toast(watch ? 'Spectator link copied' : 'Invite link copied'); } catch { prompt('Share this link', url); }
}
$('#wChip').onclick = e => copyLink(e, true);
$('#watchCopy').onclick = e => copyLink(e, true);
$('#roomChip').onclick = copyLink;

// ---------- rooms ----------
async function ensurePlayer(name) {
  name = (name || '').trim();
  if (!player) {
    if (!name) throw new Error('Pick a name first');
    player = await rpc('wv_register', { p_name: name }); store.set('wv_player', player);
  } else if (name && name !== player.name) {
    player.name = (await rpc('wv_rename', { p_secret: player.secret, p_name: name })).name; store.set('wv_player', player);
  }
}
async function enterRoom(joinCode) {
  const s = joinCode ? await rpc('wv_join', { p_secret: player.secret, p_code: joinCode }) : await rpc('wv_create_room', { p_secret: player.secret });
  code = s.code; cur = ''; state = null;
  history.replaceState(null, '', '?room=' + code);
  $('#home').hidden = true; $('#game').hidden = false;
  buildBoard(); $('#opps').replaceChildren(); $('#hist').replaceChildren();
  applyState(s, true);
  connect(true);
  clearInterval(pollT); pollT = setInterval(refresh, 4000);
}
function connect(announce) {
  try {
    client = window.supabase.createClient(SUPA_URL, SUPA_KEY, { auth: { persistSession: false } });
    channel = client.channel('wv:' + code, { config: { broadcast: { self: false } } });
    channel.on('broadcast', { event: 'poke' }, refresh).on('broadcast', { event: 'sync' }, () => sendTyping(true))
      .subscribe(st => { if (st === 'SUBSCRIBED' && announce) poke(); });
  } catch { channel = null; }
  syncLive();
}

// ---------- live typing ----------
// Players post their in-progress row to a second channel without joining it. Only spectators and players who
// have finished the round listen there, so anyone still guessing never receives a rival's keystrokes.
function liveText(p, round) {
  const t = typing[p.id];
  return t && !isDone(p) && t.round === round && t.row === cnt(p) ? t.text : '';
}
function sendTyping(force) {
  if (watching || !state || !code) return;
  const me = meOf(state);
  if (!me || isDone(me)) return;
  if (force && !cur) return;
  if (typeT) return;
  typeT = setTimeout(() => {
    typeT = null;
    const now = state && meOf(state);
    if (!now || isDone(now)) return;
    fetch(SUPA_URL + '/realtime/v1/api/broadcast', {
      method: 'POST', headers: { apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ topic: 'wv-live:' + code, event: 'typing', payload: { id: state.me, round: state.round, row: now.guesses.length, text: cur } }] }),
    }).catch(() => {});
  }, 90);
}
function syncLive() {
  if (!client || !code) return;
  const me = !watching && state ? meOf(state) : null;
  const want = watching || (!!me && isDone(me));
  if (want && !liveCh) {
    liveCh = client.channel('wv-live:' + code);
    liveCh.on('broadcast', { event: 'typing' }, m => {
      const p = m.payload || {};
      if (typeof p.id !== 'string' || typeof p.text !== 'string' || !/^[a-z]{0,5}$/.test(p.text)) return;
      typing[p.id] = { round: p.round, row: p.row, text: p.text };
      if (watching) { if (wState) applyWatch(wState); } else if (state) renderOpps(true);
    }).subscribe(st => { if (st === 'SUBSCRIBED') try { channel && channel.send({ type: 'broadcast', event: 'sync', payload: {} }); } catch {} });
  } else if (!want && liveCh) {
    client.removeChannel(liveCh); liveCh = null;
    for (const k in typing) delete typing[k];
  }
}

// ---------- spectator mode: every board, letters included, read-only ----------
async function refreshWatch() { try { applyWatch(await rpc('wv_watch', { p_code: code })); } catch {} }
async function enterWatch(c) {
  const s = await rpc('wv_watch', { p_code: c });
  watching = true; code = s.code; wState = null;
  history.replaceState(null, '', '?room=' + code + '&watch=1');
  $('#home').hidden = true; $('#watch').hidden = false; $('#wCode').textContent = code;
  $('#wGrid').replaceChildren();
  applyWatch(s);
  connect(false);
  clearInterval(pollT); pollT = setInterval(refreshWatch, 3000);
}
function applyWatch(s) {
  const prev = wState;
  if (prev && s.round < prev.round) return;
  const fresh = !prev, newRound = !!prev && s.round > prev.round;
  wState = s;
  $('#wRound').textContent = 'Round ' + s.round;
  const grid = $('#wGrid'), n = s.players.length;
  grid.style.setProperty('--t', (n <= 2 ? 52 : n <= 4 ? 42 : 32) + 'px');
  grid.querySelector('.lonely')?.remove();
  if (!n) grid.append(el('div', 'lonely', 'Nobody has joined this room yet.'));
  s.players.forEach(p => {
    let card = grid.querySelector(`[data-id="${p.id}"]`);
    if (!card) {
      card = el('div', 'wcard'); card.dataset.id = p.id;
      const b = el('div', 'wboard'); for (let i = 0; i < 30; i++) b.append(el('div', 'tile'));
      card.append(el('div', 'name'), el('div', 'st'), b); grid.append(card);
    }
    card.classList.toggle('off', !p.online);
    card.querySelector('.name').textContent = p.name;
    const k = cnt(p), shown = p.guesses.length, t = s.tally[p.id];
    const st = p.solved ? `Solved in ${shown}` : shown >= 6 ? 'Out of guesses' : k > shown ? `Guess ${k} locked in` : !p.online ? 'Away' : s.finished ? 'Sat this one out' : k ? `${k} of 6 played` : 'Thinking…';
    card.querySelector('.st').textContent = st + (t && t.played ? ` · ${t.w} won${t.t ? ', ' + t.t + ' tied' : ''}` : '');
    const tiles = card.querySelector('.wboard').children, live = liveText(p, s.round);
    for (let i = 0; i < 30; i++) {
      const g = p.guesses[Math.floor(i / 5)], c = i % 5;
      setTile(tiles[i], g ? g.word[c] : Math.floor(i / 5) === k ? live[c] || '' : '', g ? g.marks[c] : '', c, !fresh && !newRound);
      tiles[i].classList.toggle('lock', !g && Math.floor(i / 5) < k);
      if (newRound) { const tl = tiles[i]; tl.style.animationDelay = (c * 70 + Math.floor(i / 5) * 45) + 'ms'; void tl.offsetWidth; tl.classList.add('wave'); }
    }
  });
  if (newRound) toast(`Round ${s.round} — go!`);
  if (prev !== s) { clearTimeout(stT); stT = setTimeout(renderWatchStatus, fresh || newRound ? 0 : 1000); }
}
function renderWatchStatus() { commit($('#wStatus'), buildWatchStatus); }
function buildWatchStatus(box) {
  const s = wState;
  if (s.finished) {
    const solvers = s.players.filter(p => p.solved);
    let head = 'Nobody got it';
    if (solvers.length) {
      const best = Math.min(...solvers.map(p => p.guesses.length)), w = solvers.filter(p => p.guesses.length === best).map(p => p.name);
      head = w.length > 1 ? `Tie — ${list(w)} in ${best}` : `${w[0]} ${s.players.filter(isDone).length > 1 ? 'wins the round' : 'solved it'} in ${best}`;
    }
    box.append(head, el('span', 'word', (s.answer || '').toUpperCase()), el('small', '', 'Waiting for a player to start the next round'));
    if (s.answer) showDef($('#wDefn'), s.answer);
    return;
  }
  hideDef($('#wDefn'));
  const active = s.players.filter(p => p.online && !isDone(p));
  if (!active.length) { box.append(s.players.length ? 'Waiting for players to come back' : 'Waiting for players'); return; }
  const min = Math.min(...active.map(cnt)), behind = active.filter(p => cnt(p) === min);
  box.append(behind.length < active.length ? `Waiting on ${list(behind.map(p => p.name))}` : `Guess ${min + 1} of 6 in play`);
  box.append(el('small', '', 'Spectator view — each row appears once everyone has locked it in'));
}
addEventListener('pagehide', () => { if (code && player && !watching) rpc('wv_leave', { p_secret: player.secret, p_code: code }, true).catch(() => {}); });
addEventListener('pageshow', e => { if (e.persisted) refresh(); });

async function go(joinCode) {
  const btns = [$('#createBtn'), $('#joinBtn')];
  btns.forEach(b => b.disabled = true);
  try { await ensurePlayer($('#nameIn').value); await enterRoom(joinCode); }
  catch (e) { toast(nice(e)); if (!player) $('#nameIn').focus(); }
  btns.forEach(b => b.disabled = false);
}
$('#createBtn').onclick = () => go(null);
$('#joinBtn').onclick = () => { const c = $('#codeIn').value.trim(); if (c.length < 5) return toast('Enter the 5-letter room code'); go(c); };
$('#watchBtn').onclick = async () => {
  const c = $('#codeIn').value.trim(); if (c.length < 5) return toast('Enter the 5-letter room code');
  try { await enterWatch(c); } catch (e) { toast(nice(e)); }
};
$('#codeIn').addEventListener('keydown', e => { if (e.key === 'Enter') $('#joinBtn').click(); });
$('#nameIn').addEventListener('keydown', e => { if (e.key === 'Enter') (invited ? $('#joinBtn') : $('#createBtn')).click(); });

// ---------- settings ----------
const dlg = $('#settings');
$('#gear').onclick = () => {
  $('#setNudge').checked = settings.nudge; $('#setSound').checked = settings.sound;
  $('#setName').value = player.name; $('#keyOut').value = player.secret; $('#keyIn').value = '';
  dlg.showModal();
};
$('#setNudge').onchange = e => { settings.nudge = e.target.checked; store.set('wv_settings', settings); };
$('#setSound').onchange = e => { settings.sound = e.target.checked; store.set('wv_settings', settings); if (settings.sound) blip(); };
dlg.addEventListener('close', async () => {
  const n = $('#setName').value.trim();
  if (n && n !== player.name) { try { await ensurePlayer(n); await refresh(); renderStatus(); poke(); } catch (e) { toast(nice(e)); } }
});
$('#keyCopy').onclick = async () => { try { await navigator.clipboard.writeText(player.secret); toast('Player key copied'); } catch { $('#keyOut').select(); } };
$('#keyUse').onclick = async () => {
  const k = $('#keyIn').value.trim();
  try {
    const who = await rpc('wv_whoami', { p_secret: k });
    if (!who) throw new Error('unknown player');
    store.set('wv_player', { id: who.id, name: who.name, secret: k }); location.reload();
  } catch { toast('That key was not recognised'); }
};

// ---------- boot ----------
const invited = (new URLSearchParams(location.search).get('room') || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 5);
(async () => {
  if (player) {
    try { const who = await rpc('wv_whoami', { p_secret: player.secret }); if (!who) { player = null; localStorage.removeItem('wv_player'); } else { player.name = who.name; player.id = who.id; } } catch {}
  }
  if (player) $('#nameIn').value = player.name;
  if (invited && new URLSearchParams(location.search).has('watch')) {
    try { await enterWatch(invited); return; } catch (e) { toast(nice(e)); history.replaceState(null, '', location.pathname); }
  } else if (invited) {
    $('#codeIn').value = invited;
    if (player) { try { await enterRoom(invited); return; } catch (e) { toast(nice(e)); history.replaceState(null, '', location.pathname); } }
    else { const p = $('#invite'); p.hidden = false; p.textContent = `You've been challenged in room ${invited}. Pick a name and hit Join.`; }
  }
  $('#home').hidden = false;
  if (!player) $('#nameIn').focus();
})();
})();

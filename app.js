/* ألعاب المعسكر — live quiz for camp friends.
   One phone/laptop is the HOST (shows questions, keeps score). Everyone else joins with a 5-digit code.
   Devices talk through a free public MQTT broker over secure websockets, so the site is fully static.
   The first digit of the code says which broker the host connected to. The host is the only source of truth:
   it publishes the whole game state (retained) to  <ns>/<code>/s  and players send joins/answers to  <ns>/<code>/u. */
(() => {
  'use strict';

  // ---------------------------------------------------------------- config
  const HOST_PIN = '123456';
  const NS = 'tahaddi-asshab/v1/';
  const BROKERS = [
    'wss://broker.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt',
    'wss://test.mosquitto.org:8081/mqtt',
  ];
  const CATS = {
    religion: { name: 'ديني', emoji: '🕌', color: '#159a8c' },
    football: { name: 'كورة', emoji: '⚽', color: '#f26b4f' },
    general:  { name: 'معلومات عامة', emoji: '🧠', color: '#7b5cff' },
  };
  const COUNTS = [10, 15, 20, 25];
  const TIMES = [10, 20, 30];
  const SHAPES = ['▲', '◆', '●', '■'];
  const TEAM_COLORS = ['#f26b4f', '#159a8c', '#7b5cff', '#e8a400', '#2f80ed', '#d6457a', '#3aa655', '#8a5a3c', '#00a3c4', '#b5651d'];
  // suggested group names: companions of the Prophet ﷺ (each under the 18-character limit)
  const TEAM_SUGG = ['أبو بكر الصديق', 'عمر بن الخطاب', 'عثمان بن عفان', 'علي بن أبي طالب', 'خالد بن الوليد', 'حمزة بن عبد المطلب', 'سعد بن أبي وقاص', 'بلال بن رباح', 'الزبير بن العوام', 'مصعب بن عمير'];
  const MAX_TEAM = 3;
  const GRACE_MS = 1200;

  // ---------------------------------------------------------------- helpers
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => [...document.querySelectorAll(s)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const LS = {
    get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* private mode */ } },
    del(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } },
  };
  const rid = () => Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6);
  const shuffle = (arr) => { const a = [...arr]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const teamColor = (name) => { let h = 0; for (const ch of String(name)) h = (h * 31 + ch.codePointAt(0)) >>> 0; return TEAM_COLORS[h % TEAM_COLORS.length]; };
  const fmt = (n) => Number(n || 0).toLocaleString('en-US');
  const toAscii = (s) => String(s ?? '').replace(/[\u0660-\u0669]/g, (d) => d.charCodeAt(0) - 0x660).replace(/[\u06F0-\u06F9]/g, (d) => d.charCodeAt(0) - 0x6F0);
  const groupLabel = (t) => (/^مجموعة\s/.test(t) ? t : 'مجموعة ' + t);
  const norm = (s) => String(s || '').trim().replace(/\s+/g, ' ');

  function show(id) {
    $$('.screen').forEach((s) => { s.hidden = s.id !== id; });
    if (show.cur !== id) window.scrollTo(0, 0);
    show.cur = id;
  }
  function loading(msg) { $('#loading').hidden = !msg; if (msg) $('#loading-msg').textContent = msg; }
  let toastT;
  function toast(msg, ms = 2600) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, ms); }
  function banner(msg) { const b = $('#banner'); b.hidden = !msg; if (msg) b.textContent = msg; }
  function message(em, title, body) { $('#msg-em').textContent = em; $('#msg-title').textContent = title; $('#msg-body').textContent = body || ''; show('s-msg'); }
  function rain(n = 60) {
    const box = $('#rain'); const em = ['🎉', '⭐', '✨', '🏆', '🎊', '🥇'];
    for (let i = 0; i < n; i++) {
      const el = document.createElement('i');
      el.textContent = em[i % em.length];
      el.style.left = Math.random() * 100 + 'vw';
      el.style.fontSize = 18 + Math.random() * 22 + 'px';
      el.style.animationDuration = 2.2 + Math.random() * 2.5 + 's';
      el.style.animationDelay = Math.random() * 1.2 + 's';
      box.appendChild(el);
      setTimeout(() => el.remove(), 6000);
    }
  }

  // ---------------------------------------------------------------- sound (tiny synth, no files)
  let actx;
  function beep(freq, dur = 0.12, type = 'sine', vol = 0.15, when = 0) {
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      if (actx.state !== 'running' && actx.resume) actx.resume().catch(() => {});
      const t = actx.currentTime + when, o = actx.createOscillator(), g = actx.createGain();
      o.type = type; o.frequency.value = freq;
      g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(g).connect(actx.destination); o.start(t); o.stop(t + dur + 0.02);
    } catch (e) { /* no audio */ }
  }
  const sfx = {
    tick: () => beep(880, 0.06, 'square', 0.04),
    join: () => beep(740, 0.08, 'triangle', 0.1),
    start: () => { beep(523, 0.1); beep(659, 0.1, 'sine', 0.15, 0.1); beep(784, 0.2, 'sine', 0.15, 0.2); },
    good: () => { beep(660, 0.12); beep(880, 0.2, 'sine', 0.15, 0.12); },
    bad: () => beep(200, 0.3, 'sawtooth', 0.07),
    win: () => [523, 659, 784, 1047].forEach((f, i) => beep(f, 0.22, 'triangle', 0.15, i * 0.15)),
  };
  document.addEventListener('pointerdown', () => { if (actx && actx.state !== 'running') actx.resume().catch(() => {}); }, { passive: true });
  const buzz = (p) => { try { navigator.vibrate && navigator.vibrate(p); } catch (e) { /* ignore */ } };

  // ---------------------------------------------------------------- network
  const topic = (code, k) => NS + code + '/' + k;
  function connectBroker(idx) {
    return new Promise((resolve, reject) => {
      if (!window.mqtt) { reject(new Error('mqtt lib missing')); return; }
      let done = false;
      const c = window.mqtt.connect(BROKERS[idx], { clientId: 'ta-' + rid(), clean: true, connectTimeout: 6000, reconnectPeriod: 2000, keepalive: 20 });
      const t = setTimeout(() => { if (!done) { done = true; c.end(true); reject(new Error('timeout')); } }, 7000);
      c.on('connect', () => { if (!done) { done = true; clearTimeout(t); resolve(c); } });
    });
  }
  function watchNet(c) {
    const el = $('#net');
    const set = (ok) => { el.hidden = false; el.textContent = ok ? '🟢 متصل' : '🟠 بيوصل…'; el.classList.toggle('bad', !ok); };
    c.on('connect', () => set(true));
    c.on('reconnect', () => set(false));
    c.on('offline', () => set(false));
    set(true);
  }

  // ---------------------------------------------------------------- shared ranking
  const rankPlayers = (ps) => [...ps].sort((a, b) => b.s - a.s || a.n.localeCompare(b.n, 'ar'));
  function rankTeams(ps) {
    const m = new Map();
    for (const p of ps) {
      if (!m.has(p.t)) m.set(p.t, { name: p.t, members: [], total: 0 });
      const t = m.get(p.t); t.members.push(p); t.total += p.s;
    }
    return [...m.values()].map((t) => ({ ...t, avg: Math.round(t.total / t.members.length) }))
      .sort((a, b) => b.avg - a.avg || a.name.localeCompare(b.name, 'ar'));
  }
  const teamLi = (t, meTeam) => `<li class="${t.name === meTeam ? 'me' : ''}" style="--c:${teamColor(t.name)}"><span class="dot"></span><span class="nm">${esc(t.name)}<span class="sub">${t.members.map((m) => esc(m.n)).join('، ')}</span></span><span class="sc">${fmt(t.avg)}</span></li>`;
  const playerLi = (p, meId) => `<li class="${p.id === meId ? 'me' : ''}" style="--c:${teamColor(p.t)}"><span class="nm">${esc(p.n)}${p.k >= 2 ? ' 🔥' : ''}<span class="sub">${esc(p.t)}</span></span><span class="sc">${fmt(p.s)}</span></li>`;
  function podiumHtml(teams) {
    const order = [teams[1], teams[0], teams[2]];
    const cls = ['p2', 'p1', 'p3'], medal = ['🥈', '🥇', '🥉'];
    return order.map((t, i) => t ? `<div class="pod ${cls[i]}" style="--c:${teamColor(t.name)}"><div class="nm">${esc(t.name)}</div><div class="mm">${t.members.map((m) => esc(m.n)).join('، ')}</div><div class="blk">${medal[i]}<small>${fmt(t.avg)}</small></div></div>` : '<div class="pod"></div>').join('');
  }
  function optHtml(text, i, tag = 'div', extra = '') {
    return `<${tag} class="opt o${i}" data-i="${i}" ${extra}><span class="sh">${SHAPES[i]}</span><span class="tx">${esc(text)}</span></${tag}>`;
  }
  function setCat(el, cat) { const c = CATS[cat] || {}; el.textContent = `${c.emoji || ''} ${c.name || ''}`; el.style.setProperty('--c', c.color || 'var(--accent)'); }
  function setTimer(wrap, numEl, leftMs, totalMs) {
    const sec = Math.max(0, Math.ceil(leftMs / 1000));
    numEl.textContent = sec;
    wrap.style.setProperty('--p', Math.max(0, Math.min(100, (leftMs / totalMs) * 100)).toFixed(1));
    wrap.classList.toggle('low', sec <= 5);
    return sec;
  }

  // =================================================================== HOST
  let G = null;          // full game (host only, persisted)
  let hc = null;         // host mqtt client
  let pubT = null, hbT = null, tickT = null, lastSec = -1, rendered = '';
  const cur = () => G.questions[G.qi];

  function pickQuestions(cats, count) {
    const bank = window.QUESTIONS || {};
    const used = LS.get('ta-used') || {};
    const order = shuffle(cats);
    const quota = {};
    order.forEach((c, i) => { quota[c] = Math.floor(count / order.length) + (i < count % order.length ? 1 : 0); });
    let out = [];
    for (const c of order) {
      const all = (bank[c] || []).map((q, i) => ({ ...q, id: c + ':' + i, cat: c }));
      let seen = new Set(used[c] || []);
      let fresh = all.filter((q) => !seen.has(q.id));
      if (fresh.length < quota[c]) { seen = new Set(); fresh = all; }   // this category ran out: start over
      const chosen = shuffle(fresh).slice(0, quota[c]);
      chosen.forEach((q) => seen.add(q.id));
      used[c] = [...seen];
      out.push(...chosen);
    }
    LS.set('ta-used', used);
    out = shuffle(out);
    return out.map((q) => {
      const options = shuffle([q.correct, ...q.wrong]);
      return { id: q.id, cat: q.cat, text: q.q, options, correct: options.indexOf(q.correct), why: q.why || '' };
    });
  }

  // wipe the retained state of an old game so phones that still remember its code don't land in a dead game
  async function clearRetained(code) {
    if (!/^[1-3]\d{4}$/.test(String(code || ''))) return;
    try {
      const c = await connectBroker(Number(code[0]) - 1);
      c.publish(topic(code, 's'), '', { qos: 1, retain: true }, () => c.end(true));
    } catch (e) { /* offline: nothing to do */ }
  }
  // keep the host's screen awake so the game doesn't stall when the phone would auto-lock
  let wakeLock = null;
  async function keepAwake() {
    try { if (G && navigator.wakeLock && document.visibilityState === 'visible' && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } } catch (e) { /* not supported */ }
  }
  document.addEventListener('visibilitychange', keepAwake);

  const hostSave = () => { if (G) LS.set('ta-host', G); };
  function hostPlayers() {
    return Object.entries(G.players).map(([id, p]) => ({ id, n: p.name, t: p.team, s: p.score, k: p.streak }));
  }
  function pubState() {
    const s = { v: 1, gid: G.gid, phase: G.phase, qi: G.qi, total: G.questions.length, kicked: G.kicked, players: hostPlayers() };
    if (['question', 'reveal', 'board'].includes(G.phase)) {
      const q = cur();
      s.q = { cat: q.cat, text: q.text, options: q.options, time: G.settings.time };
      if (G.phase === 'question') {
        s.q.left = Math.max(0, G.settings.time * 1000 - (Date.now() - G.qStart));
        s.answered = Object.keys(G.answers);
      } else {
        s.reveal = G.last;
        s.q.why = q.why || '';               // the explanation is only sent once the answer is out
      }
    }
    return s;
  }
  function hostPublish() {
    if (!hc || !G) return;
    hc.publish(topic(G.code, 's'), JSON.stringify(pubState()), { qos: 1, retain: true });
  }
  function hostPublishSoon() { clearTimeout(pubT); pubT = setTimeout(hostPublish, 120); }
  function changed() { hostSave(); hostPublishSoon(); renderHost(); }

  async function hostCreate(settings) {
    loading('بنجهز اللعبة…');
    let client = null, idx = 0;
    for (; idx < BROKERS.length; idx++) { try { client = await connectBroker(idx); break; } catch (e) { /* try next */ } }
    loading(false);
    if (!client) { toast('مش قادر أتصل بالإنترنت… اتأكد من النت وجرّب تاني', 4000); return; }
    const questions = pickQuestions(settings.cats, settings.count);
    if (!questions.length) { toast('مفيش أسئلة في الأقسام دي'); client.end(true); return; }
    const old = LS.get('ta-host');
    if (old && old.code) clearRetained(old.code);
    const code = String(idx + 1) + String(Math.floor(Math.random() * 10000)).padStart(4, '0');
    G = { code, gid: rid(), created: Date.now(), settings, questions, phase: 'lobby', qi: -1, players: {}, answers: {}, qStart: 0, kicked: [], last: null };
    hostAttach(client);
    changed();
  }

  async function hostResume(saved) {
    loading('بنرجّع اللعبة…');
    let client = null;
    try { client = await connectBroker(Number(saved.code[0]) - 1); } catch (e) { /* fallthrough */ }
    loading(false);
    if (!client) { toast('مش قادر أتصل… جرّب تاني', 4000); return; }
    G = saved;
    if (G.phase === 'question') G.qStart = Date.now() - Math.min(Date.now() - G.qStart, G.settings.time * 1000 - 3000); // give 3s grace after a reload
    hostAttach(client);
    changed();
  }

  function hostAttach(client) {
    hc = client;
    watchNet(hc);
    hc.subscribe(topic(G.code, 'u'), { qos: 1 });
    hc.on('message', (t, buf) => {
      if (!G || t !== topic(G.code, 'u')) return;
      let m; try { m = JSON.parse(buf.toString()); } catch (e) { return; }
      hostOnMsg(m);
    });
    hc.on('connect', () => hostPublish());
    clearInterval(hbT); hbT = setInterval(hostPublish, 4000);
    clearInterval(tickT); tickT = setInterval(hostTick, 200);
    $('#end-btn').hidden = false;
    document.body.classList.add('is-host');
    keepAwake();
  }

  function hostOnMsg(m) {
    if (!m || typeof m.id !== 'string' || m.id.length > 40) return;
    if (m.t === 'join') {
      if (G.kicked.includes(m.id) || G.phase === 'end') return;
      const name = norm(m.n).slice(0, 14), team = norm(m.tm).slice(0, 18);
      if (!name || !team) return;
      const p = G.players[m.id];
      if (p) {
        if (p.name === name && p.team === team) { hostPublishSoon(); return; }  // duplicate join: just re-ack
        p.name = name; p.team = team;
      } else {
        const old = Object.entries(G.players).find(([oid, q]) => oid !== m.id && q.name === name && q.team === team);
        if (old) {                                   // same kid on a new phone/browser: keep their points
          G.players[m.id] = old[1];
          if (G.answers[old[0]]) G.answers[m.id] = G.answers[old[0]];
          delete G.players[old[0]]; delete G.answers[old[0]];
        } else {
          G.players[m.id] = { name, team, score: 0, streak: 0 };
          if (G.phase === 'lobby') sfx.join();
        }
      }
      changed();
    } else if (m.t === 'ans') {
      if (G.phase !== 'question' || m.qi !== G.qi || !G.players[m.id]) return;
      if (G.answers[m.id]) { hostPublishSoon(); return; }     // already counted: re-ack
      const a = Number(m.a);
      if (!Number.isInteger(a) || a < 0 || a >= cur().options.length) return;
      G.answers[m.id] = { a, ms: Math.min(Date.now() - G.qStart, G.settings.time * 1000) };
      changed();
      if (Object.keys(G.answers).length >= Object.keys(G.players).length) {
        setTimeout(() => { if (G && G.phase === 'question') hostReveal(); }, 700);
      }
    }
  }

  function hostTick() {
    if (!G || G.phase !== 'question') return;
    const total = G.settings.time * 1000, left = total - (Date.now() - G.qStart);
    const sec = setTimer($('#hq-timer-wrap'), $('#hq-timer'), left, total);
    if (sec !== lastSec) { lastSec = sec; if (sec <= 5 && sec > 0) sfx.tick(); hostPublishSoon(); }  // fresh timer every second
    if (left <= -GRACE_MS) hostReveal();   // accept answers that were tapped at 0-1 but are still on their way
  }

  function hostReveal() {
    if (!G || G.phase !== 'question') return;
    const q = cur(), T = G.settings.time * 1000;
    const counts = q.options.map(() => 0), res = {};
    for (const [id, p] of Object.entries(G.players)) {
      const an = G.answers[id];
      if (an) counts[an.a]++;
      const ok = !!an && an.a === q.correct;
      let pts = 0;
      if (ok) {
        p.streak++;
        pts = Math.round(500 + 500 * Math.max(0, 1 - an.ms / T)) + Math.min(p.streak - 1, 4) * 50;
        p.score += pts;
      } else p.streak = 0;
      res[id] = [an ? an.a : -1, ok ? 1 : 0, pts];
    }
    G.last = { correct: q.correct, counts, res };
    G.phase = 'reveal';
    sfx.good();
    changed();
  }

  function hostNext() {
    if (G.phase === 'reveal') {
      if (G.qi + 1 >= G.questions.length) { G.phase = 'end'; sfx.win(); setTimeout(() => rain(80), 300); }
      else G.phase = 'board';
    } else if (G.phase === 'board' || G.phase === 'lobby') {
      G.qi++; G.phase = 'question'; G.answers = {}; G.last = null; G.qStart = Date.now(); lastSec = -1;
      sfx.start();
    }
    changed();
  }

  function hostKick(id) {
    const p = G.players[id]; if (!p) return;
    if (!confirm(`تشيل "${p.name}" من اللعبة؟`)) return;
    delete G.players[id]; delete G.answers[id];
    G.kicked.push(id);
    changed();
  }

  function hostClose() {
    const c = hc, code = G && G.code;
    clearInterval(hbT); clearInterval(tickT);
    hc = null; G = null; rendered = '';
    if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
    if (c && code) {
      let ended = false; const end = () => { if (!ended) { ended = true; c.end(true); } };
      try { c.publish(topic(code, 's'), '', { qos: 1, retain: true }, end); } catch (e) { end(); }
      setTimeout(end, 4000);
    } else if (code) clearRetained(code);
    LS.del('ta-host');
    $('#end-btn').hidden = true; $('#net').hidden = true;
    document.body.classList.remove('is-host');
    hostSetup();
  }

  function joinUrl(code) { return location.origin + location.pathname + '?c=' + code; }

  function renderHost() {
    if (!G) return;
    const players = hostPlayers();
    const key = G.phase + ':' + G.qi;
    const fresh = key !== rendered; rendered = key;

    if (G.phase === 'lobby') {
      show('s-hlobby');
      if (fresh) {
        $('#hl-code').textContent = G.code;
        const url = joinUrl(G.code);
        $('#hl-link').textContent = url.replace(/^https?:\/\//, '');
        const qr = $('#hl-qr'); qr.innerHTML = '';
        if (window.QRCode) new window.QRCode(qr, { text: url, width: 176, height: 176, correctLevel: window.QRCode.CorrectLevel.M });
      }
      $('#hl-count').textContent = players.length;
      $('#start-btn').disabled = players.length === 0;
      const teams = rankTeams(players).sort((a, b) => a.name.localeCompare(b.name, 'ar'));
      $('#hl-teams').innerHTML = teams.length ? teams.map((t) => `<div class="team" style="--c:${teamColor(t.name)}"><h4>${esc(t.name)} <small class="muted">(${t.members.length})</small></h4><div class="mem">${t.members.map((m) => `<button class="mchip" data-kick="${esc(m.id)}" title="شيل">${esc(m.n)}</button>`).join('')}</div></div>`).join('')
        : '<div class="empty">🙋 لسه محدش دخل… خليهم يكتبوا الكود</div>';
      return;
    }

    if (G.phase === 'question' || G.phase === 'reveal') {
      show('s-hq');
      const q = cur();
      if (fresh) {
        $('#hq-num').textContent = `سؤال ${G.qi + 1} / ${G.questions.length}`;
        setCat($('#hq-cat'), q.cat);
        $('#hq-text').textContent = q.text;
        $('#hq-opts').innerHTML = q.options.map((o, i) => optHtml(o, i)).join('');
        if (G.phase === 'question') hostTick();
      }
      const n = Object.keys(G.answers).length;
      $('#hq-answered').textContent = `✋ ${n} / ${players.length} جاوبوا`;
      const isRev = G.phase === 'reveal';
      $('#skip-btn').hidden = isRev;
      $('#next-btn').hidden = !isRev;
      $('#hq-timer-wrap').hidden = isRev;
      const whyEl = $('#hq-why'); whyEl.hidden = !(isRev && q.why); if (isRev && q.why) whyEl.textContent = '💡 ' + q.why;
      if (isRev) {
        const L = G.last, max = Math.max(1, ...L.counts);
        $('#next-btn').textContent = G.qi + 1 >= G.questions.length ? 'النتيجة النهائية 🏆' : 'الترتيب ▶';
        $$('#hq-opts .opt').forEach((el, i) => {
          el.classList.toggle('right', i === L.correct);
          el.classList.toggle('dim', i !== L.correct);
          if (!el.querySelector('.cnt')) el.insertAdjacentHTML('beforeend', `<span class="cnt">${L.counts[i]}</span><span class="bar"></span>`);
          requestAnimationFrame(() => { el.querySelector('.bar').style.width = (L.counts[i] / max) * 100 + '%'; });
          if (i === L.correct) el.querySelector('.tx').textContent = '✅ ' + q.options[i];
        });
      }
      return;
    }

    if (G.phase === 'board') {
      show('s-hboard');
      if (fresh) {
        $('#hb-teams').innerHTML = rankTeams(players).map((t) => teamLi(t)).join('');
        $('#hb-players').innerHTML = rankPlayers(players).slice(0, 8).map((p) => playerLi(p)).join('');
        $('#board-next').textContent = `السؤال ${G.qi + 2} ▶`;
      }
      return;
    }

    if (G.phase === 'end') {
      show('s-hend');
      if (fresh) {
        const teams = rankTeams(players);
        $('#he-podium').innerHTML = podiumHtml(teams);
        $('#he-teams').innerHTML = teams.map((t) => teamLi(t)).join('');
        $('#he-players').innerHTML = rankPlayers(players).slice(0, 10).map((p) => playerLi(p)).join('');
      }
    }
  }

  // ---------- host setup screen
  const setup = { cats: Object.keys(CATS), count: 15, time: 20 };
  function hostSetup() {
    show('s-setup');
    const bank = window.QUESTIONS || {};
    $('#cat-pick').innerHTML = Object.entries(CATS).map(([k, c]) => `<button class="cat ${setup.cats.includes(k) ? 'on' : ''}" data-cat="${k}" style="--c:${c.color}"><span class="e">${c.emoji}</span><b>${c.name}</b><span class="n">${(bank[k] || []).length} سؤال</span></button>`).join('');
    $('#count-pick').innerHTML = COUNTS.map((n) => `<button class="chip ${setup.count === n ? 'on' : ''}" data-count="${n}">${n}</button>`).join('');
    $('#time-pick').innerHTML = TIMES.map((n) => `<button class="chip ${setup.time === n ? 'on' : ''}" data-time="${n}">${n} ثانية</button>`).join('');
    $('#create-btn').disabled = !setup.cats.length;
    const saved = LS.get('ta-host');
    const ok = saved && saved.code && saved.phase !== 'end' && Date.now() - saved.created < 6 * 3600e3;
    $('#resume-box').innerHTML = ok ? `<div class="card resume"><span class="em">⏸️</span><div class="grow"><b>فيه لعبة شغالة (كود ${esc(saved.code)})</b><div class="muted small">${Object.keys(saved.players).length} لاعب · سؤال ${Math.max(0, saved.qi) + 1} من ${saved.questions.length}</div></div><button class="btn" id="resume-btn">كمّلها ▶</button><button class="pill" id="discard-btn">امسحها</button></div>` : '';
  }

  // =================================================================== PLAYER
  const P = { code: null, id: null, name: '', team: '', pickedTeam: '', client: null, S: null, gid: null, lastMsg: 0, joined: false, wantJoin: false, deadline: 0, total: 1, myAns: null, joinT: null, ansT: null, timerT: null, watchT: null, resultFor: -1 };
  // ?p=2 gives a browser tab its own player slot (handy for testing several players on one computer)
  const SLOT = (new URLSearchParams(location.search).get('p') || '').replace(/\W/g, '').slice(0, 4);
  const K_PID = 'ta-pid' + SLOT, K_PLAYER = 'ta-player' + SLOT;
  P.id = LS.get(K_PID) || rid(); LS.set(K_PID, P.id);

  function send(m) { if (P.client) P.client.publish(topic(P.code, 'u'), JSON.stringify({ ...m, id: P.id }), { qos: 1 }); }

  async function playerConnect(code, auto = false) {
    const msg = $('#join-msg');
    if (!/^[1-3]\d{4}$/.test(code)) { msg.textContent = 'الكود 5 أرقام، اتأكد منه 🙏'; show('s-home'); return; }
    msg.textContent = '';
    loading('بندوّر على اللعبة…');
    let client;
    try { client = await connectBroker(Number(code[0]) - 1); } catch (e) {
      loading(false); show('s-home'); msg.textContent = 'مش قادر أتصل بالإنترنت… جرّب تاني'; return;
    }
    P.code = code; P.client = client;
    watchNet(client);
    let gotFirst = false;
    const firstT = setTimeout(() => {
      if (gotFirst) return;
      loading(false); client.end(true); P.client = null; $('#net').hidden = true;
      if (auto) { LS.del(K_PLAYER); show('s-home'); }
      else { show('s-home'); msg.textContent = 'مفيش لعبة بالكود ده 🤔 اتأكد منه'; }
    }, 7000);
    let live = false;
    client.subscribe(topic(code, 's'), { qos: 1 });
    client.on('message', (t, buf, pkt) => {
      if (t !== topic(code, 's') || P.client !== client) return;
      const raw = buf.toString();
      if (!gotFirst) {
        gotFirst = true; clearTimeout(firstT); loading(false);
        // a stored (retained) state alone may belong to a game whose host is gone: wait for a live update
        setTimeout(() => { if (!live && P.client === client && P.S && P.S.phase !== 'end') playerDead(); }, 15000);
      }
      if (!raw) { playerGone(); return; }
      let s; try { s = JSON.parse(raw); } catch (e) { return; }
      P.retained = !!(pkt && pkt.retain);
      if (!P.retained) { live = true; P.lastMsg = Date.now(); banner(''); }
      else if (!P.lastMsg) P.lastMsg = Date.now();
      playerState(s);
    });
    clearInterval(P.watchT);
    P.watchT = setInterval(() => {
      if (P.client && P.S && P.S.phase !== 'end' && Date.now() - P.lastMsg > 13000) banner('⏳ مستنيين المضيف…');
    }, 2000);
    const u = new URL(location.href); u.searchParams.set('c', code); u.searchParams.delete('home'); history.replaceState(null, '', u);
  }

  function playerGone() {
    stopLoops();
    if (P.S && P.S.phase === 'end') return;        // keep the final screen
    LS.del(K_PLAYER);
    message('👋', 'اللعبة خلصت', 'المضيف قفل اللعبة. لو فيه لعبة جديدة اكتب الكود الجديد.');
  }
  function playerDead() {
    stopLoops(); clearInterval(P.timerT); clearInterval(P.watchT);
    LS.del(K_PLAYER);
    if (P.client) { P.client.end(true); P.client = null; }
    $('#net').hidden = true; $('#me').hidden = true; banner(''); loading(false);
    message('😴', 'المضيف مش متصل', 'اللعبة دي واقفة. لو المضيف عمل لعبة جديدة، اكتب الكود الجديد.');
  }
  function stopLoops() { clearInterval(P.joinT); clearInterval(P.ansT); P.joinT = P.ansT = null; }

  function playerState(s) {
    const prev = P.S; P.S = s;
    if (P.gid && s.gid !== P.gid) { P.joined = false; P.wantJoin = false; P.myAns = null; }   // a different game took this code
    P.gid = s.gid;
    if (s.kicked && s.kicked.includes(P.id)) {
      stopLoops(); LS.del(K_PLAYER); P.client.end(true); P.client = null;
      P.id = rid(); LS.set(K_PID, P.id);                // a fresh id, so joining again from the home page works
      message('🚫', 'المضيف شالك من اللعبة', 'لو ده غلط، كلّم المضيف وادخل تاني.');
      return;
    }
    const me = s.players.find((p) => p.id === P.id);
    if (me) {
      if (!P.joined) { P.joined = true; P.wantJoin = false; clearInterval(P.joinT); P.joinT = null; }
      P.name = me.n; P.team = me.t;
      LS.set(K_PLAYER, { code: P.code, gid: s.gid, name: me.n, team: me.t, ts: Date.now() });
      const b = $('#me'); b.hidden = false; b.innerHTML = `<b>${esc(me.n)}</b><small>${esc(me.t)}</small>`;
    } else {
      P.joined = false;
      const saved = LS.get(K_PLAYER);
      if (!P.wantJoin && saved && saved.code === P.code && saved.gid === s.gid && saved.name) {
        P.name = saved.name; P.team = saved.team; requestJoin();     // came back after a refresh
      }
    }
    if (s.phase === 'end' && !me) { message('🏁', 'اللعبة دي خلصت', 'استنى المضيف يعمل لعبة جديدة.'); return; }
    if (!me) {
      if (P.wantJoin) { loading('بندخّلك…'); return; }
      renderWho(show.cur !== 's-who');
      return;
    }
    loading(false);
    if (s.phase === 'lobby') return renderWait(s);
    if (s.phase === 'question') return renderPQ(s, prev);
    if (s.phase === 'reveal' || s.phase === 'board') return renderPR(s);
    if (s.phase === 'end') return renderPEnd(s);
  }

  function requestJoin() {
    P.wantJoin = true;
    const go = () => send({ t: 'join', n: P.name, tm: P.team });
    go(); clearInterval(P.joinT); P.joinT = setInterval(go, 2000);
  }

  // ---------- name + team form
  function renderWho(first) {
    const s = P.S;
    show('s-who');
    if (first) {
      const saved = LS.get(K_PLAYER);
      if (saved && saved.name && !$('#name-in').value) $('#name-in').value = saved.name;
      $('#team-sugg').innerHTML = TEAM_SUGG.map((t) => `<button type="button" class="chip" data-sugg="${esc(t)}">${esc(t)}</button>`).join('');
    }
    const teams = rankTeams(s.players).sort((a, b) => a.name.localeCompare(b.name, 'ar'));
    const typed = norm($('#team-in').value);
    const html = teams.length ? teams.map((t) => {
      const full = t.members.length >= MAX_TEAM;
      return `<button type="button" class="tp ${P.pickedTeam === t.name && !typed ? 'on' : ''}" data-team="${esc(t.name)}" style="--c:${teamColor(t.name)}" ${full ? 'disabled' : ''}><b>${esc(t.name)}</b><span>${full ? 'كاملة ✋ · ' : ''}${t.members.map((m) => esc(m.n)).join('، ')}</span></button>`;
    }).join('') : '<p class="muted small" style="grid-column:1/-1;margin:0">لسه مفيش مجموعات… اعمل مجموعة جديدة تحت 👇</p>';
    // state arrives every second during a question: only touch the buttons when something changed, so taps aren't lost
    if (html !== renderWho.last) { $('#team-list').innerHTML = html; renderWho.last = html; }
  }

  function submitWho(e) {
    e.preventDefault();
    const msg = $('#who-msg');
    const name = norm($('#name-in').value).slice(0, 14);
    const team = norm($('#team-in').value).slice(0, 18) || P.pickedTeam;
    if (!name) { msg.textContent = 'اكتب اسمك الأول ✍️'; return; }
    if (!team) { msg.textContent = 'اختار مجموعة أو اكتب اسم مجموعة جديدة'; return; }
    const ps = P.S ? P.S.players : [];
    const reclaim = ps.some((p) => p.id !== P.id && p.n === name && p.t === team);   // same kid, new phone
    if (!reclaim) {
      if (ps.some((p) => p.id !== P.id && p.n === name)) { msg.textContent = 'الاسم ده موجود، زوّد عليه حرف أو رقم'; return; }
      const count = ps.filter((p) => p.t === team && p.id !== P.id).length;
      if (count >= MAX_TEAM) { msg.textContent = 'المجموعة دي كاملة (3)، اختار غيرها'; return; }
    }
    msg.textContent = '';
    P.name = name; P.team = team;
    LS.set(K_PLAYER, { code: P.code, gid: P.gid, name, team, ts: Date.now() });
    loading('بندخّلك…');
    requestJoin();
  }

  // ---------- waiting room
  function renderWait(s) {
    show('s-wait');
    const tb = $('#pw-team'); tb.textContent = P.team; tb.style.setProperty('--c', teamColor(P.team));
    const mates = s.players.filter((p) => p.t === P.team);
    $('#pw-members').innerHTML = mates.map((m) => `<span class="mchip">${m.id === P.id ? '⭐ ' : ''}${esc(m.n)}</span>`).join('');
    $('#pw-count').textContent = `${s.players.length} لاعب دخلوا لحد دلوقتي`;
  }

  // ---------- question
  function renderPQ(s, prev) {
    show('s-pq');
    const q = s.q;
    const sameQ = prev && prev.phase === 'question' && prev.qi === s.qi;
    if (!(P.retained && sameQ)) P.deadline = Date.now() + q.left;
    P.total = q.time * 1000;
    const isNew = !prev || prev.phase !== 'question' || prev.qi !== s.qi || !$('#pq-opts').children.length || P.resultFor === -2;
    P.resultFor = -1;
    if (isNew) {
      if (!P.myAns || P.myAns.qi !== s.qi) P.myAns = null;
      $('#pq-num').textContent = `${s.qi + 1} / ${s.total}`;
      setCat($('#pq-cat'), q.cat);
      $('#pq-text').textContent = q.text;
      $('#pq-opts').innerHTML = q.options.map((o, i) => optHtml(o, i, 'button', 'type="button"')).join('');
      buzz(40);
    }
    const acked = s.answered && s.answered.includes(P.id);
    if (acked) { clearInterval(P.ansT); P.ansT = null; }
    paintLock(acked);
    clearInterval(P.timerT);
    const tick = () => {
      const left = P.deadline - Date.now();
      setTimer($('#pq-timer-wrap'), $('#pq-timer'), left, P.total);
      if (left <= 0 && !P.myAns && !acked) paintLock(false, true);
    };
    tick(); P.timerT = setInterval(tick, 200);
  }

  function paintLock(acked, timeUp = false) {
    const box = $('#pq-locked'), mine = P.myAns && P.S && P.myAns.qi === P.S.qi ? P.myAns.a : null;
    const locked = mine !== null || acked;
    $$('#pq-opts .opt').forEach((el, i) => {
      el.disabled = locked || timeUp;
      el.classList.toggle('chosen', i === mine);
      el.classList.toggle('dim', (locked && i !== mine) || timeUp);
    });
    if (locked) {
      box.hidden = false;
      box.innerHTML = acked ? '<div class="em">✅</div>اتسجلت إجابتك! استنى الباقي…' : '<div class="em">📨</div>بنبعت إجابتك…';
    } else if (timeUp) {
      box.hidden = false; box.innerHTML = '<div class="em">⏰</div>الوقت خلص!';
    } else box.hidden = true;
  }

  function answer(i) {
    const s = P.S;
    if (!s || s.phase !== 'question' || P.myAns || Date.now() > P.deadline + 500) return;
    if (s.answered && s.answered.includes(P.id)) return;
    P.myAns = { qi: s.qi, a: i };
    buzz(30); beep(600, 0.06, 'triangle', 0.08);
    paintLock(false);
    const go = () => send({ t: 'ans', qi: s.qi, a: i });
    go(); clearInterval(P.ansT); P.ansT = setInterval(() => {
      if (!P.S || P.S.phase !== 'question' || P.S.qi !== s.qi) { clearInterval(P.ansT); P.ansT = null; return; }
      go();
    }, 1200);
  }

  // ---------- result after each question
  function renderPR(s) {
    clearInterval(P.timerT); clearInterval(P.ansT); P.ansT = null;
    show('s-pr');
    const card = $('#pr-card');
    const r = s.reveal && s.reveal.res[P.id];
    const ranked = rankPlayers(s.players), myRank = ranked.findIndex((p) => p.id === P.id) + 1;
    const teams = rankTeams(s.players), tRank = teams.findIndex((t) => t.name === P.team) + 1;
    const me = s.players.find((p) => p.id === P.id);
    const correctText = s.q.options[s.reveal.correct];
    const firstTime = P.resultFor !== s.qi; P.resultFor = s.qi;
    let head;
    if (!r) head = `<div class="em">👀</div><h2>دخلت في نص السؤال</h2><p class="muted">جاوب السؤال الجاي!</p>`;
    else if (r[1]) head = `<div class="em">🎉</div><h2>إجابة صح!</h2><div class="pts">+${fmt(r[2])}</div>${me.k >= 2 ? `<span class="streak">🔥 ${me.k} ورا بعض</span>` : ''}`;
    else head = `<div class="em">${r[0] < 0 ? '⏰' : '😅'}</div><h2>${r[0] < 0 ? 'ملحقتش تجاوب' : 'إجابة غلط'}</h2><div class="ans">الصح: ${esc(correctText)}</div>`;
    card.className = 'card narrow center result ' + (r ? (r[1] ? 'ok' : 'no') : '');
    card.innerHTML = `${head}
      ${s.q.why ? `<div class="why">💡 ${esc(s.q.why)}</div>` : ''}
      <div class="stats">
        <div class="stat"><b>#${myRank}</b><span>ترتيبك من ${ranked.length}</span></div>
        <div class="stat" style="--c:${teamColor(P.team)}"><b>#${tRank}</b><span>ترتيب ${esc(P.team)}</span></div>
        <div class="stat"><b>${fmt(me.s)}</b><span>نقطك</span></div>
        <div class="stat"><b>${fmt(teams[tRank - 1] ? teams[tRank - 1].avg : 0)}</b><span>نقط المجموعة</span></div>
      </div>
      <p class="muted small">${s.phase === 'board' ? 'بص على الشاشة الكبيرة 👀' : 'استنى السؤال الجاي…'}</p>`;
    if (firstTime && r) { if (r[1]) { sfx.good(); buzz([40, 60, 40]); } else { sfx.bad(); buzz(250); } }
  }

  // ---------- final
  function renderPEnd(s) {
    stopLoops(); clearInterval(P.timerT);
    show('s-pend');
    const ranked = rankPlayers(s.players), myRank = ranked.findIndex((p) => p.id === P.id) + 1;
    const teams = rankTeams(s.players), tRank = teams.findIndex((t) => t.name === P.team) + 1;
    const me = s.players.find((p) => p.id === P.id);
    const medal = ['🥇', '🥈', '🥉'][tRank - 1] || '🎖️';
    const first = P.resultFor !== 'end'; P.resultFor = 'end';
    $('#pe-card').innerHTML = `<div class="em">${medal}</div>
      <h2>${tRank === 1 ? `${esc(groupLabel(P.team))} كسبت! 🎉` : `${esc(groupLabel(P.team))} في المركز ${tRank}`}</h2>
      <div class="stats">
        <div class="stat"><b>#${myRank}</b><span>ترتيبك من ${ranked.length}</span></div>
        <div class="stat"><b>${fmt(me.s)}</b><span>نقطك</span></div>
      </div>
      <h3>ترتيب المجموعات</h3><ol class="board">${teams.map((t) => teamLi(t, P.team)).join('')}</ol>`;
    if (first) { if (tRank === 1) { sfx.win(); rain(70); } else sfx.good(); }
    LS.del(K_PLAYER);
  }

  // =================================================================== wiring
  document.addEventListener('click', (e) => {
    const t = e.target.closest('button, a');
    if (!t) return;
    if (t.dataset.cat) {
      const k = t.dataset.cat;
      setup.cats = setup.cats.includes(k) ? setup.cats.filter((c) => c !== k) : [...setup.cats, k];
      hostSetup();
    } else if (t.dataset.count) { setup.count = Number(t.dataset.count); hostSetup(); }
    else if (t.dataset.time) { setup.time = Number(t.dataset.time); hostSetup(); }
    else if (t.dataset.kick) hostKick(t.dataset.kick);
    else if (t.dataset.team) {
      P.pickedTeam = t.dataset.team; $('#team-in').value = ''; renderWho(false);
    } else if (t.dataset.sugg) {
      $('#team-in').value = t.dataset.sugg; P.pickedTeam = ''; renderWho(false);
    } else if (t.closest('#pq-opts') && t.dataset.i !== undefined) answer(Number(t.dataset.i));
    else if (t.id === 'create-btn') hostCreate({ ...setup, cats: [...setup.cats] });
    else if (t.id === 'resume-btn') hostResume(LS.get('ta-host'));
    else if (t.id === 'discard-btn') { if (confirm('تمسح اللعبة القديمة؟')) { const o = LS.get('ta-host'); if (o) clearRetained(o.code); LS.del('ta-host'); hostSetup(); } }
    else if (t.id === 'start-btn' || t.id === 'board-next' || t.id === 'next-btn') hostNext();
    else if (t.id === 'skip-btn') hostReveal();
    else if (t.id === 'new-game') hostClose();
    else if (t.id === 'end-btn') { if (confirm('تنهي اللعبة لكل الناس؟')) hostClose(); }
    else if (t.id === 'copy-link') {
      const url = joinUrl(G.code);
      (navigator.clipboard ? navigator.clipboard.writeText(url) : Promise.reject()).then(() => toast('اتنسخ ✅')).catch(() => prompt('انسخ الرابط:', url));
    } else if (t.id === 'go-host') {
      e.preventDefault();
      if (LS.get('ta-host-ok') === true) hostSetup(); else { show('s-pin'); setTimeout(() => $('#pin-in').focus(), 50); }
    }
  });

  $('#team-in').addEventListener('input', () => { if (norm($('#team-in').value)) { P.pickedTeam = ''; $$('.tp.on').forEach((b) => b.classList.remove('on')); } });
  $('#code-in').addEventListener('input', (e) => { e.target.value = toAscii(e.target.value).replace(/\D/g, '').slice(0, 5); });
  $('#join-form').addEventListener('submit', (e) => { e.preventDefault(); beep(1, 0.01, 'sine', 0.0001); playerConnect(toAscii($('#code-in').value).replace(/\D/g, '')); });
  $('#who-form').addEventListener('submit', submitWho);
  $('#pin-form').addEventListener('submit', (e) => {
    e.preventDefault();
    if (toAscii($('#pin-in').value).trim() === HOST_PIN) { LS.set('ta-host-ok', true); $('#pin-msg').textContent = ''; hostSetup(); }
    else { $('#pin-msg').textContent = '❌ الباسورد غلط'; $('#pin-in').select(); }
  });
  // host on a laptop: Enter / Space / arrows = the main button of the current screen
  document.addEventListener('keydown', (e) => {
    if (!G || !hc || e.target.closest('input, textarea') || e.repeat) return;
    if (!['Enter', ' ', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    if (G.phase === 'lobby') { if (Object.keys(G.players).length) hostNext(); }
    else if (G.phase === 'question') hostReveal();
    else if (G.phase === 'reveal' || G.phase === 'board') hostNext();
  });
  window.addEventListener('beforeunload', (e) => { if (G && G.phase !== 'lobby' && G.phase !== 'end') { e.preventDefault(); e.returnValue = ''; } });

  // ---------- boot
  const qs = new URLSearchParams(location.search);
  const urlCode = qs.has('home') ? null : (toAscii(qs.get('c') || '').replace(/\D/g, '').slice(0, 5) || null);
  let savedP = LS.get(K_PLAYER);
  if (savedP && !(savedP.ts && Date.now() - savedP.ts < 6 * 3600e3)) { LS.del(K_PLAYER); savedP = null; }
  if (qs.has('home')) savedP = null;
  if (location.hash === '#host') {
    if (LS.get('ta-host-ok') === true) hostSetup(); else show('s-pin');
  } else if (urlCode) {
    $('#code-in').value = urlCode.replace(/\D/g, '').slice(0, 5);
    playerConnect($('#code-in').value, !!(savedP && savedP.code === urlCode));
  } else if (savedP && savedP.code) {
    $('#code-in').value = savedP.code;
    playerConnect(savedP.code, true);
  } else {
    show('s-home');
  }
})();

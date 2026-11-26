/* ألعاب المعسكر — shared code for every game page (quiz, letters…).
   Settings, small helpers, sounds, and the MQTT connection used by all games.
   Each game page loads this first and reads what it needs from window.CAMP. */
(() => {
  'use strict';

  // ---------------------------------------------------------------- settings
  const HOST_PIN = '123456';
  const NS = 'tahaddi-asshab/v1/';        // topic namespace shared by all games (state says which game it is)
  const BROKERS = [
    'wss://broker.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt',
    'wss://test.mosquitto.org:8081/mqtt',
  ];
  const TEAM_COLORS = ['#f26b4f', '#159a8c', '#7b5cff', '#e8a400', '#2f80ed', '#d6457a', '#3aa655', '#8a5a3c', '#00a3c4', '#b5651d'];
  // suggested group names: companions of the Prophet ﷺ (each under the 18-character limit)
  const TEAM_SUGG = ['أبو بكر الصديق', 'عمر بن الخطاب', 'عثمان بن عفان', 'علي بن أبي طالب', 'خالد بن الوليد', 'حمزة بن عبد المطلب', 'سعد بن أبي وقاص', 'بلال بن رباح', 'الزبير بن العوام', 'مصعب بن عمير'];
  const MAX_TEAM = 3;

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
  const toAscii = (s) => String(s ?? '').replace(/[٠-٩]/g, (d) => d.charCodeAt(0) - 0x660).replace(/[۰-۹]/g, (d) => d.charCodeAt(0) - 0x6F0);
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
    stop: () => { beep(988, 0.12, 'square', 0.08); beep(740, 0.2, 'square', 0.08, 0.13); },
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
  // wipe the retained state of an old game so phones that still remember its code don't land in a dead game
  async function clearRetained(code) {
    if (!/^[1-3]\d{4}$/.test(String(code || ''))) return;
    try {
      const c = await connectBroker(Number(code[0]) - 1);
      c.publish(topic(code, 's'), '', { qos: 1, retain: true }, () => c.end(true));
    } catch (e) { /* offline: nothing to do */ }
  }
  // keep the host's screen awake so the game doesn't stall when the phone would auto-lock
  const wake = { lock: null, want: false };
  async function keepAwake(on = true) {
    wake.want = on;
    try {
      if (!on) { if (wake.lock) { wake.lock.release().catch(() => {}); wake.lock = null; } return; }
      if (navigator.wakeLock && document.visibilityState === 'visible' && !wake.lock) {
        wake.lock = await navigator.wakeLock.request('screen');
        wake.lock.addEventListener('release', () => { wake.lock = null; });
      }
    } catch (e) { /* not supported */ }
  }
  document.addEventListener('visibilitychange', () => { if (wake.want) keepAwake(true); });

  // a random 5-digit game code whose first digit names the broker
  const makeCode = (brokerIdx) => String(brokerIdx + 1) + String(Math.floor(Math.random() * 10000)).padStart(4, '0');
  // connect the host to the first broker that answers
  async function connectAny() {
    for (let idx = 0; idx < BROKERS.length; idx++) {
      try { return { client: await connectBroker(idx), idx }; } catch (e) { /* try next */ }
    }
    return null;
  }
  // ?p=2 gives a browser tab its own player slot (handy for testing several players on one computer)
  const SLOT = (new URLSearchParams(location.search).get('p') || '').replace(/\W/g, '').slice(0, 4);

  window.CAMP = {
    HOST_PIN, NS, BROKERS, TEAM_COLORS, TEAM_SUGG, MAX_TEAM, SLOT,
    $, $$, esc, LS, rid, shuffle, teamColor, fmt, toAscii, groupLabel, norm,
    show, loading, toast, banner, message, rain,
    beep, sfx, buzz,
    topic, connectBroker, connectAny, makeCode, watchNet, clearRetained, keepAwake,
  };
})();

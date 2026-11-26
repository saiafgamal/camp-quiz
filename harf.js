/* ألعاب المعسكر — لعبة الحروف (ولد · بنت · نبات · حيوان · بلاد · مهنة · جماد).
   Same architecture as the quiz: the HOST device owns the whole game and publishes it (retained) to <ns>/<code>/s,
   phones send joins / cell edits / "done" to <ns>/<code>/u. Each group shares ONE sheet: any member can fill any box.
   The app never judges words: after each round the groups read their answers aloud and the host taps ❌ on any that
   are rejected. Scoring is automatic: accepted = 10, same accepted word as another group in that column = 5 each,
   rejected or empty = 0. */
(() => {
  'use strict';

  const {
    HOST_PIN, TEAM_SUGG, MAX_TEAM, SLOT,
    $, $$, esc, LS, rid, shuffle, teamColor, fmt, toAscii, groupLabel, norm,
    show, loading, toast, banner, message, rain, beep, sfx, buzz,
    topic, connectBroker, connectAny, makeCode, watchNet, clearRetained, keepAwake,
  } = window.CAMP;

  // ---------------------------------------------------------------- game data
  const COLS = [
    { k: 'boy', n: 'اسم ولد', e: '👦' },
    { k: 'girl', n: 'اسم بنت', e: '👧' },
    { k: 'plant', n: 'نبات', e: '🌱' },
    { k: 'animal', n: 'حيوان', e: '🐪' },
    { k: 'country', n: 'بلاد', e: '🌍' },
    { k: 'job', n: 'مهنة', e: '👷' },
    { k: 'thing', n: 'جماد', e: '✏️' },
  ];
  const COLKEYS = COLS.map((c) => c.k);
  const LETTERS = [...'ابتثجحخدذرزسشصضطظعغفقكلمنهوي'];
  const HARD = [...'ثذضظغ'];
  const showL = (l) => (l === 'ا' ? 'أ' : l || '؟');
  const MAX_CELL = 24;
  const STOP_MAX_MS = 3000;            // after "خلصت": wait for every phone to send its last keystrokes (at most 3s)
  const PENDING_TTL_MS = 2500;         // a phone stops insisting on its own edit if a teammate's write replaced it
  const K_HOST = 'ta-harf-host';
  const K_PID = 'ta-pid' + SLOT, K_PLAYER = 'ta-harf-player' + SLOT;

  // Arabic normalisation for comparing words: no diacritics/tatweel, أ إ آ → ا, ة → ه, ى → ي
  const arNorm = (s) => norm(s).replace(/[ً-ٰٟـ]/g, '').replace(/[أإآٱ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي');
  const dupKey = (s) => arNorm(s).replace(/^ال/, '').replace(/\s+/g, '');
  function startsWithLetter(v, L) {
    const n = arNorm(v), l = arNorm(L);
    if (!n || !l) return false;
    if (n.startsWith('ال') && n.length > 2) {                 // "السعودية" counts for س
      if (n.slice(2).startsWith(l)) return true;
      return l === 'ا' && /^[أإآ]/.test(norm(v));              // "الهند" is not an أ word, "إلياس" is
    }
    return n.startsWith(l);
  }
  const filled = (sheet) => COLKEYS.filter((k) => norm(sheet && sheet[k])).length;

  // scores for one round: { cells: {team: {col: [ok, pts]}}, totals: {team: n} }
  function scoreRound(sheets, marks, letter, teams) {
    const cells = {}, totals = {};
    for (const t of teams) { cells[t] = {}; totals[t] = 0; }
    for (const k of COLKEYS) {
      const ok = {}, count = new Map();
      for (const t of teams) {
        const v = norm(sheets[t] && sheets[t][k]);
        const def = !!v && startsWithLetter(v, letter);
        const m = marks[t] && marks[t][k];
        ok[t] = !!v && (typeof m === 'boolean' ? m : def);
        if (ok[t]) { const key = dupKey(v); count.set(key, (count.get(key) || 0) + 1); }
      }
      for (const t of teams) {
        const v = norm(sheets[t] && sheets[t][k]);
        const pts = ok[t] ? (count.get(dupKey(v)) > 1 ? 5 : 10) : 0;
        cells[t][k] = [ok[t] ? 1 : 0, pts];
        totals[t] += pts;
      }
    }
    return { cells, totals };
  }
  const rankOf = (scores, team) => 1 + Object.values(scores).filter((v) => v > (scores[team] || 0)).length;
  const rankByScore = (scores) => Object.entries(scores).map(([name, s]) => ({ name, s })).sort((a, b) => b.s - a.s || a.name.localeCompare(b.name, 'ar'));
  const teamsOf = (players) => [...new Set(players.map((p) => p.t))];

  // =================================================================== HOST
  let G = null, hc = null, pubT = null, hbT = null, rendered = '', diceT = null;

  const hostSave = () => { if (G) LS.set(K_HOST, G); };
  const hostPlayers = () => Object.entries(G.players).map(([id, p]) => ({ id, n: p.name, t: p.team }));
  // groups that take part this round: anyone with players, plus anyone who already wrote something
  const roundTeams = () => [...new Set([...teamsOf(hostPlayers()), ...Object.keys(G.sheets || {})])];

  // scores of groups that still have players or that earned points (a kicked typo-group disappears)
  function liveScores() {
    const withPlayers = new Set(Object.values(G.players).map((p) => p.team));
    return Object.fromEntries(Object.entries(G.scores).filter(([t, v]) => v > 0 || withPlayers.has(t)));
  }
  function pubState() {
    const s = {
      v: 1, game: 'harf', gid: G.gid, phase: G.phase, round: G.round, letter: G.phase === 'pick' ? null : G.letter,
      used: G.used, kicked: G.kicked, players: hostPlayers(), scores: liveScores(), last: G.last, stopBy: G.stopBy,
    };
    if (['play', 'stop', 'review'].includes(G.phase)) s.sheets = G.sheets;
    if (G.phase === 'review') s.review = scoreRound(G.sheets, G.marks, G.letter, roundTeams());
    return s;
  }
  function hostPublish() { clearTimeout(pubT); pubT = null; if (hc && G) hc.publish(topic(G.code, 's'), JSON.stringify(pubState()), { qos: 1, retain: true }); }
  function hostPublishSoon() { if (pubT) return; pubT = setTimeout(hostPublish, 120); }
  function changed() { hostSave(); hostPublishSoon(); renderHost(); }

  async function hostCreate() {
    loading('بنجهز اللعبة…');
    const got = await connectAny();
    loading(false);
    if (!got) { toast('مش قادر أتصل بالإنترنت… اتأكد من النت وجرّب تاني', 4000); return; }
    const old = LS.get(K_HOST);
    if (old && old.code) clearRetained(old.code);
    G = {
      game: 'harf', code: makeCode(got.idx), gid: rid(), created: Date.now(), easy: $('#easy-in').checked,
      phase: 'lobby', round: 0, letter: null, used: [], players: {}, kicked: [],
      sheets: {}, marks: {}, stopBy: null, scores: {}, last: null, history: [],
    };
    hostAttach(got.client);
    changed();
  }

  async function hostResume(saved) {
    loading('بنرجّع اللعبة…');
    let client = null;
    try { client = await connectBroker(Number(saved.code[0]) - 1); } catch (e) { /* fallthrough */ }
    loading(false);
    if (!client) { toast('مش قادر أتصل… جرّب تاني', 4000); return; }
    G = saved;
    if (G.phase === 'stop') G.phase = 'review';         // a reload during the short stop pause: go straight to review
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
    $('#end-btn').hidden = false;
    keepAwake(true);
  }

  function cleanCell(v) { return norm(v).slice(0, MAX_CELL); }

  function hostOnMsg(m) {
    if (!m || typeof m.id !== 'string' || m.id.length > 40) return;
    if (m.t === 'join') {
      if (G.kicked.includes(m.id) || G.phase === 'end') return;
      const name = norm(m.n).slice(0, 14), team = norm(m.tm).slice(0, 18);
      if (!name || !team) return;
      const p = G.players[m.id];
      if (p) {
        if (p.name === name && p.team === team) { hostPublishSoon(); return; }
        p.name = name; p.team = team; pruneScores();
      } else {
        const old = Object.entries(G.players).find(([oid, q]) => oid !== m.id && q.name === name && q.team === team);
        if (old) { G.players[m.id] = old[1]; delete G.players[old[0]]; }      // same kid on a new phone
        else { G.players[m.id] = { name, team }; if (G.phase === 'lobby') sfx.join(); }
      }
      if (!(team in G.scores)) G.scores[team] = 0;
      changed();
      return;
    }
    const p = G.players[m.id];
    if (!p || m.r !== G.round) return;
    const team = p.team;
    if (m.t === 'cell' || m.t === 'cells' || m.t === 'done') {
      if (!['play', 'stop'].includes(G.phase)) return;
      const sheet = G.sheets[team] || (G.sheets[team] = {});
      let touched = false;
      const put = (k, v) => { if (COLKEYS.includes(k) && typeof v === 'string') { const c = cleanCell(v); if ((sheet[k] || '') !== c) { sheet[k] = c; touched = true; } } };
      if (m.t === 'cell') put(m.k, m.v);
      if (m.cells && typeof m.cells === 'object') for (const k of COLKEYS) if (k in m.cells) put(k, m.cells[k]);
      if (m.t === 'done' && G.phase === 'play' && filled(sheet) === COLKEYS.length) { hostStop(team); return; }
      if (m.t === 'cells' && G.phase === 'stop') { flushed.add(m.id); maybeReview(); }
      if (touched) { hostSave(); hostPublishSoon(); renderProgress(); }
      else if (m.t !== 'cell') hostPublishSoon();      // re-ack
    }
  }

  function hostStart() { G.phase = 'pick'; G.letter = null; changed(); }
  function pickLetter(l) {
    if (!G || G.phase !== 'pick' || G.used.includes(l)) return;
    clearInterval(diceT); diceT = null;
    G.letter = l; hostSave(); renderHost(); beep(660, 0.08, 'triangle', 0.1);
  }
  function rollDice() {
    if (!G || G.phase !== 'pick' || diceT) return;
    let pool = LETTERS.filter((l) => !G.used.includes(l));
    if (G.easy && pool.some((l) => !HARD.includes(l))) pool = pool.filter((l) => !HARD.includes(l));
    if (!pool.length) { toast('كل الحروف اتلعبت! 🎉'); return; }
    const final = pool[Math.floor(Math.random() * pool.length)];
    let n = 0;
    $('#go-btn').disabled = true;
    diceT = setInterval(() => {
      n++;
      $('#hp-letter').textContent = showL(shuffle(pool)[0]);
      sfx.tick();
      if (n >= 14) { clearInterval(diceT); diceT = null; G.letter = final; hostSave(); renderHost(); sfx.good(); }
    }, 80);
  }
  function hostGo() {
    if (!G || G.phase !== 'pick' || !G.letter || diceT) return;
    G.round++; G.used.push(G.letter); G.sheets = {}; G.marks = {}; G.stopBy = null; G.phase = 'play';
    sfx.start();
    changed();
  }
  let flushed = new Set(), stopT = null;
  function hostStop(team) {
    if (!G || G.phase !== 'play') return;
    G.phase = 'stop'; G.stopBy = team || null;
    flushed = new Set();
    sfx.stop();
    hostSave(); hostPublish(); renderHost();              // tell every phone right away
    clearTimeout(stopT); stopT = setTimeout(goReview, STOP_MAX_MS);
  }
  function maybeReview() { if (Object.keys(G.players).every((id) => flushed.has(id))) setTimeout(goReview, 150); }
  function goReview() { clearTimeout(stopT); if (G && G.phase === 'stop') { G.phase = 'review'; changed(); } }
  function toggleMark(team, k) {
    if (!G || G.phase !== 'review') return;
    const cur = scoreRound(G.sheets, G.marks, G.letter, roundTeams()).cells[team][k][0] === 1;
    if (!norm(G.sheets[team] && G.sheets[team][k])) return;          // empty stays 0
    (G.marks[team] || (G.marks[team] = {}))[k] = !cur;
    beep(cur ? 300 : 700, 0.06, 'triangle', 0.08);
    changed();
  }
  function hostApprove() {
    if (!G || G.phase !== 'review') return;
    const { totals } = scoreRound(G.sheets, G.marks, G.letter, roundTeams());
    for (const [t, n] of Object.entries(totals)) G.scores[t] = (G.scores[t] || 0) + n;
    G.last = totals;
    G.history.push({ letter: G.letter, totals });
    G.phase = 'board';
    sfx.good();
    changed();
  }
  function hostFinal() { if (!G) return; G.phase = 'end'; sfx.win(); setTimeout(() => rain(80), 300); changed(); }
  function pruneScores() {
    const withPlayers = new Set(Object.values(G.players).map((p) => p.team));
    for (const t of Object.keys(G.scores)) if (!G.scores[t] && !withPlayers.has(t) && !(G.sheets && G.sheets[t])) delete G.scores[t];
  }
  function hostKick(id) {
    const p = G.players[id]; if (!p) return;
    if (!confirm(`تشيل "${p.name}" من اللعبة؟`)) return;
    delete G.players[id]; G.kicked.push(id);
    pruneScores();
    changed();
  }
  function hostClose() {
    const c = hc, code = G && G.code;
    clearInterval(hbT); clearInterval(diceT); diceT = null;
    hc = null; G = null; rendered = '';
    keepAwake(false);
    if (c && code) {
      let ended = false; const end = () => { if (!ended) { ended = true; c.end(true); } };
      try { c.publish(topic(code, 's'), '', { qos: 1, retain: true }, end); } catch (e) { end(); }
      setTimeout(end, 4000);
    } else if (code) clearRetained(code);
    LS.del(K_HOST);
    $('#end-btn').hidden = true; $('#net').hidden = true;
    hostSetup();
  }

  const joinUrl = (code) => location.origin + location.pathname + '?c=' + code;
  const boardLi = (name, s, extra = '', me = '') => `<li class="${name === me ? 'me' : ''}" style="--c:${teamColor(name)}"><span class="dot"></span><span class="nm">${esc(name)}${extra}</span><span class="sc">${fmt(s)}</span></li>`;
  function membersOf(team, players) { return players.filter((p) => p.t === team).map((p) => esc(p.n)).join('، '); }
  function podiumHtml(ranked, players) {
    const order = [ranked[1], ranked[0], ranked[2]], cls = ['p2', 'p1', 'p3'], medal = ['🥇', '🥈', '🥉'];
    const scores = Object.fromEntries(ranked.map((t) => [t.name, t.s]));
    return order.map((t, i) => t ? `<div class="pod ${cls[i]}" style="--c:${teamColor(t.name)}"><div class="nm">${esc(t.name)}</div><div class="mm">${membersOf(t.name, players)}</div><div class="blk">${medal[rankOf(scores, t.name) - 1] || '🎖️'}<small>${fmt(t.s)}</small></div></div>` : '<div class="pod"></div>').join('');
  }

  function renderProgress() {
    if (!G || !['play', 'stop'].includes(G.phase)) return;
    const players = hostPlayers();
    $('#hy-prog').innerHTML = roundTeams().sort((a, b) => a.localeCompare(b, 'ar')).map((t) => {
      const n = filled(G.sheets[t]);
      return `<div class="prow" style="--c:${teamColor(t)}"><b>${esc(t)}</b><span class="pbar"><i style="width:${(n / COLKEYS.length) * 100}%"></i></span><span class="pn">${n}/7${G.stopBy === t ? ' ✋' : ''}</span><small>${membersOf(t, players)}</small></div>`;
    }).join('') || '<div class="empty">مفيش مجموعات لسه</div>';
  }

  function renderHost() {
    if (!G) return;
    const players = hostPlayers();
    const key = G.phase + ':' + G.round + ':' + (G.phase === 'pick' ? G.letter : '');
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
      $('#hl-count').textContent = teamsOf(players).length;
      $('#start-btn').disabled = players.length === 0;
      const teams = teamsOf(players).sort((a, b) => a.localeCompare(b, 'ar'));
      $('#hl-teams').innerHTML = teams.length ? teams.map((t) => `<div class="team" style="--c:${teamColor(t)}"><h4>${esc(t)}</h4><div class="mem">${players.filter((p) => p.t === t).map((m) => `<button class="mchip" data-kick="${esc(m.id)}" title="شيل">${esc(m.n)}</button>`).join('')}</div></div>`).join('')
        : '<div class="empty">🙋 لسه محدش دخل… خليهم يكتبوا الكود</div>';
      return;
    }
    if (G.phase === 'pick') {
      show('s-hpick');
      $('#hp-round').textContent = `الجولة ${G.round + 1}`;
      if (!diceT) $('#hp-letter').textContent = showL(G.letter);
      $('#hp-letter').classList.toggle('on', !!G.letter);
      $('#go-btn').disabled = !G.letter || !!diceT;
      $('#hp-letters').innerHTML = LETTERS.map((l) => `<button class="lt ${G.used.includes(l) ? 'used' : ''} ${G.letter === l ? 'on' : ''} ${HARD.includes(l) ? 'hard' : ''}" data-letter="${l}" ${G.used.includes(l) ? 'disabled' : ''}>${showL(l)}</button>`).join('');
      return;
    }
    if (G.phase === 'play' || G.phase === 'stop') {
      show('s-hplay');
      $('#hy-letter').textContent = showL(G.letter);
      $('#hy-title').textContent = G.phase === 'stop' ? `🛑 ${G.stopBy ? groupLabel(G.stopBy) + ' قالت خلصت!' : 'الجولة وقفت!'}` : `الجولة ${G.round}: اكتبوا!`;
      $('#stop-btn').hidden = G.phase !== 'play';
      renderProgress();
      return;
    }
    if (G.phase === 'review') {
      show('s-hreview');
      $('#hr-letter').textContent = showL(G.letter);
      $('#hr-stop').textContent = G.stopBy ? `${groupLabel(G.stopBy)} خلصت الأول ✋` : 'المضيف وقّف الجولة';
      const teams = roundTeams().sort((a, b) => a.localeCompare(b, 'ar'));
      const sc = scoreRound(G.sheets, G.marks, G.letter, teams);
      $('#hr-cols').innerHTML = COLS.map((c) => `<div class="rev-col"><h3>${c.e} ${c.n}</h3>${teams.map((t) => {
        const v = norm(G.sheets[t] && G.sheets[t][c.k]);
        const [ok, pts] = sc.cells[t][c.k];
        const dup = ok && pts === 5;
        return `<button class="rev-row ${v ? (ok ? 'ok' : 'no') : 'empty'}" data-team="${esc(t)}" data-col="${c.k}" ${v ? '' : 'disabled'} style="--c:${teamColor(t)}"><span class="dot"></span><span class="tn">${esc(t)}</span><span class="tv">${v ? esc(v) : '—'}</span><span class="pts p${pts}">${dup ? '5 🔁' : pts}</span><span class="mk">${v ? (ok ? '✅' : '❌') : ''}</span></button>`;
      }).join('')}</div>`).join('');
      const tot = rankByScore(sc.totals);
      $('#approve-btn').textContent = 'اعتمد النتيجة ✅';
      $('#approve-btn').title = tot.map((x) => `${x.name}: ${x.s}`).join(' · ');
      return;
    }
    if (G.phase === 'board') {
      show('s-hboard');
      $('#hb-round').textContent = `الجولة ${G.round}`;
      const ranked = rankByScore(Object.fromEntries(Object.entries(G.scores).filter(([t]) => teamsOf(players).includes(t) || G.scores[t] > 0)));
      $('#hb-teams').innerHTML = ranked.map((t) => boardLi(t.name, t.s, `<span class="sub">${membersOf(t.name, players)}${G.last && t.name in G.last ? ` · الجولة دي +${G.last[t.name]}` : ''}</span>`)).join('');
      $('#hb-letters').textContent = 'الحروف اللي اتلعبت: ' + G.used.map(showL).join(' · ');
      return;
    }
    if (G.phase === 'end') {
      show('s-hend');
      if (fresh) {
        const ranked = rankByScore(liveScores());
        $('#he-podium').innerHTML = podiumHtml(ranked, players);
        $('#he-teams').innerHTML = ranked.map((t) => boardLi(t.name, t.s, `<span class="sub">${membersOf(t.name, players)}</span>`)).join('');
      }
    }
  }

  function hostSetup() {
    show('s-setup');
    const saved = LS.get(K_HOST);
    const ok = saved && saved.code && saved.phase !== 'end' && Date.now() - saved.created < 6 * 3600e3;
    $('#resume-box').innerHTML = ok ? `<div class="card resume"><span class="em">⏸️</span><div class="grow"><b>فيه لعبة حروف شغالة (كود ${esc(saved.code)})</b><div class="muted small">${Object.keys(saved.players).length} لاعب · ${saved.round} جولة</div></div><button class="btn" id="resume-btn">كمّلها ▶</button><button class="pill" id="discard-btn">امسحها</button></div>` : '';
  }

  // =================================================================== PLAYER
  const P = { code: null, id: null, name: '', team: '', pickedTeam: '', client: null, S: null, gid: null, lastMsg: 0, joined: false, wantJoin: false, retained: false, joinT: null, watchT: null, local: {}, pending: {}, pendingAt: {}, sendT: {}, round: 0, shownFor: '', flushedRound: -1 };
  P.id = LS.get(K_PID) || rid(); LS.set(K_PID, P.id);

  function send(m) { if (P.client) P.client.publish(topic(P.code, 'u'), JSON.stringify({ ...m, id: P.id }), { qos: 1 }); }

  async function playerConnect(code, auto = false) {
    const msg = $('#join-msg');
    if (!/^[1-3]\d{4}$/.test(code)) { msg.textContent = 'الكود 5 أرقام، اتأكد منه 🙏'; show('s-home'); return; }
    msg.textContent = '';
    loading('بندوّر على اللعبة…');
    let client;
    try { client = await connectBroker(Number(code[0]) - 1); } catch (e) { loading(false); show('s-home'); msg.textContent = 'مش قادر أتصل بالإنترنت… جرّب تاني'; return; }
    P.code = code; P.client = client;
    watchNet(client);
    let gotFirst = false, live = false;
    const firstT = setTimeout(() => {
      if (gotFirst) return;
      loading(false); client.end(true); P.client = null; $('#net').hidden = true;
      if (auto) LS.del(K_PLAYER);
      show('s-home'); if (!auto) msg.textContent = 'مفيش لعبة بالكود ده 🤔 اتأكد منه';
    }, 7000);
    client.subscribe(topic(code, 's'), { qos: 1 });
    client.on('message', (t, buf, pkt) => {
      if (t !== topic(code, 's') || P.client !== client) return;
      const raw = buf.toString();
      if (!gotFirst) {
        gotFirst = true; clearTimeout(firstT); loading(false);
        setTimeout(() => { if (!live && P.client === client && P.S && P.S.phase !== 'end') playerDead(); }, 15000);
      }
      if (!raw) { playerGone(); return; }
      let s; try { s = JSON.parse(raw); } catch (e) { return; }
      P.retained = !!(pkt && pkt.retain);
      if (!P.retained) { live = true; P.lastMsg = Date.now(); banner(''); } else if (!P.lastMsg) P.lastMsg = Date.now();
      playerState(s);
    });
    clearInterval(P.watchT);
    P.watchT = setInterval(() => { if (P.client && P.S && P.S.phase !== 'end' && Date.now() - P.lastMsg > 13000) banner('⏳ مستنيين المضيف…'); }, 2000);
    const u = new URL(location.href); u.searchParams.set('c', code); u.searchParams.delete('home'); history.replaceState(null, '', u);
  }
  function stopLoops() { clearInterval(P.joinT); P.joinT = null; }
  function playerGone() {
    stopLoops();
    if (P.S && P.S.phase === 'end') return;
    LS.del(K_PLAYER);
    message('👋', 'اللعبة خلصت', 'المضيف قفل اللعبة. لو فيه لعبة جديدة اكتب الكود الجديد.');
  }
  function playerDead() {
    stopLoops(); clearInterval(P.watchT);
    LS.del(K_PLAYER);
    if (P.client) { P.client.end(true); P.client = null; }
    $('#net').hidden = true; $('#me').hidden = true; banner(''); loading(false);
    message('😴', 'المضيف مش متصل', 'اللعبة دي واقفة. لو المضيف عمل لعبة جديدة، اكتب الكود الجديد.');
  }
  function requestJoin() {
    P.wantJoin = true;
    const go = () => send({ t: 'join', n: P.name, tm: P.team });
    go(); clearInterval(P.joinT); P.joinT = setInterval(go, 2000);
  }

  function playerState(s) {
    if (s.game !== 'harf') {                         // this code is a quiz: open the quiz page
      location.replace('./?c=' + P.code + (SLOT ? '&p=' + SLOT : ''));
      return;
    }
    const prev = P.S; P.S = s;
    if (P.gid && s.gid !== P.gid) { P.joined = false; P.wantJoin = false; }
    P.gid = s.gid;
    if (s.kicked && s.kicked.includes(P.id)) {
      stopLoops(); LS.del(K_PLAYER); P.client.end(true); P.client = null;
      P.id = rid(); LS.set(K_PID, P.id);
      message('🚫', 'المضيف شالك من اللعبة', 'لو ده غلط، كلّم المضيف وادخل تاني.');
      return;
    }
    const me = s.players.find((p) => p.id === P.id);
    if (me) {
      if (!P.joined) { P.joined = true; P.wantJoin = false; stopLoops(); }
      P.name = me.n; P.team = me.t;
      LS.set(K_PLAYER, { code: P.code, gid: s.gid, name: me.n, team: me.t, ts: Date.now() });
      const b = $('#me'); b.hidden = false; b.innerHTML = `<b>${esc(me.n)}</b><small>${esc(me.t)}</small>`;
    } else {
      P.joined = false;
      const saved = LS.get(K_PLAYER);
      if (!P.wantJoin && saved && saved.code === P.code && saved.gid === s.gid && saved.name) {
        if (s.players.some((p) => p.n === saved.name && p.t === saved.team)) {
          // someone else now holds this name in this group (e.g. two kids called محمد): ask for a different name
          LS.del(K_PLAYER); renderWho(true);
          $('#who-msg').textContent = 'الاسم ده اتاخد على موبايل تاني، زوّد عليه حرف أو رقم';
          return;
        }
        P.name = saved.name; P.team = saved.team; requestJoin();
      }
    }
    if (s.phase === 'end' && !me) { message('🏁', 'اللعبة دي خلصت', 'استنى المضيف يعمل لعبة جديدة.'); return; }
    if (!me) { if (P.wantJoin) { loading('بندخّلك…'); return; } renderWho(show.cur !== 's-who'); return; }
    loading(false);
    if (s.phase === 'lobby' || s.phase === 'pick') return renderWait(s);
    if (s.phase === 'play' || s.phase === 'stop') return renderPlay(s, prev);
    if (s.phase === 'review' || s.phase === 'board') return renderResult(s, prev);
    if (s.phase === 'end') return renderEnd(s);
  }

  // ---------- join form (same flow as the quiz)
  function renderWho(first) {
    const s = P.S;
    show('s-who');
    if (first) {
      const saved = LS.get(K_PLAYER) || LS.get('ta-player' + SLOT);   // reuse the name typed in the quiz
      if (saved && saved.name && !$('#name-in').value) $('#name-in').value = saved.name;
      $('#team-sugg').innerHTML = TEAM_SUGG.map((t) => `<button type="button" class="chip" data-sugg="${esc(t)}">${esc(t)}</button>`).join('');
    }
    const typed = norm($('#team-in').value);
    const teams = teamsOf(s.players).sort((a, b) => a.localeCompare(b, 'ar'));
    const html = teams.length ? teams.map((t) => {
      const mem = s.players.filter((p) => p.t === t), full = mem.length >= MAX_TEAM;
      return `<button type="button" class="tp ${P.pickedTeam === t && !typed ? 'on' : ''}" data-team="${esc(t)}" style="--c:${teamColor(t)}" ${full ? 'disabled' : ''}><b>${esc(t)}</b><span>${full ? 'كاملة ✋ · ' : ''}${mem.map((m) => esc(m.n)).join('، ')}</span></button>`;
    }).join('') : '<p class="muted small" style="grid-column:1/-1;margin:0">لسه مفيش مجموعات… اعمل مجموعة جديدة تحت 👇</p>';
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
    const reclaim = ps.some((p) => p.id !== P.id && p.n === name && p.t === team);
    if (reclaim && !confirm(`إنت نفس «${name}» اللي في المجموعة دي على موبايل تاني؟`)) {
      msg.textContent = 'الاسم ده موجود في المجموعة، زوّد عليه حرف أو رقم'; return;
    }
    if (!reclaim) {
      if (ps.some((p) => p.id !== P.id && p.n === name)) { msg.textContent = 'الاسم ده موجود، زوّد عليه حرف أو رقم'; return; }
      if (ps.filter((p) => p.t === team && p.id !== P.id).length >= MAX_TEAM) { msg.textContent = 'المجموعة دي كاملة (3)، اختار غيرها'; return; }
    }
    msg.textContent = '';
    P.name = name; P.team = team;
    LS.set(K_PLAYER, { code: P.code, gid: P.gid, name, team, ts: Date.now() });
    loading('بندخّلك…');
    requestJoin();
  }

  // ---------- waiting (lobby, or host choosing the letter)
  function renderWait(s) {
    show('s-wait');
    const picking = s.phase === 'pick';
    $('#pw-em').textContent = picking ? '🎲' : '⏳';
    $('#pw-title').textContent = picking ? 'المضيف بيختار الحرف… جهّزوا نفسكم!' : 'إنت جوه! استنى المضيف يبدأ';
    const tb = $('#pw-team'); tb.textContent = P.team; tb.style.setProperty('--c', teamColor(P.team));
    $('#pw-members').innerHTML = s.players.filter((p) => p.t === P.team).map((m) => `<span class="mchip">${m.id === P.id ? '⭐ ' : ''}${esc(m.n)}</span>`).join('');
    $('#pw-sub').textContent = picking && s.round ? `الجولة ${s.round + 1} · نقط مجموعتك لحد دلوقتي: ${fmt(s.scores[P.team] || 0)}` : `${teamsOf(s.players).length} مجموعة دخلوا لحد دلوقتي`;
  }

  // ---------- the shared sheet
  function buildSheet(letter) {
    $('#pp-sheet').innerHTML = COLS.map((c) => `<label class="cellrow" data-col="${c.k}"><span class="cl">${c.e} ${c.n}</span><input class="text-input cell" data-col="${c.k}" maxlength="${MAX_CELL}" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="${showL(letter)}…"></label>`).join('');
  }
  function sendCell(k) {
    clearTimeout(P.sendT[k]);
    if (!P.S || P.S.phase !== 'play') return;
    send({ t: 'cell', r: P.round, k, v: P.local[k] || '' });
  }
  function updateDone() {
    const s = P.S, n = COLKEYS.filter((k) => norm(P.local[k])).length;
    const can = s && s.phase === 'play' && n === COLKEYS.length;
    $('#done-btn').disabled = !can;
    $('#pp-hint').textContent = s && s.phase !== 'play' ? '' : can ? 'كله تمام؟ دوس خلصت وكل المجموعات هتقف!' : `املوا الـ7 خانات الأول (${n}/7)`;
  }
  function paintCell(k) {
    const row = $(`.cellrow[data-col="${k}"]`); if (!row || !P.S) return;
    const v = norm(P.local[k]);
    row.classList.toggle('warn', !!v && !startsWithLetter(v, P.S.letter));
    row.classList.toggle('full', !!v);
  }
  function renderPlay(s, prev) {
    show('s-pplay');
    const newRound = P.round !== s.round || !$('#pp-sheet').children.length;
    if (newRound) {
      P.round = s.round; P.local = {}; P.pending = {}; P.pendingAt = {};
      Object.values(P.sendT).forEach(clearTimeout); P.sendT = {};
      $('#pp-letter').textContent = showL(s.letter); $('#pp-letter2').textContent = showL(s.letter);
      buildSheet(s.letter);
      buzz([60, 40, 60]); sfx.start();
    }
    const mine = (s.sheets && s.sheets[P.team]) || {};
    for (const c of COLS) {
      const inp = $(`input.cell[data-col="${c.k}"]`);
      const server = mine[c.k] || '';
      const focused = document.activeElement === inp;
      if (P.pending[c.k] !== undefined) {               // my own edit is on its way: keep it until the host has it
        if (norm(server) === norm(P.pending[c.k])) delete P.pending[c.k];
        else if (!focused && Date.now() - (P.pendingAt[c.k] || 0) > PENDING_TTL_MS) delete P.pending[c.k];   // a teammate's write won
      }
      if (P.pending[c.k] === undefined) {               // nothing of mine in flight: the host's copy is the truth
        P.local[c.k] = server;
        if (inp.value !== server) inp.value = server;   // safe even when focused: I haven't typed since the last echo
      }
      paintCell(c.k);
    }
    const stopped = s.phase === 'stop';
    $$('#pp-sheet input').forEach((i) => { i.disabled = stopped; });
    if (stopped && P.flushedRound !== s.round) {
      // somebody said خلصت: lock, and send ONLY my own unconfirmed edits (never a stale copy of a teammate's box).
      // Always send it, even empty: the host waits for every phone's flush before review.
      P.flushedRound = s.round;
      Object.values(P.sendT).forEach(clearTimeout); P.sendT = {};
      send({ t: 'cells', r: P.round, cells: myEdits() });
      if (document.activeElement) document.activeElement.blur();
      sfx.stop(); buzz([200, 80, 200]);
    }
    $('#done-btn').hidden = stopped;
    $('#pp-stopbox').classList.toggle('stopped', stopped);
    if (stopped) $('#pp-hint').innerHTML = `🛑 <b>${esc(s.stopBy ? groupLabel(s.stopBy) : 'المضيف')}</b> ${s.stopBy ? 'قالت خلصت! القلم لتحت ✋' : 'وقّف الجولة'}`;
    else updateDone();
  }
  function onCellInput(e) {
    const k = e.target.dataset.col; if (!k || !P.S || P.S.phase !== 'play') return;
    const v = e.target.value.slice(0, MAX_CELL);
    P.local[k] = v; P.pending[k] = v; P.pendingAt[k] = Date.now();
    paintCell(k); updateDone();
    clearTimeout(P.sendT[k]); P.sendT[k] = setTimeout(() => sendCell(k), 350);
  }
  const myEdits = () => Object.fromEntries(Object.keys(P.pending).map((k) => [k, P.local[k] || '']));
  function pressDone() {
    if (!P.S || P.S.phase !== 'play') return;
    if (COLKEYS.some((k) => !norm(P.local[k]))) return;
    send({ t: 'done', r: P.round, cells: myEdits() });
    $('#done-btn').disabled = true; $('#pp-hint').textContent = '⏳ بنبلّغ الكل…';
    beep(880, 0.08, 'square', 0.08); buzz(80);
  }

  // ---------- review + scoreboard on the phone
  function renderResult(s, prev) {
    show('s-pres');
    const card = $('#pr-card');
    const myScore = s.scores[P.team] || 0;
    const ranked = rankByScore(s.scores), myRank = rankOf(s.scores, P.team);
    if (s.phase === 'review') {
      const cells = s.review && s.review.cells[P.team];
      const mine = (s.sheets && s.sheets[P.team]) || {};
      const total = s.review && s.review.totals[P.team] || 0;
      card.className = 'card narrow';
      card.innerHTML = `<div class="center"><div class="letter-big xs">${showL(s.letter)}</div><h2>🗣️ قفوا واقروا إجاباتكم!</h2><p class="muted small">المضيف بيعلّم على الإجابات اللي الكل رفضها</p></div>
        <div class="mysheet">${COLS.map((c) => {
          const v = norm(mine[c.k]); const [ok, pts] = cells ? cells[c.k] : [0, 0];
          return `<div class="mrow ${v ? (ok ? 'ok' : 'no') : 'empty'}"><span class="cl">${c.e} ${c.n}</span><span class="tv">${v ? esc(v) : '—'}</span><span class="pts p${pts}">${ok && pts === 5 ? '5 🔁' : pts}</span></div>`;
        }).join('')}</div>
        <div class="round-total">نقط الجولة دي: <b>${fmt(total)}</b></div>`;
    } else {
      const got = s.last && P.team in s.last ? s.last[P.team] : 0;
      card.className = 'card narrow center';
      card.innerHTML = `<div class="em">${myRank === 1 ? '🥇' : myRank === 2 ? '🥈' : myRank === 3 ? '🥉' : '🎖️'}</div>
        <h2>${esc(groupLabel(P.team))}: +${fmt(got)} في الجولة دي</h2>
        <div class="stats"><div class="stat"><b>#${myRank}</b><span>ترتيبكم من ${ranked.length}</span></div><div class="stat"><b>${fmt(myScore)}</b><span>مجموع نقطكم</span></div></div>
        <h3>الترتيب</h3><ol class="board">${ranked.map((t) => boardLi(t.name, t.s, '', P.team)).join('')}</ol>`;
      if (P.shownFor !== 'board' + s.round) { P.shownFor = 'board' + s.round; sfx.good(); }
    }
  }
  function renderEnd(s) {
    stopLoops();
    show('s-pend');
    const ranked = rankByScore(s.scores), r = rankOf(s.scores, P.team);
    $('#pe-card').innerHTML = `<div class="em">${['🥇', '🥈', '🥉'][r - 1] || '🎖️'}</div>
      <h2>${r === 1 ? `${esc(groupLabel(P.team))} كسبت! 🎉` : `${esc(groupLabel(P.team))} في المركز ${r}`}</h2>
      <h3>الترتيب النهائي</h3><ol class="board">${ranked.map((t) => boardLi(t.name, t.s, '', P.team)).join('')}</ol>`;
    if (P.shownFor !== 'end') { P.shownFor = 'end'; if (r === 1) { sfx.win(); rain(70); } else sfx.good(); }
    LS.del(K_PLAYER);
  }

  // =================================================================== wiring
  document.addEventListener('click', (e) => {
    const t = e.target.closest('button, a');
    if (!t) return;
    if (t.dataset.kick) hostKick(t.dataset.kick);
    else if (t.dataset.letter) pickLetter(t.dataset.letter);
    else if (t.classList.contains('rev-row')) toggleMark(t.dataset.team, t.dataset.col);
    else if (t.dataset.team && t.closest('#team-list')) { P.pickedTeam = t.dataset.team; $('#team-in').value = ''; renderWho(false); }
    else if (t.dataset.sugg) { $('#team-in').value = t.dataset.sugg; P.pickedTeam = ''; renderWho(false); }
    else if (t.id === 'create-btn') hostCreate();
    else if (t.id === 'resume-btn') hostResume(LS.get(K_HOST));
    else if (t.id === 'discard-btn') { if (confirm('تمسح اللعبة القديمة؟')) { const o = LS.get(K_HOST); if (o) clearRetained(o.code); LS.del(K_HOST); hostSetup(); } }
    else if (t.id === 'start-btn') hostStart();
    else if (t.id === 'dice-btn') rollDice();
    else if (t.id === 'go-btn') hostGo();
    else if (t.id === 'stop-btn') hostStop(null);
    else if (t.id === 'approve-btn') hostApprove();
    else if (t.id === 'next-btn') hostStart();
    else if (t.id === 'final-btn') { if (confirm('تنهي اللعبة وتطلع النتيجة النهائية؟')) hostFinal(); }
    else if (t.id === 'new-game') hostClose();
    else if (t.id === 'end-btn') { if (confirm('تنهي اللعبة لكل الناس؟')) hostClose(); }
    else if (t.id === 'done-btn') pressDone();
    else if (t.id === 'copy-link') {
      const url = joinUrl(G.code);
      (navigator.clipboard ? navigator.clipboard.writeText(url) : Promise.reject()).then(() => toast('اتنسخ ✅')).catch(() => prompt('انسخ الرابط:', url));
    }
  });
  $('#pp-sheet').addEventListener('input', onCellInput);
  $('#pp-sheet').addEventListener('focusout', (e) => { const k = e.target.dataset && e.target.dataset.col; if (k && P.pending[k] !== undefined) sendCell(k); });
  $('#pp-sheet').addEventListener('keydown', (e) => {          // Enter jumps to the next box
    if (e.key !== 'Enter' || !e.target.classList.contains('cell')) return;
    e.preventDefault();
    const all = $$('#pp-sheet input'), i = all.indexOf(e.target);
    if (all[i + 1]) all[i + 1].focus(); else e.target.blur();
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
  document.addEventListener('keydown', (e) => {               // host on a laptop: Enter = main button
    if (!G || !hc || e.target.closest('input, textarea') || e.repeat || e.key !== 'Enter') return;
    e.preventDefault();
    if (G.phase === 'lobby' && Object.keys(G.players).length) hostStart();
    else if (G.phase === 'pick') { if (G.letter) hostGo(); else rollDice(); }
    else if (G.phase === 'review') hostApprove();
    else if (G.phase === 'board') hostStart();
  });
  window.addEventListener('beforeunload', (e) => { if (G && !['lobby', 'end'].includes(G.phase)) { e.preventDefault(); e.returnValue = ''; } });

  // ---------- boot
  const qs = new URLSearchParams(location.search);
  const urlCode = qs.has('home') ? null : (toAscii(qs.get('c') || '').replace(/\D/g, '').slice(0, 5) || null);
  let savedP = LS.get(K_PLAYER);
  if (savedP && !(savedP.ts && Date.now() - savedP.ts < 6 * 3600e3)) { LS.del(K_PLAYER); savedP = null; }
  if (location.hash === '#host') {
    if (LS.get('ta-host-ok') === true) hostSetup(); else show('s-pin');
  } else if (urlCode) {
    $('#code-in').value = urlCode;
    playerConnect(urlCode, !!(savedP && savedP.code === urlCode));
  } else if (savedP && savedP.code && !qs.has('home')) {
    $('#code-in').value = savedP.code;
    playerConnect(savedP.code, true);
  } else {
    show('s-home');
  }
})();

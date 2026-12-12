(function () {
  'use strict';

  const L = window.ChordLib;
  const RUN_SECONDS = 60;
  const BUFFER_SECONDS = 5;
  const BEEP_GUARD_MS = 250;      // ignore detections right after the "go" beep
  const FINISH_GRACE_MS = 300;    // let late chord-matching results arrive before saving
  const MATCH_MARGIN = 0.02;      // min similarity difference to call a chord
  const MAX_FRAMES = 400;         // ~4s of history in the live graph
  const RING_C = 2 * Math.PI * 88;
  const STORE_SESSIONS = 'chordChanges.sessions.v1';
  const STORE_SETTINGS = 'chordChanges.settings.v1';
  const SLOTS = ['A', 'B'];       // internal keys (kept for saved data); shown as 1 and 2
  const SLOT_NUM = { A: 1, B: 2 };
  const MODE_LABELS = { strum: 'Every strum', match: 'Chord matching' };

  const $ = (sel, root = document) => root.querySelector(sel);

  /* ---------- persistence ---------- */

  function load(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) {
      return fallback;
    }
  }

  function store(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (e) { /* storage unavailable - keep going in memory */ }
  }

  function validChord(c) {
    if (!c || !Array.isArray(c.frets) || c.frets.length !== 6) return null;
    return {
      name: String(c.name || ''),
      frets: c.frets.map((f) => (Number.isInteger(f) && f >= 0 && f <= 24 ? f : null)),
    };
  }

  /* Chord library: tab -> name. A key with an empty name still lists the chord (presets fall back to their own name). */
  function validLibrary(lib) {
    const out = {};
    if (lib && typeof lib === 'object') {
      for (const [tab, name] of Object.entries(lib)) {
        const frets = L.parseTab(tab);
        if (frets) out[L.formatTab(frets)] = String(name || '').slice(0, 16);
      }
    }
    return out;
  }

  const intIn = (v, lo, hi, fallback) => (Number.isInteger(v) && v >= lo && v <= hi ? v : fallback);
  const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

  /* Used for both localStorage and imported files, so anything malformed falls back to defaults. */
  function readSettings(saved) {
    if (!saved || typeof saved !== 'object') saved = {};
    return {
      mode: saved.mode === 'match' ? 'match' : 'strum',
      sensitivity: intIn(saved.sensitivity, 1, 10, 5),
      minGapMs: intIn(saved.minGapMs, 100, 1000, 250),
      beeps: saved.beeps !== false,
      rejectHits: saved.rejectHits !== false,
      flash: saved.flash !== false,
      chords: {
        A: validChord(saved.chords && saved.chords.A) || { name: 'C', frets: L.parseTab('x32010') },
        B: validChord(saved.chords && saved.chords.B) || { name: 'G', frets: L.parseTab('320003') },
      },
      library: validLibrary(saved.library),
    };
  }

  function validSession(s) {
    if (!s || typeof s !== 'object' || !s.chords) return null;
    const chords = {};
    for (const k of SLOTS) {
      const c = s.chords[k];
      const frets = c && L.parseTab(String(c.tab));
      if (!frets) return null;
      chords[k] = { name: String(c.name || ''), tab: L.formatTab(frets) };
    }
    const changes = intIn(s.changes, 0, 10000, null);
    const date = new Date(s.date);
    if (changes === null || Number.isNaN(date.getTime())) return null;
    return {
      id: String(s.id || newId()),
      date: date.toISOString(),
      pair: [chords.A.tab, chords.B.tab].sort().join('|'),
      chords,
      mode: s.mode === 'match' ? 'match' : 'strum',
      strums: intIn(s.strums, 0, 10000, 0),
      ignoredHits: intIn(s.ignoredHits, 0, 10000, 0),
      detected: intIn(s.detected, 0, 10000, changes),
      changes,
      onsets: Array.isArray(s.onsets) ? s.onsets : [],
    };
  }
  const validSessions = (list) => (Array.isArray(list) ? list.map(validSession).filter(Boolean) : []);

  const savedSettings = load(STORE_SETTINGS, {});
  const settings = readSettings(savedSettings);
  let sessions = validSessions(load(STORE_SESSIONS, []));

  const saveSettings = () => store(STORE_SETTINGS, settings);
  const saveSessions = () => store(STORE_SESSIONS, sessions);

  const chordName = (slot) => settings.chords[slot].name.trim() || `Chord ${SLOT_NUM[slot]}`;
  const tabOf = (slot) => L.formatTab(settings.chords[slot].frets);
  const pairKey = () => SLOTS.map(tabOf).sort().join('|');
  const pairLabel = () => `${chordName('A')} ⇄ ${chordName('B')}`;

  const libraryName = (tab) => (settings.library[tab] || '').trim();
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const byName = (a, b) => (!a.name - !b.name) || collator.compare(a.name, b.name) || collator.compare(a.tab, b.tab);

  /* Chords in a practised pair join the library (keeping any existing name). */
  function addToLibrary(tab, name) {
    const n = String(name || '').trim();
    if (!(tab in settings.library)) settings.library[tab] = /^Chord [12]$/.test(n) ? '' : n.slice(0, 16);
  }

  // Data saved before the library existed: build it from past sessions, newest names first.
  if (!savedSettings || !savedSettings.library) {
    sessions.slice().reverse().forEach((s) => SLOTS.forEach((k) => addToLibrary(s.chords[k].tab, s.chords[k].name)));
  }

  /* The library is an explicit list: chords added, named on a card, or practised. */
  const libraryTabs = () => Object.keys(settings.library).filter((t) => L.notesOf(L.parseTab(t)).length > 0);

  /* Rename a voicing everywhere. fromSlot is the card being typed in, which already holds the new name. */
  function renameChord(tab, name, fromSlot) {
    settings.library[tab] = name.slice(0, 16);
    SLOTS.forEach((s) => {
      if (s === fromSlot || tabOf(s) !== tab) return;
      settings.chords[s].name = name.trim() ? name : libraryName(tab);
      refreshCard(s);
    });
    onChordsChanged();
  }

  /* ---------- chord editor ---------- */

  function buildChordCard(slot) {
    const card = $(`.chord-card[data-slot="${slot}"]`);
    const num = SLOT_NUM[slot];
    const tabLines = [5, 4, 3, 2, 1, 0].map((i) => `
      <div class="tab-line">
        <span class="tab-string">${L.STRING_LABELS[i]}</span>
        <span class="tab-rule">|</span>
        <input class="tab-fret" data-string="${i}" maxlength="2" placeholder="x" autocomplete="off"
               spellcheck="false" aria-label="${L.STRING_LABELS[i]} string fret">
        <span class="tab-rule">|</span>
      </div>`).join('');

    card.innerHTML = `
      <div class="card-head">
        <span class="slot-badge slot-${slot}" title="Chord ${num}">${num}</span>
        <input class="chord-name" type="text" maxlength="16" placeholder="Chord ${num}" aria-label="Chord ${num} name">
      </div>
      <div class="card-body">
        <div class="tab-col">
          <div class="tab-editor" role="group" aria-label="Tablature for chord ${num}">${tabLines}</div>
        </div>
        <div class="diagram-col">
          <svg class="diagram" viewBox="0 0 120 150" aria-hidden="true"></svg>
          <div class="notes muted small"></div>
        </div>
      </div>
      <label class="field"><span>Saved chord</span>
        <select class="preset"><option value="">Custom</option></select></label>
      <label class="field"><span>Shorthand, low E → high e</span>
        <input class="tab-short" type="text" spellcheck="false" autocomplete="off" placeholder="x32010"></label>`;

    const chord = () => settings.chords[slot];

    $('.chord-name', card).addEventListener('input', (e) => {
      chord().name = e.target.value;
      renameChord(tabOf(slot), e.target.value, slot);
    });

    $('.preset', card).addEventListener('change', (e) => {
      const frets = L.parseTab(e.target.value);
      if (!frets) return;
      chord().frets = frets;
      chord().name = libraryName(e.target.value);
      refreshCard(slot);
      onChordsChanged();
    });

    card.querySelectorAll('.tab-fret').forEach((input) => {
      input.addEventListener('input', () => {
        const f = L.parseFret(input.value);
        input.classList.toggle('invalid', f === undefined);
        if (f === undefined) return;
        chord().frets[Number(input.dataset.string)] = f;
        chord().name = libraryName(tabOf(slot));
        refreshCard(slot, { keepFrets: true });
        onChordsChanged();
      });
      input.addEventListener('focus', () => input.select());
    });

    $('.tab-short', card).addEventListener('input', (e) => {
      const frets = L.parseTab(e.target.value);
      e.target.classList.toggle('invalid', !frets);
      if (!frets) return;
      chord().frets = frets;
      chord().name = libraryName(tabOf(slot));
      refreshCard(slot, { keepShort: true });
      onChordsChanged();
    });

    refreshCard(slot);
  }

  function refreshCard(slot, { keepFrets = false, keepShort = false } = {}) {
    const card = $(`.chord-card[data-slot="${slot}"]`);
    const c = settings.chords[slot];
    const nameInput = $('.chord-name', card);
    if (nameInput.value !== c.name) nameInput.value = c.name;
    if (!keepFrets) {
      card.querySelectorAll('.tab-fret').forEach((input) => {
        const f = c.frets[Number(input.dataset.string)];
        input.value = f === null ? 'x' : String(f);
        input.classList.remove('invalid');
      });
    }
    if (!keepShort) {
      const short = $('.tab-short', card);
      short.value = L.formatTab(c.frets);
      short.classList.remove('invalid');
    }
    syncChordSelect(slot);
    $('.diagram', card).innerHTML = diagramMarkup(c.frets);
    const notes = L.notesOf(c.frets).map(L.noteName);
    $('.notes', card).textContent = notes.length ? `Notes: ${notes.join(' ')}` : 'No strings played';
  }

  function syncChordSelect(slot) {
    const sel = $(`.chord-card[data-slot="${slot}"] .preset`);
    const tab = tabOf(slot);
    sel.value = [...sel.options].some((o) => o.value === tab) ? tab : '';
  }

  /* Fill both "Saved chord" dropdowns from the library (the current pair is left out unless it's saved). */
  function renderChordOptions() {
    const items = libraryTabs().map((tab) => ({ tab, name: libraryName(tab) })).sort(byName);
    const html = '<option value="">Custom</option>' + items
      .map(({ tab, name }) => `<option value="${tab}">${escapeHtml(name || 'Unnamed')}  (${tab})</option>`).join('');
    SLOTS.forEach((slot) => {
      $(`.chord-card[data-slot="${slot}"] .preset`).innerHTML = html;
      syncChordSelect(slot);
    });
  }

  function diagramMarkup(frets) {
    const left = 22, top = 34, sx = 15, sy = 20, nFrets = 5;
    const fretted = frets.filter((f) => f !== null && f > 0);
    const maxF = fretted.length ? Math.max(...fretted) : 0;
    const base = maxF <= nFrets ? 1 : Math.min(...fretted);
    const parts = [];
    for (let i = 0; i < 6; i++) {
      parts.push(`<line class="d-string" x1="${left + i * sx}" y1="${top}" x2="${left + i * sx}" y2="${top + nFrets * sy}"/>`);
    }
    for (let j = 0; j <= nFrets; j++) {
      parts.push(`<line class="d-fret" x1="${left}" y1="${top + j * sy}" x2="${left + 5 * sx}" y2="${top + j * sy}"/>`);
    }
    if (base === 1) {
      parts.push(`<rect class="d-nut" x="${left - 1}" y="${top - 4}" width="${5 * sx + 2}" height="5"/>`);
    } else {
      parts.push(`<text class="d-label" x="${left - 6}" y="${top + sy / 2 + 4}" text-anchor="end">${base}</text>`);
    }
    frets.forEach((f, i) => {
      const x = left + i * sx;
      if (f === null) {
        parts.push(`<text class="d-label" x="${x}" y="${top - 12}" text-anchor="middle">×</text>`);
      } else if (f === 0) {
        parts.push(`<circle class="d-open" cx="${x}" cy="${top - 15}" r="4"/>`);
      } else {
        const y = top + (f - base + 0.5) * sy;
        parts.push(`<circle class="d-dot" cx="${x}" cy="${y}" r="6"/>`);
      }
    });
    return parts.join('');
  }

  let templates = {};

  function onChordsChanged() {
    templates = { A: L.template(settings.chords.A.frets), B: L.template(settings.chords.B.frets) };
    saveSettings();
    updateChordWarning();
    renderTimelineLegend();
    renderChordOptions();
    renderHistory();
  }

  function chordProblem() {
    for (const s of SLOTS) {
      if (!L.notesOf(settings.chords[s].frets).length) return `${chordName(s)} has no strings played.`;
    }
    return '';
  }

  function updateChordWarning() {
    const el = $('#chord-warning');
    let msg = chordProblem();
    if (!msg && settings.mode === 'match') {
      const a = L.pitchClassSet(settings.chords.A.frets).join();
      const b = L.pitchClassSet(settings.chords.B.frets).join();
      if (a === b) msg = 'Both chords contain the same notes, so chord matching can\'t tell them apart. Switch to "Every strum" counting in the detection settings.';
    }
    el.textContent = msg;
    el.hidden = !msg;
  }

  $('#swap-btn').addEventListener('click', () => {
    const { A, B } = settings.chords;
    settings.chords = { A: B, B: A };
    SLOTS.forEach((s) => refreshCard(s));
    onChordsChanged();
  });

  /* ---------- detection ---------- */

  const frames = [];
  let drawPending = false;

  const state = {
    phase: 'idle', // idle | test | countdown | run | finishing | done
    runStart: 0,
    runEnd: 0,
    strums: [],
    ignored: 0,
    loop: null,
    session: null,
  };

  const detector = new StrumDetector({ onFrame, onOnset });

  function onFrame(f) {
    frames.push(f);
    if (frames.length > MAX_FRAMES) frames.shift();
    $('#level-fill').style.width = `${Math.max(0, Math.min(100, ((f.levelDb + 80) / 80) * 100))}%`;
    requestDraw();
  }

  function requestDraw() {
    if (drawPending) return;
    drawPending = true;
    requestAnimationFrame(drawFlux);
  }

  function classify(chroma) {
    if (!chroma) return { label: '?' };
    const dot = (t) => t.reduce((sum, v, i) => sum + v * chroma[i], 0);
    const simA = dot(templates.A);
    const simB = dot(templates.B);
    if (Math.abs(simA - simB) < MATCH_MARGIN) return { label: '?' };
    return { label: simA > simB ? 'A' : 'B' };
  }

  function computeChanges(strums, mode) {
    if (mode === 'strum') return Math.max(0, strums.length - 1);
    let changes = 0;
    let last = null;
    for (const s of strums) {
      if (s.label === '?') continue;
      if (last !== null && s.label !== last) changes++;
      last = s.label;
    }
    return changes;
  }

  function onOnset({ time, chroma, rejected }) {
    const counting = state.phase === 'run' || state.phase === 'finishing';
    const listening = counting || state.phase === 'test' || state.phase === 'countdown';
    if (rejected) {
      const frame = frames.find((f) => f.time === time);
      if (frame) frame.rejected = true;
      requestDraw();
      if (counting && time >= state.runStart && time <= state.runEnd) {
        state.ignored++;
        updateCounts();
      }
      if (listening) showHeard('hit');
      return;
    }
    const { label } = classify(chroma);
    if (counting) {
      const tMs = time - state.runStart;
      if (tMs < (settings.beeps ? BEEP_GUARD_MS : 0) || time > state.runEnd) return;
      state.strums.push({ t: Math.round(tMs) / 1000, label });
      updateCounts();
      addTimelineDot(tMs / 1000, label);
      bump();
    }
    if (listening) {
      showHeard(label);
      flashScreen(label);
    }
  }

  function flashScreen(label) {
    if (!settings.flash) return;
    const el = $('#screen-flash');
    const color = { A: 'var(--chord-a)', B: 'var(--chord-b)' }[label] || 'var(--unknown)';
    el.style.setProperty('--flash-color', color);
    el.classList.remove('on');
    void el.offsetWidth;
    el.classList.add('on');
  }

  function showHeard(label) {
    const el = $('#heard');
    if (label === 'hit') {
      el.innerHTML = 'Ignored a tap or mute <span class="muted">(didn\'t ring like a chord)</span>';
    } else if (label === '?') {
      el.innerHTML = 'Heard a strum <span class="muted">(chord unclear)</span>';
    } else {
      el.innerHTML = `Heard <span class="slot-badge sm slot-${label}">${SLOT_NUM[label]}</span> ${escapeHtml(chordName(label))}`;
    }
    el.classList.remove('flash');
    void el.offsetWidth; // restart the CSS animation
    el.classList.add('flash');
  }

  function bump() {
    const el = $('#count-value');
    el.classList.remove('bump');
    void el.offsetWidth;
    el.classList.add('bump');
  }

  function updateCounts() {
    const changes = computeChanges(state.strums, settings.mode);
    $('#count-value').textContent = changes;
    const n = state.strums.length;
    const ignored = state.ignored ? ` · ${state.ignored} tap${state.ignored === 1 ? '' : 's'} ignored` : '';
    $('#strum-value').textContent = `${n} strum${n === 1 ? '' : 's'} detected${ignored}`;
    return changes;
  }

  /* ---------- live graph ---------- */

  let colors = {};
  function readColors() {
    const cs = getComputedStyle(document.documentElement);
    const v = (name) => cs.getPropertyValue(name).trim();
    colors = { flux: v('--series-1'), threshold: v('--text-2'), onset: v('--onset'), rejected: v('--unknown'), grid: v('--grid') };
  }
  readColors();
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    readColors();
    drawFlux();
    renderHistory();
  });

  function drawFlux() {
    drawPending = false;
    const canvas = $('#flux-canvas');
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.strokeStyle = colors.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h - 3.5);
    ctx.lineTo(w, h - 3.5);
    ctx.stroke();

    const n = frames.length;
    if (!n) return;
    let maxV = 0.2;
    for (const f of frames) maxV = Math.max(maxV, f.flux, f.threshold);
    maxV *= 1.15;
    const step = w / (MAX_FRAMES - 1);
    const x = (i) => w - (n - 1 - i) * step;
    const y = (v) => h - 4 - (v / maxV) * (h - 10);

    ctx.lineWidth = 2;
    frames.forEach((f, i) => {
      if (!f.onset) return;
      ctx.strokeStyle = f.rejected ? colors.rejected : colors.onset;
      ctx.setLineDash(f.rejected ? [3, 3] : []);
      ctx.beginPath();
      ctx.moveTo(x(i), 2);
      ctx.lineTo(x(i), h - 4);
      ctx.stroke();
    });
    ctx.setLineDash([]);

    const line = (key, color, dash) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = dash ? 1.5 : 2;
      ctx.lineJoin = ctx.lineCap = 'round';
      ctx.setLineDash(dash || []);
      ctx.beginPath();
      frames.forEach((f, i) => (i ? ctx.lineTo(x(i), y(f[key])) : ctx.moveTo(x(i), y(f[key]))));
      ctx.stroke();
      ctx.setLineDash([]);
    };
    line('threshold', colors.threshold, [4, 4]);
    line('flux', colors.flux);
  }

  /* ---------- timeline ---------- */

  function renderTimelineLegend() {
    $('#timeline-legend').innerHTML = `
      <span><i class="dot slot-A"></i>${escapeHtml(chordName('A'))}</span>
      <span><i class="dot slot-B"></i>${escapeHtml(chordName('B'))}</span>
      <span><i class="dot slot-unknown"></i>Unclear</span>`;
  }

  function clearTimeline() {
    document.querySelectorAll('#timeline .tl-dot').forEach((d) => d.remove());
    $('#timeline-cursor').style.left = '0%';
  }

  function addTimelineDot(tSec, label) {
    const dot = document.createElement('div');
    dot.className = `tl-dot slot-${label === '?' ? 'unknown' : label}`;
    dot.style.left = `${(tSec / RUN_SECONDS) * 100}%`;
    dot.title = `${tSec.toFixed(1)}s · ${label === '?' ? 'unclear' : chordName(label)}`;
    $('#timeline').appendChild(dot);
  }

  /* ---------- beeps ---------- */

  let beepCtx = null;
  function getBeepCtx() {
    if (!beepCtx) beepCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (beepCtx.state === 'suspended') beepCtx.resume();
    return beepCtx;
  }

  function beep(delaySec, freq, dur) {
    if (!settings.beeps) return;
    const ctx = getBeepCtx();
    const at = ctx.currentTime + delaySec;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(0.25, at + 0.01);
    gain.gain.setValueAtTime(0.25, at + dur - 0.03);
    gain.gain.linearRampToValueAtTime(0, at + dur);
    osc.connect(gain).connect(ctx.destination);
    osc.start(at);
    osc.stop(at + dur + 0.02);
  }

  /* ---------- run control ---------- */

  function setTimerDisplay(label, value, fraction, ringClass) {
    $('#phase-label').textContent = label;
    $('#timer-value').textContent = value;
    const ring = $('#ring-progress');
    ring.style.strokeDashoffset = String(RING_C * (1 - fraction));
    ring.setAttribute('class', `ring-progress ${ringClass || ''}`);
  }

  const fmt = (sec) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;

  function setControls() {
    const p = state.phase;
    const busy = p === 'countdown' || p === 'run' || p === 'finishing';
    $('#start-btn').hidden = busy;
    $('#stop-btn').hidden = !busy;
    $('#test-btn').hidden = busy;
    $('#test-btn').textContent = p === 'test' ? 'Stop test' : 'Test mic';
    $('#chords-fieldset').disabled = busy;
    $('#library-btn').disabled = busy;
    $('#import-json-btn').disabled = busy;
    $('#mic-status').textContent = detector.running ? (p === 'test' ? 'Listening (test, not counting)' : 'Listening') : 'Mic off';
    if (!detector.running) $('#level-fill').style.width = '0%';
    document.body.classList.toggle('is-running', busy);
  }

  function showMicError(err) {
    const el = $('#mic-error');
    if (!err) {
      el.hidden = true;
      return;
    }
    const denied = err.name === 'NotAllowedError' || err.name === 'SecurityError';
    el.textContent = denied
      ? 'Microphone access was blocked. Allow it in your browser\'s site settings and try again.'
      : `Couldn't start the microphone: ${err.message || err}`;
    el.hidden = false;
  }

  async function ensureMic() {
    try {
      await detector.start();
      showMicError(null);
      return true;
    } catch (err) {
      showMicError(err);
      return false;
    }
  }

  async function startRun() {
    const problem = chordProblem();
    if (problem) {
      $('#chord-warning').textContent = problem;
      $('#chord-warning').hidden = false;
      return;
    }
    getBeepCtx(); // create inside the click gesture so audio is allowed
    if (!(await ensureMic())) return;

    $('#result').hidden = true;
    state.strums = [];
    state.ignored = 0;
    state.session = null;
    clearTimeline();
    updateCounts();
    $('#heard').innerHTML = '&nbsp;';

    const now = performance.now();
    state.runStart = now + BUFFER_SECONDS * 1000;
    state.runEnd = state.runStart + RUN_SECONDS * 1000;
    state.phase = 'countdown';
    [3, 2, 1].forEach((s) => beep(BUFFER_SECONDS - s, 660, 0.08));
    beep(BUFFER_SECONDS, 1320, 0.18);
    clearInterval(state.loop);
    state.loop = setInterval(tick, 50);
    tick();
    setControls();
  }

  function tick() {
    const now = performance.now();
    if (state.phase === 'countdown') {
      if (now >= state.runStart) {
        state.phase = 'run';
      } else {
        const rem = (state.runStart - now) / 1000;
        setTimerDisplay('Get ready', String(Math.ceil(rem)), rem / BUFFER_SECONDS, 'countdown');
      }
    }
    if (state.phase === 'run') {
      if (now >= state.runEnd) {
        finishRun();
        return;
      }
      const rem = (state.runEnd - now) / 1000;
      const label = now - state.runStart < 1200 ? 'Go!' : 'Listening';
      setTimerDisplay(label, fmt(Math.ceil(rem)), rem / RUN_SECONDS);
      $('#timeline-cursor').style.left = `${((now - state.runStart) / (RUN_SECONDS * 1000)) * 100}%`;
    }
  }

  function finishRun() {
    clearInterval(state.loop);
    state.phase = 'finishing';
    setTimerDisplay('Done', '0:00', 0);
    $('#timeline-cursor').style.left = '100%';
    beep(0.05, 880, 0.15);
    beep(0.22, 1320, 0.3);
    setTimeout(finalizeRun, FINISH_GRACE_MS);
  }

  function finalizeRun() {
    if (state.phase !== 'finishing') return; // stopped during the grace period
    detector.stop();
    state.phase = 'done';
    const changes = updateCounts();
    const session = {
      id: newId(),
      date: new Date().toISOString(),
      pair: pairKey(),
      chords: {
        A: { name: chordName('A'), tab: L.formatTab(settings.chords.A.frets) },
        B: { name: chordName('B'), tab: L.formatTab(settings.chords.B.frets) },
      },
      mode: settings.mode,
      strums: state.strums.length,
      ignoredHits: state.ignored,
      detected: changes,
      changes,
      onsets: state.strums,
    };
    sessions.push(session);
    saveSessions();
    SLOTS.forEach((s) => addToLibrary(tabOf(s), settings.chords[s].name));
    saveSettings();
    state.session = session;
    showResult();
    renderChordOptions();
    renderHistory();
    setControls();
  }

  function abortRun() {
    clearInterval(state.loop);
    detector.stop();
    state.phase = 'idle';
    setTimerDisplay('Stopped', fmt(RUN_SECONDS), 1);
    setControls();
  }

  function showResult() {
    const s = state.session;
    if (!s) return;
    $('#result-num').textContent = s.changes;
    $('#count-value').textContent = s.changes;
    const others = sessions.filter((x) => x.pair === s.pair && x.id !== s.id);
    const prevBest = others.length ? Math.max(...others.map((x) => x.changes)) : null;
    let note = 'Saved.';
    if (prevBest === null) note += ' First session for this chord pair.';
    else if (s.changes > prevBest) note += ` New best! Previous best was ${prevBest}.`;
    else note += ` Best for this pair: ${prevBest}.`;
    if (s.changes !== s.detected) note += ` (Detected ${s.detected}, adjusted by hand.)`;
    $('#result-note').textContent = note;
    $('#result').hidden = false;
  }

  function adjustResult(delta) {
    const s = state.session;
    if (!s || !sessions.includes(s)) return;
    s.changes = Math.max(0, s.changes + delta);
    saveSessions();
    showResult();
    renderHistory();
  }

  $('#start-btn').addEventListener('click', startRun);
  $('#stop-btn').addEventListener('click', abortRun);
  $('#adj-minus').addEventListener('click', () => adjustResult(-1));
  $('#adj-plus').addEventListener('click', () => adjustResult(1));

  $('#test-btn').addEventListener('click', async () => {
    if (state.phase === 'test') {
      detector.stop();
      state.phase = 'idle';
    } else {
      if (!(await ensureMic())) return;
      state.phase = 'test';
      $('#heard').innerHTML = 'Strum to test detection…';
    }
    setControls();
  });

  /* ---------- settings ---------- */

  /* Push settings into the controls and the detector (on load and after an import). */
  function syncSettingsUI() {
    document.querySelectorAll('input[name="mode"]').forEach((r) => { r.checked = r.value === settings.mode; });
    $('#sens').value = settings.sensitivity;
    $('#sens-out').textContent = settings.sensitivity;
    $('#gap').value = settings.minGapMs;
    $('#gap-out').textContent = `${settings.minGapMs} ms`;
    $('#beeps').checked = settings.beeps;
    $('#flash').checked = settings.flash;
    $('#reject-hits').checked = settings.rejectHits;
    detector.sensitivity = settings.sensitivity;
    detector.minGapMs = settings.minGapMs;
    detector.rejectHits = settings.rejectHits;
  }

  function initSettings() {
    syncSettingsUI();
    document.querySelectorAll('input[name="mode"]').forEach((r) => {
      r.addEventListener('change', () => {
        settings.mode = r.value;
        saveSettings();
        updateChordWarning();
        if (state.phase === 'run' || state.phase === 'finishing') updateCounts();
      });
    });

    const sens = $('#sens');
    sens.addEventListener('input', () => {
      settings.sensitivity = Number(sens.value);
      detector.sensitivity = settings.sensitivity;
      $('#sens-out').textContent = settings.sensitivity;
      saveSettings();
    });

    const gap = $('#gap');
    gap.addEventListener('input', () => {
      settings.minGapMs = Number(gap.value);
      detector.minGapMs = settings.minGapMs;
      $('#gap-out').textContent = `${settings.minGapMs} ms`;
      saveSettings();
    });

    const beeps = $('#beeps');
    beeps.addEventListener('change', () => {
      settings.beeps = beeps.checked;
      saveSettings();
    });

    const flash = $('#flash');
    flash.addEventListener('change', () => {
      settings.flash = flash.checked;
      saveSettings();
    });

    const rejectHits = $('#reject-hits');
    rejectHits.addEventListener('change', () => {
      settings.rejectHits = rejectHits.checked;
      detector.rejectHits = settings.rejectHits;
      saveSettings();
    });
  }

  /* ---------- history ---------- */

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  const fmtDate = (iso) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

  /* Current library name, falling back to whatever the chord was called when the session was saved. */
  const sessionChordName = (s, slot) => libraryName(s.chords[slot].tab) || s.chords[slot].name;

  function renderHistory() {
    const pair = sessions.filter((s) => s.pair === pairKey());
    $('#pair-title').textContent = `${pairLabel()} progress`;

    const stats = $('#pair-stats');
    if (pair.length) {
      const vals = pair.map((s) => s.changes);
      const lastFive = vals.slice(-5);
      const avg = lastFive.reduce((a, b) => a + b, 0) / lastFive.length;
      stats.innerHTML = [
        ['Best', Math.max(...vals)],
        ['Last', vals[vals.length - 1]],
        ['Avg of last 5', avg.toFixed(1)],
        ['Sessions', vals.length],
      ].map(([k, v]) => `<div class="stat"><div class="stat-v">${v}</div><div class="stat-k">${k}</div></div>`).join('');
    } else {
      stats.innerHTML = '';
    }
    renderChart(pair);

    const body = $('#history-body');
    body.innerHTML = sessions.slice().reverse().map((s) => `
      <tr>
        <td>${escapeHtml(fmtDate(s.date))}</td>
        <td>${escapeHtml(sessionChordName(s, 'A'))} ⇄ ${escapeHtml(sessionChordName(s, 'B'))}</td>
        <td class="num"><b>${s.changes}</b>${s.changes !== s.detected ? ' <span class="muted small" title="Adjusted by hand">(adj.)</span>' : ''}</td>
        <td class="num">${s.strums}</td>
        <td>${MODE_LABELS[s.mode] || s.mode}</td>
        <td class="num"><button type="button" class="icon-btn sm" data-delete="${escapeHtml(s.id)}" aria-label="Delete session">×</button></td>
      </tr>`).join('');
    $('#history-empty').hidden = sessions.length > 0;
    $('.history-table').hidden = sessions.length === 0;
  }

  $('#history-body').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-delete]');
    if (!btn) return;
    if (!confirm('Delete this session?')) return;
    sessions = sessions.filter((s) => s.id !== btn.dataset.delete);
    if (state.session && state.session.id === btn.dataset.delete) {
      state.session = null;
      $('#result').hidden = true;
    }
    saveSessions();
    renderChordOptions();
    renderHistory();
  });

  $('#clear-btn').addEventListener('click', () => {
    if (!sessions.length || !confirm('Delete all saved sessions? This can\'t be undone.')) return;
    sessions = [];
    state.session = null;
    $('#result').hidden = true;
    saveSessions();
    renderChordOptions();
    renderHistory();
  });

  $('#export-btn').addEventListener('click', () => {
    const rows = [['date', 'chord_1', 'tab_1', 'chord_2', 'tab_2', 'changes', 'detected_changes', 'strums', 'ignored_taps', 'counting_mode']];
    sessions.forEach((s) => rows.push([s.date, sessionChordName(s, 'A'), s.chords.A.tab, sessionChordName(s, 'B'), s.chords.B.tab, s.changes, s.detected, s.strums, s.ignoredHits || 0, s.mode]));
    const csv = rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\r\n');
    download('chord-changes.csv', csv, 'text/csv');
  });

  function download(filename, text, type) {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /* ---------- JSON backup ---------- */

  const EXPORT_APP = 'chord-changes';

  $('#export-json-btn').addEventListener('click', () => {
    const data = { app: EXPORT_APP, version: 1, exportedAt: new Date().toISOString(), settings, sessions };
    download(`chord-changes-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(data, null, 2), 'application/json');
  });

  $('#import-json-btn').addEventListener('click', () => $('#import-file').click());

  /* Import merges: existing sessions are kept (matched by id), imported chord names win,
   * and the file's chord pair and detection settings replace the current ones. */
  $('#import-file').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = ''; // allow picking the same file again
    if (!file) return;
    let data;
    try {
      data = JSON.parse(await file.text());
    } catch (err) {
      alert(`Couldn't read ${file.name}: it isn't valid JSON.`);
      return;
    }
    if (!data || data.app !== EXPORT_APP || typeof data.settings !== 'object' || !Array.isArray(data.sessions)) {
      alert(`${file.name} doesn't look like a Chord Changes export.`);
      return;
    }

    const incoming = validSessions(data.sessions);
    const have = new Set(sessions.map((s) => s.id));
    const fresh = incoming.filter((s) => !have.has(s.id));
    const dupes = incoming.length - fresh.length;
    const bad = data.sessions.length - incoming.length;
    const names = Object.keys(validLibrary(data.settings.library)).length;
    const lines = [
      `Import from ${file.name}?`,
      '',
      `• ${fresh.length} new session${fresh.length === 1 ? '' : 's'}${dupes ? ` (${dupes} already here, skipped)` : ''}`,
      `• ${names} saved chord${names === 1 ? '' : 's'}; imported names replace yours for the same fingering`,
      '• Current chord pair and detection settings replaced with the file\'s',
    ];
    if (bad) lines.push(`• ${bad} unreadable session${bad === 1 ? '' : 's'} will be ignored`);
    lines.push('', 'Your existing sessions are kept.');
    if (!confirm(lines.join('\n'))) return;

    const next = readSettings({ ...data.settings, library: { ...settings.library, ...(data.settings.library || {}) } });
    Object.assign(settings, next);
    sessions = sessions.concat(fresh).sort((a, b) => a.date.localeCompare(b.date));
    saveSessions();
    syncSettingsUI();
    SLOTS.forEach((s) => refreshCard(s));
    onChordsChanged(); // saves settings, refreshes warnings, dropdowns and history
  });

  /* Column chart: changes per session for the current chord pair. */
  function renderChart(list) {
    const el = $('#chart');
    const tip = $('#chart-tip');
    tip.hidden = true;
    if (!list.length) {
      el.innerHTML = '<p class="muted empty">No sessions for this chord pair yet.</p>';
      return;
    }
    const data = list.slice(-30);
    const offset = list.length - data.length;
    const W = el.clientWidth || 600;
    const H = 200;
    const m = { t: 22, r: 8, b: 26, l: 34 };
    const iw = W - m.l - m.r;
    const ih = H - m.t - m.b;
    const maxV = Math.max(1, ...data.map((d) => d.changes));
    const step = [1, 2, 5, 10, 20, 25, 50, 100].find((s) => maxV / s <= 5) || 100;
    const yMax = Math.ceil(maxV / step) * step;
    const band = iw / data.length;
    const bw = Math.min(24, band * 0.7);
    const y = (v) => m.t + ih - (v / yMax) * ih;
    const bestIdx = data.reduce((bi, d, i) => (d.changes >= data[bi].changes ? i : bi), 0);
    const lastIdx = data.length - 1;
    const labelEvery = Math.ceil(data.length / Math.max(1, Math.floor(iw / 36)));

    const parts = [];
    for (let v = 0; v <= yMax; v += step) {
      parts.push(`<line class="c-grid${v === 0 ? ' base' : ''}" x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}"/>`);
      parts.push(`<text class="c-axis" x="${m.l - 6}" y="${y(v) + 4}" text-anchor="end">${v}</text>`);
    }
    data.forEach((d, i) => {
      const cx = m.l + i * band + band / 2;
      const x0 = cx - bw / 2;
      const h = Math.max(0, y(0) - y(d.changes));
      if (h > 0) {
        const r = Math.min(4, h, bw / 2);
        const yt = y(d.changes);
        const yb = y(0);
        parts.push(`<path class="c-bar" d="M${x0},${yb} V${yt + r} Q${x0},${yt} ${x0 + r},${yt} H${x0 + bw - r} Q${x0 + bw},${yt} ${x0 + bw},${yt + r} V${yb} Z"/>`);
      }
      if (i === bestIdx || i === lastIdx) {
        parts.push(`<text class="c-value" x="${cx}" y="${y(d.changes) - 6}" text-anchor="middle">${d.changes}</text>`);
      }
      if (i % labelEvery === 0 || i === lastIdx) {
        parts.push(`<text class="c-axis" x="${cx}" y="${H - 8}" text-anchor="middle">#${offset + i + 1}</text>`);
      }
      parts.push(`<rect class="c-hit" data-i="${i}" x="${m.l + i * band}" y="${m.t}" width="${band}" height="${ih}"/>`);
    });
    el.innerHTML = `<svg class="chart" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Changes per session for ${escapeHtml(pairLabel())}">${parts.join('')}</svg>`;

    el.querySelectorAll('.c-hit').forEach((rect) => {
      const show = () => {
        const i = Number(rect.dataset.i);
        const d = data[i];
        tip.innerHTML = `<b>${d.changes} changes</b><br><span class="muted">Session #${offset + i + 1} · ${escapeHtml(fmtDate(d.date))}<br>${d.strums} strums · ${MODE_LABELS[d.mode] || d.mode}</span>`;
        tip.hidden = false;
        const cx = m.l + i * band + band / 2;
        const left = Math.min(Math.max(cx - tip.offsetWidth / 2, 0), W - tip.offsetWidth);
        tip.style.left = `${left}px`;
        tip.style.top = `${Math.max(0, y(d.changes) - tip.offsetHeight - 10)}px`;
        rect.classList.add('active');
      };
      const hide = () => {
        tip.hidden = true;
        rect.classList.remove('active');
      };
      rect.addEventListener('mouseenter', show);
      rect.addEventListener('mouseleave', hide);
      rect.addEventListener('click', show);
    });
  }

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      renderHistory();
      drawFlux();
    }, 150);
  });

  /* ---------- chord library ---------- */

  const libraryDialog = $('#library');
  const libraryList = $('#library-list');

  /* Best session per chord (with any partner), keyed by tab. */
  function chordStats() {
    const stats = {};
    for (const s of sessions) {
      const tabs = new Set(SLOTS.map((k) => s.chords[k].tab));
      SLOTS.forEach((k, i) => {
        const tab = s.chords[k].tab;
        if (!tabs.delete(tab)) return; // same chord in both slots: count once
        const st = stats[tab] || (stats[tab] = { best: -1, sessions: 0 });
        st.sessions++;
        if (s.changes > st.best) Object.assign(st, { best: s.changes, partner: s.chords[SLOTS[1 - i]], date: s.date });
      });
    }
    return stats;
  }

  function libraryRow({ tab, frets, name, stat }) {
    const label = escapeHtml(name || tab);
    const notes = L.pitchClassSet(frets).map((pc) => L.NOTE_NAMES[pc]).join(' ');
    const p = stat && stat.partner;
    const score = stat
      ? `<div class="lib-best">${stat.best}</div>
         <div class="muted small">with <span class="lib-partner" data-tab="${p.tab}">${escapeHtml(libraryName(p.tab) || p.name || p.tab)}</span></div>`
      : '<div class="lib-best none">–</div><div class="muted small">not practised</div>';
    const scoreTitle = stat ? `Best of ${stat.sessions} session${stat.sessions === 1 ? '' : 's'}, ${fmtDate(stat.date)}` : '';
    const useButtons = SLOTS.map((s) => `<button type="button" class="use-btn slot-${s}" data-use="${s}" aria-pressed="${tabOf(s) === tab}"
        title="Use as chord ${SLOT_NUM[s]}" aria-label="Use ${label} as chord ${SLOT_NUM[s]}">${SLOT_NUM[s]}</button>`).join('');
    return `
      <li class="lib-row" data-tab="${tab}">
        <svg class="diagram mini" viewBox="0 0 120 150" aria-hidden="true">${diagramMarkup(frets)}</svg>
        <div class="lib-main">
          <input class="lib-name" type="text" maxlength="16" value="${escapeHtml(name)}" placeholder="Unnamed"
                 autocomplete="off" spellcheck="false" aria-label="Name for ${tab}">
          <div class="muted small"><span class="mono">${tab}</span> · ${notes}</div>
        </div>
        <div class="lib-score" title="${escapeHtml(scoreTitle)}">${score}</div>
        <div class="lib-actions">${useButtons}
          <button type="button" class="icon-btn sm delete-btn" data-remove aria-label="Delete ${label}" title="Delete from library">×</button></div>
      </li>`;
  }

  function renderLibrary() {
    const stats = chordStats();
    const q = $('#library-filter').value.trim().toLowerCase();
    const all = libraryTabs();
    const rows = all
      .map((tab) => ({ tab, frets: L.parseTab(tab), name: libraryName(tab), stat: stats[tab] }))
      .filter((r) => !q || r.name.toLowerCase().includes(q) || r.tab.includes(q));
    const best = (r) => (r.stat ? r.stat.best : -1);
    rows.sort($('#library-sort').value === 'best' ? (a, b) => best(b) - best(a) || byName(a, b) : byName);
    const empty = all.length
      ? 'No chords match.'
      : 'No chords yet. Add one below, name a chord on a card, or finish a session and its chords are added automatically.';
    const scroll = libraryList.scrollTop;
    libraryList.innerHTML = rows.map(libraryRow).join('') || `<li class="muted empty">${empty}</li>`;
    libraryList.scrollTop = scroll;
  }

  $('#library-btn').addEventListener('click', () => {
    $('#library-filter').value = '';
    renderLibrary();
    libraryDialog.showModal();
    libraryList.scrollTop = 0;
  });
  $('#library-close').addEventListener('click', () => libraryDialog.close());
  libraryDialog.addEventListener('click', (e) => { if (e.target === libraryDialog) libraryDialog.close(); }); // backdrop
  $('#library-filter').addEventListener('input', renderLibrary);
  $('#library-sort').addEventListener('change', renderLibrary);

  // Renames apply live without re-rendering the list, so typing never loses focus.
  libraryList.addEventListener('input', (e) => {
    if (!e.target.classList.contains('lib-name')) return;
    const tab = e.target.closest('.lib-row').dataset.tab;
    renameChord(tab, e.target.value);
    libraryList.querySelectorAll('.lib-partner').forEach((el) => {
      if (el.dataset.tab === tab) el.textContent = libraryName(tab) || tab;
    });
  });

  libraryList.addEventListener('click', (e) => {
    const row = e.target.closest('.lib-row');
    if (!row) return;
    const tab = row.dataset.tab;
    const use = e.target.closest('[data-use]');
    if (use) {
      const slot = use.dataset.use;
      settings.chords[slot] = { name: libraryName(tab), frets: L.parseTab(tab) };
      refreshCard(slot);
      onChordsChanged();
      renderLibrary();
    } else if (e.target.closest('[data-remove]')) {
      const name = libraryName(tab) || tab;
      if (!confirm(`Delete ${name} from the library?\n\nSessions that used it stay in your history. Add the same fingering again to bring back its best score.`)) return;
      delete settings.library[tab];
      onChordsChanged();
      renderLibrary();
    }
  });

  $('#add-tab').addEventListener('input', (e) => e.target.classList.remove('invalid'));
  $('#library-add').addEventListener('submit', (e) => {
    e.preventDefault();
    const tabInput = $('#add-tab');
    const frets = L.parseTab(tabInput.value);
    const ok = frets && L.notesOf(frets).length > 0;
    tabInput.classList.toggle('invalid', !ok);
    if (!ok) {
      tabInput.focus();
      return;
    }
    const tab = L.formatTab(frets);
    const name = $('#add-name').value;
    if (name.trim() || !(tab in settings.library)) renameChord(tab, name);
    e.target.reset();
    $('#library-filter').value = '';
    renderLibrary();
    const row = [...libraryList.children].find((li) => li.dataset.tab === tab);
    if (row) {
      row.scrollIntoView({ block: 'nearest' });
      row.classList.add('added');
    }
  });

  /* ---------- init ---------- */

  SLOTS.forEach(buildChordCard);
  initSettings();
  onChordsChanged();
  setTimerDisplay('Ready', fmt(RUN_SECONDS), 1);
  setControls();
  drawFlux();
})();

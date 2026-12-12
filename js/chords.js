/* Chord / tablature helpers.
 * Frets are stored as an array of 6, ordered low E -> high e. null = muted string. */
(function (global) {
  'use strict';

  // Standard tuning as MIDI note numbers: E2 A2 D3 G3 B3 E4
  const TUNING = [40, 45, 50, 55, 59, 64];
  const STRING_LABELS = ['E', 'A', 'D', 'G', 'B', 'e'];
  const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

  const PRESETS = [
    ['A', 'x02220'], ['Am', 'x02210'], ['A7', 'x02020'], ['Asus2', 'x02200'],
    ['B7', 'x21202'], ['Bm', 'x24432'],
    ['C', 'x32010'], ['Cadd9', 'x32033'], ['C7', 'x32310'],
    ['D', 'xx0232'], ['Dm', 'xx0231'], ['D7', 'xx0212'], ['Dsus2', 'xx0230'],
    ['E', '022100'], ['Em', '022000'], ['E7', '020100'],
    ['F', '133211'], ['Fmaj7', 'xx3210'], ['F#m', '244222'],
    ['G', '320003'], ['G7', '320001'],
  ];

  /* Parse a single fret cell. Returns a number, null (muted), or undefined (invalid). */
  function parseFret(token) {
    const v = String(token == null ? '' : token).trim().toLowerCase();
    if (v === '' || v === 'x') return null;
    if (!/^\d{1,2}$/.test(v)) return undefined;
    const n = Number(v);
    return n <= 24 ? n : undefined;
  }

  /* Parse shorthand like "x32010" or "x-3-2-0-1-0" / "8 10 10 9 8 8" (low E first). */
  function parseTab(input) {
    if (typeof input !== 'string') return null;
    const s = input.trim();
    if (!s) return null;
    const tokens = /[\s,|/-]/.test(s) ? s.split(/[\s,|/-]+/).filter(Boolean) : s.split('');
    if (tokens.length !== 6) return null;
    const frets = tokens.map(parseFret);
    return frets.some((f) => f === undefined) ? null : frets;
  }

  function formatTab(frets) {
    const multiDigit = frets.some((f) => f !== null && f > 9);
    return frets.map((f) => (f === null ? 'x' : String(f))).join(multiDigit ? '-' : '');
  }

  function notesOf(frets) {
    const notes = [];
    frets.forEach((f, i) => { if (f !== null) notes.push(TUNING[i] + f); });
    return notes;
  }

  function noteName(midi) {
    return NOTE_NAMES[((midi % 12) + 12) % 12];
  }

  function pitchClassSet(frets) {
    return Array.from(new Set(notesOf(frets).map((m) => m % 12))).sort((a, b) => a - b);
  }

  /* Expected 12-bin chroma for a voicing, including the strongest overtones
   * (3rd harmonic -> +7 semitones, 5th harmonic -> +4). Unit length. */
  function template(frets) {
    const t = new Array(12).fill(0);
    for (const m of notesOf(frets)) {
      t[m % 12] += 1;
      t[(m + 7) % 12] += 0.4;
      t[(m + 4) % 12] += 0.2;
    }
    const len = Math.hypot(...t) || 1;
    return t.map((v) => v / len);
  }

  function presetFor(frets) {
    const tab = formatTab(frets);
    const hit = PRESETS.find(([, t]) => t === tab);
    return hit ? hit[0] : '';
  }

  global.ChordLib = {
    TUNING, STRING_LABELS, NOTE_NAMES, PRESETS,
    parseFret, parseTab, formatTab, notesOf, noteName, pitchClassSet, template, presetFor,
  };
})(window);

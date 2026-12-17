/* Microphone strum detector.
 *
 * Onsets are found with spectral flux: every ~10ms we take an FFT of the mic
 * signal, log-compress the magnitudes and sum how much each bin *increased*
 * since the previous frame. A strum makes nearly every bin jump at once, while
 * a ringing chord or room noise changes slowly. A frame counts as a strum when
 * the flux crosses an adaptive threshold (recent median + a noise-floor margin)
 * and enough time has passed since the last strum.
 *
 * Each onset is then checked ~200ms later to filter out percussive hits
 * (knocking the body, slapping the strings to mute them): a strummed chord
 * keeps ringing, while a hit dies away quickly and a mute leaves the guitar
 * quieter than it was before the hit. A hit while a chord is still ringing
 * passes both of those (the chord rings on), so a strum must also have added
 * lasting energy: comparing the spectrum just before the attack with the one
 * ~150ms after, a strum makes strings louder or adds new notes, while after a
 * tap the old chord is simply carrying on.
 *
 * For accepted strums we also grab a higher-resolution spectrum and fold it
 * into a 12-bin chroma vector so the app can guess which chord was played. */
(function (global) {
  'use strict';

  const HOP_MS = 10;
  const FLUX_LO_HZ = 80;
  const FLUX_HI_HZ = 4000;
  const CHROMA_LO_HZ = 100;
  const CHROMA_HI_HZ = 2000;
  const VERIFY_DELAY_MS = 200; // decide strum vs hit this long after the attack
  const SUSTAIN_DROP_DB = 15;  // a strum decays less than this from its peak by ~150ms
  const MUTE_DROP_DB = 3;      // a strum shouldn't leave the guitar quieter than before
  const MIN_ADDED_ENERGY = 0.4; // a strum adds at least this much sustained power, relative to what was ringing
  const FAST_DECAY_DB = 10;    // fading faster than this looks like a hit (or its echo), so...
  const FAST_DECAY_ADDED = 1.0; // ...it must add clearly more energy to count as a strum
  const SPEC_FRAMES = 8;       // ~80ms of spectra: covers the pre-attack and post-attack windows
  const RECENT_FRAMES = 45;    // ~0.45s, for the local median
  const LONG_FRAMES = 500;     // ~5s, for the noise-floor estimate
  const LEVEL_FRAMES = 60;     // ~0.6s of levels, enough to look around each onset

  function median(arr) {
    if (!arr.length) return 0;
    const s = arr.slice().sort((a, b) => a - b);
    const mid = s.length >> 1;
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  }

  function mean(arr) {
    return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : -Infinity;
  }

  /* Per-bin mean power of the spectra (dB arrays) taken between times a and b. */
  function meanPower(specs, a, b) {
    const picked = specs.filter((s) => s.time >= a && s.time <= b);
    if (!picked.length) return null;
    const out = new Float64Array(picked[0].db.length);
    for (const s of picked) {
      for (let k = 0; k < out.length; k++) out[k] += Math.pow(10, s.db[k] / 10);
    }
    return out.map((v) => v / picked.length);
  }

  function percentile(arr, p) {
    if (!arr.length) return 0;
    const s = arr.slice().sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(p * s.length))];
  }

  /* Sensitivity 1..10 -> multiplier on the noise floor (higher sensitivity = lower bar). */
  function sensitivityToK(s) {
    return 3.4 * Math.pow(0.75, s - 1);
  }

  class StrumDetector {
    constructor({ onOnset, onFrame } = {}) {
      this.onOnset = onOnset || (() => {});
      this.onFrame = onFrame || (() => {});
      this.sensitivity = 5;
      this.minGapMs = 250;
      this.rejectHits = true;
      this.ctx = null;
      this.timer = null;
    }

    get running() {
      return this.timer !== null;
    }

    async start() {
      if (this.running) return;
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('This browser can\'t access the microphone here. Open the app via http://localhost or file:// in Chrome, Edge or Firefox.');
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      const ctx = new (global.AudioContext || global.webkitAudioContext)();
      if (ctx.state === 'suspended') await ctx.resume();

      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      analyser.smoothingTimeConstant = 0;
      const chromaAnalyser = ctx.createAnalyser();
      chromaAnalyser.fftSize = 8192;
      chromaAnalyser.smoothingTimeConstant = 0;
      source.connect(analyser);
      source.connect(chromaAnalyser);

      const binHz = ctx.sampleRate / analyser.fftSize;
      this.kLo = Math.max(1, Math.floor(FLUX_LO_HZ / binHz));
      this.kHi = Math.min(analyser.frequencyBinCount - 1, Math.ceil(FLUX_HI_HZ / binHz));

      this.stream = stream;
      this.ctx = ctx;
      this.analyser = analyser;
      this.chromaAnalyser = chromaAnalyser;
      this.freq = new Float32Array(analyser.frequencyBinCount);
      this.prev = new Float32Array(analyser.frequencyBinCount);
      this.timeBuf = new Float32Array(analyser.fftSize);
      this.chromaFreq = new Float32Array(chromaAnalyser.frequencyBinCount);
      this.recent = [];
      this.long = [];
      this.levels = [];
      this.specs = [];
      this.pending = [];
      this.floor = 0.05;
      this.tickCount = 0;
      this.lastOnset = -Infinity;
      this.wasAbove = false;
      this.timer = setInterval(() => this._tick(), HOP_MS);
    }

    stop() {
      if (this.timer !== null) clearInterval(this.timer);
      this.timer = null;
      if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
      if (this.ctx) this.ctx.close().catch(() => {});
      this.stream = this.ctx = this.analyser = this.chromaAnalyser = null;
    }

    _tick() {
      const now = performance.now();
      const a = this.analyser;
      a.getFloatFrequencyData(this.freq);

      let flux = 0;
      for (let k = this.kLo; k <= this.kHi; k++) {
        const v = Math.log1p(1000 * Math.pow(10, this.freq[k] / 20));
        const d = v - this.prev[k];
        if (d > 0) flux += d;
        this.prev[k] = v;
      }
      flux /= this.kHi - this.kLo + 1;
      this.specs.push({ time: now, db: this.freq.slice(this.kLo, this.kHi + 1) });
      if (this.specs.length > SPEC_FRAMES) this.specs.shift();

      a.getFloatTimeDomainData(this.timeBuf);
      let sum = 0;
      for (let i = 0; i < this.timeBuf.length; i++) sum += this.timeBuf[i] * this.timeBuf[i];
      const levelDb = 20 * Math.log10(Math.sqrt(sum / this.timeBuf.length) + 1e-12);
      this.levels.push({ time: now, db: levelDb });
      if (this.levels.length > LEVEL_FRAMES) this.levels.shift();
      while (this.pending.length && now - this.pending[0].t0 >= VERIFY_DELAY_MS) {
        this._resolve(this.pending.shift());
      }

      if (++this.tickCount % 25 === 0 && this.long.length > 50) {
        this.floor = percentile(this.long, 0.3);
      }
      const threshold = median(this.recent) * 1.3 + sensitivityToK(this.sensitivity) * (this.floor + 0.02);

      this.recent.push(flux);
      if (this.recent.length > RECENT_FRAMES) this.recent.shift();
      this.long.push(flux);
      if (this.long.length > LONG_FRAMES) this.long.shift();

      const above = flux > threshold;
      const onset = above && !this.wasAbove && now - this.lastOnset >= this.minGapMs;
      this.wasAbove = above;
      this.onFrame({ time: now, flux, threshold, levelDb, onset });

      if (onset) {
        this.lastOnset = now;
        // what was already sounding: frames that end before the attack reached the analysis window
        this.pending.push({ t0: now, before: meanPower(this.specs, now - 70, now - 15) });
      }
    }

    /* Decide whether the attack at t0 was a strum (keeps ringing) or a hit/mute. */
    _resolve({ t0, before }) {
      const dbBetween = (a, b) => this.levels
        .filter((l) => l.time >= t0 + a && l.time <= t0 + b)
        .map((l) => l.db);
      const preLevels = dbBetween(-120, -40);
      const pre = preLevels.length ? median(preLevels) : -Infinity;
      const peak = Math.max(...dbBetween(0, 80));
      const post = mean(dbBetween(130, VERIFY_DELAY_MS));
      const sustains = post >= peak - SUSTAIN_DROP_DB;
      const notMuted = post >= pre - MUTE_DROP_DB;
      const added = this._addedEnergy(before, meanPower(this.specs, t0 + 120, t0 + VERIFY_DELAY_MS + 10));
      const addsEnough = added >= (peak - post > FAST_DECAY_DB ? FAST_DECAY_ADDED : MIN_ADDED_ENERGY);
      const rejected = this.rejectHits && !(sustains && notMuted && addsEnough);
      this.onOnset({
        time: t0,
        rejected,
        chroma: rejected ? null : this._chroma(),
        info: { dropDb: +(peak - post).toFixed(1), vsBeforeDb: +(post - pre).toFixed(1), added: +added.toFixed(2) },
      });
    }

    /* Power that rose between the two spectra, as a fraction of what was there before.
     * Re-strumming, or a new chord over a ringing one, adds a lot; a tap adds almost nothing. */
    _addedEnergy(before, after) {
      if (!before || !after) return Infinity; // not enough history: don't block the strum
      let rose = 0;
      let total = 0;
      for (let k = 0; k < before.length; k++) {
        if (after[k] > before[k]) rose += after[k] - before[k];
        total += before[k];
      }
      return total > 0 ? rose / total : Infinity;
    }

    _chroma() {
      const c = this.chromaAnalyser;
      if (!c) return null;
      c.getFloatFrequencyData(this.chromaFreq);
      const binHz = this.ctx.sampleRate / c.fftSize;
      const chroma = new Array(12).fill(0);
      const kLo = Math.ceil(CHROMA_LO_HZ / binHz);
      const kHi = Math.min(this.chromaFreq.length - 1, Math.floor(CHROMA_HI_HZ / binHz));
      for (let k = kLo; k <= kHi; k++) {
        const lin = Math.pow(10, this.chromaFreq[k] / 20);
        const midi = 69 + 12 * Math.log2((k * binHz) / 440);
        const nearest = Math.round(midi);
        const weight = 1 - 2 * Math.abs(midi - nearest); // favour bins centred on a semitone
        chroma[((nearest % 12) + 12) % 12] += lin * lin * weight;
      }
      const len = Math.hypot(...chroma);
      return len > 0 ? chroma.map((v) => v / len) : null;
    }
  }

  global.StrumDetector = StrumDetector;
})(window);

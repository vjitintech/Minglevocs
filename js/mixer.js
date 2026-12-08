// Host audio engine: per-phone gates, mix bus, high-pass, adaptive
// feedback suppressor (narrow notch filters placed on detected howl
// frequencies), brick-wall limiter, master volume.

const NOTCH_COUNT = 8;
const DETECT_MS = 50;
const HOWL_FRAMES = 8; // ~400 ms of a persistent narrow peak
const NOTCH_HOLD_MS = 120_000;

export class Mixer {
  constructor({ onNotchChange } = {}) {
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = (this.ctx = new AC({ latencyHint: 'interactive' }));
    this.onNotchChange = onNotchChange;
    this.peers = new Map();
    this.guard = true;
    this.masterVol = 1;
    this.duck = 1;
    this.cand = { bin: -1, count: 0 };

    this.bus = ctx.createGain();

    this.hp = ctx.createBiquadFilter();
    this.hp.type = 'highpass';
    this.hp.frequency.value = 90;
    this.hp.Q.value = 0.7;

    this.notches = Array.from({ length: NOTCH_COUNT }, () => {
      const f = ctx.createBiquadFilter();
      f.type = 'peaking';
      f.frequency.value = 1000;
      f.Q.value = 30;
      f.gain.value = 0;
      return { f, freq: 0, depth: 0, last: 0 };
    });

    this.limiter = ctx.createDynamicsCompressor();
    this.limiter.threshold.value = -6;
    this.limiter.knee.value = 0;
    this.limiter.ratio.value = 20;
    this.limiter.attack.value = 0.001;
    this.limiter.release.value = 0.08;

    this.master = ctx.createGain();

    this.detector = ctx.createAnalyser();
    this.detector.fftSize = 8192;
    this.detector.smoothingTimeConstant = 0;
    this.spec = new Float32Array(this.detector.frequencyBinCount);

    this.outMeter = ctx.createAnalyser();
    this.outMeter.fftSize = 2048;
    this.timeBuf = new Float32Array(2048);

    let node = this.bus;
    node.connect(this.hp);
    node = this.hp;
    for (const n of this.notches) {
      node.connect(n.f);
      node = n.f;
    }
    node.connect(this.detector);
    node.connect(this.limiter);
    this.limiter.connect(this.master);
    this.master.connect(this.outMeter);
    this.master.connect(ctx.destination);

    this.timer = setInterval(() => this.#detect(), DETECT_MS);
    // Watchdog: Chrome sometimes fails to start pulling a remote track into
    // Web Audio. If someone is live but we hear digital silence, re-attach.
    this.watchdog = setInterval(() => {
      const now = performance.now();
      for (const p of this.peers.values()) {
        if (p.open && now - p.lastAttach > 1200 && this.#rms(p.an, p.buf) < -105) p.reattach();
      }
    }, 400);
    this.duckTimer = setInterval(() => {
      if (this.duck < 1) {
        this.duck = Math.min(1, this.duck * 1.12);
        this.#applyMaster();
      }
    }, 4000);
  }

  async resume() {
    if (this.ctx.state !== 'running') await this.ctx.resume();
  }

  get running() {
    return this.ctx.state === 'running';
  }

  addPeer(pid, track) {
    this.removePeer(pid);
    const stream = new MediaStream([track]);
    // Chrome only pulls remote WebRTC audio into Web Audio while the track is
    // also playing in a media element. A muted element is not enough, so we
    // play it at volume 0, and (re)attach it once media actually starts
    // flowing (the track "unmutes"). iOS ignores element volume (it would play
    // the raw, ungated voice) and Safari does not need the element, so skip it.
    const probe = new Audio();
    probe.volume = 0;
    const useEl = probe.volume === 0;
    const attach = () => {
      if (!useEl) return null;
      const el = new Audio();
      el.volume = 0;
      el.autoplay = true;
      el.playsInline = true;
      el.srcObject = new MediaStream([track]);
      el.play().catch(() => {});
      return el;
    };
    const src = this.ctx.createMediaStreamSource(stream);
    // Start the element only after the Web Audio source exists.
    const el = attach();
    const gate = this.ctx.createGain();
    gate.gain.value = 0;
    const an = this.ctx.createAnalyser();
    an.fftSize = 1024;
    src.connect(an);
    src.connect(gate);
    gate.connect(this.bus);
    const entry = { el, src, gate, an, track, open: false, vol: 1, buf: new Float32Array(1024) };
    entry.reattach = () => {
      if (this.peers.get(pid) !== entry || !useEl) return;
      entry.el?.pause();
      if (entry.el) entry.el.srcObject = null;
      entry.el = attach();
      entry.lastAttach = performance.now();
    };
    entry.lastAttach = performance.now();
    track.onunmute = entry.reattach;
    this.peers.set(pid, entry);
  }

  hasPeer(pid) {
    return this.peers.has(pid);
  }

  setOpen(pid, open) {
    const p = this.peers.get(pid);
    if (!p) return;
    p.open = open;
    this.#applyPeer(p);
  }

  setPeerVolume(pid, vol) {
    const p = this.peers.get(pid);
    if (!p) return;
    p.vol = vol;
    this.#applyPeer(p);
  }

  #applyPeer(p) {
    const t = this.ctx.currentTime;
    p.gate.gain.cancelScheduledValues(t);
    p.gate.gain.setTargetAtTime(p.open ? p.vol : 0, t, 0.012);
  }

  removePeer(pid) {
    const p = this.peers.get(pid);
    if (!p) return;
    try {
      p.src.disconnect();
      p.gate.disconnect();
    } catch {}
    p.track.onunmute = null;
    if (p.el) {
      p.el.pause();
      p.el.srcObject = null;
    }
    this.peers.delete(pid);
  }

  #rms(an, buf) {
    an.getFloatTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    const rms = Math.sqrt(sum / buf.length);
    return rms > 0 ? 20 * Math.log10(rms) : -100;
  }

  level(pid) {
    const p = this.peers.get(pid);
    return p ? this.#rms(p.an, p.buf) : -100;
  }

  outputLevel() {
    return this.#rms(this.outMeter, this.timeBuf);
  }

  setMaster(v) {
    this.masterVol = v;
    this.#applyMaster();
  }

  #applyMaster() {
    const t = this.ctx.currentTime;
    this.master.gain.cancelScheduledValues(t);
    this.master.gain.setTargetAtTime(this.masterVol * this.duck, t, 0.05);
  }

  setGuard(on) {
    this.guard = on;
    if (!on) this.resetNotches();
  }

  resetNotches() {
    const t = this.ctx.currentTime;
    for (const n of this.notches) {
      n.depth = 0;
      n.freq = 0;
      n.f.gain.setTargetAtTime(0, t, 0.05);
    }
    this.duck = 1;
    this.#applyMaster();
    this.onNotchChange?.(this.activeNotches());
  }

  activeNotches() {
    return this.notches.filter((n) => n.depth > 0).map((n) => Math.round(n.freq));
  }

  #detect() {
    if (!this.guard || this.ctx.state !== 'running') return;
    const now = performance.now();
    // Release notches that have been quiet for a while.
    let changed = false;
    for (const n of this.notches) {
      if (n.depth > 0 && now - n.last > NOTCH_HOLD_MS) {
        n.depth = 0;
        n.f.gain.setTargetAtTime(0, this.ctx.currentTime, 0.2);
        changed = true;
      }
    }
    if (changed) this.onNotchChange?.(this.activeNotches());

    const d = this.spec;
    this.detector.getFloatFrequencyData(d);
    const binHz = this.ctx.sampleRate / this.detector.fftSize;
    const lo = Math.ceil(150 / binHz);
    const hi = Math.min(d.length - 70, Math.floor(10000 / binHz));
    let k = lo;
    for (let i = lo + 1; i <= hi; i++) if (d[i] > d[k]) k = i;
    const peak = d[k];
    if (!(peak > -50)) {
      this.cand.count = 0;
      return;
    }
    let sum = 0;
    let cnt = 0;
    for (let i = k - 60; i <= k + 60; i++) {
      if (i < 1 || Math.abs(i - k) < 8) continue;
      sum += d[i];
      cnt++;
    }
    const prominence = peak - sum / cnt;
    const narrow = d[k - 4] < peak - 15 && d[k + 4] < peak - 15;
    if (prominence < 28 || !narrow || this.#harmonic(d, k, peak)) {
      this.cand.count = 0;
      return;
    }
    if (Math.abs(k - this.cand.bin) <= 2) this.cand.count++;
    else this.cand = { bin: k, count: 1 };
    if (this.cand.count < HOWL_FRAMES) return;
    this.cand.count = 0;

    const a = d[k - 1];
    const b = d[k];
    const c = d[k + 1];
    const denom = a - 2 * b + c;
    const delta = denom !== 0 ? (0.5 * (a - c)) / denom : 0;
    this.#engage((k + Math.max(-0.5, Math.min(0.5, delta))) * binHz, now);
  }

  // Voices and instruments have a harmonic series; acoustic feedback is
  // (almost always) a lone tone. Reject peaks with strong related partials.
  #harmonic(d, k, peak) {
    const related = [k / 2, k / 3, k * 2, k * 3];
    for (const r of related) {
      const c = Math.round(r);
      if (c < 4 || c > d.length - 70) continue;
      let m = c;
      for (let i = c - 2; i <= c + 2; i++) if (d[i] > d[m]) m = i;
      if (d[m] < peak - 25) continue;
      let sum = 0;
      let n = 0;
      for (let i = m - 40; i <= m + 40; i++) {
        if (i < 1 || i >= d.length || Math.abs(i - m) < 6) continue;
        sum += d[i];
        n++;
      }
      if (d[m] - sum / n > 15) return true;
    }
    return false;
  }

  #engage(freq, now) {
    const t = this.ctx.currentTime;
    let n = this.notches.find((x) => x.depth > 0 && Math.abs(Math.log2(freq / x.freq)) < 1 / 24);
    if (n) {
      n.depth = Math.min(30, n.depth + 6);
    } else {
      n = this.notches.find((x) => x.depth === 0);
      if (!n) {
        // All notches busy: take the oldest and briefly duck the output.
        n = this.notches.reduce((o, x) => (x.last < o.last ? x : o));
        this.duck = Math.max(0.3, this.duck * 0.7);
        this.#applyMaster();
      }
      n.freq = freq;
      n.depth = 12;
      n.f.frequency.setValueAtTime(freq, t);
    }
    n.last = now;
    n.f.gain.setTargetAtTime(-n.depth, t, 0.015);
    this.onNotchChange?.(this.activeNotches());
  }

  // A short, friendly two-note chime to check the speaker connection.
  testChime() {
    const t = this.ctx.currentTime + 0.05;
    [660, 880].forEach((f, i) => {
      const o = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      o.type = 'sine';
      o.frequency.value = f;
      g.gain.setValueAtTime(0, t + i * 0.28);
      g.gain.linearRampToValueAtTime(0.35, t + i * 0.28 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.28 + 0.6);
      o.connect(g);
      g.connect(this.limiter);
      o.start(t + i * 0.28);
      o.stop(t + i * 0.28 + 0.65);
    });
  }

  // Diagnostics hook used by automated tests.
  injectTone(freq, level = 0.3) {
    const o = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    o.frequency.value = freq;
    g.gain.value = level;
    o.connect(g);
    g.connect(this.bus);
    o.start();
    return () => {
      o.stop();
      g.disconnect();
    };
  }

  async close() {
    clearInterval(this.timer);
    clearInterval(this.duckTimer);
    clearInterval(this.watchdog);
    for (const pid of [...this.peers.keys()]) this.removePeer(pid);
    try {
      await this.ctx.close();
    } catch {}
  }
}

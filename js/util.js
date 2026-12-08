// Small shared helpers.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null) el.append(c);
  return el;
}

export function show(viewId) {
  for (const v of $$('[data-view]')) v.hidden = v.id !== viewId;
  window.scrollTo(0, 0);
}

let toastTimer;
export function toast(msg, ms = 2600) {
  let t = $('#toast');
  if (!t) {
    t = h('div', { id: 'toast', role: 'status', 'aria-live': 'polite' });
    document.body.append(t);
  }
  t.textContent = msg;
  t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('on'), ms);
}

export function vibrate(ms = 25) {
  try {
    navigator.vibrate?.(ms);
  } catch {}
}

export const store = {
  get(key, area = localStorage) {
    try {
      return JSON.parse(area.getItem(key));
    } catch {
      return null;
    }
  },
  set(key, val, area = localStorage) {
    try {
      area.setItem(key, JSON.stringify(val));
    } catch {}
  },
  del(key, area = localStorage) {
    try {
      area.removeItem(key);
    } catch {}
  },
};

// Keeps the screen awake while a session is live; re-acquires after tab returns.
export class WakeLock {
  constructor(onChange) {
    this.sentinel = null;
    this.wanted = false;
    this.onChange = onChange;
    document.addEventListener('visibilitychange', () => {
      if (this.wanted && document.visibilityState === 'visible') this.#acquire();
    });
  }
  get supported() {
    return 'wakeLock' in navigator;
  }
  async enable() {
    this.wanted = true;
    await this.#acquire();
  }
  async disable() {
    this.wanted = false;
    try {
      await this.sentinel?.release();
    } catch {}
    this.sentinel = null;
    this.onChange?.(false);
  }
  async #acquire() {
    if (!this.supported || this.sentinel) return;
    try {
      this.sentinel = await navigator.wakeLock.request('screen');
      this.onChange?.(true);
      this.sentinel.addEventListener('release', () => {
        this.sentinel = null;
        this.onChange?.(false);
      });
    } catch {
      this.onChange?.(false);
    }
  }
}

// Rewrites the Opus fmtp line in an SDP blob.
export function mungeOpus(sdp, params) {
  const m = sdp.match(/a=rtpmap:(\d+) opus\/48000\/2/i);
  if (!m) return sdp;
  const pt = m[1];
  const re = new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`);
  const apply = (existing) => {
    const kv = new Map();
    for (const part of existing.split(';')) {
      const [k, v] = part.split('=');
      if (k && k.trim()) kv.set(k.trim(), (v ?? '').trim());
    }
    for (const [k, v] of Object.entries(params)) kv.set(k, String(v));
    return [...kv].map(([k, v]) => `${k}=${v}`).join(';');
  };
  if (re.test(sdp)) return sdp.replace(re, (_, p) => `a=fmtp:${pt} ${apply(p)}`);
  return sdp.replace(m[0], `${m[0]}\r\na=fmtp:${pt} ${apply('')}`);
}

export function isSecure() {
  return window.isSecureContext && !!navigator.mediaDevices?.getUserMedia;
}

export function supportsWebRTC() {
  return typeof RTCPeerConnection === 'function';
}

export function fmtPin(pin) {
  return `${pin.slice(0, 3)} ${pin.slice(3)}`;
}

export function registerSW() {
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

export function dbToPct(db, floor = -60) {
  return Math.max(0, Math.min(100, ((db - floor) / -floor) * 100));
}

// Message signing so that only the real host can control a session,
// and only a participant can speak for itself. ECDSA P-256 via WebCrypto.

const ALG = { name: 'ECDSA', namedCurve: 'P-256' };
const SIGN = { name: 'ECDSA', hash: 'SHA-256' };
const enc = new TextEncoder();
const verifyKeyCache = new Map();

export function b64u(bytes) {
  let s = '';
  const arr = new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64u(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '==='.slice((s.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomId(bytes = 9) {
  return b64u(crypto.getRandomValues(new Uint8Array(bytes)));
}

export class Identity {
  constructor(priv, pub, pubJwk, privJwk) {
    this.priv = priv;
    this.pub = pub; // base64url raw public key
    this.pubJwk = pubJwk;
    this.privJwk = privJwk;
    this.fp = null;
  }

  static async create() {
    const kp = await crypto.subtle.generateKey(ALG, true, ['sign', 'verify']);
    const raw = await crypto.subtle.exportKey('raw', kp.publicKey);
    const id = new Identity(
      kp.privateKey,
      b64u(raw),
      await crypto.subtle.exportKey('jwk', kp.publicKey),
      await crypto.subtle.exportKey('jwk', kp.privateKey),
    );
    id.fp = await fingerprint(id.pub);
    return id;
  }

  static async restore(saved) {
    const priv = await crypto.subtle.importKey('jwk', saved.privJwk, ALG, true, ['sign']);
    const id = new Identity(priv, saved.pub, saved.pubJwk, saved.privJwk);
    id.fp = await fingerprint(id.pub);
    return id;
  }

  toJSON() {
    return { pub: this.pub, pubJwk: this.pubJwk, privJwk: this.privJwk };
  }

  async sign(text) {
    const sig = await crypto.subtle.sign(SIGN, this.priv, enc.encode(text));
    return b64u(sig);
  }
}

export async function fingerprint(pubB64) {
  const digest = await crypto.subtle.digest('SHA-256', unb64u(pubB64));
  return b64u(digest.slice(0, 16));
}

export async function verify(pubB64, text, sigB64) {
  try {
    let key = verifyKeyCache.get(pubB64);
    if (!key) {
      key = await crypto.subtle.importKey('raw', unb64u(pubB64), ALG, false, ['verify']);
      verifyKeyCache.set(pubB64, key);
    }
    return await crypto.subtle.verify(SIGN, key, unb64u(sigB64), enc.encode(text));
  } catch {
    return false;
  }
}

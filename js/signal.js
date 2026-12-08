// Signaling over Supabase Realtime (broadcast + presence).
// Every message is signed by the sender; receivers verify before acting.
// Messages are processed strictly in order per room.

import { RealtimeClient } from '../vendor/vendor.js';
import { CONFIG } from './config.js';
import { verify, fingerprint } from './crypto.js';

let client = null;
const fpCache = new Map();

function getClient() {
  if (!client) {
    const endpoint = CONFIG.SUPABASE_URL.replace(/^http/, 'ws') + '/realtime/v1';
    client = new RealtimeClient(endpoint, {
      params: { apikey: CONFIG.SUPABASE_KEY, eventsPerSecond: 60 },
      heartbeatIntervalMs: 15000,
    });
    client.connect();
  }
  return client;
}

async function fpOf(pub) {
  let fp = fpCache.get(pub);
  if (!fp) {
    fp = await fingerprint(pub);
    fpCache.set(pub, fp);
  }
  return fp;
}

export class Room {
  constructor({ pin, id, identity, role, meta = {}, onMessage, onPresence, onStatus }) {
    this.pin = pin;
    this.id = id;
    this.identity = identity;
    this.role = role;
    this.meta = meta;
    this.onMessage = onMessage;
    this.onPresence = onPresence;
    this.onStatus = onStatus;
    this.rxChain = Promise.resolve();
    this.txChain = Promise.resolve();
    this.channel = null;
    this.subscribed = false;
  }

  join(timeoutMs = 12000) {
    const ch = getClient().channel(CONFIG.CHANNEL_PREFIX + this.pin, {
      config: { broadcast: { self: false, ack: false }, presence: { key: this.id } },
    });
    this.channel = ch;
    ch.on('broadcast', { event: 'm' }, ({ payload }) => {
      this.rxChain = this.rxChain.then(() => this.#recv(payload)).catch((e) => console.warn('[mv] rx', e));
    });
    ch.on('presence', { event: 'sync' }, () => this.onPresence?.(this.peers()));

    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('Could not reach the Minglevocs network. Check your internet connection.'));
        }
      }, timeoutMs);
      ch.subscribe(async (status, err) => {
        this.subscribed = status === 'SUBSCRIBED';
        if (status === 'SUBSCRIBED') {
          try {
            await ch.track({ role: this.role, ...this.meta });
          } catch (e) {
            console.warn('[mv] presence track failed', e);
          }
        }
        this.onStatus?.(status, err);
        if (!settled) {
          if (status === 'SUBSCRIBED') {
            settled = true;
            clearTimeout(timer);
            resolve();
          } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
            settled = true;
            clearTimeout(timer);
            reject(err || new Error('Could not join the session channel.'));
          }
        }
      });
    });
  }

  async updateMeta(meta) {
    this.meta = { ...this.meta, ...meta };
    if (this.subscribed) await this.channel.track({ role: this.role, ...this.meta }).catch(() => {});
  }

  peers() {
    if (!this.channel) return [];
    const state = this.channel.presenceState();
    return Object.entries(state).map(([key, metas]) => ({ id: key, ...(metas[metas.length - 1] || {}) }));
  }

  send(to, body) {
    this.txChain = this.txChain
      .then(async () => {
        if (!this.channel) return;
        const b = JSON.stringify(body);
        const s = await this.identity.sign(`${b}|${this.id}|${to}`);
        await this.channel.send({
          type: 'broadcast',
          event: 'm',
          payload: { f: this.id, to, k: this.identity.pub, b, s },
        });
      })
      .catch((e) => console.warn('[mv] tx', e));
    return this.txChain;
  }

  async #recv(p) {
    if (!p || typeof p.b !== 'string' || typeof p.f !== 'string' || typeof p.k !== 'string') return;
    if (p.f === this.id) return;
    if (p.to !== this.id && p.to !== '*') return;
    if (p.b.length > 100_000) return;
    const ok = await verify(p.k, `${p.b}|${p.f}|${p.to}`, p.s);
    if (!ok) return;
    let body;
    try {
      body = JSON.parse(p.b);
    } catch {
      return;
    }
    if (!body || typeof body.type !== 'string') return;
    await this.onMessage?.(p.f, body, await fpOf(p.k), p.k);
  }

  async leave() {
    const ch = this.channel;
    this.channel = null;
    if (!ch) return;
    try {
      await this.txChain;
      await ch.untrack();
    } catch {}
    try {
      await getClient().removeChannel(ch);
    } catch {}
  }
}

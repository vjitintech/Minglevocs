// Fetches short-lived TURN credentials (Cloudflare, via our Supabase edge
// function) so phones on different networks can connect. Falls back to STUN
// only if the service is unavailable. Add ?relay=1 to the page URL to force
// all audio through TURN (diagnostics).
import { CONFIG } from './config.js';

let cache = null;
let expires = 0;
let inflight = null;

export const forceRelay = new URLSearchParams(location.search).get('relay') === '1';

export function getIceServers() {
  if (cache && Date.now() < expires) return Promise.resolve(cache);
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 4000);
      const r = await fetch(CONFIG.TURN_ENDPOINT, { signal: ctl.signal, cache: 'no-store' });
      clearTimeout(timer);
      const d = await r.json();
      if (d.turn && Array.isArray(d.iceServers) && d.iceServers.length) {
        cache = d.iceServers;
        expires = Date.now() + Math.max(60, (d.ttl || 3600) - 600) * 1000;
        return cache;
      }
    } catch (e) {
      console.warn('[mv] TURN unavailable, using direct connection only', e);
    } finally {
      inflight = null;
    }
    return CONFIG.ICE_SERVERS;
  })();
  return inflight;
}

export async function rtcConfig() {
  return {
    iceServers: await getIceServers(),
    iceTransportPolicy: forceRelay ? 'relay' : 'all',
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
  };
}

export function hasTurn() {
  return !!cache;
}

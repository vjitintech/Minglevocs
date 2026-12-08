// Minglevocs runtime configuration.
// The publishable key is designed to be public; it only allows Realtime
// broadcast/presence on channels prefixed with CHANNEL_PREFIX (no database access is used).
export const CONFIG = {
  SUPABASE_URL: 'https://efqcnzdhhruehuqmmbzk.supabase.co',
  SUPABASE_KEY: 'sb_publishable_kuM30X1QB87uEQ6YtoPyDw_KWPKwhBw',
  CHANNEL_PREFIX: 'minglevocs:v1:',
  // Same Wi-Fi/hotspot connects directly. Phones on different networks
  // (mobile data, client-isolated Wi-Fi) are relayed through TURN.
  // Short-lived Cloudflare TURN credentials (Supabase edge function).
  TURN_ENDPOINT: 'https://efqcnzdhhruehuqmmbzk.supabase.co/functions/v1/minglevocs-turn',
  // Fallback when TURN is unavailable.
  ICE_SERVERS: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }],
  DEFAULT_MAX_PHONES: 10,
  HARD_MAX_PHONES: 30,
  OPUS: { maxaveragebitrate: 48000, useinbandfec: 1, stereo: 0, 'sprop-stereo': 0, usedtx: 0, minptime: 10 },
  SENDER_MAX_BITRATE: 48000,
  PEER_GRACE_MS: 60_000,
  SESSION_TTL_MS: 12 * 60 * 60 * 1000,
};

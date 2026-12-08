// Minglevocs — host (output) phone.
// Receives every participant's voice over WebRTC, mixes it, and plays it
// through whatever this phone is connected to (Bluetooth speaker / AUX).

import { CONFIG } from './config.js';
import { Identity, randomId } from './crypto.js';
import { Room } from './signal.js';
import { Mixer } from './mixer.js';
import { rtcConfig, getIceServers } from './ice.js';
import { QRCode } from '../vendor/vendor.js';
import { $, h, show, toast, store, WakeLock, mungeOpus, supportsWebRTC, fmtPin, registerSW, dbToPct } from './util.js';

const SAVE_KEY = 'mv.host.v1';

const S = {
  pin: null,
  hostId: null,
  identity: null,
  room: null,
  mixer: null,
  live: false,
  seq: 0,
  settings: { mode: 'ptt', maxSpeakers: 2, locked: false, maxPhones: CONFIG.DEFAULT_MAX_PHONES },
  peers: new Map(),
  speakers: [],
  queue: [],
  removedPids: new Set(),
  removedFps: new Set(),
  link: '',
  subscribedOnce: false,
};
window.__mv = { S }; // diagnostics for automated tests

const wake = new WakeLock((on) => {
  $('#wake').textContent = on ? 'Screen will stay on' : 'Keep this screen on';
  $('#wake').classList.toggle('ok', on);
});

// ---------- start / resume ----------

function sanitizeName(n) {
  return (
    String(n ?? '')
      .replace(/[\u0000-\u001f\u007f<>]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 32) || 'Guest'
  );
}

function save() {
  if (!S.live) return;
  store.set(SAVE_KEY, {
    pin: S.pin,
    hostId: S.hostId,
    identity: S.identity.toJSON(),
    settings: S.settings,
    createdAt: S.createdAt,
  });
}

function savedSession() {
  const s = store.get(SAVE_KEY);
  if (!s || !s.pin || Date.now() - s.createdAt > CONFIG.SESSION_TTL_MS) return null;
  return s;
}

async function begin(resume) {
  const err = $('#start-err');
  err.hidden = true;
  if (!supportsWebRTC()) {
    err.textContent = 'This browser does not support live audio. Use Chrome or Safari.';
    err.hidden = false;
    return;
  }
  const btns = [$('#btn-start'), $('#btn-resume')];
  btns.forEach((b) => (b.disabled = true));
  $('#btn-start').textContent = 'Starting…';
  try {
    getIceServers(); // warm up TURN credentials
    S.mixer = new Mixer({ onNotchChange: renderNotches });
    await S.mixer.resume();
    if (resume) {
      S.identity = await Identity.restore(resume.identity);
      S.pin = resume.pin;
      S.hostId = resume.hostId;
      S.settings = { ...S.settings, ...resume.settings, locked: false };
      S.createdAt = resume.createdAt;
      await openRoom();
    } else {
      S.identity = await Identity.create();
      S.hostId = 'h-' + randomId();
      S.createdAt = Date.now();
      await claimPin();
    }
    S.live = true;
    save();
    await enterLive(!!resume);
  } catch (e) {
    console.error(e);
    err.textContent = e.message || 'Could not start the session.';
    err.hidden = false;
    await S.room?.leave();
    S.room = null;
    await S.mixer?.close();
    S.mixer = null;
  } finally {
    btns.forEach((b) => (b.disabled = false));
    $('#btn-start').textContent = 'Start session';
  }
}

function makeRoom() {
  return new Room({
    pin: S.pin,
    id: S.hostId,
    identity: S.identity,
    role: 'host',
    meta: { fp: S.identity.fp },
    onMessage,
    onPresence,
    onStatus,
  });
}

async function claimPin() {
  for (let attempt = 0; attempt < 6; attempt++) {
    S.pin = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
    S.room = makeRoom();
    await S.room.join();
    await new Promise((r) => setTimeout(r, 1200)); // let presence settle
    const otherHost = S.room.peers().some((p) => p.role === 'host' && p.id !== S.hostId);
    if (!otherHost) return;
    await S.room.leave();
  }
  throw new Error('Could not reserve a session PIN. Please try again.');
}

async function openRoom() {
  S.room = makeRoom();
  await S.room.join();
}

async function enterLive(resumed) {
  S.link = new URL(`join.html#p=${S.pin}&k=${S.identity.fp}`, location.href).href;
  $('#pin').textContent = fmtPin(S.pin);
  $('#join-link').textContent = S.link.replace(/^https?:\/\//, '');
  $('#qr').src = await QRCode.toDataURL(S.link, {
    margin: 1,
    width: 560,
    errorCorrectionLevel: 'M',
    color: { dark: '#0b0c10', light: '#ffffff' },
  });
  syncSettingsUI();
  show('v-live');
  wake.enable();
  requestAnimationFrame(meterLoop);
  setInterval(sweep, 5000);
  setInterval(pollStats, 2000);
  window.addEventListener('beforeunload', beforeUnload);
  if (resumed) {
    S.room.send('*', { type: 'host-back' });
    toast('Session resumed. Phones are reconnecting…');
  }
  render();
}

function beforeUnload(e) {
  if (S.live) {
    e.preventDefault();
    e.returnValue = '';
  }
}

// ---------- signaling ----------

function onStatus(status) {
  const net = $('#net-status');
  if (!net) return;
  if (status === 'SUBSCRIBED') {
    net.hidden = true;
    if (S.subscribedOnce && S.live) S.room.send('*', { type: 'host-back' });
    S.subscribedOnce = true;
  } else if (S.live) {
    net.hidden = false;
    net.textContent = 'Reconnecting to the network… voices keep playing.';
  }
}

function onPresence(list) {
  const online = new Set(list.filter((p) => p.role === 'participant').map((p) => p.id));
  const now = Date.now();
  let changed = false;
  for (const [pid, p] of S.peers) {
    const isOn = online.has(pid);
    if (isOn && !p.online) {
      p.online = true;
      p.offlineAt = null;
      changed = true;
    } else if (!isOn && p.online) {
      p.online = false;
      p.offlineAt = now;
      changed = true;
    }
  }
  if (changed) render();
}

async function onMessage(from, body, fp) {
  if (!S.live) return;
  if (body.type === 'hello') return onHello(from, fp, body);
  const p = S.peers.get(from);
  if (!p || p.fp !== fp) return; // unknown or impersonated sender
  switch (body.type) {
    case 'answer':
      if (body.session === p.session && p.pc?.signalingState === 'have-local-offer') {
        await p.pc.setRemoteDescription({ type: 'answer', sdp: String(body.sdp) });
        for (const c of p.pendingIce.splice(0)) await p.pc.addIceCandidate(c).catch(() => {});
      }
      break;
    case 'ice':
      if (body.session !== p.session || !p.pc || !Array.isArray(body.c)) break;
      for (const c of body.c.slice(0, 40)) {
        if (p.pc.remoteDescription) await p.pc.addIceCandidate(c).catch(() => {});
        else p.pendingIce.push(c);
      }
      break;
    case 'request-floor':
      requestFloor(from);
      break;
    case 'release-floor':
      releaseFloor(from);
      break;
    case 'leave':
      dropPeer(from);
      break;
  }
}

function activeCount() {
  let n = 0;
  for (const p of S.peers.values()) if (p.online || p.offlineAt) n++;
  return n;
}

function onHello(pid, fp, body) {
  if (S.removedPids.has(pid) || S.removedFps.has(fp)) {
    S.room.send(pid, { type: 'reject', reason: 'removed' });
    return;
  }
  let p = S.peers.get(pid);
  if (p && p.fp !== fp) return;
  if (!p) {
    if (activeCount() >= S.settings.maxPhones) {
      S.room.send(pid, { type: 'reject', reason: 'full', max: S.settings.maxPhones });
      return;
    }
    p = {
      pid,
      fp,
      name: 'Guest',
      pc: null,
      session: 0,
      pendingIce: [],
      iceOut: [],
      iceTimer: null,
      conn: 'new',
      online: true,
      offlineAt: null,
      startedAt: 0,
      retries: 0,
      quality: null,
      joinedAt: Date.now(),
      prevStats: null,
    };
    S.peers.set(pid, p);
    toast(`${sanitizeName(body.name)} joined`);
  }
  p.name = sanitizeName(body.name);
  p.online = true;
  p.offlineAt = null;
  S.room.send(pid, { type: 'welcome', settings: S.settings, fp: S.identity.fp });

  const pcAlive = p.pc && ['connected', 'connecting', 'new'].includes(p.pc.connectionState);
  const fresh = p.pc && Date.now() - p.startedAt < 8000 && p.pc.connectionState !== 'failed';
  if (!body.hasPc) {
    if (S.speakers.includes(pid) || S.queue.includes(pid)) releaseFloor(pid, true);
    if (!fresh) connectPeer(pid);
  } else if (!pcAlive) {
    connectPeer(pid);
  } else if (S.speakers.includes(pid)) {
    S.room.send(pid, { type: 'grant' });
  }
  render();
}

// ---------- WebRTC ----------

function closePc(p) {
  if (p.pc) {
    p.pc.onicecandidate = p.pc.ontrack = p.pc.onconnectionstatechange = null;
    try {
      p.pc.close();
    } catch {}
  }
  p.pc = null;
  clearTimeout(p.iceTimer);
  p.iceOut = [];
  p.pendingIce = [];
  S.mixer?.removePeer(p.pid);
}

async function connectPeer(pid) {
  const p = S.peers.get(pid);
  if (!p) return;
  closePc(p);
  const session = ++S.seq;
  p.session = session;
  const cfg = await rtcConfig();
  if (p.session !== session || !S.peers.has(pid)) return; // superseded while fetching
  const pc = new RTCPeerConnection(cfg);
  p.pc = pc;
  p.startedAt = Date.now();
  p.conn = 'connecting';
  p.prevStats = null;
  pc.addTransceiver('audio', { direction: 'recvonly' });
  pc.ontrack = (e) => {
    if (p.pc !== pc) return;
    S.mixer.addPeer(pid, e.track);
    S.mixer.setOpen(pid, S.speakers.includes(pid));
  };
  pc.onicecandidate = (e) => {
    if (p.pc !== pc || !e.candidate) return;
    p.iceOut.push(e.candidate.toJSON());
    if (!p.iceTimer) {
      p.iceTimer = setTimeout(() => {
        p.iceTimer = null;
        if (p.pc !== pc || !p.iceOut.length) return;
        S.room.send(pid, { type: 'ice', session, c: p.iceOut.splice(0) });
      }, 80);
    }
  };
  pc.onconnectionstatechange = () => {
    if (p.pc !== pc) return;
    p.conn = pc.connectionState;
    if (p.conn === 'connected') p.retries = 0;
    if (p.conn === 'failed') scheduleRetry(pid, session);
    if (p.conn === 'disconnected') {
      setTimeout(() => {
        if (p.pc === pc && pc.connectionState === 'disconnected') scheduleRetry(pid, session);
      }, 4000);
    }
    render();
  };
  const offer = await pc.createOffer();
  offer.sdp = mungeOpus(offer.sdp, CONFIG.OPUS);
  await pc.setLocalDescription(offer);
  S.room.send(pid, { type: 'offer', session, sdp: pc.localDescription.sdp });
  render();
}

function scheduleRetry(pid, session) {
  const p = S.peers.get(pid);
  if (!p || p.session !== session || !p.online) return;
  p.retries++;
  const delay = Math.min(15000, 500 * 2 ** Math.min(p.retries, 5));
  setTimeout(() => {
    const q = S.peers.get(pid);
    if (q && q.session === session && q.online) connectPeer(pid);
  }, delay);
}

async function pollStats() {
  for (const p of S.peers.values()) {
    if (!p.pc || p.conn !== 'connected') {
      p.quality = null;
      continue;
    }
    try {
      const stats = await p.pc.getStats();
      let inbound;
      let pair;
      stats.forEach((r) => {
        if (r.type === 'inbound-rtp' && r.kind === 'audio') inbound = r;
        if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r;
      });
      if (!inbound) continue;
      const prev = p.prevStats;
      p.prevStats = { lost: inbound.packetsLost || 0, recv: inbound.packetsReceived || 0 };
      let loss = 0;
      if (prev) {
        const dl = p.prevStats.lost - prev.lost;
        const dr = p.prevStats.recv - prev.recv;
        loss = dl + dr > 0 ? (dl / (dl + dr)) * 100 : 0;
      }
      const rtt = pair?.currentRoundTripTime ?? 0;
      if (pair) {
        const local = stats.get(pair.localCandidateId);
        const remote = stats.get(pair.remoteCandidateId);
        p.relayed = local?.candidateType === 'relay' || remote?.candidateType === 'relay';
      }
      const jitter = inbound.jitter ?? 0;
      p.quality =
        loss < 2 && rtt < 0.12 && jitter < 0.03 ? 'good' : loss < 8 && rtt < 0.3 && jitter < 0.08 ? 'fair' : 'poor';
      p.rttMs = Math.round(rtt * 1000);
    } catch {}
  }
  render();
}

// ---------- floor control ----------

function requestFloor(pid) {
  const p = S.peers.get(pid);
  if (!p) return;
  if (S.speakers.includes(pid)) {
    S.room.send(pid, { type: 'grant' });
    return;
  }
  if (S.settings.locked) {
    S.room.send(pid, { type: 'denied', reason: 'locked' });
    return;
  }
  if (S.speakers.length < S.settings.maxSpeakers) {
    S.speakers.push(pid);
    S.mixer.setOpen(pid, true);
    S.room.send(pid, { type: 'grant' });
  } else {
    if (!S.queue.includes(pid)) S.queue.push(pid);
    sendQueuePositions();
  }
  render();
}

function releaseFloor(pid, silent = false) {
  const wasLive = S.speakers.includes(pid);
  S.speakers = S.speakers.filter((x) => x !== pid);
  S.queue = S.queue.filter((x) => x !== pid);
  S.mixer?.setOpen(pid, false);
  if (wasLive || !silent) promote();
  render();
}

function promote() {
  while (S.speakers.length < S.settings.maxSpeakers && S.queue.length && !S.settings.locked) {
    const pid = S.queue.shift();
    const p = S.peers.get(pid);
    if (!p || !p.online) continue;
    S.speakers.push(pid);
    S.mixer.setOpen(pid, true);
    S.room.send(pid, { type: 'grant' });
  }
  sendQueuePositions();
}

function sendQueuePositions() {
  S.queue.forEach((pid, i) => S.room.send(pid, { type: 'queue', position: i + 1 }));
}

function revoke(pid, reason = 'host') {
  const live = S.speakers.includes(pid) || S.queue.includes(pid);
  S.speakers = S.speakers.filter((x) => x !== pid);
  S.queue = S.queue.filter((x) => x !== pid);
  S.mixer.setOpen(pid, false);
  if (live) S.room.send(pid, { type: 'revoke', reason });
  promote();
  render();
}

function giveMic(pid) {
  const p = S.peers.get(pid);
  if (!p) return;
  S.queue = S.queue.filter((x) => x !== pid);
  if (!S.speakers.includes(pid)) {
    if (S.speakers.length >= S.settings.maxSpeakers) {
      const bumped = S.speakers.shift();
      S.mixer.setOpen(bumped, false);
      S.room.send(bumped, { type: 'revoke', reason: 'host' });
    }
    S.speakers.push(pid);
  }
  S.mixer.setOpen(pid, true);
  S.room.send(pid, { type: 'grant' });
  sendQueuePositions();
  render();
}

function muteAll() {
  for (const pid of [...S.speakers, ...S.queue]) S.room.send(pid, { type: 'revoke', reason: 'host' });
  for (const pid of S.speakers) S.mixer.setOpen(pid, false);
  S.speakers = [];
  S.queue = [];
  render();
  toast('All mics muted');
}

// ---------- membership ----------

function dropPeer(pid) {
  const p = S.peers.get(pid);
  if (!p) return;
  closePc(p);
  S.peers.delete(pid);
  releaseFloor(pid, true);
  render();
}

function removePeer(pid) {
  const p = S.peers.get(pid);
  if (!p) return;
  S.removedPids.add(pid);
  S.removedFps.add(p.fp);
  S.room.send(pid, { type: 'removed' });
  dropPeer(pid);
  toast(`${p.name} removed`);
}

function sweep() {
  const now = Date.now();
  for (const [pid, p] of S.peers) {
    if (!p.online && p.offlineAt && now - p.offlineAt > CONFIG.PEER_GRACE_MS) dropPeer(pid);
  }
}

async function endSession() {
  if (!confirm('End the session for everyone?')) return;
  S.live = false;
  try {
    await S.room.send('*', { type: 'ended' });
  } catch {}
  for (const p of S.peers.values()) closePc(p);
  S.peers.clear();
  await S.room.leave();
  await S.mixer.close();
  S.room = null;
  S.mixer = null;
  store.del(SAVE_KEY);
  wake.disable();
  window.removeEventListener('beforeunload', beforeUnload);
  show('v-ended');
}

// ---------- settings ----------

function pushSettings() {
  S.room.send('*', { type: 'settings', settings: S.settings });
  save();
  syncSettingsUI();
}

function syncSettingsUI() {
  $(`#mode-${S.settings.mode}`).checked = true;
  $('#max-speakers').textContent = S.settings.maxSpeakers;
  $('#lock').checked = S.settings.locked;
  $('#max-phones').value = String(S.settings.maxPhones);
}

function renderNotches(list) {
  const el = $('#notch-info');
  if (!el) return;
  el.textContent = list.length
    ? `Tamed ${list.length} feedback ${list.length === 1 ? 'tone' : 'tones'} (${list.map((f) => f + ' Hz').join(', ')})`
    : 'Listening for feedback';
  el.classList.toggle('warn', list.length > 0);
}

// ---------- rendering ----------

let renderQueued = false;
function render() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    drawPeers();
  });
}

function initials(name) {
  return (
    name
      .split(' ')
      .map((w) => w[0])
      .join('')
      .slice(0, 2)
      .toUpperCase() || '?'
  );
}

function drawPeers() {
  const list = $('#peers');
  const peers = [...S.peers.values()].sort((a, b) => a.joinedAt - b.joinedAt);
  $('#count').textContent = `${peers.length} / ${S.settings.maxPhones}`;
  $('#empty').hidden = peers.length > 0;
  const live = S.speakers.length;
  $('#live-count').textContent = live ? `${live} live` : '';

  const keep = new Set();
  for (const p of peers) {
    keep.add(p.pid);
    let li = list.querySelector(`[data-pid="${CSS.escape(p.pid)}"]`);
    if (!li) {
      li = h(
        'li',
        { class: 'peer', 'data-pid': p.pid },
        h('div', { class: 'avatar' }),
        h(
          'div',
          { class: 'who' },
          h('div', { class: 'name' }),
          h('div', { class: 'state' }),
          h('div', { class: 'meter small' }, h('i')),
        ),
        h(
          'div',
          { class: 'acts' },
          h('button', { class: 'btn-icon mic', type: 'button', title: 'Give or take the mic' }),
          h('button', {
            class: 'btn-icon rm',
            type: 'button',
            title: 'Remove from session',
            'aria-label': 'Remove',
            text: '✕',
          }),
        ),
      );
      li.querySelector('.mic').addEventListener('click', () => {
        if (S.speakers.includes(p.pid)) revoke(p.pid);
        else giveMic(p.pid);
      });
      li.querySelector('.rm').addEventListener('click', () => {
        if (confirm(`Remove ${S.peers.get(p.pid)?.name ?? 'this phone'}?`)) removePeer(p.pid);
      });
      list.append(li);
    }
    const isLive = S.speakers.includes(p.pid);
    const qpos = S.queue.indexOf(p.pid);
    let state;
    if (!p.online) state = 'Offline — waiting to reconnect';
    else if (p.conn !== 'connected') state = p.conn === 'failed' ? 'Connection failed — retrying' : 'Connecting…';
    else if (isLive) state = 'Live';
    else if (qpos >= 0) state = `Waiting · #${qpos + 1}`;
    else state = 'Ready';
    if (p.conn === 'connected' && p.quality) state += ` · ${p.quality === 'good' ? 'strong' : p.quality} link`;
    if (p.conn === 'connected' && p.relayed) state += ' · via internet';
    li.querySelector('.avatar').textContent = initials(p.name);
    li.querySelector('.name').textContent = p.name;
    li.querySelector('.state').textContent = state;
    li.classList.toggle('live', isLive);
    li.classList.toggle('waiting', qpos >= 0);
    li.classList.toggle('off', !p.online || p.conn !== 'connected');
    li.dataset.q = p.quality || '';
    const mic = li.querySelector('.mic');
    mic.textContent = isLive ? 'Mute' : 'Give mic';
    mic.classList.toggle('danger', isLive);
    mic.disabled = p.conn !== 'connected';
  }
  for (const li of [...list.children]) if (!keep.has(li.dataset.pid)) li.remove();
}

function meterLoop() {
  if (!S.mixer) return;
  $('#out-meter i').style.width = dbToPct(S.mixer.outputLevel()) + '%';
  for (const li of $('#peers').children) {
    const pid = li.dataset.pid;
    const lvl = S.speakers.includes(pid) ? S.mixer.level(pid) : -100;
    li.querySelector('.meter i').style.width = dbToPct(lvl) + '%';
  }
  $('#audio-banner').hidden = S.mixer.running;
  requestAnimationFrame(meterLoop);
}

// ---------- wiring ----------

function wire() {
  registerSW();
  const saved = savedSession();
  if (saved) {
    $('#btn-resume').hidden = false;
    $('#resume-pin').textContent = fmtPin(saved.pin);
    $('#btn-resume').addEventListener('click', () => begin(saved));
  }
  $('#btn-start').addEventListener('click', () => {
    store.del(SAVE_KEY);
    begin(null);
  });
  $('#btn-new').addEventListener('click', () => location.reload());

  $('#btn-share').addEventListener('click', async () => {
    const data = { title: 'Join my Minglevocs session', text: `Join with PIN ${S.pin}`, url: S.link };
    if (navigator.share) {
      try {
        await navigator.share(data);
        return;
      } catch (e) {
        if (e.name === 'AbortError') return;
      }
    }
    copyLink();
  });
  $('#btn-copy').addEventListener('click', copyLink);

  $('#master').addEventListener('input', (e) => S.mixer?.setMaster(Number(e.target.value) / 100));
  $('#btn-chime').addEventListener('click', () => S.mixer?.testChime());
  $('#audio-banner').addEventListener('click', () => S.mixer?.resume());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') S.mixer?.resume();
  });

  for (const r of document.querySelectorAll('input[name="mode"]')) {
    r.addEventListener('change', () => {
      S.settings.mode = r.value;
      pushSettings();
    });
  }
  $('#ms-minus').addEventListener('click', () => {
    S.settings.maxSpeakers = Math.max(1, S.settings.maxSpeakers - 1);
    while (S.speakers.length > S.settings.maxSpeakers) revoke(S.speakers[S.speakers.length - 1]);
    pushSettings();
  });
  $('#ms-plus').addEventListener('click', () => {
    S.settings.maxSpeakers = Math.min(8, S.settings.maxSpeakers + 1);
    pushSettings();
    promote();
    render();
  });
  $('#max-phones').addEventListener('change', (e) => {
    S.settings.maxPhones = Number(e.target.value);
    pushSettings();
    render();
  });
  $('#lock').addEventListener('change', (e) => {
    S.settings.locked = e.target.checked;
    pushSettings();
    if (S.settings.locked) {
      for (const pid of S.queue) S.room.send(pid, { type: 'denied', reason: 'locked' });
      S.queue = [];
    } else promote();
    render();
  });
  $('#guard').addEventListener('change', (e) => S.mixer?.setGuard(e.target.checked));
  $('#btn-reset-notch').addEventListener('click', () => S.mixer?.resetNotches());
  $('#btn-muteall').addEventListener('click', muteAll);
  $('#btn-end').addEventListener('click', endSession);
}

async function copyLink() {
  try {
    await navigator.clipboard.writeText(S.link);
    toast('Join link copied');
  } catch {
    toast(S.link, 6000);
  }
}

wire();

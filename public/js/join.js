// Minglevocs — participant (microphone) phone.

import { CONFIG } from './config.js';
import { Identity, randomId } from './crypto.js';
import { Room } from './signal.js';
import { rtcConfig, getIceServers } from './ice.js';
import { $, show, toast, store, WakeLock, isSecure, supportsWebRTC, fmtPin, vibrate, registerSW } from './util.js';

const J = {
  pin: null,
  pinnedFp: null,
  hostFp: null,
  hostId: null,
  pid: null,
  identity: null,
  room: null,
  pc: null,
  session: 0,
  pendingIce: [],
  iceOut: [],
  iceTimer: null,
  stream: null,
  track: null,
  ctx: null,
  analyser: null,
  buf: null,
  settings: { mode: 'ptt', maxSpeakers: 2, locked: false },
  welcomed: false,
  hostPresent: false,
  req: 'none', // none | pending
  live: false,
  queuePos: 0,
  holding: false,
  lastLift: 0,
  helloTimer: null,
  subscribedOnce: false,
  joined: false,
};
window.__mv = { J };

const wake = new WakeLock();

// ---------- form ----------

function parseHash() {
  const params = new URLSearchParams(location.hash.slice(1) || location.search.slice(1));
  const p = (params.get('p') || params.get('pin') || '').replace(/\D/g, '').slice(0, 6);
  const k = params.get('k');
  return { pin: p, fp: k && /^[A-Za-z0-9_-]{16,32}$/.test(k) ? k : null };
}

function formError(msg) {
  const e = $('#form-err');
  e.textContent = msg;
  e.hidden = !msg;
}

async function doJoin(ev) {
  ev?.preventDefault();
  formError('');
  const pin = $('#f-pin').value.replace(/\D/g, '');
  const name = $('#f-name').value.trim().slice(0, 32);
  if (pin.length !== 6) return formError('Enter the 6-digit PIN shown on the host phone.');
  if (!name) return formError('Add your name so the host knows who is talking.');
  if (!isSecure() || !supportsWebRTC()) {
    return formError('This browser cannot use the microphone here. Open the link in Chrome or Safari.');
  }
  store.set('mv.name', name);
  const btn = $('#btn-join');
  btn.disabled = true;
  btn.textContent = 'Getting your mic…';
  try {
    await getMic();
    getIceServers(); // warm up TURN credentials
    btn.textContent = 'Connecting…';
    const hash = parseHash();
    J.pin = pin;
    J.pinnedFp = hash.pin === pin ? hash.fp : null;
    const savedKey = 'mv.p.' + pin;
    const saved = store.get(savedKey, sessionStorage);
    if (saved?.pid && saved?.identity) {
      J.pid = saved.pid;
      J.identity = await Identity.restore(saved.identity);
      J.hostFp = saved.hostFp || null;
    } else {
      J.pid = 'p-' + randomId();
      J.identity = await Identity.create();
    }
    store.set(savedKey, { pid: J.pid, identity: J.identity.toJSON(), hostFp: J.hostFp }, sessionStorage);
    J.name = name;
    J.room = new Room({
      pin,
      id: J.pid,
      identity: J.identity,
      role: 'participant',
      meta: { name },
      onMessage,
      onPresence,
      onStatus,
    });
    await J.room.join();
    J.joined = true;
    history.replaceState(null, '', location.pathname + `#p=${pin}${J.pinnedFp ? '&k=' + J.pinnedFp : ''}`);
    $('#s-pin').textContent = fmtPin(pin);
    $('#s-name').textContent = name;
    setState();
    show('v-live');
    wake.enable();
    sayHello();
    requestAnimationFrame(meterLoop);
  } catch (e) {
    console.error(e);
    stopMic();
    await J.room?.leave();
    J.room = null;
    formError(micErrorText(e));
  } finally {
    btn.disabled = false;
    btn.textContent = 'Join';
  }
}

function micErrorText(e) {
  if (e?.name === 'NotAllowedError' || e?.name === 'SecurityError') {
    return 'Microphone access was blocked. Allow the microphone for this site in your browser settings, then try again.';
  }
  if (e?.name === 'NotFoundError') return 'No microphone was found on this device.';
  if (e?.name === 'NotReadableError') return 'Your microphone is busy in another app (a call?). Close it and try again.';
  return e?.message || 'Could not join. Please try again.';
}

// ---------- microphone ----------

async function getMic() {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: false,
      channelCount: 1,
    },
    video: false,
  });
  J.stream = stream;
  J.track = stream.getAudioTracks()[0];
  J.track.enabled = J.live;
  J.track.onended = () => {
    if (J.joined) reacquireMic();
  };
  if (!J.ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    J.ctx = new AC();
  }
  J.ctx.resume().catch(() => {});
  J.src?.disconnect();
  J.src = J.ctx.createMediaStreamSource(stream);
  J.analyser = J.ctx.createAnalyser();
  J.analyser.fftSize = 1024;
  J.buf = new Float32Array(1024);
  J.src.connect(J.analyser);
}

async function reacquireMic() {
  try {
    await getMic();
    const sender = J.pc?.getTransceivers()[0]?.sender;
    if (sender) await sender.replaceTrack(J.track);
  } catch (e) {
    toast('Microphone stopped. Tap Leave and join again.');
  }
}

function stopMic() {
  J.stream?.getTracks().forEach((t) => t.stop());
  J.stream = null;
  J.track = null;
}

function setTrack(on) {
  if (J.track) J.track.enabled = on;
}

// ---------- signaling ----------

function sayHello() {
  clearInterval(J.helloTimer);
  const hasPc = !!J.pc && ['connected', 'connecting'].includes(J.pc.connectionState);
  J.room?.send('*', { type: 'hello', name: J.name, hasPc });
  let tries = 0;
  J.helloTimer = setInterval(() => {
    if (J.welcomed || !J.room) return clearInterval(J.helloTimer);
    tries++;
    J.room.send('*', { type: 'hello', name: J.name, hasPc: false });
    if (tries >= 2) setState();
  }, 3000);
}

function onStatus(status) {
  if (!J.joined) return;
  if (status === 'SUBSCRIBED') {
    $('#net').hidden = true;
    if (J.subscribedOnce) {
      J.welcomed = false;
      sayHello();
    }
    J.subscribedOnce = true;
  } else {
    $('#net').hidden = false;
  }
}

function onPresence(list) {
  const present = list.some((p) => p.role === 'host' && (!J.hostId || p.id === J.hostId));
  if (present === J.hostPresent) return;
  J.hostPresent = present;
  if (!present && J.welcomed) {
    goQuiet();
    J.welcomed = false;
  }
  setState();
}

function fromHost(from, fp) {
  return J.hostId && from === J.hostId && fp === J.hostFp;
}

async function onMessage(from, body, fp) {
  if (!J.joined) return;
  if (body.type === 'welcome') {
    if (J.pinnedFp && fp !== J.pinnedFp) return; // not the host on the QR code
    if (J.hostFp && fp !== J.hostFp) return;
    J.hostFp = fp;
    J.hostId = from;
    J.hostPresent = true;
    J.welcomed = true;
    clearInterval(J.helloTimer);
    store.set('mv.p.' + J.pin, { pid: J.pid, identity: J.identity.toJSON(), hostFp: fp }, sessionStorage);
    applySettings(body.settings);
    setState();
    return;
  }
  if (body.type === 'host-back') {
    if (J.hostFp && fp !== J.hostFp) return;
    if (J.pinnedFp && fp !== J.pinnedFp) return;
    J.welcomed = false;
    J.hostId = from;
    goQuiet();
    sayHello();
    return;
  }
  if (body.type === 'reject') {
    if ((J.pinnedFp && fp !== J.pinnedFp) || (J.hostFp && fp !== J.hostFp)) return;
    if (body.reason === 'full') return finish('Session is full', `This session allows ${body.max || 'a limited number of'} phones. Ask the host to raise the limit.`);
    return finish('You were removed', 'The host removed this phone from the session.');
  }
  if (!fromHost(from, fp)) return;

  switch (body.type) {
    case 'offer':
      return handleOffer(body);
    case 'ice':
      if (body.session !== J.session || !J.pc || !Array.isArray(body.c)) return;
      for (const c of body.c.slice(0, 40)) {
        if (J.pc.remoteDescription) await J.pc.addIceCandidate(c).catch(() => {});
        else J.pendingIce.push(c);
      }
      return;
    case 'grant':
      if (J.req !== 'pending' && J.settings.mode === 'ptt' && Date.now() - J.lastLift < 3000) return; // stale
      J.req = 'none';
      J.live = true;
      J.queuePos = 0;
      setTrack(true);
      vibrate(30);
      setState();
      return;
    case 'queue':
      if (J.req !== 'pending') return;
      J.queuePos = Number(body.position) || 1;
      setState();
      return;
    case 'revoke':
      if (J.live || J.req === 'pending') toast(body.reason === 'host' ? 'The host turned your mic off' : 'Mic off');
      goQuiet();
      return;
    case 'denied':
      goQuiet();
      toast('Mics are locked by the host right now');
      return;
    case 'settings':
      applySettings(body.settings);
      return;
    case 'removed':
      return finish('You were removed', 'The host removed this phone from the session.');
    case 'ended':
      return finish('Session ended', 'The host ended this session. Thanks for joining!');
  }
}

function applySettings(s) {
  if (!s || typeof s !== 'object') return;
  const modeChanged = s.mode && s.mode !== J.settings.mode;
  J.settings = { ...J.settings, ...s };
  if (modeChanged && J.live) lift();
  setState();
}

// ---------- WebRTC ----------

function newPc(session, cfg) {
  J.pc?.close();
  const pc = new RTCPeerConnection(cfg);
  J.pc = pc;
  J.session = session;
  J.pendingIce = [];
  J.iceOut = [];
  clearTimeout(J.iceTimer);
  J.iceTimer = null;
  pc.onicecandidate = (e) => {
    if (J.pc !== pc || !e.candidate) return;
    J.iceOut.push(e.candidate.toJSON());
    if (!J.iceTimer) {
      J.iceTimer = setTimeout(() => {
        J.iceTimer = null;
        if (J.pc !== pc || !J.iceOut.length) return;
        J.room?.send(J.hostId, { type: 'ice', session, c: J.iceOut.splice(0) });
      }, 80);
    }
  };
  pc.onconnectionstatechange = () => {
    if (J.pc !== pc) return;
    if (pc.connectionState === 'failed') {
      goQuiet();
      J.room?.send(J.hostId, { type: 'hello', name: J.name, hasPc: false });
    }
    setState();
  };
  return pc;
}

async function handleOffer(body) {
  const session = Number(body.session);
  const pc = J.pc && J.session === session ? J.pc : newPc(session, await rtcConfig());
  await pc.setRemoteDescription({ type: 'offer', sdp: String(body.sdp) });
  const tr = pc.getTransceivers()[0];
  if (tr) {
    tr.direction = 'sendonly';
    await tr.sender.replaceTrack(J.track);
    try {
      const params = tr.sender.getParameters();
      params.encodings = params.encodings?.length ? params.encodings : [{}];
      params.encodings[0].maxBitrate = CONFIG.SENDER_MAX_BITRATE;
      params.encodings[0].priority = 'high';
      params.encodings[0].networkPriority = 'high';
      await tr.sender.setParameters(params);
    } catch {}
  }
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  J.room.send(J.hostId, { type: 'answer', session, sdp: pc.localDescription.sdp });
  for (const c of J.pendingIce.splice(0)) await pc.addIceCandidate(c).catch(() => {});
  setState();
}

// ---------- talking ----------

function canTalk() {
  return J.welcomed && J.hostPresent && J.pc?.connectionState === 'connected';
}

function press() {
  if (!canTalk()) {
    toast(J.welcomed ? 'Still connecting audio…' : 'Waiting for the host…');
    return;
  }
  if (J.live) return;
  if (J.settings.locked) {
    toast('Mics are locked by the host right now');
    return;
  }
  J.req = 'pending';
  J.queuePos = 0;
  J.room.send(J.hostId, { type: 'request-floor' });
  vibrate(10);
  setState();
}

function lift() {
  const wasActive = J.live || J.req === 'pending';
  J.req = 'none';
  J.live = false;
  J.queuePos = 0;
  J.lastLift = Date.now();
  setTrack(false);
  if (wasActive && J.hostId) J.room?.send(J.hostId, { type: 'release-floor' });
  setState();
}

function goQuiet() {
  J.req = 'none';
  J.live = false;
  J.queuePos = 0;
  setTrack(false);
  setState();
}

function wireTalk() {
  const btn = $('#talk');
  btn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (J.settings.mode !== 'ptt') return;
    btn.setPointerCapture?.(e.pointerId);
    J.holding = true;
    press();
  });
  const up = () => {
    if (J.settings.mode !== 'ptt' || !J.holding) return;
    J.holding = false;
    lift();
  };
  btn.addEventListener('pointerup', up);
  btn.addEventListener('pointercancel', up);
  btn.addEventListener('lostpointercapture', up);
  btn.addEventListener('click', () => {
    if (J.settings.mode !== 'toggle') return;
    if (J.live || J.req === 'pending') lift();
    else press();
  });
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
  document.addEventListener('keydown', (e) => {
    if (e.code !== 'Space' || e.repeat || $('#v-live').hidden) return;
    e.preventDefault();
    if (J.settings.mode === 'ptt') {
      J.holding = true;
      press();
    } else if (J.live || J.req === 'pending') lift();
    else press();
  });
  document.addEventListener('keyup', (e) => {
    if (e.code === 'Space' && J.settings.mode === 'ptt' && J.holding) {
      J.holding = false;
      lift();
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && (J.live || J.req === 'pending')) lift();
    if (document.visibilityState === 'visible') J.ctx?.resume().catch(() => {});
  });
}

// ---------- UI ----------

function setState() {
  if (!J.joined) return;
  const status = $('#status');
  const label = $('#talk-label');
  const hint = $('#hint');
  const btn = $('#talk');
  const ptt = J.settings.mode === 'ptt';
  let st;
  let cls;
  if (!J.hostPresent && J.welcomed === false && J.hostId) {
    st = 'Host is offline — waiting…';
    cls = 'warn';
  } else if (!J.welcomed) {
    st = J.hostPresent ? 'Joining…' : 'Looking for the host…';
    cls = 'warn';
  } else if (J.pc?.connectionState !== 'connected') {
    st = J.pc?.connectionState === 'failed' ? 'Audio link failed — retrying' : 'Connecting audio…';
    cls = 'warn';
  } else if (J.live) {
    st = 'You are live';
    cls = 'live';
  } else if (J.req === 'pending') {
    st = J.queuePos ? `Waiting for a free mic · #${J.queuePos}` : 'Requesting the mic…';
    cls = 'wait';
  } else if (J.settings.locked) {
    st = 'Mics locked by host';
    cls = 'warn';
  } else {
    st = 'Ready';
    cls = 'ok';
  }
  status.textContent = st;
  status.dataset.s = cls;
  btn.dataset.s = cls;
  btn.classList.toggle('live', J.live);
  btn.disabled = !canTalk();
  if (J.live) label.textContent = ptt ? 'Release to stop' : 'Tap to stop';
  else if (J.req === 'pending') label.textContent = ptt ? 'Keep holding…' : 'Tap to cancel';
  else label.textContent = ptt ? 'Hold to talk' : 'Tap to talk';
  hint.textContent = ptt
    ? 'Hold the button while you speak. Keep this screen open.'
    : 'Tap once to speak, tap again when done. Keep this screen open.';
}

function meterLoop() {
  if (!J.joined) return;
  if (J.analyser) {
    J.analyser.getFloatTimeDomainData(J.buf);
    let s = 0;
    for (let i = 0; i < J.buf.length; i++) s += J.buf[i] * J.buf[i];
    const db = 20 * Math.log10(Math.sqrt(s / J.buf.length) || 1e-6);
    const pct = Math.max(0, Math.min(1, (db + 60) / 60));
    $('#ring').style.setProperty('--lvl', J.live ? pct.toFixed(3) : '0');
  }
  requestAnimationFrame(meterLoop);
}

async function finish(title, body) {
  J.joined = false;
  clearInterval(J.helloTimer);
  J.pc?.close();
  J.pc = null;
  stopMic();
  await J.room?.leave();
  J.room = null;
  wake.disable();
  store.del('mv.p.' + J.pin, sessionStorage);
  J.welcomed = false;
  J.hostId = null;
  J.hostFp = null;
  J.live = false;
  J.req = 'none';
  $('#msg-title').textContent = title;
  $('#msg-body').textContent = body;
  show('v-msg');
}

async function leave() {
  if (J.hostId) await J.room?.send(J.hostId, { type: 'leave' });
  await finish('You left the session', 'Your mic is off. Join again any time with the PIN.');
}

function init() {
  registerSW();
  const { pin } = parseHash();
  if (pin) $('#f-pin').value = pin;
  $('#f-name').value = store.get('mv.name') || '';
  if (!isSecure()) $('#insecure').hidden = false;
  $('#join-form').addEventListener('submit', doJoin);
  $('#btn-leave').addEventListener('click', leave);
  $('#btn-again').addEventListener('click', () => {
    show('v-form');
  });
  $('#f-pin').addEventListener('input', (e) => {
    e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6);
  });
  wireTalk();
  show('v-form');
  if (pin && !$('#f-name').value) $('#f-name').focus();
}

init();

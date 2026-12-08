# Minglevocs

**Every phone becomes a mic.** Minglevocs turns the smartphones in a room into wireless microphones that all play through **one existing Bluetooth speaker**. It runs in the browser, so there's nothing to install and no hardware to buy.

**Live app:** https://vjitintech.github.io/Minglevocs/

## How it works

```
 Mic phones (2–30)            Host phone                     Speaker
 ┌─────────┐   WebRTC/Opus   ┌──────────────────────────┐   A2DP / AUX   ┌────────┐
 │ Phone 1 │ ──────────────► │ jitter buffer per phone  │ ─────────────► │  🔊    │
 │ Phone 2 │ ──────────────► │ gate → mix → high-pass → │                └────────┘
 │ Phone N │ ──────────────► │ feedback notches → limiter│
 └─────────┘   (local Wi-Fi) └──────────────────────────┘
        ▲                                ▲
        └──── signaling only (PIN, offers, controls) via Supabase Realtime ────┘
```

* **Host phone**: connected to the speaker. It receives every phone's voice directly over WebRTC (peer to peer on the local network), mixes it with the Web Audio API and plays it out. It never opens its own microphone, so Bluetooth stays in high-quality A2DP media mode instead of dropping to phone-call (HFP) quality.
* **Mic phones**: scan the QR code, enter a name and get a big talk button. Audio is Opus at 48 kHz mono, about 48 kbps, with in-band FEC.
* **Signaling**: Supabase Realtime broadcast and presence on channel `minglevocs:v1:<PIN>`. No database tables are used. Voice never passes through Supabase.

## Features

| Feature | Details |
|---|---|
| Create session | Host gets a 6-digit PIN, a QR code and a share link |
| Join session | QR code (with the host's key built in) or PIN |
| Mic on/off | **Hold-to-talk** or **tap on/off**, chosen by the host |
| Floor control | Host sets how many mics can be live at once (1–8); the rest queue automatically |
| Host controls | Give or take the mic, mute all, lock all mics, remove a phone, end the session |
| Feedback guard | Detects a sustained narrow tone (howl), places up to 8 notch filters on it, and ignores voices and instruments (harmonic check) |
| Limiter | Brick-wall limiter protects the speaker and ears |
| Reconnection | Mic phones and the host resume automatically after network drops or page reloads; the host can resume the same PIN |
| Security | Every signaling message is ECDSA-signed. Phones trust only the host key from the QR code, and the host binds each phone to its key, so a phone can't impersonate the host or another phone |
| Screen wake lock | Keeps screens on during a session |
| PWA | Installable; app shell works offline |

## Limits to know

* **Delay**: Bluetooth speakers add 150–300 ms on their own. With the network and buffering, expect about 250–450 ms. Use an **AUX cable** from the host phone for much lower delay.
* **Keep screens on and the browser in front.** iOS stops the microphone when Safari goes to the background.
* **Network**: all phones should be on the same Wi-Fi, or on the host's hotspot. Phone hotspots typically cap at about 5 (iPhone) to 10 (Android) devices; use a Wi-Fi router for bigger groups. Guest Wi-Fi with "client isolation" blocks phone-to-phone audio; add a TURN server in `public/js/config.js` for those networks.
* **Joining needs internet** (for signaling). Voice travels phone to phone on the local network.
* **Scale**: built and tested for 2–10 phones; the host can allow up to 30. Benchmark before going bigger.

## Project layout

```
public/            static app (deployed as-is)
  index.html       landing page
  host.html        host / output phone
  join.html        microphone phone
  js/config.js     Supabase project, ICE servers, audio settings
  js/signal.js     signed signaling over Supabase Realtime
  js/crypto.js     ECDSA identities and signatures
  js/mixer.js      Web Audio mixer, feedback guard, limiter
  js/host.js       host logic (WebRTC, floor control, UI)
  js/join.js       participant logic (mic, talk button, WebRTC)
  vendor/vendor.js bundled @supabase/realtime-js + qrcode
tools/serve.mjs    local static server
test/e2e.py        end-to-end test in real Chrome with simulated mics
```

## Develop

```bash
npm install
npm run build:vendor   # only after upgrading libraries
npm start              # http://localhost:8080 (localhost counts as secure, so the mic works)
```

To test on phones on your network you need **https**, because browsers only allow the microphone on secure pages. Use the deployed site, or a tunnel such as `cloudflared tunnel --url http://localhost:8080`.

### End-to-end test

Requires Python Playwright and Chrome:

```bash
npm start &
npm run test:e2e
```

The test starts a host and two mic phones (with simulated microphones) and checks the full flow over real WebRTC and real Supabase signaling:

* audio arrives at the host
* queuing and promotion
* mute, give mic, lock, tap mode
* feedback notching, with no false triggers from speech
* impostor rejection
* host and phone reloads
* remove and end session

## Deploy

Every push to `main` that changes `public/` publishes that folder to the `gh-pages` branch (`.github/workflows/pages.yml`), and GitHub Pages serves it. Any static host works, e.g. Cloudflare Pages, Netlify or Vercel: point it at `public/` with no build step.

### Moving signaling to its own Supabase project

1. Create a Supabase project (Realtime is on by default).
2. Put its URL and publishable key in `public/js/config.js`.

No tables or SQL are needed.

---
© Endoxous International Private Limited

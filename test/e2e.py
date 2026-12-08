"""End-to-end test: host + participants in real Chrome, real Supabase signaling,
real WebRTC audio (simulated microphones). Run: python3 test/e2e.py http://localhost:8080"""
import sys, time, re, os
from playwright.sync_api import sync_playwright, expect

BASE = sys.argv[1].rstrip('/') + '/'
RELAY = os.environ.get('RELAY') == '1'   # force all audio through TURN
Q = '?relay=1' if RELAY else ''
CHROME = os.environ.get('CHROME', '/usr/bin/google-chrome')
SHOTS = os.environ.get('SHOTS', '/tmp/mv-shots')
os.makedirs(SHOTS, exist_ok=True)
ARGS = [
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
    '--use-file-for-fake-audio-capture=/tmp/voice.wav',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-features=WebRtcHideLocalIpsWithMdns',
]
PHONE = dict(viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=False)
ok = lambda m: print('  ✓', m)

def peak(page, expr, n=20, gap=0.06):
    best = -200.0
    for _ in range(n):
        best = max(best, page.evaluate(expr)); time.sleep(gap)
    return best

ASHA_LVL = "(() => { const S = window.__mv.S; const pid=[...S.peers.values()].find(p=>p.name==='Asha').pid; return S.mixer.level(pid); })()"
OUT_LVL = 'window.__mv.S.mixer.outputLevel()'

def status(p): return p.locator('#status').inner_text()

def wait_status(p, pattern, timeout=25000):
    expect(p.locator('#status')).to_have_text(re.compile(pattern), timeout=timeout)

def join(ctx, url, name, pin=None):
    p = ctx.new_page()
    p.on('console', lambda m: m.type == 'error' and print(f'   [{name} console] {m.text}'))
    p.goto(url)
    if pin: p.fill('#f-pin', pin)
    p.fill('#f-name', name)
    p.click('#btn-join')
    return p

with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=CHROME, args=ARGS)
    hctx = browser.new_context(viewport={'width': 1200, 'height': 900})
    host = hctx.new_page()
    host.on('console', lambda m: m.type == 'error' and print(f'   [host console] {m.text}'))
    host.goto(BASE + 'host.html' + Q)
    host.click('#btn-start')
    expect(host.locator('#v-live')).to_be_visible(timeout=20000)
    pin = host.locator('#pin').inner_text().replace(' ', '')
    link = host.evaluate('window.__mv.S.link').replace('join.html#', f'join.html{Q}#')
    assert re.fullmatch(r'\d{6}', pin), pin
    ok(f'host created session PIN {pin}')

    actx = browser.new_context(**PHONE)
    a = join(actx, link, 'Asha')
    wait_status(a, 'Ready')
    ok('Asha joined via QR link and audio link connected')

    bctx = browser.new_context(**PHONE)
    b = join(bctx, BASE + 'join.html' + Q, 'Bharat', pin=pin)
    wait_status(b, 'Ready')
    ok('Bharat joined with PIN only')

    expect(host.locator('#count')).to_have_text(re.compile(r'^2 /'), timeout=10000)
    expect(host.locator('li.peer .state').nth(1)).to_have_text(re.compile('Ready'), timeout=15000)
    ok('host sees 2 connected phones')
    if RELAY:
        expect(host.locator('li.peer .state').first).to_have_text(re.compile('via internet'), timeout=10000)
        ok('audio is relayed through TURN (relay-only mode)')

    # Talk: Asha holds the button
    a.locator('#talk').hover(); a.mouse.down()
    wait_status(a, 'You are live', 8000)
    time.sleep(2.0)
    lvl = peak(host, ASHA_LVL)
    out = peak(host, OUT_LVL)
    assert lvl > -45, f'Asha level too low: {lvl}'
    assert out > -50, f'output level too low: {out}'
    ok(f'Asha voice reaches host mixer ({lvl:.1f} dBFS) and output ({out:.1f} dBFS)')
    a.screenshot(path=f'{SHOTS}/join-live.png')
    host.screenshot(path=f'{SHOTS}/host-live.png', full_page=True)

    # Floor control: limit to 1 live mic, Bharat must queue
    host.click('#ms-minus')
    expect(host.locator('#max-speakers')).to_have_text('1')
    b.locator('#talk').hover(); b.mouse.down()
    wait_status(b, 'Waiting for a free mic', 8000)
    b.screenshot(path=f'{SHOTS}/join-waiting.png')
    ok('Bharat queued while 1 mic is live')
    a.mouse.up()
    wait_status(a, '^Ready', 8000)
    wait_status(b, 'You are live', 8000)
    ok('Asha released, Bharat promoted automatically')

    # Ungated audio check: Asha's gate is closed now
    time.sleep(0.6)
    lvlA = host.evaluate("(() => { const S = window.__mv.S; const pid=[...S.peers.values()].find(p=>p.name==='Asha').pid; return S.speakers.includes(pid); })()")
    assert lvlA is False
    ok('Asha is no longer in the live set')

    # Host mutes Bharat
    host.locator('li.peer', has_text='Bharat').locator('.mic').click()
    wait_status(b, '^Ready', 8000)
    b.mouse.up()
    time.sleep(1.0)
    quiet = peak(host, OUT_LVL)
    assert quiet < -60, f'output should be silent with no live mics: {quiet}'
    ok(f'host muted Bharat; speaker silent with no live mics ({quiet:.0f} dBFS)')

    # Host gives the mic directly to Asha
    host.locator('li.peer', has_text='Asha').locator('.mic').click()
    wait_status(a, 'You are live', 8000)
    host.locator('li.peer', has_text='Asha').locator('.mic').click()
    wait_status(a, '^Ready', 8000)
    ok('host can give and take the mic')

    # Lock mics
    host.click('.switch:has(#lock)')
    wait_status(a, 'Mics locked', 8000)
    host.click('.switch:has(#lock)')
    wait_status(a, '^Ready', 8000)
    ok('lock / unlock mics')

    # Tap mode
    host.click('label[for=mode-toggle]')
    expect(a.locator('#talk-label')).to_have_text('Tap to talk', timeout=8000)
    a.click('#talk'); wait_status(a, 'You are live', 8000)
    a.click('#talk'); wait_status(a, '^Ready', 8000)
    host.click('label[for=mode-ptt]')
    expect(a.locator('#talk-label')).to_have_text('Hold to talk', timeout=8000)
    ok('tap-on/off mode works and switches back')

    # Feedback guard
    pre = host.evaluate('window.__mv.S.mixer.activeNotches()')
    assert pre == [], f'voice was mistaken for feedback: {pre}'
    ok('no false feedback detections from speech')
    host.bring_to_front()
    host.evaluate('() => { window.__stopTone = window.__mv.S.mixer.injectTone(2200, 0.3); }')
    expect(host.locator('#notch-info')).to_have_text(re.compile('Tamed'), timeout=15000)
    notches = host.evaluate('window.__mv.S.mixer.activeNotches()')
    host.evaluate('window.__stopTone()')
    assert any(abs(f - 2200) < 30 for f in notches), notches
    ok(f'feedback guard placed a notch at {notches} Hz')
    host.click('#btn-reset-notch')

    # Impostor protection: a link with a wrong host key must not get in
    cctx = browser.new_context(**PHONE)
    c = join(cctx, re.sub(r'k=[^&]+', 'k=AAAAAAAAAAAAAAAAAAAAAA', link), 'Mallory')
    time.sleep(6)
    assert 'Ready' not in status(c), status(c)
    ok('a link with the wrong host key is never trusted')
    cctx.close()

    # Host reload -> resume session
    host.reload()
    host.click('#btn-resume')
    expect(host.locator('#v-live')).to_be_visible(timeout=20000)
    assert host.locator('#pin').inner_text().replace(' ', '') == pin
    wait_status(a, '^Ready', 30000)
    wait_status(b, '^Ready', 30000)
    a.locator('#talk').hover(); a.mouse.down()
    wait_status(a, 'You are live', 8000)
    time.sleep(1.5)
    out = peak(host, OUT_LVL)
    a.mouse.up()
    assert out > -50, out
    ok('host reloaded, resumed the same PIN, phones reconnected and audio flows')

    # Participant reload -> rejoins as same phone
    a.reload(); a.fill('#f-name', 'Asha'); a.click('#btn-join')
    wait_status(a, '^Ready', 30000)
    time.sleep(1)
    expect(host.locator('#count')).to_have_text(re.compile(r'^2 /'), timeout=10000)
    ok('participant reload rejoins without duplicating')

    # Remove + end
    host.once('dialog', lambda d: d.accept())
    host.locator('li.peer', has_text='Asha').locator('.rm').click()
    expect(a.locator('#msg-title')).to_have_text('You were removed', timeout=10000)
    ok('host removed Asha')
    host.once('dialog', lambda d: d.accept())
    host.click('#btn-end')
    expect(b.locator('#msg-title')).to_have_text('Session ended', timeout=10000)
    expect(host.locator('#v-ended')).to_be_visible()
    ok('host ended session; Bharat notified')

    # Visual snapshots of entry screens
    s = browser.new_context(**PHONE).new_page()
    s.goto(BASE); s.screenshot(path=f'{SHOTS}/home.png', full_page=True)
    s.goto(BASE + 'host.html'); s.screenshot(path=f'{SHOTS}/host-start.png')
    s.goto(BASE + 'join.html#p=123456'); s.screenshot(path=f'{SHOTS}/join-form.png')
    browser.close()
    print('ALL E2E CHECKS PASSED')

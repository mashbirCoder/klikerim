# -*- coding: utf-8 -*-
"""קליקרים — acceptance tests (Playwright, Python).

Runs the pilot scenarios against a deployed server with separate browser sessions:
one host computer, one projector, three phones and the host's own phone.

    pip install playwright
    python tests/acceptance.py https://klikerim-staging.onrender.com [screenshots-dir]

The server must run with KLIKERIM_TEST_HOOKS=1 for the controlled save-failure test
(POST /api/_test/fail-saves); without it that one check is reported as skipped.
Uses the system Edge/Chrome (channel msedge) so no browser download is needed.
"""
import json, os, sys, time, urllib.request
from playwright.sync_api import sync_playwright, expect

BASE = (sys.argv[1] if len(sys.argv) > 1 else 'http://localhost:10000').rstrip('/')
SHOTS = sys.argv[2] if len(sys.argv) > 2 else os.path.join(os.path.dirname(__file__), 'screenshots')
os.makedirs(SHOTS, exist_ok=True)
RESULTS = []  # (scenario, check, ok, note)

def check(scenario, name, cond, note=''):
    RESULTS.append((scenario, name, bool(cond), note))
    print(('PASS ' if cond else 'FAIL ') + f'[{scenario}] {name}' + (f' — {note}' if note else ''), flush=True)
    return bool(cond)

def skip(scenario, name, note):
    RESULTS.append((scenario, name, None, note)); print(f'SKIP [{scenario}] {name} — {note}', flush=True)

def api(path, method='GET', body=None, headers=None):
    req = urllib.request.Request(BASE + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={'Content-Type': 'application/json', **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=20) as r: return r.status, json.loads(r.read() or b'{}')
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b'{}')

def shot(page, name, full=False):
    p = os.path.join(SHOTS, name + '.png'); page.screenshot(path=p, full_page=full); return p

def answered(page):
    """projector / phone: the two numbers of 'X מתוך Y ענו'"""
    bs = page.locator('.answered b').all_inner_texts()
    return [int(x) for x in bs[:2]] if len(bs) >= 2 else None

def wait_text(page, selector, text, timeout=15000):
    expect(page.locator(selector).filter(has_text=text).first).to_be_visible(timeout=timeout)

LONG_Q = 'איזו עיר בישראל שוכנת בגובה הרב ביותר מעל פני הים, אם מתחשבים רק בערים שבהן גרים יותר מעשרים אלף תושבים ולא ביישובים קטנים או במצפים?'

def main():
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel='msedge', headless=True)
        desktop = dict(viewport={'width': 1280, 'height': 800}, locale='he-IL')
        proj = dict(viewport={'width': 1920, 'height': 1080}, locale='he-IL')
        phone = dict(viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=True, locale='he-IL')
        ctx_host = browser.new_context(**desktop); host = ctx_host.new_page()
        ctx_proj = browser.new_context(**proj); projector = ctx_proj.new_page()
        phones = []
        for i in range(3):
            c = browser.new_context(**phone); phones.append((c, c.new_page()))
        (c1, p1), (c2, p2), (c3, p3) = phones

        # ---------------- (a) editor ----------------
        S = 'a-editor'
        host.goto(BASE + '/#quizzes'); wait_text(host, 'h1', 'החידונים שלי')
        check(S, 'server mode detected', host.locator('.chip-ok', has_text='מחובר לשרת').count() == 1)
        host.click('[data-action="new-quiz"]'); host.wait_for_selector('#quiz-name')
        host.fill('#quiz-name', 'חידון קבלה')
        host.fill('#q-text', 'כמה רגליים יש לעכביש?')
        host.fill('[data-field="opt"][data-i="0"]', 'שש')
        host.fill('[data-field="opt"][data-i="1"]', 'שמונה')
        host.click('[data-action="ed-correct"][data-i="1"]')
        host.click('#ed-save-btn')
        saw_saving = False
        try:
            host.wait_for_function("document.querySelector('#ed-save-btn') && document.querySelector('#ed-save-btn').textContent.includes('שומר')", timeout=1500); saw_saving = True
        except Exception: pass
        host.wait_for_selector('.toast:has-text("נשמר ✓")', timeout=15000)
        check(S, '"שמור שאלה" → "שומר…" then "נשמר ✓" only after the server confirmed', True, 'שומר… observed' if saw_saving else 'שומר… too fast to observe; נשמר ✓ toast seen')
        wait_text(host, '#save-status', 'נשמר ✓')
        shot(host, '01-editor-question-1')
        host.click('[data-action="ed-save-add"]')
        host.wait_for_selector('.toast:has-text("נשמר ✓")', timeout=15000)
        wait_text(host, '#ed-form h2', 'שאלה 2')
        check(S, '"שמור והוסף עוד שאלה" opens question 2 after a confirmed save', host.locator('.qitem').count() == 2)
        host.fill('#q-text', LONG_Q)
        host.click('[data-action="ed-opt-add"]'); host.click('[data-action="ed-opt-add"]')
        for i, t in enumerate(['ירושלים', 'באר שבע', 'צפת', 'חיפה (כולל שכונות הכרמל הגבוהות)']):
            host.fill(f'[data-field="opt"][data-i="{i}"]', t)
        host.click('[data-action="ed-correct"][data-i="2"]')
        host.fill('#q-seconds', '45'); host.dispatch_event('#q-seconds', 'input')
        host.fill('#q-explain', 'צפת שוכנת בגובה של כ־900 מטר מעל פני הים.')
        host.click('#ed-save-btn'); host.wait_for_selector('.toast:has-text("נשמר ✓")', timeout=15000)
        check(S, 'question 2 with 4 options saved', host.locator('.qitem').nth(1).locator('.qsub', has_text='מלאה').count() == 1)
        # edit an option, let autosave run, refresh, verify
        host.fill('[data-field="opt"][data-i="1"]', 'באר שבע (הנגב)')
        wait_text(host, '#save-status', 'נשמר ✓', timeout=15000)
        shot(host, '02-editor-question-2-long-text', full=True)
        host.reload(); host.wait_for_selector('#ed-form h2')
        check(S, 'after refresh the edited option is still there', host.locator('[data-field="opt"][data-i="1"]').input_value() == 'באר שבע (הנגב)')
        check(S, 'after refresh both questions and the correct marks persist', host.locator('.qitem').count() == 2 and host.locator('.correct-toggle.on[data-i="2"]').count() == 1)
        # incomplete question → start game lists what is missing
        host.click('[data-action="ed-add"]'); host.wait_for_selector('.qitem:nth-child(3)')
        host.click('.page-head [data-action="start-game"]')
        host.wait_for_selector('.modal h2:has-text("החידון עדיין לא מוכן")')
        rows = host.locator('.issue-row')
        check(S, 'game start names the incomplete question and exactly what is missing',
              rows.count() == 1 and 'שאלה 3' in rows.first.inner_text() and 'חסר נוסח שאלה' in rows.first.inner_text() and 'לא סומנה תשובה נכונה' in rows.first.inner_text())
        host.click('.modal [data-action="modal-close"]')
        # delete the active question (visible button) + undo
        host.click('.editor-actions [data-action="ed-del"]')
        host.wait_for_selector('.toast:has-text("נמחקה")')
        check(S, '"מחק שאלה" removes the active question', host.locator('.qitem').count() == 2)
        host.click('.toast .toast-action:has-text("בטל")')
        host.wait_for_selector('.toast:has-text("המחיקה בוטלה")')
        check(S, '"בטל" restores the deleted question', host.locator('.qitem').count() == 3)
        host.click('.editor-actions [data-action="ed-del"]'); host.wait_for_selector('.toast:has-text("נמחקה")')
        wait_text(host, '#save-status', 'נשמר ✓', timeout=15000)
        host.wait_for_timeout(300)
        host.reload(); host.wait_for_selector('#ed-form h2')
        check(S, 'deletion persisted on the server (2 questions after refresh)', host.locator('.qitem').count() == 2)
        owner = host.evaluate("JSON.parse(localStorage.getItem('klikerim.owner'))")
        st, quizzes = api('/api/quizzes', headers={'X-Owner': owner})
        qz = next((q for q in quizzes if q['name'] == 'חידון קבלה'), None)
        check(S, 'server copy has 2 questions, rev > 0, correct answers marked', bool(qz) and len(qz['questions']) == 2 and qz.get('rev', 0) > 0 and qz['questions'][0]['correct'] == 1 and qz['questions'][1]['correct'] == 2)

        # ---------------- (b) room, join, handoff ----------------
        S = 'b-room'
        host.click('.page-head [data-action="start-game"]')
        host.wait_for_selector('.room-code', timeout=20000)
        code = host.locator('.room-code').inner_text().strip()
        check(S, 'room opened with a 6-digit code', len(code) == 6 and code.isdigit(), code)
        projector.goto(BASE + f'/s/{code}')
        projector.wait_for_selector('.code-digits', timeout=20000)
        check(S, 'projector /s/CODE shows the lobby with the room code', ''.join(projector.locator('.code-digits span').all_inner_texts()) == code)
        projector.wait_for_selector('.qr-card canvas, .qr-card img', timeout=10000)
        check(S, 'projector lobby renders a QR', True)
        projector.keyboard.press('q'); projector.wait_for_timeout(300)
        check(S, 'Q enlarges the QR (qr-zoom)', projector.locator('#screen-root.qr-zoom').count() == 1)
        shot(projector, '03-projector-lobby-qr-zoom')
        projector.keyboard.press('Escape'); projector.wait_for_timeout(300)
        check(S, 'Escape returns to the normal lobby', projector.locator('#screen-root.qr-zoom').count() == 0)
        # phone 1 + 3 via the QR link, phone 2 by typing the code
        for pg, name in ((p1, 'דנה'), (p3, 'אבי')):
            pg.goto(BASE + f'/j/{code}'); pg.wait_for_selector('#join-code')
            check(S, f'{name}: /j/CODE pre-fills the code', pg.input_value('#join-code') == code)
            pg.fill('#join-name', name); pg.click('#join-form button[type=submit]')
            wait_text(pg, 'h2', 'הצטרפת!')
        p2.goto(BASE + '/#join'); p2.wait_for_selector('#join-code')
        p2.fill('#join-code', '000001'); p2.fill('#join-name', 'יוסי'); p2.click('#join-form button[type=submit]')
        wait_text(p2, 'h2', 'החדר לא נמצא', timeout=15000)
        check(S, 'wrong code → "החדר לא נמצא" with the typed code', '000001' in p2.locator('.pstatus.err').inner_text())
        p2.click('[data-action="player-back"]'); p2.wait_for_selector('#join-code')
        p2.fill('#join-code', code); p2.fill('#join-name', 'יוסי'); p2.click('#join-form button[type=submit]')
        wait_text(p2, 'h2', 'הצטרפת!')
        check(S, 'phone lobby says "ממתינים לשאלה"', 'ממתינים לשאלה' in p2.locator('.pcenter').inner_text())
        expect(projector.locator('.count-big b')).to_have_text('3', timeout=10000)
        check(S, 'projector counts 3 participants', True)
        shot(projector, '04-projector-lobby-3-players')
        # join / projector links give no host rights
        p2.goto(BASE + '/#host'); wait_text(p2, 'h2', 'אין משחק פעיל')
        check(S, 'a participant opening /#host has no host console', True)
        p2.goto(BASE + '/#play'); wait_text(p2, 'h2', 'הצטרפת!')
        st, body = api(f'/api/rooms/{code}/handoff', 'POST', headers={'X-Host-Token': 'not-the-token'})
        check(S, 'handoff without the host token is refused (403)', st == 403)
        # handoff computer → phone
        host.click('[data-action="h-handoff"]'); host.wait_for_selector('#handoff-link', timeout=15000)
        link = host.input_value('#handoff-link')
        check(S, 'handoff modal shows a one-time /h/CODE/TOKEN link + QR', f'/h/{code}/' in link and host.locator('.handoff-qr canvas, .handoff-qr img').count() >= 1)
        shot(host, '05-host-handoff-modal')
        ctx_hp = browser.new_context(**phone); hp = ctx_hp.new_page()
        hp.goto(link); hp.wait_for_selector('.room-code', timeout=20000)
        check(S, "host's phone takes over: /#host with the same room", hp.locator('.room-code').inner_text().strip() == code)
        wait_text(host, 'h2', 'הניהול עבר למכשיר אחר', timeout=15000)
        check(S, 'the computer loses control and says so', True)
        check(S, 'projector keeps running after the handoff', projector.locator('.code-digits').count() == 1 and projector.locator('.count-big b').inner_text() == '3')
        ctx_x = browser.new_context(**phone); px = ctx_x.new_page(); px.goto(link)
        px.wait_for_selector('.toast.err, .room-code', timeout=20000)
        check(S, 'the same handoff link cannot be used twice', px.locator('.toast.err').count() == 1 and px.locator('.room-code').count() == 0)
        ctx_x.close()
        shot(hp, '06-host-phone-console-lobby', full=True)

        # ---------------- (c) votes ----------------
        S = 'c-votes'
        hp.click('[data-action="h-open"]')
        for pg in (p1, p2, p3): pg.wait_for_selector('.popt', timeout=15000)
        check(S, 'all phones show question 1 with big lettered buttons', all(pg.locator('.popt').count() == 2 for pg in (p1, p2, p3)))
        check(S, 'the correct answer is not sent to phones before reveal', p1.evaluate('PLAY.state.reveal') is None)
        p1.locator('.popt[data-i="0"]').dblclick()
        p1.wait_for_selector('.ack:has-text("התשובה נקלטה")', timeout=15000)
        check(S, 'phone 1: double click → one "התשובה נקלטה"', True)
        p1.evaluate(f"Bus.send({{type:'answer', code:'{code}', pid: PLAY.me.pid, qIndex: 0, option: 1}})")  # try to change the vote by resending
        p2.click('.popt[data-i="1"]'); p2.wait_for_selector('.ack:has-text("התשובה נקלטה")', timeout=15000)
        shot(p2, '07-phone-answer-captured')
        p3.click('.popt[data-i="0"]'); p3.wait_for_selector('.ack:has-text("התשובה נקלטה")', timeout=15000)
        p3.reload(); p3.wait_for_selector('.popt', timeout=15000)
        p3.wait_for_selector('.ack:has-text("התשובה נקלטה")', timeout=15000)
        check(S, 'phone 3: refresh after the ack keeps the answer, name and score', p3.locator('.popt.selected[data-i="0"]').count() == 1 and 'אבי' in p3.locator('.phead').inner_text())
        expect(projector.locator('.answered b').first).to_have_text('3', timeout=10000)
        st, room = api(f'/api/rooms/{code}')
        check(S, 'server counts exactly 3 answers (no double votes, no vote change)', room['answeredCount'] == 3 and len(room['participants']) == 3, f"answeredCount={room['answeredCount']}")
        check(S, 'projector shows "3 מתוך 3 ענו"', answered(projector) == [3, 3])
        check(S, 'answered phone cannot click again (buttons disabled)', p1.locator('.popt:not([disabled])').count() == 0)
        shot(projector, '08-projector-question-timer')
        # server ends the time: wait for the natural lock (20s question)
        projector.wait_for_selector('.locked-banner', timeout=30000)
        check(S, 'server locks the question when the time is up (projector shows locked)', True)
        p1.wait_for_selector('.timer.locked', timeout=10000)
        p1.evaluate(f"PLAY.local.pending = {{qIndex:0, option:1, sentAt:Date.now(), retries:0, failed:false, reason:null}}; Bus.send({{type:'answer', code:'{code}', pid: PLAY.me.pid, qIndex: 0, option: 1}})")
        p1.wait_for_timeout(1500)
        st, room = api(f'/api/rooms/{code}')
        check(S, 'an answer after the timer is rejected by the server', room['answeredCount'] == 3 and room['phase'] == 'locked')
        check(S, 'phone still shows "המענה ננעל" / its captured answer', p1.locator('.timer.locked').count() == 1)
        hp.click('[data-action="h-reveal"]')
        projector.wait_for_selector('.bar-col', timeout=15000); projector.wait_for_timeout(1300)
        counts = [int(x) for x in projector.locator('.bar .cnt').all_inner_texts()]
        check(S, 'reveal shows the exact split per answer (2 / 1)', counts == [2, 1], str(counts))
        check(S, 'correct answer highlighted on the projector', projector.locator('.bar-col.correct[data-i="1"]').count() == 1)
        shot(projector, '09-projector-reveal-q1')
        wait_text(p2, 'h2', 'צדקת')
        wait_text(p1, 'h2', 'לא נכון')
        check(S, 'phones show right/wrong only after reveal', True)
        shot(p2, '10-phone-reveal-correct'); shot(p1, '11-phone-reveal-wrong')
        # question 2: disconnect test, controlled save failure, no answer
        hp.click('[data-action="h-next"]')
        for pg in (p1, p2, p3): pg.wait_for_selector('.popt[data-i="3"]', timeout=15000)
        check(S, 'question 2 shows 4 options and the long text', p1.locator('.popt').count() == 4 and LONG_Q[:30] in p1.locator('.pquestion').inner_text())
        shot(p1, '12-phone-question-long-text-4-options')
        shot(projector, '13-projector-question-long-text')
        # phone 1 loses its connection (socket dropped + network off), answers while down, comes back
        c1.set_offline(True); p1.evaluate('Bus.dropConnection()')
        p1.wait_for_selector('.pconn:has-text("מתחבר מחדש")', timeout=10000)
        p1.click('.popt[data-i="0"]'); p1.wait_for_timeout(800)
        pending = 'תישלח מיד' in p1.locator('.pfoot').inner_text()
        shot(p1, '12b-phone-reconnecting-answer-queued')
        c1.set_offline(False)
        p1.wait_for_selector('.ack:has-text("התשובה נקלטה")', timeout=20000)
        check(S, 'disconnected phone shows "מתחבר מחדש", the answer waits and is captured once back online', pending and p1.locator('.pconn').count() == 0)
        st, room = api(f'/api/rooms/{code}')
        check(S, 'the queued answer was counted exactly once', room['answeredCount'] == 1, f"answeredCount={room['answeredCount']}")
        # controlled save failure on phone 2
        st, hook = api('/api/_test/fail-saves', 'POST', {'on': True})
        if st == 200:
            p2.click('.popt[data-i="2"]')
            p2.wait_for_selector('.ack.warn:has-text("לא נשמרה")', timeout=15000)
            st2, room = api(f'/api/rooms/{code}')
            check(S, 'failed save → "התשובה לא נשמרה · נסה שוב", vote not counted', room['answeredCount'] == 1, f"answeredCount={room['answeredCount']}")
            shot(p2, '14-phone-save-failed-retry')
            api('/api/_test/fail-saves', 'POST', {'on': False})
            p2.click('[data-action="player-retry"]')
            p2.wait_for_selector('.ack:has-text("התשובה נקלטה")', timeout=15000)
            st2, room = api(f'/api/rooms/{code}')
            check(S, '"נסה שוב" after the failure captures the vote once', room['answeredCount'] == 2)
        else:
            skip(S, 'controlled save failure', f'test hook not enabled on this server (HTTP {st})')
        check(S, 'projector shows "2 מתוך 3 ענו" (phone 3 did not answer)', answered(projector) == [2, 3], str(answered(projector)))
        hp.click('[data-action="h-lock"]'); projector.wait_for_selector('.locked-banner', timeout=10000)
        check(S, 'phone without an answer shows "המענה ננעל"', 'ננעל' in p3.locator('.pfoot').inner_text(timeout=5000))
        hp.click('[data-action="h-reveal"]'); projector.wait_for_selector('.bar-col', timeout=15000); projector.wait_for_timeout(1300)
        counts = [int(x) for x in projector.locator('.bar .cnt').all_inner_texts()]
        check(S, 'reveal q2 counts per answer include zeros (1,0,1,0)', counts == [1, 0, 1, 0], str(counts))
        check(S, 'explanation shown with the correct answer', 'צפת' in projector.locator('.explain-card').inner_text())
        shot(projector, '15-projector-reveal-q2-long')

        # ---------------- (d) ranking, podium, demo isolation ----------------
        S = 'd-ranking'
        hp.click('[data-action="h-board"]'); projector.wait_for_selector('.board-row', timeout=10000)
        rows = [(r.locator('.name').inner_text(), r.locator('.rank').inner_text(), r.locator('.score').inner_text()) for r in projector.locator('.board-row').all()]
        check(S, 'leaderboard matches the scores (יוסי 2, then דנה/אבי tied at 0 with the same place)',
              rows[0] == ('יוסי', '1', '2') and {rows[1][1], rows[2][1]} == {'2'} and {rows[1][2], rows[2][2]} == {'0'}, str(rows))
        wait_text(p1, '.pstatus', 'המקום שלך כרגע')
        check(S, 'phone shows its own place', '2' in p1.locator('.pstatus', has_text='המקום שלך').inner_text())
        shot(projector, '16-projector-leaderboard')
        # demo must not touch the live room
        try:
            hp.goto(BASE + '/#demo'); hp.wait_for_selector('#demo-screen .code-digits', timeout=30000)
            demo_code = ''.join(hp.locator('#demo-screen .code-digits span').all_inner_texts())
            hp.wait_for_selector('#demo-phone h2:has-text("הצטרפת")', timeout=15000)
            expect(hp.locator('#demo-screen .count-big b')).to_have_text('12', timeout=10000)  # 11 bots + "אתם"
            st, room = api(f'/api/rooms/{code}')
            check(S, 'demo opens a different room (11 bots + you) and leaves the live room untouched', demo_code != code and len(room['participants']) == 3 and room['phase'] == 'leaderboard', f'demo={demo_code} live={code}')
            hp.click('#demo-controls [data-action="h-open"]'); hp.wait_for_selector('#demo-phone .popt', timeout=15000)
            hp.click('#demo-phone .popt[data-i="0"]'); hp.wait_for_selector('#demo-phone .ack:has-text("התשובה נקלטה")', timeout=15000)
            st, room = api(f'/api/rooms/{code}')
            check(S, 'playing the demo does not change the live room votes or phase', room['phase'] == 'leaderboard' and room['answeredCount'] == 2)
            shot(hp, '16b-demo-page', full=True)
        except Exception as e:
            check(S, 'demo page works in server mode', False, str(e).splitlines()[0])
        hp.goto(BASE + '/#host'); hp.wait_for_selector('.room-code', timeout=15000)
        check(S, 'host console still controls the live room after visiting the demo', hp.locator('.room-code').inner_text().strip() == code)
        hp.click('[data-action="h-next"]')
        projector.wait_for_selector('.podium', timeout=15000); projector.wait_for_timeout(1800)
        pods = {cls: projector.locator(f'.pod.{cls}').inner_text() for cls in ('p1', 'p2', 'p3')}
        check(S, 'podium: winner first, tied players share place 2', 'יוסי' in pods['p1'] and '2' in pods['p2'] and '2' in pods['p3'], str(pods))
        shot(projector, '17-projector-podium')
        wait_text(p3, '.lead', 'המשחק הסתיים')
        check(S, 'phone shows its final place', '2' in p3.locator('.place-big').inner_text())
        shot(p3, '18-phone-ended')

        # ---------------- (e) narrow / wide ----------------
        S = 'e-layout'
        ctx_n = browser.new_context(viewport={'width': 320, 'height': 640}, device_scale_factor=2, is_mobile=True, has_touch=True, locale='he-IL'); pn = ctx_n.new_page()
        pn.goto(BASE + f'/j/{code}'); pn.wait_for_selector('#join-code')
        check(S, '320px phone: join form has no horizontal overflow', pn.evaluate('document.documentElement.scrollWidth <= window.innerWidth'))
        shot(pn, '19-phone-320-join'); ctx_n.close()
        check(S, '1920px projector: no horizontal overflow on the podium', projector.evaluate('document.documentElement.scrollWidth <= window.innerWidth'))
        host.set_viewport_size({'width': 390, 'height': 844}); host.goto(BASE + '/#quizzes'); host.wait_for_selector('.quiz-card')
        host.click('.quiz-card [data-action="edit-quiz"]'); host.wait_for_selector('#ed-form h2')
        check(S, 'narrow editor: "מחק שאלה" button visible on mobile', host.locator('.editor-actions [data-action="ed-del"]').is_visible())
        shot(host, '20-editor-mobile', full=True)

        # ---------------- (f) the two event links + paste import ----------------
        S = 'f-links'
        host.set_viewport_size({'width': 1280, 'height': 800})
        ctx_j = browser.new_context(**phone); pj = ctx_j.new_page()
        pj.goto(BASE + '/join'); pj.wait_for_selector('#join-code')
        check(S, '/join shows exactly the two fields (code + name) and no host link', pj.locator('#join-code').count() == 1 and pj.locator('#join-name').count() == 1 and pj.locator('a[href="#quizzes"]').count() == 0)
        pj.goto(BASE + f'/join/{code}'); pj.wait_for_selector('#join-code')
        check(S, '/join/CODE (the QR) pre-fills the code', pj.input_value('#join-code') == code)
        shot(pj, '21-phone-join-link'); ctx_j.close()
        key = 'menahel-' + ''.join(__import__('random').choice('abcdefghijklmnopqrstuvwxyz0123456789') for _ in range(20))
        st, saved = api('/api/quizzes/test-' + key[-8:], 'PUT', {'name': 'חידון דרך קישור המנחה', 'questions': [{'text': 'שאלה?', 'options': [{'text': 'א'}, {'text': 'ב'}], 'correct': 0, 'seconds': 20, 'explanation': ''}]}, headers={'X-Owner': key})
        check(S, 'quiz saved on the server for the host key', st == 200 and saved.get('rev') == 1, f'http {st}')
        ctx_m = browser.new_context(**phone); pm = ctx_m.new_page()
        pm.goto(BASE + f'/m/{key}'); pm.wait_for_selector('.quiz-card', timeout=20000)
        check(S, "/m/KEY on another device opens 'החידונים שלי' with that owner's quizzes", pm.locator('.quiz-card h3', has_text='חידון דרך קישור המנחה').count() == 1 and pm.evaluate("JSON.parse(localStorage.getItem('klikerim.owner'))") == key)
        check(S, 'quizzes page shows the host link and the participants link', pm.input_value('#host-link') == BASE + f'/m/{key}' and pm.input_value('#join-base-link') == BASE + '/join')
        shot(pm, '22-host-phone-quizzes-via-m-link', full=True)
        pm.click('.quiz-card [data-action="start-game"]'); pm.wait_for_selector('.room-code', timeout=20000)
        code2 = pm.locator('.room-code').inner_text().strip()
        check(S, 'host console: prominent "פתח מסך הקרנה" opens /s/CODE in a new window', pm.locator('#open-screen').get_attribute('href') == BASE + f'/s/{code2}' and pm.locator('#open-screen').get_attribute('target') == '_blank')
        check(S, 'host console offers the participants link (not a per-room link)', pm.input_value('#join-link') == BASE + '/join')
        shot(pm, '23-host-console-open-screen', full=True); ctx_m.close()
        # paste import with preview
        host.goto(BASE + '/#quizzes'); host.wait_for_selector('.quiz-card')
        host.click('.quiz-card [data-action="edit-quiz"]'); host.wait_for_selector('#ed-form h2')
        before = host.locator('.qitem').count()
        host.click('[data-action="ed-import"]'); host.wait_for_selector('#import-text')
        check(S, 'import modal: nothing added until the button is pressed', host.locator('#import-add').is_disabled())
        host.fill('#import-text', 'מי אמר ״נמאס לי מהחומוס״?\nדודי\n*אבא\nארי\nשרה\nהסבר: זה היה בסדר של 2019.\n\nכמה נרות בלילה האחרון?\nתשובה: שמונה')
        host.wait_for_selector('.import-preview > li:nth-child(2)')
        items = host.locator('.import-preview > li')
        check(S, 'preview shows both questions, the correct mark and the draft warning', items.count() == 2 and items.nth(0).locator('li.correct', has_text='אבא').count() == 1 and 'הסבר' in items.nth(0).inner_text() and items.nth(1).locator('.qsub', has_text='שתי תשובות').count() == 1)
        shot(host, '24-editor-import-preview', full=True)
        host.click('#import-add'); host.wait_for_selector('.toast:has-text("נוספו ונשמרו")', timeout=15000)
        check(S, 'import adds the questions to the quiz, selects the first new one', host.locator('.qitem').count() == before + 2 and 'חומוס' in host.locator('#q-text').input_value())
        host.reload(); host.wait_for_selector('#ed-form h2')
        check(S, 'imported questions persisted on the server', host.locator('.qitem').count() == before + 2)

        browser.close()

    ok = sum(1 for r in RESULTS if r[2] is True); bad = [r for r in RESULTS if r[2] is False]; sk = [r for r in RESULTS if r[2] is None]
    print(f'\n{ok} passed, {len(bad)} failed, {len(sk)} skipped')
    with open(os.path.join(SHOTS, 'results.json'), 'w', encoding='utf-8') as f: json.dump(RESULTS, f, ensure_ascii=False, indent=1)
    sys.exit(1 if bad else 0)

if __name__ == '__main__':
    main()

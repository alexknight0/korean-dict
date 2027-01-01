"""Learning priority control (1..10) against a fake vocab API with the priority routes, and without them.
Never contacts the real API. Reuses the fake API and fake Firebase of tests/vocab.py.

Run from the repo root:
    ~/projects/ai-tool-venv/bin/python3 tests/priority.py
Serves the repo on http://127.0.0.1:8771/. Screenshots: ~/.tmp/priority/dict-*.png
"""

import functools
import http.server
import json
import os
import sys
import threading
from urllib.parse import unquote

from playwright.sync_api import sync_playwright

sys.path.insert(0, os.path.dirname(__file__))
import vocab as V  # noqa: E402  (the fake API and page setup)

PORT = 8771
SHOTS = os.path.expanduser("~/.tmp/priority")
FADE_MS = 700  # window.PRIORITY_FADE_MS in the page


class PrioApi(V.FakeApi):
    """The vocab fake plus the priority routes of the contract."""

    def __init__(self):
        super().__init__()
        self.has_prio = True  # False: an old API, every priority route answers 404
        self.defaults = {"사랑": 8, "가다": 5}  # GET /priority-default answers (else 5)
        self.chosen = {}  # lemma -> priority Alex chose (source "user")
        self.default_gets = []  # lemmas asked of GET /priority-default
        self.prio_puts = []  # (lemma, body) of PUT /words/<lemma>/priority
        self.prio_fail = False  # PUT priority answers 500
        self.prio_down = False  # PUT priority never reaches the API (offline)
        self.row_priority = True  # False: word rows carry no priority, so the page falls back to GET /priority-default

    def word_with_priority(self, lemma):
        w = dict(self.db[lemma])
        if self.has_prio and self.row_priority and w["status"] == "learning":
            w["priority"] = self.chosen.get(lemma, self.defaults.get(lemma, 5))
            w["priority_source"] = "user" if lemma in self.chosen else "auto"
        return w

    def handle(self, route):
        req = route.request
        path = req.url[len(V.API):]
        reply = lambda status, body: route.fulfill(status=status, headers=V.CORS, body=json.dumps(body), content_type="application/json")
        if req.method == "OPTIONS":
            return route.fulfill(status=204, headers=V.CORS)
        if path.startswith("/priority-default"):
            lemma = unquote(path.split("lemma=")[1].split("&")[0])
            self.default_gets.append(lemma)
            if not self.has_prio:
                return reply(404, {"error": "not found"})
            return reply(200, {"lemma": lemma, "priority": self.defaults.get(lemma, 5)})
        if req.method == "PUT" and path.split("?")[0].endswith("/priority"):
            body = json.loads(req.post_data)
            lemma = unquote(path.split("?")[0].split("/words/")[1].rsplit("/priority", 1)[0])
            self.prio_puts.append((lemma, body))
            if self.prio_down:
                return route.abort()
            if self.prio_fail:
                return reply(500, {"error": "x"})
            self.chosen[lemma] = body["priority"]
            return reply(200, {"lemma": lemma, "priority": body["priority"], "priority_source": "user"})
        if req.method == "GET" and path.startswith("/words/") and "effective=1" not in path:
            lemma = unquote(path.split("?")[0].split("/words/")[1])
            if lemma in self.db:
                return reply(200, {"lang": "ko", **self.word_with_priority(lemma)})  # the real API answers the row itself
        return super().handle(route)


def serve():
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass

    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), functools.partial(Quiet, directory="."))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return f"http://127.0.0.1:{PORT}/"


def new_page(browser, base, api, width=390, height=844):
    ctx, page = V.new_page(browser, base, api, True, ERRORS)
    page.set_viewport_size({"width": width, "height": height})
    page.add_init_script(f"window.PRIORITY_FADE_MS = {FADE_MS};")
    return ctx, page


ERRORS = []
ROW = "#entry .priority-row"
CHIP = lambda n: f"{ROW} .pr-chip[data-p='{n}']"
STATUS_PUTS = lambda api: [p for p in api.puts if "status" in p[1]]


def value(page):
    return page.inner_text(f"{ROW} .pr-val")


def main():
    os.makedirs(SHOTS, exist_ok=True)
    base = serve()
    with sync_playwright() as p:
        browser = p.chromium.launch()

        # 1. An entry page of a learning word shows "Priority N" (auto), adjustable later; the default came from the API.
        api = PrioApi()
        ctx, page = new_page(browser, base, api)
        page.goto(base + "#w=가다")
        page.wait_for_selector(ROW + ":not(.loading)")
        assert value(page) == "5" and page.locator(f"{ROW} .pr-auto").is_visible()
        assert page.get_attribute(CHIP(5), "aria-pressed") == "true"
        assert page.locator(f"{ROW} .pr-chip").count() == 10
        assert page.locator(f"{ROW} .pr-x").count() == 0  # the steady row has no dismiss and does not fade
        page.wait_for_timeout(FADE_MS * 2)
        assert "faded" not in page.get_attribute(ROW, "class")
        page.screenshot(path=f"{SHOTS}/dict-entry-learning-mobile.png")
        # Changing it sends the PUT and drops "auto".
        page.click(CHIP(9))
        page.wait_for_function("document.querySelector('#entry .priority-row .pr-val').textContent === '9'")
        assert api.prio_puts and api.prio_puts[-1][0] == "가다"
        body = api.prio_puts[-1][1]
        assert body["priority"] == 9 and body["source"] == "korean-dict" and isinstance(body["at"], int), body
        assert not page.locator(f"{ROW} .pr-auto").is_visible()
        # Reload: the stored (chosen) value comes back, not marked auto.
        page.reload()
        page.wait_for_selector(ROW + ":not(.loading)")
        assert value(page) == "9" and not page.locator(f"{ROW} .pr-auto").is_visible()
        ctx.close()
        print("1/7 entry page of a learning word: Priority N + auto, change sends PUT, chosen value kept")

        # 2. Marking a word learning: saved at once without a priority; the control appears with the default,
        #    fades by itself, stays reachable; ignoring it sends nothing.
        api = PrioApi()
        ctx, page = new_page(browser, base, api)
        page.goto(base + "#w=사랑")
        page.wait_for_selector("#entry .vocab-box button")
        assert page.locator(ROW).count() == 0  # unknown word: no control
        page.click(V.LEARN)
        page.wait_for_selector(ROW + ":not(.loading)")
        assert value(page) == "8" and page.locator(f"{ROW} .pr-auto").is_visible()
        sp = STATUS_PUTS(api)
        assert len(sp) == 1 and sp[0][1]["status"] == "learning" and "priority" not in sp[0][1], sp
        assert page.get_attribute(ROW, "data-mode") == "fresh"
        page.screenshot(path=f"{SHOTS}/dict-priority-control-mobile.png")
        page.wait_for_function("document.querySelector('#entry .priority-row')?.classList.contains('faded')", timeout=5000)
        assert page.locator(f"{ROW} .pr-label").is_visible()  # faded but reachable
        page.screenshot(path=f"{SHOTS}/dict-priority-faded-mobile.png")
        page.wait_for_timeout(300)
        assert api.prio_puts == [], api.prio_puts  # ignoring it cost nothing
        # Reachable: one tap opens it, one more picks a number.
        page.click(f"{ROW} .pr-label")
        page.click(CHIP(3))
        page.wait_for_function("document.querySelector('#entry .priority-row .pr-val').textContent === '3'")
        assert [(l, b["priority"]) for l, b in api.prio_puts] == [("사랑", 3)]
        assert api.chosen["사랑"] == 3
        # The status write was not repeated.
        assert len(STATUS_PUTS(api)) == 1
        # Dismiss on a fresh control: gone, nothing sent.
        api2 = PrioApi()
        api2.row_priority = False
        ctx2, page2 = new_page(browser, base, api2)
        page2.goto(base + "#w=사랑")
        page2.wait_for_selector("#entry .vocab-box button")
        page2.click(V.LEARN)
        page2.wait_for_selector(ROW + ":not(.loading)")
        assert api2.default_gets == ["사랑"] and page2.inner_text(f"{ROW} .pr-val") == "8"  # the default came from GET /priority-default
        page2.click(f"{ROW} .pr-x")
        assert page2.locator(ROW).count() == 0 and api2.prio_puts == []
        ctx2.close()
        ctx.close()
        print("2/7 mark learning: default shown, no priority in the status PUT, fades, reachable, dismiss/ignore sends nothing")

        # 3. A failed or offline PUT shows a short error and keeps the old value.
        for how in ("prio_fail", "prio_down"):
            api = PrioApi()
            ctx, page = new_page(browser, base, api)
            page.goto(base + "#w=가다")
            page.wait_for_selector(ROW + ":not(.loading)")
            setattr(api, how, True)
            page.click(CHIP(2))
            page.wait_for_selector("#save-banner:not([hidden])")
            assert "Couldn't save the priority" in page.inner_text("#save-banner")
            assert value(page) == "5" and page.get_attribute(CHIP(5), "aria-pressed") == "true"
            if how == "prio_fail":
                page.screenshot(path=f"{SHOTS}/dict-priority-error-mobile.png")
            setattr(api, how, False)  # and a later try works
            page.click(CHIP(2))
            page.wait_for_function("document.querySelector('#entry .priority-row .pr-val').textContent === '2'")
            ctx.close()
        print("3/7 failed (500) and offline PUT: banner, old value kept, retry works")

        # 4. An API without the priority routes: nothing new on the entry page, after marking learning, or in Add word.
        api = PrioApi()
        api.has_prio = False
        ctx, page = new_page(browser, base, api)
        page.goto(base + "#w=가다")
        page.wait_for_selector("#entry .vocab-box button")
        page.wait_for_timeout(500)
        assert page.locator(ROW).count() == 0
        page.goto(base + "#w=사랑")
        page.wait_for_selector("#entry .vocab-box button")
        page.click(V.LEARN)
        page.wait_for_function("document.querySelector('#entry .vocab-box [data-set=learning]')?.getAttribute('aria-pressed') === 'true'")
        page.wait_for_timeout(500)
        assert page.locator(ROW).count() == 0 and api.prio_puts == []
        assert len(STATUS_PUTS(api)) == 1
        n = len(api.default_gets)
        page.goto(base + "#w=가다")  # remembered for the session: no more asking
        page.wait_for_selector("#entry .vocab-box button")
        page.wait_for_timeout(300)
        assert len(api.default_gets) == n and page.locator(ROW).count() == 0
        ctx.close()
        print("4/7 404 on /priority-default: nothing shown, status flow unchanged")

        # 5. Add word / phrase: added as learning with the one action, then the same control with the default.
        api = PrioApi()
        api.defaults["자체 휴강"] = 4
        ctx, page = new_page(browser, base, api)
        page.goto(base + "#q=자체 휴강")
        page.wait_for_selector(".add-word .opt-add")
        page.click(".add-word .opt-add")
        page.wait_for_selector(".add-word .note-input")
        page.click(".add-word .note-form button")  # no meaning typed: no extra step needed
        page.wait_for_selector(".add-word .priority-row:not(.loading)")
        assert page.inner_text(".add-word .priority-row .pr-val") == "4"
        assert page.get_attribute(".add-word .priority-row", "data-mode") == "fresh"
        sp = STATUS_PUTS(api)
        assert len(sp) == 1 and sp[0][0] == "자체 휴강" and "priority" not in sp[0][1], sp
        page.click(".add-word .priority-row .pr-chip[data-p='10']")
        page.wait_for_function("document.querySelector('.add-word .priority-row .pr-val').textContent === '10'")
        assert api.prio_puts[-1][0] == "자체 휴강" and api.prio_puts[-1][1]["priority"] == 10
        page.screenshot(path=f"{SHOTS}/dict-add-word-priority-mobile.png")
        ctx.close()
        print("5/7 Add word / phrase: one action, then the control with the default; change sends PUT")

        # 6. Desktop width.
        api = PrioApi()
        ctx, page = new_page(browser, base, api, 1280, 900)
        page.goto(base + "#w=가다")
        page.wait_for_selector(ROW + ":not(.loading)")
        page.screenshot(path=f"{SHOTS}/dict-entry-learning-desktop.png")
        page.goto(base + "#w=사랑")
        page.wait_for_selector("#entry .vocab-box button")
        page.click(V.LEARN)
        page.wait_for_selector(ROW + ":not(.loading)")
        page.screenshot(path=f"{SHOTS}/dict-priority-control-desktop.png")
        ctx.close()
        print("6/7 desktop screenshots")

        # 7. Signed out: nothing, no priority requests.
        api = PrioApi()
        ctx, page = V.new_page(browser, base, api, False, ERRORS)
        page.goto(base + "#w=가다")
        page.wait_for_selector("#entry h1")
        page.wait_for_timeout(300)
        assert page.locator(ROW).count() == 0 and not api.default_gets and not api.auth
        ctx.close()
        print("7/7 signed out: nothing")

        # 8. A slow API: the row appears at once (loading, chips disabled), the toggle stays where it was,
        #    and opening the page again shows the number at once from this device's cache.
        api = PrioApi()
        ctx, page = new_page(browser, base, api)
        page.goto(base + "#w=사랑")
        page.wait_for_selector("#entry .vocab-box button")
        page.wait_for_timeout(500)
        seg = page.locator("#entry .vocab-box .seg").bounding_box()
        page.evaluate("""() => { const f = window.fetch; window.fetch = (u, ...a) => String(u).includes('vocab-api')
            ? new Promise((r) => setTimeout(r, 1500)).then(() => f(u, ...a)) : f(u, ...a); }""")
        page.click(V.LEARN)
        page.wait_for_selector(ROW + ".loading", timeout=200)
        assert page.locator(f"{ROW} .pr-spin").is_visible() and page.locator(f"{ROW} .pr-chip:disabled").count() == 10
        assert page.inner_text(f"{ROW} .pr-label").startswith("Learning Priority")
        seg2 = page.locator("#entry .vocab-box .seg").bounding_box()
        assert abs(seg2["y"] - seg["y"]) < 1 and abs(seg2["x"] - seg["x"]) < 1, (seg, seg2)
        page.screenshot(path=f"{SHOTS}/dict-priority-loading-mobile.png")
        page.wait_for_selector(ROW + ":not(.loading)", timeout=6000)
        assert value(page) == "8"
        seg3 = page.locator("#entry .vocab-box .seg").bounding_box()
        assert abs(seg3["y"] - seg["y"]) < 1, (seg, seg3)
        page.screenshot(path=f"{SHOTS}/dict-priority-ready-mobile.png")
        page.add_init_script("""(() => { const f = window.fetch; window.fetch = (u, ...a) => String(u).includes('vocab-api')
            ? new Promise((r) => setTimeout(r, 3000)).then(() => f(u, ...a)) : f(u, ...a); })()""")
        page.reload()
        page.wait_for_selector(ROW + ":not(.loading)", timeout=1500)  # long before the API answers
        assert value(page) == "8"
        ctx.close()
        print("8/8 slow API: row at once with a spinner, toggle stays put, reopen shows the cached number")
        browser.close()

    assert not ERRORS, ERRORS
    print("all priority tests passed")


if __name__ == "__main__":
    main()

"""Full history page, its button in the strip at the top, and the Clear-above-keyboard button.

Run from the repo root:
    ~/projects/ai-tool-venv/bin/python3 tests/history.py
Serves the repo on http://127.0.0.1:8770/.
"""

import functools
import http.server
import json
import threading

from playwright.sync_api import sync_playwright

PORT = 8770


def serve():
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass

    handler = functools.partial(Quiet, directory=".")
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return f"http://127.0.0.1:{PORT}/"


def main():
    base = serve()
    errors = []
    recent = [[f"w{i}", f"단어{i}", f"gloss {i}"] for i in range(120)]
    with sync_playwright() as p:
        browser = p.chromium.launch()
        ctx = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
        ctx.add_init_script(
            "if (!sessionStorage.seeded) { sessionStorage.seeded = 1;"
            f"localStorage.setItem('recent', {json.dumps(json.dumps(recent))});"
            "localStorage.setItem('korean-dict-settings', JSON.stringify({bottomBar: true})); }"
        )
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("console", lambda m: m.type == "error" and errors.append(m.text))

        # 1. Fresh open: the room at the top is kept (the settings button sits in it); no Full history button.
        page.goto(base)
        page.wait_for_selector("#results ul.results li")
        assert page.locator("#results ul.results li").count() == 50
        assert page.evaluate("document.body.classList.contains('keep-gap')")
        assert page.locator(".hist-chip, #chat-btn").count() == 0
        assert page.locator("#results h2 a[href='#history']").count() == 0
        top = page.locator("#results h2").bounding_box()["y"]
        assert top > 40, top  # list starts below the room kept for the bar
        page.screenshot(path="/tmp/korean-dict-history-home.png")
        print("1/4 fresh open: room at the top, no Full history button")

        # 2. The history page (by URL only now): 100 rows, then the rest; removing a row drops it everywhere.
        page.goto(base + "#history")
        page.wait_for_selector("#results ul.results li")
        assert page.locator("#results ul.results li").count() == 100
        page.click(".show-more")
        assert page.locator("#results ul.results li").count() == 120
        assert page.locator(".show-more").is_hidden()
        page.locator("#results ul.results li .remove-btn").first.click()
        assert page.locator("#results ul.results li").count() == 119
        assert len(json.loads(page.evaluate("localStorage.recent"))) == 119
        page.screenshot(path="/tmp/korean-dict-history.png")
        # The box searches the history.
        assert page.get_attribute("#q", "placeholder") == "Search history"
        page.fill("#q", "단어11")
        page.wait_for_function("document.querySelectorAll('#results ul.results li').length === 11")  # 단어11, 단어110..단어119
        assert page.evaluate("location.hash") == "#history"
        assert page.locator("#results .hw").all_inner_texts()[0] == "단어11"
        page.fill("#q", "zzzz")
        page.wait_for_selector("#results .hint")
        page.keyboard.press("Enter")
        page.goto(base + "#")
        page.wait_for_function("location.hash === '' || location.hash === '#'")
        assert page.get_attribute("#q", "placeholder") == "Search / Ask Gemini"
        assert page.input_value("#q") == ""
        page.go_back()
        page.wait_for_function("location.hash === '#history'")
        page.wait_for_selector("#results ul.results li")
        print("2/4 history page: paging, remove, filter")

        # 3. Back to recent; Clear empties recent and the full history.
        page.goto(base + "#")
        page.wait_for_function("document.querySelectorAll('#results ul.results li').length === 50")
        page.click("#results h2 button.link")
        page.wait_for_selector(".empty-recent")
        assert page.evaluate("localStorage.getItem('recent')") is None
        print("3/4 Clear removes the full history too")

        # 3c. No results: spellings with a similar letter are tried (ㅅ/ㅆ, 받침).
        page.goto(base + "#q=먹엇다")
        page.wait_for_selector("#results h2 >> text=Did you mean", timeout=15000)
        assert page.locator("#results h2").first.inner_text() == "Headwords" and page.locator("#results .hint").inner_text() == "No results."  # under its heading
        assert "먹다" in page.locator("#results .hw").all_inner_texts()
        # ...and it shows under the headwords even when there are headwords.
        page.goto(base + "#q=먹다다")
        page.wait_for_function("document.querySelector('.did-you-mean .hw')", timeout=30000)
        # A y- left out (ㅕ → ㅓ): 어름 for 여름.
        page.goto(base + "#q=어름")
        page.wait_for_function("[...document.querySelectorAll('.did-you-mean .hw')].some(n => n.textContent === '여름')", timeout=30000)
        # Two similar letters changed (ㅌ→ㄷ and ㄱ→ㅋ).
        page.goto(base + "#q=틀기다")
        page.wait_for_function("[...document.querySelectorAll('#results .hw')].some(n => n.textContent === '들키다')", timeout=30000)

        # 3d. A search that is exactly a headword goes into Recent without opening it: on Enter, on closing the
        #     keyboard, when the app is hidden, or after a while; a partial search (no exact match) does not.
        page.evaluate("localStorage.removeItem('recent')")
        rec = lambda: [r[0] for r in json.loads(page.evaluate("localStorage.getItem('recent') || '[]'"))]
        page.goto(base + "#")
        page.click("#q")
        page.keyboard.type("사과")
        page.wait_for_function("document.querySelector('#results').dataset.query === '사과'")
        page.wait_for_timeout(300)
        assert rec() == [], rec()  # still typing
        page.keyboard.press("Enter")
        page.wait_for_function("JSON.parse(localStorage.getItem('recent') || '[]').some(r => r[0] === '사과')")
        page.wait_for_timeout(1200)  # past the keyboard-recommit guard after Enter
        page.click("#q")
        page.fill("#q", "학교")
        page.wait_for_function("document.querySelector('#results').dataset.query === '학교'")
        page.evaluate("document.querySelector('#q').blur()")  # keyboard closed
        page.wait_for_function("JSON.parse(localStorage.getItem('recent') || '[]')[0]?.[0] === '학교'")
        page.click("#q")
        page.fill("#q", "바다")
        page.wait_for_function("document.querySelector('#results').dataset.query === '바다'")
        page.evaluate("Object.defineProperty(document, 'visibilityState', {value: 'hidden', configurable: true}); document.dispatchEvent(new Event('visibilitychange'))")
        page.wait_for_function("JSON.parse(localStorage.getItem('recent') || '[]')[0]?.[0] === '바다'")
        page.evaluate("Object.defineProperty(document, 'visibilityState', {value: 'visible', configurable: true})")
        page.fill("#q", "나무")
        page.wait_for_function("document.querySelector('#results').dataset.query === '나무'")
        page.wait_for_function("JSON.parse(localStorage.getItem('recent') || '[]')[0]?.[0] === '나무'", timeout=6000)  # stayed a while
        page.fill("#q", "먹었")  # no exact headword: not remembered
        page.wait_for_function("document.querySelector('#results').dataset.query === '먹었'")
        page.keyboard.press("Enter")
        page.wait_for_timeout(500)
        assert "먹었" not in rec(), rec()
        print("3d Recent: exact headword searches are remembered without opening them")

        # 3e. The keyboard's dismiss on Android can step back in history: while typing, that keeps the text.
        page.goto(base + "#")
        page.click("#q")
        page.keyboard.type("사과나무")
        page.wait_for_function("location.hash.startsWith('#q=')")
        page.wait_for_timeout(300)
        page.evaluate("history.back()")
        page.wait_for_timeout(500)
        assert page.input_value("#q") == "사과나무", page.input_value("#q")
        assert page.evaluate("decodeURIComponent(location.hash)") == "#q=사과나무"
        assert page.evaluate("document.activeElement.id") != "q"  # keyboard closed
        page.go_back()  # a real Back (box not focused) still goes home
        page.wait_for_function("!location.hash.startsWith('#q=')")
        print("3e keyboard dismiss that steps back in history keeps the text")

        # 4. Clear button above the keyboard while typing.
        page.evaluate("localStorage.removeItem('recent')")
        page.goto(base + "#")
        page.reload()
        page.wait_for_selector("#q")
        assert page.locator("#clear-input").is_hidden()
        page.click("#q")
        page.keyboard.type("먹다")
        page.wait_for_selector("#clear-input", state="visible")
        box = page.locator("#clear-input").bounding_box()
        assert box["y"] + box["height"] <= 844, box
        page.screenshot(path="/tmp/korean-dict-clear.png")
        page.click("#clear-input")
        assert page.input_value("#q") == ""
        assert page.evaluate("document.activeElement.id") == "q"
        assert page.locator("#clear-input").is_hidden()
        page.keyboard.press("Tab")
        # Not focused: Clear must not focus the box (no keyboard).
        page.fill("#q", "먹다")
        page.evaluate("document.querySelector('#q').blur()")
        page.wait_for_timeout(400)
        page.click("#clear-input")
        assert page.input_value("#q") == "" and page.evaluate("document.activeElement.id") != "q"
        print("4/4 Clear button")
        ctx.close()
        browser.close()
    errors = [e for e in errors if "404" not in e and "ERR_SOCKET" not in e]  # missing index shards while guessing spellings
    errors = [e for e in errors if "status of 404" not in e and "ERR_SOCKET" not in e and "ERR_CONNECTION_RESET" not in e]  # missing index shards while guessing spellings
    assert not errors, errors
    print("all ok")


main()

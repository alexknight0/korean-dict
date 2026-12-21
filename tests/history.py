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

        # 1. Fresh open: the strip at the top is there, with the Full history button.
        page.goto(base)
        page.wait_for_selector("#results ul.results li")
        assert page.locator("#results ul.results li").count() == 50
        assert page.evaluate("document.body.classList.contains('keep-gap')")
        chip = page.locator("#gap-bar .hist-chip")
        assert chip.is_visible(), "Full history button missing in the strip"
        top = page.locator("#results h2").bounding_box()["y"]
        assert top > 40, top  # list starts below the strip
        page.screenshot(path="/tmp/korean-dict-history-home.png")
        print("1/4 fresh open: strip with Full history button")

        # 2. The button opens the history: 100 rows, then the rest; removing a row drops it everywhere.
        chip.click()
        page.wait_for_function("location.hash === '#history'")
        page.wait_for_selector("#results ul.results li")
        assert page.locator("#results ul.results li").count() == 100
        page.click(".show-more")
        assert page.locator("#results ul.results li").count() == 120
        assert page.locator(".show-more").is_hidden()
        page.locator("#results ul.results li .remove-btn").first.click()
        assert page.locator("#results ul.results li").count() == 119
        assert len(json.loads(page.evaluate("localStorage.recent"))) == 119
        page.screenshot(path="/tmp/korean-dict-history.png")
        # The strip's button now goes back; the box searches the history.
        assert page.locator("#gap-bar .hist-chip").inner_text() == "Back to search"
        assert page.get_attribute("#q", "placeholder") == "Search history"
        page.fill("#q", "단어11")
        page.wait_for_function("document.querySelectorAll('#results ul.results li').length === 11")  # 단어11, 단어110..단어119
        assert page.evaluate("location.hash") == "#history"
        assert page.locator("#results .hw").all_inner_texts()[0] == "단어11"
        page.fill("#q", "zzzz")
        page.wait_for_selector("#results .hint")
        page.keyboard.press("Enter")  # blur: the bar drops, the strip shows
        page.wait_for_timeout(400)
        page.click("#gap-bar .hist-chip")
        page.wait_for_function("location.hash === '' || location.hash === '#'")
        assert page.get_attribute("#q", "placeholder") != "Search history"
        assert page.input_value("#q") == ""
        page.go_back()
        page.wait_for_function("location.hash === '#history'")
        page.wait_for_selector("#results ul.results li")
        print("2/4 history page: paging, remove")

        # 3. Back to recent; Clear empties recent and the full history.
        page.go_back()
        page.wait_for_selector("#results h2")
        assert page.locator("#results ul.results li").count() == 50
        page.click("#results h2 button.link")
        page.wait_for_selector(".empty-recent")
        assert page.evaluate("localStorage.getItem('recent')") is None
        print("3/4 Clear removes the full history too")

        # 3b. A short history (under 50) still has the button at the top.
        page.evaluate("localStorage.setItem('recent', JSON.stringify([['a','가','x'],['b','나','y']]))")
        page.goto(base + "#")
        page.reload()
        page.wait_for_selector("#results ul.results li")
        assert page.locator("#gap-bar .hist-chip").is_visible()

        # 3c. No results: spellings with a similar letter are tried (ㅅ/ㅆ, 받침).
        page.goto(base + "#q=먹엇다")
        page.wait_for_selector("#results h2 >> text=Did you mean", timeout=15000)
        assert "먹다" in page.locator("#results .hw").all_inner_texts()
        # Two similar letters changed (ㅌ→ㄷ and ㄱ→ㅋ).
        page.goto(base + "#q=틀기다")
        page.wait_for_selector("#results h2 >> text=Did you mean", timeout=30000)
        assert "들키다" in page.locator("#results .hw").all_inner_texts()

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
        print("4/4 Clear button")
        ctx.close()
        browser.close()
    errors = [e for e in errors if "404" not in e and "ERR_SOCKET" not in e]  # missing index shards while guessing spellings
    assert not errors, errors
    print("all ok")


main()

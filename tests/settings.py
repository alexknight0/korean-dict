"""Settings dialog: "Show Korean-only dictionaries" (default off).

Run from the repo root:
    ~/projects/ai-tool-venv/bin/python3 tests/settings.py
Serves the repo on http://127.0.0.1:8768/.
"""

import functools
import http.server
import threading

from playwright.sync_api import sync_playwright

PORT = 8768


def serve():
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass

    handler = functools.partial(Quiet, directory=".")
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return f"http://127.0.0.1:{PORT}/"


def hws(page):
    return page.locator("#results ul.results li .hw").all_inner_texts()


def search(page, base, q, ready):
    page.goto(base + "#q=" + q)
    page.wait_for_function("q => document.querySelector('#results').dataset.query === q", arg=q)
    page.wait_for_function(ready)
    page.wait_for_load_state("networkidle")
    return hws(page)


def main():
    base = serve()
    errors = []
    with sync_playwright() as p:
        browser = p.chromium.launch()
        ctx = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("console", lambda m: m.type == "error" and errors.append(m.text))
        any_result = "() => document.querySelector('#results ul.results li, #results .hint')"

        # 1. Default (off): only 기초사전 words in search results; entry pages lack 우리말샘.
        page.goto(base)
        page.wait_for_selector("#settings-btn")
        r_off = search(page, base, "먹", any_result)
        assert r_off and "먹" in r_off and "먹다" in r_off, r_off
        en_off = search(page, base, "doctor", any_result)
        assert "의사" in en_off[:5], en_off
        page.goto(base + "#w=음악")
        page.wait_for_selector(".source.kr")
        page.wait_for_load_state("networkidle")
        assert page.locator(".group.for-ko").count() == 0 and page.locator(".source.od").count() == 0
        assert page.locator(".hanja-word").count() >= 1
        page.goto(base + "#w=기특")  # 우리말샘-only root page
        page.wait_for_selector(".od-hidden")
        assert page.locator(".source.root").count() == 0
        page.goto(base + "#h=大")
        page.wait_for_selector("ul.hanja-words li")
        n_off = len(page.locator("ul.hanja-words li").all())
        head_off = page.inner_text("#entry h2")
        print("1/5 default off:", r_off[:6], "| doctor:", en_off[:3], "|", head_off)

        # 2. The gear opens Settings; ticking the box redraws the page with 우리말샘.
        page.goto(base + "#q=먹")
        page.wait_for_selector("#results ul.results li")
        page.click("#settings-btn")
        assert page.locator("#settings").is_visible()
        assert not page.is_checked("#set-korean-only")
        page.screenshot(path="/tmp/korean-dict-settings.png")
        page.check("#set-korean-only")
        page.wait_for_function("n => document.querySelectorAll('#results ul.results li').length > n", arg=len(r_off))
        page.click("#settings .btn")
        assert not page.locator("#settings").is_visible()
        r_on = hws(page)
        assert len(r_on) > len(r_off) and set(r_off) <= set(r_on), (r_off, r_on)
        assert page.evaluate("JSON.parse(localStorage.getItem('korean-dict-settings')).koreanOnly") is True
        print("2/5 ticked:", len(r_off), "->", len(r_on), "results")

        # 3. On: the old behaviour (both reader groups, root page, every hanja word).
        page.reload()
        page.goto(base + "#w=음악")
        page.wait_for_selector(".group.for-ko .source.od")
        page.goto(base + "#w=기특")
        page.wait_for_selector(".source.root")
        page.goto(base + "#h=大")
        page.wait_for_selector("ul.hanja-words li")
        num = lambda h: int(h.split(" ")[0].replace(",", ""))
        assert num(page.inner_text("#entry h2")) > num(head_off), (page.inner_text("#entry h2"), head_off)
        print("3/5 on after reload: 우리말샘 sections, root page, all hanja words |", page.inner_text("#entry h2"))

        # 4. The link on a hidden-only page turns the setting on; unticking and a backdrop tap work.
        page.evaluate("localStorage.setItem('korean-dict-settings', JSON.stringify({koreanOnly: false}))")
        page.goto(base + "#w=기특")
        page.reload()
        page.wait_for_selector(".od-hidden button")
        page.click(".od-hidden button")
        page.wait_for_selector(".source.od")
        assert page.locator("#settings-btn").is_visible()  # the cog is in the bar on every page
        page.evaluate("document.querySelector('#settings-btn').click()")
        assert page.is_checked("#set-korean-only")
        page.uncheck("#set-korean-only")
        page.wait_for_selector(".od-hidden")
        page.mouse.click(5, 5)  # backdrop
        assert not page.locator("#settings").is_visible()
        print("4/5 'Show Korean-only dictionaries' link, untick, backdrop closes")

        # 5. Search bar position: top on phones by default; with "Search bar at the bottom"
        # it rests at the bottom, and when it drops back down after typing the results
        # stay where they were (no jump up).
        page.evaluate("localStorage.removeItem('korean-dict-settings')")
        page.goto(base + "#")
        page.reload()
        page.wait_for_selector("#settings-btn")
        assert page.locator("header").bounding_box()["y"] == 0  # default: top
        assert page.get_attribute("#q", "placeholder") == "Search / Ask Gemini"
        page.fill("#q", "먹")
        page.wait_for_selector('#results[data-query="먹"] ul.results li a')
        y0 = page.locator("#results ul.results li").first.bounding_box()["y"]
        page.keyboard.press("Enter")
        page.wait_for_timeout(200)
        assert page.locator("header").bounding_box()["y"] == 0
        assert page.locator("#results ul.results li").first.bounding_box()["y"] == y0
        page.click("#settings-btn")
        assert not page.is_checked("#set-bottom-bar")
        page.check("#set-bottom-bar")
        page.click("#settings .btn")
        box = page.locator("header").bounding_box()
        assert abs(box["y"] + box["height"] - 844) < 2, box  # now at the bottom
        # The room the bar takes at the top is kept while it is at the bottom, so nothing moves when it
        # goes up to type or comes back down (settings gear sits in that room).
        li = lambda: page.locator("#results ul.results li").first.bounding_box()["y"]
        page.goto(base + "#q=먹")
        page.wait_for_selector("#results ul.results li a")
        page.wait_for_timeout(300)
        y_rest = li()
        gear = page.locator("#settings-btn").bounding_box()
        assert gear["y"] > 780 and gear["x"] < 20, gear  # the cog is in the bar (bottom left), where the home icon was
        assert page.locator("#top-info .top-title").text_content() == "Search" and page.locator("#top-info .top-line").text_content() == "먹"  # a small "Search" heading with your search under it
        assert y_rest > 60  # ... and keeps the room the bar takes
        page.focus("#q")
        page.wait_for_timeout(150)
        assert page.locator("header").bounding_box()["y"] < 5  # top while typing
        assert abs(li() - y_rest) < 1.5, ("list moved when the bar went up", y_rest, li())
        assert page.locator("#settings-btn").is_visible()  # the cog moves up with the bar
        # while typing: Spellcheck, Ask AI and Clear float at the bottom (just above the keyboard)
        quick = page.locator("#quick-bar")
        assert quick.is_visible()
        assert [t.strip() for t in quick.locator("button:visible").all_text_contents()] == ["Clear", ""]
        qb = quick.bounding_box()
        assert abs(qb["y"] + qb["height"] - 834) < 2, qb
        page.keyboard.press("Enter")  # blur: bar drops to the bottom
        page.wait_for_timeout(300)
        box = page.locator("header").bounding_box()
        assert abs(box["y"] + box["height"] - 844) < 2, box
        assert abs(li() - y_rest) < 1.5, ("list moved when the bar came down", y_rest, li())
        # not typing: the same buttons sit just above the search bar
        qb = quick.bounding_box()
        assert quick.is_visible() and qb["y"] + qb["height"] < box["y"], (qb, box)
        # the recent list and the history page keep the room too
        page.evaluate("localStorage.setItem('recent', JSON.stringify([['먹다','먹다','eat']]))")
        page.goto(base + "#")
        page.reload()
        page.wait_for_selector("#results ul.results li")
        page.wait_for_timeout(300)
        y_home = li()
        page.focus("#q")
        page.wait_for_timeout(150)
        assert abs(li() - y_home) < 1.5, ("recent list moved", y_home, li())
        page.keyboard.press("Enter")
        page.wait_for_timeout(300)
        page.screenshot(path="/tmp/korean-dict-quick-bar.png")
        page.goto(base + "#q=먹")
        page.wait_for_selector("#results ul.results li a")
        page.route("https://www.gstatic.com/**", lambda r: r.abort())  # no real sign-in from the test
        quick.locator(".q-ask").click()
        page.wait_for_selector("#chat:not([hidden])")  # Ask AI opened the chat, with the search text offered
        assert page.inner_text(".chat-prompt-chip") == "“먹”"
        page.go_back()
        page.wait_for_selector("#chat", state="hidden")
        page.unroute("https://www.gstatic.com/**")
        errors[:] = [e for e in errors if "ERR_FAILED" not in e and "Failed to fetch dynamically imported module" not in e]
        page.evaluate("scrollTo(0, 0)")
        y1 = page.locator("#results ul.results li").first.bounding_box()["y"]
        page.focus("#q")
        page.wait_for_timeout(100)
        # Chat with its keyboard up -> Back (the search box gets the focus, keyboard still up) -> dismiss the keyboard:
        # the box must lose the focus and the bar go back down (it stayed at the top with a blinking cursor).
        page.route("https://www.gstatic.com/**", lambda r: r.abort())
        page.evaluate("document.querySelector('#q').blur()")
        page.wait_for_timeout(300)
        page.click("#quick-bar .q-ask")
        page.wait_for_selector("#chat:not([hidden])")
        page.focus(".chat-input")
        page.set_viewport_size({"width": 390, "height": 500})  # its keyboard opens
        page.wait_for_timeout(150)
        page.click(".cb-back")
        page.wait_for_selector("#chat", state="hidden")
        page.wait_for_function("document.activeElement.id === 'q'")
        page.wait_for_timeout(150)
        page.set_viewport_size({"width": 390, "height": 844})  # keyboard dismissed
        page.wait_for_timeout(1000)
        box = page.locator("header").bounding_box()
        assert page.evaluate("document.activeElement.id") != "q" and abs(box["y"] + box["height"] - 844) < 2, (box, page.evaluate("document.activeElement.id"))
        page.unroute("https://www.gstatic.com/**")
        errors[:] = [e for e in errors if "ERR_FAILED" not in e and "Failed to fetch dynamically imported module" not in e]

        # Switching apps while typing: the keyboard goes, the bar must come back down.
        page.focus("#q")
        page.wait_for_timeout(100)
        assert page.locator("header").bounding_box()["y"] < 60
        page.evaluate("Object.defineProperty(document, 'visibilityState', {value: 'hidden', configurable: true}); document.dispatchEvent(new Event('visibilitychange'))")
        page.evaluate("Object.defineProperty(document, 'visibilityState', {value: 'visible', configurable: true}); document.dispatchEvent(new Event('visibilitychange'))")
        page.wait_for_timeout(300)
        box = page.locator("header").bounding_box()
        assert abs(box["y"] + box["height"] - 844) < 2 and page.evaluate("document.activeElement.id") != "q", box
        # ... also with the keyboard up when leaving, and when the bar was left up without the focus
        page.focus("#q")
        page.set_viewport_size({"width": 390, "height": 500})
        page.wait_for_timeout(150)
        page.evaluate("Object.defineProperty(document, 'visibilityState', {value: 'hidden', configurable: true}); document.dispatchEvent(new Event('visibilitychange'))")
        page.set_viewport_size({"width": 390, "height": 844})
        page.evaluate("Object.defineProperty(document, 'visibilityState', {value: 'visible', configurable: true}); document.dispatchEvent(new Event('visibilitychange'))")
        page.wait_for_timeout(1000)
        box = page.locator("header").bounding_box()
        assert abs(box["y"] + box["height"] - 844) < 2, box
        page.evaluate("document.body.classList.add('searching')")  # stuck up there, box not focused
        page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        page.wait_for_timeout(400)
        box = page.locator("header").bounding_box()
        assert abs(box["y"] + box["height"] - 844) < 2, box
        page.evaluate("scrollTo(0, 0)")
        page.focus("#q")
        page.wait_for_timeout(100)
        # Enter while the keyboard is open: the bar waits at the top until the keyboard has
        # closed (viewport back to full height), then moves in one step.
        page.set_viewport_size({"width": 390, "height": 500})  # keyboard opens
        page.wait_for_timeout(100)
        page.keyboard.press("Enter")
        page.wait_for_timeout(100)
        assert page.locator("header").bounding_box()["y"] < 5, "moved before the keyboard closed"
        page.set_viewport_size({"width": 390, "height": 700})  # closing animation, part way
        page.wait_for_timeout(50)
        assert page.locator("header").bounding_box()["y"] < 5, "moved mid-animation"
        page.set_viewport_size({"width": 390, "height": 844})  # closed
        page.wait_for_timeout(50)
        box = page.locator("header").bounding_box()
        assert abs(box["y"] + box["height"] - 844) < 2, box
        # if the viewport never grows back (no resize event), it still moves after a while
        page.focus("#q")
        page.set_viewport_size({"width": 390, "height": 500})
        page.wait_for_timeout(100)
        page.keyboard.press("Enter")
        page.wait_for_timeout(1000)
        box = page.locator("header").bounding_box()
        assert abs(box["y"] + box["height"] - 500) < 2, box
        page.set_viewport_size({"width": 390, "height": 844})
        page.focus("#q")
        page.wait_for_timeout(100)
        page.keyboard.press("Enter")
        page.click("#results ul.results li a >> nth=0")
        page.wait_for_selector("#entry h1")
        assert page.locator("#top-row").is_hidden()  # a word's page has no reserved room at the top
        assert page.locator("#entry h1").bounding_box()["y"] < 40, page.locator("#entry h1").bounding_box()
        assert quick.locator("button:visible").count() == 1 and quick.locator(".q-ask:visible").count() == 1  # entry page: just Ask AI
        assert page.evaluate("JSON.parse(localStorage.getItem('korean-dict-settings')).bottomBar") is True
        print("5/5 bar top by default; bottom-bar setting: quick buttons above the keyboard / the bar, bar drop timing")

        browser.close()
    errors = [e for e in errors if "status of 404" not in e and "ERR_SOCKET" not in e]  # missing index shards while guessing spellings
    assert not errors, errors
    print("all ok")


if __name__ == "__main__":
    main()

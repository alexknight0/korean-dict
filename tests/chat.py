"""Chat with Gemini (floating button) with fake Firebase and a fake streaming Gemini.

Run from the repo root:
    ~/projects/ai-tool-venv/bin/python3 tests/chat.py
Serves the repo on http://127.0.0.1:8769/.
"""

import functools
import http.server
import json
import sys
import threading

from playwright.sync_api import sync_playwright

sys.path.insert(0, "tests")
from ai import FAKE_APP, FAKE_AUTH, FAKE_FIRESTORE, FB  # noqa: E402

PORT = 8769


def serve():
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass

    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), functools.partial(Quiet, directory="."))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return f"http://127.0.0.1:{PORT}/"


def sse(*pieces):
    """Chunks like Gemini's: a hidden "thought" part first, the last chunk has a finishReason."""
    chunks = [{"candidates": [{"content": {"parts": [{"text": "SECRET THOUGHT", "thought": True}]}}]}]
    chunks += [{"candidates": [{"content": {"parts": [{"text": t}]}}]} for t in pieces]
    chunks[-1]["candidates"][0]["finishReason"] = "STOP"
    return "".join("data: " + json.dumps(c) + "\r\n\r\n" for c in chunks)


def main():
    base = serve()
    errors = []
    calls = []  # (url, request json)
    with sync_playwright() as p:
        browser = p.chromium.launch()
        ctx = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
        ctx.add_init_script("localStorage.getItem('korean-dict-settings') || localStorage.setItem('korean-dict-settings', JSON.stringify({bottomBar: true}))")
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("console", lambda m: m.type == "error" and errors.append(m.text))
        js = lambda body: (lambda route: route.fulfill(body=body, content_type="text/javascript"))
        page.route(FB + "firebase-app.js", js(FAKE_APP))
        page.route(FB + "firebase-auth.js", js(FAKE_AUTH))
        page.route(FB + "firebase-firestore-lite.js", js(FAKE_FIRESTORE))

        def fake_gemini(route):
            req = route.request
            body = json.loads(req.post_data)
            calls.append((req.url, body))
            if req.headers.get("x-goog-api-key") == "bad":
                return route.fulfill(status=400, json={"error": {"message": "API key not valid. Please pass a valid API key."}})
            if "gemini-3.1-flash-lite" in req.url and body["contents"][-1]["parts"][0]["text"] == "overload":
                return route.fulfill(status=503, json={"error": {"message": "high demand"}})
            page.wait_for_timeout(200)
            route.fulfill(body=sse("**먹다** means ", "to eat.\n- 밥을 먹다\n- 약을 먹다"), content_type="text/event-stream")

        page.route("https://generativelanguage.googleapis.com/**", fake_gemini)

        # 1. The button is there, the SDK isn't loaded, the chat covers the phone screen.
        page.goto(base + "#w=먹다")
        page.wait_for_selector("#entry h1")
        assert page.locator("#chat-btn").is_visible()
        assert page.locator("#chat").is_hidden()
        dict_bar = page.locator("header").bounding_box()
        gear = page.locator("#settings-btn").bounding_box()
        star = page.locator("#chat-btn").bounding_box()
        assert gear["x"] < 30 and star["x"] > 330, (gear, star)  # gear first, ✦ where the gear was
        page.click("#chat-btn")
        box = page.locator("#chat").bounding_box()
        assert (box["x"], box["y"], box["width"], box["height"]) == (0, 0, 390, 844), box
        assert "먹다" in page.inner_text(".chat-title")
        assert page.locator(".chat-chip").count() == 3
        no_bar = "() => { const f = document.querySelector('.chat-input'); return f.scrollHeight <= f.clientHeight; }"
        assert page.evaluate(no_bar), "empty box has a scroll bar"
        page.fill(".chat-input", "line one\nline two\nline three")
        page.dispatch_event(".chat-input", "input")
        assert page.evaluate(no_bar), "3 lines have a scroll bar"
        page.fill(".chat-input", "\n".join(["x"] * 12))
        page.dispatch_event(".chat-input", "input")
        assert page.evaluate("document.querySelector('.chat-input').getBoundingClientRect().height") <= 160
        page.fill(".chat-input", "")
        page.dispatch_event(".chat-input", "input")
        bar = page.locator(".chat-bar").bounding_box()
        assert bar["y"] + bar["height"] == 844 and page.locator(".chat-form").bounding_box()["y"] < bar["y"], bar  # bar at the bottom
        assert abs(bar["height"] - dict_bar["height"]) < 0.5, (bar["height"], dict_bar["height"])  # same size as the search bar
        back = page.locator(".chat-bar .cb-back").bounding_box()
        assert abs(back["x"] - star["x"]) < 2 and abs(back["y"] - star["y"]) < 2, (back, star)  # book where ✦ was
        assert page.get_attribute(".chat-bar .cb-back", "aria-label") == "Back to the dictionary"
        gear2 = page.locator(".chat-bar .icon-btn").first.bounding_box()
        assert abs(gear2["x"] - gear["x"]) < 2, (gear2, gear)
        assert page.locator('.chat-bar [aria-label="Close chat"]').count() == 0  # no x
        empty = page.locator(".chat-empty").bounding_box()
        assert abs(empty["x"] + empty["width"] / 2 - 195) < 3 and 250 < empty["y"] < 450, empty  # centred
        page.screenshot(path="/tmp/korean-dict-chat-empty.png")
        page.click(".chat-bar .cb-back")
        page.wait_for_selector("#chat", state="hidden")
        page.screenshot(path="/tmp/korean-dict-chat-fab.png")
        page.click("#chat-btn")
        print("1/6 button opens a full-screen chat with suggestions")

        # 2. First send: sign in, then ask for a key, then the streamed answer.
        page.fill(".chat-input", "hi")
        page.click(".chat-send")
        page.wait_for_selector("#chat .ai-key")
        page.fill("#chat .ai-key", "good")
        page.click("#chat .ai-key-form .btn")
        page.wait_for_selector(".chat-msg.model a.chat-ko")
        page.wait_for_function("document.querySelectorAll('.chat-msg.model li').length === 2")
        assert page.locator(".chat-msg.user").inner_text() == "hi"
        assert page.locator(".chat-msg.model b").inner_text() == "먹다"
        assert "SECRET" not in page.inner_text(".chat-log")
        page.wait_for_function("!document.querySelector('#chat.busy')")
        assert page.locator(".chat-caret").count() == 0  # caret gone once done
        assert page.get_attribute(".chat-send", "aria-label") == "Send"
        url, body = calls[-1]
        assert "streamGenerateContent" in url and "alt=sse" in url, url
        system = body["systemInstruction"]["parts"][0]["text"]
        assert "currently looking at" in system and "먹다" in system, system[:300]
        assert [c["role"] for c in body["contents"]] == ["user"]
        page.screenshot(path="/tmp/korean-dict-chat-answer.png")
        print("2/6 sign-in + key form + streamed answer with page context")

        # 3. A second message sends the history; Korean words link to a search.
        page.fill(".chat-input", "more")
        page.click(".chat-send")
        page.wait_for_function("document.querySelectorAll('.chat-msg.model').length === 2 && !document.querySelector('#chat.busy')")
        assert [c["role"] for c in calls[-1][1]["contents"]] == ["user", "model", "user"]
        print("3/6 conversation history is sent")

        # 4. History: a new chat, then the list, reopening the first, deleting.
        page.click('[aria-label="New chat"]')
        assert page.locator(".chat-msg").count() == 0
        page.fill(".chat-input", "second chat")
        page.click(".chat-send")
        page.wait_for_function("document.querySelectorAll('.chat-msg.model').length === 1 && !document.querySelector('#chat.busy')")
        page.click('[aria-label="Conversation history"]')
        titles = page.locator(".chat-htitle").all_inner_texts()
        assert titles == ["second chat", "hi"], titles
        start = page.locator(".chat-hstart .chat-chip").first
        assert start.is_visible()
        first_row = page.locator(".chat-hrow").first.bounding_box()
        assert 380 < first_row["y"] < 520, first_row  # list starts around the middle of the screen
        page.screenshot(path="/tmp/korean-dict-chat-history.png")
        page.click(".chat-hmain >> text=hi")
        assert page.locator(".chat-msg").count() == 4
        page.click('[aria-label="Conversation history"]')
        page.click(".chat-hrow >> nth=0 >> .chat-hdel")
        assert page.locator(".chat-htitle").all_inner_texts() == ["hi"]
        assert len(json.loads(page.evaluate("localStorage.getItem('korean-dict-chats')"))) == 1
        print("4/6 history list: open, delete")

        # 5. Back button closes the chat; reopening resumes the chat for this page; a Korean link opens a search.
        page.go_back()
        page.wait_for_selector("#chat", state="hidden")
        assert page.url.endswith("#w=%EB%A8%B9%EB%8B%A4")
        page.click("#chat-btn")
        assert page.locator(".chat-msg").count() == 4
        page.click(".chat-msg.model a.chat-ko >> nth=1")
        page.wait_for_selector("#chat", state="hidden")
        page.wait_for_function("location.hash.startsWith('#q=')")
        print("5/6 back closes, reopen resumes, Korean link searches")

        # 6a. Settings -> Chat instructions: shows the default, a custom prompt reaches Gemini, reset restores.
        page.click("#settings-btn")
        assert "Korean tutor" in page.input_value("#set-chat-prompt")
        page.fill("#set-chat-prompt", "Answer only in pirate speak.")
        page.keyboard.press("Escape")
        page.click("#chat-btn") if page.locator("#chat").is_hidden() else None
        page.click('[aria-label="New chat"]')
        page.fill(".chat-input", "custom")
        page.click(".chat-send")
        page.wait_for_function("!document.querySelector('#chat.busy')")
        system = calls[-1][1]["systemInstruction"]["parts"][0]["text"]
        assert system.startswith("Answer only in pirate speak.") and "currently looking at" in system, system[:200]
        page.reload()
        page.click("#settings-btn")
        assert page.input_value("#set-chat-prompt") == "Answer only in pirate speak."
        page.click("#reset-chat-prompt")
        assert "Korean tutor" in page.input_value("#set-chat-prompt")
        assert json.loads(page.evaluate("localStorage.getItem('korean-dict-settings')"))["chatPrompt"] == ""
        page.screenshot(path="/tmp/korean-dict-chat-settings.png")
        page.keyboard.press("Escape")
        page.goto(base + "#q=먹")
        page.wait_for_selector("#results ul.results li a")
        page.click("#chat-btn")
        print("6a/6 custom chat instructions in Settings")

        # 6. Fallback to another model; bad key shows the key form; wide screen = side panel.
        page.goto(base + "#q=먹")
        page.wait_for_selector("#results ul.results li a")
        page.click("#chat-btn")
        page.fill(".chat-input", "overload")
        page.click(".chat-send")
        page.wait_for_function("document.querySelectorAll('.chat-msg.model').length === 1 && !document.querySelector('#chat.busy')")
        assert "gemini-flash-lite-latest" in calls[-1][0], calls[-1][0]
        page.set_viewport_size({"width": 1200, "height": 800})
        box = page.locator("#chat").bounding_box()
        assert box["x"] > 600 and box["height"] == 800, box
        print("6/6 model fallback, side panel on wide screens")

        browser.close()
    errors = [e for e in errors if "503" not in e]  # the fake overload
    assert not errors, errors
    print("all passed")


if __name__ == "__main__":
    main()

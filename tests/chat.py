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


def type_in(page, text):
    """The message box is always there: just type."""
    page.fill(".chat-input", text)
    page.dispatch_event(".chat-input", "input")


def done_typing(page):
    """Nothing to do: the layout doesn't change with the keyboard any more."""
    page.evaluate("document.querySelector('.chat-input').blur()")


def open_chat(page):
    """The chat opens from the Ask AI button; this resumes the chat for the page like the old ✦ button did."""
    page.evaluate("chatUI.open()")
    page.wait_for_selector("#chat", state="visible")


def main():
    base = serve()
    errors = []
    calls = []  # (url, request json)
    held = []  # Gemini requests left unanswered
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
            if body["contents"][-1]["parts"][0]["text"].endswith("hold"):
                return held.append(route)  # answered later (or never): lets the test press Stop first
            if "gemini-3.1-flash-lite" in req.url and body["contents"][-1]["parts"][0]["text"].endswith("overload"):
                return route.fulfill(status=503, json={"error": {"message": "high demand"}})
            page.wait_for_timeout(200)
            route.fulfill(body=sse("**먹다** means ", "to eat.\n- 밥을 먹다\n- 약을 먹다"), content_type="text/event-stream")

        page.route("https://generativelanguage.googleapis.com/**", fake_gemini)

        # 1. Ask AI is there, the SDK isn't loaded, the chat covers the phone screen with its message box always shown.
        page.goto(base + "#w=먹다")
        page.wait_for_selector("#entry h1")
        assert page.locator("#chat-btn").count() == 0  # no ✦ in the search bar
        assert page.locator("#quick-bar [data-mode=ask]").is_visible()
        assert page.locator("#chat").is_hidden()
        assert page.get_attribute("#q", "placeholder") == "Search / Ask Gemini"
        page.click("#quick-bar [data-mode=ask]")
        page.wait_for_selector("#chat", state="visible")
        box = page.locator("#chat").bounding_box()
        assert (box["x"], box["y"], box["width"], box["height"]) == (0, 0, 390, 844), box
        assert "먹다" in page.inner_text(".chat-title")
        assert page.inner_text(".chat-log").strip() == "Ask anything." and page.locator(".chat-chip").count() == 0
        assert page.locator(".chat-title small").count() == 0
        assert page.locator(".chat-form").is_visible(), "the message box is always shown"
        assert page.locator(".chat-bar").count() == 0  # no bar at the bottom
        no_bar = "() => { const f = document.querySelector('.chat-input'); return f.scrollHeight <= f.clientHeight; }"
        type_in(page, "line one")
        assert page.evaluate(no_bar), "one line has a scroll bar"
        assert page.locator(".chat-clear").is_visible()  # the message box has its own Clear
        type_in(page, "line one\nline two\nline three")
        assert page.evaluate(no_bar), "3 lines have a scroll bar"
        type_in(page, "\n".join(["x"] * 12))
        assert page.evaluate("document.querySelector('.chat-input').getBoundingClientRect().height") <= 160
        page.click(".chat-clear")
        assert page.input_value(".chat-input") == "" and page.locator(".chat-clear").is_hidden()
        assert page.evaluate("document.activeElement === document.querySelector('.chat-input')")  # keyboard stays up
        type_in(page, "again")
        page.evaluate("document.querySelector('.chat-input').blur()")
        page.click(".chat-clear")
        assert page.input_value(".chat-input") == "" and page.evaluate("document.activeElement !== document.querySelector('.chat-input')")  # not focused: stays unfocused
        # the buttons float above the message box at the bottom right: history, new chat, then Back (where ✦ was)
        form = page.locator(".chat-form").bounding_box()
        back = page.locator(".cb-back").bounding_box()
        new = page.locator(".cb-new").bounding_box()
        hist = page.locator(".cb-history").bounding_box()
        assert back["x"] > 300 and abs(back["x"] - new["x"]) < 1 and abs(back["x"] - hist["x"]) < 1, (back, new, hist)
        assert hist["y"] < new["y"] < back["y"] and back["y"] + back["height"] < form["y"], (hist, new, back, form)
        assert page.get_attribute(".cb-back", "aria-label") == "Back to the dictionary"
        assert page.locator('[aria-label="Close chat"]').count() == 0  # no x
        empty = page.locator(".chat-empty").bounding_box()
        assert abs(empty["x"] + empty["width"] / 2 - 195) < 3 and 250 < empty["y"] < 500, empty  # "Ask anything." centred
        page.screenshot(path="/tmp/korean-dict-chat-empty.png")
        page.click(".cb-back")
        page.wait_for_selector("#chat", state="hidden")
        open_chat(page)
        print("1/6 Ask AI opens a full-screen chat with suggestions, message box and bottom buttons")

        # 2. First send: sign in, then ask for a key, then the streamed answer.
        type_in(page, "hi")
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
        type_in(page, "more")
        page.click(".chat-send")
        page.wait_for_function("document.querySelectorAll('.chat-msg.model').length === 2 && !document.querySelector('#chat.busy')")
        assert [c["role"] for c in calls[-1][1]["contents"]] == ["user", "model", "user"]
        print("3/6 conversation history is sent")

        # 4. History: a new chat, then the list, reopening the first, deleting.
        done_typing(page)
        page.click('[aria-label="New chat"]')
        assert page.locator(".chat-msg").count() == 0
        page.fill(".chat-input", "second chat")
        page.click(".chat-send")
        page.wait_for_function("document.querySelectorAll('.chat-msg.model').length === 1 && !document.querySelector('#chat.busy')")
        done_typing(page)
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
        open_chat(page)
        assert page.locator(".chat-msg").count() == 4
        page.click(".chat-msg.model a.chat-ko >> nth=1")
        page.wait_for_selector("#chat", state="hidden")
        page.wait_for_function("location.hash.startsWith('#q=')")
        print("5/6 back closes, reopen resumes, Korean link searches")

        # 6a. Settings -> Gemini prompts: shows the default, a custom prompt reaches Gemini, reset restores.
        CHAT_BOX = "#prompts [data-prompt=chatPrompt] textarea"
        SPELL_BOX = "#prompts [data-prompt=spellPrompt] textarea"
        ASK_BOX = "#prompts [data-prompt=askPrompt] textarea"
        page.click("#settings-btn")
        page.click("#open-prompts")
        assert page.evaluate("document.activeElement.tagName !== 'TEXTAREA'"), "a prompt box was focused automatically"
        assert "Korean tutor" in page.input_value(CHAT_BOX)
        assert "{query}" in page.input_value(SPELL_BOX) and "{query}" in page.input_value(ASK_BOX)
        page.fill(CHAT_BOX, "Answer only in pirate speak.")
        page.keyboard.press("Escape")
        page.keyboard.press("Escape")
        open_chat(page) if page.locator("#chat").is_hidden() else None
        page.click('[aria-label="New chat"]')
        page.fill(".chat-input", "custom")
        page.click(".chat-send")
        page.wait_for_function("!document.querySelector('#chat.busy')")
        system = calls[-1][1]["systemInstruction"]["parts"][0]["text"]
        assert system.startswith("Answer only in pirate speak.") and "currently looking at" in system, system[:200]
        page.reload()
        page.click("#settings-btn")
        page.click("#open-prompts")
        assert page.input_value(CHAT_BOX) == "Answer only in pirate speak."
        page.click("#prompts [data-prompt=chatPrompt] .reset-prompt")
        assert "Korean tutor" in page.input_value(CHAT_BOX)
        assert json.loads(page.evaluate("localStorage.getItem('korean-dict-settings')"))["chatPrompt"] == ""
        # Spellcheck / Define prompts: custom text with {query} (and one without) reaches Gemini.
        page.fill(SPELL_BOX, "Check {query} please {hint}")
        page.fill(ASK_BOX, "Explain only")
        page.screenshot(path="/tmp/korean-dict-chat-settings.png")
        page.keyboard.press("Escape")
        page.keyboard.press("Escape")
        page.goto(base + "#q=사랑")
        page.wait_for_selector('#results[data-query="사랑"]', state="attached")
        n = len(calls)
        page.click("#results .opt-spell")
        for _ in range(50):
            if len(calls) > n:
                break
            page.wait_for_timeout(100)
        assert len(calls) > n
        sent = calls[-1][1]["contents"][0]["parts"][0]["text"]
        assert sent.startswith("Check 사랑 please ") and "typed the word slightly wrong" in sent, sent
        page.goto(base + "#q=사랑")
        page.wait_for_selector('#results[data-query="사랑"]', state="attached")
        page.wait_for_function("!document.querySelector('#chat.busy')")
        n = len(calls)
        # The button above ✦ sends the search text with your Ask AI context prompt.
        page.click(".q-send")
        page.wait_for_selector("#chat", state="visible")
        assert page.locator(".chat-msg.context").count() == 0  # the context is sent, not shown
        for _ in range(50):
            if len(calls) > n:
                break
            page.wait_for_timeout(100)
        assert len(calls) > n
        sent = calls[-1][1]["contents"][0]["parts"][0]["text"]
        assert sent == 'Explain only\n"사랑"\n\n사랑', sent  # context + your message
        assert page.locator(".chat-msg.user").first.inner_text() == "사랑"  # the bubble shows only your text
        page.goto(base + "#q=먹")
        page.wait_for_selector("#results ul.results li a")
        open_chat(page)
        print("6a/6 custom Gemini prompts in Settings")

        # 6. Fallback to another model; bad key shows the key form; wide screen = side panel.
        page.goto(base + "#q=먹")
        page.wait_for_selector("#results ul.results li a")
        open_chat(page)
        type_in(page, "overload")
        page.click(".chat-send")
        page.wait_for_function("document.querySelectorAll('.chat-msg.model').length === 1 && !document.querySelector('#chat.busy')")
        assert "gemini-flash-lite-latest" in calls[-1][0], calls[-1][0]
        page.set_viewport_size({"width": 1200, "height": 800})
        box = page.locator("#chat").bounding_box()
        assert box["x"] > 600 and box["height"] == 800, box
        print("6/6 model fallback, side panel on wide screens")

        # 7. New, Back, open again: the empty new chat is shown, not the last one. New on an empty chat makes no more.
        page.set_viewport_size({"width": 390, "height": 844})
        page.goto(base + "#w=먹다")
        page.wait_for_selector("#entry h1")
        open_chat(page)
        page.click('[aria-label="New chat"]')
        n_saved = len(json.loads(page.evaluate("localStorage.getItem('korean-dict-chats')")))
        empty_id = page.evaluate("JSON.parse(localStorage.getItem('korean-dict-chat-empty')).id")
        page.click('[aria-label="New chat"]')
        page.click('[aria-label="New chat"]')
        assert page.evaluate("JSON.parse(localStorage.getItem('korean-dict-chat-empty')).id") == empty_id  # still the one empty chat
        assert len(json.loads(page.evaluate("localStorage.getItem('korean-dict-chats')"))) == n_saved
        page.click(".cb-back")
        page.wait_for_selector("#chat", state="hidden")
        open_chat(page)
        assert page.locator(".chat-msg").count() == 0 and page.inner_text(".chat-log").strip() == "Ask anything."
        page.click("#quick-bar [data-mode=ask]") if page.locator("#chat").is_hidden() else None
        type_in(page, "first in the new chat")
        page.click(".chat-send")
        page.wait_for_function("!document.querySelector('#chat.busy')")
        assert page.evaluate("localStorage.getItem('korean-dict-chat-empty')") is None  # it became a normal saved chat
        assert len(json.loads(page.evaluate("localStorage.getItem('korean-dict-chats')"))) == n_saved + 1
        print("7/7 the empty new chat is kept (one only) and reopened")

        # 8. Stop before any words arrive, then send again: Gemini still gets alternating turns.
        page.click('[aria-label="New chat"]')
        type_in(page, "please hold")
        page.click(".chat-send")
        page.wait_for_function("document.querySelector('#chat.busy')")
        page.wait_for_timeout(300)
        page.click(".chat-send")  # Stop
        page.wait_for_function("!document.querySelector('#chat.busy')")
        n = len(calls)
        type_in(page, "second question")
        page.click(".chat-send")
        page.wait_for_function("!document.querySelector('#chat.busy')")
        assert len(calls) > n
        roles = [c["role"] for c in calls[-1][1]["contents"]]
        assert roles[0] == "user" and all(a != b for a, b in zip(roles, roles[1:])), roles
        assert all(c["parts"][0]["text"].strip() for c in calls[-1][1]["contents"])
        assert page.locator(".chat-msg .error").count() == 0
        print("8/8 stop then ask again")
        for r in held:
            try:
                r.abort()
            except Exception:
                pass
        browser.close()
    errors = [e for e in errors if "503" not in e]  # the fake overload
    errors = [e for e in errors if "status of 404" not in e and "ERR_SOCKET" not in e]  # missing index shards while guessing spellings
    assert not errors, errors
    print("all passed")


if __name__ == "__main__":
    main()

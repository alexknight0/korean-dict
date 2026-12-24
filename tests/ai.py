"""Ask AI rows (Spellcheck / Define) open a streaming Gemini chat; fake Firebase and Gemini.

Run from the repo root:
    ~/projects/ai-tool-venv/bin/python3 tests/ai.py
Serves the repo on http://127.0.0.1:8767/. The fake Firebase modules keep their state in
sessionStorage, so a reload keeps the sign-in and the saved key.
"""

import functools
import http.server
import json
import threading

from playwright.sync_api import sync_playwright

PORT = 8767
FB = "https://www.gstatic.com/firebasejs/13.0.0/"

FAKE_APP = "export const initializeApp = () => ({});"
FAKE_AUTH = """
const st = () => JSON.parse(sessionStorage.getItem('fake') || '{}');
const put = (s) => sessionStorage.setItem('fake', JSON.stringify(s));
const auth = { get currentUser() { return st().user || null; }, authStateReady: async () => {} };
export const initializeAuth = () => auth;
export const browserLocalPersistence = {}, browserPopupRedirectResolver = {};
export class GoogleAuthProvider {}
export async function signInWithPopup() {
  const s = st();
  s.signIns = (s.signIns || 0) + 1;
  if (s.closePopup) { put(s); throw Object.assign(new Error('closed'), { code: 'auth/popup-closed-by-user' }); }
  s.user = { uid: 'u1' };
  put(s);
  return { user: s.user };
}
"""
FAKE_FIRESTORE = """
const st = () => JSON.parse(sessionStorage.getItem('fake') || '{}');
const put = (s) => sessionStorage.setItem('fake', JSON.stringify(s));
export const getFirestore = () => ({});
export const doc = (db, ...path) => path.join('/');
export const serverTimestamp = () => 'TS';
export async function getDoc(path) {
  const d = (st().docs || {})[path];
  return { exists: () => !!d, data: () => d };
}
export async function setDoc(path, data) {
  const s = st();
  s.docs = { ...(s.docs || {}), [path]: data };
  put(s);
}
"""


def serve():
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass

    handler = functools.partial(Quiet, directory=".")
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return f"http://127.0.0.1:{PORT}/"


def fake_state(page):
    return page.evaluate("JSON.parse(sessionStorage.getItem('fake') || '{}')")


def sse(*pieces):
    chunks = [{"candidates": [{"content": {"parts": [{"text": t}]}}]} for t in pieces]
    chunks[-1]["candidates"][0]["finishReason"] = "STOP"
    return "".join("data: " + json.dumps(c) + "\r\n\r\n" for c in chunks)


def main():
    base = serve()
    errors = []
    gemini = []
    with sync_playwright() as p:
        browser = p.chromium.launch()
        ctx = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        js = lambda body: (lambda route: route.fulfill(body=body, content_type="text/javascript"))
        page.route(FB + "firebase-app.js", js(FAKE_APP))
        page.route(FB + "firebase-auth.js", js(FAKE_AUTH))
        page.route(FB + "firebase-firestore-lite.js", js(FAKE_FIRESTORE))

        def fake_gemini(route):
            gemini.append(json.loads(route.request.post_data))
            route.fulfill(body=sse("- **먹다** (to eat) – ", "past tense\n- **없는낱말** (x) – y"), content_type="text/event-stream")

        page.route("https://generativelanguage.googleapis.com/**", fake_gemini)

        # 1. Search lists have no Ask AI section; the quick buttons do it. The Firebase SDK
        #    only loads once one is pressed.
        page.goto(base + "#q=먹엇다")
        page.wait_for_selector("#results .hint, #results ul.results")
        assert page.locator(".ask-ai").count() == 0 and page.locator("#results h2", has_text="Ask AI").count() == 0
        quick = page.locator("#quick-bar button:visible")
        assert [t.strip() for t in quick.all_text_contents()] == ["Clear", ""], quick.all_text_contents()  # Spellcheck moved into the list
        opt = page.locator("#results ul.options .opt-spell")
        assert opt.count() == 1 and opt.inner_text().strip() == "✦ Spellcheck", opt.all_inner_texts()  # just the title: no repeat of your text
        ask = page.locator(".q-ask").bounding_box()
        assert (ask["width"], ask["height"]) == (46, 42) and page.locator("#clear-input").bounding_box()["height"] == 42, ask  # same size with or without text
        page.wait_for_load_state("networkidle")
        assert not page.evaluate("performance.getEntriesByType('resource').some(r => r.name.includes('firebase'))")
        print("1/4 no Ask AI section; quick buttons; SDK not loaded until pressed")

        # 2. Spellcheck opens a chat that signs in, asks for a key, then streams the answer.
        page.click("#results .opt-spell")
        page.wait_for_selector("#chat .ai-key")
        assert page.locator("#chat").is_visible()
        assert page.inner_text(".chat-msg.user") == "Spellcheck 먹엇다"  # the chat shows the short label
        page.fill("#chat .ai-key", "good")
        page.click("#chat .ai-key-form .btn")
        page.wait_for_function("document.querySelectorAll('.chat-msg.model li').length === 2")
        sent = gemini[-1]
        prompt = sent["contents"][-1]["parts"][0]["text"]
        assert "먹엇다" in prompt and "most likely meant" in prompt, prompt
        assert "Search results" in sent["systemInstruction"]["parts"][0]["text"]  # the search page is the context
        assert page.locator(".chat-msg.model a.chat-ko").count() >= 2  # words link on
        print("2/4 Spellcheck: chat opens, streams, words are links")

        # 3. A word in the answer opens a search for it.
        page.click(".chat-msg.model a.chat-ko >> nth=0")
        page.wait_for_selector("#chat", state="hidden")
        page.wait_for_function("location.hash.startsWith('#q=')")
        print("3/4 click through to a word")

        # 4. Ask AI from another search: nothing is sent, your text is in the box and the context is the first message.
        page.goto(base + "#q=갑분싸")
        page.wait_for_selector("#results .hint, #results ul.results")
        n = len(gemini)
        page.click("#quick-bar [data-mode=ask]")
        page.wait_for_selector("#chat", state="visible")
        # The search text is offered on the left, not put in the box; tapping it fills the box.
        assert page.input_value(".chat-input") == "" and page.inner_text(".chat-prompt-chip") == "“갑분싸”"
        page.click(".chat-prompt-chip")
        assert page.input_value(".chat-input") == "갑분싸" and page.locator(".chat-prompt-chip").is_hidden()
        assert page.evaluate("document.activeElement !== document.querySelector('.chat-input')")  # keyboard wasn't up: not focused
        assert page.locator(".chat-msg.context").count() == 0 and len(gemini) == n  # context is sent, not shown
        # The ✦ button goes to your most recent conversation (the Spellcheck one from step 2), not a new chat.
        assert page.locator(".chat-msg.user").first.inner_text() == "Spellcheck 먹엇다"
        page.click(".chat-send")
        page.wait_for_function("document.querySelectorAll('.chat-msg.user').length === 2 && !document.querySelector('#chat.busy')")
        contents = gemini[-1]["contents"]
        assert [c["role"] for c in contents] == ["user", "model", "user"], contents
        assert contents[-1]["parts"][0]["text"] == "갑분싸", contents[-1]
        # Tapping Ask AI part way through typing uses everything typed so far, not the last search.
        # Back with the box not focused: the dictionary's search box isn't focused either.
        page.evaluate("document.querySelector('.chat-input').blur()")
        page.click(".cb-back")
        page.wait_for_selector("#chat", state="hidden")
        assert page.evaluate("document.activeElement.id !== 'q'")
        # Back with the box focused (keyboard up): the search box gets the focus.
        page.click("#quick-bar [data-mode=ask]")
        page.wait_for_selector("#chat", state="visible")
        page.focus(".chat-input")
        page.click(".cb-back")
        page.wait_for_selector("#chat", state="hidden")
        page.wait_for_function("document.activeElement.id === 'q'")
        page.evaluate("document.querySelector('#q').blur()")
        page.goto(base + "#")
        page.click("#q")
        page.keyboard.type("is there a way to fix this")
        page.click("#quick-bar [data-mode=ask]")  # before the search for the text has caught up
        page.wait_for_selector("#chat", state="visible")
        assert page.inner_text(".chat-prompt-chip") == "“is there a way to fix this”", page.inner_text(".chat-prompt-chip")
        page.click(".chat-prompt-chip")
        assert page.input_value(".chat-input") == "is there a way to fix this", page.input_value(".chat-input")
        assert ":" not in page.inner_text(".chat-title")  # not "Search: is there a way…"
        assert page.evaluate("document.activeElement === document.querySelector('.chat-input')")  # was typing: keyboard stays up
        page.click(".chat-send")
        page.wait_for_function("document.activeElement !== document.querySelector('.chat-input')")  # keyboard closed on send
        # The message box keeps your draft across trips to the dictionary; the new search is only offered.
        page.fill(".chat-input", "my half-written question")
        page.dispatch_event(".chat-input", "input")
        page.evaluate("document.querySelector('.chat-input').blur()")
        page.click(".cb-back")
        page.wait_for_selector("#chat", state="hidden")
        page.goto(base + "#q=사과")
        page.wait_for_selector('#results[data-query="사과"]', state="attached")
        page.click("#quick-bar [data-mode=ask]")
        page.wait_for_selector("#chat", state="visible")
        assert page.input_value(".chat-input") == "my half-written question" and page.inner_text(".chat-prompt-chip") == "“사과”"
        page.reload()  # the draft survives a reload too
        page.click("#quick-bar [data-mode=ask]")
        page.wait_for_selector("#chat", state="visible")
        assert page.input_value(".chat-input") == "my half-written question"
        page.click(".chat-prompt-chip")  # replaces the draft
        assert page.input_value(".chat-input") == "사과"
        print("4/4 Ask AI: search text offered, draft kept, context with the first message, whole typed text")
        browser.close()
    errors = [e for e in errors if "status of 404" not in e and "ERR_SOCKET" not in e]  # missing index shards while guessing spellings
    assert not errors, errors
    print("all ok")


if __name__ == "__main__":
    main()

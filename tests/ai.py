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

        # 1. Every search ends with an "Ask AI" section; the Firebase SDK only loads once a row is pressed.
        page.goto(base + "#q=먹엇다")
        page.wait_for_selector(".ask-ai")
        assert page.locator("#results h2").all_inner_texts()[-1] == "Ask AI"
        assert page.locator("#results > *").last.locator(".ask-ai").count() == 2
        assert page.get_attribute("#q", "placeholder") == "Search"
        rows = page.locator("#results .ask-ai .ai-title").all_inner_texts()
        assert rows == ["✦ Spellcheck 먹엇다", "✦ Define 먹엇다"], rows
        page.wait_for_load_state("networkidle")
        assert not page.evaluate("performance.getEntriesByType('resource').some(r => r.name.includes('firebase'))")
        print("1/4 Ask AI section last; SDK not loaded until pressed")

        # 2. Spellcheck opens a chat that signs in, asks for a key, then streams the answer.
        page.click(".ai-spell .ask-ai")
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

        # 4. Define from another search: its own prompt, key already saved.
        page.goto(base + "#q=갑분싸")
        page.wait_for_selector(".ai-define .ask-ai")
        page.click(".ai-define .ask-ai")
        page.wait_for_function("document.querySelectorAll('.chat-msg.model').length === 1 && !document.querySelector('#chat.busy')")
        assert page.inner_text(".chat-msg.user") == "Define 갑분싸"
        prompt = gemini[-1]["contents"][-1]["parts"][0]["text"]
        assert "갑분싸" in prompt and "Do not invent a meaning" in prompt, prompt
        print("4/4 Define: its own prompt")
        browser.close()
    assert not errors, errors
    print("all ok")


if __name__ == "__main__":
    main()

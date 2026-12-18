"""Word status from the vocabulary API (vocab.js), against a fake API and fake Firebase.
Never contacts the real API.

Run from the repo root:
    ~/projects/ai-tool-venv/bin/python3 tests/vocab.py
Serves the repo on http://127.0.0.1:8769/.
"""

import functools
import http.server
import json
import threading

from playwright.sync_api import sync_playwright

PORT = 8769
FB = "https://www.gstatic.com/firebasejs/13.0.0/"
API = "https://vocab-api.alexknight0.workers.dev"
CORS = {"access-control-allow-origin": "*", "access-control-allow-headers": "Authorization, Content-Type", "access-control-allow-methods": "GET, PUT, POST, OPTIONS"}

FAKE_APP = "export const initializeApp = () => ({});"
FAKE_AUTH = """
const auth = { currentUser: sessionStorage.getItem('fakeUser') ? { uid: 'u1', getIdToken: async () => 'fake-id-token' } : null, authStateReady: async () => {} };
export const initializeAuth = () => auth;
export const browserLocalPersistence = {}, browserPopupRedirectResolver = {};
export class GoogleAuthProvider {}
export async function signInWithPopup() {
  sessionStorage.setItem('fakeUser', '1');
  localStorage.setItem('firebase:authUser:k:korean-dict', '{}');
  auth.currentUser = { uid: 'u1', getIdToken: async () => 'fake-id-token' };
  return { user: auth.currentUser };
}
"""
FAKE_FIRESTORE = """
export const getFirestore = () => ({});
export const doc = () => '';
export const serverTimestamp = () => 'TS';
export async function getDoc() { return { exists: () => false, data: () => null }; }
export async function setDoc() {}
"""


def serve():
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass

    handler = functools.partial(Quiet, directory=".")
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return f"http://127.0.0.1:{PORT}/"


class FakeApi:
    def __init__(self):
        self.mode = "ok"  # ok | 403 | 500 | down
        self.db = {
            "먹다": {"lemma": "먹다", "status": "known", "inferred": 1, "source": "base-list", "updated_at": 1000},
            "가다": {"lemma": "가다", "status": "learning", "inferred": 0, "source": "smarter-subs", "updated_at": 2000},
            "사랑": {"lemma": "사랑", "status": "unknown", "inferred": 0, "source": "smarter-subs", "updated_at": 3000},
        }
        self.gets = []
        self.puts = []
        self.auth = []
        self.clock = 10000

    def handle(self, route):
        req = route.request
        if req.method == "OPTIONS":
            return route.fulfill(status=204, headers=CORS)
        self.auth.append(req.headers.get("authorization"))
        if self.mode == "down":
            return route.abort()
        if self.mode in ("403", "500"):
            return route.fulfill(status=int(self.mode), headers=CORS, body='{"error":"x"}', content_type="application/json")
        path = req.url[len(API):]
        if req.method == "GET" and path.startswith("/words?"):
            self.gets.append(path)
            since = int(path.split("since=")[1].split("&")[0])
            words = [w for w in self.db.values() if w["updated_at"] >= since]
            return route.fulfill(headers=CORS, body=json.dumps({"words": words, "more": False, "now": self.clock}), content_type="application/json")
        if req.method == "PUT":
            from urllib.parse import unquote
            lemma = unquote(path.split("?")[0].split("/words/")[1])
            body = json.loads(req.post_data)
            self.clock += 1000
            word = {"lemma": lemma, "status": body["status"], "inferred": 0, "source": body["source"], "updated_at": body["at"]}
            self.db[lemma] = word
            self.puts.append((lemma, body, path))
            return route.fulfill(headers=CORS, body=json.dumps({"applied": True, "word": word, "now": self.clock}), content_type="application/json")
        route.fulfill(status=404, headers=CORS, body="{}")


def new_page(browser, base, api, signed_in, errors):
    ctx = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
    page = ctx.new_page()
    page.on("pageerror", lambda e: errors.append(str(e)))
    js = lambda body: (lambda route: route.fulfill(body=body, content_type="text/javascript"))
    page.route(FB + "firebase-app.js", js(FAKE_APP))
    page.route(FB + "firebase-auth.js", js(FAKE_AUTH))
    page.route(FB + "firebase-firestore-lite.js", js(FAKE_FIRESTORE))
    page.route(API + "/**", api.handle)
    if signed_in:
        page.add_init_script(
            "if (!sessionStorage.getItem('init')) { sessionStorage.setItem('init', '1'); sessionStorage.setItem('fakeUser', '1');"
            " localStorage.setItem('firebase:authUser:k:korean-dict', '{}'); }"
        )
    return ctx, page


def markers(page):
    return page.evaluate("[...document.querySelectorAll('#results .vs')].map(n => n.closest('a').querySelector('.hw').textContent + ':' + n.textContent)")


def main():
    base = serve()
    errors = []
    with sync_playwright() as p:
        browser = p.chromium.launch()

        # 1. Signed out: no requests, no markers, no buttons.
        api = FakeApi()
        ctx, page = new_page(browser, base, api, False, errors)
        page.goto(base + "#q=먹다")
        page.wait_for_selector("#results li .hw")
        page.wait_for_load_state("networkidle")
        assert not api.gets and not api.auth, api.gets
        assert not any(n for n in page.locator("#results .vs").all_inner_texts()), "markers shown while signed out"
        page.goto(base + "#w=" + "먹다")
        page.wait_for_selector("#entry h1")
        assert page.locator(".vocab-box").count() == 0
        assert not page.evaluate("performance.getEntriesByType('resource').some(r => r.name.includes('firebase'))")
        ctx.close()
        print("1/6 signed out: nothing changes, SDK not loaded")

        # 2. Signed in: markers in search results, buttons on the entry page.
        api = FakeApi()
        ctx, page = new_page(browser, base, api, True, errors)
        page.goto(base + "#q=먹다")
        page.wait_for_selector("#results li .hw")
        page.wait_for_function("[...document.querySelectorAll('#results .vs')].some(n => n.textContent)")
        m = markers(page)
        assert "먹다:Known" in m, m
        assert page.locator("#results .vs[data-s=known]").first.get_attribute("title").endswith("(guessed from the base list)")
        assert api.auth and all(a == "Bearer fake-id-token" for a in api.auth), api.auth
        assert api.gets[0].startswith("/words?lang=ko&since=0"), api.gets
        page.screenshot(path="/tmp/korean-dict-vocab-results.png")
        page.goto(base + "#w=가다")
        page.wait_for_selector(".vocab-box button")
        assert page.get_attribute(".vocab-box [data-set=learning]", "aria-pressed") == "true"
        assert page.get_attribute(".vocab-box [data-set=known]", "aria-pressed") == "false"
        print("2/6 markers in results, status on the entry page, Bearer token sent")

        # 3. Changing the status PUTs with source korean-dict and updates the page and the list.
        page.click(".vocab-box [data-set=known]")
        page.wait_for_function("document.querySelector('.vocab-box [data-set=known]').getAttribute('aria-pressed') === 'true'")
        page.wait_for_timeout(200)
        assert len(api.puts) == 1, api.puts
        lemma, body, path = api.puts[0]
        assert lemma == "가다" and path.endswith("?lang=ko"), (lemma, path)
        assert body["status"] == "known" and body["source"] == "korean-dict" and isinstance(body["at"], int), body
        assert api.db["가다"]["status"] == "known"
        page.screenshot(path="/tmp/korean-dict-vocab-entry.png")
        page.goto(base + "#q=가다")
        page.wait_for_function("[...document.querySelectorAll('#results .vs')].some(n => n.textContent === 'Known')")
        print("3/6 PUT {status, source: korean-dict, at}; results reflect it")

        # 4. Reload: shown from the cache at once, then synced with since= (not the full list).
        api.gets.clear()
        page.reload()
        page.wait_for_function("[...document.querySelectorAll('#results .vs')].some(n => n.textContent === 'Known')")
        for _ in range(20):
            if api.gets:
                break
            page.wait_for_timeout(100)
        assert api.gets and "since=0" not in api.gets[0], api.gets
        since = int(api.gets[0].split("since=")[1].split("&")[0])
        assert since == 5000, since  # the API's last `now` (10000) minus the 5 s overlap
        print("4/6 cached list shown, incremental refresh with since=")

        # 5. API down / 500: cached markers stay, search still works, no page errors.
        for mode in ("down", "500"):
            api.mode = mode
            page.reload()
            page.wait_for_selector("#results li .hw")
            page.wait_for_function("[...document.querySelectorAll('#results .vs')].some(n => n.textContent === 'Known')")
            page.fill("#q", "먹")
            page.wait_for_timeout(300)
            assert page.locator("#results li .hw").count() > 0
            page.goto(base + "#w=가다")
            page.wait_for_selector(".vocab-box button")
            page.click(".vocab-box [data-set=learning]")  # the write fails: rolled back, message shown
            page.wait_for_selector(".vocab-msg:not(:empty)")
            assert page.get_attribute(".vocab-box [data-set=known]", "aria-pressed") == "true"
            page.goto(base + "#q=가다")
        print("5/6 API unreachable / 500: cached markers, search fine, failed save rolled back")

        # 6. 403 (not Alex's account): acts as signed out, cache dropped, search fine.
        api.mode = "403"
        page.reload()
        page.wait_for_selector("#results li .hw")
        page.wait_for_function("localStorage.getItem('korean-dict-vocab') === null")
        assert not any(page.locator("#results .vs").all_inner_texts())
        page.goto(base + "#w=가다")
        page.wait_for_selector("#entry h1")
        page.wait_for_timeout(300)
        assert page.locator(".vocab-box").count() == 0
        ctx.close()
        print("6/6 403: quietly signed-out behaviour")

        browser.close()
    assert not errors, errors
    print("all ok")


if __name__ == "__main__":
    main()

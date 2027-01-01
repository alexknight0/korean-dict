"""Word status from the vocabulary API (vocab.js), against a fake API and fake Firebase.
Never contacts the real API.

Run from the repo root:
    ~/projects/ai-tool-venv/bin/python3 tests/vocab.py
Serves the repo on http://127.0.0.1:8769/.
"""

import functools
import http.server
import json, os as os_top
import re
import threading

from playwright.sync_api import sync_playwright

PORT = 8769
FB = "https://www.gstatic.com/firebasejs/13.0.0/"
API = "https://vocab-api.alexknight0.workers.dev"
EFF = "/effective?lang=ko&probably_known=1"  # what the page asks for first
EFF_PLAIN = "/effective?lang=ko"
CORS = {"access-control-allow-origin": "*", "access-control-allow-headers": "Authorization, Content-Type", "access-control-allow-methods": "GET, PUT, POST, DELETE, OPTIONS"}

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
        self.mode = "ok"  # ok | 403 | 500 | down | effective404 (/effective missing, /words fine)
        self.families = {"공부하다": "공부", "공부": "공부"}  # member -> root
        self.loans = {"컴퓨터"}
        self.db = {
            "먹다": {"lemma": "먹다", "status": "known", "inferred": 1, "source": "base-list", "updated_at": 1000},
            "가다": {"lemma": "가다", "status": "learning", "inferred": 0, "source": "smarter-subs", "updated_at": 2000},
            "사랑": {"lemma": "사랑", "status": "unknown", "inferred": 0, "source": "smarter-subs", "updated_at": 3000},
            "공부": {"lemma": "공부", "status": "known", "inferred": 0, "source": "smarter-subs", "updated_at": 4000},
        }
        self.gets = []  # every GET path, in order (/words?since= and /effective alike; not the add-word lookups)
        self.lookups = []  # GET /words/<lemma>?lang=ko (is this word / phrase in the API? for "Add word / phrase")
        self.puts = []
        self.auth = []
        self.clock = 10000
        self.legacy = False  # an old API: ignores probably_known, no `reviews` in single reads, 404 on /delay
        self.reviews = {"사과": {"count": 6, "longest": 75.04}, "바다": {"count": 1, "longest": 61}}  # lemma -> evidence
        self.delayed = set()  # lemmas whose cutoff was delayed (no longer probably known)
        self.posts = []
        self.inc = False  # an incremental API: /effective answers carry cursor and rules, ?since= returns changed rows
        self.cursor = 100
        self.rules = 1
        self.stamps = {}  # lemma -> cursor value of its last change (status "none" = tombstone)
        self.snap = {}
        self.page = 5000  # rows per ?since= page
        self.variants = {}  # (lemma, sense) -> row, as the API's /variants stores them
        self.vgets = []  # GET /variants... paths (kept apart from self.gets)
        self.vputs = []  # (lemma, sense, body)
        self.vdeletes = []  # (lemma, sense)
        self.deletes = []  # (lemma, body) of DELETE /words/<lemma>
        self.fail_delete = False  # DELETE /words/<lemma> answers 500
        self.no_variants = False  # an old API: every /variants call answers 404
        self.fail_variants = False  # PUT/DELETE /variants answer 500 (GET still works)

    def universe(self):
        return sorted(set(self.db) | set(self.families) | set(self.families.values()) | self.loans | set(self.reviews))

    def bump(self):
        """Call after changing anything the effective answer depends on: stamps the lemmas whose status changed."""
        self.cursor += 10
        for lemma in self.universe():
            st = self.effective(lemma, True)[0]
            if self.snap.get(lemma, "none") != st:
                self.stamps[lemma] = self.cursor
            self.snap[lemma] = st

    def since_rows(self, path):
        q = dict(p.split("=", 1) for p in path.split("?", 1)[1].split("&"))
        since, after = int(q["since"]), q.get("after")
        from urllib.parse import unquote
        rows = sorted((st, l) for l, st in self.stamps.items() if st >= since and (after is None or (st, l) > (since, unquote(after))))
        more = len(rows) > self.page
        rows = rows[: self.page]
        words = []
        for st, l in rows:
            status, via, frm = self.effective(l, True)
            words.append({"lemma": l, "status": status if via != "none" else "unknown", "via": via})
        body = {"lang": "ko", "words": words, "more": more, "cursor": rows[-1][0] if more else self.cursor, "rules": self.rules, "now": self.clock, "options": {"probably_known_items": 5}}
        if more:
            body["after"] = rows[-1][1]
        return body

    def effective(self, lemma, pk=False):
        """(status, via, from) the way the API derives it: the best row of the family decides, else loanword.
        With pk, a word with review evidence that is learning or has no row is known via reviews (until delayed)."""
        st = self.effective_plain(lemma)
        if pk and lemma in self.reviews and lemma not in self.delayed and st[0] in ("learning", "none"):
            return "known", "reviews", None
        return st

    def effective_plain(self, lemma):
        root = self.families.get(lemma, lemma)
        rows = [w for w in self.db.values() if self.families.get(w["lemma"], w["lemma"]) == root]
        if rows:
            best = max(rows, key=lambda w: (not w["inferred"], w["updated_at"]))
            if best["lemma"] == lemma:
                return best["status"], "guess" if best["inferred"] else "explicit", None
            return best["status"], "family", best["lemma"]
        if lemma in self.loans:
            return "known", "loanword", None
        return "none", "none", None

    def handle_variants(self, route, req, path):
        from urllib.parse import unquote
        reply = lambda status, body: route.fulfill(status=status, headers=CORS, body=json.dumps(body), content_type="application/json")
        if self.no_variants:
            return reply(404, {"error": "not found"})
        if req.method == "GET":
            self.vgets.append(path)
            rows = sorted(self.variants.values(), key=lambda r: (r["lemma"], r["sense"]))
            return reply(200, {"lang": "ko", "variants": rows, "now": self.clock})
        if self.fail_variants:  # the API's answer when D1's free daily writes are used up
            return reply(503, {"error": "used up", "reason": "write_limit", "resets_at": 1798675200000})
        parts = path.split("?")[0].split("/")  # ["", "variants", lemma, sense]
        lemma, sense = unquote(parts[2]), parts[3]
        self.clock += 1000
        if req.method == "DELETE":
            self.vdeletes.append((lemma, sense))
            if (lemma, sense) not in self.variants:
                return reply(404, {"error": "not found"})
            del self.variants[(lemma, sense)]
            return reply(200, {"deleted": True, "now": self.clock})
        body = json.loads(req.post_data)
        self.vputs.append((lemma, sense, body))
        row = self.variants.get((lemma, sense)) or {"lemma": lemma, "sense": sense, "detail": None, "pos": None, "custom": 0}
        row = {**row, "status": body.get("status", row.get("status", "learning")), "source": body.get("source", "api"), "updated_at": body["at"]}
        for k in ("gloss", "detail", "pos", "custom"):
            if k in body:
                row[k] = body[k]
        self.variants[(lemma, sense)] = row
        return reply(200, {"applied": True, "variant": row, "now": self.clock})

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
        if path.startswith("/variants"):
            return self.handle_variants(route, req, path)
        if req.method == "GET":
            if path.startswith("/words/") and "effective=1" not in path:
                self.lookups.append(path)
            else:
                self.gets.append(path)
        if req.method == "GET" and path.startswith("/effective?"):
            if self.mode == "effective404":
                return route.fulfill(status=404, headers=CORS, body='{"error":"not found"}', content_type="application/json")
            pk = "probably_known=1" in path and not self.legacy
            if self.mode == "pk400" and "probably_known" in path:
                return route.fulfill(status=400, headers=CORS, body='{"error":"bad"}', content_type="application/json")
            if self.inc and "since=" in path:
                return route.fulfill(headers=CORS, body=json.dumps(self.since_rows(path)), content_type="application/json")
            lists = {"known": [], "learning": [], "ignored": [], "unknown": []}
            for lemma in sorted(set(self.db) | set(self.families) | set(self.families.values()) | self.loans | set(self.reviews)):
                st, _, _ = self.effective(lemma, pk)
                if st != "none":
                    lists[st].append(lemma)
            options = {"probably_known_items": 5, "probably_known_days": 60, "overrides": 0} if pk else {}
            extra = {"cursor": self.cursor, "rules": self.rules} if self.inc else {}
            return route.fulfill(headers=CORS, body=json.dumps({"lang": "ko", **lists, "now": self.clock, "options": options, **extra}), content_type="application/json")
        if req.method == "GET" and path.startswith("/words/") and "effective=1" in path:
            from urllib.parse import unquote
            lemma = unquote(path.split("?")[0].split("/words/")[1])
            pk = "probably_known=1" in path and not self.legacy
            st, via, frm = self.effective(lemma, pk)
            body = {"lang": "ko", "lemma": lemma, "status": st if via != "none" else "unknown", "via": via, "row": self.db.get(lemma), "now": self.clock}
            if frm:
                body["from"] = frm
            if pk:
                body["reviews"] = {**self.reviews.get(lemma, {"count": 0, "longest": None}), "required": 60, "items_needed": 5}
            return route.fulfill(headers=CORS, body=json.dumps(body), content_type="application/json")
        if req.method == "GET" and path.startswith("/words/") and "effective=1" not in path:
            from urllib.parse import unquote
            lemma = unquote(path.split("?")[0].split("/words/")[1])
            if lemma in self.db:
                return route.fulfill(headers=CORS, body=json.dumps({"lang": "ko", "word": self.db[lemma]}), content_type="application/json")
            return route.fulfill(status=404, headers=CORS, body='{"error":"not found"}', content_type="application/json")
        if req.method == "GET" and path.startswith("/words?") and "since=" not in path:  # a full list, e.g. ?status=learning
            want = path.split("status=")[1].split("&")[0].split(",") if "status=" in path else ["known", "learning", "ignored"]
            words = sorted((w for w in self.db.values() if w["status"] in want), key=lambda w: w["updated_at"])
            return route.fulfill(headers=CORS, body=json.dumps({"words": words, "more": False, "now": self.clock}), content_type="application/json")
        if req.method == "GET" and path.startswith("/words?"):
            since = int(path.split("since=")[1].split("&")[0])
            words = [w for w in self.db.values() if w["updated_at"] >= since]
            return route.fulfill(headers=CORS, body=json.dumps({"words": words, "more": False, "now": self.clock}), content_type="application/json")
        if req.method == "DELETE" and path.startswith("/words/"):  # the vocab API's DELETE /words/<lemma> (migration 0008): row gone, variants gone
            from urllib.parse import unquote
            lemma = unquote(path.split("?")[0].split("/words/")[1])
            self.deletes.append((lemma, json.loads(req.post_data) if req.post_data else None))
            if self.fail_delete:
                return route.fulfill(status=500, headers=CORS, body='{"error":"x"}', content_type="application/json")
            self.clock += 1000
            existed = self.db.pop(lemma, None) is not None
            for k in [k for k in self.variants if k[0] == lemma]:
                del self.variants[k]
            if self.inc:
                self.bump()
            return route.fulfill(headers=CORS, body=json.dumps({"deleted": existed, "variants_deleted": 0, "applied": True, "now": self.clock}), content_type="application/json")
        if req.method == "PUT":
            from urllib.parse import unquote
            lemma = unquote(path.split("?")[0].split("/words/")[1])
            body = json.loads(req.post_data)
            self.clock += 1000
            word = {"lemma": lemma, "status": body["status"], "inferred": 0, "source": body["source"], "updated_at": body["at"]}
            if "note" in body:
                word["note"] = body["note"] or None
            elif lemma in self.db and self.db[lemma].get("note"):
                word["note"] = self.db[lemma]["note"]
            self.db[lemma] = word
            self.puts.append((lemma, body, path))
            if self.inc:
                self.bump()
            return route.fulfill(headers=CORS, body=json.dumps({"applied": True, "word": word, "now": self.clock}), content_type="application/json")
        if req.method == "POST" and path.startswith("/words/") and "/delay?" in path:
            from urllib.parse import unquote
            self.posts.append(path)
            if self.legacy:
                return route.fulfill(status=404, headers=CORS, body='{"error":"not found"}', content_type="application/json")
            lemma = unquote(path.split("?")[0].split("/words/")[1].rsplit("/delay", 1)[0])
            self.delayed.add(lemma)
            if self.inc:
                self.bump()
            self.clock += 1000
            return route.fulfill(headers=CORS, body=json.dumps({"lemma": lemma, "delayed": True, "now": self.clock}), content_type="application/json")
        route.fulfill(status=404, headers=CORS, body="{}")


def new_page(browser, base, api, signed_in, errors, refresh_ms=None, soon_ms=200):
    ctx = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
    page = ctx.new_page()
    page.on("pageerror", lambda e: errors.append(str(e)))
    js = lambda body: (lambda route: route.fulfill(body=body, content_type="text/javascript"))
    page.route(FB + "firebase-app.js", js(FAKE_APP))
    page.route(FB + "firebase-auth.js", js(FAKE_AUTH))
    page.route(FB + "firebase-firestore-lite.js", js(FAKE_FIRESTORE))
    page.route(API + "/**", api.handle)
    page.add_init_script(f"window.VOCAB_SOON_MS = {soon_ms};")
    if refresh_ms:
        page.add_init_script(f"window.VOCAB_REFRESH_MS = {refresh_ms};")
    if signed_in:
        page.add_init_script(
            "if (!sessionStorage.getItem('init')) { sessionStorage.setItem('init', '1'); sessionStorage.setItem('fakeUser', '1');"
            " localStorage.setItem('firebase:authUser:k:korean-dict', '{}'); }"
        )
    return ctx, page


LEARN = "#entry .vocab-box [data-set=learning]"  # the Learning status button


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
        assert page.locator("#entry .vocab-box").count() == 0
        page.goto(base + "#q=먹다")
        page.wait_for_selector("#results li .hw")
        assert page.locator(".learn-row").count() == 0
        assert not page.evaluate("performance.getEntriesByType('resource').some(r => r.name.includes('firebase'))")
        ctx.close()
        print("1/17 signed out: nothing changes, SDK not loaded")

        # 2. Signed in: markers in search results, buttons on the entry page.
        api = FakeApi()
        ctx, page = new_page(browser, base, api, True, errors)
        page.goto(base + "#q=먹다")
        page.wait_for_selector("#results li .hw")
        page.wait_for_function("[...document.querySelectorAll('#results .vs')].some(n => n.textContent && n.textContent !== 'Unknown')")
        m = markers(page)
        assert "먹다:Known" in m, m
        assert api.auth and all(a == "Bearer fake-id-token" for a in api.auth), api.auth
        assert api.gets[0] == EFF, api.gets
        assert not any(g.startswith("/words?") for g in api.gets), api.gets
        # A family member (공부하다 via 공부) and a loanword without a row (컴퓨터) show Known from the effective lists.
        page.goto(base + "#q=공부하다")
        page.wait_for_function("[...document.querySelectorAll('#results .hw')].some(n => n.textContent === '공부하다')")
        page.wait_for_function("[...document.querySelectorAll('#results .vs')].some(n => n.textContent && n.textContent !== 'Unknown')")
        assert "공부하다:Known" in markers(page), markers(page)
        page.goto(base + "#q=컴퓨터")
        page.wait_for_function("[...document.querySelectorAll('#results .hw')].some(n => n.textContent === '컴퓨터')")
        page.wait_for_function("[...document.querySelectorAll('#results .vs')].some(n => n.textContent && n.textContent !== 'Unknown')")
        assert "컴퓨터:Known" in markers(page), markers(page)
        page.goto(base + "#q=먹다")
        page.wait_for_selector("#results li .hw")
        page.screenshot(path="/tmp/korean-dict-vocab-results.png")
        page.goto(base + "#w=가다")
        page.wait_for_selector("#entry .vocab-box button")
        assert page.get_attribute(LEARN, "aria-pressed") == "true"
        assert page.get_attribute("#entry .vocab-box [data-set=known]", "aria-pressed") == "false"
        print("2/17 effective lists (incl. family member, loanword), status on the entry page, Bearer token sent")

        # 3. Changing the status PUTs with source korean-dict and updates the page and the list.
        page.click("#entry .vocab-box [data-set=known]")
        page.wait_for_function("document.querySelector('#entry .vocab-box [data-set=known]')?.getAttribute('aria-pressed') === 'true'")
        page.wait_for_timeout(200)
        assert len(api.puts) == 1, api.puts
        lemma, body, path = api.puts[0]
        assert lemma == "가다" and path.endswith("?lang=ko"), (lemma, path)
        assert body["status"] == "known" and body["source"] == "korean-dict" and isinstance(body["at"], int), body
        assert api.db["가다"]["status"] == "known"
        page.screenshot(path="/tmp/korean-dict-vocab-entry.png")
        # The lists are read again after the PUT, so the new status comes back from /effective.
        for _ in range(30):
            if api.gets.count(EFF) > 1:
                break
            page.wait_for_timeout(100)
        assert api.gets.count(EFF) == 2, api.gets
        page.goto(base + "#q=가다")
        page.wait_for_function("[...document.querySelectorAll('#results .vs')].some(n => n.textContent === 'Known')")
        assert page.locator("#results .vs[data-s=known]").first.get_attribute("title") == "Known"  # from the lists now
        # A change on the root flips its family member (공부 learning -> 공부하다 Learning) after the re-read.
        page.goto(base + "#w=공부")
        page.wait_for_selector("#entry .vocab-box button")
        page.click(LEARN)
        page.wait_for_function("document.querySelector('#entry .vocab-box [data-set=learning]')?.getAttribute('aria-pressed') === 'true'")
        page.goto(base + "#q=공부하다")
        page.wait_for_function("[...document.querySelectorAll('#results .vs')].some(n => n.textContent === 'Learning')")
        assert api.puts[-1][0] == "공부" and api.puts[-1][1]["status"] == "learning"
        print("3/17 PUT {status, source: korean-dict, at}; /effective re-read after it; family member flips")

        # 4. Reload: shown from the cache at once, then the lists are read again (not ?since=).
        api.gets.clear()
        page.reload()
        page.wait_for_function("[...document.querySelectorAll('#results .vs')].some(n => n.textContent && n.textContent !== 'Unknown')")
        for _ in range(20):
            if api.gets:
                break
            page.wait_for_timeout(100)
        assert api.gets and api.gets[0] == EFF, api.gets
        assert page.evaluate("JSON.parse(localStorage.getItem('korean-dict-vocab-eff')).words.length") > 0
        page.goto(base + "#q=가다")
        page.wait_for_function("[...document.querySelectorAll('#results .vs')].some(n => n.textContent === 'Known')")
        print("4/17 cached lists shown, /effective read on load")

        # 5. API down / 500: cached markers stay, search still works, no page errors.
        for mode in ("down", "500"):
            api.mode = mode
            page.reload()
            page.wait_for_function("document.querySelector('#results li .hw')", timeout=60000)
            page.wait_for_function("[...document.querySelectorAll('#results .vs')].some(n => n.textContent === 'Known')")
            page.fill("#q", "먹")
            page.wait_for_timeout(300)
            assert page.locator("#results li .hw").count() > 0
            page.goto(base + "#w=가다")
            page.wait_for_selector("#entry .vocab-box button")
            page.click(LEARN)  # the write fails: rolled back, banner with the reason shown
            page.wait_for_selector("#save-banner:not([hidden])")
            reason = page.inner_text("#save-banner")
            assert "Couldn't save" in reason and ("connection" in reason if mode == "down" else "HTTP 500" in reason), (mode, reason)
            page.click("#save-banner .sb-close")
            assert page.get_attribute("#entry .vocab-box [data-set=known]", "aria-pressed") == "true"
            page.goto(base + "#q=가다")
        print("5/17 API unreachable / 500: cached markers, search fine, failed save rolled back")

        # 6. 403 (not Alex's account): acts as signed out, cache dropped, search fine.
        api.mode = "403"
        page.reload()
        page.wait_for_selector("#results li .hw")
        page.wait_for_function("localStorage.getItem('korean-dict-vocab') === null && localStorage.getItem('korean-dict-vocab-eff') === null")
        assert not any(page.locator("#results .vs").all_inner_texts())
        page.goto(base + "#w=가다")
        page.wait_for_selector("#entry h1")
        page.wait_for_timeout(300)
        assert page.locator("#entry .vocab-box").count() == 0
        ctx.close()
        print("6/17 403: quietly signed-out behaviour")

        # 7. "Mark as learning" on the entry page PUTs {status: learning, source: korean-dict}.
        api = FakeApi()
        ctx, page = new_page(browser, base, api, True, errors)
        page.goto(base + "#w=먹다")
        page.wait_for_selector("#entry .vocab-box button")
        assert page.get_attribute(LEARN, "aria-pressed") == "false"
        page.click(LEARN)
        page.wait_for_function("document.querySelector('#entry .vocab-box [data-set=learning]')?.getAttribute('aria-pressed') === 'true'")
        page.wait_for_timeout(200)
        assert len(api.puts) == 1 and api.puts[0][0] == "먹다", api.puts
        assert api.puts[0][1]["status"] == "learning" and api.puts[0][1]["source"] == "korean-dict", api.puts
        assert page.get_attribute(LEARN, "aria-pressed") == "true"
        # At 390 px: tappable, nothing overflows sideways.
        page.screenshot(path="/tmp/korean-dict-vocab-entry-learn.png")
        assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
        box = page.locator(LEARN).bounding_box()
        assert box["height"] >= 32, box
        order = page.evaluate("[...document.querySelectorAll('#entry .vocab-box button')].map(b => b.dataset.set)")
        assert order == ["unknown", "learning", "known"], order
        # Hover title says it was me.
        page.goto(base + "#q=먹다")
        page.wait_for_function("[...document.querySelectorAll('#results .vs')].some(n => n.textContent === 'Learning')")
        assert page.locator("#results .vs[data-s=learning]").first.get_attribute("title") == "Learning (you marked it)"
        print("7/17 Mark as learning on the entry page")

        # 8. No "+ Learning" on result rows; the entry's learn button sits to the right of the word.
        page.goto(base + "#q=사랑")
        page.wait_for_selector("#results li .hw")
        assert page.locator(".learn-row").count() == 0
        assert page.locator("#results .vs").count() > 0 and page.locator("#results .vs:empty").count() == 0  # unmarked reads as Unknown
        page.goto(base + "#w=" + "사랑")
        page.wait_for_selector(".entry-head .vocab-box button")
        h = page.locator(".entry-head h1").bounding_box(); l = page.locator(".entry-head .vocab-box").bounding_box()
        assert page.locator(".vocab-reason, .learn-btn, .vocab-label").count() == 0
        assert l["x"] > h["x"] + h["width"] - 1 and abs((l["y"] + l["height"] / 2) - (h["y"] + h["height"] / 2)) < h["height"], (h, l)
        print("8/17 no row buttons, learn button beside the word")
        ctx.close()

        # 9. /effective 404: quietly falls back to /words?since=, markers still shown, then incremental.
        api = FakeApi()
        api.mode = "effective404"
        ctx, page = new_page(browser, base, api, True, errors)
        page.goto(base + "#q=먹다")
        page.wait_for_selector("#results li .hw")
        page.wait_for_function("[...document.querySelectorAll('#results .vs')].some(n => n.textContent && n.textContent !== 'Unknown')")
        assert "먹다:Known" in markers(page), markers(page)
        assert api.gets[0] == EFF and api.gets[1] == EFF_PLAIN and api.gets[2].startswith("/words?lang=ko&since=0"), api.gets
        assert page.locator(".vocab-msg:not(:empty)").count() == 0
        assert page.locator("#results .vs[data-s=known]").first.get_attribute("title").endswith("(guessed from the base list)")
        api.gets.clear()
        page.reload()
        page.wait_for_function("[...document.querySelectorAll('#results .vs')].some(n => n.textContent === 'Known')")
        for _ in range(30):
            if any(g.startswith("/words?") for g in api.gets):
                break
            page.wait_for_timeout(100)
        since = int([g for g in api.gets if g.startswith("/words?")][0].split("since=")[1].split("&")[0])
        assert since == 5000, (since, api.gets)  # the API's last `now` (10000) minus the 5 s overlap
        # Marking still works in the fallback (and no reason text is requested).
        page.goto(base + "#w=가다")
        page.wait_for_selector("#entry .vocab-box button")
        page.click("#entry .vocab-box [data-set=known]")
        page.wait_for_function("document.querySelector('#entry .vocab-box [data-set=known]')?.getAttribute('aria-pressed') === 'true'")
        assert not any("effective=1" in g for g in api.gets), api.gets
        ctx.close()
        print("9/17 /effective 404: falls back to /words?since= quietly")

        # 10. Reason text, and refresh on focus only after the interval.
        api = FakeApi()
        ctx, page = new_page(browser, base, api, True, errors, refresh_ms=1500)
        page.goto(base + "#w=공부하다")
        page.wait_for_selector("#entry .vocab-box")
        page.wait_for_function("document.querySelector('#entry .vocab-box [data-set=known]')?.getAttribute('aria-pressed') === 'true'")
        page.goto(base + "#w=컴퓨터")
        page.wait_for_function("document.querySelector('#entry .vocab-box [data-set=known]')?.getAttribute('aria-pressed') === 'true'")
        page.goto(base + "#w=먹다")
        page.wait_for_function("document.querySelector('#entry .vocab-box [data-set=known]')?.getAttribute('aria-pressed') === 'true'")
        page.goto(base + "#w=가다")
        page.wait_for_function("document.querySelector('#entry .vocab-box [data-set=learning]')?.getAttribute('aria-pressed') === 'true'")
        page.goto(base + "#w=없는말")
        page.wait_for_selector("#entry")
        page.wait_for_timeout(300)
        effective_gets = lambda: api.gets.count(EFF)
        n = effective_gets()
        page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        page.wait_for_timeout(300)
        assert effective_gets() == n, "refreshed on focus too early"
        page.wait_for_timeout(1500)
        page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        for _ in range(20):
            if effective_gets() > n:
                break
            page.wait_for_timeout(100)
        assert effective_gets() == n + 1, api.gets
        ctx.close()
        print("10/17 reason text on entry pages, refresh on focus after the interval")

        # 11. Known through reviews: shown as known with the reason line; Learning PUTs then POSTs delay.
        api = FakeApi()
        ctx, page = new_page(browser, base, api, True, errors)
        page.goto(base + "#q=사과")
        page.wait_for_function("[...document.querySelectorAll('#results .vs')].some(n => n.textContent && n.textContent !== 'Unknown')")
        assert "사과:Known" in markers(page), markers(page)
        assert api.gets[0] == EFF, api.gets
        page.goto(base + "#w=사과")
        page.wait_for_function("document.querySelector('#entry .vocab-box [data-set=known]')?.getAttribute('aria-pressed') === 'true'")
        page.goto(base + "#w=바다")
        page.wait_for_function("document.querySelector('#entry .vocab-box [data-set=known]')?.getAttribute('aria-pressed') === 'true'")
        page.goto(base + "#w=사과")
        page.wait_for_selector("#entry .vocab-box button")
        page.click(LEARN)
        page.wait_for_function("document.querySelector('#entry .vocab-box [data-set=learning]')?.getAttribute('aria-pressed') === 'true'")
        for _ in range(30):
            if api.posts and api.gets.count(EFF) >= 2:
                break
            page.wait_for_timeout(100)
        assert api.puts[-1][0] == "사과" and api.puts[-1][1]["status"] == "learning", api.puts
        assert api.posts == ["/words/%EC%82%AC%EA%B3%BC/delay?lang=ko"], api.posts
        assert "사과" in api.delayed
        page.wait_for_timeout(300)
        assert page.get_attribute(LEARN, "aria-pressed") == "true"  # the forced re-read shows it as learning
        page.goto(base + "#q=사과")
        page.wait_for_function("[...document.querySelectorAll('#results .vs')].some(n => n.textContent === 'Learning')")
        # A word that is not known (사랑): no delay call.
        n = len(api.posts)
        page.goto(base + "#w=사랑")
        page.wait_for_selector("#entry .vocab-box button")
        page.click(LEARN)
        page.wait_for_function("document.querySelector('#entry .vocab-box [data-set=learning]')?.getAttribute('aria-pressed') === 'true'")
        page.wait_for_timeout(200)
        assert len(api.posts) == n, api.posts
        # A second probably-known word marked from its entry page does the same.
        page.goto(base + "#w=바다")
        page.wait_for_selector("#entry .vocab-box button")
        page.locator(LEARN).click()
        page.wait_for_function("document.querySelector('#entry .vocab-box [data-set=learning]')?.getAttribute('aria-pressed') === 'true'")
        for _ in range(30):
            if len(api.posts) > n:
                break
            page.wait_for_timeout(100)
        assert api.posts[-1].startswith("/words/%EB%B0%94%EB%8B%A4/delay"), api.posts
        ctx.close()
        print("11/17 probably known via reviews: marker, reason line, Learning delays the cutoff")

        # 12. An old API (ignores probably_known, 404 on delay): nothing breaks, no reason change.
        api = FakeApi()
        api.legacy = True
        ctx, page = new_page(browser, base, api, True, errors)
        page.goto(base + "#q=먹다")
        page.wait_for_function("[...document.querySelectorAll('#results .vs')].some(n => n.textContent && n.textContent !== 'Unknown')")
        assert "먹다:Known" in markers(page), markers(page)
        assert api.gets[0] == EFF, api.gets
        page.goto(base + "#w=먹다")
        page.wait_for_function("document.querySelector('#entry .vocab-box [data-set=known]')?.getAttribute('aria-pressed') === 'true'")
        assert not any("probably_known" in g for g in api.gets if g.startswith("/words/")), api.gets  # no-pk remembered
        page.goto(base + "#w=사과")
        page.wait_for_selector("#entry .vocab-box button")
        page.wait_for_timeout(300)
        page.click(LEARN)
        page.wait_for_function("document.querySelector('#entry .vocab-box [data-set=learning]')?.getAttribute('aria-pressed') === 'true'")
        page.wait_for_timeout(300)
        assert api.puts[-1][0] == "사과" and not api.posts, (api.puts, api.posts)
        assert page.locator(".vocab-msg:not(:empty)").count() == 0
        ctx.close()
        # A Worker answering 400 to the parameter: retried once without it, still no /words?since= fallback.
        api = FakeApi()
        api.mode = "pk400"
        ctx, page = new_page(browser, base, api, True, errors)
        page.goto(base + "#q=먹다")
        page.wait_for_function("[...document.querySelectorAll('#results .vs')].some(n => n.textContent === 'Known')")
        assert api.gets[:2] == [EFF, EFF_PLAIN], api.gets
        assert not any(g.startswith("/words?") for g in api.gets), api.gets
        ctx.close()
        print("12/17 old API: plain lists, no reason line change, silent missing delay; 400 retried plain")

        # 13. 403 on a probably_known read still acts as signed out.
        api = FakeApi()
        ctx, page = new_page(browser, base, api, True, errors)
        page.goto(base + "#q=먹다")
        page.wait_for_function("[...document.querySelectorAll('#results .vs')].some(n => n.textContent && n.textContent !== 'Unknown')")
        api.mode = "403"
        page.reload()
        page.wait_for_function("localStorage.getItem('korean-dict-vocab-eff') === null")
        ctx.close()
        print("13/17 403 unchanged")

        since = lambda api: [g for g in api.gets if "since=" in g]
        full = lambda api: [g for g in api.gets if g == EFF]
        wait_for = lambda cond: [page.wait_for_timeout(100) for _ in range(40) if not cond()]
        stored = "JSON.parse(localStorage.getItem('korean-dict-vocab-eff'))"

        # 14. Incremental API: full read once, cursor stored and sent, changed rows applied (tombstone too).
        api = FakeApi()
        api.inc = True
        api.bump()
        ctx, page = new_page(browser, base, api, True, errors, refresh_ms=300)
        page.goto(base + "#q=컴퓨터")
        page.wait_for_function("[...document.querySelectorAll('#results .vs')].some(n => n.textContent && n.textContent !== 'Unknown')")
        assert api.gets[0] == EFF and not since(api), api.gets
        st = page.evaluate(stored)
        assert st["cursor"] == api.cursor and st["rules"] == 1 and st["pk"] == 1, st
        n = len(st["words"])
        api.loans.discard("컴퓨터")  # a tombstone
        api.db["사랑"] = {"lemma": "사랑", "status": "known", "inferred": 0, "source": "x", "updated_at": 9000}
        old = api.cursor
        api.bump()
        page.wait_for_timeout(400)
        page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        wait_for(lambda: since(api))
        assert since(api) == [f"/effective?lang=ko&probably_known=1&format=rows&since={old}"], api.gets
        assert len(full(api)) == 1, api.gets  # no second full read
        wait_for(lambda: page.evaluate(stored)["cursor"] == api.cursor)
        st = page.evaluate(stored)
        assert dict(st["words"]).get("사랑") == "known" and "컴퓨터" not in dict(st["words"]) and len(st["words"]) == n - 1, st
        assert dict(st["words"]).get("먹다") == "known"  # untouched rows are kept
        page.goto(base + "#q=사랑")
        page.wait_for_function("[...document.querySelectorAll('#results .vs')].some(n => n.textContent === 'Known')")
        # A reload sends the saved cursor straight away.
        api.gets.clear()
        page.reload()
        wait_for(lambda: api.gets)
        assert api.gets[0].endswith(f"&format=rows&since={api.cursor}"), api.gets
        ctx.close()
        print("14/17 incremental: full read once, cursor stored and sent, rows and tombstones applied")

        # 15. Paging (`more`/`after`), then a rules change, an old cursor and a missing cursor each force a full read.
        api = FakeApi()
        api.inc = True
        api.bump()
        ctx, page = new_page(browser, base, api, True, errors, refresh_ms=100)
        page.goto(base + "#q=먹다")
        page.wait_for_function("[...document.querySelectorAll('#results .vs')].some(n => n.textContent && n.textContent !== 'Unknown')")
        api.page = 1
        api.db["가다"]["status"] = "known"; api.db["사랑"]["status"] = "learning"
        api.bump()
        page.wait_for_timeout(200)
        page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        wait_for(lambda: len(since(api)) >= 2)
        assert "&after=" in since(api)[1], since(api)
        wait_for(lambda: dict(page.evaluate(stored)["words"]).get("사랑") == "learning")
        assert len(full(api)) == 1, api.gets
        # rules changed on the server: the since answer is dropped and the list is read in full
        api.rules = 2
        api.bump()
        page.wait_for_timeout(200)
        page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        wait_for(lambda: len(full(api)) == 2)
        assert len(full(api)) == 2, api.gets
        wait_for(lambda: page.evaluate(stored)["rules"] == 2)
        assert page.evaluate(stored)["rules"] == 2
        # a cursor saved more than 30 days ago
        page.evaluate("(() => { const s = JSON.parse(localStorage.getItem('korean-dict-vocab-eff')); s.at = Date.now() - 31 * 864e5; localStorage.setItem('korean-dict-vocab-eff', JSON.stringify(s)); })()")
        api.gets.clear()
        page.reload()
        wait_for(lambda: api.gets)
        assert api.gets == [EFF], api.gets
        ctx.close()
        print("15/17 paging with after; rules change and 30-day-old cursor force a full read")

        # 16. Old-shape API (no cursor): the whole set is replaced each time, nothing is stored for ?since=.
        api = FakeApi()
        ctx, page = new_page(browser, base, api, True, errors, refresh_ms=100)
        page.goto(base + "#q=먹다")
        page.wait_for_function("[...document.querySelectorAll('#results .vs')].some(n => n.textContent && n.textContent !== 'Unknown')")
        assert page.evaluate(stored)["cursor"] is None
        api.loans.discard("컴퓨터")
        api.gets.clear()
        page.wait_for_timeout(200)
        page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        wait_for(lambda: api.gets)
        wait_for(lambda: "컴퓨터" not in dict(page.evaluate(stored)["words"]))
        assert api.gets == [EFF] and not since(api), api.gets
        assert "컴퓨터" not in dict(page.evaluate(stored)["words"])
        ctx.close()
        print("16/17 old-shape answers: full lists replaced, no cursor kept")

        # 17. A burst of 5 marks: markers change at once, one /effective request follows the last.
        api = FakeApi()
        api.inc = True
        api.bump()
        ctx, page = new_page(browser, base, api, True, errors, soon_ms=600)
        page.goto(base + "#q=먹다")
        page.wait_for_function("[...document.querySelectorAll('#results .vs')].some(n => n.textContent && n.textContent !== 'Unknown')")
        page.wait_for_timeout(300)
        api.gets.clear()
        page.evaluate("Promise.all(['가다', '사랑', '공부', '바다', '사과'].map((w) => Vocab.set(w, 'known')))")
        assert page.evaluate("Vocab.status('사랑')") == "known"  # the local marker is immediate
        wait_for(lambda: len(api.puts) == 5)
        assert len(api.puts) == 5
        assert not [g for g in api.gets if g.startswith("/effective")], api.gets  # still waiting for the debounce
        wait_for(lambda: any(g.startswith("/effective") for g in api.gets))
        page.wait_for_timeout(1000)
        effs = [g for g in api.gets if g.startswith("/effective")]
        assert len(effs) == 1 and "since=" in effs[0], api.gets
        ctx.close()
        print("17/17 burst of 5 marks: immediate markers, one /effective request")

        # 18. Home page hanja tip: a hanja in a learning word that is also in a known word; tapping opens its page with
        #     your words with it as chips. Signed out: nothing.
        api = FakeApi()
        api.db["공장"] = {"lemma": "공장", "status": "learning", "inferred": 0, "source": "smarter-subs", "updated_at": 5000}  # 工場; 공부 (工夫) is known
        # An older learning word with a hanja in a known word too: 학원 (學院) learning since 1000, 학교 (學校) known.
        api.db["학원"] = {"lemma": "학원", "status": "learning", "inferred": 0, "source": "smarter-subs", "updated_at": 1000}
        api.db["학교"] = {"lemma": "학교", "status": "known", "inferred": 0, "source": "smarter-subs", "updated_at": 1000}
        ctx, page = new_page(browser, base, api, True, errors)
        page.goto(base + "#")
        page.wait_for_selector(".top-home .tip:not(.tip-loading)", timeout=30000)
        assert page.inner_text(".tip-hz") == "工", page.inner_text(".top-home")  # the fresher learning word (공장) wins over 학원
        line = page.inner_text(".top-home .tip-text")
        assert "공장" in line and "공부" in line and "공" in line, line
        page.screenshot(path="/tmp/korean-dict-hanja-tip.png", clip={"x": 0, "y": 0, "width": 390, "height": 200})
        page.evaluate("localStorage.setItem('korean-dict-settings', JSON.stringify({bottomBar: true}))")
        page.reload()
        page.wait_for_selector(".top-home .tip:not(.tip-loading)")
        page.wait_for_timeout(300)
        fit = page.evaluate("(() => { const r = document.querySelector('#top-row').getBoundingClientRect(); const t = document.querySelector('.top-home').getBoundingClientRect(); return [r.top, r.bottom, t.top, t.bottom]; })()")
        assert fit[2] >= fit[0] - 1 and fit[3] <= fit[1] + 1, fit  # fits in the room the bar leaves
        page.screenshot(path="/tmp/korean-dict-hanja-tip-bottom.png", clip={"x": 0, "y": 0, "width": 390, "height": 140})
        page.click(".top-home .tip")
        page.wait_for_selector(".hanja-mine .mine-chip")
        assert page.inner_text(".hanja-title h1") == "工"
        chips = page.locator(".hanja-mine .mine-chip").all_inner_texts()
        assert chips[:1] == ["공장"] and "공부" in chips, chips  # learning first, then known
        page.go_back()
        page.wait_for_selector(".top-home .tip:not(.tip-loading)")
        # Next visit: the last tip is drawn at once from the cache, before the API answers.
        assert page.evaluate("JSON.parse(localStorage.getItem('korean-dict-tip')).ch") == "工"
        api.mode = "down"
        page.reload()
        page.wait_for_function("document.querySelector('.tip-hz')?.textContent === '工'", timeout=3000)
        api.mode = "ok"
        page.reload()
        page.wait_for_selector(".top-home .tip:not(.tip-loading)")
        page.click(".tip-next")  # ↻: the next one
        page.wait_for_function("document.querySelector('.tip-hz')?.textContent === '學'")
        ctx.close()
        ctx = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
        page = ctx.new_page()
        page.goto(base + "#")
        page.wait_for_selector("#results")
        page.wait_for_timeout(500)
        assert page.locator(".top-home .tip").count() == 0
        ctx.close()
        print("18/19 home hanja tip (signed in), page with your words, none when signed out")

        # 19. "Add as a word / phrase": a phrase the API doesn't have is PUT as learning and gets a status toggle;
        #     one it already has is left alone. Signed out: no such option.
        api = FakeApi()
        ctx, page = new_page(browser, base, api, True, errors)
        page.goto(base + "#q=자체 휴강")
        page.wait_for_selector(".add-word .opt-add")
        page.click(".add-word .opt-add")
        page.wait_for_selector(".add-word .note-input")  # asks what it means first (for Malmun's cards)
        page.fill(".add-word .note-input", "class cancelled by the lecturer")
        page.click(".add-word .note-form button")
        page.wait_for_selector(".add-word .vocab-box")
        assert len(api.puts) == 1 and api.puts[0][0] == "자체 휴강" and api.puts[0][1]["status"] == "learning" and api.puts[0][1]["source"] == "korean-dict", api.puts
        assert api.puts[0][1]["note"] == "class cancelled by the lecturer", api.puts
        assert "class cancelled by the lecturer" in page.inner_text(".add-word .note-line")
        # Edit the meaning later: keeps the status, sends the new note.
        page.click(".add-word .note-line .link")
        page.fill(".add-word .note-input", "class cancelled on the lecturer's own decision")
        page.click(".add-word .note-form button")
        page.wait_for_selector(".add-word .note-line")
        assert api.puts[-1][1]["note"] == "class cancelled on the lecturer's own decision" and api.puts[-1][1]["status"] == "learning", api.puts
        assert "Added to your words" in page.inner_text(".add-word")
        assert page.get_attribute(".add-word [data-set=learning]", "aria-pressed") == "true"
        page.click(".add-word [data-set=known]")  # then mark it as you like
        page.wait_for_function("document.querySelector('.add-word [data-set=known]').getAttribute('aria-pressed') === 'true'")
        assert api.puts[-1][0] == "자체 휴강" and api.puts[-1][1]["status"] == "known" and "note" not in api.puts[-1][1], api.puts  # a status change leaves the note alone
        page.goto(base + "#q=가다")  # a dictionary entry you have marked: the button stays, greyed out, not expanded
        page.wait_for_selector('#results[data-query="가다"] .add-word .opt-add')
        page.wait_for_timeout(800)
        assert page.locator(".add-word .opt-add").is_disabled() and page.locator(".add-word .vocab-box").count() == 0
        # a dictionary entry with no mark of yours is not addable either (mark it on its page); a new phrase is
        page.goto(base + "#q=학교")
        page.wait_for_function("document.querySelector('#results[data-query=\"학교\"] .hw')")
        assert page.locator(".add-word .opt-add").is_disabled(), "an exact dictionary entry should not be addable"
        page.goto(base + "#q=자체 휴강 둘")
        page.wait_for_function("document.querySelector('#results').dataset.query === '자체 휴강 둘'")
        page.wait_for_timeout(500)
        assert page.locator(".add-word .opt-add").is_enabled()
        n = len(api.puts)
        ctx.close()
        # Another device (fresh page, same API): the phrase added above shows as added, nothing to click.
        ctx, page = new_page(browser, base, api, True, errors)
        page.goto(base + "#q=자체 휴강")
        page.wait_for_selector('#results[data-query="자체 휴강"] .add-word .vocab-box')
        assert "Already in your words" in page.inner_text(".add-word")
        assert page.get_attribute(".add-word [data-set=known]", "aria-pressed") == "true"  # the status set on the first device
        assert "own decision" in page.inner_text(".add-word .note-line")  # and the meaning
        # The normal search lists it too, under "Your words", with its meaning; a tap opens its added box.
        page.goto(base + "#q=자체")
        page.wait_for_selector(".your-words li a", timeout=5000)
        yw = page.inner_text(".your-words")
        assert "Your words" in yw and "자체 휴강" in yw, yw
        page.wait_for_function("document.querySelector('.your-words .gloss').textContent.includes('own decision')")
        assert page.locator(".your-words li").count() == 1  # dictionary words are not repeated there
        page.click(".your-words li a")
        page.wait_for_selector('#results[data-query="자체 휴강"] .add-word .vocab-box')
        # A word another app put in the API as unknown, which the dictionary doesn't have: the same added view.
        api.db["존맛탱"] = {"lemma": "존맛탱", "status": "unknown", "inferred": 0, "source": "smarter-subs", "updated_at": 5000}
        page.goto(base + "#q=존맛탱")
        page.wait_for_selector('#results[data-query="존맛탱"] .add-word .vocab-box')
        assert page.get_attribute(".add-word [data-set=unknown]", "aria-pressed") == "true"
        ctx.close()
        ctx = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
        page = ctx.new_page()
        page.goto(base + "#q=자체 휴강")
        page.wait_for_selector("#results .opt-spell")
        assert page.locator(".opt-add").count() == 0
        ctx.close()
        # Remove: asks first (Cancel sends nothing), Delete sends DELETE /words/<lemma> (not an ignored PUT), the Add button comes back,
        # a failing DELETE rolls back with a message, and adding again works.
        ctx, page = new_page(browser, base, api, True, errors)
        page.goto(base + "#q=자체 휴강")
        page.wait_for_selector('#results[data-query="자체 휴강"] .add-word .remove-word')
        puts_before = len(api.puts)
        page.click(".add-word .remove-word")
        page.wait_for_selector(".add-word .confirm-row")
        ctext = page.inner_text(".add-word .confirm-row")
        assert "자체 휴강" in ctext and "Malmun" in ctext and "cards, sentences and review history" in ctext, ctext
        assert page.locator(".add-word .remove-word:visible").count() == 0
        for scheme in ("light", "dark"):
            page.emulate_media(color_scheme=scheme)
            page.screenshot(path=os_top.path.expanduser(f"~/.agents/tasks/malmun-delete-words/shots/dict-delete-confirm-{scheme}.png"))
        page.emulate_media(color_scheme="light")
        page.click(".add-word .confirm-no")
        assert page.locator(".add-word .confirm-row").count() == 0 and page.locator(".add-word .remove-word:visible").count() == 1
        assert not api.deletes and len(api.puts) == puts_before and "자체 휴강" in api.db, (api.deletes, len(api.puts), puts_before)
        api.fail_delete = True
        page.click(".add-word .remove-word")
        page.click(".add-word .confirm-yes")
        page.wait_for_selector("#save-banner:not([hidden])")
        btext = page.inner_text("#save-banner")
        assert "Couldn't remove" in btext and "server had an error (HTTP 500: x)" in btext, btext
        page.click("#save-banner .sb-close")
        assert page.locator("#save-banner").is_hidden()
        assert page.locator(".add-word .vocab-box").count() == 1 and "자체 휴강" in api.db, "a failing DELETE leaves the word shown as added"
        api.fail_delete = False
        page.click(".add-word .confirm-yes")
        page.wait_for_selector(".add-word .opt-add:not([disabled])")
        assert api.deletes[-1][0] == "자체 휴강" and api.deletes[-1][1]["source"] == "korean-dict" and isinstance(api.deletes[-1][1]["at"], int), api.deletes
        assert len(api.puts) == puts_before and "자체 휴강" not in api.db, "removing no longer writes an ignored row"
        page.goto(base + "#q=자체")
        page.goto(base + "#q=자체 휴강")  # still not shown as added
        page.wait_for_selector('#results[data-query="자체 휴강"] .add-word .opt-add')
        page.wait_for_timeout(800)
        assert page.locator(".add-word .vocab-box").count() == 0 and page.locator(".add-word .opt-add").is_enabled()
        page.click(".add-word .opt-add")
        page.wait_for_selector(".add-word .note-input")
        page.click(".add-word .note-form button")
        page.wait_for_selector(".add-word .vocab-box")
        assert api.puts[-1][1]["status"] == "learning" and "Added to your words" in page.inner_text(".add-word"), api.puts[-1]
        ctx.close()
        print("19/19 add a word / phrase, shown as added when it exists (synced through the API), remove and add again")

        # 20. Separate meanings (variants): "Learn this meaning separately" on an entry page, synced through /variants.
        import os
        shots = os.path.expanduser("~/.tmp/korean-dict-shots")
        os.makedirs(shots, exist_ok=True)
        BOX = "#entry .variant-box:not([hidden])"
        api = FakeApi()
        # signed out: no boxes, no /variants request
        ctx, page = new_page(browser, base, api, False, errors)
        page.goto(base + "#w=사과")
        page.wait_for_selector("#entry h1")
        page.wait_for_timeout(500)
        assert page.locator(BOX).count() == 0 and page.locator("#entry .variant-custom:not([hidden])").count() == 0
        assert not api.vgets and not api.auth
        ctx.close()
        # signed in: one button per meaning that has an id and an English gloss
        ctx, page = new_page(browser, base, api, True, errors)
        page.goto(base + "#w=사과")
        page.wait_for_selector(BOX + " .variant-add", state="attached")
        senses = page.eval_on_selector_all("#entry .variant-box", "els => els.map(e => e.dataset.sense)")
        assert all(re.fullmatch(r"(kr\d+\.\d+|od\d+)", x) for x in senses), senses
        assert any(x.startswith("kr") for x in senses), senses
        assert api.vgets and api.vgets[0] == "/variants?lang=ko", api.vgets
        assert page.locator("#entry .variant-custom:not([hidden])").count() == 1
        page.screenshot(path=shots + "/variants-button.png")
        first = page.locator(BOX + " .variant-add").first
        sense = first.evaluate("b => b.closest('.variant-box').dataset.sense")
        gloss = first.evaluate("b => b.closest('.variant-box').dataset.gloss")
        assert first.is_hidden()  # tucked in the ⋮ menu
        page.click(f'#entry .variant-box[data-sense="{sense}"] .variant-menu')
        first.click()
        page.wait_for_selector(f'#entry .variant-box[data-sense="{sense}"] .variant-added')
        assert "Added as a separate word" in page.inner_text(f'#entry .variant-box[data-sense="{sense}"]')
        assert page.get_attribute(f'#entry .variant-box[data-sense="{sense}"] [data-set=learning]', "aria-pressed") == "true"
        assert len(api.vputs) == 1, api.vputs
        vl, vs, vb = api.vputs[0]
        assert (vl, vs) == ("사과", sense) and vb["status"] == "learning" and vb["gloss"] == gloss and vb["source"] == "korean-dict" and isinstance(vb["at"], int), api.vputs
        assert vb.get("detail") and not vb["custom"], vb
        assert not api.puts, api.puts  # never /words
        page.screenshot(path=shots + "/variants-added.png")
        # another device (a fresh browser context, same API): shown as added after load
        ctx2, page2 = new_page(browser, base, api, True, errors)
        page2.goto(base + "#w=사과")
        page2.wait_for_selector(f'#entry .variant-box[data-sense="{sense}"] .variant-added')
        assert page2.locator(BOX + " .variant-add").count() == len(senses) - 1
        # Known toggle, then reload (cache) and Remove
        page2.click(f'#entry .variant-box[data-sense="{sense}"] [data-set=known]')
        page2.wait_for_function("(s) => document.querySelector(`#entry .variant-box[data-sense=\"${s}\"] [data-set=known]`)?.getAttribute('aria-pressed') === 'true'", arg=sense)
        assert api.vputs[-1][1] == sense and api.vputs[-1][2]["status"] == "known" and "gloss" not in api.vputs[-1][2], api.vputs[-1]
        assert api.variants[("사과", sense)]["status"] == "known"
        page2.wait_for_function("JSON.parse(localStorage.getItem('korean-dict-variants') || '{\"rows\":[]}').rows.some(r => r.status === 'known')")  # saved once the PUT answered
        page2.reload()
        page2.wait_for_selector(f'#entry .variant-box[data-sense="{sense}"] .variant-added')
        assert page2.get_attribute(f'#entry .variant-box[data-sense="{sense}"] [data-set=known]', "aria-pressed") == "true"
        assert page2.evaluate("JSON.parse(localStorage.getItem('korean-dict-variants')).rows.length") == 1
        page2.click(f'#entry .variant-box[data-sense="{sense}"] .variant-remove')
        page2.wait_for_selector(f'#entry .variant-box[data-sense="{sense}"] .confirm-row')
        assert "separate meaning" in page2.inner_text(f'#entry .variant-box[data-sense="{sense}"] .confirm-row') and not api.vdeletes
        page2.click(f'#entry .variant-box[data-sense="{sense}"] .confirm-no')
        assert not api.vdeletes and page2.locator(f'#entry .variant-box[data-sense="{sense}"] .variant-remove:visible').count() == 1
        page2.click(f'#entry .variant-box[data-sense="{sense}"] .variant-remove')
        page2.click(f'#entry .variant-box[data-sense="{sense}"] .confirm-yes')
        page2.wait_for_selector(f'#entry .variant-box[data-sense="{sense}"] .variant-add', state="attached")
        assert api.vdeletes == [("사과", sense)] and not api.variants, api.vdeletes
        ctx2.close()
        # the first device sees the removal on its next read (reload)
        page.reload()
        page.wait_for_selector(f'#entry .variant-box[data-sense="{sense}"] .variant-add', state="attached")
        # a write the API refuses is rolled back with a message
        api.fail_variants = True
        page.click(f'#entry .variant-box[data-sense="{sense}"] .variant-menu')
        page.click(f'#entry .variant-box[data-sense="{sense}"] .variant-add')
        page.wait_for_selector("#save-banner:not([hidden])")
        btext = page.inner_text("#save-banner")
        assert "Couldn't save" in btext and "used up today's free writes" in btext and "Saving works again at" in btext, btext
        page.screenshot(path="/tmp/korean-dict-save-banner.png")
        page.click("#save-banner .sb-close")
        assert page.locator(f'#entry .variant-box[data-sense="{sense}"] .variant-added').count() == 0 and not api.variants
        api.fail_variants = False
        ctx.close()
        # a word with only one meaning: no ⋮ (음악 has one meaning with an English gloss)
        ctx, page = new_page(browser, base, api, True, errors)
        page.goto(base + "#w=음악")
        page.wait_for_selector("#entry .variant-box", state="attached")
        page.wait_for_timeout(500)
        assert page.locator("#entry .variant-menu:visible").count() == 0, page.locator("#entry .variant-box").count()
        ctx.close()
        print("20a/20 variants: buttons per meaning, added state, synced to another device, Known, Remove, rollback, none for one meaning")

        # own meaning: id c<base36 fnv1a>, listed under the title with its toggle and Remove
        ctx, page = new_page(browser, base, api, True, errors)
        page.goto(base + "#w=사과")
        page.wait_for_selector("#entry .variant-custom-open")
        page.click("#entry .variant-custom-open")
        page.fill("#entry .variant-custom .note-input", "to apologise")
        page.press("#entry .variant-custom .note-input", "Enter")
        page.wait_for_selector("#entry .variant-custom-list .variant-added")
        want = page.evaluate("Vocab.customSense('to apologise')")
        assert re.fullmatch(r"c[0-9a-z]{1,7}", want), want
        cl, cs, cb = api.vputs[-1]
        assert (cl, cs) == ("사과", want) and cb["custom"] == 1 and cb["gloss"] == "to apologise" and cb["status"] == "learning" and "detail" not in cb, api.vputs[-1]
        page.screenshot(path=shots + "/variants-custom.png")
        page.reload()
        page.wait_for_selector("#entry .variant-custom-list .variant-added")
        assert "to apologise" in page.inner_text("#entry .variant-custom-list")
        page.click("#entry .variant-custom-list .variant-remove")
        page.click("#entry .variant-custom-list .confirm-yes")
        page.wait_for_function("document.querySelectorAll('#entry .variant-custom-list .variant-box').length === 0")
        assert api.vdeletes[-1] == ("사과", want) and not api.variants
        # the id is the 32-bit FNV-1a of the NFC bytes in base 36 (checked against a reference computed here)
        h = 0x811C9DC5
        for b in "to apologise".encode():
            h = ((h ^ b) * 0x01000193) & 0xFFFFFFFF
        n, digits = h, ""
        while n:
            n, r = divmod(n, 36)
            digits = "0123456789abcdefghijklmnopqrstuvwxyz"[r] + digits
        assert want == "c" + digits, (want, digits)
        ctx.close()
        print("20b/20 own meaning: custom id, listed, survives reload, Remove")

        # 403: acts as signed out (boxes gone, cache cleared); an old API (404): boxes hidden, the rest works
        api.variants[("사과", "kr66371.1")] = {"lemma": "사과", "sense": "kr66371.1", "gloss": "apple", "detail": None, "pos": None, "status": "learning", "custom": 0}
        ctx, page = new_page(browser, base, api, True, errors)
        page.goto(base + "#w=사과")
        page.wait_for_selector("#entry .variant-box .variant-added")
        api.mode = "403"
        page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        page.evaluate("Vocab.start()")
        page.wait_for_function("document.querySelectorAll('#entry .variant-box:not([hidden])').length === 0")
        assert page.evaluate("localStorage.getItem('korean-dict-variants')") is None
        ctx.close()
        api.mode = "ok"
        api.no_variants = True
        ctx, page = new_page(browser, base, api, True, errors)
        page.goto(base + "#w=사과")
        page.wait_for_selector("#entry .vocab-box button")
        page.wait_for_timeout(600)
        assert page.locator(BOX).count() == 0 and page.locator("#entry .variant-custom:not([hidden])").count() == 0
        assert page.locator("#entry .vocab-msg:not(:empty)").count() == 0
        page.click(LEARN)
        page.wait_for_function("document.querySelector('#entry .vocab-box [data-set=learning]')?.getAttribute('aria-pressed') === 'true'")
        ctx.close()
        api.no_variants = False
        print("20c/20 403 clears the variants, an old API (404) hides the buttons and nothing breaks")

        browser.close()
    assert not errors, errors
    print("all ok")


if __name__ == "__main__":
    main()

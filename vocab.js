// The user's word status (known / learning / unknown) from Alex's vocabulary API
// (https://vocab-api.alexknight0.workers.dev, repo ~/projects/vocab-api), shared with the
// Smarter Subtitles extension. Only active while signed in (the Firebase sign-in from ai.js);
// signed out, nothing here runs and the site looks as before. Every failure is swallowed:
// the API being down or answering 403 must never break search.
//
// The whole Korean list is kept in localStorage and refreshed with ?since=, so result rows
// need no per-word request. Words are keyed by their dictionary headword (lemma); rows of the
// site have a key without spaces/hyphens, so lookups go through Dict.toKey(lemma).
"use strict";

const Vocab = (() => {
  const API = window.VOCAB_API || "https://vocab-api.alexknight0.workers.dev";
  const CACHE = "korean-dict-vocab";
  const SOURCE = "korean-dict";
  const OVERLAP_MS = 5000; // re-read a little before the last sync time (the API says to)
  const REFRESH_MS = 60000; // at most one background refresh a minute
  const STATUSES = ["known", "learning", "unknown"]; // what the buttons set

  let loadAI = null; // () => Promise<ai.js module>, set by init()
  let words = new Map(); // lemma -> {status, inferred, at}
  let byKey = new Map(); // toKey(lemma) -> status (the most recently changed lemma wins)
  let now = 0; // the API's clock at the last sync
  let active = false;
  let lastRefresh = 0;
  let running = null;
  const listeners = new Set();

  /** The lemma sent to the API for an entry: its headword, without the ^ and - marks. */
  const lemmaOf = (display) => String(display).replace(/\^/g, " ").replace(/-/g, "").replace(/\s+/g, " ").trim().normalize("NFC");
  const keyOf = (lemma) => lemma.replace(/[\s^-]/g, "");

  /** The sign-in is stored by Firebase in localStorage; its presence is the cheap "signed in" hint. */
  function hintSignedIn() {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k.startsWith("firebase:authUser:") && k.endsWith(":korean-dict")) return true;
      }
    } catch {}
    return false;
  }

  function rebuild() {
    byKey = new Map();
    const rows = [...words].sort((a, b) => a[1].at - b[1].at);
    for (const [lemma, w] of rows) byKey.set(keyOf(lemma), w);
  }

  function save() {
    try {
      localStorage.setItem(CACHE, JSON.stringify({ now, words: [...words].map(([l, w]) => [l, w.status, w.inferred ? 1 : 0, w.at]) }));
    } catch {}
  }

  function load() {
    try {
      const c = JSON.parse(localStorage.getItem(CACHE) || "null");
      if (!c || !Array.isArray(c.words)) return;
      words = new Map(c.words.map(([l, status, inferred, at]) => [l, { status, inferred: !!inferred, at }]));
      now = Number(c.now) || 0;
      rebuild();
    } catch {}
  }

  function clear() {
    active = false;
    words = new Map();
    byKey = new Map();
    now = 0;
    try { localStorage.removeItem(CACHE); } catch {}
    changed();
  }

  function changed() {
    for (const fn of listeners) {
      try { fn(); } catch (err) { console.warn("vocab:", err); }
    }
  }

  async function token() {
    const ai = await loadAI();
    const user = await ai.currentUser();
    if (!user) return null;
    return ai.getToken(user);
  }

  async function call(path, init = {}) {
    const t = await token();
    if (!t) return null;
    return fetch(API + path, { ...init, headers: { ...(init.headers || {}), Authorization: "Bearer " + t } });
  }

  /** Reads what changed since the last sync (everything the first time). Never throws. */
  function refresh(force = false) {
    if (!active || !loadAI) return Promise.resolve();
    if (running) return running;
    if (!force && Date.now() - lastRefresh < REFRESH_MS) return Promise.resolve();
    running = (async () => {
      try {
        let since = now ? Math.max(0, now - OVERLAP_MS) : 0;
        let newNow = now;
        let any = false;
        for (let page = 0; page < 10; page++) {
          const res = await call(`/words?lang=ko&since=${since}&limit=20000`);
          if (!res) return clear(); // signed out
          if (res.status === 403) return clear(); // not an allowed account: act as signed out
          if (!res.ok) return;
          const body = await res.json();
          for (const w of body.words || []) {
            words.set(w.lemma, { status: w.status, inferred: !!w.inferred, at: w.updated_at });
            any = true;
          }
          newNow = body.now || newNow;
          if (!body.more || !body.words?.length) break;
          const last = body.words[body.words.length - 1].updated_at;
          if (last <= since) break;
          since = last;
        }
        now = newNow;
        lastRefresh = Date.now();
        rebuild();
        save();
        if (any) changed();
      } catch {
        // offline / API down: keep showing the cached list
      } finally {
        running = null;
      }
    })();
    return running;
  }

  return {
    STATUSES,
    lemmaOf,
    /** Call once with the function that loads ai.js. Starts at once when a sign-in is remembered. */
    init(loader) {
      loadAI = loader;
      if (hintSignedIn()) this.start();
      else try { localStorage.removeItem(CACHE); } catch {}
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") refresh();
      });
    },
    /** Signed in (also called right after a sign-in): show the cached list, then sync. */
    start() {
      if (!loadAI) return;
      if (!active) {
        active = true;
        load();
        changed();
      }
      refresh(true);
    },
    on(fn) { listeners.add(fn); },
    get active() { return active; },
    /** The status of the entry with this key ("known" | "learning" | "unknown" | "ignored"), or "" for none. */
    status(key) { return active ? byKey.get(key)?.status || "" : ""; },
    /** True when the status was a guess (the base list), not something Alex marked. */
    inferred(key) { return active ? !!byKey.get(key)?.inferred : false; },
    /** Sets a word's status. Updates the list at once; rolls back and rejects if the API refuses. */
    async set(display, status) {
      const lemma = lemmaOf(display);
      const before = words.get(lemma);
      const at = Date.now();
      words.set(lemma, { status, inferred: false, at });
      rebuild();
      changed();
      try {
        const res = await call(`/words/${encodeURIComponent(lemma)}?lang=ko`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status, source: SOURCE, at }),
        });
        if (!res || !res.ok) throw new Error(res ? "HTTP " + res.status : "signed out");
        const body = await res.json();
        if (body.word) words.set(lemma, { status: body.word.status, inferred: !!body.word.inferred, at: body.word.updated_at });
        rebuild();
        save();
        changed();
      } catch (err) {
        if (before) words.set(lemma, before); else words.delete(lemma);
        rebuild();
        changed();
        throw err;
      }
    },
  };
})();

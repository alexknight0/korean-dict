// The user's word status (known / learning / unknown) from Alex's vocabulary API
// (https://vocab-api.alexknight0.workers.dev, repo ~/projects/vocab-api), shared with the
// Smarter Subtitles extension. Only active while signed in (the Firebase sign-in from ai.js);
// signed out, nothing here runs and the site looks as before. Every failure is swallowed:
// the API being down or answering 403 must never break search.
//
// The effective statuses (GET /effective: explicit marks, the base list, word families and loanwords
// already applied) are kept in localStorage and refreshed on load, on focus after 5 minutes and
// after changes (a burst of marks gives one refresh, 2 s after the last), so result rows need no
// per-word request. The first read is the full list; when the API answers with a `cursor` later reads
// are `?since=<cursor>` (only changed rows, tombstones included). A different `rules` number, a missing
// cursor or a cursor older than 30 days means a full read again. An answer without `cursor` (old API)
// replaces the whole set as before. If /effective is missing or fails, the old whole-list ?since=
// sync is used quietly for the session. Words are keyed by their dictionary headword (lemma); rows of the
// site have a key without spaces/hyphens, so lookups go through Dict.toKey(lemma).
//
// Separate meanings ("variants": one meaning of a word learned as its own word, GET/PUT/DELETE /variants,
// vocab-api migration 0007) are a second, small list: all of them are read in full on the same triggers as the
// word lists and kept in localStorage. A 403 clears it like the word lists; a 404 (an API without variants)
// hides the feature for the session; other failures keep the cached list. Variants never touch /words.
"use strict";

const Vocab = (() => {
  const API = window.VOCAB_API || "https://vocab-api.alexknight0.workers.dev";
  const CACHE = "korean-dict-vocab"; // old explicit list (the fallback cache)
  const CACHE_EFF = "korean-dict-vocab-eff"; // {now, at, cursor, rules, pk, words: [[lemma, status]]} (older: {now, at, lists})
  const CACHE_VAR = "korean-dict-variants"; // {at, rows: [{lemma, sense, gloss, detail, pos, status, custom}]}
  const CACHE_PRIO = "korean-dict-priority"; // {lemma: [priority, auto 1|0]}: shown at once, then checked with the API
  const PRIO_KEEP = 2000; // newest entries kept
  const SOURCE = "korean-dict";
  const OVERLAP_MS = 5000; // re-read a little before the last sync time (the API says to)
  const REFRESH_MS = 60000; // fallback (?since=): at most one background refresh a minute
  const EFF_MS = Number(window.VOCAB_REFRESH_MS) || 5 * 60 * 1000; // effective: refresh on focus after 5 min
  const SOON_MS = Number(window.VOCAB_SOON_MS) || 2000; // after a mark: refresh this long after the last one
  const MAX_CURSOR_AGE_MS = 30 * 24 * 3600 * 1000; // an older cursor: read the full list again
  const LISTS = ["known", "learning", "ignored", "unknown"];
  const STATUSES = ["known", "learning", "unknown"]; // what the buttons set

  let loadAI = null; // () => Promise<ai.js module>, set by init()
  let words = new Map(); // lemma -> {status, inferred, at}
  let byKey = new Map(); // toKey(lemma) -> status (the most recently changed lemma wins)
  let eff = null; // effective statuses lemma -> status from the last read, or null
  let effCursor = null; // the API's cursor for ?since= (null: the API gave none, always read in full)
  let effRules = null; // the API's `rules` number the cursor belongs to
  let effPk = false; // whether eff was read with probably_known=1
  let soonTimer = null;
  let mode = "explicit"; // what byKey was built from: "effective" | "explicit"
  let useFallback = false; // /effective failed: use ?since= for the rest of the session
  const own = new Map(); // lemma -> {status, at, done}: my taps, shown until a later read includes them
  const marked = new Set(); // keys I marked this session (for the tooltip)
  const reasons = new Map(); // lemma -> Promise<string>
  const looked = new Map(); // lemma -> Promise<{exists, status}|null>: the API's own row for a word (add word / phrase)
  let learningAt = null; // Promise<Map key -> when it became learning>, for the home page hanja tip (once a session)
  const viaOf = new Map(); // lemma -> the `via` of its last single-word read ("reviews" = probably known through reviews)
  let noPk = false; // the API has no probably_known support (learned this session): stop asking
  let noPriority = false; // GET /priority-default answered 404 (an API without learning priorities): the priority control stays hidden
  let noDelay = false; // POST /words/<lemma>/delay is missing (404): stop calling it
  let now = 0; // the API's clock at the last ?since= sync
  let effNow = 0; // ... and at the last /effective read
  let variantRows = new Map(); // "lemma\n sense" -> variant row from /variants
  const variantBusy = new Map(); // same key -> number of my writes in flight (a read must not undo them)
  let noVariants = false; // GET /variants answered 404 (an old API): the feature is off
  let active = false;
  let lastRefresh = 0;
  let running = null;
  const listeners = new Set();

  /** The lemma sent to the API for an entry: its headword, without the ^ and - marks. */
  const lemmaOf = (display) => String(display).replace(/\^/g, " ").replace(/-/g, "").replace(/\s+/g, " ").trim().normalize("NFC");
  const keyOf = (lemma) => lemma.replace(/[\s^-]/g, "");
  const vkey = (lemma, sense) => lemma + "\n" + sense;
  /** Id of a meaning of your own: "c" + base 36 of the 32-bit FNV-1a of its NFC text (stays the same when the text is edited elsewhere). */
  function customSense(text) {
    let h = 0x811c9dc5;
    for (const b of new TextEncoder().encode(String(text).normalize("NFC").trim())) h = Math.imul(h ^ b, 0x01000193) >>> 0;
    return "c" + h.toString(36);
  }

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
    if (mode === "effective" && eff) {
      for (const [lemma, st] of eff) byKey.set(keyOf(lemma), { status: st, inferred: false, at: 0 });
    } else {
      const rows = [...words].sort((a, b) => a[1].at - b[1].at);
      for (const [lemma, w] of rows) byKey.set(keyOf(lemma), w);
    }
    for (const [lemma, o] of own) byKey.set(keyOf(lemma), { status: o.status, inferred: false, at: o.at });
  }

  /** After a successful read that began at `startedAt`: my taps it can already include are dropped. */
  function dropOwn(startedAt) {
    for (const [lemma, o] of own) if (o.done && o.done <= startedAt) own.delete(lemma);
  }

  function save() {
    try {
      localStorage.setItem(CACHE, JSON.stringify({ now, words: [...words].map(([l, w]) => [l, w.status, w.inferred ? 1 : 0, w.at]) }));
    } catch {}
  }

  function saveEff() {
    try {
      localStorage.setItem(CACHE_EFF, JSON.stringify({ now: effNow, at: lastRefresh, cursor: effCursor, rules: effRules, pk: effPk ? 1 : 0, words: [...eff] }));
    } catch {}
  }

  function load() {
    try {
      const c = JSON.parse(localStorage.getItem(CACHE) || "null");
      if (c && Array.isArray(c.words)) {
        words = new Map(c.words.map(([l, status, inferred, at]) => [l, { status, inferred: !!inferred, at }]));
        now = Number(c.now) || 0;
      }
    } catch {}
    try {
      const e = JSON.parse(localStorage.getItem(CACHE_EFF) || "null");
      if (e && Array.isArray(e.words)) {
        eff = new Map(e.words);
        effCursor = Number.isFinite(e.cursor) ? e.cursor : null;
        effRules = Number.isFinite(e.rules) ? e.rules : null;
        effPk = !!e.pk;
        effNow = Number(e.now) || 0;
        lastRefresh = Number(e.at) || 0;
        mode = "effective";
      } else if (e && e.lists && typeof e.lists === "object") { // cache of an older version: shown now, read in full next
        eff = new Map();
        for (const st of LISTS) for (const lemma of e.lists[st] || []) eff.set(lemma, st);
        effNow = Number(e.now) || 0;
        mode = "effective";
      }
    } catch {}
    try {
      const v = JSON.parse(localStorage.getItem(CACHE_VAR) || "null");
      if (v && Array.isArray(v.rows)) variantRows = new Map(v.rows.filter((r) => r && r.lemma && r.sense).map((r) => [vkey(r.lemma, r.sense), r]));
    } catch {}
    rebuild();
  }

  function saveVariants() {
    try {
      localStorage.setItem(CACHE_VAR, JSON.stringify({ at: Date.now(), rows: [...variantRows.values()] }));
    } catch {}
  }

  /** Reads every variant (GET /variants?lang=ko). Never throws; 403 acts as signed out, 404 turns the feature off. */
  async function readVariants() {
    if (!active || noVariants) return;
    try {
      const res = await call("/variants?lang=ko");
      if (!res) return;
      if (res.status === 403) return clear();
      if (res.status === 404) { noVariants = true; variantRows = new Map(); changed(); return; }
      if (!res.ok) return;
      const body = await res.json();
      if (!body || !Array.isArray(body.variants)) return;
      const next = new Map(body.variants.map((r) => [vkey(r.lemma, r.sense), r]));
      for (const k of variantBusy.keys()) { // a write of mine is in flight: keep what I show for it
        if (variantRows.has(k)) next.set(k, variantRows.get(k)); else next.delete(k);
      }
      variantRows = next;
      saveVariants();
      changed();
    } catch {
      // offline / API down: keep showing the cached list
    }
  }

  // Learning priorities seen before, so the row shows the number straight away (on reopen too) instead of after
  // the sign-in token and one or two API reads.
  let prio = null;
  function prioMap() {
    if (!prio) {
      prio = new Map();
      try { for (const [l, v] of Object.entries(JSON.parse(localStorage.getItem(CACHE_PRIO) || "{}"))) prio.set(l, v); } catch {}
    }
    return prio;
  }
  function rememberPriority(lemma, priority, auto) {
    if (!Number.isInteger(priority)) return;
    const m = prioMap();
    m.delete(lemma); // re-insert: newest last
    m.set(lemma, [priority, auto ? 1 : 0]);
    while (m.size > PRIO_KEEP) m.delete(m.keys().next().value);
    try { localStorage.setItem(CACHE_PRIO, JSON.stringify(Object.fromEntries(m))); } catch {}
  }

  function forgetPriority(lemma) {
    if (prioMap().delete(lemma)) try { localStorage.setItem(CACHE_PRIO, JSON.stringify(Object.fromEntries(prio))); } catch {}
  }

  function clear() {
    try { localStorage.removeItem(CACHE_PRIO); } catch {}
    prio = null;
    active = false;
    words = new Map();
    byKey = new Map();
    eff = null;
    effCursor = null;
    effRules = null;
    effPk = false;
    clearTimeout(soonTimer);
    soonTimer = null;
    mode = "explicit";
    useFallback = false;
    lastRefresh = 0;
    own.clear();
    marked.clear();
    reasons.clear();
    viaOf.clear();
    noPk = false;
    noDelay = false;
    now = 0;
    effNow = 0;
    variantRows = new Map();
    variantBusy.clear();
    noVariants = false;
    try { localStorage.removeItem(CACHE); localStorage.removeItem(CACHE_EFF); localStorage.removeItem(CACHE_VAR); } catch {}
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

  /** The Error for a failed write, with `reason`: a sentence saying why, for the "Couldn't save" banner.
      res null = no sign-in token. Reads the API's {error, reason, resets_at} body when there is one. */
  async function writeError(res) {
    const err = new Error(res ? "HTTP " + res.status : "signed out");
    if (!res) {
      err.reason = "You're signed out. Sign in again (open the chat) and try again.";
      return err;
    }
    const body = await res.json().catch(() => ({}));
    err.status = res.status;
    if ((body.reason === "write_limit" || body.reason === "read_limit") && Number.isFinite(body.resets_at)) {
      const at = new Date(body.resets_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
      err.reason = `The vocabulary database has used up today's free ${body.reason === "write_limit" ? "writes" : "reads"} (Cloudflare free tier). Saving works again at ${at}.`;
    } else if (res.status === 401) err.reason = "Your sign-in has expired. Reload the page and try again.";
    else if (res.status === 403) err.reason = "This Google account isn't allowed to change the vocabulary.";
    else if (res.status >= 500) err.reason = `The vocabulary server had an error (HTTP ${res.status}${body.error ? ": " + body.error : ""}).`;
    else err.reason = `The vocabulary server refused it (HTTP ${res.status}${body.error ? ": " + body.error : ""}).`;
    return err;
  }

  /** A sentence saying why a write failed (any error: API, offline, ...). */
  function failReason(err) {
    if (err?.reason) return err.reason;
    if (err instanceof TypeError || (typeof navigator !== "undefined" && navigator.onLine === false))
      return "Couldn't reach the vocabulary server. Check your connection and try again.";
    return err?.message ? `Something went wrong (${err.message}).` : "Something went wrong.";
  }

  /** GET /effective with probably_known (dropped for good when the API refuses it). `extra` is appended to the query. */
  async function effGet(extra) {
    let res = await call("/effective?lang=ko" + (noPk ? "" : "&probably_known=1") + extra);
    if (res && !noPk && (res.status === 400 || res.status === 404)) {
      noPk = true; // retry once without the parameter
      res = await call("/effective?lang=ko" + extra);
    }
    return res;
  }

  /** One full read: replaces the set. Resolves "ok", "signed-out" or "failed". */
  async function readFull(startedAt) {
    const res = await effGet("");
    if (!res) { clear(); return "signed-out"; }
    if (res.status === 403) { clear(); return "signed-out"; }
    if (!res.ok) return "failed";
    const body = await res.json();
    // An old API ignores the parameter and answers the plain lists (no options.probably_known_items).
    if (!noPk && body && body.options?.probably_known_items === undefined) noPk = true;
    if (!body || !LISTS.every((k) => Array.isArray(body[k] || []))) return "failed";
    const next = new Map();
    for (const k of LISTS) for (const lemma of body[k] || []) next.set(lemma, k);
    eff = next;
    const hasCursor = Number.isFinite(body.cursor);
    effCursor = hasCursor ? body.cursor : null; // no cursor: an old API, read in full every time
    effRules = hasCursor && Number.isFinite(body.rules) ? body.rules : null;
    effPk = !noPk;
    finishRead(startedAt, body);
    return "ok";
  }

  /** Reads the rows changed since the cursor (following `more`). Resolves "ok", "full" (read in full instead), "signed-out" or "failed". */
  async function readSince(startedAt) {
    const next = new Map(eff);
    let since = effCursor, after = "", cursor = effCursor, last = null;
    for (let page = 0; page < 50; page++) {
      const res = await effGet(`&format=rows&since=${since}` + (after ? "&after=" + encodeURIComponent(after) : ""));
      if (!res) { clear(); return "signed-out"; }
      if (res.status === 403) { clear(); return "signed-out"; }
      if (!res.ok) return "failed";
      if (effPk !== !noPk) return "full"; // the probably_known setting changed under the cursor
      const body = await res.json();
      if (!body || !Array.isArray(body.words) || !Number.isFinite(body.cursor)) return "full";
      if (body.rules !== effRules) return "full"; // rules changed: the cursor says nothing about them
      for (const w of body.words) {
        if (w.via === "none") next.delete(w.lemma);
        else next.set(w.lemma, w.status);
      }
      cursor = body.cursor;
      last = body;
      if (!body.more || !body.words.length) {
        eff = next;
        effCursor = cursor;
        finishRead(startedAt, last);
        return "ok";
      }
      since = body.cursor;
      after = body.after || body.words[body.words.length - 1].lemma;
    }
    return "failed";
  }

  function finishRead(startedAt, body) {
    effNow = body.now || effNow;
    mode = "effective";
    lastRefresh = Date.now();
    dropOwn(startedAt);
    reasons.clear();
    viaOf.clear();
    rebuild();
    saveEff();
    changed();
  }

  /** Reads the effective statuses: only what changed when a valid cursor is saved, else everything. Resolves "ok", "signed-out" (cleared) or "failed" (use the old path). Never throws. */
  async function readEffective() {
    const startedAt = Date.now();
    try {
      const usable = eff && mode === "effective" && Number.isFinite(effCursor) && Number.isFinite(effRules) && effPk === !noPk && Date.now() - lastRefresh < MAX_CURSOR_AGE_MS;
      if (usable) {
        const r = await readSince(startedAt);
        if (r !== "full") return r;
      }
      return await readFull(startedAt);
    } catch {
      return "failed";
    }
  }

  /** The old path: everything changed since the last sync (everything the first time). Never throws. */
  async function readExplicit() {
    const startedAt = Date.now();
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
      mode = "explicit";
      dropOwn(startedAt);
      rebuild();
      save();
      if (any) changed();
    } catch {
      // offline / API down: keep showing the cached list
    }
  }

  /** Brings the lists up to date. Never throws. */
  function refresh(force = false) {
    if (!active || !loadAI) return Promise.resolve();
    if (running) return running;
    if (!force && Date.now() - lastRefresh < (useFallback ? REFRESH_MS : EFF_MS)) return Promise.resolve();
    running = (async () => {
      try {
        if (!useFallback) {
          const r = await readEffective();
          if (r === "failed") {
            if (!active) return;
            useFallback = true; // quietly: the old path for the rest of the session
            await readExplicit();
          }
        } else {
          await readExplicit();
        }
        await readVariants();
      } finally {
        running = null;
      }
    })();
    return running;
  }

  /** After a change: read again so family effects show (marking 공부하다 known makes 공부 known).
   *  Trailing debounce: a burst of marks gives one read, SOON_MS after the last. */
  function refreshSoon() {
    if (useFallback) return;
    clearTimeout(soonTimer);
    soonTimer = setTimeout(async () => {
      soonTimer = null;
      if (running) await running;
      await refresh(true);
    }, SOON_MS);
  }

  function reason(display) {
    const lemma = lemmaOf(display);
    if (!active || useFallback) return Promise.resolve("");
    if (!reasons.has(lemma)) {
      reasons.set(lemma, (async () => {
        try {
          const res = await call(`/words/${encodeURIComponent(lemma)}?lang=ko&effective=1` + (noPk ? "" : "&probably_known=1"));
          if (!res || !res.ok) { reasons.delete(lemma); return ""; }
          const b = await res.json();
          viaOf.set(lemma, b.via);
          if (b.via === "reviews") {
            const n = Number(b.reviews?.count), days = Math.round(Number(b.reviews?.longest) * 10) / 10;
            if (!(n >= 0) || !(days >= 0)) return "";
            return `probably known: ${n} ${n === 1 ? "sentence" : "sentences"} reviewed, longest interval ${days} days`;
          }
          if (b.via === "explicit") return "you marked it";
          if (b.via === "guess") return "guessed from the base list";
          if (b.via === "family") return "family of " + (b.from || "a related word");
          if (b.via === "loanword") return "loanword (assumed known)";
          return "";
        } catch {
          reasons.delete(lemma);
          return "";
        }
      })());
    }
    return reasons.get(lemma);
  }

  /** Asks the API to push the probably-known cutoff past this word's reviews. Silent on any failure. */
  async function delay(lemma) {
    try {
      const res = await call(`/words/${encodeURIComponent(lemma)}/delay?lang=ko`, { method: "POST" });
      if (res && res.status === 404) noDelay = true;
    } catch {}
  }

  /** Applies a variant change at once (`row` null removes it), sends it, and puts the old state back if that fails. */
  async function writeVariant(lemma, sense, row, method, body) {
    const k = vkey(lemma, sense);
    const before = variantRows.get(k);
    variantBusy.set(k, (variantBusy.get(k) || 0) + 1);
    if (row) variantRows.set(k, row); else variantRows.delete(k);
    changed();
    try {
      const res = await call(`/variants/${encodeURIComponent(lemma)}/${encodeURIComponent(sense)}?lang=ko`, {
        method,
        ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, at: Date.now() }) } : {}),
      });
      if (!res || (!res.ok && !(method === "DELETE" && res.status === 404))) throw await writeError(res);
      if (res.ok && method === "PUT") {
        const b = await res.json().catch(() => null);
        if (b && b.variant && variantRows.has(k)) variantRows.set(k, b.variant);
      }
      saveVariants();
      changed();
    } catch (err) {
      if (before) variantRows.set(k, before); else variantRows.delete(k);
      changed();
      throw err;
    } finally {
      const n = (variantBusy.get(k) || 1) - 1;
      if (n) variantBusy.set(k, n); else variantBusy.delete(k);
    }
  }

  return {
    STATUSES,
    lemmaOf,
    /** Every word the lists have a status for: Map key -> status (for the home page statistics). */
    all() {
      const out = new Map();
      for (const [k, v] of byKey) out.set(k, v.status);
      return out;
    },
    /** Call once with the function that loads ai.js. Starts at once when a sign-in is remembered. */
    init(loader) {
      loadAI = loader;
      if (hintSignedIn()) this.start();
      else try { localStorage.removeItem(CACHE); localStorage.removeItem(CACHE_EFF); localStorage.removeItem(CACHE_VAR); } catch {}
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
    inferred(key) { return active && mode === "explicit" ? !!byKey.get(key)?.inferred : false; },
    /** True when I marked this entry myself this session. */
    mine(key) { return active && marked.has(key); },
    /** Why the word has its status ("family of 공부", ...): "" when unknown, unavailable or on failure. */
    reason,
    failReason,
    /** Adds a word or phrase of your own (one the dictionary may not have): when the API has no row for it
        yet, it is saved as learning; when it has one, nothing changes. Resolves {added, lemma}. */
    async addWord(display, note = "") {
      const lemma = lemmaOf(display);
      if (!lemma) throw new Error("nothing to add");
      looked.delete(lemma); // ask the API now, not the saved answer
      const row = await this.lookup(display);
      if (!row) throw Object.assign(new Error("couldn't reach the API"), { reason: "Couldn't reach the vocabulary server to check the word. Check your connection and try again." });
      if (row.exists && row.status !== "ignored") return { added: false, lemma, note: row.note || "" };
      await this.set(display, "learning", note);
      return { added: true, lemma, note };
    },
    /** True unless the API said it has no /variants (then the "learn this meaning separately" buttons are hidden). */
    get variantsAvailable() { return active && !noVariants; },
    customSense,
    /** The variant (separate meaning) of this word with this sense id: {lemma, sense, gloss, detail, pos, status, custom}, or null. */
    variant(display, sense) { return active ? variantRows.get(vkey(lemmaOf(display), sense)) || null : null; },
    /** Every variant of this word, in the order the API gave them (sorted by sense). */
    variants(display) {
      const lemma = lemmaOf(display);
      return active ? [...variantRows.values()].filter((r) => r.lemma === lemma) : [];
    },
    /** Learns one meaning of a word as its own word: PUT /variants/<lemma>/<sense> as learning. `info` is {gloss, detail?, pos?, custom?}.
        Shown at once, rolled back and rejected if the API refuses. */
    addVariant(display, sense, info) {
      const lemma = lemmaOf(display);
      const row = { lemma, sense, gloss: String(info.gloss).trim().slice(0, 120), status: "learning", custom: info.custom ? 1 : 0, source: SOURCE };
      if (info.detail) row.detail = String(info.detail).trim().slice(0, 300);
      if (info.pos) row.pos = String(info.pos).slice(0, 20);
      const body = { status: "learning", gloss: row.gloss, custom: row.custom, source: SOURCE, ...(row.detail ? { detail: row.detail } : {}), ...(row.pos ? { pos: row.pos } : {}) };
      return writeVariant(lemma, sense, row, "PUT", body);
    },
    /** Changes a separate meaning's status (learning / known). Same rules as addVariant. */
    setVariantStatus(display, sense, status) {
      const lemma = lemmaOf(display);
      const cur = variantRows.get(vkey(lemma, sense));
      if (!cur) return Promise.reject(new Error("no such meaning"));
      return writeVariant(lemma, sense, { ...cur, status }, "PUT", { status, source: SOURCE });
    },
    /** Deletes a separate meaning (DELETE /variants/<lemma>/<sense>; the word itself is untouched). */
    removeVariant(display, sense) {
      return writeVariant(lemmaOf(display), sense, null, "DELETE", null);
    },
    /** When each learning word was marked (key -> ms), newest marks matter for the hanja tip. One read a session. */
    learningTimes() {
      if (!active) return Promise.resolve(new Map());
      learningAt ||= (async () => {
        const out = new Map();
        try {
          const res = await call("/words?lang=ko&status=learning&limit=5000");
          if (res && res.ok) for (const w of (await res.json()).words || []) out.set(keyOf(w.lemma), w.updated_at || 0);
        } catch {}
        return out;
      })();
      return learningAt;
    },
    /** Deletes a word or phrase you added for good: DELETE /words/<lemma> (the vocab API removes the row, its note and its separate
        meanings, and tells the other apps: the extension clears its mark, Malmun deletes the word's cards, sentences and review
        history). Updates the list at once; rolls back and rejects if the API refuses. The caller asks for confirmation first. */
    async removeWord(display) {
      const lemma = lemmaOf(display);
      const before = words.get(lemma);
      const beforeOwn = own.get(lemma);
      const beforeMarked = marked.has(keyOf(lemma));
      words.delete(lemma);
      own.delete(lemma);
      marked.delete(keyOf(lemma));
      reasons.delete(lemma);
      looked.delete(lemma);
      learningAt = null;
      rebuild();
      changed();
      try {
        const res = await call(`/words/${encodeURIComponent(lemma)}?lang=ko`, {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ source: SOURCE, at: Date.now() }),
        });
        if (!res || !res.ok) throw await writeError(res);
        for (const k of [...variantRows.keys()]) if (k.startsWith(vkey(lemma, ""))) variantRows.delete(k); // its separate meanings went with it
        rebuild();
        save();
        changed();
        refreshSoon();
      } catch (err) {
        if (before) words.set(lemma, before);
        if (beforeOwn) own.set(lemma, beforeOwn);
        if (beforeMarked) marked.add(keyOf(lemma));
        rebuild();
        changed();
        throw err;
      }
    },
    /** Changes (or, with "", clears) the note on a word you added: what it means, for Malmun's cards. Keeps its status. */
    async setNote(display, note) {
      const lemma = lemmaOf(display);
      const row = await this.lookup(display);
      const status = row?.status || byKey.get(keyOf(lemma))?.status || "learning";
      await this.set(display, status, note);
    },
    /** The API's own row for a word or phrase: {exists, status}, or null when signed out or the API fails.
        Saved per lemma until you change it, so searching again costs nothing. This is how a word added on
        another device shows up as added here. */
    lookup(display) {
      const lemma = lemmaOf(display);
      if (!active || !lemma) return Promise.resolve(null);
      if (!looked.has(lemma)) {
        looked.set(lemma, (async () => {
          try {
            const res = await call(`/words/${encodeURIComponent(lemma)}?lang=ko`);
            if (res && res.ok) {
              const b = await res.json();
              return { exists: true, status: b.word?.status || b.status, note: b.word?.note ?? b.note ?? "" };
            }
            if (res && res.status === 404) return { exists: false };
          } catch {}
          looked.delete(lemma);
          return null;
        })());
      }
      return looked.get(lemma);
    },
    /** The learning priority to show for a word: {priority 1..10, auto} (auto = the computed default, not chosen by Alex), or null
        when signed out, the API has no priorities (404 on /priority-default, remembered for the session) or anything fails.
        Reads the stored value from the word's row first (it may be one Alex chose), else GET /priority-default. */
    /** Words in your vocabulary whose key starts with `prefix` (keys without spaces): [{lemma, key, status}],
        ignored ones left out. Includes words the dictionary doesn't have (ones you added). Instant, local. */
    prefixWords(prefix) {
      if (!active || !prefix) return [];
      const out = new Map();
      const lemmas = mode === "effective" && eff ? eff.keys() : words.keys();
      for (const lemma of [...lemmas, ...own.keys()]) {
        const key = keyOf(lemma);
        if (!key.startsWith(prefix) || out.has(key)) continue;
        const status = byKey.get(key)?.status;
        if (!status || status === "ignored") continue;
        out.set(key, { lemma, key, status });
      }
      return [...out.values()];
    },
    /** The last priority seen for this word ({priority, auto}) from this device's cache, or null. Instant. */
    cachedPriority(display) {
      if (!active || noPriority) return null;
      const v = prioMap().get(lemmaOf(display));
      return v ? { priority: v[0], auto: !!v[1] } : null;
    },
    async priorityInfo(display) {
      const lemma = lemmaOf(display);
      if (!active || noPriority || !lemma) return null;
      const enc = encodeURIComponent(lemma);
      try {
        const res = await call(`/words/${enc}?lang=ko`);
        if (res && res.ok) {
          const b = await res.json(); const w = b.word || b; // the API answers the row itself (older shape: {word})
          if (Number.isInteger(w.priority)) {
            const auto = w.priority_source !== "user";
            rememberPriority(lemma, w.priority, auto);
            return { priority: w.priority, auto };
          }
        }
        const def = await call(`/priority-default?lemma=${enc}`);
        if (!def) return null;
        if (def.status === 404) { noPriority = true; return null; }
        if (!def.ok) return null;
        const p = (await def.json()).priority;
        if (!Number.isInteger(p)) return null;
        rememberPriority(lemma, p, true);
        return { priority: p, auto: true };
      } catch {
        return null;
      }
    },
    /** Saves a chosen priority (1..10): PUT /words/<lemma>/priority. Resolves the saved number; rejects on any failure
        (the caller keeps the old value). */
    async setPriority(display, n) {
      const lemma = lemmaOf(display);
      const res = await call(`/words/${encodeURIComponent(lemma)}/priority?lang=ko`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ priority: n, source: SOURCE, at: Date.now() }),
      });
      if (!res || !res.ok) throw await writeError(res);
      const b = await res.json().catch(() => ({}));
      const saved = Number.isInteger(b.priority) ? b.priority : n;
      rememberPriority(lemma, saved, false);
      return saved;
    },
    /** Sets a word's status (and, when `note` is a string, its note). Updates the list at once; rolls back and
        rejects if the API refuses. */
    async set(display, status, note = null) {
      const lemma = lemmaOf(display);
      // Known only through reviews and now marked learning: the API is told to delay the cutoff afterwards.
      let viaReviews = false;
      if (status === "learning" && !noPk && !noDelay && !useFallback && byKey.get(keyOf(lemma))?.status === "known") {
        await reason(display);
        viaReviews = viaOf.get(lemma) === "reviews";
      }
      looked.delete(lemma);
      forgetPriority(lemma); // a new status can mean a new default; the PUT's answer brings it
      if (status === "learning" || byKey.get(keyOf(lemma))?.status === "learning") learningAt = null;
      const before = words.get(lemma);
      const beforeOwn = own.get(lemma);
      const at = Date.now();
      const entry = { status, at, done: 0 };
      own.set(lemma, entry);
      words.set(lemma, { status, inferred: false, at });
      marked.add(keyOf(lemma));
      reasons.delete(lemma);
      rebuild();
      changed();
      try {
        const res = await call(`/words/${encodeURIComponent(lemma)}?lang=ko`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status, source: SOURCE, at, ...(typeof note === "string" ? { note } : {}) }),
        });
        if (!res || !res.ok) throw await writeError(res);
        const body = await res.json();
        entry.done = Date.now();
        if (body.word) words.set(lemma, { status: body.word.status, inferred: !!body.word.inferred, at: body.word.updated_at });
        if (Number.isInteger(body.word?.priority)) rememberPriority(lemma, body.word.priority, body.word.priority_source !== "user"); // the API filled the default
        rebuild();
        save();
        changed();
        if (viaReviews) await delay(lemma);
        refreshSoon();
      } catch (err) {
        if (before) words.set(lemma, before); else words.delete(lemma);
        if (beforeOwn) own.set(lemma, beforeOwn); else own.delete(lemma);
        rebuild();
        changed();
        throw err;
      }
    },
  };
})();

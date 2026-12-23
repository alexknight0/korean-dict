// Data access for the static dictionary files built by tools/build.py.
// Everything under data/ except meta.json is gzipped JSON.
"use strict";

const Dict = (() => {
  const ROOT = "data/";
  const cache = new Map(); // path -> Promise<json|null>
  let meta = null;

  const EN_STOPWORDS = new Set(
    "a an the of to in on at by for from with and or as be is are was it its one's someone something somebody sb sth".split(" ")
  );

  /** Same normalisation as build.py to_key(). */
  const toKey = (s) => s.normalize("NFC").replace(/[\s^\-]/g, "");

  /** 32-bit FNV-1a over UTF-16 code units (matches build.py fnv1a). */
  function fnv1a(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h;
  }

  const hex3 = (n) => n.toString(16).padStart(3, "0");
  const prefixName = (chars) => chars.map((c) => c.codePointAt(0).toString(16)).join("-");

  async function inflate(buf) {
    const bytes = new Uint8Array(buf);
    // GitHub Pages serves .gz as application/gzip (no Content-Encoding), but be
    // tolerant of a server that already decoded it.
    if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return new TextDecoder().decode(bytes);
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    return new Response(stream).text();
  }

  function load(path) {
    if (!cache.has(path)) {
      const p = (async () => {
        const res = await fetch(ROOT + path + "?v=" + (meta ? meta.built : ""));
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
        const text = path.endsWith(".gz") ? await inflate(await res.arrayBuffer()) : await res.text();
        return JSON.parse(text);
      })();
      cache.set(path, p);
      p.catch(() => cache.delete(path)); // allow retry after a network error
    }
    return cache.get(path);
  }

  async function init() {
    if (!meta) {
      const res = await fetch(ROOT + "meta.json", { cache: "no-cache" });
      meta = await res.json();
    }
    return meta;
  }

  /**
   * Index rows [key, display, gloss, level?] whose key starts with `q`, best first.
   * level is present ("" if none) only for words in 기초사전.
   * Walks the prefix files down as far as needed (see build_prefix_index).
   */
  async function prefixRows(q) {
    const chars = Array.from(q);
    if (!chars.length) return [];
    let depth = 1;
    let file = await load(`i/${prefixName(chars.slice(0, 1))}.json.gz`);
    while (file && file.c && chars.length > depth && file.c.includes(chars[depth])) {
      depth++;
      file = await load(`i/${prefixName(chars.slice(0, depth))}.json.gz`);
    }
    if (!file) return [];
    return file.r.filter((r) => r[0].startsWith(q));
  }

  /** The index row for an exact key, or null. */
  async function row(key) {
    const rows = await prefixRows(key);
    return rows.find((r) => r[0] === key) || null;
  }

  /** Full page data {kr?, od?} for a key, or null. */
  async function entry(key) {
    await init();
    const shard = await load(`e/${hex3(fnv1a(key) % meta.entryShards)}.json.gz`);
    return (shard && shard[key]) || null;
  }

  /** Headword keys whose listed conjugations include `form`. */
  async function aliases(form) {
    await init();
    const shard = await load(`a/${hex3(fnv1a(form) % meta.aliasShards)}.json.gz`);
    return (shard && shard[form]) || [];
  }

  /** Base-form suggestions for an inflected query: [{row, via}] */
  async function baseForms(q) {
    const found = new Map();
    for (const key of await aliases(q)) found.set(key, "활용형");
    for (const key of Deinflect.candidates(q)) if (!found.has(key)) found.set(key, "규칙");
    const out = [];
    await Promise.all(
      [...found].map(async ([key, via], i) => {
        const r = await row(key);
        if (r) out.push({ row: r, via, order: i });
      })
    );
    // dictionary-listed forms first, then the rule order (most specific first)
    return out.sort((a, b) => a.order - b.order);
  }

  // Similar-sounding jamo, for misspellings (ㄷ/ㅌ/ㄸ, ㅗ/ㅓ/ㅜ ...). Indexes into the Unicode
  // syllable layout: 19 initials, 21 vowels, 28 finals (0 = none).
  const SIMILAR_INITIAL = { 0: [15, 1], 1: [0, 15], 15: [0, 1], 3: [16, 4], 4: [3, 16], 16: [3, 4], 7: [17, 8], 8: [7, 17], 17: [7, 8], 12: [14, 13], 13: [12, 14], 14: [12, 13], 9: [10], 10: [9] };
  // Vowel mix-ups, as pairs (both ways): similar sounds (ㅓ/ㅗ/ㅜ/ㅡ, ㅐ/ㅔ, ㅙ/ㅞ/ㅚ), a y- left out or added
  // (ㅓ/ㅕ, ㅗ/ㅛ, ㅜ/ㅠ, ㅏ/ㅑ, ㅐ/ㅒ, ㅔ/ㅖ) and a w- left out or added (ㅗ/ㅘ, ㅜ/ㅝ, ㅜ/ㅟ, ㅣ/ㅟ, ㅡ/ㅢ, ㅣ/ㅢ).
  // Indexes: ㅏ0 ㅐ1 ㅑ2 ㅒ3 ㅓ4 ㅔ5 ㅕ6 ㅖ7 ㅗ8 ㅘ9 ㅙ10 ㅚ11 ㅛ12 ㅜ13 ㅝ14 ㅞ15 ㅟ16 ㅠ17 ㅡ18 ㅢ19 ㅣ20.
  const VOWEL_PAIRS = [
    [8, 4], [8, 13], [8, 18], [4, 13], [4, 18], [13, 18], [4, 0], [18, 20], [1, 5], [1, 0], [5, 20], [3, 7], [10, 15], [10, 11], [11, 15], [16, 11], [20, 16],
    [0, 2], [4, 6], [8, 12], [13, 17], [1, 3], [5, 7], [6, 12], [12, 17], [2, 6],
    [8, 9], [13, 14], [13, 16], [18, 19], [20, 19], [9, 14], [0, 9], [4, 14],
  ];
  const SIMILAR_VOWEL = {};
  for (const [a, b] of VOWEL_PAIRS) {
    (SIMILAR_VOWEL[a] ||= []).includes(b) || SIMILAR_VOWEL[a].push(b);
    (SIMILAR_VOWEL[b] ||= []).includes(a) || SIMILAR_VOWEL[b].push(a);
  }
  const T_FINALS = [7, 19, 20, 22, 23, 25, 27]; // ㄷ ㅅ ㅆ ㅈ ㅊ ㅌ ㅎ all sound like [t]
  const SIMILAR_FINAL = { 0: [21, 27], 1: [24, 2], 2: [1, 24], 24: [1, 2], 17: [26], 26: [17], 4: [16, 21], 16: [4, 21], 21: [4, 16, 0] };
  for (const f of T_FINALS) SIMILAR_FINAL[f] = T_FINALS.filter((x) => x !== f);

  /** Every single similar-jamo change to a Hangul key: [{i, comp, val}] (syllable, part, new index). */
  function similarChanges(chars) {
    const out = [];
    chars.forEach((ch, i) => {
      const code = ch.codePointAt(0) - 0xac00;
      if (code < 0 || code > 11171) return;
      const jong = code % 28;
      const jung = ((code - jong) / 28) % 21;
      const cho = Math.floor(code / 588);
      for (const v of SIMILAR_VOWEL[jung] || []) out.push({ i, comp: "v", val: v });
      for (const j of SIMILAR_FINAL[jong] || []) out.push({ i, comp: "f", val: j });
      for (const c of SIMILAR_INITIAL[cho] || []) out.push({ i, comp: "c", val: c });
    });
    return out;
  }

  /** The key with some changes applied (each on a different syllable part). */
  function applyChanges(chars, changes) {
    const out = chars.slice();
    for (const { i, comp, val } of changes) {
      const code = out[i].codePointAt(0) - 0xac00;
      let jong = code % 28;
      let jung = ((code - jong) / 28) % 21;
      let cho = Math.floor(code / 588);
      if (comp === "v") jung = val;
      else if (comp === "f") jong = val;
      else cho = val;
      out[i] = String.fromCodePoint(0xac00 + (cho * 21 + jung) * 28 + jong);
    }
    return out.join("");
  }

  /** Spellings one (or, with pairs, two) similar jamo away from a Hangul key (at most `limit`). */
  function similarSpellings(key, pairs = false, limit = 500) {
    const chars = Array.from(key);
    const changes = similarChanges(chars);
    const out = new Set();
    if (!pairs) {
      for (const c of changes) out.add(applyChanges(chars, [c]));
    } else {
      for (let x = 0; x < changes.length; x++) {
        for (let y = x + 1; y < changes.length; y++) {
          const a = changes[x], b = changes[y];
          if (a.i === b.i && a.comp === b.comp) continue; // the same part twice is just another single change
          out.add(applyChanges(chars, [a, b]));
          if (out.size >= limit) break;
        }
        if (out.size >= limit) break;
      }
    }
    out.delete(key);
    return [...out];
  }

  /** Runs `fn` over `items`, at most `n` at a time (the spellings tried for "Did you mean" can be hundreds of small
      requests; all at once they crowd out the search itself). */
  async function inBatches(items, fn, n = 12) {
    let i = 0;
    const worker = async () => {
      while (i < items.length) await fn(items[i++]);
    };
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  }

  /** Index rows of dictionary words spelled almost like `key`: [{row, spelling, dist}], dist 1 (one similar
      jamo changed) or 2. Two changes are only tried when one change finds fewer than 5 words. Used when
      a search finds nothing. */
  async function similar(key, pairs = true) {
    const rows = new Map();
    const add = (r, spelling, dist) => r && !rows.has(r[0]) && rows.set(r[0], { row: r, spelling, dist });
    await inBatches(similarSpellings(key), async (spelling) => {
      add(await row(spelling).catch(() => null), spelling, 1);
      if (Array.from(spelling).length >= 2) for (const b of await baseForms(spelling).catch(() => [])) add(b.row, spelling, 1);
    });
    if (pairs && rows.size < 5) { // (two changes: up to ~500 spellings, so only when the search found nothing)
      await inBatches(similarSpellings(key, true), async (spelling) => add(await row(spelling).catch(() => null), spelling, 2));
    }
    return [...rows.values()];
  }

  /** English -> Korean: [{en, key, disp}]. krOnly: skip English from 우리말샘 translations. */
  async function english(q, krOnly = false) {
    const tokens = (q.toLowerCase().match(/[a-z]+/g) || []).filter(
      (t) => t.length >= 2 && !EN_STOPWORDS.has(t)
    );
    if (!tokens.length) return [];
    const longest = tokens.reduce((a, b) => (b.length > a.length ? b : a));
    const rows = (await load(`en/${longest.slice(0, 3)}.json.gz`)) || [];
    const needle = q.toLowerCase().trim();
    const scored = [];
    for (const [en, key, disp, fromOd] of rows) {
      if (krOnly && fromOd) continue;
      const words = en.toLowerCase().match(/[a-z]+/g) || [];
      if (!tokens.every((t) => words.some((w) => w.startsWith(t)))) continue;
      const lower = en.toLowerCase();
      // 0 the whole gloss is the query; 1 a short gloss with the word ("tape measure");
      // 2 a longer gloss with it (idioms, proverbs: "measure the back"); 3 only a longer word
      // starting with it ("measurement"). Within a tier the build's ranking is kept
      // (기초사전 learner words first).
      const tier = lower === needle ? 0 : words.includes(longest) ? (words.length <= tokens.length + 1 ? 1 : 2) : 3;
      scored.push({ en, key, disp, tier, i: scored.length });
    }
    scored.sort((a, b) => a.tier - b.tier || a.i - b.i);
    const seen = new Set();
    const out = [];
    for (const s of scored) {
      if (seen.has(s.key)) continue;
      seen.add(s.key);
      out.push(s);
      if (out.length >= 60) break;
    }
    return out;
  }

  /** Learner levels for the home page statistics: {lv: {초|중|고: [keys]}}.
      Loaded once, only when signed in (tools/stats_data.py makes it). */
  async function stats() {
    await init();
    return load("tip.json.gz"); // (a new name when its contents change: data is cached by name + build date)
  }

  /** Hanja data {char: [readings "낙 락", English meaning]} for the given characters. */
  async function hanja(chars) {
    await init();
    const n = meta.hanjaShards;
    if (!n) return {};
    const shards = [...new Set([...chars].map((c) => c.codePointAt(0) % n))];
    const files = await Promise.all(shards.map((s) => load(`h/${s.toString(16).padStart(2, "0")}.json.gz`)));
    return Object.assign({}, ...files.filter(Boolean));
  }

  /** Words written with a hanja: {n: total, k: total from 기초사전, r: [[key, display, spelling, gloss, level?], ...]} or null.
      level is present ("" if none) only for spellings from 기초사전. */
  async function hanjaWords(ch) {
    await init();
    return load(`hw/${ch.codePointAt(0).toString(16)}.json.gz`);
  }

  return { init, toKey, prefixRows, row, entry, aliases, baseForms, similar, english, stats, hanja, hanjaWords };
})();

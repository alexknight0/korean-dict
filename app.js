// UI: search-as-you-type, entry pages, recent lookups. Routes:
//   #            recent lookups
//   #q=<text>    search results
//   #w=<key>     entry page
"use strict";

const $ = (sel) => document.querySelector(sel);
const input = $("#q");
const resultsEl = $("#results");
const entryEl = $("#entry");
const statusEl = $("#status");

const RESULT_LIMIT = 40;
const RECENT_LIMIT = 5000; // everything kept: "Recent" shows the newest RECENT_SHOWN, #history all
const RECENT_SHOWN = 50;
const SEARCH_PLACEHOLDER = $("#q").placeholder;
const HISTORY_PAGE = 100; // rows per "Show more" on the full history page
const WORD_TYPE = { 고: "native", 한: "Sino-Korean", 외: "loanword", 혼: "hybrid" };
const LEVEL = { 초: "Beginner", 중: "Intermediate", 고: "Advanced" };
const OPENDICT_SENSE = "https://opendict.korean.go.kr/dictionary/view?sense_no=";
const OD_NAME = "Urimalsaem";

// English labels for Korean terms that come from the data. Unknown terms are
// shown as-is; the Korean original is kept in the tooltip.
const EN = {
  // parts of speech
  명사: "noun", 동사: "verb", 형용사: "adjective", 부사: "adverb", 대명사: "pronoun",
  수사: "numeral", 관형사: "determiner", 감탄사: "interjection", 조사: "particle",
  의존명사: "bound noun", "의존 명사": "bound noun", 보조동사: "auxiliary verb",
  "보조 동사": "auxiliary verb", 보조형용사: "auxiliary adjective", "보조 형용사": "auxiliary adjective",
  어미: "ending", 접사: "affix", 접두사: "prefix", 접미사: "suffix", 어근: "root",
  "수사·관형사": "numeral/determiner", "명사·부사": "noun/adverb", "대명사·관형사": "pronoun/determiner",
  "명사·관형사": "noun/determiner", "수사·명사": "numeral/noun", "관형사·명사": "determiner/noun",
  "감탄사·부사": "interjection/adverb", 품사없음: "no part of speech", "품사 없음": "no part of speech",
  // units & sense types
  구: "phrase", 속담: "proverb", 관용구: "idiom", 단어: "word", 어휘: "word",
  방언: "dialect", 북한어: "North Korean", 옛말: "archaic",
  // relations
  비슷한말: "synonym", 유의어: "synonym", 반대말: "antonym", 상위어: "hypernym", 하위어: "hyponym",
  "참고 어휘": "see also", 참고어: "see also", 준말: "short form", 본말: "full form",
  높임말: "honorific", 낮춤말: "humble", 파생어: "derived", "☞(가 보라)": "see",
  // regions
  강원: "Gangwon", 경기: "Gyeonggi", 경남: "S. Gyeongsang", 경북: "N. Gyeongsang", 경상: "Gyeongsang",
  전남: "S. Jeolla", 전북: "N. Jeolla", 전라: "Jeolla", 충남: "S. Chungcheong", 충북: "N. Chungcheong",
  충청: "Chungcheong", 제주: "Jeju", 평안: "Pyeongan", 평북: "N. Pyeongan", 평남: "S. Pyeongan",
  함경: "Hamgyeong", 함북: "N. Hamgyeong", 함남: "S. Hamgyeong", 황해: "Hwanghae", 중국: "China",
  // a few common languages (translations / word origins)
  영어: "English", 독일어: "German", 프랑스어: "French", 라틴어: "Latin", 일본어: "Japanese",
  이탈리아어: "Italian", 러시아어: "Russian", 에스파냐어: "Spanish", 그리스어: "Greek", 중국어: "Chinese",
  // subject categories (우리말샘)
  의학: "medicine", "정보·통신": "IT", 지명: "place name", 역사: "history", 경제: "economics",
  건설: "construction", "전기·전자": "electronics", 생명: "biology", 음악: "music", 체육: "sports",
  식물: "plants", 교육: "education", 인명: "person", 물리: "physics", 법률: "law", 화학: "chemistry",
  동물: "animals", 수학: "maths", 불교: "Buddhism", 기독교: "Christianity", 군사: "military",
  행정: "administration", 사회: "society", "사회 일반": "society", 언어: "linguistics", 미술: "art",
  문학: "literature", 철학: "philosophy", 지리: "geography", 농업: "agriculture", 공업: "industry",
  교통: "transport", 매체: "media", 연기: "performing arts", 영상: "film", 심리: "psychology",
  천문: "astronomy", 지구: "earth science", 해양: "marine", 수산: "fisheries", 임업: "forestry",
  광업: "mining", 기계: "machinery", 재료: "materials", 환경: "environment", 보건: "health",
  약학: "pharmacy", 한의: "Korean medicine", 수의: "veterinary", 복식: "clothing", 음식: "food",
  "주거": "housing", 무용: "dance", 종교: "religion", 가톨릭: "Catholicism", 천도교: "Cheondogyo",
  "민속": "folklore", 인류: "anthropology", "고유명 일반": "proper noun", 책명: "book title",
  정치: "politics", 경영: "business", 서비스업: "services", 공예: "crafts", 사진: "photography",
};
const en = (term) => EN[term] || term;
/** Badge/label node: English text, Korean original in the tooltip. */
const label = (cls, term) =>
  el("span", { class: cls, title: EN[term] && EN[term] !== term ? term : null, lang: EN[term] ? "en" : "ko" }, en(term));
// "품사 없음" (no part of speech) is the dictionaries' placeholder for a missing value: not shown.
const hasPos = (pos) => pos && pos !== "품사 없음" && pos !== "품사없음";

// ------------------------------------------------------------------ settings
// localStorage "korean-dict-settings" (Settings dialog, gear button in the search bar).
// koreanOnly, off by default: also use 우리말샘, the dictionary written for Korean
// readers. While off, entry pages show only the "For English readers" group and the
// search results / hanja word lists only list words in 기초사전.
// bottomBar, off by default: on phones, the search bar rests at the bottom of the
// screen (see updateBar). Alex relies on it; most people won't want it.
const SETTINGS_KEY = "korean-dict-settings";
// chatPrompt / spellPrompt / askPrompt: the Gemini prompts (Settings -> Gemini prompts);
// "" = the default in chat.js (DEFAULT_CHAT_PROMPT, DEFAULT_SPELL_PROMPT, DEFAULT_DEFINE_PROMPT).
const DEFAULT_SETTINGS = { koreanOnly: false, bottomBar: false, chatPrompt: "", spellPrompt: "", askPrompt: "" };

function loadSettings() {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}") };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}
let settings = loadSettings();

function saveSetting(name, value) {
  settings = { ...settings, [name]: value };
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

const showOd = () => settings.koreanOnly;
// Index rows have a 4th element (the level, maybe "") only for words in 기초사전.
const shownRow = (r) => showOd() || r.length > 3;

// ------------------------------------------------------------------ DOM helpers

/** el("a", {href: "#"}, "text", child, ...) - children are text or nodes; falsy skipped. */
function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : v);
  }
  return appendParts(node, children);
}

/** Appends text/nodes (arrays are flattened), skipping missing parts (null, undefined, false, ""). */
function appendParts(node, ...children) {
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false || c === "") continue;
    node.append(c instanceof Node ? c : String(c));
  }
  return node;
}

/** node.replaceChildren(...) that skips missing parts like el() does, instead of
    rendering them as the text "null". Use this, not replaceChildren/append. */
function setChildren(node, ...children) {
  node.replaceChildren();
  return appendParts(node, children);
}

/** Example text with {headword} marked: returns nodes with <b> for the braces. */
function marked(text) {
  const out = [];
  const re = /\{([^}]*)\}/g;
  let i = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > i) out.push(text.slice(i, m.index));
    out.push(el("b", null, m[1]));
    i = re.lastIndex;
  }
  if (i < text.length) out.push(text.slice(i));
  return out;
}

const wordHref = (key) => "#w=" + encodeURIComponent(key);
const hanjaHref = (ch) => "#h=" + encodeURIComponent(ch);

function wordLink(display, key, hom) {
  return el("a", { href: wordHref(key || Dict.toKey(display)) }, display, hom ? el("sup", null, hom) : null);
}

function setStatus(text) {
  statusEl.hidden = !text;
  statusEl.textContent = text || "";
}

// ------------------------------------------------------------------ recent lookups

function recent() {
  try {
    return JSON.parse(localStorage.getItem("recent") || "[]");
  } catch {
    return [];
  }
}

function remember(key, display, gloss) {
  const list = recent().filter((r) => r[0] !== key);
  list.unshift([key, display, gloss]);
  localStorage.setItem("recent", JSON.stringify(list.slice(0, RECENT_LIMIT)));
}

// ------------------------------------------------------------------ result list

function resultItem(key, display, gloss, level, note, onRemove) {
  return el(
    "li",
    onRemove ? { class: "removable" } : null,
    el(
      "a",
      { href: wordHref(key) },
      el("span", { class: "hw" }, display),
      vocabMarker(key),
      level ? el("span", { class: "level level-" + level }, LEVEL[level] || level) : null,
      note ? el("span", { class: "note" }, note) : null,
      el("span", { class: "gloss" }, gloss)
    ),
    onRemove ? el("button", { class: "remove-btn", type: "button", "aria-label": "Remove " + display + " from recent", title: "Remove", onclick: () => onRemove() }, "×") : null
  );
}

// ------------------------------------------------------------------ word status (vocab.js)
// Signed in, the user's status for a word (known / learning / unknown) shows as a small marker in
// result rows and as buttons on the entry page. Signed out, none of this renders.

const VOCAB_LABEL = { known: "Known", learning: "Learning", unknown: "Unknown", ignored: "Ignored" };

function vocabMarker(key) {
  const s = el("span", { class: "vs", "data-vkey": key });
  paintMarker(s);
  return s;
}

function paintMarker(node) {
  const key = node.dataset.vkey;
  if (!Vocab.active) { delete node.dataset.s; node.title = ""; node.textContent = ""; return; } // signed out: nothing
  const st = Vocab.status(key) || "unknown"; // unmarked words read as unknown
  node.dataset.s = st;
  node.title = VOCAB_LABEL[st] + (Vocab.mine(key) ? " (you marked it)" : Vocab.inferred(key) ? " (guessed from the base list)" : "");
  node.textContent = VOCAB_LABEL[st];
}

/** Unknown / Learning / Known: a three-way toggle beside the word (null when signed out). */
const VOCAB_ORDER = ["unknown", "learning", "known"];
function vocabBox(key, display, fresh) {
  if (!Vocab.active) return null;
  const box = el("div", { class: "vocab-box", "data-vkey": key, "data-display": display, role: "group", "aria-label": "Word status" });
  const msg = el("span", { class: "vocab-msg", role: "status" });
  const save = async (s) => {
    msg.textContent = "";
    const was = Vocab.status(box.dataset.vkey);
    // Newly learning: the transient priority row, shown at once (loading) while the status saves.
    box.fresh = s === "learning" && was !== "learning";
    box.priorityDismissed = false;
    const saving = Vocab.set(display, s);
    box.saving = saving; // the priority row waits for it before asking for the default
    paintBox(box);
    try {
      await saving;
    } catch (err) {
      box.fresh = false;
      saveFailed("Couldn't save", err);
    }
    if (box.saving === saving) box.saving = null;
    paintBox(box);
  };
  const buttons = VOCAB_ORDER.map((s) => el("button", { type: "button", "data-set": s, onclick: () => save(s) }, VOCAB_LABEL[s]));
  setChildren(box, el("span", { class: "seg" }, ...buttons), msg);
  box.fresh = !!fresh;
  paintBox(box);
  return box;
}

function paintBox(box) {
  const st = Vocab.status(box.dataset.vkey) || "unknown"; // unmarked words read as unknown
  for (const b of box.querySelectorAll(".seg button")) b.setAttribute("aria-pressed", String(b.dataset.set === st));
  box.dataset.s = st;
  // The priority row sits after the box, not inside it: inside, its full width pushed the toggle onto its own line.
  const row = box.priorityRow?.isConnected ? box.priorityRow : null;
  if (st !== "learning") {
    row?.remove();
    box.priorityRow = null;
    return;
  }
  if (!row && !box.priorityDismissed && !box.isConnected) {
    // Built but not on the page yet (the row goes after the box): add it as soon as the box is inserted.
    if (!box.paintQueued) {
      box.paintQueued = true;
      queueMicrotask(() => {
        box.paintQueued = false;
        if (box.isConnected) paintBox(box);
        else requestAnimationFrame(() => box.isConnected && paintBox(box));
      });
    }
    return;
  }
  if (!row && !box.priorityDismissed) {
    const fresh = box.fresh;
    box.fresh = false;
    addPriorityRow(box, fresh);
  }
}

// ------------------------------------------------------------------ learning priority
// A learning word has a priority 1..10 (10 = studied first) in the vocab API. Marking a word learning stays one action
// and is saved without one (the API fills the computed default); right after, a small non-blocking row shows the value
// ("auto" while it is the default) with ten chips. It fades by itself (dimmed and collapsed to "Priority N", one tap
// opens it again) and never asks for anything. On an entry page of a learning word the same row stays, so it can be
// changed later. An API without the priority routes (404) shows nothing.

const PRIORITY_FADE_MS = Number(window.PRIORITY_FADE_MS) || 6000; // window.PRIORITY_FADE_MS overrides it (tests)

/** Shows the row at once (greyed out, spinner, chips disabled) and fills it in when the priority arrives:
    after the status is saved (box.saving) the API has the computed default. No priority (old API, failure, or the
    word is no longer learning): the row goes away again. */
async function addPriorityRow(box, fresh) {
  const display = box.dataset.display;
  let cur = null;
  let picked = false; // you chose a number in this row
  let timer = null;
  const val = el("b", { class: "pr-val" });
  const spin = el("span", { class: "pr-spin", "aria-label": "Loading" });
  const auto = el("span", { class: "pr-auto", title: "Chosen automatically from how common the word is", hidden: true }, "auto");
  const msg = el("span", { class: "pr-msg", role: "status" });
  const label = el("button", { type: "button", class: "pr-label", "aria-expanded": "true", onclick: () => open() }, "Learning Priority ", val, spin, " ", auto);
  const chips = el("span", { class: "pr-chips", role: "group", "aria-label": "Learning Priority, 1 to 10" });
  for (let n = 1; n <= 10; n++) {
    chips.append(el("button", { type: "button", class: "pr-chip", "data-p": String(n), disabled: true, onclick: () => choose(n) }, String(n)));
  }
  const row = el("div", { class: "priority-row loading", "data-mode": fresh ? "fresh" : "steady", "aria-busy": "true" }, label, chips, msg);
  const paint = () => {
    val.textContent = String(cur.priority);
    auto.hidden = !cur.auto;
    for (const c of chips.children) c.setAttribute("aria-pressed", String(Number(c.dataset.p) === cur.priority));
  };
  const open = () => {
    if (!cur) return;
    clearTimeout(timer);
    row.classList.remove("faded");
    label.setAttribute("aria-expanded", "true");
    if (fresh) timer = setTimeout(fade, PRIORITY_FADE_MS);
  };
  const fade = () => {
    if (row.matches(":hover, :focus-within")) { timer = setTimeout(fade, PRIORITY_FADE_MS); return; } // not while it is in use
    row.classList.add("faded");
    label.setAttribute("aria-expanded", "false");
  };
  const choose = async (n) => {
    msg.textContent = "";
    clearTimeout(timer);
    try {
      picked = true;
      cur = { priority: await Vocab.setPriority(display, n), auto: false };
      paint();
    } catch (err) {
      saveFailed("Couldn't save the priority", err); // the old value stays
    }
    open();
  };
  if (fresh) {
    row.append(el("button", { type: "button", class: "pr-x", "aria-label": "Dismiss priority", title: "Dismiss", onclick: () => { clearTimeout(timer); box.priorityDismissed = true; row.remove(); } }, "×"));
  }
  const ready = (info) => {
    const first = !cur;
    cur = info;
    row.classList.remove("loading");
    row.removeAttribute("aria-busy");
    spin.remove();
    for (const c of chips.children) c.disabled = false;
    paint();
    if (first && fresh) timer = setTimeout(fade, PRIORITY_FADE_MS);
  };
  box.priorityRow = row;
  box.after(row);
  // Seen before on this device: the number shows at once; the API's answer below corrects it if it changed.
  // Just marked learning: the cache was cleared and the save's answer usually carries the new default.
  const cached = Vocab.cachedPriority(display);
  if (cached) ready(cached);
  const gone = () => !row.isConnected || box.priorityRow !== row;
  const saving = box.saving;
  if (saving) await saving.catch(() => {});
  if (gone()) return;
  const fromSave = saving ? Vocab.cachedPriority(display) : null;
  const info = box.dataset.s !== "learning" ? null : fromSave || (await Vocab.priorityInfo(display));
  if (gone()) return;
  if (box.dataset.s !== "learning" || (!info && !cached)) {
    row.remove();
    if (box.priorityRow === row) box.priorityRow = null;
    return;
  }
  // A number you picked meanwhile wins over this (older) answer.
  if (info && !picked && (!cur || info.priority !== cur.priority || info.auto !== cur.auto)) ready(info);
}

// ------------------------------------------------------------------ separate meanings
// Each meaning on an entry page can be learned as its own word ("Learn this meaning separately"; a variant in the
// vocabulary API: Malmun makes cards for just that meaning). Shown only while signed in and while the API has /variants.

const VARIANT_STATUS = ["learning", "known"];

/** The placeholder for one meaning (`info` is {gloss, detail?, pos?, custom?}); paintVariant fills it in, and empties it signed out. */
function variantBox(lemma, sense, info) {
  const box = el("div", { class: "variant-box", hidden: true, "data-lemma": lemma, "data-sense": sense, "data-gloss": info.gloss });
  if (info.detail) box.dataset.detail = info.detail;
  if (info.pos) box.dataset.pos = info.pos;
  if (info.custom) box.dataset.custom = "1";
  paintVariant(box);
  return box;
}

function paintVariant(box) {
  const { lemma, sense } = box.dataset;
  const on = Vocab.variantsAvailable;
  const v = on ? Vocab.variant(lemma, sense) : null;
  const state = !on ? "off" : v ? "added:" + v.status : "none";
  // A word with only one meaning has nothing to learn separately: no ⋮ (unless that meaning was added before).
  box.hidden = !on || (!v && box.dataset.only === "1");
  if (box.dataset.state === state) return;
  box.dataset.state = state;
  const msg = (box.msg ||= el("span", { class: "vocab-msg", role: "status" })); // kept across repaints, so a failure message survives the rollback
  const run = async (fn, failed) => {
    msg.textContent = "";
    try {
      await fn();
    } catch (err) {
      saveFailed(failed, err);
    }
  };
  if (!on) return setChildren(box);
  if (!v) {
    const info = { gloss: box.dataset.gloss, detail: box.dataset.detail, pos: box.dataset.pos, custom: !!box.dataset.custom };
    // Tucked away in a ⋮ menu at the meaning's top right (Alex: the button was too prominent under every meaning).
    const add = el("button", { type: "button", class: "variant-add", role: "menuitem" }, "Learn this meaning separately");
    add.addEventListener("click", () => {
      menu.hidden = true;
      run(() => Vocab.addVariant(lemma, sense, info), "Couldn't save");
    });
    const menu = el("div", { class: "variant-pop", role: "menu", hidden: true }, add);
    const dots = el("button", { type: "button", class: "variant-menu", "aria-label": "More for this meaning", "aria-haspopup": "menu", title: "More" }, "⋮");
    dots.addEventListener("click", (e) => {
      e.stopPropagation();
      const opening = menu.hidden;
      for (const m of document.querySelectorAll(".variant-pop")) m.hidden = true; // one open at a time
      menu.hidden = !opening;
    });
    return setChildren(box, dots, menu, msg);
  }
  const toggle = el(
    "span",
    { class: "seg", role: "group", "aria-label": "Status of this meaning" },
    VARIANT_STATUS.map((st) =>
      el("button", { type: "button", "data-set": st, "aria-pressed": String(v.status === st), onclick: () => run(() => Vocab.setVariantStatus(lemma, sense, st), "Couldn't save") }, VOCAB_LABEL[st])
    )
  );
  const remove = el("button", { type: "button", class: "link variant-remove" }, "Remove");
  remove.addEventListener("click", () => {
    remove.hidden = true;
    askConfirm(box, "Delete this separate meaning? Malmun's cards for it are deleted too.", () => Vocab.removeVariant(lemma, sense), () => { remove.hidden = false; }, "Couldn't remove");
  });
  setChildren(box, el("span", { class: "variant-added" }, box.dataset.custom ? "“" + box.dataset.gloss + "”" : "Added as a separate word"), toggle, remove, msg);
}

/** An inline "are you sure" row appended to `host`: Delete runs `onYes` (a failure shows `failed` and keeps the row), Cancel removes it and calls `onCancel`. */
// ------------------------------------------------------------------ "Couldn't save" banner
// A failed vocabulary write shows a banner at the top with the reason (Alex, 2026-12-31: a bare "Couldn't save"
// next to the button didn't say why; that day the cause was Cloudflare's daily D1 write limit).
const saveBanner = $("#save-banner");
let saveBannerTimer = 0;
const SAVE_BANNER_MS = 15000;
function saveFailed(title, err) {
  console.warn(title, err);
  clearTimeout(saveBannerTimer);
  setChildren(
    saveBanner,
    el("div", { class: "sb-text" }, el("strong", null, title), el("span", null, Vocab.failReason(err))),
    el("button", { type: "button", class: "sb-close", "aria-label": "Dismiss", onclick: hideSaveBanner }, "✕")
  );
  saveBanner.hidden = false;
  saveBannerTimer = setTimeout(hideSaveBanner, SAVE_BANNER_MS);
}
function hideSaveBanner() {
  clearTimeout(saveBannerTimer);
  saveBanner.hidden = true;
}

function askConfirm(host, text, onYes, onCancel, failed) {
  const msg = el("span", { class: "vocab-msg", role: "status" });
  const yes = el("button", { type: "button", class: "btn-small confirm-yes" }, "Delete");
  const no = el("button", { type: "button", class: "link confirm-no" }, "Cancel");
  const row = el("div", { class: "confirm-row", role: "alertdialog" }, el("span", { class: "confirm-text" }, text), yes, no, msg);
  no.addEventListener("click", () => { row.remove(); onCancel(); });
  yes.addEventListener("click", async () => {
    yes.disabled = no.disabled = true;
    msg.textContent = "";
    try {
      await onYes();
    } catch (err) {
      yes.disabled = no.disabled = false;
      saveFailed(failed, err);
    }
  });
  host.append(row);
}

// A tap anywhere else closes an open ⋮ menu.
document.addEventListener("click", (e) => {
  if (e.target.closest(".variant-pop")) return;
  for (const m of document.querySelectorAll(".variant-pop:not([hidden])")) m.hidden = true;
});

/** "Add my own meaning": a meaning the dictionary lacks, with its own variant (id c<hash of the text>). Lists the ones you added. */
function customVariants(lemma) {
  const wrap = el("div", { class: "variant-custom", hidden: true, "data-lemma": lemma });
  const list = el("div", { class: "variant-custom-list" });
  const open = el("button", { type: "button", class: "link variant-custom-open" }, "Add my own meaning");
  const msg = el("span", { class: "vocab-msg", role: "status" });
  open.addEventListener("click", () => {
    const input = el("input", { type: "text", class: "note-input", maxlength: "120", enterkeyhint: "done", autocomplete: "off", placeholder: "A meaning to learn on its own, in English", "aria-label": "My own meaning" });
    const save = el("button", { type: "submit", class: "btn-small" }, "Add");
    const form = el("form", { class: "note-form" }, input, save);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      save.disabled = true;
      msg.textContent = "";
      try {
        await Vocab.addVariant(lemma, Vocab.customSense(text), { gloss: text, custom: true });
        form.replaceWith(open);
      } catch (err) {
        save.disabled = false;
        saveFailed("Couldn't save", err);
      }
    });
    open.replaceWith(form);
    input.focus();
  });
  setChildren(wrap, list, open, msg);
  wrap.paint = () => {
    const on = Vocab.variantsAvailable;
    wrap.hidden = !on;
    const rows = on ? Vocab.variants(lemma).filter((r) => r.custom) : [];
    for (const old of [...list.children]) if (!rows.some((r) => r.sense === old.dataset.sense)) old.remove();
    for (const r of rows) if (!list.querySelector(`[data-sense="${r.sense}"]`)) list.append(variantBox(lemma, r.sense, { gloss: r.gloss, detail: r.detail, pos: r.pos, custom: true }));
  };
  wrap.paint();
  return wrap;
}

/** Statuses changed (sync, sign-in or a tap): repaint what is on screen. */
function paintVocab() {
  for (const b of document.querySelectorAll(".variant-custom")) b.paint();
  for (const b of document.querySelectorAll(".variant-box")) paintVariant(b);
  if (topKind === "home") showStats();
  for (const b of document.querySelectorAll(".opt-add[data-key]")) {
    b.disabled = !addable(b.dataset.key);
    b.title = b.disabled ? "Already an entry" : "";
  }
  for (const n of document.querySelectorAll(".vs[data-vkey]")) paintMarker(n);
  for (const b of document.querySelectorAll(".vocab-box")) paintBox(b);
  // Signed out in the meantime: drop the buttons.
  if (!Vocab.active) for (const b of document.querySelectorAll(".vocab-box")) b.remove();
  if (!Vocab.active) return;
  if (!entryEl.hidden && !entryEl.querySelector(".vocab-box")) {
    const h1 = entryEl.querySelector("h1[data-vkey]");
    if (h1) h1.after(vocabBox(h1.dataset.vkey, h1.dataset.display));
  }
}

const phone = window.matchMedia("(max-width: 640px)");

function showList(...nodes) {
  document.body.classList.remove("idle");
  setChildren(resultsEl, ...nodes);
  delete resultsEl.dataset.query; // search() sets it again for a list of search results
  syncQuick();
}

// ------------------------------------------------------------------ top row
// The room at the top of the page (as tall as the search bar with the bottom-bar setting, so nothing jumps
// when the bar moves up) shows your word statistics on the home page and "Search: <text>" over search results.
const topInfo = $("#top-info");
let topKind = ""; // "home" | "search" | ""
let tipToken = 0;
let tipShift = 0; // ↻ taps: how far past today's suggestion
const fmt = (n) => n.toLocaleString("en");

function setTopInfo(kind, ...nodes) {
  topKind = kind;
  topInfo.className = kind ? "top-" + kind : "";
  setChildren(topInfo, ...nodes);
}

/** Home page tip: a hanja in one of the words you are learning that is also in words you already know, so the new
    word hooks onto ones you have ("工 공 · work: in 공장, which you're learning; you know 공부, 공사, 인공"). A different
    one each day (↻ for the next). Tapping it opens the hanja's page, with your own words with it first. Needs the sign-in. */
const TIP_CACHE = "korean-dict-tip"; // the last tip shown, drawn at once next time while the fresh one is worked out

function drawTip(t) {
  setTopInfo(
    "home",
    el(
      "a",
      { class: "tip", href: hanjaHref(t.ch) + "&mine=1", "aria-label": `${t.ch}: words you know with it` },
      el("span", { class: "tip-hz", lang: "zh-Hant" }, t.ch),
      el(
        "span",
        { class: "tip-text" },
        el("span", { class: "tip-line" }, el("b", null, t.reading), t.meaning ? " · " + t.meaning : "", " · in ", el("b", { class: "tip-learn" }, t.learning), " (learning)"),
        el("span", { class: "tip-line tip-known" }, "You know ", t.known.map((k, i) => [i ? ", " : "", el("b", null, k)]), t.more > 0 ? ` +${t.more}` : "")
      )
    ),
    el("button", { type: "button", class: "tip-next", "aria-label": "Another hanja", title: "Another hanja", onclick: (e) => { tipShift++; e.currentTarget.parentNode.querySelector(".tip")?.classList.add("tip-busy"); showStats(); } }, "↻")
  );
}

/** Placeholder while the first tip loads: a shimmering square and two lines, the size of the tip. */
function drawTipLoading() {
  setTopInfo("home", el("span", { class: "tip tip-loading", "aria-label": "Loading" }, el("span", { class: "tip-hz chat-skel" }), el("span", { class: "tip-text" }, el("span", { class: "chat-skel" }), el("span", { class: "chat-skel short" }))));
}

async function showStats() {
  if (topKind !== "home") setTopInfo("home");
  if (!Vocab.active) return;
  const token = ++tipToken;
  if (!topInfo.querySelector(".tip")) {
    let cached = null;
    try { cached = tipShift ? null : JSON.parse(localStorage.getItem(TIP_CACHE) || "null"); } catch {}
    if (cached && cached.ch) drawTip(cached);
    else drawTipLoading();
  }
  const st = await Dict.stats().catch(() => null);
  if (token !== tipToken || topKind !== "home") return;
  if (!st) return topInfo.querySelector(".tip-loading") && setTopInfo("home"); // (no placeholder left behind)
  const times = await Vocab.learningTimes();
  if (token !== tipToken || topKind !== "home") return;
  const tip = st.hj ? pickHanjaTip(st, Vocab.all(), times, tipShift) : null;
  if (!tip) {
    try { localStorage.removeItem(TIP_CACHE); } catch {}
    return setTopInfo("home");
  }
  const info = (await Dict.hanja([tip.ch]).catch(() => ({})))[tip.ch] || ["", ""];
  if (token !== tipToken || topKind !== "home") return;
  const meaning = (info[1] || "").split(/[;,]/)[0].trim();
  const reading = tip.reading || (info[0] || "").split(" ").slice(0, 2).join("/");
  const knownShown = tip.known.slice(0, 3);
  const t = { ch: tip.ch, reading, meaning, learning: tip.learning[0], known: knownShown, more: tip.known.length - knownShown.length };
  drawTip(t);
  if (!tipShift) try { localStorage.setItem(TIP_CACHE, JSON.stringify(t)); } catch {}
}

/** Candidates: hanja in a word you are learning and in a few words you know (1 to 4: a hanja in dozens of your
    words teaches you nothing new). Ranked by how recently you started learning the word, newest first: a word you
    have just met gets the hook while it is fresh. The freshest is shown (↻ steps through the next 9). If no hanja has
    so few known words, any number will do. */
function pickHanjaTip(st, statuses, learningAt, shift) {
  const level = new Map();
  for (const [code, rank] of [["초", 0], ["중", 1], ["고", 2]]) for (const k of st.lv[code] || []) level.set(k, rank);
  const byChar = new Map(); // ch -> {learning: [keys], known: [keys], reading, at}
  for (const [key, status] of statuses) {
    if (status !== "known" && status !== "learning") continue;
    const pairs = st.hj[key];
    if (!pairs) continue;
    for (let i = 0; i < pairs.length; i += 2) {
      const ch = pairs[i];
      const c = byChar.get(ch) || { ch, learning: [], known: [], reading: "", at: 0 };
      c[status].push(key);
      if (status === "learning") {
        const at = learningAt.get(key) || 0;
        if (at >= c.at) {
          c.at = at;
          if (pairs[i + 1] !== "·") c.reading = pairs[i + 1];
        }
      }
      byChar.set(ch, c);
    }
  }
  const all = [...byChar.values()].filter((c) => c.learning.length && c.known.length);
  if (!all.length) return null;
  const few = all.filter((c) => c.known.length <= 4);
  const cands = (few.length ? few : all).sort((a, b) => b.at - a.at || a.known.length - b.known.length || a.ch.localeCompare(b.ch));
  const top = cands.slice(0, 10);
  const tip = top[shift % top.length]; // the freshest first; ↻ steps through the rest
  const order = (a, b) => (level.get(a) ?? 3) - (level.get(b) ?? 3) || a.localeCompare(b, "ko");
  tip.learning.sort((a, b) => (learningAt.get(b) || 0) - (learningAt.get(a) || 0) || order(a, b)); // the freshest first
  tip.known.sort(order);
  return tip;
}


let exactHeadword = false; // the last search found a dictionary entry spelled exactly like the text

// A search that is exactly a dictionary headword counts as a lookup (goes into Recent) even if you never open
// its page: when you press Search, close the keyboard, leave the app, or just stay on it for a while.
const DWELL_MS = 3000; // "a while"
let pendingRecent = null; // {key, display, gloss, hash}: the exact headword the list shows, not yet remembered
let dwellTimer = null;

function rememberPending() {
  clearTimeout(dwellTimer);
  dwellTimer = null;
  const p = pendingRecent;
  if (!p) return;
  pendingRecent = null;
  if (location.hash !== p.hash) return; // the list it belonged to is gone
  remember(p.key, p.display, p.gloss);
}

/** The list now shows `row` as the exact match for the text: remember it once you settle on it. */
function offerRecent(row) {
  clearTimeout(dwellTimer);
  pendingRecent = row ? { key: row[0], display: row[1], gloss: row[2], hash: location.hash } : null;
  if (!pendingRecent) return;
  dwellTimer = setTimeout(rememberPending, DWELL_MS);
}

/** Can this text still be added as your own word / phrase? Not when it is already a dictionary entry or one of your words. */
function addable(key) {
  const st = Vocab.status(key);
  return !exactHeadword && (!st || st === "ignored"); // (removed words are ignored: they can be added again)
}

/** The options at the top of a search list: Spellcheck (ask Gemini what you meant) and, signed in,
    add what you typed as a word or phrase of your own. */
function optionRows(query) {
  const q = query.trim();
  const rows = [
    el(
      "li",
      null,
      el(
        "button",
        { type: "button", class: "row opt-spell", onpointerdown: () => loadAI().catch(() => {}), onclick: () => askAI(q, "spell") },
        el("span", { class: "ai-title" }, "✦ Spellcheck")
      )
    ),
  ];
  if (Vocab.active) rows.push(addWordRow(q));
  return el("ul", { class: "results options" }, rows);
}

/** "Add 'x' as a word / phrase": saves it to the vocabulary API as learning if it isn't there yet, then
    shows its Unknown / Learning / Known toggle in the same row. */
function addWordRow(q) {
  const li = el("li", { class: "add-word" });
  const key = Dict.toKey(Vocab.lemmaOf(q));
  const display = Vocab.lemmaOf(q);
  const btn = el("button", { type: "button", class: "row opt-add", "data-key": key }, el("span", { class: "ai-title" }, "＋ Add word / phrase"));
  btn.disabled = !addable(key);
  btn.title = btn.disabled ? "Already an entry" : "";

  /** What it means, in your words: Malmun uses it as the meaning on the cards it makes, so Gemini doesn't take
      slang such as 텅장 for a typo (of 통장). Saved as the word's note in the vocabulary API. */
  const noteForm = (initial, onSave, saveLabel) => {
    const box = el("input", {
      type: "text", class: "note-input", value: initial, maxlength: "300", enterkeyhint: "done", autocomplete: "off",
      placeholder: "What does it mean? e.g. empty bank account (slang)", "aria-label": "What it means",
    });
    const msg = el("span", { class: "vocab-msg", role: "status" });
    const save = el("button", { type: "submit", class: "btn-small" }, saveLabel);
    const form = el("form", { class: "note-form" }, box, save, msg);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      save.disabled = true;
      msg.textContent = "";
      try {
        await onSave(box.value.trim());
      } catch (err) {
        save.disabled = false;
        saveFailed("Couldn't save", err);
      }
    });
    return { form, box };
  };

  /** The added state: the phrase, its meaning (tap Edit to change it), and its Unknown / Learning / Known toggle. */
  const showAdded = (added, note) => {
    li.classList.add("wide");
    const noteLine = el("span", { class: "gloss note-line" });
    const paintNote = (text) => {
      setChildren(
        noteLine,
        text ? el("span", null, text) : el("span", { class: "muted" }, "No meaning saved"),
        " ",
        el("button", { type: "button", class: "link", onclick: () => editNote(text) }, text ? "Edit" : "Add meaning")
      );
    };
    const editNote = (text) => {
      const { form, box } = noteForm(text, async (value) => {
        await Vocab.setNote(display, value);
        paintNote(value);
        form.replaceWith(noteLine);
      }, "Save");
      noteLine.replaceWith(form);
      box.focus();
    };
    paintNote(note);
    const remove = el("button", { type: "button", class: "link remove-word" }, "Remove");
    remove.addEventListener("click", () => {
      remove.hidden = true;
      askConfirm(
        li.querySelector(".added"),
        `Delete “${display}”? It is removed from your vocabulary for good. Malmun's cards, sentences and review history for it are deleted too.`,
        async () => {
          await Vocab.removeWord(display);
          li.classList.remove("wide");
          btn.disabled = false;
          setChildren(btn, el("span", { class: "ai-title" }, "＋ Add word / phrase"));
          setChildren(li, btn);
        },
        () => { remove.hidden = false; },
        "Couldn't remove"
      );
    });
    setChildren(
      li,
      el(
        "div",
        { class: "added" },
        el("span", { class: "added-head" }, el("span", { class: "ai-title" }, display), remove),
        el("span", { class: "gloss" }, added ? "Added to your words as learning" : "Already in your words"),
        noteLine,
        vocabBox(key, display, added)
      )
    );
  };

  // Tap: ask what it means (optional), then add it as learning with that note.
  btn.addEventListener("click", () => {
    li.classList.add("wide");
    const { form, box } = noteForm("", async (note) => {
      const r = await Vocab.addWord(q, note);
      showAdded(r.added, r.note);
    }, "Add");
    setChildren(li, el("div", { class: "added" }, el("span", { class: "ai-title" }, "Add “" + display + "”"), form));
    box.focus();
  });
  setChildren(li, btn);
  // One rule for every word the API has but this dictionary doesn't: whatever its status (unknown too), and whether
  // you added it here, on another device or another app put it there, it shows in this box with its toggle, as if
  // you had added it (adding = putting it in the API). Dictionary entries never expand: their status is on their row.
  const isEntry = exactHeadword;
  setTimeout(async () => {
    if (!li.isConnected || isEntry) return;
    const row = await Vocab.lookup(q);
    if (row && row.exists && row.status !== "ignored" && li.isConnected && !li.classList.contains("wide")) showAdded(false, row.note);
  }, 350);
  return li;
}

/** A list of search results for `query`: the quick buttons (Spellcheck, Ask AI) work on it. */
function showResults(query, ...nodes) {
  showList(optionRows(query), ...nodes);
  resultsEl.dataset.query = query.trim();
  setTopInfo("search", el("div", { class: "top-title" }, el("span", null, "Search")), el("div", { class: "top-line" }, query.trim())); // shown at the top when the bar is at the bottom
  syncQuick();
}

function showHome() {
  entryEl.hidden = true;
  resultsEl.hidden = false;
  setStatus("");
  const list = recent();
  if (list.length) {
    const row = ([k, d, g]) => resultItem(k, d, g, null, null, () => removeRecent(k));
    showList(
      el("h2", null, "Recent", el("button", { class: "link", type: "button", onclick: clearRecent }, "Clear")),
      el("ul", { class: "results" }, list.slice(0, RECENT_SHOWN).map(row))
    );
  } else {
    // Nothing to show: dim the page so attention goes to the search bar.
    showList(el("p", { class: "hint empty-recent" }, "Recent searches will display here"));
    document.body.classList.add("idle");
  }
  showStats();
}

/** Every lookup, newest first, in pages of HISTORY_PAGE (#history). The search box becomes
    "Search history": what is typed filters the list (headword, key or gloss). */
function showHistory(filter = "") {
  entryEl.hidden = true;
  resultsEl.hidden = false;
  setStatus("");
  document.title = "History - 사전";
  document.body.classList.add("history-mode");
  input.placeholder = "Search history";
  const all = recent();
  const q = filter.trim().toLowerCase();
  const list = q ? all.filter(([k, d, g]) => [k, d, g].some((t) => (t || "").toLowerCase().includes(q))) : all;
  if (!list.length) {
    showList(el("p", { class: "hint" }, all.length ? `Nothing in your history matches ‘${filter.trim()}’.` : "No history yet. ", all.length ? null : el("a", { href: "#" }, "Back to search")));
    return;
  }
  const ul = el("ul", { class: "results" });
  const more = el("button", { class: "show-more", type: "button" });
  let shown = 0;
  const addMore = () => {
    const next = list.slice(shown, shown + HISTORY_PAGE);
    shown += next.length;
    appendParts(ul, ...next.map(([k, d, g]) => resultItem(k, d, g, null, null, () => removeRecent(k, true))));
    more.hidden = shown >= list.length;
    more.textContent = `Show ${Math.min(HISTORY_PAGE, list.length - shown)} more (${list.length - shown} left)`;
  };
  more.addEventListener("click", addMore);
  addMore();
  showList(
    el("h2", null, q ? `History · ${list.length} of ${all.length}` : `History · ${all.length}`, el("span", { class: "h2-actions" },
      el("a", { class: "link", href: "#" }, "Back to search"),
      el("button", { class: "link", type: "button", onclick: () => { localStorage.removeItem("recent"); history.replaceState(null, "", "#"); routeOnce(); } }, "Clear all"))),
    ul,
    more
  );
}

/** Leaving the history page: normal search box again. */
function leaveHistoryMode() {
  if (!document.body.classList.contains("history-mode")) return;
  document.body.classList.remove("history-mode");
  input.placeholder = SEARCH_PLACEHOLDER;
}

function removeRecent(key, inHistory = false) {
  localStorage.setItem("recent", JSON.stringify(recent().filter((r) => r[0] !== key)));
  if (inHistory && input.value.trim()) showHistory(input.value);
  else if (inHistory) {
    // Keep the page and how far it was opened: just drop the row.
    for (const li of resultsEl.querySelectorAll("ul.results li")) {
      if (li.querySelector("a")?.getAttribute("href") === wordHref(key)) li.remove();
    }
    const h = resultsEl.querySelector("h2");
    if (h?.firstChild) h.firstChild.textContent = `History · ${recent().length}`;
  } else showHome();
}

function clearRecent() {
  localStorage.removeItem("recent");
  showHome();
}

let searchToken = 0;

const ENGLISH_SHOWN = 10; // English results shown before "Show N more"

/** The English search results: the closest ENGLISH_SHOWN, the rest behind a button. */
function englishList(rows) {
  const entries = rows.map((r) => ({ r, li: resultItem(r.key, r.disp, r.en) }));
  const items = entries.map((x) => x.li);
  const list = el("ul", { class: "results" }, items.slice(0, ENGLISH_SHOWN));
  for (const { r, li } of entries.slice(0, ENGLISH_SHOWN)) enrichEnglishRow(li, r);
  if (items.length <= ENGLISH_SHOWN) return list;
  const rest = items.slice(ENGLISH_SHOWN);
  const more = el(
    "button",
    {
      type: "button",
      class: "show-more",
      onclick: () => {
        list.append(...rest);
        more.remove();
        for (const { r, li } of entries.slice(ENGLISH_SHOWN)) enrichEnglishRow(li, r);
      },
    },
    `Show ${rest.length} more`
  );
  return el("div", null, list, more);
}

/** English results only list the matched gloss, which doesn't tell "spread" (butter) from
    "spread" (disease). Once shown, each row loads its 기초사전 entry and adds the level, the part of
    speech and the other English words that entry's meanings use. Rows only from 우리말샘 stay as is. */
async function enrichEnglishRow(li, r) {
  const page = await Dict.entry(r.key).catch(() => null);
  if (!page || !li.isConnected) return;
  const lemma = r.en.toLowerCase();
  // A sense's English lemma is often several words: "rise; spread".
  const words = (l) => l.split(";").map((w) => w.trim()).filter(Boolean);
  const matched = (s) => (s.en || []).some(([l]) => words(l).some((w) => w.toLowerCase() === lemma));
  const e = (page.kr || []).find((x) => (x.senses || []).some(matched));
  if (!e) return;
  const sense = e.senses.find(matched);
  const a = li.querySelector("a");
  if (e.level && LEVEL[e.level[0]]) a.querySelector(".hw").after(el("span", { class: "level level-" + e.level[0] }, LEVEL[e.level[0]]));
  const also = [];
  for (const s of e.senses) for (const [l] of s.en || []) for (const w of words(l)) if (w.toLowerCase() !== lemma && !also.includes(w)) also.push(w);
  const def = (sense.en.find(([l]) => words(l).some((w) => w.toLowerCase() === lemma)) || [])[1];
  const extra = [hasPos(e.pos) ? label("pos", e.pos) : null, also.length ? el("span", { class: "also" }, "also: " + also.slice(0, 3).join("; ")) : null];
  if (extra.some(Boolean)) a.append(el("span", { class: "en-extra" }, ...extra));
  if (def) li.querySelector(".gloss").textContent = r.en + " — " + def;
}

async function search(q) {
  const token = ++searchToken;
  exactHeadword = false;
  offerRecent(null);
  entryEl.hidden = true;
  resultsEl.hidden = false;
  const query = q.trim();
  if (!query) return showHome();

  const isLatin = /^[a-z\s'.,-]+$/i.test(query);
  const key = Dict.toKey(query);
  try {
    if (HAN_ONLY.test(query)) return await searchHanja(query, token);
    if (isLatin) {
      const rows = await Dict.english(query, !showOd());
      if (token !== searchToken) return;
      showResults(query, el("h2", null, "Korean translations"), rows.length ? englishList(rows) : el("p", { class: "hint" }, "No results."));
      return;
    }

    const hangul = /^[\uac00-\ud7a3]+$/.test(key);
    const [allRows, bases] = await Promise.all([
      Dict.prefixRows(key),
      hangul && key.length >= 2 ? Dict.baseForms(key) : [],
    ]);
    if (token !== searchToken) return;

    const rows = allRows.filter(shownRow);
    const exact = rows.filter((r) => r[0] === key);
    exactHeadword = exact.length > 0;
    offerRecent(exact[0] || null);
    const rest = rows.filter((r) => r[0] !== key).slice(0, RESULT_LIMIT);
    const shown = new Set(rows.map((r) => r[0]));
    const baseRows = bases.filter((b) => !shown.has(b.row[0]) && shownRow(b.row));

    const parts = [];
    if (baseRows.length) {
      parts.push(
        el("h2", null, "Dictionary form"),
        el(
          "ul",
          { class: "results bases" },
          baseRows.slice(0, 6).map(({ row: r }) => resultItem(r[0], r[1], r[2], r[3], query + " →"))
        )
      );
    }
    if (exact.length || rest.length) {
      parts.push(el("h2", null, "Headwords")); // always labelled: the Ask AI section follows
      parts.push(el("ul", { class: "results" }, [...exact, ...rest].map((r) => resultItem(r[0], r[1], r[2], r[3]))));
    }
    if (!parts.length) parts.push(el("h2", null, "Headwords"), el("p", { class: "hint" }, "No results.")); // under its heading
    const yours = el("div", { class: "your-words", hidden: true });
    parts.push(yours);
    showResults(query, ...parts);
    if (hangul) yourWords(yours, key, new Set([...shown, ...baseRows.map((b) => b.row[0])]), token);
    // "Did you mean": spellings with a similar-sounding letter changed (ㄷ/ㅌ, ㅗ/ㅓ...), always
    // under the headwords. Loaded after the list is shown, and only once typing has paused.
    if (hangul && Array.from(key).length >= 2) {
      const have = new Set([...shown, ...baseRows.map((b) => b.row[0])]);
      await new Promise((r) => setTimeout(r, 350));
      if (token !== searchToken) return;
      const sim = (await Dict.similar(key, !shown.size)).filter((x) => shownRow(x.row) && !have.has(x.row[0]));
      if (token !== searchToken || !sim.length) return;
      sim.sort((x, y) => x.dist - y.dist || (y.row[3] ? 1 : 0) - (x.row[3] ? 1 : 0)); // closer spellings first, then learner words
      resultsEl.append(el("div", { class: "did-you-mean" }, el("h2", null, "Did you mean"), el("ul", { class: "results" }, sim.slice(0, 8).map(({ row: r }) => resultItem(r[0], r[1], r[2], r[3])))));
    }
  } catch (err) {
    if (token === searchToken) showList(el("p", { class: "error" }, "Failed to load: " + err.message));
  }
}

/** "Your words": words and phrases in your vocabulary that this dictionary doesn't have (ones you added, or
    another app did), whose spelling starts with the search, so they come up like headwords (Alex, 2027-01-02).
    Each links to the search for it, which shows its added box (meaning, status, priority). */
const YOUR_WORDS_SHOWN = 10;
const YOUR_WORDS_CHECKED = 60; // candidates looked up in the index (cached shards) per search
async function yourWords(host, key, shown, token) {
  const cands = Vocab.prefixWords(key).filter((w) => !shown.has(w.key) && w.key !== key);
  if (!cands.length) return;
  // Shortest first, so the closest matches are checked; dictionary words are dropped (they show as headwords).
  cands.sort((a, b) => a.key.length - b.key.length || a.key.localeCompare(b.key));
  const checked = await Promise.all(cands.slice(0, YOUR_WORDS_CHECKED).map(async (w) => {
    const r = await Dict.row(w.key).catch(() => null);
    return r && shownRow(r) ? null : w; // shown as a headword already (a hidden 우리말샘 word counts as yours)
  }));
  if (token !== searchToken || !host.isConnected) return;
  const mine = checked.filter(Boolean).slice(0, YOUR_WORDS_SHOWN);
  if (!mine.length) return;
  const items = mine.map((w) => {
    const gloss = el("span", { class: "gloss" }, "Added by you");
    Vocab.lookup(w.lemma).then((r) => r?.note && gloss.isConnected && (gloss.textContent = r.note)).catch(() => {});
    return el("li", null, el("a", { href: "#q=" + encodeURIComponent(w.lemma) }, el("span", { class: "hw" }, w.lemma), vocabMarker(w.key), gloss));
  });
  setChildren(host, el("h2", null, "Your words"), el("ul", { class: "results" }, items));
  host.hidden = false;
}

// ------------------------------------------------------------------ Ask AI
// Every search list ends with an "Ask AI" section of two rows. Tapping one opens a Gemini
// chat (chat.js) that streams the answer (Alex, 2026-11-07; before, they showed a fixed
// JSON answer in the list). The prompts are SPELL_PROMPT / DEFINE_PROMPT in chat.js.
//   spell:  "did I misspell it?" -> the dictionary words probably meant
//   define: "define it" -> meaning, examples and origin of a word the dictionary lacks

const AI_MODES = {
  spell: { title: ["Spellcheck ", ""], hint: "Find the word you meant (typos, misremembered spelling)" },
  define: { title: ["Define ", ""], hint: "For words this dictionary doesn't have (slang, new words): meaning, examples, origin" },
};

/** "✦ Spellcheck 사랑": the query in its own span, so a long one is cut short (…)
    rather than the words around it. */
function aiLabel(mode, query) {
  const [before, after] = AI_MODES[mode].title;
  return [el("span", null, "✦ " + before), el("span", { class: "ai-q" }, query), after ? el("span", null, after) : null];
}

let aiModule = null;
/** ai.js and the Firebase SDK (~300 KB), loaded once: on the first press of an Ask AI row
    (pointerdown, slightly before the click), so ordinary searches never load them. The
    sign-in popup still opens within the tap's user activation (Chrome allows ~5 s). */
function loadAI() {
  aiModule ||= import("./ai.js").catch((err) => {
    aiModule = null;
    throw err;
  });
  return aiModule;
}


function showAskRow(box, query, mode) {
  setChildren(
    box,
    el(
      "ul",
      { class: "results" },
      el(
        "li",
        null,
        el(
          "button",
          { type: "button", class: "row ask-ai", onpointerdown: () => loadAI().catch(() => {}), onclick: () => askAI(query, mode) },
          el("span", { class: "ai-title" }, ...aiLabel(mode, query.trim())),
          el("span", { class: "gloss" }, AI_MODES[mode].hint)
        )
      )
    )
  );
}

/** An Ask AI row was tapped: open a Gemini chat about the query (chat.js), which streams the answer. */
function askAI(query, mode, focus = false) {
  chatUI.askAbout(mode, query.trim(), focus);
}

// ------------------------------------------------------------------ highlighting
// The page's word is highlighted wherever it appears in Korean body text: definitions,
// examples, notes (먹다 -> 먹고, 먹어도; 춥다 -> 추운, 추워지다; 공부 -> 공부를). 우리말샘
// examples already mark it with {braces} (<b>), which are left as they are.

const HL_SKIP = "a, b, mark, button, h1, h2, h3, summary .hw, sup, .pron, .orig, .level, .tag, .pos, .ko-name, .ext, .src, .hanja, .hanja-word";
const HANGUL_RUN = /[\uac00-\ud7a3]+/g;
const initial = (ch) => Math.floor((ch.charCodeAt(0) - 0xac00) / 588); // 초성 of a syllable

/** Wraps occurrences of the word in <mark class="hl"> inside root. keys: the page key(s);
    display: the headword as written (phrases with spaces are matched as written). */
async function highlightWord(root, keys, display) {
  if (!root) return;
  keys = [...new Set(keys.filter(Boolean))];
  const nodes = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (/[\uac00-\ud7a3]/.test(n.data) && !n.parentElement.closest(HL_SKIP) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
  });
  while (walker.nextNode()) nodes.push(walker.currentNode);
  if (!nodes.length) return;

  // Each match: [node, start, length, form]; form = the conjugated text, checked below.
  const matches = [];
  const phrase = display && /\s/.test(display.trim()) ? display.trim() : null;
  for (const node of nodes) {
    if (phrase) {
      for (let i = node.data.indexOf(phrase); i >= 0; i = node.data.indexOf(phrase, i + phrase.length)) matches.push([node, i, phrase.length, null]);
      continue;
    }
    for (const m of node.data.matchAll(HANGUL_RUN)) {
      const len = matchLength(m[0], keys);
      if (len) matches.push([node, m.index, len[0], len[1]]);
    }
  }
  // A conjugation guess that is itself a learner word is that word instead (가게 "shop",
  // not 가다 + 게), so skip it. Only forms that start like the headword can be such a word
  // (갔지, 추운 can't), which also saves fetching index files for 갔, 추...
  const forms = [...new Set(matches.map((m) => m[3]).filter((f) => f && keys.some((k) => f[0] === k[0])))];
  const words = new Set();
  await Promise.all(
    forms.map(async (f) => {
      const r = await Dict.row(f).catch(() => null);
      if (r && r.length > 3) words.add(f);
    })
  );
  if (!root.isConnected) return;
  // Wrap from the end of each node so earlier offsets stay valid.
  for (const [node, start, length] of matches.filter((m) => !words.has(m[3])).reverse()) {
    const word = node.splitText(start);
    word.splitText(length);
    const mark = el("mark", { class: "hl" });
    word.replaceWith(mark);
    mark.append(word);
  }
}

/** How much of a Hangul run is the word: [length, form?] or null. form is set when the
    match relies on a conjugation guess (it over-generates; see highlightWord). */
function matchLength(run, keys) {
  for (const key of keys) {
    const verb = key.length > 1 && key.endsWith("다");
    if (!verb && key.length === 1) {
      // One syllable (가, 눈): only on its own or with a particle, not inside other words.
      if (run === key || Deinflect.candidates(run).includes(key)) return [key.length, null];
      continue;
    }
    if (run.startsWith(key)) return [key.length, null]; // noun + particle: just the noun
    if (!verb || initial(run) !== initial(key)) continue;
    for (let len = run.length; len >= 1; len--) {
      const form = run.slice(0, len);
      if (Deinflect.candidates(form).includes(key)) return [len, form];
    }
  }
  return null;
}

// ------------------------------------------------------------------ entry page

/** ▶ button for a hotlinked NIKL recording. The audio comes from a slow server, so the
    button shows a spinner (data-state=loading) until sound starts, and "!" if it fails.
    The Audio object is kept, so replays are instant. */
function playButton(url) {
  if (!url) return null;
  let audio = null;
  let errorTimer;
  const btn = el("button", { class: "play", type: "button", "aria-label": "Play pronunciation", "data-state": "idle" }, "▶");
  const set = (state) => {
    btn.dataset.state = state;
    btn.textContent = state === "error" ? "!" : state === "loading" ? "" : "▶";
    btn.setAttribute("aria-label", { loading: "Loading pronunciation…", error: "Couldn't load the pronunciation. Tap to retry." }[state] || "Play pronunciation");
  };
  btn.addEventListener("click", () => {
    clearTimeout(errorTimer);
    const fail = () => {
      set("error");
      errorTimer = setTimeout(() => btn.dataset.state === "error" && set("idle"), 4000);
    };
    if (!audio || btn.dataset.state === "error") {
      audio = new Audio(url);
      audio.addEventListener("playing", () => set("playing"));
      audio.addEventListener("ended", () => set("idle"));
      audio.addEventListener("error", fail);
    }
    audio.currentTime = 0;
    if (audio.readyState < 3) set("loading"); // not enough data yet: show the spinner
    audio.play().catch((err) => err.name !== "AbortError" && fail());
  });
  return btn;
}

function relationList(items, homAt, keyAt) {
  // group [type, display, ...] by type, preserving order
  const groups = new Map();
  for (const it of items) {
    if (!groups.has(it[0])) groups.set(it[0], []);
    groups.get(it[0]).push(it);
  }
  return el(
    "dl",
    { class: "rel" },
    [...groups].map(([type, list]) => [
      el("dt", { title: EN[type] ? type : null }, en(type)),
      el(
        "dd",
        null,
        list.flatMap((it, i) => [i ? ", " : null, wordLink(it[1], keyAt != null ? it[keyAt] : null, homAt != null ? it[homAt] : null)])
      ),
    ])
  );
}

function krSection(entries, naver, lemma) {
  return el(
    "section",
    { class: "source kr" },
    entries.map((e, i) =>
      el(
        "div",
        { class: "word" },
        el(
          "h3",
          null,
          e.w,
          entries.length > 1 && e.hom ? el("sup", null, e.hom) : null,
          e.level && LEVEL[e.level[0]] ? el("span", { class: "level level-" + e.level[0], title: e.level }, LEVEL[e.level[0]]) : null,
          i === 0 ? naver : null
        ),
        el(
          "p",
          { class: "meta" },
          hasPos(e.pos) ? label("pos", e.pos) : null,
          e.unit && e.unit !== "단어" ? label("tag", e.unit) : null,
          e.pron && e.pron.some(Boolean) ? el("span", { class: "pron" }, "[" + e.pron.filter(Boolean).join("/") + "]") : null,
          playButton(e.sound),
          e.origin ? el("span", { class: "orig" }, e.origin) : null
        ),
        hanjaInline(e.origin, e.w),
        e.note ? el("p", { class: "note" }, e.note) : null,
        el(
          "ol",
          { class: "senses" },
          (e.senses || []).map((s, n) =>
            el(
              "li",
              null,
              el("p", { class: "def" }, s.def),
              (s.en || []).map(([lemma, def]) =>
                el("p", { class: "en", lang: "en" }, el("b", null, lemma), def ? " — " + def : null)
              ),
              s.pat ? el("p", { class: "pat" }, "「" + s.pat + "」") : null,
              s.note ? el("p", { class: "note" }, s.note) : null,
              s.ex && s.ex.length ? krExamples(s.ex) : null,
              s.rel && s.rel.length ? relationList(s.rel, null, 2) : null,
              e.id && s.en && s.en[0] && s.en[0][0]
                ? variantBox(lemma, `kr${e.id}.${n + 1}`, { gloss: s.en[0][0], detail: s.en[0][1] || s.def, pos: hasPos(e.pos) ? e.pos : "" })
                : null
            )
          )
        ),
        e.related && e.related.length ? relationList(e.related, null, 2) : null
      )
    )
  );
}

function krExamples(ex) {
  // A few examples have empty lines; drop them rather than show "/ /".
  const text = (lines) => (lines || []).filter(Boolean);
  const phrases = ex.filter(([t]) => t === "구").map(([, lines]) => text(lines).join(" ")).filter(Boolean);
  const others = ex.filter(([t, lines]) => t !== "구" && text(lines).length);
  return el(
    "ul",
    { class: "ex" },
    phrases.length ? el("li", { class: "phrases" }, phrases.join(" / ")) : null,
    others.map(([type, lines]) =>
      type === "대화"
        ? el("li", { class: "dialog" }, text(lines).map((l, i) => el("span", null, (i % 2 ? "B: " : "A: ") + l)))
        : el("li", null, text(lines).join(" "))
    )
  );
}

function odSense(s, lemma, pos) {
  const gloss = ((s.tl || []).find(([lang]) => lang === "영어") || [])[1];
  return el(
    "li",
    null,
    el(
      "p",
      { class: "def" },
      s.type ? label("tag type", s.type) : null,
      (s.cat || []).map((c) => label("tag", c)),
      (s.reg || []).map((r) => label("tag region", r)),
      defText(s.def)
    ),
    s.pat && s.pat.length ? el("p", { class: "pat" }, "「" + s.pat.join(", ") + "」") : null,
    s.gram && s.gram.length ? el("p", { class: "note" }, s.gram.join(" ")) : null,
    s.sci ? el("p", { class: "sci" }, el("i", null, s.sci)) : null,
    s.tl && s.tl.length
      ? el("p", { class: "en", lang: "en" }, s.tl.map(([lang, t]) => (lang === "영어" ? t : `${t} (${en(lang)})`)).join("; "))
      : null,
    s.ex && s.ex.length
      ? el(
          "ul",
          { class: "ex" },
          s.ex.map((x) =>
            el(
              "li",
              null,
              marked(x.e),
              x.reg ? label("tag region", x.reg) : null,
              x.tr ? el("span", { class: "tr" }, " → ", marked(x.tr)) : null,
              x.orig ? el("span", { class: "tr" }, " (" + x.orig + ")") : null
            )
          )
        )
      : null,
    s.rel && s.rel.length ? relationList(s.rel, 2, 3) : null,
    s.relMore ? el("p", { class: "more" }, `and ${s.relMore} more`) : null,
    s.idiom && s.idiom.length ? relationList(s.idiom, 2, 3) : null,
    s.hist ? el("p", { class: "hist" }, "History: " + s.hist) : null,
    (s.norm || []).map(([type, desc]) => el("p", { class: "note" }, `${type}: ${desc}`)),
    s.t && gloss ? variantBox(lemma, "od" + s.t, { gloss: gloss.slice(0, 120), detail: s.def, pos: hasPos(pos) ? pos : "" }) : null,
    el("a", { class: "src", href: OPENDICT_SENSE + s.t, target: "_blank", rel: "noopener" }, "View on " + OD_NAME)
  );
}

function odWord(w, i, count, key, open, lemma) {
  const display = w.w || key;
  const orig =
    typeof w.orig === "string"
      ? w.orig
      : (w.orig || []).filter(([, o]) => o).map(([type, o]) => (type === "한자" || type === "고유어" ? o : `${o} (${en(type)})`)).join(" + ");
  // group consecutive senses by part of speech
  const groups = [];
  for (const s of w.senses) {
    const pos = s.pos || "품사 없음"; // labelled in English when rendered
    if (!groups.length || groups[groups.length - 1].pos !== pos) groups.push({ pos, senses: [] });
    groups[groups.length - 1].senses.push(s);
  }
  const allMarked = w.senses.every((s) => s.type);
  return el(
    "details",
    { class: "word", open: open },
    el(
      "summary",
      null,
      el("span", { class: "hw" }, display, count > 1 ? el("sup", null, i + 1) : null),
      w.wtype ? el("span", { class: "tag" }, WORD_TYPE[w.wtype] || w.wtype) : null,
      w.unit ? label("tag", w.unit) : null,
      allMarked ? label("tag type", w.senses[0].type) : null,
      orig ? el("span", { class: "orig" }, orig) : null,
      el("span", { class: "gloss" }, w.senses[0].def)
    ),
    el(
      "p",
      { class: "meta" },
      w.pron && w.pron.some(Boolean) ? el("span", { class: "pron" }, "[" + w.pron.filter(Boolean).join("/") + "]") : null,
      w.conj && w.conj.length ? el("span", { class: "conj" }, "Conjugation: " + [...w.conj, ...(w.abbr || [])].join(", ")) : null,
      w.origin ? el("span", { class: "orig" }, "Etymology: " + w.origin) : null
    ),
    hanjaInline(typeof w.orig === "string" ? w.orig : (w.orig || []).map(([, o]) => o).join(""), display),
    groups.map((g) =>
      el("div", { class: "pos-group" }, hasPos(g.pos) ? el("p", { class: "pos", title: EN[g.pos] ? g.pos : null }, en(g.pos)) : null, el("ol", { class: "senses" }, g.senses.map((s) => odSense(s, lemma, g.pos))))
    )
  );
}

function odSection(words, key, hasKr, lemma) {
  return el(
    "section",
    { class: "source od" },
    el("h2", null, OD_NAME, el("span", { class: "ko-name" }, "우리말샘")),
    words.map((w, i) => {
      const general = w.senses.some((s) => !s.type);
      return odWord(w, i, words.length, key, general && i < (hasKr ? 2 : 3), lemma);
    })
  );
}

const HAN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{3ffff}]/u;
const HAN_ONLY = /^[\s\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{3ffff}]+$/u;
const HANJA_SHOWN = 8; // hanja words shown before "N more"

/** Distinct hanja spellings on the page: [{text, word, gloss?}], 기초사전 first. */
function hanjaItems(page, key) {
  const items = new Map();
  const add = (text, word, gloss) => {
    if (!text || !HAN.test(text)) return;
    const it = items.get(text);
    if (!it) items.set(text, { text, word, gloss });
    else if (!it.gloss) it.gloss = gloss;
  };
  for (const e of page.kr || []) {
    const s = (e.senses || [])[0];
    add(e.origin, e.w, s && s.en && s.en[0] ? s.en[0][0] : null);
  }
  for (const w of showOd() ? page.od || [] : []) {
    const text = typeof w.orig === "string" ? w.orig : (w.orig || []).map(([, o]) => o).join("");
    const tl = w.senses.flatMap((s) => s.tl || []).find(([lang]) => lang === "영어");
    add(text, w.w || key, tl ? tl[1] : null);
  }
  return [...items.values()];
}

/** One hanja spelling with each character's reading and English meaning. */
function hanjaRow(item, table) {
  const chars = Array.from(item.text.replace(/[\s^\-]/g, ""));
  // When the spelling lines up with the headword syllable by syllable, show the
  // reading used in this word (樂 in 음악 -> 악) instead of every reading.
  const syl = Array.from(Dict.toKey(item.word));
  const aligned = syl.length === chars.length;
  const seen = new Set();
  const lines = [];
  chars.forEach((c, i) => {
    if (!HAN.test(c) || seen.has(c) || !table[c]) return;
    seen.add(c);
    const [readings, def] = table[c];
    const all = readings ? readings.split(" ") : [];
    const reading = aligned && all.includes(syl[i]) ? syl[i] : all.join("/");
    lines.push(
      el(
        "li",
        null,
        el("a", { class: "hz", href: hanjaHref(c), title: `Words using ${c}` }, c),
        el("span", { class: "rd" }, reading),
        el("span", { lang: "en" }, def)
      )
    );
  });
  if (!lines.length) return null;
  return el(
    "div",
    { class: "hanja-word" },
    el("p", { class: "hanja-head" }, el("span", { class: "hz" }, item.text), item.gloss ? el("span", { class: "en", lang: "en" }, item.gloss) : null),
    el("ul", { class: "hanja-chars" }, lines)
  );
}

/** The hanja of one word (entry / homonym), shown inside it, under its spelling (Alex, 2027-01-02: the
    separate "Hanja meanings" section at the bottom didn't say which meaning each spelling belonged to).
    Each character with its reading in this word and its English meaning; loads after the page renders. */
function hanjaInline(text, word) {
  if (!text || !HAN.test(text)) return null;
  const box = el("div", { class: "hanja-word inline", "aria-label": "Hanja" });
  const chars = Array.from(text).filter((c) => HAN.test(c));
  Dict.hanja(chars)
    .then((table) => {
      const row = hanjaRow({ text, word }, table);
      if (!row) return box.remove();
      setChildren(box, row.querySelector("ul.hanja-chars"));
    })
    .catch(() => box.remove());
  return box;
}

/** Hanja meanings (Unihan) as one section (no longer on entry pages; hanjaInline shows them per word). */
function hanjaSection(page, key) {
  const items = hanjaItems(page, key);
  if (!items.length) return null;
  const section = el("section", { class: "source hanja" }, el("h2", null, "Hanja meanings", el("span", { class: "ko-name" }, "한자")));
  const drop = () => {
    const group = section.closest(".group");
    section.remove();
    if (group && !group.querySelector("section")) group.remove();
  };
  const chars = items.flatMap((it) => Array.from(it.text).filter((c) => HAN.test(c)));
  // While the meanings load (a small file per group of hanja, the first time): the spellings with shimmering lines.
  const skel = el(
    "div",
    { class: "hanja-loading", "aria-label": "Loading hanja meanings" },
    items.slice(0, Math.min(items.length, 3)).map((it) => el("div", { class: "hanja-skel" }, el("span", { class: "hz-text" }, it.text), el("span", { class: "chat-skel" })))
  );
  section.append(skel);
  Dict.hanja(chars)
    .then((table) => {
      skel.remove();
      const rows = items.map((it) => hanjaRow(it, table)).filter(Boolean);
      if (!rows.length) return drop();
      appendParts(section, ...rows.slice(0, HANJA_SHOWN));
      if (rows.length > HANJA_SHOWN) {
        appendParts(section, el("details", { class: "more-hanja" }, el("summary", null, `${rows.length - HANJA_SHOWN} more`), rows.slice(HANJA_SHOWN)));
      }
    })
    .catch(drop);
  return section;
}

// 우리말샘 lists word roots (기특 of 기특하다) whose only definition is "‘기특하다’의 어근."
const ROOT_DEF = /^‘([^’]+)’의 어근\./;
const homonymless = (w) => w.replace(/\d+$/, "");

/** Words this page is the root of: [{key, display}], in page order. */
function rootTargets(page) {
  const out = new Map();
  for (const w of page.od || []) {
    for (const s of w.senses) {
      const m = ROOT_DEF.exec(s.def || "");
      if (!m) continue;
      const display = homonymless(m[1]);
      const key = Dict.toKey(display);
      if (!out.has(key)) out.set(key, { key, display });
    }
  }
  return [...out.values()];
}

/** Definition text, with the word in "‘X’의 어근." linked. */
function defText(def) {
  const m = ROOT_DEF.exec(def || "");
  if (!m) return def;
  return ["‘", wordLink(homonymless(m[1])), def.slice(1 + m[1].length)]; // rest starts at the closing ’
}

/** "Root of": the full word's English (기초사전), else its 우리말샘 translation/definition. */
function rootCard(target) {
  const card = el("div", { class: "root-word" }, el("h3", null, wordLink(target.display, target.key)));
  Dict.entry(target.key)
    .then((page) => {
      if (!page) return;
      const kr = page.kr || [];
      const level = kr.map((e) => e.level).find((l) => l && LEVEL[l[0]]);
      if (level) appendParts(card.firstChild, el("span", { class: "level level-" + level[0], title: level }, LEVEL[level[0]]));
      const en = kr.flatMap((e) => (e.senses || []).flatMap((s) => s.en || []));
      if (en.length) {
        appendParts(card, ...en.map(([lemma, def]) => el("p", { class: "en", lang: "en" }, el("b", null, lemma), def ? " — " + def : null)));
        return;
      }
      const senses = (page.od || []).flatMap((w) => w.senses);
      const tl = senses.flatMap((s) => s.tl || []).filter(([lang]) => lang === "영어").map(([, t]) => t);
      if (tl.length) appendParts(card, el("p", { class: "en", lang: "en" }, tl.join("; ")));
      const def = senses.find((s) => s.def && !ROOT_DEF.test(s.def));
      if (def) appendParts(card, el("p", { class: "def" }, def.def));
    })
    .catch(() => {});
  return card;
}

function rootSection(page, display) {
  const targets = rootTargets(page);
  if (!targets.length) return null;
  return el(
    "section",
    { class: "source root" },
    el("h2", null, "Root of", el("span", { class: "ko-name" }, "어근")),
    el("p", { class: "note" }, `${display} is a root, not used on its own. Full ${targets.length > 1 ? "words" : "word"}:`),
    targets.map(rootCard)
  );
}

const NAVER = {
  en: (q) => "https://en.dict.naver.com/#/search?query=" + encodeURIComponent(q),
  ko: (q) => "https://ko.dict.naver.com/#/search?query=" + encodeURIComponent(q),
  hanja: (q) => "https://hanja.dict.naver.com/#/search?query=" + encodeURIComponent(q),
};
const extLink = (href, text) => el("a", { href, target: "_blank", rel: "noopener" }, text);

/** A group of dictionary sections for one kind of reader; null when empty. */
function readerGroup(cls, title, koTitle, sections, labelled) {
  sections = sections.filter(Boolean);
  if (!sections.length) return null;
  // The banner only tells the two groups apart (Alex, 2026-11-07): a lone group has none.
  if (!labelled) return el("div", { class: "group plain " + cls }, sections);
  return el("div", { class: "group " + cls }, el("h2", { class: "group-h" }, title, el("span", { class: "ko-name" }, koTitle)), sections);
}

async function showEntry(key) {
  document.body.classList.remove("idle");
  ++searchToken; // cancel any pending search render
  resultsEl.hidden = true;
  entryEl.hidden = false;
  setChildren(entryEl);
  setStatus("Loading…");
  try {
    const page = await Dict.entry(key);
    setStatus("");
    if (!page) {
      setChildren(entryEl,
        el("p", { class: "hint" }, `No entry for ‘${key}’. `, el("a", { href: "#q=" + encodeURIComponent(key) }, "Search instead"))
      );
      return;
    }
    const kr = page.kr || [];
    const od = page.od || [];
    const odShown = showOd();
    const display = kr.length ? kr[0].w : od[0].w || key;
    document.title = display + " - 사전";
    if (document.activeElement !== input) input.value = display;
    const naverLinks = (tag) => el(tag, { class: "ext" }, "Naver ↗ ", extLink(NAVER.en(display), "English"), " · ", extLink(NAVER.ko(display), "국어사전"));
    // With a 기초사전 entry the links sit at the top right of its first entry; otherwise under the title.
    const naver = kr.length ? null : naverLinks("p");
    if (!kr.length && !odShown) {
      // Reached by a link or a recent lookup while 우리말샘 is hidden.
      setChildren(entryEl,
        el("h1", null, display),
        naver,
        el(
          "p",
          { class: "hint od-hidden" },
          `‘${display}’ is only in ${OD_NAME} (우리말샘), a dictionary for Korean readers. `,
          el("button", { class: "link", type: "button", onclick: () => setKoreanOnly(true) }, "Show Korean-only dictionaries")
        )
      );
      window.scrollTo(0, 0);
      return;
    }
    setChildren(entryEl,
      el("div", { class: "entry-head" }, el("h1", { "data-vkey": key, "data-display": display }, display), vocabBox(key, display)),
      customVariants(Vocab.lemmaOf(display)),
      naver,
      // 기초사전 is written for learners (English equivalents); 우리말샘 for native speakers.
      ...(() => {
        const enSections = [odShown ? rootSection(page, display) : null, kr.length ? krSection(kr, naverLinks("span"), Vocab.lemmaOf(display)) : null];
        const koSections = [odShown && od.length ? odSection(od, key, kr.length > 0, Vocab.lemmaOf(display)) : null];
        const both = enSections.some(Boolean) && koSections.some(Boolean);
        return [
          readerGroup("for-en", "For English readers", "영어 풀이", enSections, both),
          readerGroup("for-ko", "For Korean readers", "한국어 풀이", koSections, both),
        ];
      })()
    );
    window.scrollTo(0, 0);
    // Only one meaning on the page: "Learn this meaning separately" makes no sense there.
    const meaningBoxes = [...entryEl.querySelectorAll(".variant-box")].filter((b) => !b.closest(".variant-custom"));
    if (meaningBoxes.length === 1) {
      meaningBoxes[0].dataset.only = "1";
      paintVariant(meaningBoxes[0]);
    }
    highlightWord(entryEl, [key], display).catch((err) => console.warn("highlight:", err));
    const r = await Dict.row(key).catch(() => null);
    remember(key, display, r ? r[2] : "");
  } catch (err) {
    setStatus("Failed to load: " + err.message);
  }
}

// ------------------------------------------------------------------ hanja page

/** #h=<char>: the character's readings and meaning, then the words written with it. */
async function showHanja(ch, typed = false) {
  document.body.classList.remove("idle");
  ++searchToken; // cancel any pending search render
  resultsEl.hidden = true;
  entryEl.hidden = false;
  setChildren(entryEl);
  document.title = ch + " - 사전";
  if (!typed && document.activeElement !== input) input.value = "";
  setStatus("Loading…");
  try {
    const [info, words] = await Promise.all([Dict.hanja([ch]), Dict.hanjaWords(ch)]);
    setStatus("");
    const [readings, def] = info[ch] || ["", ""];
    // Without 우리말샘: only 기초사전 spellings (rows with a 5th element), counted by k.
    const rows = words ? words.r.filter((r) => showOd() || r.length > 4) : [];
    const total = !words ? 0 : showOd() ? words.n : words.k ?? rows.length;
    setChildren(entryEl,
      el(
        "div",
        { class: "hanja-title" },
        el("h1", { class: "hz" }, ch),
        el("div", null, readings ? el("p", { class: "rd" }, readings.split(" ").join(" · ")) : null, def ? el("p", { lang: "en" }, def) : null)
      ),
      el("p", { class: "ext" }, "Naver ↗ ", extLink(NAVER.hanja(ch), "한자사전")),
      el(
        "h2",
        null,
        total ? `${total.toLocaleString()} ${total === 1 ? "word" : "words"} using ${ch}` : `No words using ${ch}`,
        total > rows.length ? el("span", { class: "ko-name" }, `top ${rows.length} shown`) : null
      ),
      el("div", { class: "hanja-mine" }), // your words with it (filled in below when signed in)
      rows.length
        ? el("ul", { class: "results hanja-words" }, rows.map(([key, disp, spelling, gloss, level]) => resultItem(key, disp, gloss, level, spelling)))
        : null
    );
    window.scrollTo(0, 0);
    hanjaMine(ch);
  } catch (err) {
    setStatus("Failed to load: " + err.message);
  }
}

/** On a hanja's page, signed in: the words you are learning and know that are written with it, as chips (learning
    first), so you see the family of words it ties together. All of them, not only the top 300 of the list below. */
async function hanjaMine(ch) {
  const box = entryEl.querySelector(".hanja-mine");
  if (!box || !Vocab.active) return;
  const st = await Dict.stats().catch(() => null);
  if (!st || !st.hj || !box.isConnected) return;
  const learning = [];
  const known = [];
  for (const [key, status] of Vocab.all()) {
    const pairs = st.hj[key];
    if (!pairs || (status !== "known" && status !== "learning")) continue;
    for (let i = 0; i < pairs.length; i += 2) if (pairs[i] === ch) (status === "known" ? known : learning).push(key);
  }
  if (!learning.length && !known.length) return;
  const chip = (key, cls) => el("a", { class: "mine-chip " + cls, href: wordHref(key) }, key);
  setChildren(
    box,
    el("h2", null, `Your words with ${ch}`, el("span", { class: "ko-name" }, `${known.length} known · ${learning.length} learning`)),
    el("div", { class: "mine-chips" }, learning.sort().map((k) => chip(k, "learning")), known.sort().map((k) => chip(k, "known")))
  );
}

/** Typed hanja: one character opens its hanja page; several list the words spelled with them. */
async function searchHanja(query, token) {
  const chars = Array.from(query.replace(/\s+/g, ""));
  if (chars.length === 1) {
    showHanja(chars[0], true);
    return;
  }
  const spelled = chars.join("");
  const words = await Dict.hanjaWords(chars[0]);
  if (token !== searchToken) return;
  const rows = words ? words.r.filter((r) => r[2].includes(spelled) && (showOd() || r.length > 4)) : [];
  showList(
    el("ul", { class: "hanja-chars" }, chars.filter((c, i) => chars.indexOf(c) === i).map((c) => el("li", null, el("a", { class: "hz", href: hanjaHref(c) }, c)))),
    el("h2", null, rows.length ? `Words written ${spelled}` : `No words written ${spelled}`),
    rows.length ? el("ul", { class: "results hanja-words" }, rows.map(([key, disp, spelling, gloss, level]) => resultItem(key, disp, gloss, level, spelling))) : null
  );
}

// ------------------------------------------------------------------ routing

function route() {
  const hash = location.hash.slice(1);
  const params = new URLSearchParams(hash);
  // A word's page has no Settings button in the top row (just the data attribution).
  document.body.classList.toggle("entry-page", params.has("w") || params.has("h"));
  setTopInfo("");
  if (hash !== "history") leaveHistoryMode();
  if (hash === "history") {
    if (!document.body.classList.contains("history-mode")) input.value = "";
    showHistory(input.value);
  } else if (params.has("h")) {
    const ch = Array.from(params.get("h"))[0];
    if (ch) showHanja(ch);
    else showHome();
  } else if (params.has("w")) {
    const key = params.get("w");
    showEntry(key);
  } else if (params.has("q")) {
    const q = params.get("q");
    if (input.value !== q) input.value = q;
    document.title = "사전";
    search(q);
  } else {
    input.value = "";
    document.title = "사전";
    showHome();
  }
  syncQuick();
}

let debounce;
/** Show results for the box's text (typing replaces the history entry; leaving a word pushes one). */
function goSearch() {
  clearTimeout(debounce);
  if (location.hash === "#history") return showHistory(input.value); // filters the history instead
  const q = input.value;
  const hash = q.trim() ? "#q=" + encodeURIComponent(q) : "#";
  if (/^#[wh]=/.test(location.hash) || !location.hash) history.pushState(null, "", hash);
  else history.replaceState(null, "", hash);
  routeOnce();
}
input.addEventListener("input", () => {
  clearTimeout(debounce);
  // A keyboard re-committing its text just after Enter blurred the box (see below).
  if (lastSubmit && document.activeElement !== input && Date.now() - lastSubmit.t < 1000) {
    if (input.value !== lastSubmit.q) input.value = lastSubmit.q;
    return;
  }
  debounce = setTimeout(goSearch, 120);
});

// Enter: show the result list for what was typed (no auto-opening the first
// match) and close the keyboard so the whole list is visible to tap from.
// Android keyboards (Korean especially) may still be composing when Enter is
// pressed (text underlined). Blurring then makes the keyboard commit the
// composing text a second time (히히 -> 히히히히), so wait for compositionend,
// and if the text still changes during the blur, the submitted text wins.
let composing = false;
let pendingSubmit = null;
let lastSubmit = null; // {q, t}: text and time of the last Enter
input.addEventListener("compositionstart", () => (composing = true));
input.addEventListener("compositionend", () => {
  composing = false;
  const run = pendingSubmit;
  pendingSubmit = null;
  if (run) setTimeout(run, 0); // let the committed text land in input.value first
});

function submitSearch() {
  setTimeout(rememberPending, 0); // pressing Search settles on it (after goSearch has shown the list for this text)
  const q = input.value;
  lastSubmit = { q, t: Date.now() };
  goSearch();
  const at = location.href;
  input.blur();
  setTimeout(() => {
    if (input.value === q || location.href !== at) return; // (left the page meanwhile: leave the box alone)
    clearTimeout(debounce);
    input.value = q;
    goSearch();
  }, 50);
}

$("#search-form").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!composing) return submitSearch();
  const run = () => {
    if (pendingSubmit === run) pendingSubmit = null;
    submitSearch();
  };
  pendingSubmit = run;
  setTimeout(() => pendingSubmit === run && run(), 300); // keyboard never ended the composition
});

input.addEventListener("focus", () => {
  if (!entryEl.hidden && input.value.trim()) {
    history.pushState(null, "", "#q=" + encodeURIComponent(input.value));
    routeOnce();
  }
});

$("#home").addEventListener("click", () => {
  input.value = "";
  setTimeout(() => input.focus(), 0);
});

// Setting "Search bar at the bottom" (body.bottom-bar, phones only): the bar sits at the
// bottom and moves to the top (CSS body.searching) while the search box is focused,
// i.e. while typing. The room it takes at the top is always kept while it is at the bottom
// (body.keep-gap, holding the settings button), so nothing jumps when it moves up to type
// (Alex: "I've said this like 50 times").
function moveBar() {
  clearTimeout(barTimer);
  barTimer = null;
  const body = document.body;
  const searching = document.activeElement === input;
  body.classList.toggle("searching", searching);
  if (searching) body.classList.remove("keep-gap");
  else keepGap();
}

/** With the bottom bar, the room the bar takes at the top is always kept (holding the settings
    button), so the page doesn't jump when the bar moves up to type. Measured as if the bar were at
    the top: the class change and measurement happen in one task, so nothing is painted in between. */
function keepGap() {
  const body = document.body;
  if (!settings.bottomBar) return body.classList.remove("keep-gap");
  if (body.classList.contains("searching")) return; // the bar is up there now
  body.classList.add("searching");
  body.style.setProperty("--bar-h", $("header").offsetHeight + "px");
  body.classList.remove("searching");
  body.classList.add("keep-gap");
}
window.addEventListener("resize", () => document.activeElement !== input && keepGap());

// The on-screen keyboard, seen through the visual viewport: it shrinks when the
// keyboard opens and grows back when it closes.
const vv = window.visualViewport;
const KEYBOARD_MIN = 150; // px; smaller changes are browser toolbars, not a keyboard
let fullHeight = vv ? vv.height : 0; // viewport height without a keyboard
let keyboardOpen = false;
let barTimer = null; // a drop to the bottom waiting for the keyboard to close
const BAR_WAIT_MS = 800; // longest wait for the keyboard's closing animation

/** Typing ended: drop the bar to the bottom, but only once the keyboard has finished
    closing. While it animates, the bottom of the layout viewport rises in steps, and a
    fixed-bottom bar rode those steps down (Alex: it "glitches down"). Staying at the top
    until then makes it one instant move. */
function updateBar() {
  const dropping = settings.bottomBar && document.activeElement !== input && document.body.classList.contains("searching");
  if (dropping && vv && vv.height < fullHeight - 8) {
    clearTimeout(barTimer);
    barTimer = setTimeout(moveBar, BAR_WAIT_MS);
    return;
  }
  moveBar();
}
input.addEventListener("focus", updateBar);
input.addEventListener("blur", () => setTimeout(updateBar, 0));

// Quick buttons (phones): Clear, Spellcheck and Define float just above the on-screen keyboard
// while typing (fixed to the bottom of the layout viewport, which the keyboard shrinks:
// interactive-widget=resizes-content), and sit above the search bar over a search list when
// the keyboard is closed. Pressing one keeps focus, so the keyboard stays open for Clear.
const quickBar = $("#quick-bar");
const quickClear = $("#clear-input");
const quickSend = quickBar.querySelector('[data-mode="send"]');

/** Does the text read like a message to an AI (a question or a few words) more than a dictionary
    lookup? Then the Ask AI button gets an outline. */
function looksLikePrompt(text) {
  const t = text.trim();
  if (!t) return false;
  const words = t.split(/\s+/);
  if (/[?？]$/.test(t) && words.length >= 2) return true;
  if (words.length >= 4) return true;
  if (words.length >= 3 && /^(what|how|why|when|where|who|which|can|could|should|is|are|do|does|did|explain|translate|tell|give|show|difference|meaning)\b/i.test(t)) return true;
  return words.length >= 3 && /[\uac00-\ud7a3]/.test(t) && t.length >= 8; // a Korean sentence
}

function syncQuick() {
  const typing = document.activeElement === input;
  const text = input.value.trim();
  const hasQuery = !!resultsEl.dataset.query && !resultsEl.hidden;
  const chatOpen = typeof chatUI !== "undefined" && chatUI.isOpen;
  // Ask AI always shows; Spellcheck needs something to check, Clear something to clear.
  quickBar.hidden = chatOpen;
  quickClear.hidden = !input.value || !(typing || hasQuery);
  quickBar.classList.toggle("above-bar", !typing && settings.bottomBar);
  quickSend.classList.toggle("prompt-like", looksLikePrompt(input.value));
  // Something typed: a button above ✦ sends it to Gemini in one tap (shown when Clear is).
  quickSend.hidden = !text || !(typing || hasQuery);
  if (text) {
    quickSend.textContent = "✦ " + text;
    quickSend.title = "Ask Gemini “" + text + "”";
    quickSend.setAttribute("aria-label", "Ask Gemini " + text);
  }
}
input.addEventListener("focus", syncQuick);
input.addEventListener("blur", () => setTimeout(rememberPending, 0)); // closing the keyboard settles on it
document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && rememberPending());
// Switching apps closes the keyboard but leaves the box focused (Android), and no viewport resize reaches the page
// while it is hidden, so the bar would stay at the top. Leaving the app ends the typing: blur, and the bar goes down.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    if (document.activeElement === input) input.blur();
  } else settleSoon();
});
window.addEventListener("pageshow", settleSoon);
window.addEventListener("focus", settleSoon);

/** Back in the app (or the window got the focus again): whatever happened meanwhile, put the bar where it belongs.
    No keyboard: the box loses the focus; the box not focused but the bar still up: it goes down now. Checked a few
    times, because the viewport size Android reports right after the switch can be stale. */
let focusSeq = 0; // counts the box getting the focus: a check never blurs a focus that came after it was scheduled
input.addEventListener("focus", () => focusSeq++);
function settleBar(seq) {
  if (!vv) return;
  trackFull();
  const noKeyboard = vv.height >= fullHeight - KEYBOARD_MIN / 2;
  if (document.activeElement === input && noKeyboard && seq === focusSeq) input.blur();
  if (document.activeElement !== input && document.body.classList.contains("searching") && noKeyboard) moveBar();
}
function settleSoon() {
  const seq = focusSeq;
  for (const ms of [0, 250, 700, 1500]) setTimeout(() => settleBar(seq), ms);
}
window.addEventListener("pagehide", rememberPending);
input.addEventListener("input", syncQuick);
input.addEventListener("blur", () => setTimeout(syncQuick, 0));
quickBar.addEventListener("pointerdown", (e) => e.preventDefault());
quickBar.addEventListener("mousedown", (e) => e.preventDefault());
quickClear.addEventListener("click", () => {
  const focused = document.activeElement === input; // only keep the keyboard up if it was up
  input.value = "";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  if (focused) input.focus();
  syncQuick();
});
for (const btn of quickBar.querySelectorAll(".q-ai")) {
  btn.addEventListener("pointerdown", () => loadAI().catch(() => {}));
  btn.addEventListener("click", () => {
    const typing = document.activeElement === input;
    // What is in the box right now (results can lag behind a debounce while you are still typing).
    const query = (input.value || resultsEl.dataset.query || "").trim();
    if (typing) input.blur();
    if (!query && btn.dataset.mode !== "ask") return;
    askAI(query, btn.dataset.mode, typing); // the chat's box gets the focus (keyboard) only if the keyboard was up
  });
}

// Dismissing the keyboard (Android back/down button, iOS swipe) leaves the box focused, so when the viewport grows
// back, blur the box (the bar returns to the bottom, and no cursor is left blinking without a keyboard).
// fullHeight is the tallest viewport seen at this width (a keyboard only ever makes it shorter), so it stays right
// when the keyboard was already up as the box got the focus, e.g. coming back from the chat with its keyboard open.
let fullWidth = vv ? vv.width : 0;
function trackFull() {
  if (Math.abs(vv.width - fullWidth) > 1) {
    fullWidth = vv.width; // rotation: start again
    fullHeight = vv.height;
  } else if (vv.height > fullHeight) fullHeight = vv.height;
}
if (vv) {
  vv.addEventListener("resize", () => {
    trackFull();
    if (barTimer) {
      if (vv.height >= fullHeight - 8) moveBar(); // keyboard gone: move now
      return;
    }
    if (document.activeElement !== input) {
      keyboardOpen = false;
      return;
    }
    if (vv.height < fullHeight - KEYBOARD_MIN) keyboardOpen = true;
    else if (keyboardOpen && vv.height > fullHeight - KEYBOARD_MIN / 2) {
      keyboardOpen = false;
      input.blur();
    }
  });
  input.addEventListener("focus", () => {
    trackFull();
    keyboardOpen = vv.height < fullHeight - KEYBOARD_MIN; // the keyboard may already be up (from the chat)
  });
}

// Link clicks fire hashchange (and usually popstate); back/forward may fire
// either. Route once per distinct URL.
let lastRouted = null;
function routeOnce() {
  if (location.href === lastRouted) return;
  lastRouted = location.href;
  route();
}
// Android: the keyboard's dismiss (▼ / back) can also go back in history. While typing from the home page that is
// the home page, which empties the box. A history step that arrives while the box still has the focus is taken as
// the keyboard closing: the search is put back and the keyboard closed instead.
function routeFromHistory() {
  const was = lastRouted ? new URL(lastRouted).hash : "";
  const toHome = location.hash === "" || location.hash === "#";
  if (document.activeElement === input && was.startsWith("#q=") && toHome && location.href !== lastRouted) {
    history.pushState(null, "", lastRouted);
    input.blur();
    return;
  }
  routeOnce();
}
window.addEventListener("hashchange", routeFromHistory);
window.addEventListener("popstate", routeFromHistory);

// ------------------------------------------------------------------ settings dialog

const settingsDialog = $("#settings");
const koreanOnlyBox = $("#set-korean-only");

/** Saves the setting and redraws the current page with it. */
function setKoreanOnly(on) {
  saveSetting("koreanOnly", on);
  koreanOnlyBox.checked = on;
  lastRouted = null;
  routeOnce();
}

const bottomBarBox = $("#set-bottom-bar");
const applyBottomBar = () => document.body.classList.toggle("bottom-bar", settings.bottomBar);
applyBottomBar();
keepGap();
window.addEventListener("load", () => document.activeElement !== input && keepGap());
bottomBarBox.addEventListener("change", () => {
  saveSetting("bottomBar", bottomBarBox.checked);
  applyBottomBar();
  if (document.activeElement !== input) keepGap();
});

// The version button is in Settings now; the cog gets a dot while an update is waiting.
{
  const ver = $("#version");
  const gear = $("#settings-btn");
  const sync = () => gear.toggleAttribute("data-update", ver.dataset.state === "stale" || ver.dataset.state === "updating");
  new MutationObserver(sync).observe(ver, { attributes: true, attributeFilter: ["data-state"] });
  sync();
}

$("#settings-btn").addEventListener("click", () => {
  koreanOnlyBox.checked = showOd();
  bottomBarBox.checked = settings.bottomBar;
  settingsDialog.showModal();
});
koreanOnlyBox.addEventListener("change", () => setKoreanOnly(koreanOnlyBox.checked));
// A tap on the backdrop (outside the box) closes it too.
settingsDialog.addEventListener("click", (e) => e.target === settingsDialog && settingsDialog.close());

Dict.init().catch(() => {});
Vocab.on(paintVocab);
Vocab.init(loadAI); // word statuses, only when a sign-in is remembered
routeOnce();
updateBar();
// Empty home: put the cursor in the search box. Not on phones — focusing there
// would move the bar to the top and may pop the keyboard unasked.
if (document.body.classList.contains("idle") && !phone.matches) input.focus({ preventScroll: true });

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});

// ------------------------------------------------------------------ version check
// The update light is shared by Alex's Pages sites (github.com/alexknight0/pages-common).
// sw.js keeps a copy of it for offline use. Updating fetches every shell file past the HTTP
// cache; those requests go through the service worker (network-first), which stores the
// fresh copies, so the reload can't pick up stale ones.
let versionStatusTimer;
import("https://cdn.jsdelivr.net/gh/alexknight0/pages-common@1.0.0/update.js")
  .then(({ initUpdateLight }) => initUpdateLight({
    version: VERSION,
    buttons: "#version",
    serviceWorker: true,
    report(text) {
      clearTimeout(versionStatusTimer);
      setStatus(text);
      versionStatusTimer = setTimeout(() => statusEl.textContent === text && setStatus(""), 4000);
    },
    beforeUpdate() {
      clearTimeout(versionStatusTimer);
      if (statusEl.textContent === $("#version").title) setStatus("");
    },
  }))
  .catch((e) => {
    console.warn("update light:", e);
    for (const b of document.querySelectorAll(".version")) {
      b.dataset.state = "unknown";
      b.title = "Couldn't load the update check (offline?).";
    }
  });

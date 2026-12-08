// "Ask AI" for searches that find nothing: Gemini guesses which word was meant
// (typo, misremembered spelling, conjugated form, romanisation, wrong keyboard layout).
//
// Sign-in and the Gemini API key use the Netflix Dual Subs extension's Firebase project
// (dual-subs-2b0407), so a key saved by either is used by both:
//   users/{uid}/settings/geminiKey  { value: JSON string, updated }
// Its Firestore rules only let Alex's account read/write its own users/{uid}.
// app.js imports this module lazily (when an Ask AI row is shown), so the Firebase SDK
// never loads for ordinary lookups.
import { initializeApp } from "https://www.gstatic.com/firebasejs/13.0.0/firebase-app.js";
import {
  initializeAuth, browserLocalPersistence, browserPopupRedirectResolver, GoogleAuthProvider, signInWithPopup,
} from "https://www.gstatic.com/firebasejs/13.0.0/firebase-auth.js";
import {
  getFirestore, doc, getDoc, setDoc, serverTimestamp,
} from "https://www.gstatic.com/firebasejs/13.0.0/firebase-firestore-lite.js";

const firebaseConfig = {
  apiKey: "AIzaSyAwUezOndGsztkWGH00Z-PqNRUnyZHouHU", // public by design; rules enforce access
  authDomain: "dual-subs-2b0407.firebaseapp.com",
  projectId: "dual-subs-2b0407",
  appId: "1:729739067887:web:134e9a9668a73c6b69f61a",
};
// A named app, so the sign-in is stored under its own localStorage key
// (firebase:authUser:<apiKey>:korean-dict) and not shared with other pages on the origin.
const app = initializeApp(firebaseConfig, "korean-dict");
const auth = initializeAuth(app, { persistence: browserLocalPersistence, popupRedirectResolver: browserPopupRedirectResolver });
const db = getFirestore(app);

// Fast flash-lite models. On a quota (429), missing model (404), overload (5xx) or a
// reply slower than MODEL_TIMEOUT_MS, try the next. 3.1 first: on 2026-11-04,
// gemini-3.5-flash-lite (the extension's first choice) took 20-30 s per reply while
// 3.1 took 1-3 s with equally good answers (~/.tmp/korean-dict-ai/define-variants.mjs).
const GEMINI_MODELS = ["gemini-3.1-flash-lite", "gemini-flash-lite-latest", "gemini-3.5-flash-lite"];
const MODEL_TIMEOUT_MS = 15000; // the last model gets LAST_MODEL_TIMEOUT_MS
const LAST_MODEL_TIMEOUT_MS = 60000;
const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models/";
const SUGGESTION_LIMIT = 5;
const FOUND_LIMIT = 10; // search results passed to the spelling prompt
const CACHE_KEY = "korean-dict-ai"; // localStorage {query: {suggestions, model, at}}
const CACHE_MAX = 100;

export class BadKeyError extends Error {
  name = "BadKeyError";
}

/** The signed-in user, or null (waits for the stored sign-in to load). */
export async function currentUser() {
  await auth.authStateReady();
  return auth.currentUser;
}

/** Google sign-in popup. Call from a tap (popups need a user gesture). */
export async function signIn() {
  const { user } = await signInWithPopup(auth, new GoogleAuthProvider());
  return user;
}

const keyDoc = (uid) => doc(db, "users", uid, "settings", "geminiKey");
let cachedKey = null;

/** The Gemini key saved to the account, or null. */
export async function getKey(user) {
  if (cachedKey) return cachedKey;
  const snap = await getDoc(keyDoc(user.uid));
  try {
    cachedKey = snap.exists() ? JSON.parse(snap.data().value) || null : null;
  } catch {
    cachedKey = null;
  }
  return cachedKey;
}

export async function saveKey(user, key) {
  await setDoc(keyDoc(user.uid), { value: JSON.stringify(key), updated: serverTimestamp() });
  cachedKey = key;
}

function readCache() {
  try {
    return JSON.parse(localStorage.getItem(CACHE_KEY) || "{}");
  } catch {
    return {};
  }
}

/** A previous answer for this query and mode ("spell" | "define"), or null. */
export function cached(query, mode = "spell") {
  return readCache()[cacheKey(query, mode)] || null;
}

// Spelling answers keep the plain query as key (cached before modes existed).
const cacheKey = (query, mode) => (mode === "spell" ? query.trim() : mode + ":" + query.trim());

function store(key, answer) {
  const cache = readCache();
  cache[key] = { ...answer, at: Date.now() };
  const keys = Object.keys(cache);
  if (keys.length > CACHE_MAX) {
    keys.sort((a, b) => cache[a].at - cache[b].at);
    for (const k of keys.slice(0, keys.length - CACHE_MAX)) delete cache[k];
  }
  localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
}

const isLatin = (query) => /^[a-z\s'.,-]+$/i.test(query);

/** "Did I misspell it?": the dictionary words that were probably meant. `found` lists
    the words the search itself showed, [{word, meaning}], so Gemini knows what the
    dictionary already has for the query. */
export function prompt(query, found = []) {
  const latin = isLatin(query);
  const foundText = found
    .slice(0, FOUND_LIMIT)
    .map((f) => (f.meaning ? `${f.word} (${f.meaning})` : f.word))
    .join(", ");
  return [
    found.length
      ? "I'm an English speaker learning Korean. I searched my Korean–English dictionary for this, but it may not " +
        "have found the word I wanted:"
      : "I'm an English speaker learning Korean. I searched my Korean–English dictionary for this and it found nothing:",
    `"${query}"`,
    found.length ? `It found these entries: ${foundText}.` : null,
    "",
    latin
      ? "It is probably an English word or phrase, which I may have misspelled: then suggest the Korean words that " +
        "translate it. It could also be Korean typed in romanisation (e.g. saranghae), or Korean typed with the " +
        "keyboard left in English layout (두벌식 keys: dkssud = 안녕)."
      : "I may have typed the word slightly wrong (a typo, the wrong 받침, ㅐ/ㅔ, ㅓ/ㅗ, a tense/plain consonant mix-up, " +
        "a missing or extra syllable), I may be misremembering how it is spelled, or it may be a conjugated form, " +
        "a phrase, slang or a spoken contraction that the dictionary doesn't list.",
    "",
    `Suggest the Korean dictionary words I most likely meant, most likely first, at most ${SUGGESTION_LIMIT}. ` +
      "Only suggest real words.",
    "Each suggestion links to the dictionary's page for that spelling, and one page covers every meaning of a " +
      "spelling, so give each spelling at most once (never the same word twice with different meanings or parts " +
      "of speech), with the meaning I most likely meant." +
      (found.length
        ? " Only include a word from the entries found above if what I typed is most likely right; otherwise " +
          "suggest other words."
        : ""),
    "For each give:",
    "- word: the headword as a Korean dictionary lists it, in Hangul (verbs and adjectives in their 다 form)",
    "- meaning: a short English gloss",
    '- note: at most 6 words on how it relates to what I typed (e.g. "ㅔ, not ㅐ", "past tense", "romanised")',
  ]
    .filter((line) => line !== null)
    .join("\n");
}

/** "Define it": the word is right but not in the dictionary (slang, new words, names...). */
export function definePrompt(query) {
  return [
    "I'm an English speaker learning Korean. My Korean–English dictionary has no entry for this, and I believe it is " +
      "spelled correctly:",
    `"${query}"`,
    "",
    "It may be slang, internet language, a new word, an abbreviation, a loanword, a dialect word, a proper noun, " +
      "a set phrase, or a conjugated form of a word." +
      (isLatin(query) ? " It may also be Korean typed in romanisation." : ""),
    "",
    "If you know it as something Korean speakers actually say or write, explain it:",
    "- word: the form it is usually written in, in Hangul (verbs and adjectives in their 다 form)",
    "- pos: its part of speech in English (e.g. noun, verb, expression)",
    "- meaning: its meaning in plain English, under 60 words; mention the register (slang, formal, dated...) " +
      "and any other meanings",
    "- examples: 3 natural example sentences that use it, each with an English translation",
    "- origin: where it comes from, under 50 words (hanja with their meanings, the source language of a loanword, " +
      "what an abbreviation is short for, how the slang arose). If you are unsure of the origin, say so.",
    "",
    "Do not invent a meaning. If you don't recognise it as a real word or expression, set known to false and " +
      "leave the other fields empty.",
  ].join("\n");
}

const SCHEMA = {
  type: "OBJECT",
  properties: {
    suggestions: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: { word: { type: "STRING" }, meaning: { type: "STRING" }, note: { type: "STRING" } },
        required: ["word", "meaning"],
      },
    },
  },
  required: ["suggestions"],
};

const DEFINE_SCHEMA = {
  type: "OBJECT",
  properties: {
    known: { type: "BOOLEAN" },
    word: { type: "STRING" },
    pos: { type: "STRING" },
    meaning: { type: "STRING" },
    examples: {
      type: "ARRAY",
      items: { type: "OBJECT", properties: { ko: { type: "STRING" }, en: { type: "STRING" } }, required: ["ko", "en"] },
    },
    origin: { type: "STRING" },
  },
  required: ["word", "known"],
  // word before known: asked for "known" first, the model often answered false for real slang.
  propertyOrdering: ["word", "known", "pos", "meaning", "examples", "origin"],
};

/** Gemini's JSON reply for a prompt: {data, model}. Falls through the models (see
    GEMINI_MODELS); onRetry(message) is called before each fallback. */
async function generate(text, schema, key, onRetry = () => {}) {
  let lastError = null;
  for (const [i, model] of GEMINI_MODELS.entries()) {
    if (lastError) onRetry("Gemini is busy, trying another model…");
    const timeout = i === GEMINI_MODELS.length - 1 ? LAST_MODEL_TIMEOUT_MS : MODEL_TIMEOUT_MS;
    let res;
    try {
      res = await fetch(`${GEMINI_URL}${model}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text }] }],
          // The token cap stops the occasional reply that repeats itself until it is cut off.
          generationConfig: { responseMimeType: "application/json", responseSchema: schema, maxOutputTokens: 1500, temperature: 0.3 },
        }),
        signal: AbortSignal.timeout(timeout),
      });
    } catch (err) {
      if (err.name !== "TimeoutError") throw new Error("Couldn't reach Gemini (offline?)");
      lastError = `${model} took longer than ${timeout / 1000} s`;
      console.warn("Gemini", lastError);
      continue;
    }
    const body = await res.json().catch(() => ({}));
    if (res.ok) {
      const reply = (body.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("");
      try {
        return { data: JSON.parse(reply), model };
      } catch {
        lastError = `${model} gave no answer (${body.candidates?.[0]?.finishReason || "unreadable reply"})`;
        console.warn("Gemini", lastError);
        continue;
      }
    }
    const message = body.error?.message || `HTTP ${res.status}`;
    if (/api key/i.test(message) || res.status === 401 || res.status === 403) throw new BadKeyError(message);
    lastError = `${model}: ${message}`;
    console.warn("Gemini", lastError);
    if (res.status !== 429 && res.status !== 404 && res.status < 500) break; // other models won't help
  }
  throw new Error(/busy|demand|longer than/i.test(lastError) ? "Gemini is overloaded right now. Try again in a minute." : lastError);
}

/** Gemini's guesses for a query: {suggestions: [{word, meaning, note?}], model}.
    `found`: the search's own results, see prompt(). */
export async function suggest(query, key, onRetry, found = []) {
  query = query.trim();
  const hit = cached(query, "spell");
  if (hit) return hit;
  const { data, model } = await generate(prompt(query, found), SCHEMA, key, onRetry);
  // One per spelling: each links to the same page however Gemini glossed it.
  const seen = new Set();
  const answer = {
    suggestions: (data.suggestions || [])
      .filter((s) => s && typeof s.word === "string" && s.word.trim())
      .filter((s) => {
        const spelling = s.word.replace(/[\s^-]/g, "");
        return !seen.has(spelling) && seen.add(spelling);
      })
      .slice(0, SUGGESTION_LIMIT),
    model,
  };
  store(cacheKey(query, "spell"), answer);
  return answer;
}

/** Gemini's explanation of a word the dictionary lacks:
    {known, word?, pos?, meaning?, examples: [{ko, en?}], origin?, model}. */
export async function define(query, key, onRetry) {
  query = query.trim();
  const hit = cached(query, "define");
  if (hit) return hit;
  const { data, model } = await generate(definePrompt(query), DEFINE_SCHEMA, key, onRetry);
  const clean = (s) => (typeof s === "string" ? s.trim() : "");
  const answer = {
    known: data.known === true && !!clean(data.meaning),
    word: clean(data.word) || query,
    pos: clean(data.pos),
    meaning: clean(data.meaning),
    examples: (data.examples || []).filter((x) => x && clean(x.ko)).map((x) => ({ ko: clean(x.ko), en: clean(x.en) })),
    origin: clean(data.origin),
    model,
  };
  store(cacheKey(query, "define"), answer);
  return answer;
}

// ------------------------------------------------------------------ chat

// Default chat instructions; chat.js shows the same text in Settings (keep them in sync).
const CHAT_SYSTEM =
  "You are a friendly, concise Korean tutor inside a Korean–English dictionary website. The user is an English " +
  "speaker learning Korean. Answer in English, with Korean examples in Hangul (add a short English translation). " +
  "Keep answers short unless asked for more. Use plain text with only **bold** and '- ' bullet lists, no tables or " +
  "headings. If you are not sure about something, say so instead of guessing.";
const CHAT_MAX_TOKENS = 2000;
const CHAT_HISTORY_LIMIT = 30; // messages sent with each request

/** Streams Gemini's reply to a conversation. `history`: [{role: "user"|"model", text}],
    `context`: what the user is looking at on the page (may be ""). Calls onText(fullTextSoFar)
    as the reply arrives. Falls through GEMINI_MODELS like generate() when a model is
    overloaded or silent, as long as no text has arrived yet. Returns {text, model}. */
export async function chatStream(history, context, key, onText, onRetry = () => {}, stopSignal = null, instructions = "") {
  const base = instructions.trim() || CHAT_SYSTEM; // the user's own prompt (Settings), else the default
  const system = context ? `${base}\n\nThe user is currently looking at this page of the dictionary:\n${context}` : base;
  const contents = history.slice(-CHAT_HISTORY_LIMIT).map((m) => ({ role: m.role, parts: [{ text: m.text }] }));
  let lastError = null;
  for (const [i, model] of GEMINI_MODELS.entries()) {
    if (lastError) onRetry("Gemini is busy, trying another model…");
    const controller = new AbortController();
    const timeout = i === GEMINI_MODELS.length - 1 ? LAST_MODEL_TIMEOUT_MS : MODEL_TIMEOUT_MS;
    // Only the wait for the first words is limited; a reply that has started may take as long as it needs.
    const timer = setTimeout(() => controller.abort(), timeout);
    stopSignal?.addEventListener("abort", () => controller.abort(), { once: true });
    let text = "";
    let finished = false;
    try {
      const res = await fetch(`${GEMINI_URL}${model}:streamGenerateContent?alt=sse`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents,
          generationConfig: { maxOutputTokens: CHAT_MAX_TOKENS, temperature: 0.5 },
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        const message = body.error?.message || `HTTP ${res.status}`;
        if (/api key/i.test(message) || res.status === 401 || res.status === 403) throw new BadKeyError(message);
        lastError = `${model}: ${message}`;
        console.warn("Gemini", lastError);
        if (res.status !== 429 && res.status !== 404 && res.status < 500) break;
        continue;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      // Ends at the chunk with a finishReason: the connection can stay open after it, which
      // would leave the chat waiting (the same fix as in Smarter Subtitles' streamChat).
      while (!finished) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          let chunk;
          try {
            chunk = JSON.parse(line.slice(5));
          } catch {
            continue;
          }
          const cand = chunk.candidates?.[0];
          if (cand?.finishReason) finished = true;
          const piece = (cand?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || "").join("");
          if (!piece) continue;
          clearTimeout(timer);
          text += piece;
          onText(text);
        }
      }
      reader.cancel().catch(() => {});
      if (text.trim()) return { text, model };
      lastError = `${model} gave no answer`;
    } catch (err) {
      if (err.name === "BadKeyError") throw err;
      if (stopSignal?.aborted) return { text, model, stopped: true };
      if (text.trim()) return { text, model }; // dropped mid-reply: keep what arrived
      if (err.name !== "AbortError") throw new Error("Couldn't reach Gemini (offline?)");
      lastError = `${model} took longer than ${timeout / 1000} s`;
      console.warn("Gemini", lastError);
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(/busy|demand|longer than/i.test(lastError) ? "Gemini is overloaded right now. Try again in a minute." : lastError);
}

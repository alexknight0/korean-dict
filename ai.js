// Gemini access for the chat (and the "Ask AI" rows, which open a chat): Google sign-in,
// the saved API key, and streamed replies. The prompts for Spellcheck / Define are in chat.js.
//
// Sign-in and the Gemini API key use the Netflix Dual Subs extension's Firebase project
// (dual-subs-2b0407), so a key saved by either is used by both:
//   users/{uid}/settings/geminiKey  { value: JSON string, updated }
// Its Firestore rules only let Alex's account read/write its own users/{uid}.
// app.js imports this module lazily (on the first press of a chat or Ask AI button), so the
// Firebase SDK never loads for ordinary lookups.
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

export class BadKeyError extends Error {
  name = "BadKeyError";
}

/** The signed-in user, or null (waits for the stored sign-in to load). */
export async function currentUser() {
  await auth.authStateReady();
  return auth.currentUser;
}

/** A Firebase ID token for the vocabulary API (refreshed by the SDK when it is close to expiring). */
export function getToken(user) {
  return user.getIdToken();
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

// ------------------------------------------------------------------ chat

// Default chat instructions; chat.js shows the same text in Settings (keep them in sync).
const CHAT_SYSTEM =
  "You are a friendly, concise Korean tutor inside a Korean–English dictionary website. The user is an English " +
  "speaker learning Korean. Answer in English, with Korean examples in Hangul (add a short English translation). " +
  "Keep answers short unless asked for more. Use plain text with only **bold** and '- ' bullet lists, no tables or " +
  "headings. If you are not sure about something, say so instead of guessing.";
const CHAT_MAX_TOKENS = 2000;
const CHAT_HISTORY_LIMIT = 30; // messages sent with each request

/** Gemini requires the user and model to take turns, starting with the user. A stopped or failed
    reply leaves an empty model message or two user messages in a row, so drop the empty ones and
    merge neighbours with the same role. */
export function chatContents(history) {
  const contents = [];
  for (const m of history) {
    if (!m.text || !m.text.trim()) continue;
    const last = contents.at(-1);
    if (last && last.role === m.role) last.parts[0].text += "\n\n" + m.text;
    else contents.push({ role: m.role, parts: [{ text: m.text }] });
  }
  while (contents.length && contents[0].role !== "user") contents.shift();
  return contents;
}

/** Streams Gemini's reply to a conversation. `history`: [{role: "user"|"model", text}],
    `context`: what the user is looking at on the page (may be ""). Calls onText(fullTextSoFar)
    as the reply arrives. Falls through GEMINI_MODELS like generate() when a model is
    overloaded or silent, as long as no text has arrived yet. Returns {text, model}. */
export async function chatStream(history, context, key, onText, onRetry = () => {}, stopSignal = null, instructions = "") {
  const base = instructions.trim() || CHAT_SYSTEM; // the user's own prompt (Settings), else the default
  const system = context ? `${base}\n\nThe user is currently looking at this page of the dictionary:\n${context}` : base;
  const contents = chatContents(history.slice(-CHAT_HISTORY_LIMIT));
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

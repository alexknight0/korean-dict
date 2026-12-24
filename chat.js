// Chat with Gemini (Alex, 2026-11-06): a floating ✦ button opens a chat that knows which
// page you are on (the entry, the search list or the hanja page is sent as context).
// Phones: full screen; wide screens: a side panel. Conversations are saved in
// localStorage ("korean-dict-chats") and listed under the history button.
// A classic script loaded after app.js: it uses app.js's el(), setChildren(), loadAI()
// and the other top-level helpers. The Firebase SDK/ai.js load on the first send only.

const CHATS_KEY = "korean-dict-chats";
const CHATS_MAX = 60;
const CONTEXT_CHARS = 5000; // page text sent as context
const CARET_IDLE_MS = 1000; // caret hides when no words arrive for this long

// The default instructions (same text as CHAT_SYSTEM in ai.js, which is used when the
// setting is empty). Editable in Settings -> Gemini prompts (settings.chatPrompt).
const DEFAULT_CHAT_PROMPT =
  "You are a friendly, concise Korean tutor inside a Korean–English dictionary website. The user is an English " +
  "speaker learning Korean. Answer in English, with Korean examples in Hangul (add a short English translation). " +
  "Keep answers short unless asked for more. Use plain text with only **bold** and '- ' bullet lists, no tables or " +
  "headings. If you are not sure about something, say so instead of guessing.";

// The two "Ask AI" rows under a search list open a chat and send one of these as the first
// message (the chat shows just "Spellcheck X" / "Define X"; Gemini gets the full text). The
// page's search results are sent as context, so Gemini sees what the dictionary found.
const isLatinQuery = (q) => /^[a-z\s'.,-]+$/i.test(q);

// Editable in Settings -> Gemini prompts (settings.spellPrompt / askPrompt, "" = default).
// {query} = the searched text, {hint} = a note picked from how the text looks.
const DEFAULT_SPELL_PROMPT = [
  "I searched my Korean–English dictionary for this, and it may not have found the word I wanted " +
    "(the search results are in the page you can see):",
  '"{query}"',
  "",
  "{hint}",
  "",
  "Suggest the Korean dictionary words I most likely meant, most likely first, at most 5. Only suggest real " +
    "words. Give each spelling at most once (one dictionary page covers every meaning of a spelling), with the " +
    "meaning I most likely meant. Only repeat a word the search already found if what I typed is most likely " +
    "right; otherwise suggest other words.",
  "Format each as a bullet: **word** (the headword as a dictionary lists it, in Hangul; verbs and adjectives in " +
    "their 다 form) – a short English meaning – at most 6 words on how it relates to what I typed " +
    '(e.g. "ㅔ, not ㅐ", "past tense", "romanised").',
].join("\n");

const spellHint = (query) =>
  isLatinQuery(query)
    ? "It is probably an English word or phrase, which I may have misspelled: then suggest the Korean words that " +
      "translate it. It could also be Korean typed in romanisation (e.g. saranghae), or Korean typed with the " +
      "keyboard left in English layout (두벌식 keys: dkssud = 안녕)."
    : "I may have typed the word slightly wrong (a typo, the wrong 받침, ㅐ/ㅔ, ㅓ/ㅗ, a tense/plain consonant " +
      "mix-up, a missing or extra syllable), I may be misremembering how it is spelled, or it may be a " +
      "conjugated form, a phrase, slang or a spoken contraction that the dictionary doesn't list.";

// Ask AI: the context Gemini gets with your first message. The chat shows it as a message at the
// top; your own text is put in the message box for you to edit and send.
const DEFAULT_ASK_PROMPT = [
  'I searched my Korean–English dictionary for "{query}" (the search results are in the page you can see).',
  "Answer the message I send next about it. If I am asking about a Korean word or phrase, explain it: its " +
    "meaning in plain English (mention the register: slang, formal, dated...), 2-3 natural example sentences " +
    "with English translations, and where it comes from if you know. Do not invent a meaning: if you don't " +
    "recognise it as a real word or expression, say so plainly.",
].join("\n");

/** Fills {query} and {hint}; a custom prompt without {query} gets the text added at the end. */
function fillPrompt(template, query, hint) {
  const text = template.replace(/\{hint\}/g, () => hint).replace(/\{query\}/g, () => query);
  return template.includes("{query}") ? text : `${text}\n"${query}"`;
}

const SPELL_PROMPT = (query) => fillPrompt(settings.spellPrompt.trim() || DEFAULT_SPELL_PROMPT, query, spellHint(query));
const ASK_PROMPT = (query) => fillPrompt(settings.askPrompt.trim() || DEFAULT_ASK_PROMPT, query, "");

const ASK_MODES = {
  spell: { label: (q) => `Spellcheck ${q}`, prompt: SPELL_PROMPT },
  ask: { label: (q) => `Ask AI ${q}`, prompt: ASK_PROMPT },
};

// Settings -> Gemini prompts: each textarea shows the prompt in use; saving the default text stores "".
{
  const dialog = $("#prompts");
  const defaults = { chatPrompt: DEFAULT_CHAT_PROMPT, spellPrompt: DEFAULT_SPELL_PROMPT, askPrompt: DEFAULT_ASK_PROMPT };
  const sections = [...dialog.querySelectorAll("[data-prompt]")];
  for (const sec of sections) {
    const name = sec.dataset.prompt;
    const box = sec.querySelector("textarea");
    box.addEventListener("input", () => saveSetting(name, box.value.trim() === defaults[name].trim() ? "" : box.value));
    sec.querySelector(".reset-prompt").addEventListener("click", () => {
      saveSetting(name, "");
      box.value = defaults[name];
    });
  }
  $("#open-prompts").addEventListener("click", () => {
    for (const sec of sections) sec.querySelector("textarea").value = settings[sec.dataset.prompt].trim() || defaults[sec.dataset.prompt];
    dialog.showModal();
    document.activeElement?.blur(); // showModal() focuses the first prompt box (and raises the keyboard): don't
  });
  dialog.addEventListener("click", (e) => e.target === dialog && dialog.close());
}

const chatUI = (() => {
  // ---------------------------------------------------------------- storage
  function loadChats() {
    try {
      const chats = JSON.parse(localStorage.getItem(CHATS_KEY) || "[]");
      return Array.isArray(chats) ? chats : [];
    } catch {
      return [];
    }
  }
  function saveChats(chats) {
    chats.sort((a, b) => b.at - a.at);
    localStorage.setItem(CHATS_KEY, JSON.stringify(chats.slice(0, CHATS_MAX)));
  }
  let chats = loadChats();
  let current = null; // the open conversation {id, title, at, ctx: {hash, label, text}, messages: [{role, text}]}
  let busy = false;
  let stopper = null; // AbortController of the reply being streamed

  // A new empty chat (New) is kept too, on its own, so going back to the dictionary and returning shows it again.
  // Only one: pressing New on an empty chat keeps that one. It becomes a normal saved chat with its first message.
  const EMPTY_KEY = "korean-dict-chat-empty";
  function loadEmpty() {
    try {
      const e = JSON.parse(localStorage.getItem(EMPTY_KEY) || "null");
      return e && e.id && Array.isArray(e.messages) && !e.messages.length ? e : null;
    } catch {
      return null;
    }
  }
  function saveEmpty(conv) {
    try {
      if (conv) localStorage.setItem(EMPTY_KEY, JSON.stringify(conv));
      else localStorage.removeItem(EMPTY_KEY);
    } catch {}
  }
  /** The most recent conversation: a saved one, or the empty one from New if that is newer. */
  function latestChat() {
    const saved = loadChats().sort((a, b) => b.at - a.at)[0] || null;
    const empty = loadEmpty();
    return empty && (!saved || empty.at >= saved.at) ? empty : saved;
  }

  function persist() {
    if (!current.messages.length) return;
    if (loadEmpty()?.id === current.id) saveEmpty(null); // the empty chat got its first message
    chats = chats.filter((c) => c.id !== current.id);
    current.at = Date.now();
    chats.push(current);
    saveChats(chats);
  }

  // ---------------------------------------------------------------- page context
  const textOf = (node) => (node ? node.innerText.replace(/\n{3,}/g, "\n\n").trim().slice(0, CONTEXT_CHARS) : "");
  function pageContext() {
    const hash = location.hash;
    const params = new URLSearchParams(hash.slice(1));
    if (params.has("h")) return { hash, label: "Hanja " + (Array.from(params.get("h"))[0] || ""), text: textOf(entryEl) };
    if (params.has("w")) {
      const title = entryEl.querySelector("h1")?.textContent.trim() || params.get("w");
      return { hash, label: title, text: textOf(entryEl) };
    }
    if (params.has("q")) {
      const q = params.get("q");
      return { hash, label: "Search", text: `Search results for "${q}":\n` + textOf(resultsEl) };
    }
    return { hash: "", label: "Dictionary", text: "" };
  }

  // ---------------------------------------------------------------- DOM
  // Icons: a back arrow ("back to the dictionary": the chat is kept, not closed), a plus (new chat) and
  // a list (history). No bar: the three buttons float at the bottom right just above the message box,
  // history and new chat above Back, where the dictionary's ✦ button is.
  const ICON_BACK = "M19 12H5M12 19l-7-7 7-7";
  const ICON_HISTORY = "M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01";
  const ICON_NEW = "M12 5v14M5 12h14"; // plus
  const icon = (d) => {
    const span = el("span", { class: "cb-ic", "aria-hidden": "true" });
    span.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`;
    return span;
  };
  const barBtn = (cls, label, d, onclick) =>
    el("button", { type: "button", class: "cb " + cls, "aria-label": label, title: label, onclick }, icon(d));

  const titleEl = el("div", { class: "chat-title" }); // what the chat is about (above the messages)
  // Back: if the message box had the keyboard up, the dictionary's search box gets it; otherwise neither is focused.
  const backBtn = barBtn("cb-back", "Back to the dictionary", ICON_BACK, () => {
    focusOnClose = document.activeElement === field;
    close();
  });
  const historyBtn = barBtn("cb-history", "Conversation history", ICON_HISTORY, () => toggleHistory());
  const newBtn = barBtn("cb-new", "New chat", ICON_NEW, () => newChat());
  // "“먹엇다”": what was in the dictionary's search box when you came here, on the left. Tapping it puts that text in
  // the message box (replacing what is there); the box otherwise keeps your own draft (Alex: going back and forth
  // between the dictionary and the chat should not throw away what you were writing).
  const promptChip = el("button", { type: "button", class: "chat-prompt-chip", hidden: true });
  let promptChipText = "";
  let promptChipUse = null; // what to do besides filling the box (the context prompt for a new chat)
  promptChip.addEventListener("click", () => {
    field.value = promptChipText;
    grow();
    saveDraft();
    if (promptChipUse) promptChipUse();
    hidePromptChip();
  });
  function showPromptChip(text, use) {
    promptChipText = text;
    promptChipUse = use;
    setChildren(promptChip, "“" + text + "”");
    promptChip.title = "Use “" + text + "” from the search box";
    promptChip.hidden = !text || field.value.trim() === text.trim();
  }
  function hidePromptChip() {
    promptChip.hidden = true;
    promptChipUse = null;
  }
  const fabs = el("div", { class: "chat-fabs", onpointerdown: (e) => e.preventDefault() }, promptChip, el("div", { class: "chat-fabs-in" }, historyBtn, newBtn, backBtn));
  const log = el("div", { class: "chat-log", "aria-live": "polite" });
  const historyEl = el("div", { class: "chat-history", hidden: true });
  const field = el("textarea", {
    class: "chat-input",
    rows: "1",
    placeholder: "Ask Gemini…",
    enterkeyhint: "send",
    autocomplete: "off",
    autocapitalize: "off",
    spellcheck: "false",
    "aria-label": "Message",
  });
  const sendBtn = el("button", { type: "submit", class: "chat-send", "aria-label": "Send", onclick: () => busy && stopper?.abort() }, "↑");
  // Clear: empties the message box (shown while it has text); keeps the focus so the keyboard stays up.
  const clearBtn = el("button", { type: "button", class: "chat-clear", hidden: true, "aria-label": "Clear the message box" }, "Clear");
  clearBtn.addEventListener("pointerdown", (e) => e.preventDefault());
  clearBtn.addEventListener("click", () => {
    const focused = document.activeElement === field; // don't open the keyboard if it wasn't open
    field.value = "";
    grow();
    saveDraft();
    if (focused) field.focus();
  });
  const form = el("form", { class: "chat-form", onsubmit: (e) => (e.preventDefault(), send(field.value)) }, field, clearBtn, sendBtn);
  // A tap on Send must not take the focus from the message box (the keyboard would close).
  sendBtn.addEventListener("pointerdown", (e) => e.preventDefault());
  const panel = el("div", { id: "chat", role: "dialog", "aria-modal": "true", "aria-label": "Chat with Gemini", hidden: true }, titleEl, log, historyEl, fabs, form);
  document.body.append(panel);

  const finePointer = matchMedia("(pointer: fine)");
  field.addEventListener("keydown", (e) => {
    // Enter sends with a mouse and keyboard; on a phone it adds a line (Send button sends).
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && finePointer.matches) {
      e.preventDefault();
      send(field.value);
    }
  });
  // Grows with the text up to 160px. The box is border-box, so the borders are added to the
  // content height (without them it is 2px short and shows a scroll bar); the bar only appears
  // once the text is taller than the cap.
  const MAX_FIELD = 160;
  const grow = () => {
    field.style.height = "auto";
    const borders = field.offsetHeight - field.clientHeight;
    const want = field.scrollHeight + borders;
    field.style.height = Math.min(want, MAX_FIELD) + "px";
    field.style.overflowY = want > MAX_FIELD ? "auto" : "hidden";
    clearBtn.hidden = !field.value;
  };
  // The draft survives closing the chat (and a reload); sending empties it.
  const DRAFT_KEY = "korean-dict-chat-draft";
  function saveDraft() {
    try {
      if (field.value) localStorage.setItem(DRAFT_KEY, field.value);
      else localStorage.removeItem(DRAFT_KEY);
    } catch {}
  }
  try { field.value = localStorage.getItem(DRAFT_KEY) || ""; } catch {}
  field.addEventListener("input", () => {
    grow();
    saveDraft();
    if (!promptChip.hidden && field.value.trim() === promptChipText.trim()) hidePromptChip();
  });

  // ---------------------------------------------------------------- rendering
  const HANGUL = /[\uac00-\ud7a3]+/g;

  /** Text with **bold**, `code` and Hangul runs (linked to a search for them). */
  function inline(text) {
    const out = [];
    const re = /\*\*([^*]+)\*\*|`([^`]+)`/g;
    let i = 0;
    let m;
    const plain = (s) => {
      let j = 0;
      let h;
      HANGUL.lastIndex = 0;
      while ((h = HANGUL.exec(s))) {
        if (h.index > j) out.push(s.slice(j, h.index));
        out.push(el("a", { class: "chat-ko", href: "#q=" + encodeURIComponent(h[0]) }, h[0]));
        j = h.index + h[0].length;
      }
      if (j < s.length) out.push(s.slice(j));
    };
    while ((m = re.exec(text))) {
      plain(text.slice(i, m.index));
      if (m[1] != null) out.push(el("b", null, inline(m[1])));
      else out.push(el("code", null, m[2]));
      i = m.index + m[0].length;
    }
    plain(text.slice(i));
    return out;
  }

  /** Paragraphs and "- " bullet lists. */
  function blocks(text) {
    const out = [];
    let list = null;
    for (const line of text.split("\n")) {
      const bullet = line.match(/^\s*[-*•]\s+(.*)$/);
      if (bullet) {
        if (!list) out.push((list = el("ul")));
        list.append(el("li", null, inline(bullet[1])));
        continue;
      }
      list = null;
      if (line.trim()) out.push(el("p", null, inline(line.replace(/^#+\s*/, ""))));
    }
    return out;
  }

  function bubble(message) {
    const node = el("div", { class: "chat-msg " + (message.role === "user" ? "user" : "model") });
    paint(node, message);
    return node;
  }
  function paint(node, message, streaming = false) {
    if (message.role === "user") return setChildren(node, el("p", null, message.label || message.text));
    const body = blocks(message.text);
    if (streaming) {
      // The blinking caret sits at the end of the last line while words are arriving.
      const last = body.at(-1);
      (last && last.tagName === "UL" ? last.lastElementChild : last || node).append(el("span", { class: "chat-caret" }));
    }
    setChildren(node, body, message.stopped ? el("p", { class: "chat-note" }, "Stopped") : null);
  }

  const scrollDown = () => (log.scrollTop = log.scrollHeight);
  const nearBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 80;

  function showConversation() {
    historyEl.hidden = true;
    log.hidden = false;
    form.hidden = false;
    historyBtn.classList.remove("on");
    setChildren(titleEl, el("b", null, current.ctx.label));
    log.classList.toggle("empty", !current.messages.length);
    if (!current.messages.length) setChildren(log, el("p", { class: "chat-empty" }, "Ask anything."));
    else setChildren(log, current.messages.map(bubble));
    scrollDown();
  }

  /** History: the top half starts a new chat (about the page you came from), the list of
      earlier conversations, newest first, begins at the middle of the screen. */
  function toggleHistory() {
    if (!historyEl.hidden) return showConversation();
    chats = loadChats();
    historyEl.hidden = false;
    log.hidden = true;
    form.hidden = true;
    historyBtn.classList.add("on");
    setChildren(titleEl, el("b", null, "History"));
    const rows = chats.map((c) =>
      el(
        "div",
        { class: "chat-hrow" },
        el(
          "button",
          {
            type: "button",
            class: "chat-hmain",
            onclick: () => {
              current = c;
              showConversation();
            },
          },
          el("span", { class: "chat-htitle" }, c.title),
          el("small", null, `${c.ctx.label} · ${when(c.at)}`)
        ),
        el(
          "button",
          {
            type: "button",
            class: "chat-btn chat-hdel",
            "aria-label": "Delete conversation",
            title: "Delete",
            onclick: () => {
              chats = chats.filter((x) => x.id !== c.id);
              saveChats(chats);
              if (current && current.id === c.id) current = freshChat(pageContext());
              toggleHistoryRefresh();
            },
          },
          "🗑"
        )
      )
    );
    setChildren(
      historyEl,
      el(
        "div",
        { class: "chat-hstart" },
        el("button", { type: "button", class: "chat-chip", onclick: () => newChat() }, "Start a new chat")
      ),
      el("div", { class: "chat-hlist" }, rows.length ? rows : el("p", { class: "chat-hsub" }, "No conversations yet."))
    );
  }
  const toggleHistoryRefresh = () => {
    historyEl.hidden = true;
    toggleHistory();
  };

  function when(t) {
    const d = new Date(t);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return d.toLocaleDateString([], { day: "numeric", month: "short" });
  }

  // ---------------------------------------------------------------- opening and closing
  const freshChat = (ctx) => ({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), title: "New chat", at: Date.now(), ctx, messages: [] });
  let pendingHref = null;
  let pushed = false;
  let focusOnClose = false;

  /** Quick buttons. "spell": a new chat about the page underneath, opened with the prompt, sent at
      once. "ask": the same chat, but nothing is sent: your text is put in the message box and the
      context prompt is sent along with your message, not shown); the message box keeps your draft and the search
      text is offered as a button on the left. */
  function askAbout(mode, query, focus = false) {
    if (busy) return;
    const ctx = pageContext();
    const { label, prompt } = ASK_MODES[mode];
    if (panel.hidden) open(false);
    current = freshChat(ctx);
    if (mode === "ask") {
      // The ✦ button: your most recent conversation (a new one if there is none), with what you typed
      // in the message box. The context it sees is the page you are on now.
      chats = loadChats();
      const latest = latestChat(); // (the empty chat from New counts, if it is the newest)
      if (latest) {
        current = latest;
        current.ctx = ctx;
      } else current = freshChat(ctx);
      showConversation();
      // Your draft stays; the search text is offered on the left. Using it in a chat with no messages yet also
      // sends the Ask AI context prompt along with the first message.
      const conv = current;
      showPromptChip(query, () => {
        if (query && !conv.messages.length) conv.preamble = { label: label(query), text: prompt(query) };
      });
      grow();
      if (focus) field.focus(); // only when you were typing (keyboard up); otherwise no keyboard
      return;
    }
    showConversation();
    send(prompt(query), label(query));
  }

  function newChat() {
    if (busy) return;
    // Already on an empty chat: keep it (no pile of empty chats), just about the page you came from.
    if (!current || current.messages.length) current = freshChat(pageContext());
    else current.ctx = pageContext();
    current.at = Date.now();
    saveEmpty(current);
    showConversation();
    field.focus();
  }

  function open(focus = finePointer.matches) {
    if (!panel.hidden) return;
    const ctx = pageContext();
    chats = loadChats();
    const latest = latestChat();
    if (latest && !latest.messages.length) {
      // The empty chat from New is the newest: back to it, about this page.
      current = latest;
      current.ctx = ctx;
    } else if (!current || current.ctx.hash !== ctx.hash) {
      // Back to the last conversation about this same page, if there is one.
      current = chats.find((c) => c.ctx.hash === ctx.hash && c.messages.length) || freshChat(ctx);
    } else if (!current.messages.length) current = freshChat(ctx);
    panel.hidden = false;
    document.body.classList.add("chat-open");
    history.pushState({ chat: true }, "");
    pushed = true;
    showConversation();
    grow();
    if (focus) field.focus();
  }

  /** Closes the chat; `href` (a #link tapped inside it) is opened afterwards. */
  function close(href) {
    if (panel.hidden) return;
    pendingHref = href || null;
    if (pushed) history.back(); // popstate below hides it
    else hide();
  }
  function hide() {
    panel.hidden = true;
    hidePromptChip();
    pushed = false;
    document.body.classList.remove("chat-open");
    if (focusOnClose) input.focus();
    focusOnClose = false;
    if (pendingHref) {
      const href = pendingHref;
      pendingHref = null;
      location.hash = href;
    }
  }
  window.addEventListener("popstate", () => {
    if (!panel.hidden && pushed) hide();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !panel.hidden) close();
  });
  log.addEventListener("click", (e) => {
    const a = e.target.closest("a.chat-ko");
    if (!a) return;
    e.preventDefault();
    close(a.getAttribute("href"));
  });

  // ---------------------------------------------------------------- sending
  function setBusy(on) {
    busy = on;
    // While Gemini answers the send button becomes Stop.
    sendBtn.textContent = on ? "■" : "↑";
    sendBtn.setAttribute("aria-label", on ? "Stop" : "Send");
    sendBtn.type = on ? "button" : "submit";
    newBtn.disabled = on;
    panel.classList.toggle("busy", on);
  }

  /** `label`, if given, is what the chat shows for the user's message instead of `raw`. */
  async function send(raw, label = "") {
    const text = raw.trim();
    if (!text || busy) return;
    const shown = label || text;
    if (!current.messages.length) current.title = shown.length > 48 ? shown.slice(0, 47) + "…" : shown;
    current.messages.push({ role: "user", text, ...(label ? { label } : {}) });
    field.value = "";
    grow();
    saveDraft();
    hidePromptChip();
    field.blur(); // close the keyboard once a message is sent
    persist();
    if (current.messages.length === 1) {
      log.classList.remove("empty");
      log.replaceChildren();
    }
    log.append(bubble(current.messages.at(-1)));
    scrollDown();
    await reply();
  }

  /** Sends the conversation so far to Gemini and streams the answer into a new bubble. */
  async function reply() {
    setBusy(true);
    const conv = current;
    const node = el("div", { class: "chat-msg model" }, thinking("Loading…"));
    stopper = new AbortController();
    let idle = 0; // hides the caret once words stop arriving
    log.append(node);
    scrollDown();
    const fail = (message, retry = true) => {
      setChildren(node, el("p", { class: "error" }, message, " ", retry ? el("button", { class: "link", type: "button", onclick: () => (node.remove(), reply()) }, "Try again") : null));
      scrollDown();
    };
    let user = null;
    try {
      const ai = await loadAI();
      user = await ai.currentUser();
      if (!user) {
        setChildren(node, thinking("Signing in…"));
        user = await ai.signIn();
        Vocab.start(); // signed in now: show and sync word statuses
      }
      const key = await ai.getKey(user);
      if (!key) {
        setBusy(false);
        return keyForm(node, user);
      }
      setChildren(node, thinking("Asking Gemini…"));
      const history = conv.messages.map((m) => ({ role: m.role, text: m.text }));
      // The context prompt rides along with the first message.
      if (conv.preamble && history[0]) history[0].text = conv.preamble.text + "\n\n" + history[0].text;
      const { text, stopped } = await ai.chatStream(
        history,
        conv.ctx.text,
        key,
        (partial) => {
          if (current !== conv || !node.isConnected) return;
          const stick = nearBottom();
          paint(node, { role: "model", text: partial }, true);
          if (stick) scrollDown();
          clearTimeout(idle);
          idle = setTimeout(() => node.isConnected && paint(node, { role: "model", text: partial }), CARET_IDLE_MS);
        },
        (note) => node.isConnected && setChildren(node, thinking(note)),
        stopper.signal,
        settings.chatPrompt
      );
      clearTimeout(idle);
      conv.messages.push({ role: "model", text, ...(stopped ? { stopped: true } : {}) });
      current = conv;
      persist();
      if (node.isConnected) paint(node, conv.messages.at(-1));
    } catch (err) {
      const code = err.code || "";
      if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request") fail("Sign-in was cancelled.");
      else if (err.name === "BadKeyError") keyForm(node, user, "Gemini didn't accept the key: " + err.message);
      else if (code === "permission-denied") fail("Chat only works with the site owner's Google account.", false);
      else if (code === "auth/popup-blocked") fail("The sign-in popup was blocked. Allow popups for this site and try again.");
      else fail("Chat failed: " + err.message);
    } finally {
      clearTimeout(idle);
      stopper = null;
      setBusy(false);
    }
  }

  /** "Thinking" with grey skeleton lines, until the first words arrive. */
  function thinking(label) {
    return el("div", { class: "chat-thinking" }, el("div", { class: "chat-wait" }, label), [92, 78, 58].map((w) => el("div", { class: "chat-skel", style: `width:${w}%` })));
  }

  /** Asks for a Gemini API key (as Ask AI does), saves it, then retries the last message. */
  function keyForm(node, user, problem) {
    const input = el("input", { type: "text", class: "ai-key", placeholder: "Gemini API key", autocomplete: "off", autocapitalize: "off", spellcheck: "false", "aria-label": "Gemini API key" });
    setChildren(
      node,
      problem ? el("p", { class: "error" }, problem) : null,
      el(
        "p",
        { class: "hint ai-key-hint" },
        "Paste a Gemini API key (free from ",
        el("a", { href: "https://aistudio.google.com/apikey", target: "_blank", rel: "noopener" }, "Google AI Studio"),
        "). It's saved to your Google account, so you only need to do this once."
      ),
      el(
        "form",
        {
          class: "ai-key-form",
          onsubmit: async (e) => {
            e.preventDefault();
            const key = input.value.trim();
            if (!key) return input.focus();
            try {
              await (await loadAI()).saveKey(user, key);
            } catch (err) {
              return keyForm(node, user, "Couldn't save the key: " + err.message);
            }
            node.remove();
            reply();
          },
        },
        input,
        el("button", { type: "submit", class: "btn" }, "Save")
      )
    );
    input.focus();
  }

  return { open, close, askAbout, get isOpen() { return !panel.hidden; } };
})();

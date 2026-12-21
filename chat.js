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

// Editable in Settings -> Gemini prompts (settings.spellPrompt / definePrompt, "" = default).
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

const DEFAULT_DEFINE_PROMPT = [
  "My Korean–English dictionary has no entry for this, and I believe it is spelled correctly:",
  '"{query}"',
  "",
  "It may be slang, internet language, a new word, an abbreviation, a loanword, a dialect word, a proper noun, " +
    "a set phrase, or a conjugated form of a word.{hint}",
  "",
  "If you know it as something Korean speakers actually say or write, explain it:",
  "- **Word**: the form it is usually written in, in Hangul (verbs and adjectives in their 다 form), and its " +
    "part of speech",
  "- **Meaning**: in plain English, under 60 words; mention the register (slang, formal, dated...) and any " +
    "other meanings",
  "- **Examples**: 3 natural example sentences that use it, each with an English translation",
  "- **Origin**: where it comes from, under 50 words (hanja with their meanings, the source language of a " +
    "loanword, what an abbreviation is short for, how the slang arose). If you are unsure of the origin, say so.",
  "",
  "Do not invent a meaning. If you don't recognise it as a real word or expression, say so plainly and stop.",
].join("\n");

const defineHint = (query) => (isLatinQuery(query) ? " It may also be Korean typed in romanisation." : "");

/** Fills {query} and {hint}; a custom prompt without {query} gets the text added at the end. */
function fillPrompt(template, query, hint) {
  const text = template.replace(/\{hint\}/g, () => hint).replace(/\{query\}/g, () => query);
  return template.includes("{query}") ? text : `${text}\n"${query}"`;
}

const SPELL_PROMPT = (query) => fillPrompt(settings.spellPrompt.trim() || DEFAULT_SPELL_PROMPT, query, spellHint(query));
const DEFINE_PROMPT = (query) => fillPrompt(settings.definePrompt.trim() || DEFAULT_DEFINE_PROMPT, query, defineHint(query));

const ASK_MODES = {
  spell: { label: (q) => `Spellcheck ${q}`, prompt: SPELL_PROMPT },
  define: { label: (q) => `Define ${q}`, prompt: DEFINE_PROMPT },
};

// Settings -> Gemini prompts: each textarea shows the prompt in use; saving the default text stores "".
{
  const dialog = $("#prompts");
  const defaults = { chatPrompt: DEFAULT_CHAT_PROMPT, spellPrompt: DEFAULT_SPELL_PROMPT, definePrompt: DEFAULT_DEFINE_PROMPT };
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

  function persist() {
    if (!current.messages.length) return;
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
      return { hash, label: "Search: " + q, text: `Search results for "${q}":\n` + textOf(resultsEl) };
    }
    return { hash: "", label: "Dictionary", text: "" };
  }

  // ---------------------------------------------------------------- DOM
  // Icons: list (history) and speech bubble with + (new chat) as in Smarter Subtitles; an
  // open book for "back to the dictionary" (not an x: the chat is kept, not closed).
  const ICON_BACK = "M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2zM22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z";
  const ICON_HISTORY = "M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01";
  const ICON_NEW = "M12 5v14M5 12h14"; // plus
  const icon = (d) => {
    const span = el("span", { class: "cb-ic", "aria-hidden": "true" });
    span.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`;
    return span;
  };
  const barBtn = (cls, label, d, text, onclick) =>
    el("button", { type: "button", class: "cb " + cls, "aria-label": label, title: label, onclick }, icon(d), text ? el("span", null, text) : null);

  const titleEl = el("div", { class: "chat-title" }); // what the chat is about (above the messages)
  const backBtn = el("button", { type: "button", class: "icon-btn cb-back", "aria-label": "Back to the dictionary", title: "Back to the dictionary", onclick: () => close() });
  backBtn.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${ICON_BACK}"/></svg>`;
  // On phones the gear, history, new chat and Stop buttons float in a column (CSS .fab, --i = place).
  const historyBtn = barBtn("cb-history fab", "Conversation history", ICON_HISTORY, "", () => toggleHistory());
  const newBtn = barBtn("cb-new fab", "New chat", ICON_NEW, "", () => newChat());
  const stopBtn = barBtn("cb-stop fab", "Stop", "M7 7h10v10H7z", "", () => stopper?.abort());
  historyBtn.style.setProperty("--i", "1");
  newBtn.style.setProperty("--i", "2");
  stopBtn.style.setProperty("--i", "3");
  // Same look, size and order as the dictionary's search bar: gear (opens the same dialog, with
  // "Chat instructions"), home, 사전, the history / new chat buttons where the search box is, and
  // the book where the ✦ button is.
  // Phones: the box where the search box is. Tapping it moves the bar to the top and opens the
  // message box (see startTyping); once the keyboard closes it shows what you typed.
  const ask = el("input", { type: "text", class: "chat-ask", placeholder: "Ask Gemini", readonly: "", autocomplete: "off", "aria-label": "Ask Gemini" });
  const homeLink = el("a", { class: "home-link", href: "../home/", "aria-label": "Home page (all sites)", title: "Home page (all sites)" });
  homeLink.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 11.5 12 4l9 7.5M5.5 9.5V20h5v-5.5h3V20h5V9.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const gearBtn = $("#settings-btn").cloneNode(true);
  gearBtn.removeAttribute("id");
  gearBtn.classList.add("fab");
  gearBtn.addEventListener("click", () => $("#settings-btn").click());
  const bar = el(
    "div",
    { class: "chat-bar" },
    gearBtn,
    homeLink,
    el("span", { class: "chat-brand", lang: "ko", "aria-hidden": "true" }, "사전"),
    historyBtn,
    newBtn,
    stopBtn,
    ask,
    backBtn
  );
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
  const form = el("form", { class: "chat-form", onsubmit: (e) => (e.preventDefault(), send(field.value)) }, field, sendBtn);
  // A tap on Send must not take the focus from the message box (the keyboard would close).
  sendBtn.addEventListener("pointerdown", (e) => e.preventDefault());
  const panel = el("div", { id: "chat", role: "dialog", "aria-modal": "true", "aria-label": "Chat with Gemini", hidden: true }, titleEl, log, historyEl, form, bar);
  document.body.append(panel);
  // The ✦ button in the top strip opens the chat (and the chat bar's book button, in the same place, returns).
  const chatBtn = $("#chat-btn");
  chatBtn.addEventListener("pointerdown", () => loadAI().catch(() => {}));
  chatBtn.addEventListener("click", () => open());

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
  };
  field.addEventListener("input", () => {
    grow();
    ask.value = field.value;
  });

  // ---------------------------------------------------------------- typing on phones
  // The bar behaves as the dictionary's does: tapping its box moves it to the top (with the
  // bottom-bar setting) and shows the message box, focused. When the keyboard closes the bar
  // goes back down, the box hides, and the bar's box holds the text.
  const phone = matchMedia("(max-width: 640px)");
  let typingFull = 0; // viewport height without the keyboard
  let kbOpen = false;
  let endTimer = null;

  function startTyping() {
    if (!phone.matches || panel.classList.contains("typing")) return;
    if (!historyEl.hidden) showConversation();
    clearTimeout(endTimer);
    endTimer = null;
    typingFull = vv ? vv.height : 0;
    kbOpen = false;
    panel.classList.add("typing");
    grow();
    field.focus();
    scrollDown();
  }
  function endTyping() {
    clearTimeout(endTimer);
    endTimer = null;
    if (!panel.classList.contains("typing")) return;
    panel.classList.remove("typing");
    ask.value = field.value;
    scrollDown();
  }
  /** Focus left the message box: drop the bar once the keyboard has finished closing. */
  function typingBlurred() {
    if (document.activeElement === field || !panel.classList.contains("typing")) return;
    if (vv && vv.height < typingFull - 8) {
      clearTimeout(endTimer);
      endTimer = setTimeout(endTyping, BAR_WAIT_MS);
    } else endTyping();
  }
  ask.addEventListener("focus", startTyping);
  ask.addEventListener("click", startTyping);
  field.addEventListener("blur", () => setTimeout(typingBlurred, 0));
  if (vv) {
    vv.addEventListener("resize", () => {
      if (!panel.classList.contains("typing")) return;
      if (endTimer) {
        if (vv.height >= typingFull - 8) endTyping(); // keyboard gone: move now
        return;
      }
      if (vv.height > typingFull) typingFull = vv.height;
      if (vv.height < typingFull - KEYBOARD_MIN) kbOpen = true;
      else if (kbOpen && vv.height > typingFull - KEYBOARD_MIN / 2) {
        kbOpen = false;
        field.blur(); // the keyboard was dismissed without a blur (Android)
      }
    });
  }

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

  const SUGGESTIONS = {
    entry: ["Explain how this is used", "Give me example sentences", "How is it different from similar words?"],
    search: ["What did I probably mean?", "Which of these should I learn first?"],
    home: ["Explain 은/는 vs 이/가", "How do I choose between 아/어서 and (으)니까?"],
  };

  const kindOf = (ctx) => (/^#w=|^#h=/.test(ctx.hash) ? "entry" : ctx.hash ? "search" : "home");

  /** Starts a new chat about the page underneath and sends `text` as its first message. */
  function startChat(text) {
    if (busy) return;
    current = freshChat(pageContext());
    showConversation();
    send(text);
  }

  function showConversation() {
    historyEl.hidden = true;
    log.hidden = false;
    form.hidden = false;
    historyBtn.classList.remove("on");
    setChildren(titleEl, el("b", null, current.ctx.label), current.ctx.hash ? el("small", null, "Gemini can see this page") : null);
    log.classList.toggle("empty", !current.messages.length);
    if (!current.messages.length) {
      const kind = kindOf(current.ctx);
      setChildren(
        log,
        el("p", { class: "chat-empty" }, kind === "home" ? "Ask anything about Korean." : `Ask about ${current.ctx.label}.`),
        el(
          "div",
          { class: "chat-suggest" },
          SUGGESTIONS[kind].map((s) => el("button", { type: "button", class: "chat-chip", onclick: () => send(s) }, s))
        )
      );
    } else {
      setChildren(log, current.messages.map(bubble));
    }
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
    const ctx = pageContext();
    const kind = kindOf(ctx);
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
        el("p", { class: "chat-empty" }, "Start a new chat"),
        el("p", { class: "chat-hsub" }, kind === "home" ? "Ask anything about Korean." : `About ${ctx.label}`),
        el("div", { class: "chat-suggest" }, SUGGESTIONS[kind].map((s) => el("button", { type: "button", class: "chat-chip", onclick: () => startChat(s) }, s)))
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

  /** An Ask AI row: a new chat about the page underneath, opened with the mode's prompt. */
  function askAbout(mode, query) {
    if (busy) return;
    const ctx = pageContext();
    const { label, prompt } = ASK_MODES[mode];
    if (panel.hidden) open();
    current = freshChat(ctx);
    showConversation();
    send(prompt(query), label(query));
  }

  function newChat() {
    if (busy) return;
    current = freshChat(pageContext());
    showConversation();
    if (phone.matches) startTyping();
    else field.focus();
  }

  function open() {
    if (!panel.hidden) return;
    const ctx = pageContext();
    chats = loadChats();
    // Back to the last conversation about this same page, if there is one.
    if (!current || current.ctx.hash !== ctx.hash) current = chats.find((c) => c.ctx.hash === ctx.hash && c.messages.length) || freshChat(ctx);
    else if (!current.messages.length) current = freshChat(ctx);
    panel.hidden = false;
    document.body.classList.add("chat-open");
    history.pushState({ chat: true }, "");
    pushed = true;
    showConversation();
    grow();
    if (finePointer.matches) field.focus();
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
    pushed = false;
    endTyping();
    document.body.classList.remove("chat-open");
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
    ask.value = "";
    grow();
    persist();
    if (current.messages.length === 1) log.replaceChildren();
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

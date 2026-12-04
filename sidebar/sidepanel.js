// SNN Chat — Side Panel Script 
// Full chat UI running in Chrome's native side panel (chrome.sidePanel API).
// Communicates with content script & background via chrome.storage.session + runtime messages.

// ── DEBUG LOGGING ──────────────────────────────────────────────────
var SNN_D = {
  enabled: false,
  module: 'SidePanel',
  _ts: () => new Date().toISOString().slice(11, 23),
  _fmt(o) {
    if (o === undefined) return 'undefined';
    if (o === null) return 'null';
    if (typeof o === 'string') return o.length > 300 ? o.slice(0, 300) + '…(' + o.length + ')' : o;
    if (o instanceof Error) return `[${o.name}] ${o.message}`;
    try { return JSON.stringify(o).slice(0, 500); } catch(e) { return String(o).slice(0, 500); }
  },
  log(...args) { if (!this.enabled) return; console.log(`%c[${this._ts()}] [SNN:${this.module}]%c`, 'color:#ce93d8;font-weight:bold', '', ...args.map(a => this._fmt(a))); },
  warn(...args) { if (!this.enabled) return; console.warn(`%c[${this._ts()}] [SNN:${this.module}]%c`, 'color:#ffb74d;font-weight:bold', '', ...args.map(a => this._fmt(a))); },
  error(...args) { console.error(`%c[${this._ts()}] [SNN:${this.module}]%c`, 'color:#ef5350;font-weight:bold', '', ...args.map(a => this._fmt(a))); },
};
var D = SNN_D;

// ── MODEL CATALOG CACHE ────────────────────────────────────────────
// The side panel is torn down every time it closes, so without a
// persisted catalog every reopen re-downloads OpenRouter's ~2MB /models
// response before the quick-switch has anything to show.
// Stale-while-revalidate: serve the cache instantly, then silently
// refetch in the background once it's older than SOFT. Past HARD the
// cache is ignored entirely and we wait for the network. New models ship
// several times a day, so SOFT is deliberately short — and the refresh
// button in Settings → API forces a fetch regardless of either age.
var MODELS_CACHE_KEY  = 'snn_models_cache';
var MODELS_CACHE_SOFT = 60 * 60 * 1000;        // 1 hour  → revalidate in background
var MODELS_CACHE_HARD = 24 * 60 * 60 * 1000;   // 24 hours → don't serve at all

// ── LOCAL LLM BASE URL ─────────────────────────────────────────────
// LM Studio, Ollama & co. show people a host:port in their UI, never the
// OpenAI-compatible base path — so "localhost:1234" is what actually gets
// pasted here. normalizeLocalLlmUrl() turns whatever was pasted into a
// real base URL, and if the guess is still wrong the /models probe
// (see _probeLocalBase) tries the other spelling before giving up.
var DEFAULT_LOCAL_LLM_URL = 'http://localhost:1234/v1';

// Endpoints people paste instead of the base URL — copied out of a curl
// example or a server's own log line.
var LOCAL_LLM_ENDPOINT_SUFFIXES = [
  'chat', 'completions', 'models', 'responses', 'embeddings',
  'generate', 'tags', 'ps', 'version'   // Ollama's native (non-OpenAI) routes
];

/** Hosts that are obviously on this machine or the LAN — those get http://. */
function isLocalHostname(host) {
  const h = (host || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || h.endsWith('.local') || h.endsWith('.localhost')
    || /^127\./.test(h) || /^0\.0\.0\.0$/.test(h)
    || /^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h)
    || /^169\.254\./.test(h);
}

/**
 * Turn whatever someone pasted into a usable OpenAI-compatible base URL.
 *
 *   localhost:1234                    → http://localhost:1234/v1
 *   192.168.1.5:1234/                 → http://192.168.1.5:1234/v1
 *   http://localhost:1234/v1/models   → http://localhost:1234/v1
 *   http://localhost:11434/api/chat   → http://localhost:11434/v1
 *   https://box/openai                → https://box/openai/v1
 *
 * Anything already carrying a version segment (/v1, /v1beta, …) is left
 * alone, and an unparseable value is handed back untouched rather than
 * replaced — a weird-but-working URL must keep working.
 */
function normalizeLocalLlmUrl(raw) {
  const original = String(raw ?? '').trim().replace(/^["'<]+|["'>]+$/g, '').trim();
  if (!original) return DEFAULT_LOCAL_LLM_URL;

  // Just a port ("1234" or ":1234") — that's the only number LM Studio and
  // friends ever show, so read it as a port on this machine.
  if (/^:?\d{2,5}$/.test(original)) return `http://localhost:${original.replace(':', '')}/v1`;

  // No scheme: assume http for anything on this machine or the LAN, https
  // for a real hostname (a remote box almost always sits behind TLS).
  let s = original;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    s = s.replace(/^\/+/, '');
    const host = s.split(/[/?#]/)[0].replace(/:\d+$/, '');
    s = (isLocalHostname(host) ? 'http://' : 'https://') + s;
  }

  // Anything we can't make sense of is handed back exactly as typed —
  // never dress up a broken value as a URL we're about to call.
  let u;
  try { u = new URL(s); } catch (e) { return original.replace(/\/+$/, ''); }
  if (!/^https?:$/.test(u.protocol) || !u.hostname || /\s/.test(u.host)) {
    return original.replace(/\/+$/, '');
  }

  let segs = u.pathname.split('/').filter(Boolean);

  // Drop a pasted endpoint (…/v1/chat/completions → …/v1).
  while (segs.length && LOCAL_LLM_ENDPOINT_SUFFIXES.includes(segs[segs.length - 1].toLowerCase())) {
    segs.pop();
  }

  const versioned = segs.some(seg => /^v\d/i.test(seg));
  if (!versioned) {
    // Ollama's native base is /api; its OpenAI-compatible one is /v1.
    if (segs.length && segs[segs.length - 1].toLowerCase() === 'api') segs.pop();
    segs.push('v1');
  }

  // Keep any user:pass@ — some people front their server with basic auth.
  const auth = u.username ? `${u.username}${u.password ? ':' + u.password : ''}@` : '';
  return `${u.protocol}//${auth}${u.host}${segs.length ? '/' + segs.join('/') : ''}`;
}

/**
 * The base URLs worth trying, in order. Servers that mount the OpenAI
 * routes at the root (some llama.cpp / LiteLLM setups) need the /v1-less
 * spelling, so keep it as a fallback instead of guessing right once.
 */
function localLlmUrlCandidates(base) {
  const clean = (base || '').replace(/\/+$/, '');
  const alt = /\/v\d[^/]*$/i.test(clean)
    ? clean.replace(/\/v\d[^/]*$/i, '')
    : `${clean}/v1`;
  return alt && alt !== clean ? [clean, alt] : [clean];
}

// ── DIAGRAM CAPABILITY ─────────────────────────────────────────────
// Appended to every plain-chat system prompt. Without it the model has no way
// to know the panel renders mermaid (see renderMermaid) and falls back to
// ASCII art or a markdown table when asked for a diagram.
// The agent path has its own, longer variant in agent-loop.js — that one also
// has to forbid drawing via snn_page_script, a tool chat mode doesn't have.
var MERMAID_PROMPT = `DIAGRAMS: Your replies render as markdown, and a \`\`\`mermaid fenced block renders as a real diagram in this panel.

When asked for a diagram, flowchart, chart, graph, tree, timeline, mind map, architecture view, sequence, or any "show me the structure/flow/relationship of X", you MUST answer with a \`\`\`mermaid block. Never substitute a markdown table or ASCII art, and never say you are unable to draw a diagram — you can.

\`\`\`mermaid
graph TD
  A["Claim"] --> B["Counter-argument"]
  A --> C["Supporting evidence"]
\`\`\`

Available types — pick the one that fits, don't force everything into a flowchart:
graph TD / graph LR (flows, trees, argument maps), sequenceDiagram (interactions over time), stateDiagram-v2 (lifecycles), erDiagram (data models), classDiagram, mindmap (topic breakdown), timeline, gantt (schedules), journey, quadrantChart (2x2 positioning), pie, xychart-beta (bar/line charts), sankey-beta (flow volumes), radar-beta (multi-axis comparison), treemap-beta (nested proportions), block-beta, kanban.

CRITICAL: the "-beta" suffix is REQUIRED where shown — writing "xychart" or "sankey" without it fails to parse and renders nothing.

Syntax rules (violating these renders a broken diagram):
- Wrap EVERY node label in double quotes: A["Label here"]. Unquoted labels break on parentheses, colons, commas, and quotes.
- Keep node ids short and alphanumeric (A, B, C1) — never spaces or punctuation.
- One statement per line.
- No markdown (**bold**, links) inside node labels.`;

class SNNSidePanel {
  constructor() {
    // Identifies writes made by THIS panel instance so the cross-panel
    // storage listener (_setupCrossPanelSync) can tell its own save events
    // apart from a save made by another window's panel — see that method.
    this._instanceId = Math.random().toString(36).slice(2) + Date.now().toString(36);
    this._tts = new SNNOpenRouterTTS();
    this.chatHistory = [];
    this.isLoading = false;
    this.totalTokensUsed = 0;
    this.totalCost = 0;
    // Context-window occupancy: prompt + completion of the *most recent* LLM
    // call, i.e. roughly what the next request has to carry. Deliberately not
    // accumulated — an agent run makes many calls over the same context.
    this._contextTokens = 0;
    // Prompt/completion/cache split of the most recent LLM call, kept for the
    // context-ring tooltip. Null until a call reports usage.
    this._lastCallUsage = null;
    // Tokens/cost already folded into the running totals by live updates
    // during the current turn, so addTokenInfo doesn't count them twice.
    this._liveCountedTokens = 0;
    this._liveCountedCost = 0;
    this.currentDomain = '';
    this.currentTabId = null;        // ← per-tab session tracking
    this.currentSessionId = this.generateId();
    this.pageContext = null;
    this.selection = null;

    // ── Session Lock: single session across all tabs ────────────
    this._chatLockEnabled = false;
    this._chatLockKey = 'snn_chat_history___locked___';

    // ── Tab-switch serialization ───────────────────────────────
    // Switches run one at a time. See _onTabSwitched for why.
    this._tabSwitchChain = Promise.resolve();

    // ── Per-session runtimes ───────────────────────────────────
    // Everything that belongs to ONE running turn (agent loop, agent UI,
    // abort controller, streamed partial text, live bubble, token usage)
    // lives in a runtime keyed by session key, not on the panel. That is
    // what lets a task keep running in tab A while tab B is on screen and
    // starts its own task — see _runtimeFor / _makeRuntimeHost.
    this._runtimes = new Map();
    this._agentClassesReady = false;

    // Per-tab panel mode: the tab this panel instance belongs to (from the
    // ?tabId= the background put in its URL), or null in shared-panel mode.
    const pinned = parseInt(new URLSearchParams(location.search).get('tabId') || '', 10);
    this._pinnedTabId = Number.isFinite(pinned) && pinned > 0 ? pinned : null;

    // ── Storage failure tracking (surfaced, never swallowed) ───
    this._lastSaveError = null;
    this._lastSaveToastAt = 0;

    // Active context that WILL be attached to the NEXT user message.
    this.activeContext = null;
    // Track whether context was already used by a message in current session
    this._contextConsumedInSession = false;

    // ── Agent Loop Integration ─────────────────────────────────
    // _agentLoop / _agentUI are getters onto the ON-SCREEN session's runtime.

    // ── Last screenshot for vision follow-up questions ────────
    this._lastScreenshot = null;

    // ── Pending file attachments for next message ────────────
    this._pendingAttachments = []; // { id, name, type, mime, size, dataUrl?, text? }

    // ── Cached OpenRouter model metadata ─────────────────────
    this._modelsData = {};
    this._selectedModelInfo = null;
    // Catalog load state, so the pickers can tell "still fetching" apart
    // from "fetch failed" apart from "no key configured" instead of
    // collapsing all three into a misleading "add your API key" message.
    this._modelsState = 'idle';    // idle | loading | ready | error
    this._modelsError = null;
    this._modelsPromise = null;    // in-flight fetch, shared by all callers

    // ── Per-session model override (locked after 1st message) ─
    this._sessionModel = null;   // null = use global default
    this._modelLocked = false;   // true after first message sent

    // ── File size limits per type (bytes) ────────────────────
    this._FILE_LIMITS = {
      image: 8 * 1024 * 1024,     // 8 MB
      audio: 10 * 1024 * 1024,    // 10 MB
      video: 20 * 1024 * 1024,    // 20 MB (warn about token cost)
      pdf:    8 * 1024 * 1024,    // 8 MB
      text:   2 * 1024 * 1024,    // 2 MB
      file:   8 * 1024 * 1024     // 8 MB (generic fallback)
    };
    this._MAX_ATTACHMENTS_TOTAL = 6;
    this._MAX_ATTACHMENTS_VIDEO = 1;  // only 1 video at a time

    // ── TTS (Text-to-Speech) state ───────────────────────────
    this._ttsVoices = [];                  // cached voice list
    this._ttsSpeakingMsgEl = null;         // message element currently being read
    this._ttsActiveUtterance = null;       // current SpeechSynthesisUtterance

    this.cacheDom();
    this.setupListeners();
    this.init();
  }

  // ── DOM Cache ───────────────────────────────────────────────────
  cacheDom() {
    this.el = (id) => document.getElementById(id);
    this.els = {
      chatMessages: this.el('chat-messages'),
      userInput: this.el('user-input'),
      sendBtn: this.el('send-btn'),
      voiceBtn: this.el('voice-btn'),
      modelName: this.el('current-model'),
      welcomeScreen: this.el('welcome-screen'),
      tokenCounter: this.el('token-counter'),
      tokenCounterText: this.el('token-counter-text'),
      contextRing: this.el('context-ring'),
      contextRingFill: this.el('context-ring-fill'),
      contextRingTip: this.el('context-ring-tip'),
      qaTrigger: this.el('qa-trigger'),
      qaPopover: this.el('qa-popover'),
      qaList: this.el('qa-list'),
      settingsOverlay: this.el('settings-overlay'),
      settingsBody: this.el('settings-body'),
      historyOverlay: this.el('history-overlay'),
      historyBody: this.el('history-body'),
      // Context indicator above input
      inputContextIndicator: this.el('input-context-indicator'),
      inputContextText: this.el('input-context-text'),
      dismissInputContext: this.el('dismiss-input-context'),
      // Tab indicator in header
      tabDomain: this.el('tab-domain'),
      // Session Lock
      chatLockBtn: this.el('chat-lock-btn'),
      // Attachments
      attachBar: this.el('attach-bar'),
      attachBtn: this.el('attach-btn'),
      attachInput: this.el('attach-input'),
      // Model Quick Switch
      mqsTrigger: this.el('mqs-trigger'),
      mqsPopover: this.el('mqs-popover'),
      mqsSearch: this.el('mqs-search'),
      mqsList: this.el('mqs-list'),
      mqsCurrentModel: this.el('mqs-current-model')
    };
  }

  // ── Init ────────────────────────────────────────────────────────
  async init() {
    D.log('init START', { windowId: null });
    await this.applySettings();

    // ── Load Session Lock state BEFORE loading sessions ──
    await this._loadChatLockState();

    // ── Get OUR window ID (critical for multi-monitor filtering) ──
    try {
      const win = await chrome.windows.getCurrent();
      this.windowId = win.id;
    } catch (e) {
      this.windowId = null;
    }

    // ── Determine active tab for OUR window ──
    // ── Per-tab panel mode (default, like Gemini in Chrome) ──
    // The background opened this panel for ONE tab and passed its id in the
    // URL. Such a panel belongs to that tab for its whole life: Chrome only
    // shows it while that tab is active and keeps it running while hidden,
    // so its chat and any running task survive switching tabs untouched.
    if (this._pinnedTabId) {
      this.currentTabId = this._pinnedTabId;
      try {
        const tab = await chrome.tabs.get(this._pinnedTabId);
        this.currentDomain = tab?.url ? new URL(tab.url).hostname : '';
      } catch (e) { /* tab gone or restricted URL */ }
    }

    // The background stores per-window: snn_active_tab_{windowId}
    if (!this.currentTabId && this.windowId != null) {
      const key = `snn_active_tab_${this.windowId}`;
      const data = await chrome.storage.session.get(key);
      const snn_active_tab = data[key];
      if (snn_active_tab?.tabId) {
        this.currentTabId = snn_active_tab.tabId;
        this.currentDomain = snn_active_tab.domain || '';
      }
    }

    // Fallback: query directly if storage is empty (first run)
    if (!this.currentTabId) {
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tab?.id) {
          this.currentTabId = tab.id;
          this.currentDomain = new URL(tab.url).hostname;
        }
      } catch (e) { /* may fail without tabs permission */ }
    }

    // ── Configure marked (GFM: tables, task lists, strikethrough, etc.) ──
    if (typeof marked !== 'undefined') {
      marked.setOptions({
        breaks: true,
        gfm: true
      });
      // Mermaid integration: output <pre class="mermaid"> instead of <pre><code> for mermaid blocks
      marked.use({
        renderer: {
          code(token) {
            if (token.lang === 'mermaid') {
              return `<pre class="mermaid">${token.text}</pre>`;
            }
            return false; // use default renderer for other code blocks
          }
        }
      });
    }

    // Mermaid is NOT configured here — it is loaded and initialized on first
    // use by _loadMermaid(). See renderMermaid().

    await this.loadContext();
    await this.loadMostRecentSession();
    this.renderQuickActions();
    this.renderModelQuickSwitch();
    this.setupVoice();
    this._loadVoicesAsync();       // preload TTS voices (async)
    this.setupContextWatcher();
    this._setupTabTracking();
    this._setupCrossPanelSync();
    this._initAgentLoop();

    this._updateLockVisuals();

    // ── Pick up any pending context-menu intent (right-click "Ask SNN about…") ──
    this._checkContextMenuIntent();
  }

  // ── Event Listeners ─────────────────────────────────────────────
  setupListeners() {
    this.els.sendBtn.addEventListener('click', () => {
      if (this.isLoading) {
        this._stopGeneration();
      } else {
        this.sendMessage();
      }
    });
    this.els.userInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); this.sendMessage(); }
    });
    this.els.userInput.addEventListener('input', () => this.autoResize());

    this.el('model-settings-btn').addEventListener('click', () => this.openSettings());

    this.el('new-chat-btn').addEventListener('click', () => this.newSession());
    this.el('history-btn').addEventListener('click', () => this.openHistory());

    this.el('close-settings').addEventListener('click', () => this.closeSettings());
    this.el('close-history').addEventListener('click', () => this.closeHistory());
    this.els.dismissInputContext.addEventListener('click', () => this.dismissInputContext());

    // Session Lock button (header lock icon)
    this.els.chatLockBtn.addEventListener('click', () => this._toggleChatLock());

    // File attachments: button, file picker, paste, drag/drop
    this._setupAttachmentHandlers();

    // Overlay backdrop clicks
    this.els.settingsOverlay.addEventListener('click', (e) => {
      if (e.target === this.els.settingsOverlay) this.closeSettings();
    });
    this.els.historyOverlay.addEventListener('click', (e) => {
      if (e.target === this.els.historyOverlay) this.closeHistory();
    });

    // Escape key
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        // Cancel in-flight generation (agent loop or plain chat)
        if (this.isLoading) {
          this._stopGeneration();
          return;
        }
        if (this.els.settingsOverlay.classList.contains('visible')) this.closeSettings();
        else if (this.els.historyOverlay.classList.contains('visible')) this.closeHistory();
      }
    });
  }

  // ── Page Context ────────────────────────────────────────────────
  async loadContext() {
    const { snn_page_context } = await chrome.storage.session.get('snn_page_context');
    if (snn_page_context) {
      // Only accept context from the current tab (or if no tabId was stored, accept it)
      if (!snn_page_context.tabId || snn_page_context.tabId === this.currentTabId) {
        this.pageContext = snn_page_context;
        this.currentDomain = snn_page_context.domain || this.currentDomain;
        this._updateTabIndicator();
      }
    }
    // Request fresh extraction from current tab's content script
    chrome.runtime.sendMessage({ action: 'requestPageContent', tabId: this._pinnedTabId || undefined }).catch(() => {});
  }

  setupContextWatcher() {
    chrome.storage.session.onChanged.addListener((changes) => {
      let needsRefresh = false;
      if (changes.snn_page_context) {
        const ctx = changes.snn_page_context.newValue;
        // Only accept context from the currently active tab
        if (ctx && ctx.tabId && ctx.tabId !== this.currentTabId) return;
        this.pageContext = ctx;
        if (this.pageContext) {
          D.log('Page context updated', { title: (ctx?.title || '').substring(0, 60), wordCount: ctx?.wordCount, tabId: ctx?.tabId, isPdf: ctx?.isPdf });
          this.currentDomain = this.pageContext.domain || this.currentDomain;
          this._updateTabIndicator();
        }
        needsRefresh = true;
      }
      if (changes.snn_selection) {
        const sel = changes.snn_selection.newValue;
        // Only accept selection from the currently active tab
        if (sel && sel.tabId && sel.tabId !== this.currentTabId) return;
        this.selection = sel;
        needsRefresh = true;
      }
      // ── Context-menu intent from background (right-click "Ask SNN about…") ──
      if (changes.snn_context_menu_intent && changes.snn_context_menu_intent.newValue) {
        // Process immediately — no debounce (user explicitly invoked)
        this._checkContextMenuIntent();
      }

      // Debounce: rapid storage changes (e.g. page+selection together,
      // or multiple content extractions) only trigger one UI refresh.
      if (needsRefresh) {
        clearTimeout(this._ctxDebounce);
        this._ctxDebounce = setTimeout(() => this.refreshActiveContext(), 150);
      }
    });
    // Initial active context
    this.refreshActiveContext();
  }

  /**
   * Multiple side panel instances (one per browser window) can be open at
   * once against the SAME session — the common case is Session Lock, which
   * deliberately shares one storage key across every tab/window. Each
   * instance only ever knew about its own in-memory chatHistory: if window
   * A saved a message, window B never found out, and B's next save wrote
   * its own stale array back over storage, silently erasing A's message.
   * This adopts a foreign instance's write to the session currently on
   * screen instead of losing it.
   *
   * Mutates the existing chatHistory array in place rather than reassigning
   * it, so a send already in flight in THIS panel — which snapshots the
   * array by reference via sessionRef() — picks up the merge too, instead
   * of its own later save overwriting it back out.
   */
  _setupCrossPanelSync() {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      const liveKey = this._liveKey();
      const change = changes[liveKey];
      if (!change || !change.newValue) return;
      const incoming = change.newValue;
      if (incoming.writer === this._instanceId) return; // our own write
      if (!Array.isArray(incoming.messages)) return;

      this.chatHistory.length = 0;
      this.chatHistory.push(...incoming.messages);
      this._sessionModel = incoming.sessionModel || this._sessionModel;
      D.log('Adopted remote update to live session', { key: liveKey, msgCount: incoming.messages.length });

      // Skip the DOM refresh while a turn is generating here — restoreChat()
      // would wipe the in-progress streaming/loading UI. The array is
      // already merged for whenever this turn's own save happens; the
      // display catches up on the next natural restoreChat() (tab switch,
      // reopen, etc.) if it doesn't get one sooner.
      if (!this.isLoading) this.restoreChat();
    });
  }

  // ── Context-Menu Intent Handler ────────────────────────────────
  // Picks up right-click "Ask SNN about…" intents stored by the
  // background service worker. Rather than auto-sending a canned prompt,
  // it opens the chat with the relevant context ATTACHED (page/selection)
  // or a suggestion PREFILLED (image/link) and leaves the cursor in the
  // input so the user types/confirms their actual question before sending.
  async _checkContextMenuIntent() {
    // Re-entry guard: prevent concurrent processing (e.g. storage
    // listener fires while we're still waiting for page context).
    if (this._ctxMenuInProgress) return;

    try {
      // Don't interrupt an in-flight message — the intent stays in
      // storage and will be picked up at the end of sendMessage().
      if (this.isLoading) return;

      // ── Retry loop: the background stores the intent right after
      //     calling sidePanel.open(), so there's a tiny race window
      //     where storage hasn't landed yet.  Poll a few times.
      let data = await chrome.storage.session.get('snn_context_menu_intent');
      let entry = data.snn_context_menu_intent;
      let retries = 0;
      while ((!entry || !entry.type) && retries < 5) {
        await new Promise(r => setTimeout(r, 100));
        data = await chrome.storage.session.get('snn_context_menu_intent');
        entry = data.snn_context_menu_intent;
        retries++;
      }

      if (!entry || !entry.type) return; // nothing to do

      // Only process intents for the current tab (guard cross-tab leakage).
      // If we haven't resolved currentTabId yet, accept anyway.
      if (this.currentTabId != null && entry.tabId != null && entry.tabId !== this.currentTabId) {
        D.warn('Context-menu intent for tab', entry.tabId, 'but we are on tab', this.currentTabId, '— skipping');
        // Clear stale intent so it doesn't stick around forever
        await chrome.storage.session.remove('snn_context_menu_intent');
        return;
      }

      // Consume immediately so it never fires twice
      await chrome.storage.session.remove('snn_context_menu_intent');

      this._ctxMenuInProgress = true;

      // ── UX: Flash the input area to draw user attention ────────
      this._flashInputArea();

      let toastMsg = '';

      switch (entry.type) {
        case 'selection': {
          // Attach the highlighted text as the active context. Use the text
          // carried in the intent (most reliable) and fall back to any
          // selection already synced from the content script.
          const text = (entry.selectionText || this.selection?.text || '').trim();
          if (text) {
            this.selection = { text, tabId: entry.tabId, timestamp: entry.timestamp || Date.now() };
            // Persist so a debounced storage refresh doesn't clobber it.
            chrome.storage.session.set({ snn_selection: this.selection }).catch(() => {});
          }
          this.refreshActiveContext();
          // A quick action picked from the context-menu submenu carries its
          // prompt with it — prefill it (and send it, if it's a quick action).
          if (entry.suggestedPrompt) {
            this.els.userInput.value = entry.suggestedPrompt;
            this.autoResize();
            toastMsg = entry.autoSend ? '' : 'Edit or confirm, then send';
          } else {
            toastMsg = 'Selection attached — ask your question';
          }
          break;
        }

        case 'page': {
          // Attach the page as the active context. Force re-attach even if a
          // previous context was already consumed this session — the user
          // explicitly asked about the page.
          if (!this.pageContext?.content) {
            let waited = 0;
            while (waited < 2000 && !this.pageContext?.content) {
              await new Promise(r => setTimeout(r, 200));
              waited += 200;
            }
          }
          this._contextConsumedInSession = false;
          this.refreshActiveContext();
          // A quick action picked from the context-menu submenu carries its
          // prompt with it — prefill it (and send it, if it's a quick action).
          if (entry.suggestedPrompt) {
            this.els.userInput.value = entry.suggestedPrompt;
            this.autoResize();
            toastMsg = entry.autoSend ? '' : 'Edit or confirm, then send';
          } else {
            toastMsg = 'Page attached — ask your question';
          }
          break;
        }

        case 'image':
        case 'link': {
          // Prefill an editable suggestion; the user confirms or edits it.
          if (entry.suggestedPrompt) {
            this.els.userInput.value = entry.suggestedPrompt;
            this.autoResize();
          }
          toastMsg = 'Edit or confirm, then send';
          break;
        }

        default:
          return;
      }

      // Focus the input so the user can start typing immediately.
      // Place the cursor at the end of any prefilled text.
      this.els.userInput.focus();
      const val = this.els.userInput.value;
      if (val) this.els.userInput.setSelectionRange(val.length, val.length);

      if (toastMsg) this.showToast(toastMsg, '');

      // Quick actions fire immediately, same as clicking them in the
      // quick-actions popover. Release the re-entry guard first so
      // sendMessage()'s own intent check isn't blocked.
      if (entry.autoSend && this.els.userInput.value.trim()) {
        this._ctxMenuInProgress = false;
        this.sendMessage();
      }
    } catch (e) {
      D.warn('Context-menu intent check failed:', e.message);
    } finally {
      this._ctxMenuInProgress = false;
    }
  }

  // ── Flash the input area to draw user attention ───────────────
  _flashInputArea() {
    const wrapper = this.els.userInput?.closest('.sp-input-wrapper');
    if (!wrapper) return;
    wrapper.classList.add('sp-input-flash');
    setTimeout(() => wrapper.classList.remove('sp-input-flash'), 600);
  }

  // ── Active Context Resolution ──────────────────────────────────
  // Decides what context will be attached to the NEXT user message.
  // Priority: selection > page context > nothing.
  refreshActiveContext() {
    // If context was already consumed in this session and nothing
    // new selected, don't re-attach stale page context.
    if (this.selection?.text) {
      this.activeContext = {
        type: 'selection',
        summary: this.selection.text.length > 80
          ? this.selection.text.substring(0, 80) + '...'
          : this.selection.text,
        detail: this.selection.text
      };
    } else if (this.pageContext?.content && !this._contextConsumedInSession) {
      this.activeContext = {
        type: 'page',
        summary: (this.pageContext.title || 'This page') + ' · ' +
                 (this.pageContext.wordCount || 0).toLocaleString() + ' words',
        detail: this.pageContext.content,
        title: this.pageContext.title,
        // The agent loop keys its readPage de-dupe on this, and prints it to
        // the model. Without it the prompt's "URL:" line showed `summary`,
        // i.e. "Some Title · 1,234 words" — labelled as a URL.
        url: this.pageContext.url,
        wordCount: this.pageContext.wordCount
      };
    } else if (this.pageContext?.content && this._contextConsumedInSession) {
      // Page context exists but already used — only attach if user explicitly
      // selected something new. Otherwise no auto-context for ongoing chats.
      this.activeContext = null;
    } else {
      this.activeContext = null;
    }
    this.updateInputContextIndicator();
  }

  // Show a subtle indicator above the input showing what will be attached
  updateInputContextIndicator() {
    if (this.activeContext) {
      this.els.inputContextIndicator.style.display = 'flex';
      const label = this.activeContext.type === 'selection' ? 'Selected:' : 'Page:';
      this.els.inputContextIndicator.querySelector('.sp-input-context-icon').textContent = label;
      this.els.inputContextText.textContent = this.activeContext.summary;
      this.els.inputContextText.title = this.activeContext.type === 'selection'
        ? this.activeContext.detail
        : (this.activeContext.title || '') + ' — ' + (this.activeContext.wordCount || 0) + ' words';
    } else {
      this.els.inputContextIndicator.style.display = 'none';
    }
  }

  dismissInputContext() {
    this.activeContext = null;
    this._contextConsumedInSession = true;
    this.els.inputContextIndicator.style.display = 'none';
    // Also clear any selection
    if (this.selection) this.clearSelection();
  }

  // ── Tab Tracking ────────────────────────────────────────────────
  // Listens for tab-switch messages from the background service worker.
  // CRITICAL: chrome.runtime.sendMessage broadcasts to ALL windows.
  // We MUST filter by windowId to avoid cross-window tab leaks.
  _setupTabTracking() {
    chrome.runtime.onMessage.addListener((message) => {
      if (message.action === 'tabSwitched') {
        // Only respond to tab switches in OUR window (critical for multi-monitor)
        if (this.windowId != null && message.windowId !== this.windowId) return;
        // A panel pinned to one tab ignores other tabs entirely. For its
        // own tab (a navigation) it only refreshes the domain + page context.
        if (this._pinnedTabId) {
          if (message.tabId !== this._pinnedTabId) return;
          this.currentDomain = message.domain || '';
          this._updateTabIndicator();
          chrome.runtime.sendMessage({ action: 'requestPageContent', tabId: this._pinnedTabId || undefined }).catch(() => {});
          return;
        }
        this._onTabSwitched(message.tabId, message.url, message.domain);
      }
      if (message.action === 'tabClosed') {
        // If the closed tab was our current one, the background will
        // send a tabSwitched for the new active tab shortly after.
        // We just clear stale reference.
        if (message.tabId === this.currentTabId) {
          this.currentTabId = null;
        }
      }
    });
  }

  /**
   * Tab switches must never overlap.
   *
   * _doTabSwitch reassigns currentTabId only after two awaits (the agent
   * cancellation pause and the save of the outgoing session), so its own
   * "same tab, nothing to do" guard cannot catch a second message that
   * arrives inside that window — and second messages are routine: the
   * background re-broadcasts tabSwitched for every window's active tab on
   * each service-worker startup (background.js), and MV3 restarts the worker
   * constantly. Two overlapping runs interleave across their awaits and can
   * leave chatHistory empty while _historyKey still points at a real
   * session; the next save then writes that empty array over a real
   * conversation, which both blanks the chat and drops it out of the history
   * list (loadAllHistories skips records with no messages).
   *
   * Queueing them makes each switch observe the finished state of the last.
   */
  _onTabSwitched(tabId, url, domain) {
    if (tabId === this.currentTabId) return this._tabSwitchChain; // fast path
    this._tabSwitchChain = this._tabSwitchChain
      .then(() => this._doTabSwitch(tabId, url, domain))
      .catch((err) => D.error('_onTabSwitched failed', err?.message || String(err)));
    return this._tabSwitchChain;
  }

  async _doTabSwitch(tabId, url, domain) {
    // Re-check: an earlier queued switch may have already landed on this tab.
    if (tabId === this.currentTabId) return;
    D.log('_onTabSwitched', { fromTabId: this.currentTabId, toTabId: tabId, domain, chatLock: this._chatLockEnabled });

    // ═══════════════════════════════════════════════════════════
    // SESSION LOCK: bypass per-tab session switching entirely
    // Only update tab reference — chat, session, history stay intact
    // ═══════════════════════════════════════════════════════════
    if (this._chatLockEnabled) {
      // Do NOT cancel agent loop — it continues on the original tab
      // Do NOT save/clear/load session — locked session persists

      this.currentTabId = tabId;
      this.currentDomain = domain || '';
      // Keep currentSessionId, chatHistory, _historyKey unchanged

      // Reset per-tab state: context/selection should refresh for new tab
      this.pageContext = null;
      this.selection = null;
      this.activeContext = null;
      this._contextConsumedInSession = false;
      this.els.inputContextIndicator.style.display = 'none';

      // Update domain indicator and request fresh page context
      this._updateLockVisuals();
      chrome.runtime.sendMessage({ action: 'requestPageContent', tabId: this._pinnedTabId || undefined }).catch(() => {});
      this.refreshActiveContext();

      // ── Check for pending context-menu intents targeting this tab ──
      this._checkContextMenuIntent();

      this.showToast(`Tab: ${this.escapeHtml(this.currentDomain || 'new tab')} <i class="fas fa-lock"></i> session locked`);
      return;
    }

    // ── Don't cancel if the agent itself caused this navigation ──
    if (this._agentLoop && this._agentLoop._expectNavigation) {
      D.log('_onTabSwitched: agent-initiated navigation, skipping cancel');
      // Update tab reference so subsequent actions target the new page
      this.currentTabId = tabId;
      this.currentDomain = domain || '';
      chrome.runtime.sendMessage({ action: 'requestPageContent', tabId: this._pinnedTabId || undefined }).catch(() => {});
      return;
    }

    // ── Do NOT cancel a running agent loop just because the user looked at
    // another tab. The loop keeps executing against its own _sendTabId
    // (captured at run() start, never reassigned here), so it stays correct
    // regardless of which tab is on screen. sendMessage() captured this run's
    // sessionRef and threads it through agent-loop.js / agent-ui.js, so its
    // writes keep landing in the ORIGINAL tab's session even after the UI
    // below switches to a different tab's session — see _isLive()/_runRef.
    // Real interruptions (explicit Stop, New Chat, deleting the live session,
    // toggling Session Lock) still go through _cancelBusyAgent().

    // Save current session BEFORE aborting/closing anything
    if (this.chatHistory.length) {
      await this.saveChatHistory();
    }

    // ── Reset the on-screen loading UI only. Nothing is aborted: any turn
    // in flight for the outgoing session keeps running in its own runtime,
    // and _syncRuntimeUI() below re-shows it if the NEW tab has one busy. ──
    this._resetLoadingState();

    // Switch to the new tab
    this.currentTabId = tabId;
    this.currentDomain = domain || '';
    this.currentSessionId = this.generateId(); // default: new session
    this._historyKey = null;                   // will be rebuilt from tabId
    this.chatHistory = [];
    this.totalTokensUsed = 0;
    this.totalCost = 0;
    this.activeContext = null;
    this.pageContext = null;
    this.selection = null;
    this._sessionModel = null;                // reset per-session model override
    this._modelLocked = false;                // allow model selection in new session

    // Clear UI
    this._clearChatMessages();
    this.els.welcomeScreen.style.display = '';
    this.els.tokenCounter.style.display = 'none';
    this.els.inputContextIndicator.style.display = 'none';

    // Update domain indicator immediately
    this._updateTabIndicator();

    // Request fresh page content extraction from the new tab
    chrome.runtime.sendMessage({ action: 'requestPageContent', tabId: this._pinnedTabId || undefined }).catch(() => {});

    // Load existing session for this tab (if any).
    // restoreChat() will correctly set _contextConsumedInSession
    // based on whether the restored history already used context.
    await this.loadMostRecentSession();

    // Refresh context and model UI for the new tab
    this._updateLockVisuals();
    this.refreshActiveContext();
    await this.renderModelQuickSwitch();

    // If no session was restored, ensure context can attach fresh
    if (this.chatHistory.length === 0) {
      this._contextConsumedInSession = false;
    }

    // ── Re-attach to this tab's own running turn, if it has one ──
    // (Stop button, Escape, live bubble, live token totals.)
    this._syncRuntimeUI({ reattach: true });

    // ── Check for pending context-menu intents targeting this tab ──
    this._checkContextMenuIntent();

    // Show a subtle toast
    this.showToast(`Switched to ${this.currentDomain || 'new tab'}`);
  }

  // Show current tab domain in the header
  _updateTabIndicator() {
    if (this.els.tabDomain && this.currentDomain) {
      this.els.tabDomain.textContent = this.currentDomain;
      this.els.tabDomain.title = (this._chatLockEnabled ? '[Locked] ' : '') + 'Active tab: ' + this.currentDomain;
    }
  }

  /**
   * Update all UI elements that reflect Session Lock state:
   * domain indicator, input area styling.
   */
  _updateLockVisuals() {
    this._updateTabIndicator();
    // Update the lock icon button in the header
    if (this.els.chatLockBtn) {
      this.els.chatLockBtn.innerHTML = this._chatLockEnabled
        ? '<i class="fas fa-lock"></i>'
        : '<i class="fas fa-lock-open"></i>';
      this.els.chatLockBtn.classList.toggle('locked', this._chatLockEnabled);
      this.els.chatLockBtn.title = this._chatLockEnabled
        ? 'Session Locked — one session across all tabs. Click to unlock.'
        : 'Session Lock: When enabled, your chat session is shared across all tabs. Click to toggle.';
    }
    const footer = document.querySelector('.sp-input-area');
    if (footer) {
      footer.classList.toggle('sp-locked', this._chatLockEnabled);
    }
  }

  clearSelection() {
    this.selection = null;
    chrome.runtime.sendMessage({ action: 'clearSelection' }).catch(() => {});
    this.refreshActiveContext();
  }

  // ── Chat ────────────────────────────────────────────────────────
  async sendMessage(regenerateOptions = null) {
    // Regenerate re-sends the last user turn without re-appending a
    // duplicate user bubble/history entry — the caller has already
    // stripped the old answer and passes back that same user turn's data.
    const isRegenerate = !!regenerateOptions;
    const message = isRegenerate ? (regenerateOptions.content || '') : this.els.userInput.value.trim();
    const attachments = isRegenerate ? (regenerateOptions.attachments || []) : [...(this._pendingAttachments || [])];
    if ((!message && attachments.length === 0) || this.isLoading) return;

    // One turn per SESSION, not per panel: the runtime for the on-screen
    // session must be free, but other tabs' runtimes may be busy. Checked
    // HERE, before the input is consumed and the turn is pushed to history,
    // so nothing is left orphaned. (isLoading normally covers this; the gap
    // is the brief window where a cancelled run is still unwinding.)
    const rt = this._liveRuntime();
    if (!rt) return;
    if (rt.busy || rt.loop?.isBusy) {
      this.showToast('This chat is still working — press Stop or Escape to cancel it first', 'warning');
      return;
    }
    // Two agents must never drive the same browser tab at once (e.g. a task
    // left running in another session of this tab, opened from History).
    const sameTab = this._busyRuntimes().find(o => o !== rt && o.tabId && o.tabId === this.currentTabId);
    if (sameTab && !this._chatLockEnabled) {
      this.showToast('Another chat is still running a task on this tab — stop it first (see the header)', 'warning');
      return;
    }
    const running = this._busyRuntimes().length;
    if (running >= SNNSidePanel.MAX_CONCURRENT_RUNS) {
      this.showToast(`${running} tasks are already running in other tabs — wait for one to finish or stop one`, 'warning');
      return;
    }

    // Claim synchronously (no await above) so a double-send can't slip in.
    rt.busy = true;
    try {
      await this._sendMessageInner(regenerateOptions, rt, isRegenerate, message, attachments);
    } finally {
      rt.busy = false;
      rt.ref = null;
      rt.abortController = null;
      rt.streamPartial = '';
      this._syncRuntimeUI();
      this._pruneRuntimes();
    }
  }

  async _sendMessageInner(regenerateOptions, rt, isRegenerate, message, attachments) {

    // ── Lock model choice for this session (first message wins) ──
    if (!this._modelLocked) {
      this._modelLocked = true;
      // No _persistSessionModel() here: the saveChatHistory() a few lines
      // below already writes sessionModel, and this call actively destroyed
      // the session. It ran unawaited, its get() found no record yet (brand
      // new session), and because nothing between here and that save yields,
      // its set() was queued behind the save and landed last — replacing the
      // freshly written record with a bare {sessionModel} that has no
      // messages. That record is invisible in history and restores as an
      // empty chat.
      this.renderModelQuickSwitch(); // update button to locked state
    }

    // Stop any active TTS when user sends a new message
    this._stopTTS();

    // Fresh turn: nothing has been folded into the totals live yet. Reset here
    // as well as in the agent loop so a turn that ended early (cancelled, error)
    // can't leave a stale credit behind for the next one.
    this._resetLiveUsage();

    // Remembered so the error card's Retry button can re-send it.
    this._lastSentUserText = message;

    // ── Snapshot the context that will be attached to THIS message ──
    const contextSnapshot = isRegenerate
      ? (regenerateOptions.contextSnapshot || null)
      : (this.activeContext ? { ...this.activeContext } : null);
    // ── Snapshot tab so we can detect a tab switch mid-request ──
    const sendTabId = this.currentTabId;
    // ── Snapshot the session this turn belongs to ──────────────
    // A tab switch swaps out chatHistory and _historyKey. The reply still
    // has to land in the session that asked for it, so every write below
    // goes through this ref rather than through live state.
    const sendRef = isRegenerate ? regenerateOptions.sendRef : this.sessionRef();
    // Bind this turn to its runtime. Everything the turn writes from here on
    // (history, live bubble, token usage, model) goes through rt / sendRef,
    // never through whatever session happens to be on screen.
    rt.ref = sendRef;
    rt.streamPartial = '';
    rt.sessionModel = this._sessionModel || null;
    rt.domain = this.currentDomain || '';
    rt.tabId = sendTabId;
    rt.liveTokens = 0;
    rt.liveCost = 0;
    this._renderBgTasks();

    D.log('sendMessage', { msgLen: message.length, msgPreview: message.substring(0, 80), contextType: contextSnapshot?.type, attachmentCount: attachments.length, tabId: sendTabId, chatLock: this._chatLockEnabled, running: this._busyRuntimes().length });

    // ── Per-turn abort controller. Only Stop/Escape (or deleting the
    // session) aborts it — a tab switch never does. ──
    rt.abortController = new AbortController();
    const signal = rt.abortController.signal;

    this.isLoading = true;
    this._setSendBtnToStop();
    this.els.welcomeScreen.style.display = 'none';

    if (!isRegenerate) {
      this.els.userInput.value = '';
      this.autoResize();

      // Consume attachments from the composer
      this._pendingAttachments = [];
      this._renderAttachmentBar();
    }

    // Mark context as consumed so page context won't re-attach automatically
    if (contextSnapshot) {
      this._contextConsumedInSession = true;
    }

    const displayMessage = message || (attachments.length
      ? `[Attached ${attachments.length} file${attachments.length > 1 ? 's' : ''}]`
      : '');

    if (!isRegenerate) {
      // Render user message with context chip + attachments
      this.addMessage('user', displayMessage, null, contextSnapshot, attachments);

      // ── Push user message to chatHistory NOW so it survives tab switches ──
      // Store lightweight attachment metadata (not huge binary blobs for text files)
      const historyAttachments = attachments.map(a => ({
        id: a.id,
        name: a.name,
        type: a.type,
        mime: a.mime,
        size: a.size,
        // Keep data URLs for re-sends (image, audio, video); keep text content for text/pdf files
        dataUrl: (a.type === 'image' || a.type === 'audio' || a.type === 'video') ? a.dataUrl : undefined,
        text: (a.type === 'text' || a.type === 'pdf' || a.type === 'file') ? a.text : undefined
      }));
      sendRef.messages.push({
        role: 'user', content: displayMessage,
        contextType: contextSnapshot?.type || 'none',
        context: contextSnapshot,
        attachments: historyAttachments
      });
      await this.saveChatHistory(sendRef);
    }

    // ── UNIFIED AGENT PATH ─────────────────────────────────────
    // ALL messages go through the agent loop. The LLM itself decides
    // whether to use tools (click, type, navigate, etc.) or just respond
    // with text. No regex gate that can misroute action requests into
    // a tool-less plain-chat path where the model hallucinates actions.
    //
    // Attachments with multimodal files (images, audio, video) still use
    // the plain chat path because the agent loop doesn't handle them yet.
    const hasMultimodalAttachments = attachments.some(a => a.type === 'image' || a.type === 'audio' || a.type === 'video');

    if (rt.loop && !rt.loop.isBusy && !hasMultimodalAttachments) {
      try {
        this._discardAgentLive(rt);
        const agentResult = await rt.loop.run(message || displayMessage, contextSnapshot, sendTabId, sendRef);

        // ── Cancelled: stop here. Do NOT fall through. ───────────
        // Falling through to the plain-chat path fired a brand-new LLM
        // request for the exact message the user had just stopped — so Stop
        // cost money and produced the answer anyway. The history marker
        // matters just as much: without it the next turn sees an instruction
        // that looks unfinished and the model re-runs the whole thing.
        if (agentResult?.type === 'cancelled') {
          D.log('agent run cancelled — not falling through to plain chat', { reason: agentResult.reason });
          // Keep whatever answer text had already streamed in, as the
          // plain-chat path does — the user saw it and it was paid for.
          const partial = (rt.streamPartial || '').trim();
          rt.streamPartial = '';
          let partialReasoning = null;
          if (partial) {
            const live = rt.agentLive;
            rt.agentLive = null;
            if (live?.frame) cancelAnimationFrame(live.frame);
            if (live?.div.isConnected) {
              this._collapseLiveReasoning(live);
              live.contentDiv.innerHTML = this.parseMarkdown(partial);
            }
            if (live?.reasoning) partialReasoning = live.reasoning;
          } else {
            this._discardAgentLive(rt);
          }
          sendRef.messages.push({
            role: 'assistant',
            content: partial
              ? `${partial}

[Task stopped by the user before completion.]`
              : '[Task stopped by the user before completion.]',
            cancelled: true,
            ...(partial && { partialText: partial }),
            ...(partialReasoning && { reasoning: partialReasoning })
          });
          await this.saveChatHistory(sendRef);
          this._endTurn(sendRef);
          return;
        }

        // ── Failed: the agent already reported it. Do NOT fall through. ──
        // The loop categorized this error and rendered the card itself.
        // Retrying it as plain chat costs a second request that fails the
        // same way (a rejected key or an empty account cannot succeed on
        // attempt two) and stacks a duplicate card underneath the first.
        // When it DOES succeed — a transient 429 — the user gets a red
        // error card followed by a perfectly good answer, which is worse.
        if (agentResult?.type === 'failed') {
          D.log('agent run failed — not falling through to plain chat', { code: agentResult.error?.code });
          rt.streamPartial = '';
          this._discardAgentLive(rt);
          if (!this._isStaleTurn(sendRef)) {
            this.removeLoadingMsg();
            this._finishSendMessage();
          }
          return;
        }

        // Session guard. Stale means "don't draw this into the session the
        // user is looking at now" — NOT "throw the answer away". The reply
        // was requested and paid for, so it is still written to the session
        // that asked for it; only the rendering is skipped.
        const stale = this._isStaleTurn(sendRef);

        if (agentResult && agentResult.type === 'action') {
          // ── Render LLM's synthesized response if present ──
          if (agentResult.llmResponse) {
            if (!stale) this._finalizeAgentLive(agentResult.llmResponse, rt);
            sendRef.messages.push(
              { role: 'assistant', content: agentResult.llmResponse, tokenUsage: rt.lastTokenUsage, ...(agentResult.reasoning && { reasoning: agentResult.reasoning }) }
            );
            await this.saveChatHistory(sendRef);
          }
          // Stale: the screen belongs to another session — leave its UI alone.
          if (stale) return;
          this._finishSendMessage();
          return;
        }

        // ── Agent returned { type:'chat', content } — render it ──
        if (agentResult && agentResult.type === 'chat' && agentResult.content) {
          if (!stale) this._finalizeAgentLive(agentResult.content, rt);
          sendRef.messages.push(
            { role: 'assistant', content: agentResult.content, tokenUsage: rt.lastTokenUsage, ...(agentResult.reasoning && { reasoning: agentResult.reasoning }) }
          );
          await this.saveChatHistory(sendRef);
          if (stale) return;
          this._finishSendMessage();
          return;
        }

        // agentResult type:'chat' without content (e.g. no API key) → fall
        // through to plain chat so the user gets a proper error message.
      } catch (agentErr) {
        // run() handles its own API failures and returns type:'failed', so
        // reaching here means the loop itself broke outside that guard —
        // a real extension bug. Show it rather than papering over it with a
        // silent second request the user never asked for and still pays for.
        D.error('Agent loop threw outside its own error handling', { error: agentErr?.message });
        if (agentErr?.name === 'AbortError') {
          this._endTurn(sendRef);
          return;
        }
        if (!this._isStaleTurn(sendRef)) {
          this.showErrorCard(agentErr);
          this.removeLoadingMsg();
          this._finishSendMessage();
        }
        return;
      }
    }

    // ── PLAIN CHAT FALLBACK ─────────────────────────────────────
    // Only reached when: agent is unavailable, agent is busy,
    // multimodal attachments are present, or no API key is set.
    try {
      const settings = await this.getSettings();
      let context = '';
      let contextType = 'none';

      if (contextSnapshot) {
        context = contextSnapshot.detail || '';
        contextType = contextSnapshot.type;
      }

      // Merge text/PDF attachment content into context for the model
      const fileText = this._buildAttachmentTextContext(attachments);
      if (fileText) {
        context = context
          ? `${context}\n\n=== ATTACHED FILES ===\n${fileText}`
          : `=== ATTACHED FILES ===\n${fileText}`;
        if (contextType === 'none') contextType = 'files';
      }

      // Stash multimodal attachments for injection in callAPI/streamResponse
      this._pendingImageAttachments = attachments.filter(a => a.type === 'image' && a.dataUrl);
      this._pendingAudioAttachments = attachments.filter(a => a.type === 'audio' && a.dataUrl);
      this._pendingVideoAttachments = attachments.filter(a => a.type === 'video' && a.dataUrl);

      let response;
      if (settings.enableStreaming !== false) {
        response = await this.streamResponse(message || displayMessage, context, contextType, signal, sendRef);
      } else {
        this.addLoadingMsg();
        response = await this.callAPI(message || displayMessage, context, contextType, signal, sendRef);
        this.removeLoadingMsg();
      }
      this._pendingImageAttachments = null;
      this._pendingAudioAttachments = null;
      this._pendingVideoAttachments = null;

      // ── Session guard: skip rendering, but still persist the reply ──
      const stale = this._isStaleTurn(sendRef);

      // Non-streaming needs an explicit render; streaming already painted
      // into the DOM as it arrived.
      if (settings.enableStreaming === false && !stale) {
        this.addMessage('ai', response, this.lastTokenUsage);
      }
      sendRef.messages.push(
        { role: 'assistant', content: response, tokenUsage: this.lastTokenUsage }
      );
      await this.saveChatHistory(sendRef);

      if (stale) return;
    } catch (error) {
      const stale = this._isStaleTurn(sendRef);
      // An abort is intentional (Stop button / Escape / session deleted),
      // but whatever streamed before it is real text the user already saw.
      // Keep it, flagged as partial, instead of dropping it on the floor.
      if (error.name === 'AbortError') {
        await this._persistPartialReply(sendRef);
        this._endTurn(sendRef);
        return;
      }
      if (stale) return;
      this.removeLoadingMsg();
      // Same card the agent path uses — a chat failure should never look
      // like an assistant reply (it used to render as a plain 'ai' bubble
      // and even got run through the Markdown parser).
      this.showErrorCard(error);
    }

    this._finishSendMessage();
  }

  // ═══════════════════════════════════════════════════════════════
  // SHARED OPENROUTER REQUEST PLUMBING
  // Used by callAPI(), streamResponse(), and SNNAgentLoop._callLLMWithTools()
  // so headers, error parsing, and the Gemini "corrupted thought
  // signature" retry only need to be maintained in one place.
  // ═══════════════════════════════════════════════════════════════
  /**
   * Turn an API/network exception into the same {code, source, message,
   * detail, suggestion, retryable} shape the page actor produces, so both
   * paths can render through one error card.
   *
   * The point of the `source` field is blame clarity: a rejected key or an
   * empty account is the user's to fix, a 5xx is the provider's, and only
   * the fallthrough is ours. Without this every one of them rendered as an
   * identical generic string and read like an extension bug.
   */
  categorizeApiError(err) {
    const raw = err?.message || String(err || 'Unknown error');
    const status = err?.status;
    const base = { detail: raw, retryable: true };
    const isLocalLlm = this._lastProviderIsLocalLlm === true;
    const providerName = isLocalLlm ? 'your local server' : 'OpenRouter';

    if (err?.name === 'AbortError')
      return { ...base, code: 'CANCELLED', source: 'user', message: 'Request cancelled.', retryable: false, suggestion: '' };

    if (status === 401 || status === 403)
      return { ...base, code: 'AUTH_FAILED', source: 'user', message: 'Your API key was rejected.', retryable: false, suggestion: isLocalLlm ? 'Check that your local server\'s auth key (if it requires one) matches what you entered.' : 'Open Settings and check that your OpenRouter key is correct and still active.' };

    if (status === 402)
      return { ...base, code: 'NO_CREDIT', source: 'user', message: 'Your OpenRouter account is out of credit.', retryable: false, suggestion: 'Add credit at openrouter.ai, or switch to a free model.' };

    if (status === 429)
      return { ...base, code: 'RATE_LIMITED', source: 'provider', message: 'The provider is rate-limiting your requests.', suggestion: 'Wait a moment and retry, or switch to a different model.' };

    if (status === 404)
      return { ...base, code: 'MODEL_UNAVAILABLE', source: 'provider', message: 'That model is not available or compatible with chat.', retryable: false, suggestion: isLocalLlm ? 'Make sure the model is loaded on your local server and the model name matches exactly.' : 'The model may have been renamed or retired. Pick another one in Settings.' };

    if (status === 413 || /context length|too large|maximum context/i.test(raw))
      return { ...base, code: 'CONTEXT_TOO_LARGE', source: 'user', message: 'This conversation is too long for the model.', retryable: false, suggestion: 'Start a new chat, or switch to a model with a larger context window.' };

    if (status >= 500)
      return { ...base, code: 'PROVIDER_DOWN', source: 'provider', message: `The model provider returned an error (${status}).`, suggestion: 'This is on the provider\'s side, not SNN. Wait and retry, or try another model.' };

    if (/API key not set|key not set/i.test(raw))
      return { ...base, code: 'NO_API_KEY', source: 'user', message: 'No OpenRouter API key is set.', retryable: false, suggestion: 'Add your key in Settings to start chatting.' };

    if (err?.name === 'TypeError' && /fetch|network/i.test(raw))
      return { ...base, code: 'NETWORK_ERROR', source: 'network', message: `Could not reach ${providerName}.`, suggestion: isLocalLlm ? 'Check that your local server is running, the URL in Settings is correct, and CORS is enabled if your server requires it.' : 'Check your internet connection, VPN, or firewall and try again.' };

    if (status)
      return { ...base, code: `HTTP_${status}`, source: 'provider', message: `The API returned an error (${status}).`, suggestion: 'Retry, or switch models if it persists.' };

    return { ...base, code: 'UNHANDLED', source: 'extension', message: 'Something went wrong inside SNN.', suggestion: 'This looks like a bug on our side — copy the details and report it.' };
  }

  /**
   * Base URL for chat/models requests. Any local OpenAI-compatible
   * server (LM Studio, Ollama, vLLM, llama.cpp, etc.) swaps in a
   * user-supplied base URL; otherwise this is OpenRouter.
   */
  _getApiBaseUrl(settings) {
    if (settings?.localLlmEnabled) {
      // Normalized on every read, not just on save: settings stored by an
      // older build (or edited by hand) still get the /v1 treatment.
      return normalizeLocalLlmUrl(settings.localLlmUrl || DEFAULT_LOCAL_LLM_URL);
    }
    return 'https://openrouter.ai/api/v1';
  }

  /**
   * Find the base URL a local server actually answers on by GETting
   * /models against each candidate spelling. Returns the winner, or null
   * if none responded (with the first failure in `lastError` for the UI).
   * Adopting the winner is the caller's job — see _adoptLocalBase().
   */
  async _probeLocalBase(baseUrl, headers, { cache = 'default' } = {}) {
    let lastError = null;
    for (const candidate of localLlmUrlCandidates(baseUrl)) {
      try {
        const res = await fetch(`${candidate}/models`, { headers, cache });
        if (res.ok) return { baseUrl: candidate, res, lastError };
        // 401/403 means we found the server — it just wants a key. Report
        // that instead of trying the other spelling and blaming the URL.
        if (res.status === 401 || res.status === 403) {
          return { baseUrl: null, res: null, lastError: new Error(`HTTP ${res.status} — the server wants an API key`) };
        }
        lastError = lastError || new Error(`HTTP ${res.status}`);
      } catch (e) {
        lastError = lastError || e;
      }
    }
    return { baseUrl: null, res: null, lastError: lastError || new Error('No response') };
  }

  /**
   * Persist a base URL the probe discovered so chat, the model catalog and
   * the settings form all agree from here on. Silent by design: the user
   * pasted a host:port and got a working connection, which is the point.
   */
  async _adoptLocalBase(settings, discovered) {
    if (!settings?.localLlmEnabled || !discovered) return;
    if (normalizeLocalLlmUrl(settings.localLlmUrl) === discovered) return;
    D.log('local LLM base URL corrected', { from: settings.localLlmUrl, to: discovered });
    settings.localLlmUrl = discovered;
    try {
      const stored = await this.getSettings();
      if (stored.localLlmEnabled) {
        await chrome.storage.local.set({ settings: { ...stored, localLlmUrl: discovered } });
      }
    } catch (e) { /* non-fatal — the in-memory fix still applies */ }
    const input = this.els.settingsBody?.querySelector('#s-local-llm-url');
    if (input && document.activeElement !== input) input.value = discovered;
    this._updateLocalUrlHint?.();
  }

  /**
   * The API key to actually send. Kept as two entirely separate fields
   * (openrouterKey vs. localLlmKey) so switching the local-LLM toggle can
   * never clobber the other provider's key — the local key is also gated
   * behind its own opt-in toggle since most local servers need none at all.
   */
  _getEffectiveApiKey(settings) {
    if (settings?.localLlmEnabled) {
      return settings.localLlmKeyEnabled ? (settings.localLlmKey || '') : '';
    }
    return settings?.openrouterKey || '';
  }

  _openRouterHeaders(apiKey, settings) {
    const headers = { 'Content-Type': 'application/json' };
    // Local servers typically need no key at all — only
    // send Authorization/OpenRouter-identifying headers when talking to
    // OpenRouter, or when a key was actually provided for a local server.
    if (settings?.localLlmEnabled) {
      if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
    } else {
      headers['Authorization'] = `Bearer ${apiKey}`;
      headers['HTTP-Referer'] = 'https://github.com/sinanisler/SNN-Chat';
      headers['X-Title'] = 'SNN Chat';
    }
    return headers;
  }

  /**
   * POST to /chat/completions, tolerating a local base URL that's off by a
   * /v1 — someone who pasted a host:port and never opened the model list
   * would otherwise just see a 404. Only a connection failure or a 404
   * counts as "wrong URL"; every other status is a genuine answer from the
   * server and goes straight back to the caller.
   */
  async _postChatCompletions(baseUrl, headers, body, signal, settings) {
    const payload = JSON.stringify(body);
    const post = (base) => fetch(`${base}/chat/completions`, { method: 'POST', headers, body: payload, signal });
    const candidates = settings?.localLlmEnabled ? localLlmUrlCandidates(baseUrl) : [baseUrl];

    let firstError = null;
    for (let i = 0; i < candidates.length; i++) {
      const isLast = i === candidates.length - 1;
      try {
        const res = await post(candidates[i]);
        if (res.status === 404 && !isLast) continue;
        if (i > 0 && res.status !== 404) await this._adoptLocalBase(settings, candidates[i]);
        return res;
      } catch (e) {
        if (signal?.aborted || e.name === 'AbortError') throw e;
        firstError = firstError || e;
        if (isLast) throw firstError;
      }
    }
    throw firstError || new Error('Request failed');
  }

  /**
   * POST to the chat/completions endpoint (OpenRouter, or a local
   * OpenAI-compatible server when enabled in settings).
   * Returns the raw Response on success — callers decide how to consume
   * the body (parsed JSON for normal calls, a stream reader for streaming
   * calls). On a 400 "Corrupted thought signature" error (a known
   * OpenRouter/Gemini quirk triggered by image content), retries once
   * with images stripped.
   */
  async _fetchOpenRouter(apiKey, body, signal, _retriedCorrupted = false, settings = null) {
    const res = await this._postChatCompletions(
      this._getApiBaseUrl(settings),
      this._openRouterHeaders(apiKey, settings),
      body, signal, settings
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => '');

      if (res.status === 400 && errText.includes('Corrupted thought signature') && !_retriedCorrupted && Array.isArray(body.messages)) {
        D.warn('_fetchOpenRouter CORRUPTED SIG — retrying with text-only payload');
        const stripped = body.messages.map(m => {
          if (m.role === 'user' && Array.isArray(m.content)) {
            return { role: 'user', content: m.content.filter(p => p.type === 'text') };
          }
          return m;
        });
        return this._fetchOpenRouter(apiKey, { ...body, messages: stripped }, signal, true, settings);
      }

      let message = `API error ${res.status}`;
      try {
        const d = JSON.parse(errText);
        if (d.error?.message) message = d.error.message;
      } catch (e) {
        if (errText) message = errText.substring(0, 200);
      }
      D.error('_fetchOpenRouter FAILED', { status: res.status, message });
      const err = new Error(message);
      err.status = res.status;
      throw err;
    }

    return res;
  }

  async callAPI(message, context, contextType, signal, sendRef = null) {
    const settings = await this.getSettings();
    const apiKey = this._getEffectiveApiKey(settings);
    this._lastProviderIsLocalLlm = !!settings.localLlmEnabled;
    if (!apiKey && !settings.localLlmEnabled) throw new Error('OpenRouter API key not set. Add it in Settings.');

    const model = await this._getEffectiveModel();
    D.log('callAPI', { model, msgLen: message.length, contextType, contextLen: (context || '').length, hasSignal: !!signal });
    let systemPrompt = settings.systemPrompt || 'You are a helpful AI assistant. Be concise and accurate.';
    systemPrompt = this._getAugmentedSystemPrompt(systemPrompt);

    const { messages, userMessage } =
      this._buildChatMessages(systemPrompt, context, contextType, message, model, sendRef);

    // ── Inject multimodal content (images, audio, video) if model supports it ──
    this._injectMultimodalContent(messages, userMessage, model);

    const body = {
      model,
      messages,
      max_tokens: settings.maxTokens || 16000,
      temperature: settings.temperature ?? 0.7
    };
    if (settings.topP !== undefined) body.top_p = settings.topP;

    const res = await this._fetchOpenRouter(apiKey, body, signal, false, settings);

    const data = await res.json();
    const cache = this._readCacheUsage(data.usage);
    this.lastTokenUsage = {
      prompt_tokens: data.usage?.prompt_tokens || 0,
      completion_tokens: data.usage?.completion_tokens || 0,
      total_tokens: data.usage?.total_tokens || 0,
      cached_tokens: cache.cached,
      cache_write_tokens: cache.written,
      cost: this._reportedCost(data.usage)
    };
    this._recordLiveUsage(data.usage);
    D.log('callAPI OK', { tokens: this.lastTokenUsage, cacheHit: this._cacheHitRate(this.lastTokenUsage), contentLen: (data.choices?.[0]?.message?.content || '').length });
    return data.choices[0]?.message?.content || '';
  }

  async streamResponse(message, context, contextType, signal, sendRef = null) {
    const settings = await this.getSettings();
    const apiKey = this._getEffectiveApiKey(settings);
    this._lastProviderIsLocalLlm = !!settings.localLlmEnabled;
    if (!apiKey && !settings.localLlmEnabled) throw new Error('OpenRouter API key not set.');

    const model = await this._getEffectiveModel();
    D.log('streamResponse', { model, msgLen: message.length, contextLen: (context || '').length, contextType });
    let systemPrompt = settings.systemPrompt || 'You are a helpful AI assistant.';
    systemPrompt = this._getAugmentedSystemPrompt(systemPrompt);
    const { messages, userMessage } =
      this._buildChatMessages(systemPrompt, context, contextType, message, model, sendRef);

    // ── Inject multimodal content (images, audio, video) if model supports it ──
    this._injectMultimodalContent(messages, userMessage, model);

    const body = {
      model, messages, stream: true,
      max_tokens: settings.maxTokens || 16000,
      temperature: settings.temperature ?? 0.7
    };
    if (!settings.localLlmEnabled) {
      // Without this OpenRouter emits no usage chunk on a stream at all, so
      // cache hit rates would be invisible on the most-used code path. Local
      // OpenAI-compatible servers don't recognize this OpenRouter-only flag.
      body.usage = { include: true };
    }
    if (settings.topP !== undefined) body.top_p = settings.topP;

    // Create streaming message element
    const msgDiv = document.createElement('div');
    msgDiv.className = 'sp-msg sp-msg-ai';
    const contentDiv = document.createElement('div');
    contentDiv.className = 'sp-msg-content';
    msgDiv.appendChild(contentDiv);
    this.els.chatMessages.appendChild(msgDiv);

    let res;
    try {
      res = await this._fetchOpenRouter(apiKey, body, signal, false, settings);
    } catch (err) {
      msgDiv.remove();
      throw err;
    }

    D.log('streamResponse streaming...');

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let fullResponse = '';
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // Process complete lines from buffer
      let newlineIdx;
      while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.substring(0, newlineIdx).trim();
        buffer = buffer.substring(newlineIdx + 1);

        if (!line) continue; // skip empty lines (SSE heartbeat)

        // Handle SSE comments
        if (line.startsWith(':')) continue;

        // Handle data: prefix
        let data = line;
        if (line.startsWith('data:')) {
          data = line.substring(5).trimStart();
        } else if (line.startsWith('data: ')) {
          data = line.substring(6);
        }

        if (data === '[DONE]') continue;

        try {
          const parsed = JSON.parse(data);
          const content = parsed.choices?.[0]?.delta?.content || '';
          if (content) {
            fullResponse += content;
            // Mirrored so an abort (which throws out of reader.read() and
            // loses fullResponse) can still persist what already arrived.
            const streamRt = sendRef ? this._runtimes.get(sendRef.key) : null;
            if (streamRt) streamRt.streamPartial = fullResponse;
            contentDiv.innerHTML = this.parseMarkdown(fullResponse) + '<span class="sp-cursor">|</span>';
            this.smartScrollToBottom();
          }
          if (parsed.usage) {
            const cache = this._readCacheUsage(parsed.usage);
            this.lastTokenUsage = {
              prompt_tokens: parsed.usage.prompt_tokens || 0,
              completion_tokens: parsed.usage.completion_tokens || 0,
              total_tokens: parsed.usage.total_tokens || 0,
              cached_tokens: cache.cached,
              cache_write_tokens: cache.written,
              cost: this._reportedCost(parsed.usage)
            };
            this._recordLiveUsage(parsed.usage);
            D.log('stream usage', { tokens: this.lastTokenUsage, cacheHit: this._cacheHitRate(this.lastTokenUsage) });
          }
        } catch (e) { /* skip malformed JSON lines */ }
      }
    }
    // Process any remaining data in buffer (shouldn't normally happen)
    if (buffer.trim()) {
      const line = buffer.trim();
      if (line.startsWith('data: ')) {
        const data = line.slice(6);
        if (data !== '[DONE]') {
          try {
            const parsed = JSON.parse(data);
            const content = parsed.choices?.[0]?.delta?.content || '';
            if (content) fullResponse += content;
          } catch (e) { /* skip */ }
        }
      }
    }

    contentDiv.innerHTML = this.parseMarkdown(fullResponse);
    this.renderMermaid(contentDiv);
    this.addMsgActions(msgDiv, fullResponse);
    this.addTokenInfo(msgDiv, this.lastTokenUsage);
    this.smartScrollToBottom();

    return fullResponse;
  }

  // ── Message Rendering ──────────────────────────────────────────
  addMessage(role, content, tokenUsage, contextSnapshot, attachments = null) {
    this.els.welcomeScreen.style.display = 'none';

    // ── Context chip: rendered BEFORE the user bubble ──
    if (role === 'user' && contextSnapshot) {
      this.renderContextChip(contextSnapshot);
    }

    const div = document.createElement('div');
    div.className = `sp-msg sp-msg-${role}`;

    if (role === 'ai') {
      div.innerHTML = this.parseMarkdown(content);
    } else {
      let html = this.escapeHtml(content || '');
      if (attachments?.length) {
        html += this._renderMessageAttachmentsHtml(attachments);
      }
      div.innerHTML = html;
    }
    this.els.chatMessages.appendChild(div);

    if (role === 'ai') {
      this.renderMermaid(div);
      this.addMsgActions(div, content);
      if (tokenUsage) this.addTokenInfo(div, tokenUsage);
    }

    this.smartScrollToBottom();
  }

  _renderMessageAttachmentsHtml(attachments) {
    const iconMap = {
      image: '🖼', audio: '🎵', video: '🎬',
      pdf: '📄', text: '📝', file: '📎'
    };
    let html = '<div class="sp-msg-attachments">';
    for (const a of attachments) {
      if (a.type === 'image' && a.dataUrl) {
        html += `<div class="sp-msg-attach-item sp-msg-attach-image"><img src="${a.dataUrl}" alt="${this.escapeHtml(a.name || 'image')}" title="${this.escapeHtml(a.name || '')}"></div>`;
      } else {
        const icon = iconMap[a.type] || '📎';
        const badge = a.type === 'pdf' ? 'PDF' : a.type === 'audio' ? 'AUDIO' : a.type === 'video' ? 'VIDEO' : 'FILE';
        const size = a.size ? ` · ${this._formatBytes(a.size)}` : '';
        html += `<div class="sp-msg-attach-item sp-msg-attach-file"><span class="sp-msg-attach-badge">${icon} ${badge}</span><span>${this.escapeHtml(a.name || 'file')}${size}</span></div>`;
      }
    }
    html += '</div>';
    return html;
  }

  /**
   * Render a finished agent answer in one go. The agent loop returns
   * complete text, so there is nothing left to stream.
   */
  renderFinalMessage(content) {
    this.els.welcomeScreen.style.display = 'none';

    const div = document.createElement('div');
    div.className = 'sp-msg sp-msg-ai';
    const contentDiv = document.createElement('div');
    contentDiv.className = 'sp-msg-content';
    contentDiv.innerHTML = this.parseMarkdown(content);
    div.appendChild(contentDiv);
    this.els.chatMessages.appendChild(div);

    this.renderMermaid(div);
    this.addMsgActions(div, content);
    this.addTokenInfo(div, this.lastTokenUsage);
    this.smartScrollToBottom();
  }

  // ── Live agent bubble ────────────────────────────────────────
  // One bubble per streamed LLM call. It shows the model's reasoning and
  // answer as they arrive. If the call ends in a tool call the bubble is
  // dropped (its text is persisted as a reasoning entry by the agent UI);
  // if it ends in a final answer, _finalizeAgentLive turns it into the
  // normal answer bubble.

  // All of these take the runtime (rt) of the turn that is streaming. The
  // text/reasoning are kept on rt even while that session is OFF screen, so
  // switching back to the tab can redraw the bubble at once (see
  // _syncRuntimeUI({ reattach })) instead of waiting for the next delta.

  _agentLiveEl(rt) {
    if (!rt || !this._isRuntimeLive(rt)) return null;
    let live = rt.agentLive;
    if (live && !live.div.isConnected) live = null; // session re-rendered under us
    if (!live) {
      this.els.welcomeScreen.style.display = 'none';
      const div = document.createElement('div');
      div.className = 'sp-msg sp-msg-ai';
      const reasoningEl = document.createElement('details');
      reasoningEl.className = 'snn-reasoning-details';
      reasoningEl.open = true;
      reasoningEl.hidden = true;
      reasoningEl.innerHTML = '<summary class="snn-reasoning-summary"><span class="snn-reasoning-label">Thinking...</span></summary><div class="snn-reasoning-content"></div>';
      const contentDiv = document.createElement('div');
      contentDiv.className = 'sp-msg-content';
      div.append(reasoningEl, contentDiv);
      this.els.chatMessages.appendChild(div);
      live = rt.agentLive = { div, reasoningEl, contentDiv, text: rt.liveText || '', reasoning: rt.liveReasoning || '', frame: 0 };
    }
    return live;
  }

  /** Repaint the live bubble at most once per frame — deltas arrive far faster. */
  _paintAgentLive(rt) {
    const live = rt?.agentLive;
    if (!live || live.frame) return;
    live.frame = requestAnimationFrame(() => {
      live.frame = 0;
      if (live.reasoning) {
        live.reasoningEl.hidden = false;
        const box = live.reasoningEl.querySelector('.snn-reasoning-content');
        box.textContent = live.reasoning;
        box.scrollTop = box.scrollHeight;
      }
      if (live.text) {
        live.contentDiv.innerHTML = this.parseMarkdown(live.text) + '<span class="sp-cursor">|</span>';
      }
      this.smartScrollToBottom();
    });
  }

  _onAgentStreamText(text, rt) {
    rt.streamPartial = text;
    rt.liveText = text;
    // Whitespace-only text often precedes a tool call — not worth a bubble.
    if (!rt.agentLive && !text.trim()) return;
    const live = this._agentLiveEl(rt);
    if (!live) return;
    live.text = text;
    this._paintAgentLive(rt);
  }

  _onAgentStreamReasoning(reasoning, rt) {
    rt.liveReasoning = reasoning;
    const live = this._agentLiveEl(rt);
    if (!live) return;
    live.reasoning = reasoning;
    this._paintAgentLive(rt);
  }

  _onAgentStreamEnd({ hasToolCalls }, rt) {
    if (hasToolCalls) {
      rt.streamPartial = '';
      this._discardAgentLive(rt);
    }
  }

  _discardAgentLive(rt) {
    if (!rt) return;
    rt.liveText = '';
    rt.liveReasoning = '';
    const live = rt.agentLive;
    rt.agentLive = null;
    if (!live) return;
    if (live.frame) cancelAnimationFrame(live.frame);
    live.div.remove();
  }

  /**
   * The reasoning box stays with the answer, collapsed. It is saved with
   * the message too (see sendMessage), so a reload shows the same thing.
   */
  _collapseLiveReasoning(live) {
    if (live.reasoningEl.hidden) { live.reasoningEl.remove(); return; }
    live.reasoningEl.querySelector('.snn-reasoning-content').textContent = live.reasoning;
    live.reasoningEl.open = false;
  }

  /** Collapsed "Thinking" box for a restored answer. */
  _reasoningDetailsEl(text) {
    const el = document.createElement('details');
    el.className = 'snn-reasoning-details';
    el.innerHTML = '<summary class="snn-reasoning-summary"><span class="snn-reasoning-label">Thinking...</span></summary><div class="snn-reasoning-content"></div>';
    el.querySelector('.snn-reasoning-content').textContent = text;
    return el;
  }

  /** Turn the live bubble into the finished answer. */
  _finalizeAgentLive(content, rt) {
    rt.streamPartial = '';
    rt.liveText = '';
    rt.liveReasoning = '';
    // The token line under the answer reads the panel's lastTokenUsage; the
    // run kept its own (other tabs may have been running at the same time).
    this.lastTokenUsage = rt.lastTokenUsage;
    const live = rt.agentLive;
    rt.agentLive = null;
    if (!live || !live.div.isConnected) {
      if (live?.frame) cancelAnimationFrame(live.frame);
      this.renderFinalMessage(content);
      return;
    }
    if (live.frame) cancelAnimationFrame(live.frame);
    this._collapseLiveReasoning(live);
    live.contentDiv.innerHTML = this.parseMarkdown(content);
    this.renderMermaid(live.div);
    this.addMsgActions(live.div, content);
    this.addTokenInfo(live.div, this.lastTokenUsage);
    this.smartScrollToBottom();
  }

  // ── Context Chip rendering ─────────────────────────────────────
  // Renders a small chip right before the user's message bubble
  // showing what context (page or selection) was attached.
  renderContextChip(ctx) {
    const chip = document.createElement('div');
    chip.className = 'sp-msg-context';

    let icon, label, detail;
    if (ctx.type === 'selection') {
      icon = '📝';
      label = 'Selected text';
      detail = ctx.summary || ctx.detail?.substring(0, 60) || '';
    } else {
      icon = '📄';
      label = 'Page context';
      detail = ctx.title || ctx.summary || '';
      if (ctx.wordCount) detail += ' · ' + ctx.wordCount.toLocaleString() + ' words';
    }

    chip.innerHTML = `
      <span class="sp-msg-context-icon">${icon}</span>
      <span class="sp-msg-context-label">${label}</span>
      <span class="sp-msg-context-detail">${this.escapeHtml(detail)}</span>
    `;
    chip.title = ctx.type === 'selection'
      ? 'Selected: ' + (ctx.detail || '')
      : 'Page: ' + (ctx.title || '') + ' (' + (ctx.wordCount || 0) + ' words)';

    this.els.chatMessages.appendChild(chip);
  }

  addLoadingMsg() {
    this.loadingDiv = document.createElement('div');
    this.loadingDiv.className = 'sp-msg sp-msg-ai loading';
    this.loadingDiv.textContent = 'Thinking...';
    this.els.chatMessages.appendChild(this.loadingDiv);
    this.smartScrollToBottom();
  }

  removeLoadingMsg() {
    if (this.loadingDiv) { this.loadingDiv.remove(); this.loadingDiv = null; }
  }

  /**
   * Auto-scroll to bottom ONLY if the user is already near the bottom.
   * If the user scrolled up to read earlier messages, don't yank them back.
   * @param {number} threshold - px from bottom to consider "at bottom" (default 80)
   */
  smartScrollToBottom(threshold = 80) {
    const el = this.els.chatMessages;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom <= threshold) {
      el.scrollTop = el.scrollHeight;
    }
  }

  addMsgActions(msgDiv, content) {
    // Check if a meta row already exists (e.g. created by addTokenInfo first)
    let meta = msgDiv.querySelector('.sp-msg-meta');
    if (!meta) {
      meta = document.createElement('div');
      meta.className = 'sp-msg-meta';
      msgDiv.appendChild(meta);
    }

    // Remove any stale actions div
    const oldActions = meta.querySelector('.sp-msg-actions');
    if (oldActions) oldActions.remove();

    const actions = document.createElement('div');
    actions.className = 'sp-msg-actions';
    actions.innerHTML = `
      <button class="sp-msg-action copy" title="Copy">Copy</button>
      <button class="sp-msg-action speak" title="Read aloud">▶ Read</button>
      <button class="sp-msg-action tts-gen" title="Generate an audio file with an OpenRouter speech model">🎧 Audio</button>
      <button class="sp-msg-action regenerate" title="Regenerate response"><i class="fa-solid fa-arrows-rotate"></i></button>
    `;

    actions.querySelector('.copy').addEventListener('click', () => {
      navigator.clipboard.writeText(content);
      this.showToast('Copied!', 'success');
    });

    actions.querySelector('.regenerate').addEventListener('click', () => {
      this.regenerateLastAnswer();
    });

    const ttsBtn = actions.querySelector('.tts-gen');
    ttsBtn.addEventListener('click', () => this._ttsGenerate(msgDiv, content, ttsBtn));

    const speakBtn = actions.querySelector('.speak');

    speakBtn.addEventListener('click', () => {
      // If already speaking THIS message → stop
      if (this._ttsSpeakingMsgEl === msgDiv) {
        this._stopTTS();
        return;
      }
      // If speaking a different message → cancel it first
      if (this._ttsSpeakingMsgEl) {
        this._stopTTS();
      }

      // ── Start speaking from beginning ──
      const cleanText = this._stripMarkdownForTTS(content);
      if (!cleanText.trim()) {
        this.showToast('Nothing to read.', 'warning');
        return;
      }

      this._ttsSpeak(cleanText, msgDiv, speakBtn);
    });

    // Insert actions at the beginning (left side)
    meta.insertBefore(actions, meta.firstChild);

    // Regenerate only ever makes sense on the most recent answer — an
    // earlier answer is no longer "the last turn" the user can redo.
    this._updateRegenerateButtonVisibility();
  }

  /** Show the regenerate button only on the last AI message in the chat. */
  _updateRegenerateButtonVisibility() {
    const aiMsgs = this.els.chatMessages.querySelectorAll('.sp-msg-ai');
    aiMsgs.forEach((el, idx) => {
      const btn = el.querySelector('.sp-msg-action.regenerate');
      if (!btn) return;
      btn.style.display = (idx === aiMsgs.length - 1) ? '' : 'none';
    });
  }

  /**
   * Regenerate the last AI answer: drop it (and any trailing action-group
   * entries) from history/DOM, then re-run the send flow for the last user
   * turn without re-appending a duplicate user bubble/history entry.
   */
  async regenerateLastAnswer() {
    if (this.isLoading || this._agentLoop?.isBusy) {
      this.showToast('Still working — wait for the current task to finish', 'warning');
      return;
    }

    const sendRef = this.sessionRef();
    const messages = sendRef.messages || [];
    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') { lastUserIdx = i; break; }
    }
    if (lastUserIdx === -1) {
      this.showToast('Nothing to regenerate', 'warning');
      return;
    }
    const userMsg = messages[lastUserIdx];

    // Drop everything after the last user turn (the previous answer, plus
    // any agent-action/reasoning entries that came with it).
    messages.length = lastUserIdx + 1;
    await this.saveChatHistory(sendRef);

    // Remove the corresponding DOM nodes (AI bubble, token info, action
    // groups) that followed the last user bubble.
    const userDivs = this.els.chatMessages.querySelectorAll('.sp-msg-user');
    const lastUserDiv = userDivs[userDivs.length - 1];
    if (lastUserDiv) {
      let node = lastUserDiv.nextElementSibling;
      while (node) {
        const next = node.nextElementSibling;
        node.remove();
        node = next;
      }
    }

    await this.sendMessage({
      content: userMsg.content,
      attachments: userMsg.attachments || [],
      contextSnapshot: userMsg.context || null,
      sendRef
    });
  }

  // ── TTS (Text-to-Speech) ──────────────────────────────────────

  /** Strip markdown/code from text so TTS reads clean prose. */
  _stripMarkdownForTTS(mdText) {
    if (!mdText) return '';
    // Remove mermaid/code blocks entirely (unreadable as speech)
    const noCode = mdText.replace(/```[\s\S]*?```/g, '')
      .replace(/`([^`]+)`/g, '$1'); // inline code: keep content, drop backticks
    // Parse remaining markdown to HTML, then extract textContent
    const temp = document.createElement('div');
    if (typeof marked !== 'undefined') {
      try { temp.innerHTML = marked.parse(noCode); } catch (e) { temp.textContent = noCode; }
    } else {
      temp.textContent = noCode;
    }
    // Collapse whitespace, trim
    return (temp.textContent || '').replace(/\s+/g, ' ').trim();
  }

  /** Preload available TTS voices (they load asynchronously in Chrome). */
  _loadVoicesAsync() {
    this._ttsVoices = speechSynthesis.getVoices();
    if (this._ttsVoices.length > 0) {
      D.log('TTS voices loaded (sync)', this._ttsVoices.length);
      return;
    }
    // Voices haven't populated yet — wait for the event
    speechSynthesis.addEventListener('voiceschanged', () => {
      this._ttsVoices = speechSynthesis.getVoices();
      D.log('TTS voices loaded (async)', this._ttsVoices.length);
    }, { once: true });
  }

  /** Detect language using Chrome's built-in CLD (Compact Language Detector). */
  _ttsDetectLanguage(text) {
    return new Promise((resolve) => {
      if (!chrome.i18n || !chrome.i18n.detectLanguage) {
        resolve('en'); // fallback for contexts where the API is unavailable
        return;
      }
      chrome.i18n.detectLanguage(text, (result) => {
        if (chrome.runtime.lastError || !result?.languages?.length) {
          resolve('en');
          return;
        }
        const top = result.languages[0].language; // e.g. 'en', 'tr', 'de'
        D.log('TTS lang detected', { lang: top, confidence: result.languages[0].percentage });
        resolve(top);
      });
    });
  }

  /** Find the best matching voice for a given language code (e.g. 'en' → 'en-US' voice). */
  _ttsFindVoice(langCode) {
    // Refresh cache in case voices loaded since last check
    if (this._ttsVoices.length === 0) {
      this._ttsVoices = speechSynthesis.getVoices();
    }
    const voices = this._ttsVoices;
    if (voices.length === 0) return null;

    // 1) Exact lang match (e.g. 'en-US' === 'en-US')
    let match = voices.find(v => v.lang === langCode);
    // 2) Prefix match (e.g. 'en' matches 'en-US', 'en-GB')
    if (!match) match = voices.find(v => v.lang.startsWith(langCode + '-'));
    // 3) Broader prefix match (e.g. 'zh' matches 'zh-CN')
    if (!match) match = voices.find(v => v.lang.startsWith(langCode));
    // 4) Prefer a local (premium) voice among same-language matches
    const sameLang = voices.filter(v => v.lang.startsWith(langCode));
    const premium = sameLang.find(v => v.localService);
    if (premium) match = premium;
    // 5) Any same-language voice
    if (!match && sameLang.length > 0) match = sameLang[0];

    D.log('TTS voice selected', { forLang: langCode, voice: match?.name, voiceLang: match?.lang });
    return match || null;
  }

  /** Core speak method: detect language, pick voice, start speaking, wire up UI state. */
  async _ttsSpeak(cleanText, msgDiv, speakBtn) {
    // Detect language (with settings override)
    const settings = await this.getSettings();
    let langCode;
    if (settings.ttsLanguage && settings.ttsLanguage !== 'auto') {
      langCode = settings.ttsLanguage;
    } else {
      // Only detect if we have enough text (CLD needs a few words)
      langCode = cleanText.length > 20
        ? await this._ttsDetectLanguage(cleanText)
        : 'en';
    }

    const voice = this._ttsFindVoice(langCode);

    const u = new SpeechSynthesisUtterance(cleanText);
    u.lang = langCode;
    if (voice) u.voice = voice;

    // ── Wire up UI state ──
    this._ttsSpeakingMsgEl = msgDiv;
    this._ttsActiveUtterance = u;
    msgDiv.classList.add('speaking');
    speakBtn.textContent = '⏹ Stop';
    speakBtn.classList.add('active-speak');

    u.onend = () => this._stopTTS();
    u.onerror = (e) => {
      D.warn('TTS utterance error', e.error);
      // 'interrupted' is normal when user clicks Stop — don't show toast
      if (e.error !== 'interrupted') {
        this.showToast('Speech error: ' + (e.error || 'unknown'), 'error');
      }
      this._stopTTS();
    };

    D.log('TTS speaking', { lang: langCode, voice: voice?.name, chars: cleanText.length });
    window.speechSynthesis.speak(u);
  }

  /** Stop all TTS and reset UI state. */
  _stopTTS() {
    window.speechSynthesis.cancel();
    if (this._ttsSpeakingMsgEl) {
      this._ttsSpeakingMsgEl.classList.remove('speaking');
      const btn = this._ttsSpeakingMsgEl.querySelector('.speak');
      if (btn) {
        btn.textContent = '▶ Read';
        btn.classList.remove('active-speak');
      }
      this._ttsSpeakingMsgEl = null;
    }
    this._ttsActiveUtterance = null;
  }

  // ── OpenRouter TTS (🎧 Audio button) ─────────────────────────────

  /**
   * Answer → (optional podcast-style rewrite by the chat model) → OpenRouter
   * speech model → inline player with a download link. Clicking the button
   * while it's working cancels; clicking it afterwards generates a new take.
   */
  async _ttsGenerate(msgDiv, content, btn) {
    if (btn._ttsAbort) { btn._ttsAbort.abort(); return; }

    const settings = await this.getSettings();
    const source = this._stripMarkdownForTTS(content);
    if (!source.trim()) { this.showToast('Nothing to turn into audio.', 'warning'); return; }

    const ctrl = new AbortController();
    btn._ttsAbort = ctrl;
    btn.classList.add('active-speak');
    btn.title = 'Click to cancel';
    const setLabel = (t) => { btn.textContent = t; };

    try {
      setLabel('⏳ Picking voice…');
      const { model, voice, fellBack } = await this._tts.resolve(settings);
      if (fellBack) {
        this.showToast(`Speech model "${this.escapeHtml(settings.ttsModel)}" is no longer available — using ${this.escapeHtml(model.name)} instead.`, 'warning');
      }

      let script = source;
      const mode = snnTtsMode(settings.ttsMode);
      if (mode.prompt) {
        setLabel(`✍️ Writing ${mode.label.toLowerCase()} script…`);
        script = await this._ttsWriteScript(source, settings, model.maxChars, ctrl.signal);
      }

      setLabel('🎧 Generating audio…');
      const { blob, ext } = await this._tts.synthesize(script, {
        apiKey: settings.openrouterKey,
        model, voice,
        speed: settings.ttsSpeed,
        style: settings.ttsStyle,
        signal: ctrl.signal
      });
      D.log('TTS generated', { model: model.id, voice, chars: script.length, bytes: blob.size });
      this._ttsShowPlayer(msgDiv, blob, ext, `${model.name}${voice ? ' · ' + voice : ''}`, script, mode.label);
    } catch (err) {
      if (err.name !== 'AbortError') {
        D.warn('TTS generate failed', err);
        this.showToast(`Audio failed: ${this.escapeHtml(err.message || 'unknown error')}`, 'error');
      }
    } finally {
      btn._ttsAbort = null;
      btn.classList.remove('active-speak');
      btn.title = 'Generate an audio file with an OpenRouter speech model';
      setLabel('🎧 Audio');
    }
  }

  /**
   * Rewrite the answer into a spoken script with the user's chat model and
   * TTS system prompt. Falls back to the plain text if the model returns
   * nothing usable (e.g. a reasoning model that spent its budget thinking).
   */
  async _ttsWriteScript(text, settings, maxChars, signal) {
    const apiKey = this._getEffectiveApiKey(settings);
    if (!apiKey && !settings.localLlmEnabled) throw new Error('OpenRouter API key not set. Add it in Settings.');
    this._lastProviderIsLocalLlm = !!settings.localLlmEnabled;
    const mode = snnTtsMode(settings.ttsMode);
    const system = (settings.ttsPrompts?.[mode.id] || mode.prompt || SNN_TTS_DEFAULT_PROMPT).replace(/\{maxChars\}/g, String(maxChars));
    const res = await this._fetchOpenRouter(apiKey, {
      model: await this._getEffectiveModel(),
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: text }
      ],
      // No max_tokens: scripts can be as long as they need to be —
      // synthesize() splits long text across requests — and a cap is what
      // left reasoning models with an empty reply after thinking.
      // Rewriting prose needs no deep thinking; keep reasoning models from
      // burning the budget before they write the script. Ignored by
      // models without reasoning.
      ...(settings.localLlmEnabled ? {} : { reasoning: { effort: 'low' } }),
      stream: false
    }, signal, false, settings);
    const data = await res.json();
    const choice = data?.choices?.[0];
    const out = this._ttsCleanScript(choice?.message?.content || '');
    D.log('TTS script rewrite', { mode: mode.id, model: data?.model, finish: choice?.finish_reason, inChars: text.length, outChars: out.length });
    if (!out) {
      // Never fall back silently — the user would hear the original answer
      // and reasonably conclude the mode did nothing.
      this.showToast(`The chat model returned no script (${this.escapeHtml(choice?.finish_reason || 'empty reply')}) — reading the answer as-is.`, 'warning');
      return text;
    }
    return out;
  }

  /**
   * Markdown → plain speech text, minus the wrapper chatter models add
   * around a script ("Here's your script:", "**Intro:**", "---", quotes),
   * which a TTS voice would otherwise read out loud.
   */
  _ttsCleanScript(raw) {
    let t = String(raw || '')
      .replace(/^\s*[-*_]{3,}\s*$/gm, '')                       // horizontal rules
      .replace(/^\s*\(?(sure|okay|ok|got it|here('|’)?s|here is)[^\n]{0,80}(script|version|take)[^\n]*\n/i, '') // preface line
      .replace(/^\s*(\*\*|__)?\s*\[?(intro|outro|opening|closing|host|narrator|segment \d+|conclusion|wrap[- ]?up)\]?\s*:?\s*(\*\*|__)?\s*:?\s*$/gim, '') // label-only lines
      .replace(/^\s*(\*\*|__)?(intro|outro|host|narrator)(\*\*|__)?\s*:\s*/gim, '')  // "Host: " prefixes
      .replace(/^\s*#+\s.*$/gm, '');                             // markdown titles
    t = this._stripMarkdownForTTS(t);
    return t.replace(/^["“]+|["”]+$/g, '').trim();
  }

  /** Put (or replace) the audio player + download link under a message. */
  _ttsShowPlayer(msgDiv, blob, ext, label, script = '', modeLabel = '') {
    const old = msgDiv.querySelector('.sp-tts-player');
    if (old) {
      URL.revokeObjectURL(old.dataset.url);
      old.remove();
    }
    const url = URL.createObjectURL(blob);
    const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
    const wrap = document.createElement('div');
    wrap.className = 'sp-tts-player';
    wrap.dataset.url = url;
    wrap.innerHTML = `
      <audio controls preload="auto"></audio>
      <div class="sp-tts-player-meta">
        <span>${this.escapeHtml(label)}</span>
        <a download="snn-audio-${stamp}.${ext}">⬇ Download .${ext}</a>
      </div>
      ${script ? `<details class="sp-tts-script">
        <summary>Spoken script · ${this.escapeHtml(modeLabel)} · ${script.length.toLocaleString()} chars</summary>
        <div>${this.escapeHtml(script)}</div>
      </details>` : ''}`;
    const audio = wrap.querySelector('audio');
    audio.src = url;
    wrap.querySelector('a').href = url;
    msgDiv.insertBefore(wrap, msgDiv.querySelector('.sp-msg-meta'));
    audio.play().catch(() => { /* autoplay may be blocked; controls remain */ });
    this.smartScrollToBottom();
  }

  /** Wire the TTS settings tab: model/voice pickers, prompt reset, preview. */
  _bindTtsSettings(s) {
    const root = this.els.settingsBody;
    const modelSel = root.querySelector('#s-tts-model');
    const voiceSel = root.querySelector('#s-tts-voice');
    const hint = root.querySelector('#s-tts-model-hint');
    const status = root.querySelector('#s-tts-status');
    const modeSel = root.querySelector('#s-tts-mode');
    const promptField = root.querySelector('#s-tts-prompt-field');
    let models = [];
    let wantedVoice = s.ttsVoice;

    const dropdown = root.querySelector('#s-tts-model-dropdown');

    // The input holds a model id, or "auto". Anything typed that isn't in
    // the catalog resolves to Auto at generation time, same as a retired id.
    const current = () => {
      const v = modelSel.value.trim();
      if (!v || v === SNN_TTS_AUTO) return this._tts.pickAutoModel(models);
      return models.find(m => m.id === v) || null;
    };

    const badgesFor = (m) => {
      const n = m.voices.length;
      return [
        m.free ? '<span class="sp-model-badge tts-free">Free</span>' : '',
        `<span class="sp-model-badge vision">${n ? `${n} voice${n === 1 ? '' : 's'}` : 'Default voice'}</span>`,
        m.limitKnown ? `<span class="sp-model-badge ctx">${Math.round(m.maxChars / 1000)}K chars</span>` : '',
        this._tts.isPcmOnly(m.id) ? '<span class="sp-model-badge ctx">WAV</span>' : '',
        m.free ? '' : `<span class="sp-model-badge price">${this.escapeHtml(this._tts.priceLabel(m))}</span>`
      ].filter(Boolean).join('');
    };

    const renderDropdown = (filterText) => {
      if (!models.length) {
        dropdown.innerHTML = '<div class="sp-model-option muted">Loading speech models…</div>';
        return;
      }
      const q = filterText === SNN_TTS_AUTO ? '' : filterText;
      const ranked = this._filterModelsByQuery(models, q);
      // Browsing: free first, then cheapest per character, then by name.
      const list = ranked || [...models].sort((a, b) =>
        (b.free - a.free) ||
        ((a.pricedPerToken ? 1 : 0) - (b.pricedPerToken ? 1 : 0)) ||
        (a.pricePerChar - b.pricePerChar) ||
        a.name.localeCompare(b.name));
      const auto = this._tts.pickAutoModel(models);
      const autoRow = !q ? `<button type="button" class="sp-model-option" data-id="${SNN_TTS_AUTO}">
          <div class="sp-model-option-main">
            <span class="sp-model-option-name">Auto (best free model)</span>
            <span class="sp-model-option-id">currently → ${this.escapeHtml(auto?.id || 'none')}</span>
          </div>
          <div class="sp-model-option-badges"><span class="sp-model-badge tts-free">Recommended</span></div>
        </button>` : '';
      if (!list.length && !autoRow) {
        dropdown.innerHTML = '<div class="sp-model-option muted">No speech models match.</div>';
        return;
      }
      dropdown.innerHTML = autoRow + list.map(m => `
        <button type="button" class="sp-model-option" data-id="${this.escapeHtml(m.id)}">
          <div class="sp-model-option-main">
            <span class="sp-model-option-name">${this.escapeHtml(m.name)}</span>
            <span class="sp-model-option-id">${this.escapeHtml(m.id)}</span>
          </div>
          <div class="sp-model-option-badges">${badgesFor(m)}</div>
        </button>`).join('');
      dropdown.querySelectorAll('.sp-model-option[data-id]').forEach(btn => {
        btn.addEventListener('mousedown', (e) => {
          e.preventDefault();
          wantedVoice = voiceSel.value;
          modelSel.value = btn.dataset.id;
          dropdown.style.display = 'none';
          fillVoices();
        });
      });
    };

    const fillVoices = () => {
      const m = current();
      const voices = m?.voices || [];
      // Models without a voice list still get the row (and its Preview
      // button) — the select just shows the provider's default voice.
      voiceSel.disabled = !voices.length;
      voiceSel.innerHTML = voices.length
        ? voices.map(v =>
          `<option value="${this.escapeHtml(v)}" ${v === wantedVoice ? 'selected' : ''}>${this.escapeHtml(v)}</option>`
        ).join('')
        : '<option value="">Default voice</option>';
      if (!m) {
        hint.style.display = 'none';
        return;
      }
      const isAuto = !models.some(x => x.id === modelSel.value.trim());
      hint.style.display = '';
      hint.innerHTML = `
        <div><strong>${isAuto ? 'Auto → ' : ''}${this.escapeHtml(m.name)}</strong></div>
        <div class="sp-model-option-badges" style="margin:6px 0">${badgesFor(m)}</div>
        ${m.description ? `<small>${this.escapeHtml(m.description)}</small>` : ''}`;
    };

    const load = async (force) => {
      renderDropdown('');
      try {
        models = await this._tts.getModels({ force });
      } catch (e) {
        hint.style.display = '';
        hint.textContent = `Could not load speech models: ${e.message}`;
        return;
      }
      const saved = modelSel.value.trim() || SNN_TTS_AUTO;
      if (saved !== SNN_TTS_AUTO && !models.some(m => m.id === saved)) {
        status.textContent = `Saved model "${saved}" is no longer available — switched to Auto.`;
        modelSel.value = SNN_TTS_AUTO;
      }
      if (dropdown.style.display !== 'none') renderDropdown(modelSel.value.trim());
      fillVoices();
    };

    modelSel.addEventListener('focus', () => {
      renderDropdown(modelSel.value.trim());
      dropdown.style.display = 'block';
      modelSel.select();
    });
    modelSel.addEventListener('input', () => {
      renderDropdown(modelSel.value.trim());
      dropdown.style.display = 'block';
    });
    modelSel.addEventListener('blur', () => {
      setTimeout(() => {
        dropdown.style.display = 'none';
        if (!modelSel.value.trim()) modelSel.value = SNN_TTS_AUTO;
        fillVoices();
      }, 180);
    });
    modelSel.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' || e.key === 'Enter') {
        dropdown.style.display = 'none';
        fillVoices();
      }
    });
    voiceSel.addEventListener('change', () => { wantedVoice = voiceSel.value; });
    root.querySelector('#s-tts-refresh').addEventListener('click', () => load(true));
    // One editable prompt per mode. Edits are kept in a draft map while
    // switching modes and written out by saveSettings(); only prompts that
    // differ from the built-in default are stored, so improved defaults
    // still reach users who never customized them.
    const promptEl = root.querySelector('#s-tts-prompt');
    const modeDesc = root.querySelector('#s-tts-mode-desc');
    const resetBtn = root.querySelector('#s-tts-prompt-reset');
    this._ttsPromptDrafts = { ...(s.ttsPrompts || {}) };
    let shownMode = modeSel.value;
    const stash = () => {
      const def = snnTtsMode(shownMode);
      if (!def.prompt) return;
      const v = promptEl.value.trim();
      if (v && v !== def.prompt.trim()) this._ttsPromptDrafts[def.id] = v;
      else delete this._ttsPromptDrafts[def.id];
    };
    const showMode = () => {
      const def = snnTtsMode(modeSel.value);
      shownMode = def.id;
      modeDesc.textContent = def.desc;
      promptField.style.display = def.prompt ? '' : 'none';
      if (def.prompt) promptEl.value = this._ttsPromptDrafts[def.id] || def.prompt;
      resetBtn.textContent = this._ttsPromptDrafts[def.id] ? 'Reset to default (customized)' : 'Reset to default';
    };
    modeSel.addEventListener('change', () => { stash(); showMode(); });
    promptEl.addEventListener('input', () => { stash(); resetBtn.textContent = this._ttsPromptDrafts[shownMode] ? 'Reset to default (customized)' : 'Reset to default'; });
    resetBtn.addEventListener('click', () => {
      delete this._ttsPromptDrafts[shownMode];
      showMode();
    });
    showMode();

    const previewBtn = root.querySelector('#s-tts-preview');
    previewBtn.addEventListener('click', async () => {
      const m = current();
      if (!m) { status.textContent = 'No speech model available yet.'; return; }
      previewBtn.disabled = true;
      status.textContent = `Generating a sample with ${m.name}…`;
      try {
        const { blob } = await this._tts.synthesize('Hi! This is how I sound. I can turn any answer into audio for you.', {
          apiKey: root.querySelector('#s-openrouter-key')?.value.trim(),
          model: m,
          voice: voiceSel.value,
          speed: parseFloat(root.querySelector('#s-tts-speed').value) || 1,
          style: root.querySelector('#s-tts-style').value
        });
        if (this._ttsPreviewAudio) {
          this._ttsPreviewAudio.pause();
          URL.revokeObjectURL(this._ttsPreviewAudio.src);
        }
        this._ttsPreviewAudio = new Audio(URL.createObjectURL(blob));
        await this._ttsPreviewAudio.play();
        status.textContent = '';
      } catch (e) {
        status.textContent = `Preview failed: ${e.message}`;
      } finally {
        previewBtn.disabled = false;
      }
    });

    load(false);
  }

  /**
   * Cost the provider actually charged for one call, when it says so.
   *
   * OpenRouter reports `usage.cost` in credits. It is the only figure that
   * accounts for cache-read discounts: two calls of near-identical token counts
   * can differ 4x on a cache hit, which per-token math cannot see. Returns null
   * for providers that omit it (local LLMs), leaving the flat estimate in play.
   */
  _reportedCost(usage) {
    const c = usage?.cost;
    return typeof c === 'number' && Number.isFinite(c) && c >= 0 ? c : null;
  }

  /**
   * Cost of one call: the provider's own number when available, otherwise a
   * per-token estimate from the model's list pricing. The estimate ignores
   * cache discounts and so overstates cached calls — it is a fallback only.
   */
  _calcMessageCost(tokenUsage) {
    const reported = this._reportedCost(tokenUsage);
    if (reported !== null) return reported;
    const p = this._selectedModelInfo?.pricing;
    if (!p || !tokenUsage) return null;
    const promptPrice = parseFloat(p.prompt);
    const completionPrice = parseFloat(p.completion);
    if (Number.isNaN(promptPrice) && Number.isNaN(completionPrice)) return null;
    const cost = (tokenUsage.prompt_tokens || 0) * promptPrice + (tokenUsage.completion_tokens || 0) * completionPrice;
    return isNaN(cost) ? null : cost;
  }

  _formatCost(cost) {
    if (cost === null || cost === undefined) return '';
    if (cost < 0.0001) return `$${cost.toFixed(6)}`;
    if (cost < 0.01) return `$${cost.toFixed(4)}`;
    if (cost < 1) return `$${cost.toFixed(3)}`;
    return `$${cost.toFixed(2)}`;
  }

  addTokenInfo(msgDiv, tokenUsage) {
    const total = (tokenUsage?.prompt_tokens || 0) + (tokenUsage?.completion_tokens || 0);
    if (total > 0) {
      // Find or create the shared meta row
      let meta = msgDiv.querySelector('.sp-msg-meta');
      if (!meta) {
        meta = document.createElement('div');
        meta.className = 'sp-msg-meta';
        msgDiv.appendChild(meta);
      }

      // Remove stale tokens div
      const oldInfo = meta.querySelector('.sp-msg-tokens');
      if (oldInfo) oldInfo.remove();

      const info = document.createElement('div');
      info.className = 'sp-msg-tokens';
      const cost = this._calcMessageCost(tokenUsage);
      let text = `${total.toLocaleString()} tokens`;
      let title = `Prompt: ${tokenUsage.prompt_tokens || 0}, Completion: ${tokenUsage.completion_tokens || 0}`;
      const hitRate = this._cacheHitRate(tokenUsage);
      if (hitRate !== null) {
        title += `\nCached: ${(tokenUsage.cached_tokens || 0).toLocaleString()} (${hitRate} of prompt)`;
        if (tokenUsage.cache_write_tokens) {
          title += `\nCache writes: ${tokenUsage.cache_write_tokens.toLocaleString()}`;
        }
      }
      if (cost !== null) {
        text += ` · ${this._formatCost(cost)}`;
        // Flag the fallback: a per-token estimate can't see cache discounts.
        const estimated = this._reportedCost(tokenUsage) === null;
        title += `\nCost: ${this._formatCost(cost)}${estimated ? ' (estimated)' : ''}`;
      }
      info.textContent = text;
      info.title = title;
      meta.appendChild(info); // goes to right (after actions)

      // Live updates during the turn already added part (or all) of this to
      // the totals — add only the remainder so the counter doesn't double up.
      this.totalTokensUsed += Math.max(0, total - this._liveCountedTokens);
      if (cost !== null) this.totalCost += Math.max(0, cost - this._liveCountedCost);
      if (this._liveCountedTokens === 0) {
        // No live tracking ran (e.g. restoring a saved session) — this message
        // is the best available reading of current context occupancy.
        this._contextTokens = total;
        this._lastCallUsage = {
          prompt: tokenUsage.prompt_tokens || 0,
          completion: tokenUsage.completion_tokens || 0,
          cached: tokenUsage.cached_tokens || 0,
          written: tokenUsage.cache_write_tokens || 0
        };
      }
      this._resetLiveUsage();
      this.updateTokenCounter();
    }
  }

  // ── Markdown (powered by marked.js — GFM: tables, task lists, strikethrough, links, images) ──
  parseMarkdown(text) {
    if (typeof marked !== 'undefined') {
      return marked.parse(text);
    }
    // Graceful fallback if library fails to load
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML.replace(/\n/g, '<br>');
  }

  // ── Mermaid Diagram Rendering ──────────────────────────────────

  /**
   * Load + initialize mermaid on first use, and only then.
   *
   * The bundle is 3.5MB — 68% of assets/lib — and used by a small minority of
   * messages, so it used to be a blocking parse on every panel open. It is a
   * classic script that assigns globalThis.mermaid (NOT an ES module), so
   * dynamic import() cannot load it; a script tag is the supported path. The
   * src is extension-local, so this satisfies MV3's script-src 'self'.
   *
   * The promise is cached, so concurrent callers share one in-flight load and
   * later callers resolve immediately. On failure the cache is cleared so a
   * subsequent diagram can retry rather than being permanently poisoned.
   */
  _loadMermaid() {
    if (this._mermaidPromise) return this._mermaidPromise;

    this._mermaidPromise = new Promise((resolve, reject) => {
      const t0 = performance.now();
      const script = document.createElement('script');
      script.src = '../assets/lib/mermaid.min.js';
      script.onload = () => {
        if (typeof mermaid === 'undefined') {
          reject(new Error('mermaid.min.js loaded but global is undefined'));
          return;
        }
        mermaid.initialize({
          startOnLoad: false,
          theme: 'base',
          securityLevel: 'strict',
          themeVariables: {
            primaryColor: '#0556c7',
            primaryTextColor: '#fff',
            lineColor: '#0556c7',
          }
        });
        D.log('Mermaid loaded on demand', { ms: Math.round(performance.now() - t0) });
        resolve(mermaid);
      };
      script.onerror = () => reject(new Error('Failed to load mermaid.min.js'));
      document.head.appendChild(script);
    });

    this._mermaidPromise.catch(() => { this._mermaidPromise = null; });
    return this._mermaidPromise;
  }

  async renderMermaid(container) {
    // Check for blocks BEFORE loading — this is the whole point of the lazy
    // path. A message with no diagram must not trigger the 3.5MB fetch.
    const blocks = container.querySelectorAll('pre.mermaid');
    if (blocks.length === 0) return;
    try {
      await this._loadMermaid();
      // mermaid.run() finds and renders all .mermaid elements
      await mermaid.run({ nodes: Array.from(blocks) });
      for (const pre of blocks) this._makeDiagramInteractive(pre);
    } catch (e) {
      D.warn('Mermaid render failed:', e.message);
    }
  }

  // ── Diagram pan / zoom ─────────────────────────────────────────
  // Mermaid v11 ships no pan/zoom of its own, and its SVG carries an intrinsic
  // width (typically 700-800px) that CSS then squashed into a ~330px panel —
  // legible on a desktop page, ~5px text here. So we drop the intrinsic size,
  // put the SVG in a fixed-height viewport, and drive it with a transform.

  _MERMAID_MIN_SCALE = 0.2;
  _MERMAID_MAX_SCALE = 8;
  // Below this, node text stops being readable in the panel. We would rather
  // open a wide diagram cropped-but-legible (the user can drag or hit Fit)
  // than shrink-to-fit into something nobody can read.
  _MERMAID_MIN_LEGIBLE = 0.85;

  _makeDiagramInteractive(pre) {
    if (pre.dataset.snnZoom) return;          // already enhanced
    const svg = pre.querySelector('svg');
    if (!svg) return;
    pre.dataset.snnZoom = '1';

    // The message bubble otherwise shrinks to hug its content (align-self:
    // flex-start), so a narrow diagram left the whole bubble narrow too.
    // Force it to take the full panel width so the diagram has room to fill.
    const msgDiv = pre.closest('.sp-msg-ai');
    if (msgDiv) msgDiv.classList.add('has-diagram');

    // Natural size: prefer the viewBox, which mermaid always emits and which
    // survives us stripping the width/height attributes below.
    const vb = (svg.getAttribute('viewBox') || '').split(/[\s,]+/).map(Number);
    const natW = vb.length === 4 && vb[2] > 0 ? vb[2] : svg.clientWidth || 800;
    const natH = vb.length === 4 && vb[3] > 0 ? vb[3] : svg.clientHeight || 600;

    // Hand sizing to us, not to mermaid's inline attributes / max-width rule.
    svg.removeAttribute('width');
    svg.removeAttribute('height');
    svg.style.width = natW + 'px';
    svg.style.height = natH + 'px';
    svg.style.maxWidth = 'none';
    svg.style.transformOrigin = '0 0';

    const wrap = document.createElement('div');
    wrap.className = 'sp-diagram';
    const viewport = document.createElement('div');
    viewport.className = 'sp-diagram-viewport';
    pre.parentNode.insertBefore(wrap, pre);
    viewport.appendChild(svg);
    wrap.appendChild(viewport);
    wrap.appendChild(this._buildDiagramControls());
    pre.remove();                              // the <pre> was only a mount point

    this._installDiagramPanZoom(wrap, viewport, svg, natW, natH);
  }

  _buildDiagramControls() {
    const bar = document.createElement('div');
    bar.className = 'sp-diagram-ctrls';
    const btns = [
      ['zoomout',  '−', 'Zoom out'],
      ['zoomin',   '+', 'Zoom in'],
      ['fit',      '⤢', 'Fit to width'],
      ['download', 'fa:fa-solid fa-angles-down', 'Download as PDF'],
      ['full',     '⛶', 'Expand'],
    ];
    for (const [act, glyph, title] of btns) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'sp-diagram-btn';
      b.dataset.act = act;
      b.title = title;
      if (glyph.startsWith('fa:')) {
        b.innerHTML = `<i class="${glyph.slice(3)}"></i>`;
      } else {
        b.textContent = glyph;
      }
      bar.appendChild(b);
    }
    return bar;
  }

  /**
   * Wire pan/zoom onto one diagram. Returns nothing; all state lives in the
   * closure so a fullscreen clone can run an independent instance.
   */
  _installDiagramPanZoom(wrap, viewport, svg, natW, natH) {
    const state = { k: 1, x: 0, y: 0 };
    const clamp = (v) => Math.min(this._MERMAID_MAX_SCALE, Math.max(this._MERMAID_MIN_SCALE, v));

    const apply = () => {
      svg.style.transform = `translate(${state.x}px, ${state.y}px) scale(${state.k})`;
      // Only advertise dragging when there is actually something off-screen.
      const pannable = natW * state.k > viewport.clientWidth + 1 ||
                       natH * state.k > viewport.clientHeight + 1;
      viewport.classList.toggle('is-pannable', pannable);
    };

    // Fits to the viewport's WIDTH only (matches the button's "Fit to
    // width" label) — a diagram narrower than the panel is scaled UP to
    // fill it rather than sitting small in the middle, which used to
    // happen because this capped at scale 1 (no upscaling).
    const fit = () => {
      const vw = viewport.clientWidth || natW;
      const vh = viewport.clientHeight || natH;
      state.k = clamp(vw / natW);
      state.x = 0;
      // Pin to the top so a tall diagram starts at its root; otherwise centre.
      state.y = Math.max(0, (vh - natH * state.k) / 2);
      apply();
    };

    // Opening view: fit-to-width, unless that would shrink a wide diagram's
    // text past legibility — then stay at the legibility floor, anchored
    // top-left, and let the user pan/zoom manually instead.
    const initial = () => {
      const vw = viewport.clientWidth || natW;
      const fitK = vw / natW;
      if (fitK < this._MERMAID_MIN_LEGIBLE) {
        state.k = this._MERMAID_MIN_LEGIBLE;
        state.x = 0;
        state.y = 0;
        apply();
        return;
      }
      fit();
    };

    // Zoom about the viewport centre so button-zoom keeps your place.
    const zoomBy = (factor) => {
      const cx = viewport.clientWidth / 2, cy = viewport.clientHeight / 2;
      const k2 = clamp(state.k * factor);
      const r = k2 / state.k;
      state.x = cx - (cx - state.x) * r;
      state.y = cy - (cy - state.y) * r;
      state.k = k2;
      apply();
    };

    wrap.querySelector('.sp-diagram-ctrls').addEventListener('click', (e) => {
      const act = e.target.closest('.sp-diagram-btn')?.dataset.act;
      if (!act) return;
      e.preventDefault();
      if (act === 'zoomin')   zoomBy(1.25);
      if (act === 'zoomout')  zoomBy(1 / 1.25);
      if (act === 'fit')      fit();
      if (act === 'download') this._downloadDiagramAsPdf(svg, natW, natH);
      if (act === 'full')     this._openDiagramFullscreen(svg, natW, natH);
    });

    // ── Wheel: ctrl/⌘ + wheel zooms, plain wheel scrolls the chat ──
    // Hijacking plain wheel would trap the page scroll every time the pointer
    // crossed a diagram, which is worse than making zoom explicit.
    viewport.addEventListener('wheel', (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const rect = viewport.getBoundingClientRect();
      const px = e.clientX - rect.left, py = e.clientY - rect.top;
      const k2 = clamp(state.k * (e.deltaY < 0 ? 1.12 : 1 / 1.12));
      const r = k2 / state.k;
      state.x = px - (px - state.x) * r;   // zoom toward the cursor
      state.y = py - (py - state.y) * r;
      state.k = k2;
      apply();
    }, { passive: false });

    // ── Drag to pan ──
    let drag = null;
    viewport.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      drag = { px: e.clientX, py: e.clientY, ox: state.x, oy: state.y };
      viewport.setPointerCapture(e.pointerId);
      viewport.classList.add('is-dragging');
    });
    viewport.addEventListener('pointermove', (e) => {
      if (!drag) return;
      state.x = drag.ox + (e.clientX - drag.px);
      state.y = drag.oy + (e.clientY - drag.py);
      apply();
    });
    const endDrag = (e) => {
      if (!drag) return;
      drag = null;
      try { viewport.releasePointerCapture(e.pointerId); } catch (_) {}
      viewport.classList.remove('is-dragging');
    };
    viewport.addEventListener('pointerup', endDrag);
    viewport.addEventListener('pointercancel', endDrag);
    viewport.addEventListener('dblclick', () => fit());

    // clientWidth is 0 until layout runs, so defer the first measurement.
    requestAnimationFrame(initial);
  }

  /**
   * Expand a diagram to a full-panel overlay. In a ~330px side panel this is
   * the only way some diagrams are genuinely readable, so it is the primary
   * affordance rather than a nicety. Works on a clone so the inline diagram
   * keeps its own independent pan/zoom state.
   */
  _openDiagramFullscreen(svg, natW, natH) {
    const overlay = document.createElement('div');
    overlay.className = 'sp-diagram-full';

    const wrap = document.createElement('div');
    wrap.className = 'sp-diagram sp-diagram-full-inner';
    const viewport = document.createElement('div');
    viewport.className = 'sp-diagram-viewport';

    const clone = svg.cloneNode(true);
    clone.style.transform = '';
    viewport.appendChild(clone);
    wrap.appendChild(viewport);

    const ctrls = this._buildDiagramControls();
    ctrls.querySelector('[data-act="full"]')?.remove();   // already expanded
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'sp-diagram-btn';
    close.title = 'Close';
    close.textContent = '✕';
    ctrls.appendChild(close);
    wrap.appendChild(ctrls);
    overlay.appendChild(wrap);
    document.body.appendChild(overlay);

    const dismiss = () => {
      overlay.remove();
      document.removeEventListener('keydown', onKey);
    };
    const onKey = (e) => { if (e.key === 'Escape') dismiss(); };
    document.addEventListener('keydown', onKey);
    close.addEventListener('click', dismiss);
    overlay.addEventListener('pointerdown', (e) => { if (e.target === overlay) dismiss(); });

    this._installDiagramPanZoom(wrap, viewport, clone, natW, natH);
  }

  /**
   * Export a diagram as a one-page PDF. No PDF library is bundled, so this
   * rasterizes the SVG to a JPEG on a canvas and wraps those JPEG bytes
   * directly in a hand-built single-image PDF (DCTDecode needs no
   * re-encoding) — small and dependency-free.
   */
  async _downloadDiagramAsPdf(svg, natW, natH) {
    try {
      const scale = 2; // render at 2x for crisp text in the exported page
      const jpegBytes = await this._rasterizeSvgToJpeg(svg, natW, natH, scale);
      const pdfParts = this._buildSinglePageImagePdf(jpegBytes, natW * scale, natH * scale);
      const blob = new Blob(pdfParts, { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `diagram-${Date.now()}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (e) {
      D.warn('Diagram PDF export failed:', e.message);
      this.showToast('Could not export diagram as PDF', 'error');
    }
  }

  /** Rasterize an SVG element to JPEG bytes via an offscreen canvas. */
  async _rasterizeSvgToJpeg(svg, natW, natH, scale = 2) {
    const clone = svg.cloneNode(true);
    clone.removeAttribute('style');
    clone.setAttribute('width', natW);
    clone.setAttribute('height', natH);
    if (!clone.getAttribute('viewBox')) clone.setAttribute('viewBox', `0 0 ${natW} ${natH}`);
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');

    const svgStr = new XMLSerializer().serializeToString(clone);
    const svgUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgStr);

    const img = await new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error('SVG rasterization failed'));
      im.src = svgUrl;
    });

    const canvas = document.createElement('canvas');
    canvas.width = Math.round(natW * scale);
    canvas.height = Math.round(natH * scale);
    const ctx = canvas.getContext('2d');
    // Diagrams render on a transparent background — bake in white so the
    // exported page looks right regardless of the panel's light/dark theme.
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    const blob = await new Promise((resolve, reject) =>
      canvas.toBlob((b) => b ? resolve(b) : reject(new Error('canvas.toBlob failed')), 'image/jpeg', 0.92));
    return new Uint8Array(await blob.arrayBuffer());
  }

  /**
   * Minimal single-page PDF wrapping one JPEG image. JPEG bytes can be
   * embedded in a PDF stream as-is (Filter /DCTDecode), so no PDF library
   * or re-encoding is needed. Page size matches the image at 96dpi
   * (px * 0.75 = pt).
   */
  _buildSinglePageImagePdf(jpegBytes, pxW, pxH) {
    const ptW = Math.round(pxW * 0.75);
    const ptH = Math.round(pxH * 0.75);
    const enc = new TextEncoder();
    const parts = [];
    const offsets = [0];
    let pos = 0;
    const push = (data) => {
      const bytes = typeof data === 'string' ? enc.encode(data) : data;
      parts.push(bytes);
      pos += bytes.length;
    };

    push('%PDF-1.4\n');

    offsets[1] = pos;
    push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

    offsets[2] = pos;
    push('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n');

    offsets[3] = pos;
    push(`3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${ptW} ${ptH}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>\nendobj\n`);

    offsets[4] = pos;
    push(`4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${pxW} /Height ${pxH} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`);
    push(jpegBytes);
    push('\nendstream\nendobj\n');

    const contentStream = `q ${ptW} 0 0 ${ptH} 0 0 cm /Im0 Do Q`;
    offsets[5] = pos;
    push(`5 0 obj\n<< /Length ${contentStream.length} >>\nstream\n${contentStream}\nendstream\nendobj\n`);

    const xrefStart = pos;
    let xref = 'xref\n0 6\n0000000000 65535 f \n';
    for (let i = 1; i <= 5; i++) {
      xref += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
    }
    push(xref);
    push(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`);

    return parts;
  }

  escapeHtml(s) {
    const div = document.createElement('div');
    div.textContent = s;
    return div.innerHTML;
  }

  // ── Token Counter ──────────────────────────────────────────────
  updateTokenCounter() {
    if (this.totalTokensUsed > 0) {
      this.els.tokenCounter.style.display = 'flex';
      let text = `${this.totalTokensUsed.toLocaleString()} tokens`;
      if (this.totalCost > 0) {
        text += ` · ${this._formatCost(this.totalCost)}`;
      }
      if (this.els.tokenCounterText) this.els.tokenCounterText.textContent = text;
    } else {
      this.els.tokenCounter.style.display = 'none';
      this._contextTokens = 0;   // counter cleared → session reset
      this._lastCallUsage = null;
    }
    this.updateContextRing();
  }

  /** Context window size of the selected model, or null when unknown. */
  _modelContextLimit() {
    const m = this._selectedModelInfo;
    if (!m) return null;
    const ctx = m.top_provider?.context_length || m.context_length || m.endpoints?.[0]?.context_length;
    return ctx > 0 ? ctx : null;
  }

  /**
   * Paint the little ring next to the token counter: how much of the model's
   * context window this conversation currently occupies.
   */
  updateContextRing() {
    const ring = this.els.contextRing;
    const fill = this.els.contextRingFill;
    if (!ring || !fill) return;

    const limit = this._modelContextLimit();
    const used = this._contextTokens || 0;
    if (!limit || used <= 0) {
      ring.classList.remove('is-active');
      return;
    }

    const pct = Math.min(1, used / limit);
    const CIRCUMFERENCE = 2 * Math.PI * 9;
    fill.style.strokeDashoffset = String(CIRCUMFERENCE * (1 - pct));

    ring.classList.add('is-active');
    ring.classList.toggle('is-warn', pct >= 0.7 && pct < 0.9);
    ring.classList.toggle('is-danger', pct >= 0.9);

    const pctText = pct >= 0.995 ? '100' : (pct * 100).toFixed(pct < 0.1 ? 1 : 0);
    const remaining = Math.max(0, limit - used);
    if (this.els.contextRingTip) {
      this._renderContextTip(pctText, used, limit, remaining);
    }
    // Screen readers get the one-line summary, not the whole breakdown.
    ring.setAttribute('aria-label', `Context window ${pctText}% used, ${remaining.toLocaleString()} tokens left`);
  }

  /**
   * Fill the ring tooltip: what the window holds, what the last call cost in
   * tokens, and the session running total.
   *
   * The context figures are the last *response's* reading, so anything typed
   * since (the pending message, fresh attachments) is not in them yet - hence
   * the "as of last call" note. Cached tokens are shown under the call, not the
   * context: a cache hit means the provider skipped recomputing that prefix, it
   * still occupies the window in full, so it never buys back headroom.
   */
  _renderContextTip(pctText, used, limit, remaining) {
    const n = (v) => v.toLocaleString();
    const group = (label, note, rows) => {
      const lines = rows.filter(Boolean).map((r) => `<div class="sp-ctx-tip-row">${r}</div>`).join('');
      if (!lines) return '';
      const noteEl = note ? ` <span class="sp-ctx-tip-note">${note}</span>` : '';
      return `<div class="sp-ctx-tip-group"><div class="sp-ctx-tip-label">${label}${noteEl}</div>${lines}</div>`;
    };

    const call = this._lastCallUsage;
    let cachedRow = '';
    if (call && call.prompt > 0 && call.cached > 0) {
      const share = Math.round((100 * call.cached) / call.prompt);
      cachedRow = `Cached ${n(call.cached)} <span class="sp-ctx-tip-note">(${share}% of prompt)</span>`;
    }

    let sessionRow = `${n(this.totalTokensUsed)} tokens`;
    if (this.totalCost > 0) sessionRow += ` · ${this._formatCost(this.totalCost)}`;

    this.els.contextRingTip.innerHTML =
      group('Context', 'as of last call', [
        `${pctText}% used · ${n(used)} / ${n(limit)}`,
        `${n(remaining)} left`
      ]) +
      (call ? group('Last call', '', [
        `Prompt ${n(call.prompt)} · Output ${n(call.completion)}`,
        cachedRow,
        call.written > 0 ? `Cache writes ${n(call.written)}` : ''
      ]) : '') +
      group('Session', '', [sessionRow]);
  }

  /**
   * Fold one LLM response's usage into the running totals immediately.
   *
   * The counter used to move only when a message finished rendering, so a long
   * agentic turn (many LLM calls, tool after tool) sat frozen at the previous
   * number until everything was done. Each call reports here instead, and
   * addTokenInfo later subtracts whatever was already counted for the turn.
   */
  _recordLiveUsage(usage) {
    if (!usage) return;
    const prompt = usage.prompt_tokens || 0;
    const completion = usage.completion_tokens || 0;
    const total = prompt + completion;
    if (total <= 0) return;

    const cost = this._calcMessageCost({
      prompt_tokens: prompt,
      completion_tokens: completion,
      cost: this._reportedCost(usage)
    });

    this.totalTokensUsed += total;
    this._liveCountedTokens += total;
    if (cost !== null) {
      this.totalCost += cost;
      this._liveCountedCost += cost;
    }
    // Latest call only: the context is reused across agent iterations, not summed.
    this._contextTokens = total;
    const cache = this._readCacheUsage(usage);
    this._lastCallUsage = { prompt, completion, cached: cache.cached, written: cache.written };
    this.updateTokenCounter();
  }

  /** Start-of-turn reset for the live accumulator. */
  _resetLiveUsage() {
    this._liveCountedTokens = 0;
    this._liveCountedCost = 0;
  }

  // ── Input ──────────────────────────────────────────────────────
  autoResize() {
    const ta = this.els.userInput;
    if (!ta) return;
    // Reset to auto so the browser computes natural scrollHeight.
    // Force a synchronous layout read to ensure the reflow happens.
    ta.style.height = 'auto';
    const natural = ta.scrollHeight;
    // Clamp between CSS min-height (46px) and max-height (130px).
    // Never let it go below 46px — an empty textarea must stay usable.
    ta.style.height = Math.max(46, Math.min(natural, 130)) + 'px';
  }

  // ── Quick Actions ──────────────────────────────────────────────
  async renderQuickActions() {
    const settings = await this.getSettings();
    const actions = settings.quickActions || this.getDefaultQuickActions();

    // Populate the dropdown list
    this.els.qaList.innerHTML = actions.map((a) => `
      <button class="sp-qa-option" data-prompt="${this.escapeHtml(a.prompt)}" title="${this.escapeHtml(a.prompt)}">
        ${a.text}
      </button>
    `).join('');

    // Click handler for each option: fill input, send, close popover
    this.els.qaList.querySelectorAll('.sp-qa-option').forEach(opt => {
      opt.addEventListener('click', () => {
        this.els.userInput.value = opt.dataset.prompt;
        this.autoResize();
        this.els.userInput.focus();
        this._closeQAPopover();
        this.sendMessage();
      });
    });

    // Toggle popover on trigger click
    this.els.qaTrigger.onclick = (e) => {
      e.stopPropagation();
      this._toggleQAPopover();
    };

    // Close popover on outside click
    if (!this._qaOutsideBound) {
      this._qaOutsideBound = true;
      document.addEventListener('click', (e) => {
        if (!this.els.qaTrigger?.contains(e.target) && !this.els.qaPopover?.contains(e.target)) {
          this._closeQAPopover();
        }
      });
    }
  }

  _toggleQAPopover() {
    const popover = this.els.qaPopover;
    const trigger = this.els.qaTrigger;
    if (!popover || !trigger) return;
    const isOpen = popover.style.display === 'block';
    if (isOpen) {
      this._closeQAPopover();
    } else {
      popover.style.display = 'block';
      trigger.classList.add('open');
    }
  }

  _closeQAPopover() {
    if (this.els.qaPopover) this.els.qaPopover.style.display = 'none';
    if (this.els.qaTrigger) this.els.qaTrigger.classList.remove('open');
  }

  getDefaultQuickActions() {
    return [
      { text: 'Summarize', prompt: 'Summarize this concisely.' },
      { text: 'Key points', prompt: 'Extract the key points as a short bulleted list.' },
      { text: 'Explain simply', prompt: 'Explain this in simple terms, as if to someone new to the topic.' },
      { text: 'Translate', prompt: 'Translate this into English.' },
      { text: 'Improve writing', prompt: 'Rewrite this to be clearer and more polished, keeping the original meaning and tone.' },
      { text: 'Draft a reply', prompt: 'Draft a reply to this, in a professional and concise tone.' },
      { text: 'Fact-check', prompt: 'Fact-check this. Identify the key factual claims, then search for and check at least two independent sources to verify each one before giving me your verdict — do not rely on this page alone.' },
      { text: 'Pros & cons', prompt: "List the pros and cons of what's described here." }
    ];
  }

  // ── Model Quick Switch ──────────────────────────────────────────
  // Returns the effective model for this session: session override
  // if set, otherwise the global default from settings.
  async _getEffectiveModel() {
    if (this._sessionModel) return this._sessionModel;
    const settings = await this.getSettings();
    return settings.openrouterModel || 'deepseek/deepseek-v4-flash';
  }

  async renderModelQuickSwitch() {
    const settings = await this.getSettings();
    const effectiveModel = this._sessionModel || settings.openrouterModel || 'deepseek/deepseek-v4-flash';
    const shortName = effectiveModel.includes('/')
      ? effectiveModel.split('/').pop()
      : effectiveModel;

    // ── Update trigger button ────────────────────────────────
    this.els.mqsCurrentModel.textContent = shortName;
    this.els.mqsTrigger.title = this._sessionModel
      ? `Session model: ${effectiveModel}`
      : `Default model: ${effectiveModel}`;

    // ── Locked state (after first message) ───────────────────
    if (this._modelLocked) {
      this.els.mqsTrigger.classList.add('locked');
    } else {
      this.els.mqsTrigger.classList.remove('locked');
    }

    // ── Populate dropdown list ──────────────────────────────
    // Only the selection is stored here; the list itself always reads
    // this._modelsData at paint time. Snapshotting it into a closure was
    // the reason a catalog that finished loading after this ran left the
    // popover stuck on "No models loaded" until some other code path
    // happened to re-render it.
    this._mqsSelectedId = effectiveModel;
    this._refreshMqsList();

    // ── Trigger click: load models if needed, then toggle ────
    this.els.mqsTrigger.onclick = async (e) => {
      e.stopPropagation();
      if (this._modelLocked) return; // locked — no-op
      if (!Object.keys(this._modelsData || {}).length) {
        const live = await this.getSettings();
        if (!live.localLlmEnabled && !(live.openrouterKey?.length > 10)) {
          this.showToast('Set API key in Settings first', 'warning');
          return;
        }
        // Open first — the popover's own empty state reports progress,
        // which beats a toast that vanishes before the fetch lands.
        this._openMqsPopover();
        const ok = await this.loadModels(this._getEffectiveApiKey(live), live);
        if (!ok) this.showToast('Failed to load models', 'warning');
        return;
      }
      this._toggleMqsPopover();
    };

    // ── One-time listeners ──────────────────────────────────
    // renderModelQuickSwitch() runs on every session switch and after
    // every send, so anything bound with addEventListener has to be
    // guarded or it stacks up a duplicate per call.
    if (!this._mqsBound) {
      this._mqsBound = true;

      // Search
      this.els.mqsSearch.addEventListener('input', () => this._refreshMqsList());

      // Close on outside click
      document.addEventListener('click', (ev) => {
        if (!this.els.mqsTrigger?.contains(ev.target) &&
            !this.els.mqsPopover?.contains(ev.target)) {
          this._closeMqsPopover();
        }
      });

      // Close on Escape
      this.els.mqsSearch.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') this._closeMqsPopover();
      });

      // Retry from the popover's error state
      this.els.mqsList.addEventListener('click', async (ev) => {
        if (!ev.target.closest('[data-mqs-retry]')) return;
        const live = await this.getSettings();
        await this.loadModels(this._getEffectiveApiKey(live), live, { force: true });
      });
    }
  }

  /**
   * Flatten a model's name + id into a space-separated haystack so that
   * separators (`/`, `-`, `_`, `.`) don't hide word boundaries:
   * "google/gemini-3.5-flash" → "gemini 3 5 flash google gemini 3 5 flash".
   */
  _modelSearchHaystack(m) {
    return `${m.name || ''} ${m.id || ''}`
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  /**
   * Multi-word model search. The query is split on whitespace *and* the same
   * separators as the haystack, and every token must match somewhere — in any
   * order — so "gemini flash 3.5" finds "google/gemini-3.5-flash".
   * Returns models ordered by relevance, or null when the query is empty
   * (meaning: no filtering, caller keeps its own ordering).
   */
  _filterModelsByQuery(models, filterText) {
    const tokens = (filterText || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
    if (!tokens.length) return null;

    const phrase = tokens.join(' ');
    const scored = [];

    for (const m of models) {
      const hay = this._modelSearchHaystack(m);
      const words = hay.split(' ');
      let score = 0;
      let matchedAll = true;

      for (const t of tokens) {
        if (words.includes(t)) score += 10;            // whole-word hit
        else if (words.some(w => w.startsWith(t))) score += 6;  // word prefix
        else if (hay.includes(t)) score += 2;          // anywhere
        else { matchedAll = false; break; }
      }
      if (!matchedAll) continue;

      if (hay.includes(phrase)) score += 8;            // tokens appear together
      if (hay.startsWith(tokens[0])) score += 3;       // leading match
      score -= Math.min(words.length / 8, 3);          // mild bias to tighter names

      scored.push({ m, score, tie: m.name || m.id || '' });
    }

    scored.sort((a, b) => b.score - a.score || a.tie.localeCompare(b.tie));
    return scored.map(s => s.m);
  }

  /** Repaint the quick-switch list from current state. Safe to call anytime. */
  _refreshMqsList() {
    if (!this.els?.mqsList) return;
    this._renderMqsDropdown(this.els.mqsSearch?.value.trim() || '');
  }

  _renderMqsDropdown(filterText) {
    const list = this.els.mqsList;
    if (!list) return;

    const selectedId = this._mqsSelectedId;
    const models = Object.values(this._modelsData || {});

    if (!models.length) {
      list.innerHTML = this._mqsEmptyStateHtml();
      return;
    }

    const ranked = this._filterModelsByQuery(models, filterText);

    // Searching: keep relevance order. Browsing: alpha by name.
    let filtered = ranked
      ? ranked.slice()
      : models.slice().sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));

    // Selected model always floats to the top when it survived the filter.
    const selIdx = filtered.findIndex(m => m.id === selectedId);
    if (selIdx > 0) filtered.unshift(filtered.splice(selIdx, 1)[0]);
    filtered = filtered.slice(0, 80);

    if (!filtered.length) {
      list.innerHTML = '<div class="sp-mqs-option muted">No models match.</div>';
      return;
    }

    list.innerHTML = filtered.map(m => {
      const vision = this._modelHasVision(m);
      const ctx = m.top_provider?.context_length || m.context_length || m.endpoints?.[0]?.context_length;
      const ctxLabel = ctx ? `${Math.round(ctx / 1024)}K context` : '';
      const price = this._formatModelPrice(m);
      const badges = [
        vision ? '<span class="sp-model-badge vision">Vision</span>' : '',
        ctxLabel ? `<span class="sp-model-badge ctx">${ctxLabel}</span>` : '',
        price ? `<span class="sp-model-badge price">${this.escapeHtml(price)}</span>` : ''
      ].filter(Boolean).join('');
      const isSelected = m.id === selectedId;

      return `<button type="button" class="sp-mqs-option${isSelected ? ' selected' : ''}" data-id="${this.escapeHtml(m.id)}">
        <div class="sp-mqs-option-name">${this.escapeHtml(m.name || m.id)}</div>
        <div class="sp-mqs-option-id">${this.escapeHtml(m.id)}</div>
        <div class="sp-mqs-option-badges">${badges}</div>
      </button>`;
    }).join('');

    // ── Click handler for each option ────────────────────────
    list.querySelectorAll('.sp-mqs-option[data-id]').forEach(btn => {
      btn.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        const id = btn.dataset.id;
        // Set session model override
        this._sessionModel = id;
        this._selectedModelInfo = this._modelsData?.[id] || null;
        this._closeMqsPopover();
        // Refresh display + capabilities
        this.els.mqsCurrentModel.textContent = id.includes('/') ? id.split('/').pop() : id;
        this.els.mqsTrigger.title = `Session model: ${id}`;
        this._updateModelCapabilities(id);
        this._mqsSelectedId = id;
        this._refreshMqsList();
        this.showToast(`Model: ${id.includes('/') ? id.split('/').pop() : id}`);
        // Persist the model choice in the session data
        this._persistSessionModel();
      });
    });
  }

  /**
   * Empty state for the quick-switch list. The old code showed
   * "Add API key in Settings" for every empty case, which lied whenever
   * the real problem was a slow fetch or a failed one.
   */
  _mqsEmptyStateHtml() {
    if (this._modelsState === 'loading') {
      return '<div class="sp-mqs-option muted">Loading models…</div>';
    }
    if (this._modelsState === 'error') {
      return `<div class="sp-mqs-option muted">Couldn't load models${
        this._modelsError ? ` (${this.escapeHtml(this._modelsError)})` : ''
      }. <button type="button" class="sp-mqs-retry" data-mqs-retry>Retry</button></div>`;
    }
    return '<div class="sp-mqs-option muted">No models loaded. Add API key in Settings.</div>';
  }

  _toggleMqsPopover() {
    const popover = this.els.mqsPopover;
    const trigger = this.els.mqsTrigger;
    if (!popover || !trigger) return;
    const isOpen = popover.style.display === 'block';
    if (isOpen) this._closeMqsPopover();
    else this._openMqsPopover();
  }

  _openMqsPopover() {
    // Always repaint on open — the catalog may have arrived (or been
    // refreshed from Settings) since this list was last rendered.
    this._refreshMqsList();
    if (this.els.mqsPopover) this.els.mqsPopover.style.display = 'block';
    if (this.els.mqsTrigger) this.els.mqsTrigger.classList.add('open');
    setTimeout(() => this.els.mqsSearch?.focus(), 50);
  }

  _closeMqsPopover() {
    if (this.els.mqsPopover) this.els.mqsPopover.style.display = 'none';
    if (this.els.mqsTrigger) this.els.mqsTrigger.classList.remove('open');
  }

  /**
   * Persist the current _sessionModel into the session's storage record
   * so it survives sidebar close/reopen. Called after model selection.
   */
  async _persistSessionModel() {
    const key = this._chatLockEnabled ? this._chatLockKey : this.historyKey;
    if (!key) return;
    const data = await chrome.storage.local.get([key]);
    const session = data[key];
    // Never author a record — only patch one that already exists and already
    // holds messages. Writing {sessionModel} on its own produces a record
    // that loadAllHistories hides and loadMostRecentSession restores as an
    // empty chat, i.e. a conversation that looks like it was never saved.
    // A session with no record yet gets its model from the next
    // saveChatHistory, which writes sessionModel on every write anyway.
    if (!session || !Array.isArray(session.messages)) return;
    await chrome.storage.local.set({
      [key]: { ...session, sessionModel: this._sessionModel || null }
    });
  }

  // ── Settings ────────────────────────────────────────────────────
  async getSettings() {
    try {
      return new Promise((resolve) => {
        chrome.storage.local.get(['settings'], (result) => {
          const s = result.settings || {};
          if (s.openrouterModel === undefined) s.openrouterModel = '';
          if (s.localLlmEnabled === undefined) s.localLlmEnabled = false;
          if (s.localLlmUrl === undefined) s.localLlmUrl = DEFAULT_LOCAL_LLM_URL;
          if (s.localLlmKeyEnabled === undefined) s.localLlmKeyEnabled = false;
          if (s.localLlmKey === undefined) s.localLlmKey = '';
          if (s.enableStreaming === undefined) s.enableStreaming = true;
          if (s.debugLogging === undefined) s.debugLogging = false;
          if (s.ttsLanguage === undefined) s.ttsLanguage = 'auto';
          if (s.ttsEnabled === undefined) s.ttsEnabled = false;
          if (!s.ttsModel) s.ttsModel = SNN_TTS_AUTO;
          if (s.ttsVoice === undefined) s.ttsVoice = '';
          if (!(s.ttsSpeed > 0)) s.ttsSpeed = 1;
          if (s.ttsStyle === undefined) s.ttsStyle = '';
          s.ttsMode = snnTtsMode(s.ttsMode).id;
          if (!s.ttsPrompts || typeof s.ttsPrompts !== 'object') s.ttsPrompts = {};
          // Migrate the single-prompt setting from before modes existed.
          if (s.ttsPrompt && s.ttsPrompt !== SNN_TTS_DEFAULT_PROMPT && !s.ttsPrompts.podcast) {
            s.ttsPrompts.podcast = s.ttsPrompt;
          }
          delete s.ttsPrompt;
          if (!s.quickActions?.length) s.quickActions = this.getDefaultQuickActions();
          resolve(s);
        });
      });
    } catch (e) {
      return { enableStreaming: true, quickActions: this.getDefaultQuickActions() };
    }
  }

  async applySettings() {
    const settings = await this.getSettings();

    // Hydrate the model catalog from disk BEFORE anything renders, so the
    // quick switch paints a populated list on the first frame instead of
    // waiting on a ~2MB network round-trip.
    const needsRevalidate = await this._hydrateModelsFromCache(settings);

    const theme = settings.theme || 'auto';
    document.body.className = `theme-${theme}`;
    // 🎧 Audio buttons are always rendered and shown/hidden by this class,
    // so toggling the setting also affects answers already on screen.
    document.body.classList.toggle('tts-enabled', settings.ttsEnabled === true);
    document.documentElement.style.setProperty('--sp-font-size', `${settings.fontSize || 16}px`);
    this.updateModelDisplay(settings);
    // Cache agent prompt for chat augmentation
    this._agentPromptCache = settings.agentPrompt || this._getDefaultAgentPrompt();
    // Apply debug logging toggle to shared SNN_D (also covers agent-loop.js)
    SNN_D.enabled = settings.debugLogging === true;

    // Prefetch model catalog so vision badges / checks use real model metadata.
    // Local servers need no key at all. With a warm cache this is a silent
    // background revalidation — the UI is already populated by now.
    const canFetch = settings.localLlmEnabled || settings.openrouterKey?.length > 10;
    if (canFetch && needsRevalidate) {
      this.loadModels(this._getEffectiveApiKey(settings), settings);
    } else {
      this._updateHeaderVisionBadge(settings.openrouterModel || '');
    }

    // ── Dynamic dark-mode indicator class on body ───────────────
    this._updateDarkModeClass(theme);
    this._watchSystemColorScheme(theme);
  }

  // ── Dark-mode class helper ──────────────────────────────────────
  // Adds/removes `is-dark-mode` on body so CSS can target dark palette
  // without duplicating variable blocks. Also useful for JS guards.
  _updateDarkModeClass(theme) {
    const isDark =
      theme === 'dark' ||
      (theme === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.body.classList.toggle('is-dark-mode', !!isDark);
  }

  // ── Watch system color-scheme changes (only when theme=auto) ────
  _watchSystemColorScheme(theme) {
    // Remove any previous listener
    if (this._darkModeQuery) {
      this._darkModeQuery.removeEventListener('change', this._darkModeQueryHandler);
      this._darkModeQuery = null;
      this._darkModeQueryHandler = null;
    }
    if (theme === 'auto') {
      this._darkModeQuery = window.matchMedia('(prefers-color-scheme: dark)');
      this._darkModeQueryHandler = () => this._updateDarkModeClass('auto');
      this._darkModeQuery.addEventListener('change', this._darkModeQueryHandler);
    }
  }

  updateModelDisplay(settings) {
    const model = this._sessionModel || settings.openrouterModel || 'deepseek/deepseek-v4-flash';
    const name = model.includes('/') ? model.split('/').pop() : model;
    this.els.modelName.textContent = name;
    // Keep selected model info for vision checks
    if (this._modelsData?.[model]) this._selectedModelInfo = this._modelsData[model];
    this._updateHeaderVisionBadge(model);
    this.updateContextRing();   // different model → different window size
  }

  _updateModelCapabilities(modelId) {
    const el = this.els.modelName;
    if (!el) return;

    // ── Update the displayed model name on the welcome screen ──
    const id = modelId
      || this._selectedModelInfo?.id
      || Object.keys(this._modelsData || {}).find(k => (this.els.modelName.textContent || '') && k.endsWith(this.els.modelName.textContent))
      || '';
    const shortName = id.includes('/') ? id.split('/').pop() : id;
    if (shortName) el.textContent = shortName;
    // Resolve full model id from settings cache when only short name is shown
    let fullId = id;
    if (!fullId || !this._modelsData?.[fullId]) {
      const short = (this.els.modelName.textContent || '').toLowerCase();
      const match = Object.keys(this._modelsData || {}).find(k => k.toLowerCase().endsWith('/' + short) || k.toLowerCase() === short);
      if (match) fullId = match;
    }
    if (fullId && this._modelsData?.[fullId]) this._selectedModelInfo = this._modelsData[fullId];
    const resolvedId = fullId || this._selectedModelInfo?.id;
    const mods = this._getModelInputModalities(resolvedId);

    // Update model name tooltip
    const capabilities = [];
    if (mods.has('image')) capabilities.push('vision');
    if (mods.has('audio')) capabilities.push('audio');
    if (mods.has('video')) capabilities.push('video');
    if (mods.has('file'))  capabilities.push('file');
    el.title = capabilities.length > 0
      ? `Capabilities: ${capabilities.join(', ')}`
      : 'Text-only model (no multimodal input)';

    // Populate model capability tags under the welcome screen
    this._renderModelInfoTags(resolvedId);

    // Refresh the attach button & file input accept based on modalities
    this._refreshAttachButton(resolvedId);
  }

  // Backward-compat alias
  _updateHeaderVisionBadge(modelId) { this._updateModelCapabilities(modelId); }

  /**
   * Render capability tags below the welcome-screen model name.
   * Reads input_modalities from the cached OpenRouter model data.
   */
  _renderModelInfoTags(modelId) {
    const container = document.getElementById('model-info-tags');
    if (!container) return;

    const data = modelId ? (this._modelsData?.[modelId] || this._selectedModelInfo) : this._selectedModelInfo;
    const modalities = data?.architecture?.input_modalities;

    if (!Array.isArray(modalities) || modalities.length === 0) {
      container.innerHTML = '<span class="sp-model-tag">text</span>';
      return;
    }

    // Normalise modality names and deduplicate
    const seen = new Set();
    const tags = [];
    for (const mod of modalities) {
      const raw = String(mod).toLowerCase().trim();
      let label = null;
      if (/text|language/i.test(raw)) label = 'text';
      else if (/image|vision/i.test(raw)) label = 'image';
      else if (/video/i.test(raw)) label = 'video';
      else if (/file|pdf|document/i.test(raw)) label = 'file';
      else if (/audio/i.test(raw)) label = 'audio';
      if (label && !seen.has(label)) {
        seen.add(label);
        tags.push(label);
      }
    }

    if (tags.length === 0) tags.push('text');

    container.innerHTML = tags.map(t =>
      `<span class="sp-model-tag">${t}</span>`
    ).join('');
  }

  openSettings() { this.els.settingsOverlay.classList.add('visible'); this.renderSettings(); }
  closeSettings() { this.els.settingsOverlay.classList.remove('visible'); }

  async renderSettings() {
    const settings = await this.getSettings();
    const s = settings; // shorthand

    this.els.settingsBody.innerHTML = `
      <div class="sp-tabs">
        <button class="sp-tab active" data-tab="api">API</button>
        <button class="sp-tab" data-tab="chat">Chat</button>
        <button class="sp-tab" data-tab="quickactions">Quick Actions</button>
        <button class="sp-tab" data-tab="tts">TTS</button>
        <button class="sp-tab" data-tab="appearance">Appearance</button>
      </div>

      <div class="sp-tab-content active" data-tab-content="api">
        <div class="sp-section">
          <h4>OpenRouter API</h4>

          ${this.toggleHtml('s-local-llm-enabled', 'Use Local LLM (OpenAI-compatible)', 'Connect to a local server — LM Studio, Ollama, vLLM, llama.cpp, or anything else that speaks the OpenAI API.', s.localLlmEnabled === true)}

          <div class="sp-field" id="s-openrouter-key-field" style="${s.localLlmEnabled ? 'display:none' : ''}">
            <label>API Key</label>
            <input type="password" id="s-openrouter-key" value="${this.escapeHtml(s.openrouterKey || '')}" placeholder="sk-or-...">
            <p>New to APIs? Register <a  href="https://openrouter.ai/workspaces/" target="_blank" rel="noopener">openrouter.ai</a>, create a workspace, generate an API key, and paste it here.</p>
          </div>
          <div class="sp-field" id="s-local-llm-url-field" style="${s.localLlmEnabled ? '' : 'display:none'}">
            <label>Local Server URL</label>
            <input type="text" id="s-local-llm-url" value="${this.escapeHtml(s.localLlmUrl || DEFAULT_LOCAL_LLM_URL)}" placeholder="localhost:1234" spellcheck="false" autocapitalize="off" autocomplete="off">
            <p class="sp-local-url-hint" id="s-local-llm-url-hint"></p>
            <p>Paste whatever your server shows you — <code>localhost:1234</code> (LM Studio), <code>localhost:11434</code> (Ollama), <code>localhost:8080</code> (llama.cpp) — the <code>/v1</code> path is added for you. Make sure the server is running with CORS enabled if it requires it.</p>
          </div>
          <div class="sp-field" id="s-local-llm-key-toggle-field" style="${s.localLlmEnabled ? '' : 'display:none'}">
            ${this.toggleHtml('s-local-llm-key-enabled', 'This server requires an API key', 'Most local servers don\'t need one — only enable this if yours does', s.localLlmKeyEnabled === true)}
          </div>
          <div class="sp-field" id="s-local-llm-key-field" style="${(s.localLlmEnabled && s.localLlmKeyEnabled) ? '' : 'display:none'}">
            <label>Local Server API Key</label>
            <input type="password" id="s-local-llm-key" value="${this.escapeHtml(s.localLlmKey || '')}" placeholder="Key for your local/remote server">
          </div>
          <div class="sp-field">
            <label>Model</label>
            <div class="sp-model-picker-row">
              <div class="sp-model-picker" id="s-model-picker">
                <input type="text" id="s-openrouter-model" value="${this.escapeHtml(s.openrouterModel || '')}" placeholder="Search models..." autocomplete="off">
                <div class="sp-model-dropdown" id="s-model-dropdown" style="display:none"></div>
              </div>
              <button type="button" class="sp-model-refresh" id="s-model-refresh" title="Refresh model list — fetches the newest models from your provider">
                <svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M17.65 6.35A7.958 7.958 0 0 0 12 4a8 8 0 1 0 7.73 10h-2.08A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/></svg>
              </button>
            </div>
            <small>Search by name. Vision-capable models show a Vision badge. The list is cached — hit refresh to pull models released today.</small>
          </div>
          <div id="s-model-info" class="sp-model-info" style="display:none" tabindex="0"></div>
          <button class="sp-btn sp-btn-success" id="s-test-connection">Test Connection</button>
          <div class="sp-status" id="s-status"></div>
        </div>
      </div>

      <div class="sp-tab-content" data-tab-content="chat">
        <div class="sp-section">
          <h4>Response</h4>
          <div class="sp-field">
            <label>Max Tokens</label>
            <input type="number" id="s-max-tokens" value="${s.maxTokens || 16000}" min="256" max="131072">
            <small>Max response length. Modern models support up to 128K.</small>
          </div>
          <div class="sp-field-range">
            <label style="min-width:90px">Temperature</label>
            <input type="range" id="s-temperature" min="0" max="2" step="0.05" value="${s.temperature ?? 0.7}">
            <span id="s-temperature-val">${s.temperature ?? 0.7}</span>
          </div>
          <div class="sp-field-range">
            <label style="min-width:90px">Top P</label>
            <input type="range" id="s-top-p" min="0" max="1" step="0.05" value="${s.topP ?? 0.9}">
            <span id="s-top-p-val">${s.topP ?? 0.9}</span>
          </div>
        </div>
        <div class="sp-section">
          <h4>System Prompt</h4>
          <div class="sp-field">
            <textarea id="s-system-prompt" rows="3">${this.escapeHtml(s.systemPrompt || 'You are a helpful AI assistant. Be concise and accurate. The user may share webpage content — use it to answer their questions.')}</textarea>
            <small>Keep it short for best results.</small>
          </div>
        </div>
        <div class="sp-section">
          <h4>Page Content Limit (characters)</h4>
          <div class="sp-field">
            <input type="number" id="s-content-limit" value="${s.contentLimit || 200000}" min="500" max="2000000">
            <small>How much page text to hand the model. Large context windows are cheap — raise it freely. Pages the agent reads with its own tools are never cut by this.</small>
          </div>
        </div>
        <div class="sp-section">
          <h4>Features</h4>
          ${this.toggleHtml('s-enable-streaming', 'Streaming Responses', 'See AI responses in real-time', s.enableStreaming !== false)}
          ${this.toggleHtml('s-panel-per-tab', 'Separate Chat Per Tab', 'Like Gemini in Chrome: the icon opens a panel for that tab only, and each tab keeps its own chat and tasks. Off: one panel for the whole window that follows the active tab. Applies to panels opened after the change.', s.panelPerTab !== false)}
          ${this.toggleHtml('s-debug-logging', 'Debug Logging', 'Show detailed [SNN:*] console logs for troubleshooting', s.debugLogging === true)}
        </div>
        <div class="sp-section">
          <h4>Data</h4>
          <button class="sp-btn sp-btn-secondary" id="s-export-history">Export Chat History</button>
          <button class="sp-btn sp-btn-danger" id="s-clear-history" style="margin-left:8px">Clear All History</button>
        </div>
      </div>

      <div class="sp-tab-content" data-tab-content="quickactions">
        <div class="sp-section">
          <h4>Manage Quick Actions</h4>
          <p style="font-size:12px;color:var(--sp-text-secondary);margin-bottom:8px">Customize the quick action buttons shown when you start a new chat.</p>
          <div class="sp-qa-list" id="s-qa-list"></div>
          <div style="margin-top:8px;display:flex;gap:8px">
            <button class="sp-btn sp-btn-secondary" id="s-add-qa">+ Add Action</button>
            <button class="sp-btn sp-btn-secondary" id="s-reset-qa">Reset Defaults</button>
          </div>
        </div>
      </div>

      <div class="sp-tab-content" data-tab-content="tts">
        <div class="sp-section">
          <h4>OpenRouter Text-to-Speech</h4>
          ${this.toggleHtml('s-tts-enabled', 'Enable audio generation', 'Adds a 🎧 Audio button to answers that turns them into a downloadable audio file with an OpenRouter speech model. Uses your OpenRouter API key.', s.ttsEnabled === true)}
          <div class="sp-field">
            <label>Speech Model</label>
            <div class="sp-model-picker-row">
              <div class="sp-model-picker" id="s-tts-model-picker">
                <input type="text" id="s-tts-model" value="${this.escapeHtml(s.ttsModel)}" placeholder="Search speech models…" autocomplete="off" spellcheck="false">
                <div class="sp-model-dropdown" id="s-tts-model-dropdown" style="display:none"></div>
              </div>
              <button type="button" class="sp-model-refresh" id="s-tts-refresh" title="Refresh speech model list">
                <svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M17.65 6.35A7.958 7.958 0 0 0 12 4a8 8 0 1 0 7.73 10h-2.08A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/></svg>
              </button>
            </div>
            <small>Search by name. Pick <strong>Auto</strong> to always use the best free speech model from OpenRouter's live list — it keeps working when models are retired.</small>
          </div>
          <div id="s-tts-model-hint" class="sp-model-info"></div>
          <div class="sp-field" id="s-tts-voice-field">
            <label>Voice</label>
            <div class="sp-model-picker-row">
              <select id="s-tts-voice"></select>
              <button type="button" class="sp-btn sp-btn-secondary sp-tts-preview-btn" id="s-tts-preview" title="Hear a short sample with the selected model, voice, speed and style">▶ Preview</button>
            </div>
            <div class="sp-status" id="s-tts-status"></div>
          </div>
          <div class="sp-field-range">
            <label style="min-width:90px">Speed</label>
            <input type="range" id="s-tts-speed" min="0.5" max="2" step="0.05" value="${s.ttsSpeed}">
            <span id="s-tts-speed-val">${s.ttsSpeed}</span>
          </div>
          <div class="sp-field">
            <label>Delivery Style</label>
            <input type="text" id="s-tts-style" value="${this.escapeHtml(s.ttsStyle)}" placeholder="e.g. excited, or: warm and friendly">
            <small>Optional. Used by models that support it (MAI-Voice-2: one word like <code>excited</code> or <code>sad</code>, depends on the voice; Gemini TTS: free text). Ignored by others.</small>
          </div>
        </div>
        <div class="sp-section">
          <h4>Script</h4>
          <div class="sp-field">
            <label>Mode</label>
            <select id="s-tts-mode">
              ${SNN_TTS_MODES.map(m => `<option value="${m.id}" ${s.ttsMode === m.id ? 'selected' : ''}>${this.escapeHtml(m.label)}</option>`).join('')}
            </select>
            <small id="s-tts-mode-desc"></small>
          </div>
          <div class="sp-field" id="s-tts-prompt-field">
            <label>System Prompt for this mode</label>
            <textarea id="s-tts-prompt" rows="9"></textarea>
            <small>Your chat model rewrites the answer with this prompt before it's spoken. Each mode keeps its own prompt. Scripts can be any length — long audio is generated in parts and joined into one file.</small>
            <button class="sp-btn sp-btn-secondary" id="s-tts-prompt-reset" style="margin-top:6px">Reset to default</button>
          </div>
        </div>
        <div class="sp-section">
          <h4>Browser Voice (▶ Read button)</h4>
          <div class="sp-field">
            <label>Language</label>
            <select id="s-tts-lang">
              <option value="auto" ${(s.ttsLanguage || 'auto') === 'auto' ? 'selected' : ''}>Auto-detect</option>
              <option value="en" ${s.ttsLanguage === 'en' ? 'selected' : ''}>English</option>
              <option value="tr" ${s.ttsLanguage === 'tr' ? 'selected' : ''}>Türkçe</option>
              <option value="de" ${s.ttsLanguage === 'de' ? 'selected' : ''}>Deutsch</option>
              <option value="fr" ${s.ttsLanguage === 'fr' ? 'selected' : ''}>Français</option>
              <option value="es" ${s.ttsLanguage === 'es' ? 'selected' : ''}>Español</option>
              <option value="ru" ${s.ttsLanguage === 'ru' ? 'selected' : ''}>Русский</option>
              <option value="zh" ${s.ttsLanguage === 'zh' ? 'selected' : ''}>中文</option>
              <option value="ja" ${s.ttsLanguage === 'ja' ? 'selected' : ''}>日本語</option>
              <option value="ko" ${s.ttsLanguage === 'ko' ? 'selected' : ''}>한국어</option>
              <option value="ar" ${s.ttsLanguage === 'ar' ? 'selected' : ''}>العربية</option>
              <option value="pt" ${s.ttsLanguage === 'pt' ? 'selected' : ''}>Português</option>
              <option value="it" ${s.ttsLanguage === 'it' ? 'selected' : ''}>Italiano</option>
            </select>
            <small>Auto-detect uses Chrome's language detector. Override to force a specific voice when reading.</small>
          </div>
        </div>
      </div>

      <div class="sp-tab-content" data-tab-content="appearance">
        <div class="sp-section">
          <h4>Theme</h4>
          <div class="sp-field">
            <select id="s-theme">
              <option value="auto" ${s.theme === 'auto' ? 'selected' : ''}>Auto (System)</option>
              <option value="light" ${s.theme === 'light' ? 'selected' : ''}>Light</option>
              <option value="dark" ${s.theme === 'dark' ? 'selected' : ''}>Dark</option>
            </select>
          </div>
        </div>
        <div class="sp-section">
          <h4>Display</h4>
          <div class="sp-field-range">
            <label>Font Size</label>
            <input type="range" id="s-font-size" min="16" max="24" value="${s.fontSize || 16}">
            <span id="s-font-size-val">${s.fontSize || 16}px</span>
          </div>
          <small>Minimum 16px for readability. Adjust to your preference.</small>
        </div>
      </div>

      <div class="sp-settings-actions">
        <button class="sp-btn sp-btn-primary" id="s-save">Save Settings</button>
      </div>
    `;

    // Tab switching
    this.els.settingsBody.querySelectorAll('.sp-tab').forEach(tab => {
      tab.addEventListener('click', () => {
        this.els.settingsBody.querySelectorAll('.sp-tab').forEach(t => t.classList.remove('active'));
        this.els.settingsBody.querySelectorAll('.sp-tab-content').forEach(c => c.classList.remove('active'));
        tab.classList.add('active');
        this.els.settingsBody.querySelector(`[data-tab-content="${tab.dataset.tab}"]`)?.classList.add('active');
      });
    });

    // Range sliders
    this.bindRange('s-temperature', 's-temperature-val');
    this.bindRange('s-top-p', 's-top-p-val');
    this.bindRange('s-font-size', 's-font-size-val', 'px');
    this.bindRange('s-tts-speed', 's-tts-speed-val');
    this._bindTtsSettings(s);

    // Save
    this.els.settingsBody.querySelector('#s-save').addEventListener('click', () => this.saveSettings());

    // Test connection
    this.els.settingsBody.querySelector('#s-test-connection').addEventListener('click', () => this.testConnection());

    // Quick actions
    this.renderQuickActionsEditor(s.quickActions || this.getDefaultQuickActions());
    this.els.settingsBody.querySelector('#s-add-qa').addEventListener('click', () => this.addQuickActionRow());
    this.els.settingsBody.querySelector('#s-reset-qa').addEventListener('click', () => {
      this.renderQuickActionsEditor(this.getDefaultQuickActions());
    });

    // Export / Clear
    this.els.settingsBody.querySelector('#s-export-history').addEventListener('click', () => this.exportHistory());
    this.els.settingsBody.querySelector('#s-clear-history').addEventListener('click', () => this.clearAllHistory());

    // Model input — load models on OpenRouter key input (OpenRouter mode only —
    // the local server's own key field, if shown, has its own listener below)
    const keyInput = this.els.settingsBody.querySelector('#s-openrouter-key');
    keyInput.addEventListener('input', () => {
      clearTimeout(this._modelTimeout);
      const k = keyInput.value.trim();
      if (!localToggle.checked && k.length > 10) {
        // force: a new key must not be answered by an in-flight request
        // that was issued with the old one.
        this._modelTimeout = setTimeout(
          () => this.loadModels(k, this._formSettings(), { force: true }), 1500);
      }
    });

    // Local LLM toggle — swaps the OpenRouter key field for a server-URL
    // field plus its own separate, optional key toggle. Kept fully apart
    // from the OpenRouter key so switching providers never clobbers either.
    const localToggle = this.els.settingsBody.querySelector('#s-local-llm-enabled');
    const keyField = this.els.settingsBody.querySelector('#s-openrouter-key-field');
    const urlField = this.els.settingsBody.querySelector('#s-local-llm-url-field');
    const urlInput = this.els.settingsBody.querySelector('#s-local-llm-url');
    const localKeyToggleField = this.els.settingsBody.querySelector('#s-local-llm-key-toggle-field');
    const localKeyToggle = this.els.settingsBody.querySelector('#s-local-llm-key-enabled');
    const localKeyField = this.els.settingsBody.querySelector('#s-local-llm-key-field');
    const localKeyInput = this.els.settingsBody.querySelector('#s-local-llm-key');

    /** The key the currently-selected provider would use, read live from the form. */
    const formApiKey = (fs) => fs.localLlmEnabled
      ? (fs.localLlmKeyEnabled ? localKeyInput.value.trim() : '')
      : keyInput.value.trim();

    /**
     * Drop the catalog and refetch for whichever provider the form now
     * describes. Always forced: the provider (and with it the cache key and
     * any in-flight request) has just changed underneath us.
     */
    const reloadModels = () => {
      this._modelsData = {};
      this._refreshMqsList();
      const fs = this._formSettings();
      const key = formApiKey(fs);
      if (!fs.localLlmEnabled && key.length <= 10) return;  // nothing to fetch with
      this.loadModels(key, fs, { force: true });
    };

    // Show what the pasted value actually resolves to. Typing "localhost:1234"
    // and seeing "→ http://localhost:1234/v1" appear is what stops people
    // wondering whether they were supposed to add the path themselves.
    const urlHint = this.els.settingsBody.querySelector('#s-local-llm-url-hint');
    this._updateLocalUrlHint = () => {
      if (!urlHint || !urlInput) return;
      const raw = urlInput.value.trim();
      const resolved = normalizeLocalLlmUrl(raw);
      urlHint.textContent = (raw && raw.replace(/\/+$/, '') === resolved) ? '' : `→ ${resolved}`;
    };
    this._updateLocalUrlHint();

    localToggle.addEventListener('change', () => {
      const enabled = localToggle.checked;
      keyField.style.display = enabled ? 'none' : '';
      urlField.style.display = enabled ? '' : 'none';
      localKeyToggleField.style.display = enabled ? '' : 'none';
      localKeyField.style.display = (enabled && localKeyToggle.checked) ? '' : 'none';
      // Both directions — switching back to OpenRouter used to leave the
      // local server's catalog in place, which the persisted cache would
      // then make survive across panel reopens.
      reloadModels();
    });
    urlInput.addEventListener('input', () => {
      this._updateLocalUrlHint();
      clearTimeout(this._modelTimeout);
      this._modelTimeout = setTimeout(reloadModels, 1000);
    });
    // Commit the normalized form once they're done typing, so the field
    // matches what every request will actually use.
    urlInput.addEventListener('blur', () => {
      const resolved = normalizeLocalLlmUrl(urlInput.value);
      if (urlInput.value.trim() !== resolved) {
        urlInput.value = resolved;
        clearTimeout(this._modelTimeout);
        this._modelTimeout = setTimeout(reloadModels, 250);
      }
      this._updateLocalUrlHint();
    });
    localKeyToggle.addEventListener('change', () => {
      localKeyField.style.display = localKeyToggle.checked ? '' : 'none';
      reloadModels();
    });
    localKeyInput.addEventListener('input', () => {
      clearTimeout(this._modelTimeout);
      this._modelTimeout = setTimeout(reloadModels, 1000);
    });

    // ── Manual catalog refresh ──────────────────────────────────
    // The cache is what makes the pickers instant, but providers ship new
    // models several times a day — this is the escape hatch that lets
    // someone try a model released minutes ago without waiting out the TTL.
    const refreshBtn = this.els.settingsBody.querySelector('#s-model-refresh');
    refreshBtn?.addEventListener('click', async () => {
      if (refreshBtn.classList.contains('spinning')) return;
      const fs = this._formSettings();
      const key = formApiKey(fs);
      if (!fs.localLlmEnabled && key.length <= 10) {
        this.showToast('Add your API key first', 'warning');
        return;
      }
      refreshBtn.classList.add('spinning');
      refreshBtn.disabled = true;
      await this._clearModelsCache();
      const ok = await this.loadModels(key, fs, { force: true });
      refreshBtn.classList.remove('spinning');
      refreshBtn.disabled = false;
      this.showToast(
        ok ? `Model list refreshed — ${Object.keys(this._modelsData).length} models`
           : `Refresh failed${this._modelsError ? `: ${this.escapeHtml(this._modelsError)}` : ''}`,
        ok ? '' : 'warning'
      );
    });

    // Opening Settings no longer forces a fetch — applySettings() has
    // already hydrated the cache and revalidated it if stale. Only fetch
    // when there is genuinely nothing to show.
    if (!Object.keys(this._modelsData || {}).length) reloadModels();

    // Rich model picker
    this._setupModelPicker(s.openrouterModel || '');
    if (s.openrouterModel) this.fetchModelInfo();
  }

  /** Live local-LLM toggle/URL state read straight from the open settings form. */
  _formSettings() {
    const el = (id) => this.els.settingsBody?.querySelector(`#${id}`);
    const localKeyEnabled = !!el('s-local-llm-key-enabled')?.checked;
    return {
      localLlmEnabled: !!el('s-local-llm-enabled')?.checked,
      localLlmUrl: normalizeLocalLlmUrl(el('s-local-llm-url')?.value),
      localLlmKeyEnabled: localKeyEnabled,
      localLlmKey: localKeyEnabled ? (el('s-local-llm-key')?.value?.trim() || '') : ''
    };
  }

  _setupModelPicker(selectedId) {
    const modelInput = this.els.settingsBody.querySelector('#s-openrouter-model');
    const dropdown = this.els.settingsBody.querySelector('#s-model-dropdown');
    if (!modelInput || !dropdown) return;

    const closeDropdown = () => { dropdown.style.display = 'none'; };
    const openDropdown = () => {
      this._renderModelDropdown(modelInput.value.trim());
      dropdown.style.display = 'block';
    };

    modelInput.addEventListener('focus', openDropdown);
    modelInput.addEventListener('input', () => {
      this._renderModelDropdown(modelInput.value.trim());
      dropdown.style.display = 'block';
    });
    modelInput.addEventListener('change', () => this.fetchModelInfo());
    modelInput.addEventListener('blur', () => {
      // Delay so option click can register
      setTimeout(() => {
        closeDropdown();
        this.fetchModelInfo();
      }, 180);
    });
    modelInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeDropdown();
      if (e.key === 'Enter') {
        // Keep typed freeform model id
        closeDropdown();
        this.fetchModelInfo();
      }
    });

    // Re-render if models already cached
    if (Object.keys(this._modelsData || {}).length) {
      this._renderModelDropdown(selectedId || '');
    }
  }

  _modelHasVision(modelData) {
    if (!modelData) return false;
    const mods = modelData.architecture?.input_modalities;
    if (Array.isArray(mods) && mods.some(m => /image|vision/i.test(String(m)))) return true;
    const modality = modelData.architecture?.modality;
    if (typeof modality === 'string' && /image|vision/i.test(modality)) return true;
    return false;
  }

  _formatModelPrice(modelData) {
    // OpenRouter pricing is typically per-token strings on model.pricing
    const p = modelData?.pricing;
    if (!p) return null;
    const prompt = parseFloat(p.prompt);
    const completion = parseFloat(p.completion);
    if (Number.isNaN(prompt) && Number.isNaN(completion)) return null;
    // Convert to $ / 1M tokens when values look like per-token
    const fmt = (v) => {
      if (Number.isNaN(v)) return '?';
      const perM = v < 0.01 ? v * 1_000_000 : v;
      if (perM < 0.01) return `$${perM.toFixed(4)}`;
      if (perM < 1) return `$${perM.toFixed(3)}`;
      return `$${perM.toFixed(2)}`;
    };
    return `${fmt(prompt)} / ${fmt(completion)} per 1M`;
  }

  _renderModelDropdown(filterText = '') {
    const dropdown = this.els.settingsBody?.querySelector('#s-model-dropdown');
    if (!dropdown) return;

    const models = Object.values(this._modelsData || {});
    if (!models.length) {
      dropdown.innerHTML = '<div class="sp-model-option muted">Load API key to fetch models…</div>';
      return;
    }

    const ranked = this._filterModelsByQuery(models, filterText);

    // Searching: keep relevance order. Browsing: vision models first, then alpha.
    let list = ranked
      ? ranked.slice(0, 80)
      : models.slice().sort((a, b) => {
        const av = this._modelHasVision(a) ? 1 : 0;
        const bv = this._modelHasVision(b) ? 1 : 0;
        if (bv !== av) return bv - av;
        return (a.name || a.id).localeCompare(b.name || b.id);
      }).slice(0, 80);

    if (!list.length) {
      dropdown.innerHTML = '<div class="sp-model-option muted">No models match.</div>';
      return;
    }

    dropdown.innerHTML = list.map(m => {
      const vision = this._modelHasVision(m);
      const ctx = m.top_provider?.context_length || m.context_length || m.endpoints?.[0]?.context_length;
      const ctxLabel = ctx ? `${Math.round(ctx / 1024)}K ctx` : '';
      const price = this._formatModelPrice(m);
      const badges = [
        vision ? '<span class="sp-model-badge vision">Vision</span>' : '',
        ctxLabel ? `<span class="sp-model-badge ctx">${ctxLabel}</span>` : '',
        price ? `<span class="sp-model-badge price">${this.escapeHtml(price)}</span>` : ''
      ].filter(Boolean).join('');

      return `<button type="button" class="sp-model-option" data-id="${this.escapeHtml(m.id)}">
        <div class="sp-model-option-main">
          <span class="sp-model-option-name">${this.escapeHtml(m.name || m.id)}</span>
          <span class="sp-model-option-id">${this.escapeHtml(m.id)}</span>
        </div>
        <div class="sp-model-option-badges">${badges}</div>
      </button>`;
    }).join('');

    dropdown.querySelectorAll('.sp-model-option[data-id]').forEach(btn => {
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault(); // keep focus handling predictable
        const id = btn.dataset.id;
        const input = this.els.settingsBody.querySelector('#s-openrouter-model');
        if (input) input.value = id;
        this._selectedModelInfo = this._modelsData?.[id] || null;
        dropdown.style.display = 'none';
        this.fetchModelInfo();
        this._updateHeaderVisionBadge();
      });
    });
  }

  bindRange(inputId, displayId, suffix = '') {
    const input = this.els.settingsBody.querySelector(`#${inputId}`);
    const display = this.els.settingsBody.querySelector(`#${displayId}`);
    if (input && display) {
      input.addEventListener('input', () => { display.textContent = input.value + suffix; });
    }
  }

  toggleHtml(id, label, desc, checked) {
    return `
      <div class="sp-toggle">
        <label class="sp-toggle-switch">
          <input type="checkbox" id="${id}" ${checked ? 'checked' : ''}>
          <span class="sp-toggle-slider"></span>
        </label>
        <div class="sp-toggle-label">
          <strong>${label}</strong>
          <small>${desc}</small>
        </div>
      </div>`;
  }

  // ── Model catalog cache (chrome.storage.local) ──────────────────
  // Keyed by baseUrl so switching between OpenRouter and a local server
  // never serves one provider's catalog to the other.
  async _readModelsCache(baseUrl) {
    try {
      const { [MODELS_CACHE_KEY]: c } = await chrome.storage.local.get([MODELS_CACHE_KEY]);
      if (!c || c.baseUrl !== baseUrl || !c.models) return null;
      const age = Date.now() - (c.ts || 0);
      if (age > MODELS_CACHE_HARD) return null;
      return { models: c.models, age, stale: age > MODELS_CACHE_SOFT };
    } catch (e) {
      return null;
    }
  }

  /**
   * Project a model down to the fields the UI actually reads before it goes
   * to disk. OpenRouter's payload is ~2MB, most of it long descriptions and
   * per-endpoint detail nothing here touches — persisting it whole would
   * make every panel open pay a deserialization cost that defeats the point
   * of caching. Keep this in sync with _modelHasVision, _formatModelPrice,
   * _renderModelInfo and agent-loop's context-window lookup.
   */
  _trimModelForCache(m) {
    const ep = m.endpoints?.[0];
    return {
      id: m.id,
      name: m.name,
      // 400 chars is all _renderModelInfo shows; the slack keeps its
      // "…" overflow indicator honest for genuinely longer text.
      description: m.description ? String(m.description).slice(0, 500) : undefined,
      architecture: m.architecture && {
        input_modalities: m.architecture.input_modalities,
        output_modalities: m.architecture.output_modalities,
        modality: m.architecture.modality
      },
      pricing: m.pricing && { prompt: m.pricing.prompt, completion: m.pricing.completion },
      context_length: m.context_length,
      supported_parameters: m.supported_parameters,
      top_provider: m.top_provider && {
        context_length: m.top_provider.context_length,
        max_completion_tokens: m.top_provider.max_completion_tokens
      },
      endpoints: ep ? [{
        context_length: ep.context_length,
        max_completion_tokens: ep.max_completion_tokens,
        supported_parameters: ep.supported_parameters
      }] : undefined
    };
  }

  async _writeModelsCache(baseUrl, models) {
    try {
      const slim = {};
      for (const [id, m] of Object.entries(models)) slim[id] = this._trimModelForCache(m);
      await chrome.storage.local.set({
        [MODELS_CACHE_KEY]: { ts: Date.now(), baseUrl, models: slim }
      });
    } catch (e) {
      // Quota or serialization failure — the catalog still works in memory
      // for this session, so this is not worth surfacing to the user.
      D.warn('Could not persist model cache:', e);
    }
  }

  async _clearModelsCache() {
    try { await chrome.storage.local.remove([MODELS_CACHE_KEY]); } catch (e) { /* ignore */ }
  }

  /**
   * Hydrate _modelsData from the persisted cache so the pickers have
   * something to show on the very first frame. Returns true if the cache
   * should still be revalidated (missing, or older than the soft TTL).
   */
  async _hydrateModelsFromCache(settings) {
    if (Object.keys(this._modelsData || {}).length) return false;
    const cached = await this._readModelsCache(this._getApiBaseUrl(settings));
    if (!cached) return true;
    this._modelsData = cached.models;
    this._modelsState = 'ready';
    this._modelsError = null;
    D.log('models hydrated from cache', {
      count: Object.keys(cached.models).length,
      ageMin: Math.round(cached.age / 60000),
      stale: cached.stale
    });
    return cached.stale;
  }

  /**
   * Fetch the model catalog. Never rejects — resolves true on success,
   * false on failure, so the many fire-and-forget callers can't produce
   * unhandled rejections.
   *
   * Concurrent callers share one request: applySettings(), the settings
   * panel and the quick switch all used to race and clobber _modelsData.
   * `force` bypasses both the in-flight share and the persisted cache.
   */
  async loadModels(apiKey, settings = null, { force = false } = {}) {
    if (this._modelsPromise && !force) return this._modelsPromise;
    const p = this._fetchModels(apiKey, settings, force)
      .finally(() => { if (this._modelsPromise === p) this._modelsPromise = null; });
    this._modelsPromise = p;
    return p;
  }

  async _fetchModels(apiKey, settings, force) {
    let baseUrl = this._getApiBaseUrl(settings);
    this._modelsState = 'loading';
    this._refreshMqsList();   // swap the popover to "Loading models…" if it's open

    try {
      const headers = {};
      if (!settings?.localLlmEnabled || apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
      // A forced refresh must beat Chrome's HTTP cache too, otherwise
      // "refresh" can hand back the same stale catalog it just replaced.
      const cache = force ? 'reload' : 'default';

      let res;
      if (settings?.localLlmEnabled) {
        // The catalog fetch doubles as the probe: whichever spelling of the
        // base URL answers here is the one chat should use too.
        const probe = await this._probeLocalBase(baseUrl, headers, { cache });
        if (!probe.baseUrl) throw probe.lastError;
        await this._adoptLocalBase(settings, probe.baseUrl);
        baseUrl = probe.baseUrl;
        res = probe.res;
      } else {
        res = await fetch(`${baseUrl}/models`, { headers, cache });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      }
      const data = await res.json();

      const models = {};
      (data.data || []).forEach(m => { models[m.id] = m; });
      if (!Object.keys(models).length) throw new Error('Provider returned no models');

      // Cache model data for picker + vision checks
      this._modelsData = models;
      this._modelsState = 'ready';
      this._modelsError = null;
      await this._writeModelsCache(baseUrl, models);

      // Keep selected model info in sync
      const selectedId = this.els.settingsBody?.querySelector('#s-openrouter-model')?.value.trim();
      if (selectedId && this._modelsData[selectedId]) {
        this._selectedModelInfo = this._modelsData[selectedId];
      }

      // Refresh rich picker dropdown if open/settings visible
      if (this.els.settingsBody?.querySelector('#s-model-dropdown')) {
        this._renderModelDropdown(selectedId || '');
      }
      if (selectedId) this.fetchModelInfo();
      this._updateHeaderVisionBadge();
      this._refreshMqsList();   // the whole point: repaint the quick switch
      return true;
    } catch (e) {
      D.error('Failed to load models:', e);
      this._modelsError = e.message;
      // A failed revalidation must not throw away a catalog we already have.
      this._modelsState = Object.keys(this._modelsData || {}).length ? 'ready' : 'error';
      this._refreshMqsList();
      return false;
    }
  }

  async fetchModelInfo() {
    const modelId = this.els.settingsBody.querySelector('#s-openrouter-model')?.value.trim();
    const infoDiv = this.els.settingsBody.querySelector('#s-model-info');
    if (!modelId || !infoDiv) {
      if (infoDiv) infoDiv.style.display = 'none';
      return;
    }

    infoDiv.style.display = 'block';

    try {
      const formSettings = this._formSettings();
      const apiKey = formSettings.localLlmEnabled
        ? formSettings.localLlmKey
        : this.els.settingsBody.querySelector('#s-openrouter-key')?.value.trim();
      if (!formSettings.localLlmEnabled && !apiKey) {
        infoDiv.innerHTML = '<div class="sp-model-info-error">Enter API key to see model details.</div>';
        return;
      }

      // Look up from cached models list — no separate API call needed
      const data = this._modelsData?.[modelId];
      if (!data) {
        // Fallback: try a direct API call if model not in cache. Most local
        // OpenAI-compat servers have no single-model endpoint, so just
        // report that nothing more detailed is known for it.
        if (formSettings.localLlmEnabled) {
          infoDiv.innerHTML = '<div class="sp-model-info-empty">No detailed info available for this model.</div>';
          return;
        }
        infoDiv.innerHTML = '<div class="sp-model-info-loading">Loading model info...</div>';
        const res = await fetch(`https://openrouter.ai/api/v1/models/${encodeURI(modelId)}`, {
          headers: { 'Authorization': `Bearer ${apiKey}` }
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        const fetched = json.data;
        if (!fetched) throw new Error('No model data');
        this._renderModelInfo(infoDiv, fetched);
        return;
      }

      this._renderModelInfo(infoDiv, data);
    } catch (e) {
      infoDiv.innerHTML = `<div class="sp-model-info-error">Could not load model info: ${this.escapeHtml(e.message)}</div>`;
    }
  }

  _renderModelInfo(infoDiv, data) {
    this._selectedModelInfo = data;
    this.updateContextRing();   // context_length may have only just arrived

    // Vision capability banner — the only thing shown collapsed. Everything
    // else lives in .sp-model-info-details, which only expands on hover/focus
    // (see CSS) so the settings panel doesn't default to a wall of tags.
    const hasVision = this._modelHasVision(data);
    let bannerHtml = `<div class="sp-model-info-banner ${hasVision ? 'vision' : 'text-only'}">
      <strong>${hasVision ? 'Vision supported' : 'Text only'}</strong>
      <span>${hasVision ? 'Images & screenshots can be sent to this model.' : 'Images will not be sent (text-only model).'}</span>
    </div>`;

    let details = '';

    // Description
    if (data.description) {
      details += `<div class="sp-model-info-desc">${this.escapeHtml(data.description.substring(0, 400))}${data.description.length > 400 ? '...' : ''}</div>`;
    }

    // Architecture / modalities
    const arch = data.architecture;
    if (arch) {
      if (arch.input_modalities && arch.input_modalities.length > 0) {
        details += '<div class="sp-model-info-row"><span class="sp-model-info-label">Input:</span><div class="sp-model-info-tags">';
        for (const mod of arch.input_modalities) {
          const isVision = /image|vision/i.test(String(mod));
          details += `<span class="sp-model-tag sp-model-tag-input${isVision ? ' vision' : ''}">${this.escapeHtml(mod)}</span>`;
        }
        details += '</div></div>';
      }
      if (arch.output_modalities && arch.output_modalities.length > 0) {
        details += '<div class="sp-model-info-row"><span class="sp-model-info-label">Output:</span><div class="sp-model-info-tags">';
        for (const mod of arch.output_modalities) {
          details += `<span class="sp-model-tag sp-model-tag-output">${this.escapeHtml(mod)}</span>`;
        }
        details += '</div></div>';
      }
    }

    // Supported parameters — from model level (list format) or endpoints[0] (single format)
    const supportedParams = data.supported_parameters || data.endpoints?.[0]?.supported_parameters;
    if (supportedParams && supportedParams.length > 0) {
      details += '<div class="sp-model-info-row"><span class="sp-model-info-label">Params:</span><div class="sp-model-info-tags">';
      for (const param of supportedParams) {
        details += `<span class="sp-model-tag sp-model-tag-param">${this.escapeHtml(param)}</span>`;
      }
      details += '</div></div>';
    }

    // Context length — from top_provider (list format) or endpoints[0] (single format)
    const ctxLen = data.top_provider?.context_length || data.context_length || data.endpoints?.[0]?.context_length;
    if (ctxLen) {
      details += `<div class="sp-model-info-row"><span class="sp-model-info-label">Context:</span><span class="sp-model-info-value">${(ctxLen / 1024).toFixed(0)}K tokens</span></div>`;
    }

    // Pricing
    const price = this._formatModelPrice(data);
    if (price) {
      details += `<div class="sp-model-info-row"><span class="sp-model-info-label">Price:</span><span class="sp-model-info-value">${this.escapeHtml(price)}</span></div>`;
    }

    // Max completion tokens
    const maxOut = data.top_provider?.max_completion_tokens || data.endpoints?.[0]?.max_completion_tokens;
    if (maxOut) {
      details += `<div class="sp-model-info-row"><span class="sp-model-info-label">Max output:</span><span class="sp-model-info-value">${maxOut.toLocaleString()} tokens</span></div>`;
    }

    let html = bannerHtml;
    if (details) {
      html += `<div class="sp-model-info-hint">Hover for details</div>`;
      html += `<div class="sp-model-info-details">${details}</div>`;
    }

    infoDiv.innerHTML = html || '<div class="sp-model-info-empty">No detailed info available for this model.</div>';
    this._updateHeaderVisionBadge();
  }

  async testConnection() {
    const formSettings = this._formSettings();
    const apiKey = formSettings.localLlmEnabled
      ? formSettings.localLlmKey
      : this.els.settingsBody.querySelector('#s-openrouter-key').value.trim();
    const statusEl = this.els.settingsBody.querySelector('#s-status');
    if (!formSettings.localLlmEnabled && !apiKey) {
      statusEl.className = 'sp-status error';
      statusEl.textContent = 'Enter an API key first.';
      return;
    }
    statusEl.className = 'sp-status';
    statusEl.textContent = 'Testing...';
    statusEl.style.display = 'block';
    try {
      const baseUrl = this._getApiBaseUrl(formSettings);
      const headers = {};
      if (!formSettings.localLlmEnabled || apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

      if (formSettings.localLlmEnabled) {
        const probe = await this._probeLocalBase(baseUrl, headers);
        if (!probe.baseUrl) throw probe.lastError;
        await this._adoptLocalBase(formSettings, probe.baseUrl);
        statusEl.className = 'sp-status success';
        // Naming the URL that worked is the whole point — it's how someone
        // learns their server lives at /v1 without reading any docs.
        statusEl.textContent = `Connected to ${probe.baseUrl}`;
        return;
      }

      const res = await fetch(`${baseUrl}/models`, { headers });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      statusEl.className = 'sp-status success';
      statusEl.textContent = 'Connection successful!';
    } catch (e) {
      statusEl.className = 'sp-status error';
      statusEl.textContent = formSettings.localLlmEnabled
        ? `Failed: ${e.message} — is your local server running with CORS enabled?`
        : `Failed: ${e.message}`;
    }
  }

  renderQuickActionsEditor(actions) {
    const list = this.els.settingsBody.querySelector('#s-qa-list');
    if (!list) return;
    list.innerHTML = actions.map((a, i) => `
      <div class="sp-qa-item" draggable="true" data-index="${i}">
        <span class="sp-qa-drag-handle" title="Drag to reorder">⋮⋮</span>
        <div class="sp-qa-fields">
          <input type="text" class="sp-qa-title" value="${this.escapeHtml(a.text)}" placeholder="Title">
          <textarea class="sp-qa-prompt" placeholder="Prompt" rows="2">${this.escapeHtml(a.prompt)}</textarea>
        </div>
        <button class="sp-qa-remove">×</button>
      </div>
    `).join('');

    // Remove buttons
    list.querySelectorAll('.sp-qa-remove').forEach(btn => {
      btn.addEventListener('click', () => btn.closest('.sp-qa-item').remove());
    });

    // Drag and drop
    this._setupQuickActionDrag(list);
  }

  _setupQuickActionDrag(list) {
    let dragSrc = null;

    list.addEventListener('dragstart', (e) => {
      const item = e.target.closest('.sp-qa-item');
      if (!item) return;
      dragSrc = item;
      item.classList.add('sp-qa-dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', '');
    });

    list.addEventListener('dragend', (e) => {
      const item = e.target.closest('.sp-qa-item');
      if (item) item.classList.remove('sp-qa-dragging');
      list.querySelectorAll('.sp-qa-item').forEach(el => el.classList.remove('sp-qa-drag-over'));
      dragSrc = null;
    });

    list.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const item = e.target.closest('.sp-qa-item');
      if (item && item !== dragSrc) {
        list.querySelectorAll('.sp-qa-item').forEach(el => el.classList.remove('sp-qa-drag-over'));
        item.classList.add('sp-qa-drag-over');
      }
    });

    list.addEventListener('drop', (e) => {
      e.preventDefault();
      const item = e.target.closest('.sp-qa-item');
      if (!item || item === dragSrc || !dragSrc) return;
      list.querySelectorAll('.sp-qa-item').forEach(el => el.classList.remove('sp-qa-drag-over'));

      // Insert dragged item before or after drop target
      const rect = item.getBoundingClientRect();
      const midY = rect.top + rect.height / 2;
      if (e.clientY < midY) {
        list.insertBefore(dragSrc, item);
      } else {
        list.insertBefore(dragSrc, item.nextSibling);
      }
    });
  }

  addQuickActionRow() {
    const list = this.els.settingsBody.querySelector('#s-qa-list');
    const row = document.createElement('div');
    row.className = 'sp-qa-item';
    row.draggable = true;
    row.innerHTML = `
      <span class="sp-qa-drag-handle" title="Drag to reorder">⋮⋮</span>
      <div class="sp-qa-fields">
        <input type="text" class="sp-qa-title" placeholder="Title">
        <textarea class="sp-qa-prompt" placeholder="Prompt" rows="2"></textarea>
      </div>
      <button class="sp-qa-remove">×</button>
    `;
    row.querySelector('.sp-qa-remove').addEventListener('click', () => row.remove());
    list.appendChild(row);
    row.querySelector('input').focus();
    this._setupQuickActionDrag(list);
  }

  getQuickActionsFromEditor() {
    const items = this.els.settingsBody.querySelectorAll('#s-qa-list .sp-qa-item');
    const actions = [];
    items.forEach(item => {
      const titleInput = item.querySelector('.sp-qa-title');
      const promptTextarea = item.querySelector('.sp-qa-prompt');
      const text = titleInput?.value?.trim() || '';
      const prompt = promptTextarea?.value?.trim() || '';
      if (text && prompt) actions.push({ text, prompt });
    });
    return actions.length ? actions : this.getDefaultQuickActions();
  }

  /**
   * Returns the default agent system prompt that tells the LLM what SNN can do.
   */
  _getDefaultAgentPrompt() {
    // Minimal identity stamp — the heavy behavioral instructions live in agent-loop.js.
    // Users can customize via Settings → Custom Instruction to add a personal touch.
    return 'You are SNN Chat, a browser agent that can interact with web pages in real-time. Be concise and helpful.';
  }

  async saveSettings() {
    const s = this.els.settingsBody;
    const getVal = (id) => s.querySelector(`#${id}`)?.value || '';
    const getChecked = (id) => s.querySelector(`#${id}`)?.checked;

    const settings = {
      openrouterKey: getVal('s-openrouter-key'),
      openrouterModel: getVal('s-openrouter-model'),
      localLlmEnabled: getChecked('s-local-llm-enabled') === true,
      localLlmUrl: normalizeLocalLlmUrl(getVal('s-local-llm-url')),
      localLlmKeyEnabled: getChecked('s-local-llm-key-enabled') === true,
      localLlmKey: getVal('s-local-llm-key'),
      maxTokens: parseInt(getVal('s-max-tokens')) || 16000,
      temperature: parseFloat(getVal('s-temperature')) || 0.7,
      topP: parseFloat(getVal('s-top-p')) || 0.9,
      contentLimit: parseInt(getVal('s-content-limit')) || 200000,
      systemPrompt: getVal('s-system-prompt'),
      theme: getVal('s-theme'),
      fontSize: parseInt(getVal('s-font-size')) || 16,
      enableStreaming: getChecked('s-enable-streaming'),
      panelPerTab: getChecked('s-panel-per-tab') !== false,
      debugLogging: getChecked('s-debug-logging'),
      ttsLanguage: getVal('s-tts-lang') || 'auto',
      ttsEnabled: getChecked('s-tts-enabled') === true,
      ttsModel: getVal('s-tts-model') || SNN_TTS_AUTO,
      ttsVoice: getVal('s-tts-voice'),
      ttsSpeed: parseFloat(getVal('s-tts-speed')) || 1,
      ttsStyle: getVal('s-tts-style').trim(),
      ttsMode: snnTtsMode(getVal('s-tts-mode')).id,
      ttsPrompts: { ...(this._ttsPromptDrafts || {}) },
      quickActions: this.getQuickActionsFromEditor()
    };

    if (!settings.localLlmEnabled && !settings.openrouterKey) {
      this.showToast('No API key set — chat will not work until you add one.', 'warning');
    }

    await chrome.storage.local.set({ settings });
    // The background service worker decides how the icon opens the panel
    // and watches this key (see applyPanelMode in background.js).
    const prevPerTab = (await chrome.storage.sync.get('snn_panel_per_tab')).snn_panel_per_tab !== false;
    await chrome.storage.sync.set({ snn_panel_per_tab: settings.panelPerTab });
    if (prevPerTab !== settings.panelPerTab) {
      this.showToast(settings.panelPerTab
        ? 'Separate chat per tab: on. Click the icon on a tab to open its own panel.'
        : 'One shared panel: on. Close and reopen the panel to apply.');
    }
    await this.applySettings();
    await this.renderQuickActions();
    this.closeSettings();
    this.showToast('Settings saved!', 'success');
  }

  // ── History ─────────────────────────────────────────────────────
  openHistory() { this.els.historyOverlay.classList.add('visible'); this.renderHistory(); }
  closeHistory() { this.els.historyOverlay.classList.remove('visible'); }

  async renderHistory() {
    this.els.historyBody.innerHTML = '<div class="sp-empty-state">Loading...</div>';
    const histories = await this.loadAllHistories();
    this._historyCache = histories;

    if (histories.length === 0) {
      this.els.historyBody.innerHTML = '<div class="sp-empty-state">No chat history yet.<br><small>Start chatting to build history.</small></div>';
      return;
    }

    let html = `
      <div class="sp-history-toolbar">
        <input type="text" class="sp-history-search" id="history-search" placeholder="Search all sessions...">
      </div>
      <div id="history-list"></div>`;

    this.els.historyBody.innerHTML = html;
    this._renderHistoryList(histories, '');

    const searchInput = this.els.historyBody.querySelector('#history-search');
    searchInput?.addEventListener('input', () => {
      const q = (searchInput?.value || '').trim().toLowerCase();
      this._renderHistoryList(histories, q);
    });
  }

  /**
   * Render all history items — always one unified flat list across ALL domains.
   * No sections, no toggles. Search scans domain name, preview, and full message content.
   */
  _renderHistoryList(allHistories, query) {
    const list = this.els.historyBody.querySelector('#history-list');
    if (!list) return;

    let filtered = allHistories;
    if (query) {
      const q = query;
      filtered = allHistories.filter(h => {
        const meta = `${h.domain || ''} ${h.lastMessage || ''}`.toLowerCase();
        if (meta.includes(q)) return true;
        if (h.searchText && h.searchText.includes(q)) return true;
        return false;
      });
    }

    if (!filtered.length) {
      list.innerHTML = '<div class="sp-empty-state">No matching sessions.</div>';
      return;
    }

    let html = '';
    for (const h of filtered) {
      const msgCount = Math.floor(h.messageCount / 2);
      const date = new Date(h.lastUpdated).toLocaleDateString();
      const preview = h.lastMessage || '';
      const previewShort = preview.length > 60 ? preview.substring(0, 60) + '...' : preview;
      const isCurrent = (this.historyKey === h.key) || (this._historyKey === h.key);
      html += `
          <div class="sp-history-item${isCurrent ? ' current' : ''}" data-key="${this.escapeHtml(h.key)}" data-domain="${this.escapeHtml(h.domain || '')}">
            <div class="sp-history-title">${this.escapeHtml(h.domain || 'session')}</div>
            <div class="sp-history-meta">${date} \u00b7 ${msgCount} msgs</div>
            ${previewShort ? `<div class="sp-history-preview">\u201c${this.escapeHtml(previewShort)}\u201d</div>` : ''}
            <button class="sp-history-delete" data-key="${this.escapeHtml(h.key)}">\u00d7</button>
          </div>`;
    }
    list.innerHTML = html;

    list.querySelectorAll('.sp-history-item').forEach(item => {
      item.addEventListener('click', (e) => {
        if (e.target.classList.contains('sp-history-delete')) return;
        this.switchSession(item.dataset.key, item.dataset.domain);
      });
    });
    list.querySelectorAll('.sp-history-delete').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.deleteSession(btn.dataset.key);
      });
    });
  }

  async loadAllHistories() {
    const all = await chrome.storage.local.get(null);
    const histories = [];
    for (const key in all) {
      if (!key.startsWith('snn_chat_history_') || !all[key].messages?.length) continue;

      const data = all[key];
      // Build searchable text once (for global search)
      const searchText = (data.messages || [])
        .map(m => (typeof m.content === 'string' ? m.content : ''))
        .join('\n')
        .toLowerCase()
        .substring(0, 50000);

      // ── Session Lock: special display for global locked session ──
      if (key === this._chatLockKey) {
        const lastUser = [...data.messages].reverse().find(m => m.role === 'user');
        histories.push({
          key,
          domain: 'Global Session',
          sessionId: '__locked__',
          tabId: null,
          isLocked: true,
          lastUpdated: data.lastUpdated || 0,
          messageCount: data.messages.length,
          lastMessage: lastUser?.content || '',
          searchText
        });
        continue;
      }

      // New format: snn_chat_history_{tabId}_{sessionId}
      // Old format: snn_chat_history_{domain}_{sessionId}
      const suffix = key.replace('snn_chat_history_', '');
      // Split carefully: session IDs (timestamp_random) contain underscores.
      // Old format: {domain}_{sessionId}  — domain has dots, sessionId has no underscores
      // New format: {tabId}_{timestamp}_{random} — tabId is numeric, sessionId has 1 underscore
      // Strategy: if the first segment is purely numeric (tabId), join the last 2 as sessionId.
      const parts = suffix.split('_');
      let sessionId, domainOrTabId;
      if (/^\d+$/.test(parts[0])) {
        // New format: tabId is first segment, sessionId is last two segments
        domainOrTabId = parts[0];
        sessionId = parts.slice(1).join('_');
      } else {
        // Old format: domain may contain underscores; sessionId is last segment only
        sessionId = parts.pop();
        domainOrTabId = parts.join('_');
      }

      // Determine if this is a tabId (numeric) or domain (string with dots)
      const isTabId = /^\d+$/.test(domainOrTabId);
      const domain = data.domain || (isTabId ? '(tab ' + domainOrTabId + ')' : domainOrTabId);

      const lastUser = [...data.messages].reverse().find(m => m.role === 'user');
      histories.push({
        key,
        domain,
        sessionId,
        tabId: isTabId ? parseInt(domainOrTabId) : null,
        isLocked: false,
        lastUpdated: data.lastUpdated || 0,
        messageCount: data.messages.length,
        lastMessage: lastUser?.content || '',
        searchText
      });
    }
    histories.sort((a, b) => b.lastUpdated - a.lastUpdated);
    return histories;
  }

  async switchSession(key, domain) {
    // A turn in flight for the session we're leaving is NOT stopped: it
    // keeps writing to its own session through its runtime, exactly as it
    // does across a tab switch. Switching back re-attaches to it.
    await this.saveChatHistory();
    this._resetLoadingState();

    // ── If loading the locked global session, enable Session Lock ──
    if (key === this._chatLockKey) {
      const data = await chrome.storage.local.get([key]);
      if (data[key]) {
        const session = data[key];
        this._setChatHistory(session.messages, key);
        this.currentDomain = session.domain || '';
        this.currentSessionId = '__locked__';
        this._historyKey = this._chatLockKey;
        this._chatLockEnabled = true;

        this.totalTokensUsed = 0;
        this._contextConsumedInSession = false;
        this.activeContext = null;
        await this._saveChatLockState();
        this._updateLockVisuals();
        this.restoreChat();
        this._syncRuntimeUI({ reattach: true });
        this.closeHistory();
        this.showToast('<i class="fas fa-lock"></i> Global session loaded');
        return;
      }
    }

    const data = await chrome.storage.local.get([key]);
    if (data[key]) {
      const session = data[key];

      // ── Opening a per-tab session turns Session Lock OFF ───────
      // _liveKey() hard-returns _chatLockKey while _chatLockEnabled is set
      // and ignores _historyKey entirely, so leaving the flag on here sent
      // every subsequent write for THIS conversation to the locked key:
      // it buried the global session under an unrelated per-tab chat, and
      // the session the user actually opened never received the new turn.
      // _isStaleTurn couldn't catch it either — both sides of that
      // comparison were the lock key, so the turn looked perfectly live.
      // Mirrors the branch above, where opening the global session row
      // turns the lock ON.
      const wasLocked = this._chatLockEnabled;
      if (wasLocked) {
        this._chatLockEnabled = false;
        await this._saveChatLockState();
      }

      this._setChatHistory(session.messages, key);
      this.currentDomain = session.domain || domain;
      this._updateLockVisuals();   // after currentDomain — it renders it
      // Adopt the stored tabId only if that tab is still the same page.
      // Sessions outlive their tabs and Chrome reissues the ids, so an
      // unchecked adopt pointed currentTabId at a dead tab — or at a live
      // tab showing something else entirely, which is where page-context
      // requests and agent actions would then be sent.
      // A panel pinned to one tab (per-tab panel mode) never re-targets.
      if (!this._pinnedTabId && session.tabId && session.tabId !== this.currentTabId) {
        try {
          const tab = await chrome.tabs.get(session.tabId);
          const host = tab?.url ? new URL(tab.url).hostname : '';
          if (host && host === (session.domain || '')) this.currentTabId = session.tabId;
        } catch (e) { /* tab is gone — stay on the tab we're actually on */ }
      }
      this.currentSessionId = this._extractSessionIdFromKey(key);
      this.historyKey = key;
      this.totalTokensUsed = 0;
      this._contextConsumedInSession = false;
      this.activeContext = null;
      this._sessionModel = session.sessionModel || null;
      this._modelLocked = (session.messages || []).length > 0;
      // Point the active-session pointer at what's now on screen. Without
      // this, closing and reopening the panel silently reverted to the
      // session that was live before the user picked this one.
      await this._saveActiveSessionPtr();
      this.restoreChat();
      this._syncRuntimeUI({ reattach: true });
      this.closeHistory();
      this.renderModelQuickSwitch();
      this.showToast(wasLocked
        ? '<i class="fas fa-lock-open"></i> Session unlocked — per-tab session loaded'
        : 'Session loaded');
    }
  }

  async deleteSession(key) {
    if (!confirm('Delete this chat session?')) return;
    // Deleting a session out from under a turn still in flight let that
    // turn's eventual save resurrect the record it just wrote to — stop it
    // first. With per-session runtimes a NON-live session can be busy too
    // (a task left running in another tab), so check by key, not liveness.
    // _liveKey(), not the historyKey getter — the two can name different
    // sessions, and the one that decides where writes land is _liveKey().
    const isLiveSession = this._liveKey() === key;
    await this._cancelBusyAgent('delete-session', { key });
    await chrome.storage.local.remove([key]);
    if (isLiveSession) {
      this._resetLoadingState();
      await this._resetToBlankSession();
    }
    this.renderHistory();
    this.showToast('Session deleted');
  }

  /**
   * Drop every trace of the session that was on screen and start a blank one.
   *
   * Clearing chatHistory and the DOM was not enough on its own: _historyKey
   * still named the record that had just been removed, so the next save
   * recreated it, and the active-session pointer still pointed there, so a
   * reopen resurrected it too. _modelLocked also stayed set, which left the
   * user unable to pick a model in a chat with no messages in it.
   *
   * Under Session Lock the key is fixed and stays — a cleared locked session
   * is still the locked session.
   */
  async _resetToBlankSession() {
    this.chatHistory = [];
    this.totalTokensUsed = 0;
    this.totalCost = 0;
    this.activeContext = null;
    this._contextConsumedInSession = false;
    this._sessionModel = null;
    this._modelLocked = false;
    if (!this._chatLockEnabled) {
      this.currentSessionId = this.generateId();
      this._historyKey = `snn_chat_history_${this.currentTabId || 'unknown'}_${this.currentSessionId}`;
    }
    await chrome.storage.session.remove([SNNSidePanel.ACTIVE_SESSION_PTR]);
    this._clearChatMessages();
    this.els.welcomeScreen.style.display = '';
    this.els.tokenCounter.style.display = 'none';
    this.refreshActiveContext();
    await this.renderModelQuickSwitch();
  }

  async clearAllHistory() {
    if (!confirm('Delete ALL chat history? This cannot be undone.')) return;
    await this._cancelBusyAgent('clear-all-history', { all: true });
    const all = await chrome.storage.local.get(null);
    const keys = Object.keys(all).filter(k => k.startsWith('snn_chat_history_'));
    await chrome.storage.local.remove(keys);
    this._resetLoadingState();
    await this._resetToBlankSession();
    if (this.els.historyOverlay.classList.contains('visible')) this.renderHistory();
    this.showToast('All history cleared');
  }

  async exportHistory() {
    const all = await chrome.storage.local.get(null);
    let out = 'SNN Chat History Export\n' + '='.repeat(60) + '\n\n';
    for (const key in all) {
      if (!key.startsWith('snn_chat_history_')) continue;
      const data = all[key];
      // Prefer stored domain, fallback to parsing key
      const domain = data.domain || key.replace('snn_chat_history_', '').split('_').slice(0, -1).join('_');
      out += `Domain: ${domain}\n${'-'.repeat(40)}\n`;
      data.messages?.forEach(m => {
        out += `[${m.role.toUpperCase()}] ${m.content}\n\n`;
      });
      out += '\n';
    }
    const blob = new Blob([out], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `snn-chat-export-${new Date().toISOString().split('T')[0]}.txt`;
    a.click();
    URL.revokeObjectURL(url);
    this.showToast('History exported!', 'success');
  }

  /**
   * Clear the chat messages container while preserving the welcome screen.
   * Using innerHTML = '' detaches the welcome screen from the DOM, so we
   * must re-attach it afterwards.
   */
  _clearChatMessages() {
    this.els.chatMessages.innerHTML = '';
    if (this.els.welcomeScreen) {
      this.els.chatMessages.appendChild(this.els.welcomeScreen);
      this.els.welcomeScreen.style.display = '';
    }
  }

  async restoreChat() {
    this._clearChatMessages();
    this.totalTokensUsed = 0;
    this.els.welcomeScreen.style.display = this.chatHistory.length === 0 ? '' : 'none';

    // Track if any message in this session already used context
    let hasContextMessage = false;

    // ── Grouping state for action group restoration ──────────
    // We accumulate agent-status + agent-action entries between
    // user/assistant messages and wrap them in collapsible groups.
    let groupState = null;        // null | 'building'
    let groupEntries = [];        // { type: 'status'|'action', msg }
    let groupFinalState = null;   // 'IDLE' | 'FAILED' | 'CANCELLED' | null

    const flushGroup = () => {
      if (groupEntries.length === 0) return;
      this._buildRestoredGroup(groupState, groupFinalState, groupEntries);
      groupState = null;
      groupEntries = [];
      groupFinalState = null;
    };

    for (let i = 0; i < this.chatHistory.length; i++) {
      const msg = this.chatHistory[i];

      if (msg.role === 'user') {
        flushGroup();
        this.addMessage('user', msg.content, null, msg.context || null, msg.attachments || null);
        if (msg.context) hasContextMessage = true;
      } else if (msg.role === 'assistant') {
        flushGroup();
        // Cancellation markers exist purely so the NEXT turn's LLM history
        // shows the instruction was deliberately abandoned (otherwise the
        // model re-runs the whole task). The user already sees the
        // "Interrupted" status chip — don't render a second bubble saying so.
        //
        // A run stopped mid-answer keeps the text that had already streamed
        // in (partialText) — that part the user did see, so restore it.
        if (msg.cancelled && !msg.partialText) continue;
        this.addMessage('ai', msg.cancelled ? msg.partialText : msg.content, msg.tokenUsage);
        if (msg.reasoning) {
          const bubble = this.els.chatMessages.lastElementChild;
          bubble?.prepend(this._reasoningDetailsEl(msg.reasoning));
        }
      } else if (msg.role === 'agent-action') {
        // If no group is building yet, implicitly start one.
        // This handles edge cases where an action entry was saved
        // before the EXECUTING status entry (e.g. from older sessions).
        if (groupState !== 'building') {
          flushGroup();
          groupState = 'building';
        }
        groupEntries.push({ type: 'action', msg });
      } else if (msg.role === 'agent-reasoning') {
        // Same implicit-group handling as agent-action entries above.
        if (groupState !== 'building') {
          flushGroup();
          groupState = 'building';
        }
        groupEntries.push({ type: 'reasoning', msg });
      } else if (msg.role === 'agent-status') {
        const s = msg.state;

        // PARSING always renders outside (brief intro) — flush any prior group first
        if (s === 'PARSING' || s === 'PLANNING') {
          flushGroup();
          this._renderPersistedStatusEntry(msg);
          continue;
        }

        // EXECUTING starts a new group if not already building
        if (s === 'EXECUTING') {
          if (groupState !== 'building') {
            flushGroup();
            groupState = 'building';
          }
          groupEntries.push({ type: 'status', msg });
          continue;
        }

        // Intermediate states that go inside the group
        if (s === 'OBSERVING' || s === 'RETRYING' || s === 'REPORTING' || s === 'WAITING') {
          groupEntries.push({ type: 'status', msg });
          continue;
        }

        // Terminal states: IDLE closes group; FAILED/CANCELLED close group
        // and ALSO render outside so the error is visible.
        if (s === 'IDLE') {
          groupEntries.push({ type: 'status', msg });
          groupFinalState = 'IDLE';
          flushGroup();
          continue;
        }
        if (s === 'FAILED' || s === 'CANCELLED') {
          flushGroup();  // close any existing group first
          this._renderPersistedStatusEntry(msg); // show error outside
          continue;
        }

        // Fallback — any unknown state renders outside
        flushGroup();
        this._renderPersistedStatusEntry(msg);
      }
    }

    // Flush any remaining group at end of history
    flushGroup();

    // If any message already consumed context, mark session accordingly
    this._contextConsumedInSession = hasContextMessage;
    this.refreshActiveContext();
  }

  /**
   * Build a restored action group container from collected entries.
   * @param {string|null} groupState - 'building' or null
   * @param {string|null} finalState - 'IDLE', 'FAILED', 'CANCELLED', or null
   * @param {Array} entries - [{ type:'status'|'action', msg }]
   */
  _buildRestoredGroup(groupState, finalState, entries) {
    if (!entries || entries.length === 0) return;

    const group = document.createElement('div');
    group.className = 'snn-action-group';

    // Determine header appearance
    let iconHtml, headerText;
    const actionCount = entries.filter(e => e.type === 'action' &&
      (e.msg.status === 'ok' || e.msg.status === 'fail')).length;
    const countLabel = actionCount > 0 ? ` · ${actionCount} action${actionCount !== 1 ? 's' : ''}` : '';

    if (finalState === 'IDLE') {
      iconHtml = '<i class="fas fa-circle-check"></i>';
      headerText = `Completed${countLabel}`;
    } else if (finalState === 'FAILED') {
      iconHtml = '<i class="fas fa-triangle-exclamation"></i>';
      headerText = `Failed${countLabel}`;
    } else if (finalState === 'CANCELLED' || groupState === 'building') {
      iconHtml = '<i class="fas fa-xmark"></i>';
      headerText = 'Interrupted';
    } else {
      iconHtml = '<i class="fas fa-circle-check"></i>';
      headerText = `Completed${countLabel}`;
    }

    group.innerHTML = `
      <div class="snn-action-group-header">
        <span class="snn-action-group-chevron">▶</span>
        <span class="snn-action-group-header-icon">${iconHtml}</span>
        <span class="snn-action-group-header-text">${headerText}</span>
      </div>
      <div class="snn-action-group-body"></div>
    `;

    const header = group.querySelector('.snn-action-group-header');
    header.addEventListener('click', () => group.classList.toggle('expanded'));

    const body = group.querySelector('.snn-action-group-body');

    for (const entry of entries) {
      if (entry.type === 'action') {
        this._renderPersistedActionEntry(entry.msg, body);
      } else if (entry.type === 'reasoning') {
        this._renderPersistedReasoningEntry(entry.msg, body);
      } else {
        this._renderPersistedStatusEntry(entry.msg, body);
      }
    }

    this.els.chatMessages.appendChild(group);
  }

  /**
   * Render a persisted agent-action entry (survives tab switches).
   * @param {object} msg - the persisted action entry
   * @param {HTMLElement} [target] - optional container to append to (defaults to chatMessages)
   */
  _renderPersistedActionEntry(msg, target) {
    const container = target || this.els.chatMessages;
    const entry = document.createElement('div');
    entry.className = `snn-action-entry snn-action-${msg.status || 'info'}`;
    const icons = { start: '<i class="fas fa-play"></i>', ok: '<i class="fas fa-circle-check"></i>', fail: '<i class="fas fa-circle-xmark"></i>', info: '<i class="fas fa-circle-info"></i>', cancelled: '<i class="fas fa-arrow-left"></i>' };
    const icon = icons[msg.status] || '<i class="fas fa-circle"></i>';
    entry.innerHTML = `
      <div class="snn-action-entry-row">
        <span class="snn-action-entry-icon">${icon}</span>
        <span class="snn-action-entry-text">${this.escapeHtml(msg.description || '')}</span>
        ${msg.detail ? `<span class="snn-action-entry-detail">${this.escapeHtml(msg.detail)}</span>` : ''}
      </div>
      ${msg.code ? `
      <details class="snn-action-code-details">
        <summary class="snn-action-code-summary"><i class="fas fa-code"></i> View code</summary>
        <div class="snn-action-code-content">${this.escapeHtml(msg.code)}</div>
      </details>` : ''}
    `;
    container.appendChild(entry);
  }

  /**
   * Render a persisted agent-reasoning entry (survives tab switches).
   * Mirrors the collapsible "Thinking..." block from agent-ui.js addReasoningEntry.
   * @param {object} msg - the persisted reasoning entry
   * @param {HTMLElement} [target] - optional container to append to (defaults to chatMessages)
   */
  _renderPersistedReasoningEntry(msg, target) {
    const container = target || this.els.chatMessages;
    const entry = document.createElement('div');
    entry.className = 'snn-reasoning-entry';
    entry.innerHTML = `
      <details class="snn-reasoning-details" open>
        <summary class="snn-reasoning-summary">
          <span class="snn-reasoning-label">Thinking...</span>
        </summary>
        <div class="snn-reasoning-content">${this.escapeHtml(msg.text || '')}</div>
      </details>
    `;
    container.appendChild(entry);
  }

  /**
   * Render a persisted agent-status entry (survives tab switches).
   * Shows state transitions like "Analyzing your request..." in chat.
   * @param {object} msg - the persisted status entry
   * @param {HTMLElement} [target] - optional container to append to (defaults to chatMessages)
   */
  _renderPersistedStatusEntry(msg, target) {
    const container = target || this.els.chatMessages;
    // Inline status config — mirrors agent-ui.js _statusEntryConfig
    const configMap = {
      PARSING:   { icon: 'fa-magnifying-glass', cls: 'snn-status-parsing',   label: 'Analyzing your request...' },
      PLANNING:  { icon: 'fa-list-check',        cls: 'snn-status-planning',  label: 'Building action plan...' },
      EXECUTING: { icon: 'fa-bolt',              cls: 'snn-status-executing', label: 'Working...' },
      WAITING:   { icon: 'fa-hourglass-half',    cls: 'snn-status-waiting',   label: 'Waiting for page...' },
      OBSERVING: { icon: 'fa-eye',               cls: 'snn-status-observing', label: 'Checking result...' },
      RETRYING:  { icon: 'fa-arrows-rotate',     cls: 'snn-status-retrying',  label: 'Retrying...' },
      REPORTING: { icon: 'fa-chart-simple',       cls: 'snn-status-reporting', label: 'Compiling results...' },
      FAILED:    { icon: 'fa-triangle-exclamation', cls: 'snn-status-failed', label: 'Failed' },
      CANCELLED: { icon: 'fa-xmark',             cls: 'snn-status-cancelled', label: 'Cancelled' },
      IDLE:      { icon: 'fa-circle-check',      cls: 'snn-status-idle',      label: 'Done' }
    };
    const config = configMap[msg.state];

    if (!config) {
      // Fallback — render a generic status entry
      const entry = document.createElement('div');
      entry.className = 'snn-status-entry snn-status-info';
      entry.innerHTML = `
        <span class="snn-status-entry-icon"><i class="fas fa-circle-info"></i></span>
        <span class="snn-status-entry-text">${this.escapeHtml(msg.label || msg.state || '')}</span>
      `;
      container.appendChild(entry);
      return;
    }

    const entry = document.createElement('div');
    entry.className = `snn-status-entry ${config.cls}`;
    entry.innerHTML = `
      <span class="snn-status-entry-icon"><i class="fas ${config.icon}"></i></span>
      <span class="snn-status-entry-text">${this.escapeHtml(msg.label || config.label)}</span>
    `;
    container.appendChild(entry);
  }

  // ── Session Management ─────────────────────────────────────────

  /**
   * Key in chrome.storage.local that points to the currently-active
   * session key. This survives sidebar close/reopen so we always
   * restore the session the user was last working in — even if it
   * has fewer messages or an older timestamp than another session.
   */
  static ACTIVE_SESSION_PTR = 'snn_active_session';
  // Turns that may run at the same time across all sessions/tabs (API cost cap).
  static MAX_CONCURRENT_RUNS = 3;

  /**
   * Identifies the current browser run. Lives in storage.session, so it is
   * regenerated every restart — which is precisely the lifetime a tab id is
   * meaningful for. Stamped onto every session record so the tab-id scan in
   * loadMostRecentSession can tell "this tab's conversation" from "some
   * previous run's tab that happened to hold the same id".
   */
  static BROWSER_RUN_KEY = 'snn_browser_run';

  async _browserRunId() {
    if (this._runId) return this._runId;
    const data = await chrome.storage.session.get(SNNSidePanel.BROWSER_RUN_KEY);
    let id = data[SNNSidePanel.BROWSER_RUN_KEY];
    if (!id) {
      id = this.generateId();
      await chrome.storage.session.set({ [SNNSidePanel.BROWSER_RUN_KEY]: id });
    }
    // Two panels opening simultaneously could each generate one and the
    // later write wins. The cost is a missed auto-restore (falls back to a
    // fresh session), never a wrong one, so it isn't worth a lock.
    this._runId = id;
    return id;
  }

  get historyKey() {
    // Session Lock: use fixed key — same session across ALL tabs
    if (this._chatLockEnabled) return this._historyKey || this._chatLockKey;
    const tabId = this.currentTabId || 'unknown';
    return this._historyKey || `snn_chat_history_${tabId}_${this.currentSessionId}`;
  }
  set historyKey(v) { this._historyKey = v; }

  /**
   * Extract the original session ID from a storage key.
   * Key formats:
   *   New: snn_chat_history_{tabId}_{timestamp}_{random}
   *   Old: snn_chat_history_{domain}_{sessionId}
   * Session IDs generated by generateId() always contain one underscore.
   */
  _extractSessionIdFromKey(key) {
    const suffix = key.replace('snn_chat_history_', '');
    const parts = suffix.split('_');
    // New format: first segment is numeric tabId, rest is sessionId
    if (/^\d+$/.test(parts[0])) {
      return parts.slice(1).join('_');
    }
    // Old format: last segment is sessionId
    return parts.pop();
  }

  async loadMostRecentSession() {
    // Session Lock: load from the fixed locked-session key
    if (this._chatLockEnabled) {
      const data = await chrome.storage.local.get([this._chatLockKey]);
      if (data[this._chatLockKey]?.messages?.length) {
        const session = data[this._chatLockKey];
        this._historyKey = this._chatLockKey;
        this.currentSessionId = '__locked__';
        this._setChatHistory(session.messages, this._chatLockKey);
        this._sessionModel = session.sessionModel || null;
        this._modelLocked = session.messages.length > 0;
        this.restoreChat();
      }
      return;
    }
    if (!this.currentTabId) return;

    // ── First: check the active-session pointer ────────────────
    // This is the authoritative record of which session the user
    // was last working in. It survives sidebar close/reopen and
    // new-session creation (newSession writes it immediately).
    const ptrData = await chrome.storage.session.get([SNNSidePanel.ACTIVE_SESSION_PTR]);
    const activePtr = ptrData[SNNSidePanel.ACTIVE_SESSION_PTR];
    // Only trust the pointer if it belongs to THIS tab — prevents cross-tab session leakage
    if (activePtr?.key && activePtr.tabId === this.currentTabId) {
      const sessionData = await chrome.storage.local.get([activePtr.key]);
      const session = sessionData[activePtr.key];
      // Accept the session even if empty — newSession deliberately creates
      // sessions with messages: []. But require the array to be THERE: a
      // record without one is a partial write, and restoring it silently
      // swaps a real conversation for a blank chat. Falling through instead
      // lets the timestamp scan below recover the intact session.
      if (session && Array.isArray(session.messages)) {
        this._historyKey = activePtr.key;
        this.currentSessionId = this._extractSessionIdFromKey(activePtr.key);
        this._setChatHistory(session.messages, activePtr.key);
        this._sessionModel = session.sessionModel || null;
        this._modelLocked = (session.messages || []).length > 0;
        this.restoreChat();
        return;
      }
      // Pointer exists but the record is missing or malformed — clear the
      // stale pointer and fall through to normal discovery.
      await chrome.storage.session.remove([SNNSidePanel.ACTIVE_SESSION_PTR]);
    }

    // ── Fallback: discover most-recent session by timestamp ────
    // Restricted to records written during THIS browser run. A tab id only
    // identifies a conversation for as long as the browser keeps handing it
    // to the same tab: Chrome starts reissuing low ids after a restart, so
    // an unguarded prefix scan over permanent storage let a brand-new tab
    // inherit whatever conversation the previous run's tab 5 happened to
    // hold — a different site, on a different day, presented as this tab's
    // chat and appended to by the next message. This is the same hazard the
    // pointer above avoids by living in storage.session; the scan needs its
    // own guard because storage.local outlives the run.
    // Records with no stamp are pre-upgrade: they stay reachable through
    // History, they just don't auto-restore into a tab that can't be shown
    // to be theirs.
    const runId = await this._browserRunId();
    const all = await chrome.storage.local.get(null);
    const tabSessions = [];
    const prefix = `snn_chat_history_${this.currentTabId}_`;
    for (const key in all) {
      if (key.startsWith(prefix) && all[key].messages?.length && all[key].browserRun === runId) {
        tabSessions.push({ key, lastUpdated: all[key].lastUpdated || 0, messages: all[key].messages });
      }
    }
    if (tabSessions.length) {
      tabSessions.sort((a, b) => b.lastUpdated - a.lastUpdated);
      const recent = tabSessions[0];
      this._historyKey = recent.key;
      this.currentSessionId = this._extractSessionIdFromKey(recent.key);
      this._setChatHistory(recent.messages, recent.key);
      // Restore per-session model if saved
      this._sessionModel = null; this._modelLocked = false;
      const fullSession = all[recent.key];
      if (fullSession) {
        this._sessionModel = fullSession.sessionModel || null;
        this._modelLocked = (fullSession.messages || []).length > 0;
      }
      this.restoreChat();
      // Also write the pointer so future loads pick this session
      await this._saveActiveSessionPtr();
    }
  }

  /**
   * Persist a pointer to the currently-active session so it survives
   * sidebar close/reopen. Called after newSession and saveChatHistory
   * so the pointer always reflects reality.
   *
   * Deliberately in storage.session, not storage.local: the pointer is keyed
   * by tabId, and Chrome reuses tab IDs across browser restarts. A pointer
   * that outlived its browser session would match a *different* tab that
   * happened to inherit the same ID and load a stranger's conversation into
   * it. storage.session is cleared on restart, which is exactly the lifetime
   * a tabId-keyed record should have. Losing it costs nothing — the
   * timestamp scan in loadMostRecentSession rediscovers the session.
   */
  async _saveActiveSessionPtr() {
    const key = this._chatLockEnabled ? this._chatLockKey : this.historyKey;
    await chrome.storage.session.set({
      [SNNSidePanel.ACTIVE_SESSION_PTR]: { key, tabId: this.currentTabId, at: Date.now() }
    });
  }

  /**
   * Snapshot of the session a write should land in.
   *
   * Capture this BEFORE any await that could straddle a tab switch.
   * _onTabSwitched reassigns _historyKey (to null) and chatHistory (to a
   * fresh array), so a save that recomputes them afterwards writes the
   * WRONG messages under the WRONG key — either burying the old tab's
   * chat under the new tab's key, or overwriting the old session with
   * the new tab's empty array. Holding the key and the array reference
   * from before the switch makes a late write land where it belongs.
   */
  sessionRef() {
    return {
      key: this._chatLockEnabled ? this._chatLockKey : this.historyKey,
      messages: this.chatHistory,
      domain: this.currentDomain,
      tabId: this._chatLockEnabled ? null : this.currentTabId,
      sessionModel: this._sessionModel || null
    };
  }

  /**
   * Install a freshly-loaded message array as the live conversation.
   *
   * Use this instead of `this.chatHistory = ...` anywhere a session is being
   * LOADED (as opposed to deliberately cleared).
   *
   * The whole sendRef design rests on the panel and a running turn sharing
   * ONE array object — sessionRef() hands out the reference, and every write
   * the turn makes goes through it. _setupCrossPanelSync knows this and
   * mutates in place for exactly that reason. Plain reassignment here broke
   * it: a tab switch away from a running agent and back again reloaded the
   * same key from storage into a NEW array, so the run kept appending to the
   * old one while the panel held a copy frozen at the moment of the switch.
   * Both saved under the same key, so the panel's next save — the user's next
   * message — wrote its stale copy over everything the run had appended since.
   * The lost entries stayed on screen (the agent UI had painted them live),
   * so nothing about the moment looked wrong.
   *
   * When the run's ref points at the session being loaded, its array is the
   * authoritative one: it already contains everything storage has, plus
   * anything written since the read. Keep it and drop the copy.
   *
   * @param {Array} messages — the array just read out of storage
   * @param {string} key — the session key those messages belong to. Passed
   *        explicitly because callers set _historyKey after this runs.
   */
  _setChatHistory(messages, key) {
    const runRef = this._runtimes.get(key)?.ref;
    if (runRef && runRef.key === key && Array.isArray(runRef.messages)) {
      this.chatHistory = runRef.messages;
      return;
    }
    this.chatHistory = messages || [];
  }

  /** The session currently on screen — used to tell live writes from stale ones. */
  _liveKey() {
    return this._chatLockEnabled ? this._chatLockKey : this.historyKey;
  }

  /**
   * @param {object|null} ref — a sessionRef() captured earlier. Omit to
   *                            save whatever session is live right now.
   * @returns {Promise<boolean>} whether the write actually landed.
   */
  async saveChatHistory(ref = null) {
    const key = ref?.key || this._liveKey();
    const messages = ref?.messages || this.chatHistory;
    // A stale ref must never drag the active-session pointer backwards.
    const isLive = key === this._liveKey();
    // Latch the computed key so subsequent saves target the same session.
    // Only for the live session — latching a stale ref's key would point
    // the panel back at the session the user just navigated away from.
    if (isLive && !this._chatLockEnabled && !this._historyKey) {
      this._historyKey = key;
    }

    try {
      const browserRun = await this._browserRunId();
      await chrome.storage.local.set({
        [key]: {
          domain: ref ? ref.domain : this.currentDomain,
          tabId: ref ? ref.tabId : (this._chatLockEnabled ? null : this.currentTabId),
          lastUpdated: Date.now(),
          messages,
          // The on-screen session's model only belongs in the on-screen
          // session's record. A background turn saving its own session must
          // keep that session's model, not stamp the visible tab's onto it.
          sessionModel: isLive
            ? (this._sessionModel || null)
            : (this._runtimes.get(key)?.sessionModel ?? ref?.sessionModel ?? null),
          // Which browser run the tabId above was valid in — see
          // _browserRunId and the fallback scan in loadMostRecentSession.
          browserRun,
          // Lets _setupCrossPanelSync recognize a change event as our own
          // write and skip re-adopting what we just wrote ourselves.
          writer: this._instanceId
        }
      });
      // Keep the active-session pointer in sync so reopen always
      // restores this session (survives newSession + close/reopen).
      if (isLive) await this._saveActiveSessionPtr();
      this._lastSaveError = null;
      return true;
    } catch (err) {
      this._reportSaveFailure(err, key, messages.length);
      return false;
    }
  }

  /**
   * A save that fails silently is indistinguishable from a chat that was
   * never sent — the user loses the conversation with no way to tell why.
   * Surface it once, loudly, and keep the detail for the settings panel.
   * Throttled because agent runs fire many saves per second and a storage
   * outage would otherwise bury the UI in toasts.
   */
  _reportSaveFailure(err, key, messageCount) {
    this._lastSaveError = { message: err?.message || String(err), key, at: Date.now() };
    D.error('saveChatHistory FAILED', { key, messageCount, error: err?.message || String(err) });
    const now = Date.now();
    if (!this._lastSaveToastAt || now - this._lastSaveToastAt > 10000) {
      this._lastSaveToastAt = now;
      this.showToast('Chat could not be saved — this conversation may be lost', 'error');
    }
  }

  async newSession() {
    // New Chat means "start over here": stop the turn of the session we're
    // leaving. Otherwise it keeps acting (clicking, navigating) on this same
    // tab while the user starts something new on it.
    // See _isStaleTurn / _cancelBusyAgent.
    await this._cancelBusyAgent('new-session', { key: this._liveKey() });

    // Session Lock: just clear chat, keep same locked session
    if (this._chatLockEnabled) {
      if (this.chatHistory.length) await this.saveChatHistory();
      this._resetLoadingState();
      this.chatHistory = [];
      this.totalTokensUsed = 0;
      this._contextConsumedInSession = false;
      this.activeContext = null;
      this._sessionModel = null;
      this._modelLocked = false;
      // ── Persist the CLEARED session ───────────────────────────
      // Without this the clear only ever existed in memory, and which way
      // that hurt depended on what the user did next: reopening the panel
      // reloaded the old messages straight back out of _chatLockKey, and
      // unlocking wrote this empty array over them (the unlock path saves
      // unconditionally), destroying the global session with no undo.
      // Only sending a message made the clear real. The unlocked branch
      // below has always written its empty record for the same reason.
      await this.saveChatHistory();
      this._clearChatMessages();
      this.els.welcomeScreen.style.display = '';
      this.els.tokenCounter.style.display = 'none';
      this.refreshActiveContext();
      await this.renderQuickActions();
      await this.renderModelQuickSwitch();
      this.showToast('Chat cleared <i class="fas fa-lock"></i> session locked');
      return;
    }
    // ── Save old session first ────────────────────────────────
    if (this.chatHistory.length) await this.saveChatHistory();
    this._resetLoadingState();
    // ── Create brand-new session identity ─────────────────────
    this.currentSessionId = this.generateId();
    const tabId = this.currentTabId || 'unknown';
    this._historyKey = `snn_chat_history_${tabId}_${this.currentSessionId}`;
    this.chatHistory = [];
    this.totalTokensUsed = 0;
    this._contextConsumedInSession = false;
    this.activeContext = null;
    this._sessionModel = null;
    this._modelLocked = false;
    // ── Persist the empty session record so the pointer resolves ──
    // If we don't write this, loadMostRecentSession() sees an empty/missing
    // session, deletes the pointer, and falls back to the OLD session.
    // Routed through saveChatHistory rather than a raw set() so the record
    // carries the same `writer` and `browserRun` stamps as every other
    // write — a bare set() here produced the one record in the system that
    // our own cross-panel listener mistook for a foreign panel's write.
    // It also persists the pointer (isLive is true), so reopen lands here.
    await this.saveChatHistory();
    // ── Clear UI ──────────────────────────────────────────────
    this._clearChatMessages();
    this.els.welcomeScreen.style.display = '';
    this.els.tokenCounter.style.display = 'none';
    this.refreshActiveContext();
    await this.renderQuickActions();
    await this.renderModelQuickSwitch();
    this.showToast('New chat started');
  }

  /**
   * True when the reply about to be shown belongs to a session that is no
   * longer the one on screen, so its result no longer belongs on screen.
   *
   * Compares against the session KEY the turn was sent from (sendRef.key),
   * not the tab id. A tab switch is only one way the live session can
   * change — New Chat, loading a different session from History, and
   * toggling Session Lock all swap out _historyKey/_chatLockEnabled while
   * the tab itself stays the same, and a tab-id-only check missed exactly
   * those cases: the tab never changed, so "stale" was always false, and a
   * reply that finished after one of those actions rendered straight into
   * whatever (wrong) session was now on screen.
   */
  _isStaleTurn(sendRef) {
    return sendRef.key !== this._liveKey();
  }

  /**
   * Stop the turn(s) whose session is about to be destroyed. Only actions
   * that DELETE a session cancel now (deleting it, clearing all history):
   * a tab switch, New Chat, switching sessions and toggling Session Lock
   * just move the screen elsewhere, and the turn keeps writing to its own
   * session through its runtime — the same way it survives a tab switch.
   *
   * @param {string} reason
   * @param {{key?: string, all?: boolean}} which — one session's runtime,
   *        or every runtime.
   */
  async _cancelBusyAgent(reason, which = {}) {
    const targets = which.all
      ? this._busyRuntimes()
      : [this._runtimes.get(which.key)].filter(rt => rt && rt.busy);
    if (!targets.length) return;
    for (const rt of targets) this._cancelRuntime(rt, reason);
    // Brief pause to let cancellation propagate
    await new Promise(r => setTimeout(r, 100));
  }

  /** Cancel one runtime's turn: the agent loop and/or the plain-chat fetch. */
  _cancelRuntime(rt, reason = 'user') {
    if (!rt) return;
    if (rt.abortController) {
      rt.abortController.abort();
      rt.abortController = null;
    }
    if (rt.loop && rt.loop.isBusy) rt.loop.cancel(reason);
  }

  // ═══════════════════════════════════════════════════════════════
  // PER-SESSION RUNTIMES
  // One runtime per session key. A runtime owns everything that belongs
  // to a running turn, so several tabs can each run their own task and
  // the side panel just shows whichever session's runtime is on screen.
  // ═══════════════════════════════════════════════════════════════

  get _agentLoop() { return this._liveRuntime()?.loop || null; }
  get _agentUI() { return this._liveRuntime()?.ui || null; }

  /** The runtime of the session on screen (created on demand). */
  _liveRuntime() {
    return this._runtimeFor(this._liveKey());
  }

  _runtimeFor(key, create = true) {
    if (!key) return null;
    let rt = this._runtimes.get(key);
    if (!rt && create) {
      rt = this._createRuntime(key);
      this._runtimes.set(key, rt);
    }
    return rt || null;
  }

  _busyRuntimes() {
    return [...this._runtimes.values()].filter(rt => rt.busy);
  }

  _isRuntimeLive(rt) {
    return !!rt && rt.key === this._liveKey();
  }

  /** Drop idle runtimes of sessions that are not on screen. */
  _pruneRuntimes() {
    const live = this._liveKey();
    for (const [key, rt] of this._runtimes) {
      if (key !== live && !rt.busy && !rt.loop?.isBusy) this._runtimes.delete(key);
    }
  }

  _createRuntime(key) {
    const rt = {
      key,
      loop: null,
      ui: null,
      ref: null,               // sessionRef() of the turn in flight
      busy: false,             // a turn (agent or plain chat) is in flight
      abortController: null,   // plain-chat fetch of the turn in flight
      streamPartial: '',       // answer text received so far (saved on abort)
      liveText: '',            // live bubble text, kept while off screen
      liveReasoning: '',
      agentLive: null,         // live bubble DOM, only while on screen
      lastTokenUsage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cached_tokens: 0, cache_write_tokens: 0 },
      liveTokens: 0,           // tokens/cost this turn has used so far
      liveCost: 0,
      sessionModel: null,      // model override of the session that started the turn
      lastScreenshot: null,
      domain: '',
      tabId: null,
    };
    rt.host = this._makeRuntimeHost(rt);
    if (this._agentClassesReady) {
      rt.loop = new SNNAgentLoop(rt.host);
      rt.ui = new SNNAgentUI(rt.host);
      this._wireAgentCallbacks(rt);
    }
    return rt;
  }

  /**
   * The object a runtime's SNNAgentLoop / SNNAgentUI see as `sp`.
   *
   * It is the panel itself, except for the fields that belong to ONE turn:
   * those resolve to the runtime, so a loop running for tab A never reads
   * or writes the state of tab B that happens to be on screen. Methods are
   * bound to the real panel.
   */
  _makeRuntimeHost(rt) {
    const sp = this;
    const fields = {
      _agentLoop: { get: () => rt.loop },
      _agentUI: { get: () => rt.ui },
      chatHistory: { get: () => (rt.ref ? rt.ref.messages : sp.chatHistory) },
      _sessionModel: { get: () => (rt.ref ? rt.sessionModel : sp._sessionModel) },
      lastTokenUsage: { get: () => rt.lastTokenUsage, set: (v) => { rt.lastTokenUsage = v; } },
      _lastScreenshot: {
        get: () => rt.lastScreenshot,
        set: (v) => {
          rt.lastScreenshot = v;
          if (sp._isRuntimeLive(rt)) sp._lastScreenshot = v; // vision follow-ups on screen
        }
      },
      sessionRef: { get: () => () => rt.ref || sp.sessionRef() },
      _recordLiveUsage: { get: () => (usage) => sp._recordRuntimeUsage(rt, usage) },
      _resetLiveUsage: {
        get: () => () => {
          rt.liveTokens = 0;
          rt.liveCost = 0;
          if (sp._isRuntimeLive(rt)) sp._resetLiveUsage();
        }
      },
    };
    const has = Object.prototype.hasOwnProperty;
    return new Proxy(sp, {
      get(target, prop) {
        if (has.call(fields, prop)) return fields[prop].get();
        const v = target[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      },
      set(target, prop, value) {
        if (has.call(fields, prop)) {
          if (fields[prop].set) fields[prop].set(value);
          return true;
        }
        target[prop] = value;
        return true;
      },
    });
  }

  /**
   * A turn's token usage goes to ITS session. The visible counter only moves
   * when that session is the one on screen; otherwise the usage is kept on
   * the runtime and folded in if the user switches back mid-turn.
   */
  _recordRuntimeUsage(rt, usage) {
    if (!usage) return;
    const prompt = usage.prompt_tokens || 0;
    const completion = usage.completion_tokens || 0;
    const total = prompt + completion;
    if (total <= 0) return;
    const cost = this._calcMessageCost({ prompt_tokens: prompt, completion_tokens: completion, cost: this._reportedCost(usage) });
    rt.liveTokens += total;
    if (cost !== null) rt.liveCost += cost;
    if (this._isRuntimeLive(rt)) this._recordLiveUsage(usage);
  }

  /**
   * End a turn's on-screen state — only if its session is on screen. A turn
   * finishing in the background must not reset another tab's UI.
   */
  _endTurn(sendRef) {
    if (!this._isStaleTurn(sendRef)) this._resetLoadingState();
  }

  /**
   * Make the screen match the on-screen session's runtime: Stop button +
   * Escape when its turn is running, Send otherwise. With reattach (after
   * a tab/session switch) it also folds the running turn's tokens into the
   * restored totals and redraws its live answer bubble.
   */
  _syncRuntimeUI({ reattach = false } = {}) {
    const rt = this._runtimes.get(this._liveKey());
    const busy = !!(rt && (rt.busy || rt.loop?.isBusy));
    this.isLoading = busy;
    if (busy) this._setSendBtnToStop();
    else this._setSendBtnToSend();

    if (busy && reattach) {
      // restoreChat() rebuilt the totals from saved messages, and the turn's
      // answer is not saved yet: add what it has used so far, and mark it as
      // already counted so the final token line doesn't add it twice.
      if (rt.liveTokens > 0) {
        this.totalTokensUsed += rt.liveTokens;
        this.totalCost += rt.liveCost;
        this._liveCountedTokens = rt.liveTokens;
        this._liveCountedCost = rt.liveCost;
        this.updateTokenCounter();
      }
      if (rt.liveText?.trim() || rt.liveReasoning) {
        const live = this._agentLiveEl(rt);
        if (live) {
          live.text = rt.liveText || '';
          live.reasoning = rt.liveReasoning || '';
          // Paint now, not on the next frame: the user just switched here
          // and should see the answer so far immediately.
          if (live.reasoning) {
            live.reasoningEl.hidden = false;
            live.reasoningEl.querySelector('.snn-reasoning-content').textContent = live.reasoning;
          }
          if (live.text) live.contentDiv.innerHTML = this.parseMarkdown(live.text) + '<span class="sp-cursor">|</span>';
          this.smartScrollToBottom();
        }
      }
    }
    this._pruneRuntimes();
    this._renderBgTasks();
  }

  /**
   * Header chip: tasks running in OTHER sessions. Click it to list them,
   * with a button to jump to each one's tab and a button to stop it.
   */
  _renderBgTasks() {
    const live = this._liveKey();
    const others = this._busyRuntimes().filter(rt => rt.key !== live);
    let chip = document.getElementById('sp-bg-tasks');
    if (!others.length) {
      if (chip) chip.remove();
      this._closeBgTasksMenu();
      return;
    }
    if (!chip) {
      chip = document.createElement('button');
      chip.id = 'sp-bg-tasks';
      chip.type = 'button';
      chip.className = 'sp-bg-tasks';
      chip.addEventListener('click', (e) => {
        e.stopPropagation();
        if (document.getElementById('sp-bg-tasks-menu')) this._closeBgTasksMenu();
        else this._openBgTasksMenu();
      });
      const anchor = this.els.tabDomain;
      if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(chip, anchor.nextSibling);
      else document.body.appendChild(chip);
    }
    const label = others.length === 1
      ? `Working on ${others[0].domain || 'another tab'}`
      : `${others.length} tasks running`;
    chip.innerHTML = `<i class="fas fa-circle-notch fa-spin"></i> ${this.escapeHtml(label)}`;
    chip.title = 'Tasks running in other tabs: click to view, switch to, or stop them';
    if (document.getElementById('sp-bg-tasks-menu')) this._openBgTasksMenu(); // refresh contents
  }

  _openBgTasksMenu() {
    this._closeBgTasksMenu();
    const live = this._liveKey();
    const others = this._busyRuntimes().filter(rt => rt.key !== live);
    if (!others.length) return;
    const menu = document.createElement('div');
    menu.id = 'sp-bg-tasks-menu';
    menu.className = 'sp-bg-tasks-menu';
    for (const rt of others) {
      const row = document.createElement('div');
      row.className = 'sp-bg-task-row';
      const name = document.createElement('span');
      name.className = 'sp-bg-task-name';
      name.textContent = rt.domain || 'Another tab';
      const go = document.createElement('button');
      go.type = 'button';
      go.className = 'sp-bg-task-btn';
      go.textContent = 'Go';
      go.title = 'Switch to this tab';
      go.disabled = !rt.tabId;
      go.addEventListener('click', async (e) => {
        e.stopPropagation();
        this._closeBgTasksMenu();
        try {
          const tab = await chrome.tabs.update(rt.tabId, { active: true });
          if (tab?.windowId) await chrome.windows.update(tab.windowId, { focused: true });
        } catch (_) {
          this.showToast('That tab is no longer open', 'warning');
        }
      });
      const stop = document.createElement('button');
      stop.type = 'button';
      stop.className = 'sp-bg-task-btn sp-bg-task-stop';
      stop.textContent = 'Stop';
      stop.title = 'Stop this task';
      stop.addEventListener('click', (e) => {
        e.stopPropagation();
        this._cancelRuntime(rt, 'user');
        this.showToast(`Stopped task on ${this.escapeHtml(rt.domain || 'other tab')}`);
        this._closeBgTasksMenu();
      });
      row.append(name, go, stop);
      menu.appendChild(row);
    }
    const chip = document.getElementById('sp-bg-tasks');
    (chip?.parentNode || document.body).appendChild(menu);
    if (chip) {
      const r = chip.getBoundingClientRect();
      menu.style.top = `${r.bottom + 4}px`;
      menu.style.left = `${Math.max(4, r.left)}px`;
    }
    this._bgMenuOutside = (ev) => {
      if (!menu.contains(ev.target)) this._closeBgTasksMenu();
    };
    setTimeout(() => document.addEventListener('click', this._bgMenuOutside), 0);
  }

  _closeBgTasksMenu() {
    document.getElementById('sp-bg-tasks-menu')?.remove();
    if (this._bgMenuOutside) {
      document.removeEventListener('click', this._bgMenuOutside);
      this._bgMenuOutside = null;
    }
  }

  /**
   * Save whatever text streamed in before an abort. Without this, cancelling
   * (or switching tabs) mid-stream left the session holding a question with
   * no answer, even though the partial reply was already on screen.
   */
  async _persistPartialReply(sendRef) {
    const rt = this._runtimes.get(sendRef.key);
    const partial = ((rt && rt.streamPartial) || '').trim();
    if (rt) rt.streamPartial = '';
    if (!partial) return;
    sendRef.messages.push({
      role: 'assistant',
      content: partial,
      tokenUsage: this.lastTokenUsage,
      partial: true
    });
    await this.saveChatHistory(sendRef);
  }

  /**
   * Reset the on-screen loading/UI state (send button, loading bubble).
   * UI only: it never aborts anything. Stopping a turn is _cancelRuntime's
   * job; a turn whose session leaves the screen keeps running in its runtime.
   */
  _resetLoadingState() {
    this.isLoading = false;
    this._setSendBtnToSend();
    this.removeLoadingMsg();
    // Flush any context-menu intent that arrived while we were busy
    this._checkContextMenuIntent();
  }

  // ── Session Lock ──────────────────────────────────────────────

  /**
   * Load Session Lock state from persistent storage.
   * Called once during init(), BEFORE loadMostRecentSession().
   */
  async _loadChatLockState() {
    const { snn_chat_lock } = await chrome.storage.sync.get('snn_chat_lock');
    if (snn_chat_lock) {
      this._chatLockEnabled = true;
      this._historyKey = this._chatLockKey;
      this.currentSessionId = '__locked__';
      this._updateLockVisuals();
    }
  }

  /**
   * Persist Session Lock state to sync storage so it survives
   * browser restarts and side panel reopenings.
   */
  async _saveChatLockState() {
    if (this._chatLockEnabled) {
      await chrome.storage.sync.set({ snn_chat_lock: true });
    } else {
      await chrome.storage.sync.remove('snn_chat_lock');
    }
  }

  /**
   * Toggle Session Lock on/off.
   * LOCKING: saves current session, switches to unified locked session.
   * UNLOCKING: saves locked session, switches back to per-tab mode.
   */
  async _toggleChatLock() {
    // No cancel: a turn in flight keeps its own sessionRef (key + array), so
    // flipping which key is on screen can't redirect its writes. It carries
    // on in the background and _syncRuntimeUI() below re-attaches if needed.
    const wasLocked = this._chatLockEnabled;

    if (!wasLocked) {
      // ═══ LOCKING: save current → switch to unified session ═══
      // Save BEFORE flipping the flag. saveChatHistory()'s key comes from
      // _liveKey(), which reads _chatLockEnabled — flip first and this
      // save resolves to _chatLockKey instead of the outgoing per-tab
      // key, silently overwriting (and destroying) whatever locked-session
      // history already existed with this tab's conversation.
      if (this.chatHistory.length) await this.saveChatHistory();
      this._resetLoadingState();
      this._chatLockEnabled = true;

      const data = await chrome.storage.local.get([this._chatLockKey]);
      if (data[this._chatLockKey]?.messages?.length) {
        // Restore existing locked session
        const session = data[this._chatLockKey];
        this._setChatHistory(session.messages, this._chatLockKey);
        this._sessionModel = session.sessionModel || null;
        this._modelLocked = session.messages.length > 0;
        this.restoreChat();
      } else {
        // Start fresh in locked mode
        this.chatHistory = [];
        this._sessionModel = null;
        this._modelLocked = false;
        this._clearChatMessages();
        this.els.welcomeScreen.style.display = '';
      }

      this.currentSessionId = '__locked__';
      this._historyKey = this._chatLockKey;
      this._contextConsumedInSession = false;
      this.totalTokensUsed = 0;
      this.els.tokenCounter.style.display = 'none';
      this._updateLockVisuals();
      await this.renderModelQuickSwitch();
      this.showToast('<i class="fas fa-lock"></i> Session Locked — one session across all tabs');
    } else {
      // ═══ UNLOCKING: save locked → back to per-tab ═══
      // Still locked at this point (flag not flipped yet), so this save's
      // _liveKey() correctly resolves to _chatLockKey — the same ordering
      // fix as the locking branch above.
      await this.saveChatHistory();
      this._resetLoadingState();
      this._chatLockEnabled = false;

      this.currentSessionId = this.generateId();
      this._historyKey = null;
      this.chatHistory = [];
      this._clearChatMessages();
      this.els.welcomeScreen.style.display = '';
      this.els.tokenCounter.style.display = 'none';
      this._sessionModel = null;
      this._modelLocked = false;

      // Clear the active-session pointer so we fall back to
      // per-tab timestamp discovery (not the locked session).
      await chrome.storage.session.remove([SNNSidePanel.ACTIVE_SESSION_PTR]);

      await this.loadMostRecentSession();
      this._updateLockVisuals();
      await this.renderModelQuickSwitch();
      this.showToast('<i class="fas fa-lock-open"></i> Session Unlocked — per-tab sessions restored');
    }

    this._syncRuntimeUI({ reattach: true });
    await this._saveChatLockState();
  }

  /**
   * Shared cleanup after sendMessage completes (agent or plain chat path).
   * Resets loading state, clears context, re-focuses input.
   */
  /**
   * Render any thrown error as the standard error card. Falls back to a
   * plain message bubble only if the agent UI isn't up yet, so an error
   * can never be swallowed.
   */
  showErrorCard(error, step = null) {
    const data = { error: this.categorizeApiError(error), step, totalAttempts: 1 };
    if (this._agentUI) {
      this._agentUI.renderErrorCard(data);
    } else {
      this.addMessage('ai', `Error: ${error?.message || 'Unknown error'}`);
    }
  }

  _finishSendMessage() {
    // Clear active context after sending (selection consumed)
    if (this.selection) {
      this.clearSelection(); // calls refreshActiveContext() internally
    } else {
      this.activeContext = null;
      this.refreshActiveContext();
    }

    this.isLoading = false;
    this._setSendBtnToSend();
    this.els.userInput.focus();

    // Flush any context-menu intent that arrived while we were loading
    this._checkContextMenuIntent();
  }

  // ── Send Button Toggle (Send ↔ Stop) ──────────────────────────

  /** Switch the send button to a stop button while generating. */
  _setSendBtnToStop() {
    const btn = this.els.sendBtn;
    if (!btn) return;
    btn.classList.add('sp-stop-btn');
    btn.innerHTML = '<i class="fas fa-stop"></i> Stop';
    btn.disabled = false;
  }

  /** Restore the send button after generation finishes. */
  _setSendBtnToSend() {
    const btn = this.els.sendBtn;
    if (!btn) return;
    btn.classList.remove('sp-stop-btn');
    btn.innerHTML = 'Send';
    btn.disabled = false;
  }

  /**
   * Stop/cancel the current generation or agent run immediately.
   * Called when the user clicks the stop button or presses Escape
   * while the agent or plain-chat fetch is in progress.
   */
  _stopGeneration() {
    D.log('STOP generation requested by user');

    // 1+2. Abort the ON-SCREEN session's turn only (plain-chat fetch and/or
    // agent loop). Turns running for other tabs are stopped from the
    // header's "tasks running" menu instead.
    this._cancelRuntime(this._runtimes.get(this._liveKey()), 'user');

    // 3. Reset UI state
    this.isLoading = false;
    this._setSendBtnToSend();
    this.removeLoadingMsg();

    this.showToast('Stopped');
  }

  // ═══════════════════════════════════════════════════════════════
  // AGENT LOOP INTEGRATION
  // ═══════════════════════════════════════════════════════════════

  /**
   * Build an augmented system prompt that tells the LLM what SNN can do.
   * This prevents the LLM from saying "I can't click/interact with the page."
   */
  _getAugmentedSystemPrompt(basePrompt) {
    // Core identity + user's custom touch (if any) + base system prompt
    const identity = this._agentPromptCache || this._getDefaultAgentPrompt();
    const parts = [identity];
    // Only add base prompt if it's meaningfully different from identity
    const base = basePrompt || 'You are a helpful AI assistant. Be concise and accurate.';
    if (base !== identity) parts.push(base);
    // Appended unconditionally, NOT folded into the identity stamp: a user who
    // sets a custom instruction replaces `identity` wholesale, and the chat
    // path renders mermaid just like the agent path does — so this has to
    // survive that replacement.
    parts.push(MERMAID_PROMPT);
    return parts.join('\n\n');
  }

  // ═══════════════════════════════════════════════════════════════
  // PROMPT CACHING
  // ═══════════════════════════════════════════════════════════════
  // Providers cache a prompt PREFIX and only re-read what changed after it.
  // That makes message ORDER load-bearing: anything that changes per turn
  // (page content, the user's question) must sit AFTER anything that doesn't
  // (system prompt, settled history). Get it backwards and the cacheable
  // prefix collapses to nothing and every call is billed in full.

  /**
   * Does this model require explicit cache_control breakpoints?
   *
   * OpenRouter splits providers into two camps. OpenAI, DeepSeek, Grok and
   * Groq cache automatically and ignore cache_control entirely. Anthropic,
   * Qwen and Gemini cache ONLY where a breakpoint is placed — with no
   * breakpoint they re-read the whole prompt at full price on every call.
   */
  _modelNeedsCacheBreakpoints(modelId) {
    return /anthropic|claude|gemini|qwen|alibaba/i.test(modelId || '');
  }

  /**
   * Smallest prefix worth spending a breakpoint on, in characters.
   *
   * Below the provider's minimum the breakpoint is silently ignored — no
   * error, just no cache — while still counting against Anthropic's cap of
   * four. So gate on it rather than marking every block hopefully.
   */
  _cacheMinChars(modelId) {
    const id = (modelId || '').toLowerCase();
    let minTokens = 1024;
    if (/opus/.test(id)) minTokens = 4096;
    else if (/haiku-3/.test(id)) minTokens = 2048;
    else if (/gemini/.test(id) && !/flash/.test(id)) minTokens = 4096;
    return minTokens * 3.5; // rough chars-per-token
  }

  /**
   * Mark a message as the end of a cacheable prefix.
   *
   * `prefixChars` is the size of EVERYTHING up to and including this message,
   * not of the message itself — what the provider's minimum applies to is the
   * whole prefix, so a short trailing history message can still be a perfectly
   * good breakpoint. No-op for auto-caching providers, which ignore the field.
   */
  _withCacheBreakpoint(msg, modelId, prefixChars) {
    if (!this._modelNeedsCacheBreakpoints(modelId)) return msg;
    if (typeof msg.content !== 'string') return msg;
    if ((prefixChars ?? msg.content.length) < this._cacheMinChars(modelId)) return msg;
    return {
      ...msg,
      content: [{ type: 'text', text: msg.content, cache_control: { type: 'ephemeral' } }]
    };
  }

  /**
   * The slice of history to send, chosen so the prefix stays byte-identical
   * across consecutive turns.
   *
   * A plain slice(-N) shifts by one message every turn once history passes N,
   * which invalidates the cached prefix on EVERY call — exactly the long
   * conversations where caching would pay the most. Here the cut point only
   * advances in whole blocks: it holds still for several turns, then jumps.
   * The window breathes between keepMin and keepMax instead of sitting at a
   * fixed N, which is the price of a stable prefix and a cheap one.
   */
  _stableHistoryWindow(history, keepMax = 16, keepMin = 8) {
    if (history.length <= keepMax) return history;
    const step = keepMax - keepMin;
    const start = Math.ceil((history.length - keepMax) / step) * step;
    return history.slice(start);
  }

  /**
   * Build the message array for a plain (non-agent) chat turn.
   *
   * Shared by callAPI and streamResponse, which had drifted into two near
   * copies of the same logic. Page content used to be concatenated onto the
   * system prompt itself — which made the system prompt volatile and left
   * nothing at all cacheable.
   */
  _buildChatMessages(systemPrompt, context, contextType, message, model, sendRef = null) {
    let userMessage = message;
    if (context && contextType === 'selection') {
      systemPrompt += '\nFocus on the user\'s selected text.';
    }

    const messages = [
      this._withCacheBreakpoint({ role: 'system', content: systemPrompt }, model, systemPrompt.length)
    ];

    // sendRef.messages, not this.chatHistory: sendMessage captured the ref
    // before any await, and a tab switch between there and here reassigns
    // chatHistory to the other tab's conversation. Reading live state sent
    // the model the wrong chat as context, and left the dedupe below unable
    // to match the trailing entry — so the question went twice.
    const source = sendRef?.messages || this.chatHistory || [];
    const history = this._stableHistoryWindow(
      source.filter(m => m.role === 'user' || m.role === 'assistant')
    ).map(m => ({ role: m.role, content: m.content }));

    // sendMessage pushes the current turn to chatHistory BEFORE calling us, so
    // the trailing entry is this same message — it gets re-added below with the
    // context attached. Dropping it here avoids sending the user's question
    // twice, which the old slice(-8) + append did on every context-free turn.
    const lastHist = history[history.length - 1];
    if (lastHist && lastHist.role === 'user' && lastHist.content === message) history.pop();

    for (const hm of history) messages.push(hm);

    if (messages.length > 1) {
      const prefixChars = messages.reduce((n, m) => n + this._msgChars(m), 0);
      messages[messages.length - 1] =
        this._withCacheBreakpoint(messages[messages.length - 1], model, prefixChars);
    }

    // Volatile context rides on the trailing user turn — last position, where
    // it cannot invalidate anything above it.
    if (context && contextType === 'selection') {
      userMessage = `[Selected text: "${context}"]\n\n${message}`;
    } else if (context && (contextType === 'page' || contextType === 'files')) {
      userMessage = `[Page content for reference]\n\n${context}\n\n─────────\n\n${message}`;
    }

    messages.push({ role: 'user', content: userMessage });
    return { messages, userMessage };
  }

  /**
   * Character weight of one message. Content may be a plain string, or an
   * array of blocks once a cache breakpoint or an image is attached.
   */
  _msgChars(m) {
    const c = m?.content;
    if (typeof c === 'string') return c.length;
    if (!Array.isArray(c)) return 500;
    return c.reduce((n, b) => n + (typeof b?.text === 'string' ? b.text.length : 500), 0);
  }

  /**
   * Share of the prompt served from cache, as a display string.
   * Returns null when there is nothing meaningful to show.
   */
  _cacheHitRate(usage) {
    const prompt = usage?.prompt_tokens || 0;
    if (!prompt) return null;
    const cached = usage?.cached_tokens || 0;
    return Math.round((100 * cached) / prompt) + '%';
  }

  /** Normalize the cache fields OpenRouter reports across provider shapes. */
  _readCacheUsage(usage) {
    if (!usage) return { cached: 0, written: 0 };
    return {
      cached: usage.prompt_tokens_details?.cached_tokens || usage.cached_tokens || 0,
      written: usage.cache_creation_input_tokens
        || usage.prompt_tokens_details?.cache_write_tokens || 0
    };
  }

  /**
   * Return a Set of supported input modalities for the given model.
   * Reads architecture.input_modalities from cached OpenRouter model data.
   * Falls back to name-based heuristics for uncached models.
   * @returns {Set<string>} e.g. Set { 'text', 'image', 'audio', 'video', 'file' }
   */
  _getModelInputModalities(modelId) {
    const result = new Set(['text']); // text is always supported
    if (!modelId) return result;

    // 1) Authoritative: cached OpenRouter model data
    const cached = this._modelsData?.[modelId] || this._selectedModelInfo;
    const modalities = cached?.architecture?.input_modalities || null;
    if (Array.isArray(modalities) && modalities.length > 0) {
      for (const mod of modalities) {
        const raw = String(mod).toLowerCase().trim();
        if (/image|vision/i.test(raw)) result.add('image');
        else if (/audio/i.test(raw)) result.add('audio');
        else if (/video/i.test(raw)) result.add('video');
        else if (/file|pdf|document/i.test(raw)) result.add('file');
      }
      return result;
    }

    // 2) Fallback heuristic for uncached models
    const m = modelId.toLowerCase();
    // Vision-capable models
    if (/gemini|gpt-4o|gpt-4\.1|gpt-4-vision|gpt-4-turbo|claude-3|claude-4|claude-sonnet|claude-opus|llava|pixtral|vision|multimodal|qwen.*vl|grok-2-vision/i.test(m)) {
      result.add('image');
      result.add('file');
    }
    // Audio-capable models (GPT-4o-audio, Gemini with audio)
    if (/gpt-4o-audio|gemini|gpt-4o/i.test(m)) result.add('audio');
    // Video-capable models (Gemini)
    if (/gemini/i.test(m)) result.add('video');
    return result;
  }

  /**
   * Check if a model supports image/vision input.
   * Delegates to _getModelInputModalities. Kept for backward compat with agent-loop.
   */
  _modelSupportsVision(modelId) {
    return this._getModelInputModalities(modelId).has('image');
  }

  // ── Limit helpers ──────────────────────────────────────────────
  /** Get per-type max bytes; falls back to generic 'file' limit. */
  _getMaxBytesForType(type) {
    return this._FILE_LIMITS[type] || this._FILE_LIMITS.file || 8 * 1024 * 1024;
  }

  /** Get max count of attachments per type. */
  _getMaxCountForType(type) {
    if (type === 'video') return this._MAX_ATTACHMENTS_VIDEO || 1;
    return this._MAX_ATTACHMENTS_TOTAL || 6;
  }

  // ── Dynamic attach button ──────────────────────────────────────
  /**
   * Update the attach button title, visibility, and file input accept
   * based on the currently selected model's input modalities.
   */
  _refreshAttachButton(modelId) {
    const btn = this.els.attachBtn;
    const input = this.els.attachInput;
    if (!btn || !input) return;

    const mods = this._getModelInputModalities(modelId);
    const hasImage = mods.has('image');
    const hasAudio = mods.has('audio');
    const hasVideo = mods.has('video');
    const hasFile  = mods.has('file');

    // Build accept string
    const acceptParts = [];
    if (hasImage) acceptParts.push('image/*');
    if (hasAudio) acceptParts.push('audio/*');
    if (hasVideo) acceptParts.push('video/*');
    if (hasFile || hasImage) {
      acceptParts.push('.pdf');
    }
    // Always allow text files
    acceptParts.push('.txt,.md,.csv,.json,.log,.html,.htm,.xml,.js,.ts,.css,.py,.rb,.go,.rs,.java,.c,.cpp,.h,.yml,.yaml');

    input.setAttribute('accept', acceptParts.join(','));

    // Only hide for text-only models (no image, audio, video, or file)
    const hasAnyAttachment = hasImage || hasAudio || hasVideo || hasFile;
    btn.style.display = hasAnyAttachment ? '' : 'none';

    // Build descriptive title
    const supported = [];
    if (hasImage) supported.push('image');
    if (hasAudio) supported.push('audio');
    if (hasVideo) supported.push('video');
    if (hasFile)  supported.push('PDF');
    supported.push('text');
    btn.title = `Attach ${supported.join(', ')} or text file`;
  }

  /**
   * Inject multimodal content (images, audio, video) into the last user message
   * based on what the selected model supports.
   */
  _injectMultimodalContent(messages, userMessage, model) {
    const mods = this._getModelInputModalities(model);
    const parts = [{ type: 'text', text: userMessage || 'Please analyze the attached file(s).' }];
    let anyInjected = false;

    // ── Images ──
    const images = [];
    const pendingImg = this._pendingImageAttachments || [];
    for (const a of pendingImg) {
      if (a?.dataUrl) images.push(a.dataUrl);
    }
    if (this._lastScreenshot) {
      images.push(this._lastScreenshot);
      this._lastScreenshot = null;
    }
    if (images.length && mods.has('image')) {
      for (const url of images) {
        parts.push({ type: 'image_url', image_url: { url } });
      }
      anyInjected = true;
    } else if (images.length && !mods.has('image')) {
      this.showToast('Current model does not support vision — images not sent to the model.', 'warning');
    }

    // ── Audio ──
    const pendingAudio = this._pendingAudioAttachments || [];
    if (pendingAudio.length && mods.has('audio')) {
      for (const a of pendingAudio) {
        if (a?.dataUrl) {
          // Extract format from mime e.g. 'audio/mp3' → 'mp3'
          const fmt = (a.mime || 'audio/wav').split('/')[1] || 'wav';
          parts.push({
            type: 'input_audio',
            input_audio: { data: a.dataUrl, format: fmt }
          });
        }
      }
      anyInjected = true;
    } else if (pendingAudio.length && !mods.has('audio')) {
      this.showToast('Current model does not support audio input — audio not sent.', 'warning');
    }

    // ── Video ──
    const pendingVideo = this._pendingVideoAttachments || [];
    if (pendingVideo.length && mods.has('video')) {
      for (const v of pendingVideo) {
        if (v?.dataUrl) {
          const fmt = (v.mime || 'video/mp4').split('/')[1] || 'mp4';
          parts.push({
            type: 'input_video',
            input_video: { data: v.dataUrl, format: fmt }
          });
        }
      }
      anyInjected = true;
    } else if (pendingVideo.length && !mods.has('video')) {
      // Append as text note instead so the model at least knows about the file
      const names = pendingVideo.map(v => v.name).join(', ');
      this.showToast('Current model does not support video input — video info sent as text reference.', 'warning');
      parts.push({ type: 'text', text: `[Video file(s) attached but current model cannot process video: ${names}]` });
      anyInjected = true;
    }

    if (anyInjected) {
      messages[messages.length - 1] = { role: 'user', content: parts };
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // FILE ATTACHMENTS — pick / paste / drop images, PDFs, text files
  // ═══════════════════════════════════════════════════════════════
  _setupAttachmentHandlers() {
    if (!this.els.attachBtn || !this.els.attachInput) return;

    this.els.attachBtn.addEventListener('click', () => this.els.attachInput.click());
    this.els.attachInput.addEventListener('change', async (e) => {
      const files = Array.from(e.target.files || []);
      for (const f of files) await this._addAttachmentFile(f);
      this.els.attachInput.value = '';
    });

    // Paste images / files into the chat input
    this.els.userInput.addEventListener('paste', async (e) => {
      const items = Array.from(e.clipboardData?.items || []);
      const files = items
        .filter(i => i.kind === 'file')
        .map(i => i.getAsFile())
        .filter(Boolean);
      if (!files.length) return;
      e.preventDefault();
      for (const f of files) await this._addAttachmentFile(f);
    });

    // Drag & drop onto the input area
    const dropZone = document.querySelector('.sp-input-area') || this.els.userInput;
    ['dragenter', 'dragover'].forEach(evt => {
      dropZone.addEventListener(evt, (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropZone.classList.add('sp-drop-active');
      });
    });
    ['dragleave', 'drop'].forEach(evt => {
      dropZone.addEventListener(evt, (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropZone.classList.remove('sp-drop-active');
      });
    });
    dropZone.addEventListener('drop', async (e) => {
      const files = Array.from(e.dataTransfer?.files || []);
      for (const f of files) await this._addAttachmentFile(f);
    });
  }

  async _addAttachmentFile(file) {
    if (!file) return;
    const mime = file.type || '';
    const name = file.name || 'file';
    const lower = name.toLowerCase();

    // ── Classify file type ─────────────────────────────────────
    let type = 'file';
    if (mime.startsWith('image/') || /\\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(lower)) type = 'image';
    else if (mime.startsWith('audio/') || /\\.(mp3|wav|ogg|flac|m4a|aac|opus|weba|wma)$/i.test(lower)) type = 'audio';
    else if (mime.startsWith('video/') || /\\.(mp4|webm|mkv|avi|mov|wmv|flv|m4v|ogv|3gp)$/i.test(lower)) type = 'video';
    else if (mime === 'application/pdf' || lower.endsWith('.pdf')) type = 'pdf';
    else if (
      mime.startsWith('text/') ||
      /json|xml|javascript|typescript|csv/.test(mime) ||
      /\\.(txt|md|csv|json|log|html?|xml|js|ts|css|py|rb|go|rs|java|c|cpp|h|yml|yaml)$/i.test(lower)
    ) type = 'text';

    // ── Size check (per-type limits) ───────────────────────────
    const maxBytes = this._getMaxBytesForType(type);
    if (file.size > maxBytes) {
      const maxMB = (maxBytes / 1024 / 1024).toFixed(1);
      this.showToast(`"${name}" is too large for ${type} (max ${maxMB} MB).`, 'error');
      return;
    }

    // ── Count check (per-type & total) ────────────────────────
    const pending = this._pendingAttachments || [];
    const totalMax = this._MAX_ATTACHMENTS_TOTAL || 6;
    if (pending.length >= totalMax) {
      this.showToast(`Maximum ${totalMax} attachments per message.`, 'warning');
      return;
    }
    const typeMax = this._getMaxCountForType(type);
    const typeCount = pending.filter(a => a.type === type).length;
    if (typeCount >= typeMax) {
      this.showToast(`Maximum ${typeMax} ${type} file${typeMax > 1 ? 's' : ''} per message.`, 'warning');
      return;
    }

    // ── Read file and store ────────────────────────────────────
    try {
      if (type === 'image') {
        const dataUrl = await this._readFileAsDataURL(file);
        pending.push({
          id: this.generateId(),
          name, type, mime: mime || 'image/*', size: file.size, dataUrl
        });
      } else if (type === 'audio') {
        // Audio: read as base64 data URL for models that accept inline audio
        const dataUrl = await this._readFileAsDataURL(file);
        pending.push({
          id: this.generateId(),
          name, type, mime: mime || 'audio/*', size: file.size, dataUrl,
          text: `[Audio file attached: ${name} (${this._formatBytes(file.size)})]`
        });
      } else if (type === 'video') {
        // Video: read as base64 data URL (size-limited, expensive in tokens)
        const dataUrl = await this._readFileAsDataURL(file);
        pending.push({
          id: this.generateId(),
          name, type, mime: mime || 'video/*', size: file.size, dataUrl,
          text: `[Video file attached: ${name} (${this._formatBytes(file.size)}). Video processing is limited — describe what you want analyzed.]`
        });
        // Warn about high token cost for video
        const sizeMB = (file.size / 1024 / 1024).toFixed(1);
        this.showToast(`Video attached (${sizeMB} MB). Large videos incur high token costs.`, 'warning');
      } else if (type === 'text') {
        const text = await this._readFileAsText(file);
        pending.push({
          id: this.generateId(),
          name, type, mime: mime || 'text/plain', size: file.size,
          text: text.substring(0, 200000)
        });
      } else if (type === 'pdf') {
        // Best-effort: extract text via offscreen PDF.js if available; else note binary attach
        const text = await this._extractPdfAttachmentText(file);
        pending.push({
          id: this.generateId(),
          name, type, mime: 'application/pdf', size: file.size,
          text: text || `[PDF file attached: ${name} — text extraction unavailable]`
        });
      } else {
        // Unknown binary: store name only
        pending.push({
          id: this.generateId(),
          name, type: 'file', mime: mime || 'application/octet-stream', size: file.size,
          text: `[Binary file attached: ${name}]`
        });
      }
      this._renderAttachmentBar();
    } catch (err) {
      this.showToast(`Failed to attach ${name}: ${err.message}`, 'error');
    }
  }

  _renderAttachmentBar() {
    const bar = this.els.attachBar;
    if (!bar) return;
    const list = this._pendingAttachments || [];
    if (!list.length) {
      bar.style.display = 'none';
      bar.innerHTML = '';
      return;
    }
    bar.style.display = 'flex';

    const badgeMap = {
      image: 'IMG', audio: 'AUD', video: 'VID',
      pdf: 'PDF', text: 'TXT', file: 'FILE'
    };
    const iconMap = {
      image: '🖼', audio: '🎵', video: '🎬',
      pdf: '📄', text: '📝', file: '📎'
    };

    bar.innerHTML = list.map(a => {
      if (a.type === 'image' && a.dataUrl) {
        return `<div class="sp-attach-chip" data-id="${a.id}">
          <img src="${a.dataUrl}" alt="">
          <span class="sp-attach-chip-name" title="${this.escapeHtml(a.name)}">${this.escapeHtml(a.name)}</span>
          <button class="sp-attach-chip-remove" data-id="${a.id}" title="Remove">×</button>
        </div>`;
      }
      const badge = badgeMap[a.type] || 'FILE';
      const icon = iconMap[a.type] || '📎';
      return `<div class="sp-attach-chip" data-id="${a.id}">
        <span class="sp-attach-chip-badge" data-type="${a.type}">${icon} ${badge}</span>
        <span class="sp-attach-chip-name" title="${this.escapeHtml(a.name)}">${this.escapeHtml(a.name)}</span>
        <button class="sp-attach-chip-remove" data-id="${a.id}" title="Remove">×</button>
      </div>`;
    }).join('');

    bar.querySelectorAll('.sp-attach-chip-remove').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.dataset.id;
        this._pendingAttachments = (this._pendingAttachments || []).filter(a => a.id !== id);
        this._renderAttachmentBar();
      });
    });
  }

  _buildAttachmentTextContext(attachments) {
    if (!attachments?.length) return '';
    const parts = [];
    for (const a of attachments) {
      // Images/video/audio are sent via content parts, skip them in text context
      if (a.type === 'image') continue;
      if (a.text) {
        parts.push(`--- ${a.name} ---\n${a.text}`);
      } else {
        parts.push(`--- ${a.name} --- (no extractable text)`);
      }
    }
    return parts.join('\n\n');
  }

  _readFileAsDataURL(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('Could not read file'));
      reader.readAsDataURL(file);
    });
  }

  _readFileAsText(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Could not read file'));
      reader.readAsText(file);
    });
  }

  async _extractPdfAttachmentText(file) {
    try {
      const buffer = await file.arrayBuffer();
      // Reuse background offscreen PDF pipeline when available
      const response = await chrome.runtime.sendMessage({
        action: 'extractPdfText',
        url: file.name,
        title: file.name,
        pdfData: Array.from(new Uint8Array(buffer)),
        forAttachment: true
      });
      // Background may store as page context; also accept direct text if returned
      if (response?.text) return String(response.text).substring(0, 200000);
      if (response?.content) return String(response.content).substring(0, 200000);

      // Fallback: wait briefly for session storage update
      await new Promise(r => setTimeout(r, 400));
      const { snn_page_context } = await chrome.storage.session.get('snn_page_context');
      if (snn_page_context?.content && /pdf/i.test(snn_page_context.title || file.name)) {
        return String(snn_page_context.content).substring(0, 200000);
      }
      return null;
    } catch (e) {
      D.warn('PDF attachment extract failed:', e.message);
      return null;
    }
  }

  _formatBytes(n) {
    if (!n && n !== 0) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  _initAgentLoop() {
    if (typeof SNNAgentLoop === 'undefined' || typeof SNNAgentUI === 'undefined') {
      D.warn('Agent loop classes not loaded.');
      return;
    }

    D.log('Agent loop INIT');
    this._agentClassesReady = true;
    // Runtimes created before the classes were ready have no loop/UI.
    // They are idle at this point, so they can just be rebuilt on demand.
    for (const [key, rt] of this._runtimes) {
      if (!rt.loop && !rt.busy) this._runtimes.delete(key);
    }
    this._initErrorHandlers();
  }

  /** Hook one runtime's agent loop up to its own agent UI and live bubble. */
  _wireAgentCallbacks(rt) {
    // ── State change callback ──────────────────────────────────
    rt.loop.onStateChange = (newState, prevState, detail) => {
      // ── Tab-switch cancellations: skip the visual flash ──────
      if (newState === 'CANCELLED' && detail?.reason?.startsWith('Tab switched')) {
        if (rt.ui) {
          rt.ui.hideProgress();
          rt.ui.hideStatusBar();
        }
        return;
      }

      // ── Persistent status entry in chat history ─────────────
      // Every active state gets a chat entry so the user can
      // see the full agent workflow as a scrollable history.
      if (newState !== 'IDLE' && newState !== 'CANCELLED') {
        if (rt.ui) rt.ui.addStatusEntry(newState, detail);
      }

      // Terminal states — add a closing entry so the run is clearly bookended
      if ((newState === 'IDLE' && prevState !== 'IDLE') ||
          (newState === 'CANCELLED' && prevState !== 'CANCELLED')) {
        if (rt.ui) rt.ui.addStatusEntry(newState, detail);
      }

      // Cleanup on terminal states
      if (newState === 'IDLE' || newState === 'CANCELLED') {
        if (rt.ui) {
          rt.ui.hideProgress();
          rt.ui.hideStatusBar();
        }
      }
    };

    // ── Progress callback ──────────────────────────────────────
    rt.loop.onProgress = (step, total, description) => {
      if (rt.ui) rt.ui.renderProgress(step, total, description);
    };

    // ── Error callback ─────────────────────────────────────────
    rt.loop.onError = (errorData) => {
      if (rt.ui) rt.ui.renderErrorCard(errorData);
    };

    // ── Result callback ───────────────────────────────────────
    rt.loop.onResult = (resultData) => {
      if (resultData.type === 'action_results' && resultData.results) {
        // The final LLM response (saved by sendMessage) already
        // summarizes the actions in proper Markdown.  Don't push a
        // redundant [Agent Actions] placeholder — it fragments the
        // collapsible group and creates duplicate content on restore.
      }
    };

    // ── Reasoning callback ─────────────────────────────────────
    rt.loop.onReasoning = (text, iteration) => {
      if (rt.ui) {
        rt.ui.addReasoningEntry(text, iteration);
      }
    };

    // ── Live streaming callbacks ───────────────────────────────
    rt.loop.onStreamText = (text) => this._onAgentStreamText(text, rt);
    rt.loop.onStreamReasoning = (text) => this._onAgentStreamReasoning(text, rt);
    rt.loop.onStreamEnd = (info) => this._onAgentStreamEnd(info, rt);
  }

  _initErrorHandlers() {
    // ── Error retry handlers ───────────────────────────────────
    // Re-send the last user message verbatim. Previously this only showed
    // a toast and did nothing, which is exactly the silent-failure the
    // error card exists to prevent.
    this._onErrorRetry = () => {
      const last = this._lastSentUserText;
      if (this.isLoading || this._agentLoop?.isBusy) {
        this.showToast('Still working — wait for the current task to finish', 'warning');
        return;
      }
      if (!last) {
        this.showToast('Nothing to retry', 'warning');
        return;
      }
      this.els.userInput.value = last;
      this.sendMessage();
    };

    this._onErrorTryDifferently = () => {
      this.els.userInput.placeholder = 'How would you like me to try differently?';
      this.els.userInput.focus();
    };
  }

  generateId() {
    return Date.now().toString(36) + '_' + Math.random().toString(36).substring(2, 8);
  }

  // ── Voice Input ─────────────────────────────────────────────────
  // Mic permission & speech recognition run in the content script
  // (page context) so Chrome shows the normal in-page permission
  // prompt — no redirect to chrome://settings.
  setupVoice() {
    if (!('webkitSpeechRecognition' in window) && !('SpeechRecognition' in window)) {
      // Still check API existence in side panel for early bail-out,
      // but actual recognition happens in the content script.
    }

    this._voiceActive = false;
    this._setupVoiceMessageListener();

    this.els.voiceBtn.addEventListener('click', () => {
      if (this._voiceActive) {
        this._stopVoice();
      } else {
        this._startVoice();
      }
    });

    // Space to talk (when input not focused)
    let spaceDown = false;
    document.addEventListener('keydown', (e) => {
      // Don't trigger voice when ANY text input/textarea/select/contentEditable is focused
      const activeEl = document.activeElement;
      const isEditing = activeEl && (
        activeEl.tagName === 'INPUT' ||
        activeEl.tagName === 'TEXTAREA' ||
        activeEl.tagName === 'SELECT' ||
        activeEl.isContentEditable
      );
      if (e.code === 'Space' && !isEditing && !spaceDown) {
        spaceDown = true;
        e.preventDefault();
        this._startVoice();
      }
    });
    document.addEventListener('keyup', (e) => {
      if (e.code === 'Space' && spaceDown) {
        spaceDown = false;
        this._stopVoice();
        if (this.els.userInput.value.trim()) setTimeout(() => this.sendMessage(), 100);
      }
    });
  }

  // Listen for voice results forwarded from content script via background
  _setupVoiceMessageListener() {
    this._voiceGen = 0;        // incremented each new session, used to ignore stale events
    this._lastVoiceFinal = '';
    this._lastVoiceInterim = '';
    chrome.runtime.onMessage.addListener((message) => {
      switch (message.action) {
        case 'voice:transcript': {
          const f = message.final || '';
          const im = message.interim || '';
          // Dedup: skip identical duplicates
          if (f === this._lastVoiceFinal && im === this._lastVoiceInterim) break;
          this._lastVoiceFinal = f;
          this._lastVoiceInterim = im;
          if (f) this.els.userInput.value += f;
          this.els.userInput.placeholder = im || 'Ask anything...';
          this.autoResize();
          break;
        }

        case 'voice:error':
          this.els.voiceBtn.classList.remove('listening');
          this._voiceActive = false;
          switch (message.error) {
            case 'not-allowed':
            case 'denied':
              this.showToast('Microphone access denied. Please allow mic access for this website.', 'error');
              break;
            case 'no-speech':
              this.showToast('No speech detected. Try again.', 'error');
              break;
            case 'audio-capture':
            case 'no-mic':
              this.showToast('No microphone found. Please connect a microphone.', 'error');
              break;
            case 'network':
              this.showToast('Network error. Speech recognition requires an internet connection.', 'error');
              break;
            case 'aborted':
              break;
            case 'service-not-allowed':
            case 'language-not-supported':
              this.showToast(`Speech recognition unavailable (${message.error}).`, 'error');
              break;
            default:
              D.warn('Voice error:', message.error);
              this.showToast(`Voice error: ${message.error}`, 'error');
              break;
          }
          break;

        case 'voice:ended':
          // Ignore stale ended events from previous sessions
          if (message.gen !== this._voiceGen) break;
          this.els.voiceBtn.classList.remove('listening');
          this._voiceActive = false;
          this.els.userInput.placeholder = 'Ask anything...';
          break;
      }
    });
  }

  async _startVoice() {
    if (this._voiceActive) return;
    this.els.voiceBtn.classList.add('listening');
    this._voiceActive = true;
    this._voiceGen++;
    const gen = this._voiceGen;

    try {
      const response = await chrome.runtime.sendMessage({ action: 'voice:start', gen, tabId: this.currentTabId });
      if (!response?.success) {
        this.els.voiceBtn.classList.remove('listening');
        this._voiceActive = false;
        const err = response?.error || '';
        if (err === 'denied') {
          this.showToast('Microphone access denied. Please allow mic access for this website.', 'error');
        } else if (err === 'no-mic') {
          this.showToast('No microphone found.', 'error');
        } else if (err === 'content-script-unavailable') {
          this.showToast('Voice not available on this page. Refresh and try again.', 'error');
        } else if (err) {
          this.showToast('Voice start failed. Try again.', 'error');
        }
      }
    } catch (err) {
      this.els.voiceBtn.classList.remove('listening');
      this._voiceActive = false;
      this.showToast('Could not start voice input. Refresh the page and try again.', 'error');
    }
  }

  _stopVoice() {
    this._voiceActive = false;
    this.els.voiceBtn.classList.remove('listening');
    chrome.runtime.sendMessage({ action: 'voice:stop', tabId: this.currentTabId }).catch(() => {});
  }

  // ── Toast ───────────────────────────────────────────────────────
  showToast(msg, type = '') {
    const existing = document.querySelector('.sp-toast');
    if (existing) existing.remove();
    const toast = document.createElement('div');
    toast.className = `sp-toast ${type}`;
    toast.innerHTML = msg;
    document.body.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add('show'));
    setTimeout(() => { toast.classList.remove('show'); setTimeout(() => toast.remove(), 300); }, 2500);
  }
}

// ── Start ─────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  new SNNSidePanel();
});

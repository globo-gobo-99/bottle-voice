// Standalone mobile-first Pocket HUD HTML renderer (`GET /bottle/hud`).
// - Responsive `Radio` (phone portrait `<640px`: big thumb PTT + live caption + audio deck)
//   and `Chat` (tablet/desktop: compact session feed + deck + composer) with 1-tap toggle.
// - Explicit Single-Speaker Audio Lease (`🎧 Claim here` / `▶ Play` / `🎙️ Talk` synchronous iOS Safari
//   silent-WAV unlock + server claim; ZERO passive focus/visibility stealing; `pagehide` release beacon).
// - Live WebSocket sync (`/bottle/voice/ws`) for remote `🔊` routing from Pi Roam, `bottle__voice__speak`
//   bot tool calls, and universal `🎙️` barge-in interrupts.
// - Auto-discovers optional `bottle.buddy` live sprite stage and reserves a clean optional drawer slot
//   for future `bottle.vibe` plugins.

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

export function hudCspHeader(nonce: string, origin: string): string {
	const wsOrigin = origin.replace(/^http/, "ws");
	return [
		"default-src 'none'",
		`script-src 'nonce-${nonce}'`,
		"style-src 'unsafe-inline'",
		"img-src 'self' data:",
		"media-src 'self' blob: data:",
		`connect-src 'self' ${wsOrigin}`,
		"font-src 'self' data:",
		"base-uri 'none'",
		"form-action 'self'",
		"frame-ancestors 'none'",
	].join("; ");
}

export function renderHudUnauthorizedHtml(nonce: string): string {
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<title>Bottle HUD — Sign In Required</title>
<style>
  :root { color-scheme: dark; }
  body {
    margin: 0; min-height: 100dvh; display: grid; place-items: center; padding: 20px;
    background: #0b0f17; color: #e6edf7; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  .card {
    max-width: 380px; width: 100%; padding: 22px; border-radius: 18px;
    background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.12);
    display: flex; flex-direction: column; gap: 14px;
  }
  h1 { margin: 0; font-size: 18px; }
  p { margin: 0; font-size: 13px; line-height: 1.5; color: #9fb0c7; }
  form { display: flex; gap: 8px; }
  input {
    flex: 1; padding: 10px 12px; border-radius: 10px; border: 1px solid rgba(255,255,255,0.18);
    background: rgba(0,0,0,0.35); color: inherit; font-size: 14px;
  }
  button, a.btn {
    padding: 10px 14px; border-radius: 10px; border: 1px solid rgba(255,255,255,0.18);
    background: #1f6feb; color: #fff; font-weight: 600; font-size: 13px; text-decoration: none;
    cursor: pointer; text-align: center;
  }
  a.secondary { background: rgba(255,255,255,0.08); }
</style>
</head>
<body>
  <main class="card">
    <h1>🎧 Bottle Pocket HUD</h1>
    <p>Sign in to Pi Roam in this browser first, or enter your configured HUD access token below.</p>
    <form method="GET" action="/bottle/hud">
      <input type="password" name="token" placeholder="HUD access token" autocomplete="current-password" />
      <button type="submit">Unlock</button>
    </form>
    <a class="btn secondary" href="/">Open Pi Roam Sign-In</a>
  </main>
  <script nonce="${escapeHtml(nonce)}"></script>
</body>
</html>`;
}

export function renderHudHtml(args: { nonce: string; title?: string }): string {
	const pageTitle = escapeHtml(args.title || "Bottle Pocket HUD");
	const nonce = escapeHtml(args.nonce);

	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover" />
<meta name="apple-mobile-web-app-capable" content="yes" />
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
<meta name="apple-mobile-web-app-title" content="Bottle HUD" />
<meta name="theme-color" content="#0b1018" />
<title>${pageTitle}</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #0b1018;
    --panel: rgba(255, 255, 255, 0.055);
    --panel-strong: rgba(255, 255, 255, 0.09);
    --border: rgba(255, 255, 255, 0.13);
    --fg: #eef3fb;
    --muted: #93a4bc;
    --accent: #38bdf8;
    --accent-bg: rgba(56, 189, 248, 0.16);
    --live: #34d399;
    --live-bg: rgba(52, 211, 153, 0.16);
    --rec: #fb7185;
    --rec-bg: rgba(251, 113, 133, 0.2);
    --warn: #fbbf24;
  }
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  html, body {
    margin: 0; padding: 0; height: 100%; width: 100%;
    background: radial-gradient(circle at 50% 0%, #132033 0%, var(--bg) 62%);
    color: var(--fg);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif;
    overflow: hidden;
  }
  .hud-shell {
    display: flex; flex-direction: column; height: 100dvh; max-width: 820px; margin: 0 auto;
    padding: calc(10px + env(safe-area-inset-top, 0px)) 12px calc(12px + env(safe-area-inset-bottom, 0px));
    gap: 10px;
  }
  .topbar {
    display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap;
  }
  .seg {
    display: inline-flex; background: var(--panel); border: 1px solid var(--border);
    border-radius: 999px; padding: 2px; gap: 2px;
  }
  .seg button {
    border: 0; background: transparent; color: var(--muted); font-size: 13px; font-weight: 600;
    padding: 6px 13px; border-radius: 999px; cursor: pointer;
  }
  .seg button[aria-pressed="true"] {
    background: var(--accent-bg); color: var(--accent);
  }
  .pill, .btn {
    display: inline-flex; align-items: center; justify-content: center; gap: 5px;
    padding: 6px 11px; border-radius: 999px; border: 1px solid var(--border);
    background: var(--panel); color: var(--fg); font-size: 12px; font-weight: 600;
    cursor: pointer; text-decoration: none; white-space: nowrap;
  }
  .btn:disabled { opacity: 0.42; cursor: default; }
  .btn-accent { background: var(--accent-bg); border-color: rgba(56, 189, 248, 0.42); color: var(--accent); }
  .btn-live { background: var(--live-bg); border-color: rgba(52, 211, 153, 0.45); color: var(--live); }
  .btn-warn { background: rgba(251, 191, 36, 0.15); border-color: rgba(251, 191, 36, 0.45); color: var(--warn); }
  select.pill {
    appearance: none; -webkit-appearance: none; max-width: 175px; text-overflow: ellipsis;
    padding-right: 14px; outline: none;
  }
  .lease-bar {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 8px 12px; border-radius: 12px; background: var(--panel); border: 1px solid var(--border);
    font-size: 12px;
  }
  .lease-bar.is-mine {
    border-color: rgba(52, 211, 153, 0.38); background: rgba(52, 211, 153, 0.09);
  }
  .lease-status { display: flex; align-items: center; gap: 6px; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted); flex-shrink: 0; }
  .dot.live { background: var(--live); box-shadow: 0 0 8px var(--live); }
  .dot.remote { background: var(--warn); }

  /* Optional auto-discovered Bottle-Buddy sprite stage */
  .stage-card {
    display: flex; align-items: center; gap: 12px; padding: 10px 12px;
    border-radius: 14px; background: var(--panel); border: 1px solid var(--border);
  }
  .stage-card[hidden], .vibe-drawer[hidden], [hidden] { display: none !important; }
  .stage-avatar {
    width: 58px; height: 58px; border-radius: 12px; background: rgba(0,0,0,0.28);
    border: 1px solid var(--border); display: grid; place-items: center; overflow: hidden; flex-shrink: 0;
  }
  .stage-avatar img { width: 100%; height: 100%; object-fit: cover; image-rendering: auto; }
  .stage-meta { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
  .stage-mood { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--accent); font-weight: 700; }
  .stage-bubble { font-size: 13px; color: var(--fg); line-height: 1.35; overflow-wrap: anywhere; }

  /* Reserved Pass 2 Bottle-Vibe optional drawer slot */
  .vibe-drawer {
    padding: 10px 12px; border-radius: 14px; background: var(--panel); border: 1px dashed var(--border);
    font-size: 12px; color: var(--muted);
  }

  /* Live Word-Synced Caption Card & Progress */
  .caption-card {
    padding: 12px 14px; border-radius: 14px; background: rgba(0, 0, 0, 0.3);
    border: 1px solid var(--border); display: flex; flex-direction: column; justify-content: space-between;
    gap: 8px; min-height: 78px;
  }
  .caption-text {
    font-size: 15px; line-height: 1.42; font-weight: 500; color: var(--fg);
    overflow-wrap: anywhere;
  }
  .caption-text.idle { color: var(--muted); font-size: 13px; font-weight: 400; }
  .progress-row { display: flex; align-items: center; gap: 8px; font-size: 11px; color: var(--muted); font-variant-numeric: tabular-nums; }
  .progress-track { flex: 1; height: 4px; border-radius: 99px; background: rgba(255,255,255,0.13); overflow: hidden; }
  .progress-fill { height: 100%; width: 0%; background: var(--accent); transition: width 120ms linear; }

  /* Audio Deck */
  .deck {
    display: flex; align-items: center; justify-content: center; gap: 7px; flex-wrap: wrap;
  }
  .deck .btn { padding: 8px 13px; font-size: 13px; }

  /* Radio View: Thumb PTT */
  .radio-zone {
    flex: 1; display: flex; flex-direction: column; justify-content: flex-end; gap: 10px; min-height: 120px;
  }
  .ptt-btn {
    width: 100%; min-height: 132px; border-radius: 22px;
    border: 1.5px solid rgba(56, 189, 248, 0.35);
    background: linear-gradient(180deg, rgba(56, 189, 248, 0.14), rgba(56, 189, 248, 0.05));
    color: var(--fg); font-size: 17px; font-weight: 700; letter-spacing: 0.02em;
    display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px;
    cursor: pointer; user-select: none; -webkit-user-select: none;
    transition: transform 90ms ease, background 120ms ease, border-color 120ms ease;
  }
  .ptt-btn:active { transform: scale(0.985); }
  .ptt-btn.recording {
    border-color: var(--rec); border-width: 2px;
    background: linear-gradient(180deg, var(--rec-bg), rgba(251, 113, 133, 0.08));
    color: #ffe4e8;
  }
  .ptt-sub { font-size: 12px; font-weight: 500; color: var(--muted); }

  /* Chat View: Feed + Composer */
  .chat-zone {
    flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 8px;
  }
  .feed {
    flex: 1; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 8px;
    padding: 8px; border-radius: 14px; background: rgba(0, 0, 0, 0.22); border: 1px solid var(--border);
  }
  .msg {
    padding: 9px 11px; border-radius: 12px; font-size: 13.5px; line-height: 1.45;
    max-width: 92%; overflow-wrap: anywhere; white-space: pre-wrap;
  }
  .msg.user {
    align-self: flex-end; background: rgba(56, 189, 248, 0.16); border: 1px solid rgba(56, 189, 248, 0.3);
  }
  .msg.assistant {
    align-self: flex-start; background: var(--panel); border: 1px solid var(--border);
  }
  .msg-foot {
    margin-top: 6px; display: flex; align-items: center; justify-content: flex-end; gap: 6px;
  }
  .msg-speak {
    border: 1px solid var(--border); background: rgba(255,255,255,0.06); color: var(--fg);
    border-radius: 99px; padding: 3px 9px; font-size: 11px; cursor: pointer;
  }
  .composer {
    display: flex; align-items: center; gap: 6px;
  }
  .composer input {
    flex: 1; min-width: 0; padding: 10px 12px; border-radius: 12px;
    border: 1px solid var(--border); background: rgba(0,0,0,0.32); color: var(--fg); font-size: 14px;
    outline: none;
  }
  .composer input:focus { border-color: var(--accent); }
  .error-banner {
    padding: 7px 11px; border-radius: 10px; background: rgba(251, 113, 133, 0.16);
    border: 1px solid rgba(251, 113, 133, 0.4); color: #fecdd3; font-size: 12px;
  }
  .auth-modal {
    position: fixed; inset: 0; background: rgba(7, 10, 16, 0.86); backdrop-filter: blur(6px);
    display: grid; place-items: center; padding: 20px; z-index: 50;
  }
  .auth-card {
    max-width: 370px; width: 100%; padding: 20px; border-radius: 18px;
    background: #111927; border: 1px solid var(--border); display: flex; flex-direction: column; gap: 12px;
  }
  .auth-card h2 { margin: 0; font-size: 17px; }
  .auth-card p { margin: 0; font-size: 13px; color: var(--muted); line-height: 1.45; }
  .auth-row { display: flex; gap: 8px; }
  .auth-row input {
    flex: 1; padding: 9px 12px; border-radius: 10px; border: 1px solid var(--border);
    background: rgba(0,0,0,0.35); color: var(--fg); font-size: 14px; outline: none;
  }
</style>
</head>
<body>
<div class="hud-shell">
  <!-- Top Controls -->
  <header class="topbar">
    <div class="seg" role="group" aria-label="HUD View Mode">
      <button type="button" id="btnViewRadio" aria-pressed="true">Radio</button>
      <button type="button" id="btnViewChat" aria-pressed="false">Chat</button>
    </div>
    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
      <select id="sessionSelect" class="pill" title="Target Pi Roam session" aria-label="Target session">
        <option value="">No session</option>
      </select>
      <button type="button" id="btnAutoSpeak" class="btn" title="Toggle auto-speak">🔇 Auto</button>
      <button type="button" id="btnSpeaker" class="btn" title="Switch voice speaker" hidden>🗣️</button>
      <button type="button" id="btnVibeToggle" class="btn" title="Toggle Vibe drawer" hidden>🎛️ Vibe</button>
      <a href="/" class="btn" title="Open full Pi Roam UI">↗ Roam</a>
    </div>
  </header>

  <!-- Explicit Single-Speaker Audio Lease Status -->
  <section id="leaseBar" class="lease-bar" aria-live="polite">
    <div class="lease-status">
      <span id="leaseDot" class="dot"></span>
      <span id="leaseLabel">🎧 Audio unclaimed — tap Claim, Play, or Talk</span>
    </div>
    <button type="button" id="btnClaimLease" class="btn btn-accent">🎧 Claim here</button>
  </section>

  <!-- Auto-Discovered Optional Bottle-Buddy Live Sprite Stage -->
  <section id="buddyStage" class="stage-card" data-plugin-slot="bottle.buddy" hidden>
    <div class="stage-avatar" id="buddyAvatar" aria-hidden="true">🤖</div>
    <div class="stage-meta">
      <div class="stage-mood" id="buddyMood">IDLE</div>
      <div class="stage-bubble" id="buddyBubble">Ready</div>
    </div>
  </section>

  <!-- Reserved Optional Slot for Pass 2 Bottle-Vibe Drawer -->
  <section id="bottleVibeSlot" class="vibe-drawer" data-plugin-slot="bottle.vibe" hidden>
    <div id="bottleVibeMount">Vibe controls available when <code>bottle.vibe</code> is active.</div>
  </section>

  <!-- Live Word-Synced Caption & Progress -->
  <section class="caption-card">
    <div id="captionText" class="caption-text idle">Standby — tap Claim or Talk below.</div>
    <div class="progress-row">
      <div class="progress-track"><div id="progressFill" class="progress-fill"></div></div>
      <span id="clockLabel">0:00 / 0:00</span>
    </div>
  </section>

  <!-- Universal Audio Deck -->
  <section class="deck" aria-label="Audio controls">
    <button type="button" id="btnSeekBack" class="btn" disabled>−5s</button>
    <button type="button" id="btnPlayPause" class="btn btn-accent" disabled>▶ Play</button>
    <button type="button" id="btnSeekFwd" class="btn" disabled>+5s</button>
    <button type="button" id="btnReplay" class="btn" disabled title="Replay last clip">🔁</button>
    <button type="button" id="btnStop" class="btn btn-warn" title="Interrupt active speech across devices">⚡ Stop</button>
  </section>

  <!-- Radio View -->
  <section id="radioZone" class="radio-zone">
    <button type="button" id="btnRadioPtt" class="ptt-btn">
      <span id="pttMainLabel">🎙️ TAP TO TALK</span>
      <span id="pttSubLabel" class="ptt-sub">Unlocks audio, barges in &amp; sends to active session</span>
    </button>
  </section>

  <!-- Chat View -->
  <section id="chatZone" class="chat-zone" hidden>
    <div id="chatFeed" class="feed" aria-live="polite"></div>
    <div class="composer">
      <input type="text" id="chatInput" placeholder="Message session or dictate…" autocomplete="off" />
      <button type="button" id="btnChatMic" class="btn" title="Dictate into input (barge-in)">🎙️</button>
      <button type="button" id="btnChatSend" class="btn btn-accent">Send</button>
    </div>
  </section>

  <div id="errorBanner" class="error-banner" hidden></div>

  <!-- Clean in-page Unlock modal when opened remotely without Pi Roam sign-in or ?token= -->
  <div id="authModal" class="auth-modal" hidden>
    <div class="auth-card">
      <h2>🎧 Unlock Bottle HUD</h2>
      <p>Sign in to Pi Roam in this browser, or enter your configured HUD access token.</p>
      <div class="auth-row">
        <input type="password" id="authTokenInput" placeholder="HUD access token" autocomplete="current-password" />
        <button type="button" id="btnAuthSubmit" class="btn btn-accent">Unlock</button>
      </div>
      <a href="/" class="btn" style="justify-content:center;">Open Pi Roam Sign-In</a>
    </div>
  </div>
</div>

<script nonce="${nonce}">
(() => {
  const SILENT_WAV = "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";
  const CLIENT_ID_KEY = "bottle.voice.hud.clientId";
  const AUTO_KEY = "bottle.voice.autoSpeak";
  const SPEAKER_KEY = "bottle.voice.selectedSpeaker";
  const SESSION_KEY = "bottle.voice.hud.session";
  const HUD_TOKEN_STORAGE_KEY = "bottle.voice.hudToken";
  const PI_SIGN_IN_STORAGE_KEY = "pi.sign-in";

  function initAuthTokens() {
    let hudTok = "";
    let piTok = "";
    try {
      const params = new URLSearchParams(location.search);
      const qTok = (params.get("token") || "").trim();
      if (qTok) {
        hudTok = qTok;
        try { localStorage.setItem(HUD_TOKEN_STORAGE_KEY, qTok); } catch {}
        params.delete("token");
        const rest = params.toString();
        const cleanUrl = location.pathname + (rest ? "?" + rest : "") + location.hash;
        try { history.replaceState(null, "", cleanUrl); } catch {}
      } else {
        hudTok = (localStorage.getItem(HUD_TOKEN_STORAGE_KEY) || "").trim();
      }
      piTok = (localStorage.getItem(PI_SIGN_IN_STORAGE_KEY) || sessionStorage.getItem("pi-roam.page-sign-in") || "").trim();
    } catch {}
    return { hudToken: hudTok, piSignIn: piTok };
  }

  const authState = initAuthTokens();

  function activeBearerToken() {
    return authState.hudToken || authState.piSignIn || "";
  }

  function getClientId() {
    try {
      let id = sessionStorage.getItem(CLIENT_ID_KEY) || localStorage.getItem(CLIENT_ID_KEY);
      if (!id) {
        id = "hud-" + Math.random().toString(36).slice(2, 10) + "-" + Date.now().toString(36);
      }
      sessionStorage.setItem(CLIENT_ID_KEY, id);
      localStorage.setItem(CLIENT_ID_KEY, id);
      return id;
    } catch {
      return "hud-" + Math.random().toString(36).slice(2, 10);
    }
  }

  function detectDevice() {
    const ua = navigator.userAgent || "";
    const tp = navigator.maxTouchPoints || 0;
    if (/iPhone/i.test(ua)) return "iPhone";
    if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && tp >= 1)) return "iPad";
    if (/Android/i.test(ua)) return "Android";
    if (/Macintosh|Mac OS X/i.test(ua)) return "Mac";
    if (/Windows/i.test(ua)) return "Windows";
    if (/Linux/i.test(ua)) return "Linux";
    return "Pocket HUD";
  }

  const myClientId = getClientId();
  const myDevice = detectDevice();
  const sharedAudio = new Audio();
  sharedAudio.preload = "auto";
  sharedAudio.playsInline = true;
  let audioUnlocked = false;

  // Synchronous iOS Safari gesture unlock — NEVER called passively
  function unlockAudioSync() {
    if (audioUnlocked) return;
    try {
      sharedAudio.src = SILENT_WAV;
      const p = sharedAudio.play();
      if (p && typeof p.then === "function") {
        p.then(() => {
          sharedAudio.pause();
          audioUnlocked = true;
        }).catch(() => {});
      } else {
        audioUnlocked = true;
      }
    } catch {}
  }

  const state = {
    viewMode: window.innerWidth < 640 ? "radio" : "chat",
    lease: null,
    speakers: [],
    defaultSpeaker: "default",
    selectedSpeaker: localStorage.getItem(SPEAKER_KEY) || "",
    autoSpeak: localStorage.getItem(AUTO_KEY) === "true",
    autoInitDone: localStorage.getItem(AUTO_KEY) !== null,
    sessions: [],
    selectedSession: localStorage.getItem(SESSION_KEY) || "",
    entries: [],
    seenAssistantIds: new Set(),
    entriesPrimed: false,
    playingItem: null,
    lastItem: null,
    queue: [],
    cues: [],
    hasTimestampCues: false,
    lastCueIdx: -1,
    recording: false,
    recordingTarget: "send",
    buddyAvailable: false,
    vibeAvailable: false,
    vibeOpen: false,
  };

  const els = {
    btnViewRadio: document.getElementById("btnViewRadio"),
    btnViewChat: document.getElementById("btnViewChat"),
    sessionSelect: document.getElementById("sessionSelect"),
    btnAutoSpeak: document.getElementById("btnAutoSpeak"),
    btnSpeaker: document.getElementById("btnSpeaker"),
    btnVibeToggle: document.getElementById("btnVibeToggle"),
    leaseBar: document.getElementById("leaseBar"),
    leaseDot: document.getElementById("leaseDot"),
    leaseLabel: document.getElementById("leaseLabel"),
    btnClaimLease: document.getElementById("btnClaimLease"),
    buddyStage: document.getElementById("buddyStage"),
    buddyAvatar: document.getElementById("buddyAvatar"),
    buddyMood: document.getElementById("buddyMood"),
    buddyBubble: document.getElementById("buddyBubble"),
    bottleVibeSlot: document.getElementById("bottleVibeSlot"),
    captionText: document.getElementById("captionText"),
    progressFill: document.getElementById("progressFill"),
    clockLabel: document.getElementById("clockLabel"),
    btnSeekBack: document.getElementById("btnSeekBack"),
    btnPlayPause: document.getElementById("btnPlayPause"),
    btnSeekFwd: document.getElementById("btnSeekFwd"),
    btnReplay: document.getElementById("btnReplay"),
    btnStop: document.getElementById("btnStop"),
    radioZone: document.getElementById("radioZone"),
    btnRadioPtt: document.getElementById("btnRadioPtt"),
    pttMainLabel: document.getElementById("pttMainLabel"),
    pttSubLabel: document.getElementById("pttSubLabel"),
    chatZone: document.getElementById("chatZone"),
    chatFeed: document.getElementById("chatFeed"),
    chatInput: document.getElementById("chatInput"),
    btnChatMic: document.getElementById("btnChatMic"),
    btnChatSend: document.getElementById("btnChatSend"),
    errorBanner: document.getElementById("errorBanner"),
    authModal: document.getElementById("authModal"),
    authTokenInput: document.getElementById("authTokenInput"),
    btnAuthSubmit: document.getElementById("btnAuthSubmit"),
  };

  function showError(msg) {
    if (!msg) {
      els.errorBanner.hidden = true;
      els.errorBanner.textContent = "";
      return;
    }
    els.errorBanner.textContent = msg;
    els.errorBanner.hidden = false;
  }

  function fmtClock(sec) {
    const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return m + ":" + (r < 10 ? "0" : "") + r;
  }

  function authHeaders(extra) {
    const tok = activeBearerToken();
    return {
      ...(tok ? { Authorization: "Bearer " + tok } : {}),
      ...(extra || {}),
    };
  }

  async function apiJson(path, opts) {
    const res = await fetch(path, {
      credentials: "same-origin",
      ...opts,
      headers: authHeaders({
        "Content-Type": "application/json",
        ...(opts && opts.headers ? opts.headers : {}),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      // If stored hudToken failed while piSignIn exists, fall back once to piSignIn
      if (authState.hudToken && authState.piSignIn) {
        authState.hudToken = "";
        try { localStorage.removeItem(HUD_TOKEN_STORAGE_KEY); } catch {}
        return apiJson(path, opts);
      }
      els.authModal.hidden = false;
      const err = new Error("Authentication required");
      err.isAuthError = true;
      throw err;
    }
    els.authModal.hidden = true;
    if (!res.ok) {
      throw new Error(data.message || data.error || ("HTTP " + res.status));
    }
    return data;
  }

  function isLeaseMine() {
    return Boolean(state.lease && state.lease.clientId === myClientId);
  }

  function activeSpeakerId() {
    if (state.selectedSpeaker && state.speakers.some((s) => s.id === state.selectedSpeaker)) {
      return state.selectedSpeaker;
    }
    return state.defaultSpeaker;
  }

  function renderChrome() {
    const isRadio = state.viewMode === "radio";
    els.btnViewRadio.setAttribute("aria-pressed", isRadio ? "true" : "false");
    els.btnViewChat.setAttribute("aria-pressed", !isRadio ? "true" : "false");
    els.radioZone.hidden = !isRadio;
    els.chatZone.hidden = isRadio;

    els.btnAutoSpeak.textContent = state.autoSpeak ? "🔊 Auto" : "🔇 Auto";
    els.btnAutoSpeak.className = state.autoSpeak ? "btn btn-accent" : "btn";

    if (state.speakers.length > 1) {
      const sp = state.speakers.find((s) => s.id === activeSpeakerId());
      els.btnSpeaker.hidden = false;
      els.btnSpeaker.textContent = "🗣️ " + (sp ? sp.label : activeSpeakerId());
    } else {
      els.btnSpeaker.hidden = true;
    }

    els.btnVibeToggle.hidden = !state.vibeAvailable;
    els.bottleVibeSlot.hidden = !(state.vibeAvailable && state.vibeOpen);

    // Lease bar
    if (isLeaseMine()) {
      els.leaseBar.className = "lease-bar is-mine";
      els.leaseDot.className = "dot live";
      els.leaseLabel.textContent = "🎧 Audio active on this " + myDevice;
      els.btnClaimLease.textContent = "Release";
      els.btnClaimLease.className = "btn";
    } else if (state.lease) {
      els.leaseBar.className = "lease-bar";
      els.leaseDot.className = "dot remote";
      els.leaseLabel.textContent = "🎧 Audio on " + state.lease.device;
      els.btnClaimLease.textContent = "🎧 Claim here";
      els.btnClaimLease.className = "btn btn-accent";
    } else {
      els.leaseBar.className = "lease-bar";
      els.leaseDot.className = "dot";
      els.leaseLabel.textContent = "🎧 Audio unclaimed";
      els.btnClaimLease.textContent = "🎧 Claim here";
      els.btnClaimLease.className = "btn btn-accent";
    }

    // Audio deck
    const active = Boolean(state.playingItem);
    els.btnSeekBack.disabled = !active;
    els.btnSeekFwd.disabled = !active;
    els.btnPlayPause.disabled = !active && !state.lastItem;
    els.btnPlayPause.textContent = active && !sharedAudio.paused ? "⏸ Pause" : "▶ Play";
    els.btnReplay.disabled = !state.lastItem;
    els.btnStop.className = active || state.queue.length > 0 ? "btn btn-warn" : "btn";

    if (!active && els.captionText.classList.contains("idle") && els.captionText.textContent.startsWith("Standby")) {
      els.captionText.textContent = isLeaseMine()
        ? "Standby — ready for incoming audio or tap Talk below."
        : "Standby — tap Claim or Talk below.";
    }
  }

  async function claimLeaseExplicit() {
    const data = await apiJson("/bottle/voice/api/lease", {
      method: "POST",
      body: JSON.stringify({ action: "claim", clientId: myClientId, device: myDevice, surface: "hud" }),
    });
    state.lease = data.lease || null;
    renderChrome();
  }

  async function releaseLeaseExplicit() {
    await apiJson("/bottle/voice/api/lease", {
      method: "POST",
      body: JSON.stringify({ action: "release", clientId: myClientId }),
    });
    if (isLeaseMine()) state.lease = null;
    stopLocalAudio(true);
    renderChrome();
  }

  function pushCaption(text, speaker, pack, clear) {
    fetch("/bottle/voice/api/caption", {
      method: "POST",
      credentials: "same-origin",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(
        clear
          ? { clear: true, session: state.selectedSession || undefined }
          : { text, speaker, pack, mood: "working", session: state.selectedSession || undefined }
      ),
    }).catch(() => {});
  }

  function buildLocalEstimatedCues(rawText, knownDur) {
    const clean = String(rawText || "")
      .replace(/\`\`\`[\\s\\S]*?\`\`\`/g, " ")
      .replace(/\[[a-zA-Z][a-zA-Z0-9\\s_-]{0,36}\]/g, " ")
      .replace(/[*_~#>\`]/g, "")
      .replace(/\\s+/g, " ")
      .trim();
    if (!clean) return [];
    const words = clean.split(" ");
    const phrases = [];
    let cur = "";
    for (const w of words) {
      const next = cur ? (cur + " " + w) : w;
      if (next.length > 78 && cur) { phrases.push(cur); cur = w; }
      else { cur = next; }
    }
    if (cur) phrases.push(cur);
    const totalChars = Math.max(1, phrases.reduce((a, p) => a + p.length, 0));
    const totalSec = (Number.isFinite(knownDur) && knownDur > 0) ? knownDur : Math.max(0.6, totalChars / 15.5);
    let cursor = 0;
    return phrases.map((p, idx) => {
      const span = idx === phrases.length - 1 ? (totalSec - cursor) : ((p.length / totalChars) * totalSec);
      const c = { startSec: cursor, endSec: Math.max(cursor + 0.05, cursor + span), text: p };
      cursor += span;
      return c;
    });
  }

  function snapCuesToDuration(cues, dur) {
    if (!cues.length || !Number.isFinite(dur) || dur <= 0) return cues;
    const lastEnd = cues[cues.length - 1].endSec || 0;
    if (lastEnd <= 0) return cues;
    const ratio = dur / lastEnd;
    return cues.map((c, idx) => ({
      startSec: c.startSec * ratio,
      endSec: idx === cues.length - 1 ? dur : Math.max(c.startSec * ratio + 0.02, c.endSec * ratio),
      text: c.text,
    }));
  }

  function stopLocalAudio(flushQueue) {
    if (flushQueue) state.queue.length = 0;
    sharedAudio.onended = null;
    sharedAudio.onerror = null;
    sharedAudio.ontimeupdate = null;
    sharedAudio.ondurationchange = null;
    try { sharedAudio.pause(); } catch {}
    sharedAudio.removeAttribute("src");
    if (state.playingItem) {
      pushCaption(null, state.playingItem.speakerLabel, state.playingItem.pack, true);
    }
    state.playingItem = null;
    state.cues = [];
    state.hasTimestampCues = false;
    state.lastCueIdx = -1;
    els.captionText.textContent = "Standby";
    els.captionText.className = "caption-text idle";
    els.progressFill.style.width = "0%";
    els.clockLabel.textContent = "0:00 / 0:00";
    renderChrome();
  }

  async function refreshCuesForToken(tok, fallbackText) {
    if (!tok) return;
    try {
      const data = await apiJson("/bottle/voice/cues?tok=" + encodeURIComponent(tok), { method: "GET" });
      if (Array.isArray(data.cues) && data.cues.length > 0) {
        state.cues = data.cues;
        state.hasTimestampCues = Boolean(data.hasTimestampCues);
        if (!state.hasTimestampCues && Number.isFinite(sharedAudio.duration) && sharedAudio.duration > 0) {
          state.cues = snapCuesToDuration(state.cues, sharedAudio.duration);
        }
      }
      if (!data.done && state.playingItem && state.playingItem.token === tok) {
        setTimeout(() => { void refreshCuesForToken(tok, fallbackText); }, 550);
      }
    } catch {
      if (!state.cues.length) {
        state.cues = buildLocalEstimatedCues(fallbackText, sharedAudio.duration);
      }
    }
  }

  function playItem(item) {
    stopLocalAudio(false);
    state.playingItem = item;
    state.lastItem = item;
    state.cues = buildLocalEstimatedCues(item.captionText);
    state.hasTimestampCues = false;
    state.lastCueIdx = -1;
    if (item.token) {
      void refreshCuesForToken(item.token, item.captionText);
    }

    sharedAudio.src = item.streamUrl;
    sharedAudio.currentTime = 0;

    if (state.cues.length > 0) {
      state.lastCueIdx = 0;
      const firstText = state.cues[0].text;
      els.captionText.textContent = (item.speakerLabel ? item.speakerLabel + ": " : "") + firstText;
      els.captionText.className = "caption-text";
      pushCaption(firstText, item.speakerLabel, item.pack, false);
    }

    sharedAudio.ondurationchange = () => {
      if (!state.playingItem || state.playingItem !== item) return;
      const dur = sharedAudio.duration;
      if (!state.hasTimestampCues && Number.isFinite(dur) && dur > 0) {
        state.cues = snapCuesToDuration(state.cues, dur);
      }
    };

    sharedAudio.ontimeupdate = () => {
      if (state.playingItem !== item) return;
      const t = sharedAudio.currentTime || 0;
      const finiteDur = Number.isFinite(sharedAudio.duration) && sharedAudio.duration > 0
        ? sharedAudio.duration
        : (state.cues.length ? state.cues[state.cues.length - 1].endSec : 0);
      const pct = finiteDur > 0 ? Math.min(100, Math.round((t / finiteDur) * 100)) : 0;
      els.progressFill.style.width = pct + "%";
      els.clockLabel.textContent = fmtClock(t) + " / " + fmtClock(finiteDur);

      if (state.cues.length > 0) {
        let idx = state.cues.findIndex((c) => t >= c.startSec && t < c.endSec);
        if (idx < 0 && t >= state.cues[state.cues.length - 1].endSec) {
          idx = state.cues.length - 1;
        }
        if (idx >= 0 && idx !== state.lastCueIdx) {
          state.lastCueIdx = idx;
          const cueText = state.cues[idx].text;
          els.captionText.textContent = (item.speakerLabel ? item.speakerLabel + ": " : "") + cueText;
          els.captionText.className = "caption-text";
          pushCaption(cueText, item.speakerLabel, item.pack, false);
        }
      }
    };

    const onDone = (err) => {
      if (state.playingItem !== item) return;
      if (err) {
        const msg = String(err.message || err);
        showError(msg.toLowerCase().includes("notallowed")
          ? "Tap Claim, Play, or Talk once to unlock iOS Safari audio."
          : msg);
      }
      const next = state.queue.shift();
      if (next) {
        playItem(next);
      } else {
        stopLocalAudio(false);
      }
    };

    sharedAudio.onended = () => onDone(null);
    sharedAudio.onerror = () => onDone(new Error("Audio stream playback failed"));
    sharedAudio.play().catch((e) => onDone(e));
    renderChrome();
  }

  function enqueueClip(clip, breakIn) {
    if (breakIn) {
      state.queue.length = 0;
      playItem(clip);
      return;
    }
    if (state.playingItem) {
      state.queue.push(clip);
      renderChrome();
      return;
    }
    playItem(clip);
  }

  async function requestSpeak(text, key, breakIn) {
    showError("");
    els.captionText.textContent = "⏳ Synthesizing voice stream…";
    els.captionText.className = "caption-text idle";
    const data = await apiJson("/bottle/voice/api/speak", {
      method: "POST",
      body: JSON.stringify({
        text,
        key: key || ("hud-" + Date.now()),
        speaker: activeSpeakerId(),
        breakIn: Boolean(breakIn),
        clientId: myClientId,
        routeToLease: true,
        session: state.selectedSession || undefined,
      }),
    });
    if (data.routedRemote) {
      els.captionText.textContent = "📲 Routed to " + (data.routedToDevice || "active speaker");
      els.captionText.className = "caption-text idle";
      return;
    }
    if (data.streamUrl && (!data.targetClientId || data.targetClientId === myClientId)) {
      enqueueClip({
        key: key || ("hud-" + Date.now()),
        token: data.token,
        streamUrl: data.streamUrl,
        captionText: text,
        speakerLabel: data.speakerLabel,
        pack: data.pack,
      }, Boolean(breakIn));
    }
  }

  // Universal Barge-In + Local Per-Tab Mic Recording
  let mediaRecorder = null;
  let recChunks = [];

  async function toggleMic(mode) {
    showError("");
    unlockAudioSync();
    if (state.recording && mediaRecorder) {
      mediaRecorder.stop();
      state.recording = false;
      els.btnRadioPtt.classList.remove("recording");
      els.pttMainLabel.textContent = "⏳ TRANSCRIBING…";
      els.btnChatMic.textContent = "⏳";
      return;
    }

    // Explicit Talk on HUD claims lease + broadcasts universal barge-in interrupt
    stopLocalAudio(true);
    void claimLeaseExplicit().catch(() => {});
    void apiJson("/bottle/voice/api/interrupt", {
      method: "POST",
      body: JSON.stringify({ clientId: myClientId, reason: "barge-in", session: state.selectedSession || undefined }),
    }).catch(() => {});

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showError("Microphone requires HTTPS or localhost.");
      return;
    }

    try {
      try {
        if (navigator.audioSession && navigator.audioSession.type !== "play-and-record") {
          navigator.audioSession.type = "play-and-record";
        }
      } catch (_) {}
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      const mime = (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported("audio/mp4"))
        ? "audio/mp4"
        : (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported("audio/webm;codecs=opus"))
          ? "audio/webm;codecs=opus"
          : "";
      const rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      recChunks = [];
      state.recordingTarget = mode;
      rec.ondataavailable = (ev) => { if (ev.data && ev.data.size > 0) recChunks.push(ev.data); };
      rec.onstop = () => {
        const finalMime = rec.mimeType || mime || "audio/mp4";
        const blob = new Blob(recChunks, { type: finalMime });
        for (const tr of stream.getTracks()) tr.stop();
        // Keep navigator.audioSession.type = "play-and-record" on iOS Safari so AirPods
        // do not wedge on repeated playback -> HFP mic switches (proven echo-d pattern).
        const reader = new FileReader();
        reader.onloadend = async () => {
          try {
            const raw = typeof reader.result === "string" ? reader.result : "";
            const comma = raw.indexOf(",");
            const audioBase64 = comma >= 0 ? raw.slice(comma + 1) : raw;
            const stt = await apiJson("/bottle/voice/api/stt", {
              method: "POST",
              body: JSON.stringify({ audioBase64, mimeType: finalMime }),
            });
            const heard = (stt.text || "").trim();
            if (!heard) {
              els.captionText.textContent = "No speech detected (" + blob.size + " B " + finalMime + ").";
              els.captionText.className = "caption-text idle";
            } else if (state.recordingTarget === "input") {
              els.chatInput.value = (els.chatInput.value ? els.chatInput.value + " " : "") + heard;
              els.chatInput.focus();
              els.captionText.textContent = "Heard: " + heard;
              els.captionText.className = "caption-text idle";
            } else {
              els.captionText.textContent = "You: " + heard;
              els.captionText.className = "caption-text";
              if (state.selectedSession) {
                await sendChatMessage(heard);
              }
            }
          } catch (err) {
            showError(String(err.message || err));
          } finally {
            els.pttMainLabel.textContent = "🎙️ TAP TO TALK";
            els.pttSubLabel.textContent = "Unlocks audio, barges in & sends to active session";
            els.btnChatMic.textContent = "🎙️";
          }
        };
        reader.readAsDataURL(blob);
      };
      mediaRecorder = rec;
      rec.start(250);
      state.recording = true;
      els.btnRadioPtt.classList.add("recording");
      els.pttMainLabel.textContent = "⏹ TAP TO SEND";
      els.pttSubLabel.textContent = "Listening… tap anywhere on button when done";
      els.btnChatMic.textContent = "⏹";
    } catch (err) {
      showError(String(err.message || "Microphone permission denied"));
    }
  }

  function renderChatFeed() {
    els.chatFeed.textContent = "";
    if (!state.entries.length) {
      const empty = document.createElement("div");
      empty.style.cssText = "color:var(--muted);font-size:12.5px;padding:12px;text-align:center;";
      empty.textContent = state.selectedSession
        ? "No messages in this session yet."
        : "Select or start a Pi Roam session to chat.";
      els.chatFeed.appendChild(empty);
      return;
    }
    for (const entry of state.entries) {
      const card = document.createElement("div");
      card.className = "msg " + (entry.role === "user" ? "user" : "assistant");
      const body = document.createElement("div");
      body.textContent = entry.text;
      card.appendChild(body);
      if (entry.role === "assistant") {
        const foot = document.createElement("div");
        foot.className = "msg-foot";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "msg-speak";
        btn.textContent = "🔊 Speak";
        btn.addEventListener("click", () => {
          unlockAudioSync();
          if (!state.lease) void claimLeaseExplicit().catch(() => {});
          void requestSpeak(entry.text, "msg-" + entry.id, true).catch((e) => showError(String(e.message || e)));
        });
        foot.appendChild(btn);
        card.appendChild(foot);
      }
      els.chatFeed.appendChild(card);
    }
    els.chatFeed.scrollTop = els.chatFeed.scrollHeight;
  }

  async function refreshHistory() {
    if (!state.selectedSession) return;
    try {
      const data = await apiJson("/bottle/voice/api/history?session=" + encodeURIComponent(state.selectedSession), {
        method: "GET",
      });
      const entries = Array.isArray(data.entries) ? data.entries : [];
      const newOnes = [];
      for (const e of entries) {
        if (e.role === "assistant" && typeof e.id === "number") {
          if (!state.seenAssistantIds.has(e.id)) {
            state.seenAssistantIds.add(e.id);
            if (state.entriesPrimed) newOnes.push(e);
          }
        }
      }
      state.entriesPrimed = true;
      if (JSON.stringify(entries) !== JSON.stringify(state.entries)) {
        state.entries = entries;
        renderChatFeed();
      }
      const sessInfo = data.sessionState || "idle";
      if (state.autoSpeak && isLeaseMine() && sessInfo === "idle" && newOnes.length > 0) {
        const latest = newOnes[newOnes.length - 1];
        void requestSpeak(latest.text, "auto-" + latest.id, false).catch(() => {});
      }
    } catch {}
  }

  async function sendChatMessage(rawText) {
    const text = String(rawText || "").trim();
    if (!text || !state.selectedSession) return;
    await apiJson("/bottle/voice/api/send", {
      method: "POST",
      body: JSON.stringify({ session: state.selectedSession, text }),
    });
    void refreshHistory();
  }

  async function refreshBuddyStage() {
    try {
      const data = await apiJson("/bottle/voice/api/stage" + (state.selectedSession ? "?session=" + encodeURIComponent(state.selectedSession) : ""), {
        method: "GET",
      });
      state.buddyAvailable = Boolean(data.available);
      if (!state.buddyAvailable || !data.active) {
        els.buddyStage.hidden = true;
        return;
      }
      els.buddyStage.hidden = false;
      const active = data.active;
      els.buddyMood.textContent = String(active.mood || "idle").toUpperCase() + (active.speaker ? " · " + active.speaker : "");
      els.buddyBubble.textContent = active.bubble || active.detail || "Standing by";
      if (data.spriteDataUrl) {
        els.buddyAvatar.textContent = "";
        const img = document.createElement("img");
        img.src = data.spriteDataUrl;
        img.alt = active.mood || "buddy";
        els.buddyAvatar.appendChild(img);
      } else {
        els.buddyAvatar.textContent = active.mood === "thinking" ? "💭" : active.mood === "tools" ? "🛠️" : "🤖";
      }
    } catch {
      els.buddyStage.hidden = true;
    }
  }

  // Event Listeners — ZERO focus/visibility auto-stealing!
  els.btnViewRadio.addEventListener("click", () => { state.viewMode = "radio"; renderChrome(); });
  els.btnViewChat.addEventListener("click", () => { state.viewMode = "chat"; renderChrome(); renderChatFeed(); });

  els.btnClaimLease.addEventListener("click", () => {
    unlockAudioSync();
    if (isLeaseMine()) {
      void releaseLeaseExplicit().catch((e) => showError(String(e.message || e)));
    } else {
      void claimLeaseExplicit().catch((e) => showError(String(e.message || e)));
    }
  });

  els.btnAutoSpeak.addEventListener("click", () => {
    unlockAudioSync();
    state.autoSpeak = !state.autoSpeak;
    try { localStorage.setItem(AUTO_KEY, state.autoSpeak ? "true" : "false"); } catch {}
    if (state.autoSpeak && !state.lease) {
      void claimLeaseExplicit().catch(() => {});
    } else if (!state.autoSpeak) {
      stopLocalAudio(true);
    }
    renderChrome();
  });

  els.btnSpeaker.addEventListener("click", () => {
    if (state.speakers.length <= 1) return;
    const idx = state.speakers.findIndex((s) => s.id === activeSpeakerId());
    const next = state.speakers[(idx + 1) % state.speakers.length];
    if (next) {
      state.selectedSpeaker = next.id;
      try { localStorage.setItem(SPEAKER_KEY, next.id); } catch {}
      renderChrome();
    }
  });

  els.btnVibeToggle.addEventListener("click", () => {
    state.vibeOpen = !state.vibeOpen;
    renderChrome();
  });

  els.sessionSelect.addEventListener("change", () => {
    state.selectedSession = els.sessionSelect.value;
    state.entries = [];
    state.seenAssistantIds.clear();
    state.entriesPrimed = false;
    try { localStorage.setItem(SESSION_KEY, state.selectedSession); } catch {}
    renderChatFeed();
    void refreshHistory();
    void refreshBuddyStage();
  });

  els.btnPlayPause.addEventListener("click", () => {
    unlockAudioSync();
    if (!state.lease) void claimLeaseExplicit().catch(() => {});
    if (!state.playingItem) {
      if (state.lastItem) playItem(state.lastItem);
      return;
    }
    if (sharedAudio.paused) {
      sharedAudio.play().catch((e) => showError(String(e.message || e)));
    } else {
      sharedAudio.pause();
    }
    renderChrome();
  });

  els.btnSeekBack.addEventListener("click", () => {
    if (!state.playingItem) return;
    sharedAudio.currentTime = Math.max(0, (sharedAudio.currentTime || 0) - 5);
  });

  els.btnSeekFwd.addEventListener("click", () => {
    if (!state.playingItem) return;
    const d = Number.isFinite(sharedAudio.duration) ? sharedAudio.duration : Infinity;
    sharedAudio.currentTime = Math.min(d - 0.1, (sharedAudio.currentTime || 0) + 5);
  });

  els.btnReplay.addEventListener("click", () => {
    unlockAudioSync();
    if (!state.lease) void claimLeaseExplicit().catch(() => {});
    if (state.lastItem) playItem(state.lastItem);
  });

  els.btnStop.addEventListener("click", () => {
    stopLocalAudio(true);
    void apiJson("/bottle/voice/api/interrupt", {
      method: "POST",
      body: JSON.stringify({ clientId: myClientId, reason: "stopped" }),
    }).catch(() => {});
  });

  els.btnRadioPtt.addEventListener("click", () => { void toggleMic("send"); });
  els.btnChatMic.addEventListener("click", () => { void toggleMic("input"); });

  els.btnChatSend.addEventListener("click", () => {
    unlockAudioSync();
    const val = els.chatInput.value.trim();
    if (!val) return;
    els.chatInput.value = "";
    void sendChatMessage(val).catch((e) => showError(String(e.message || e)));
  });
  els.chatInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      els.btnChatSend.click();
    }
  });

  // Shorten TTL to 15s grace window on unload so page reloads keep their lease seamlessly while closed tabs expire fast
  window.addEventListener("pagehide", () => {
    if (isLeaseMine() && navigator.sendBeacon) {
      const qs = authState.hudToken ? ("?token=" + encodeURIComponent(authState.hudToken)) : "";
      const blob = new Blob([JSON.stringify({ action: "grace", clientId: myClientId })], { type: "application/json" });
      navigator.sendBeacon("/bottle/voice/api/lease" + qs, blob);
    }
  });

  // Unlock modal submission
  els.btnAuthSubmit.addEventListener("click", () => {
    const entered = (els.authTokenInput.value || "").trim();
    if (!entered) return;
    authState.hudToken = entered;
    try { localStorage.setItem(HUD_TOKEN_STORAGE_KEY, entered); } catch {}
    showError("");
    void bootstrap();
  });
  els.authTokenInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      els.btnAuthSubmit.click();
    }
  });

  // Heartbeat every 30s ONLY while holding the lease (never claims/steals)
  setInterval(() => {
    if (!isLeaseMine()) return;
    void apiJson("/bottle/voice/api/lease", {
      method: "POST",
      body: JSON.stringify({ action: "heartbeat", clientId: myClientId }),
    }).then((d) => {
      state.lease = d.lease || null;
      renderChrome();
    }).catch(() => {});
  }, 30000);

  // Live WebSocket for instant lease changes, remote 🔊 plays, bot speech & universal barge-in
  let lastHandledSeq = 0;
  let activeWs = null;
  function connectWs() {
    if (activeWs && (activeWs.readyState === 0 || activeWs.readyState === 1)) return;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const qs = authState.hudToken ? ("?token=" + encodeURIComponent(authState.hudToken)) : "";
    const wsUrl = proto + "//" + location.host + "/bottle/voice/ws" + qs;
    const protocols = (!authState.hudToken && authState.piSignIn)
      ? ["bottle.voice.v1", "pi.token." + authState.piSignIn]
      : undefined;
    const ws = protocols ? new WebSocket(wsUrl, protocols) : new WebSocket(wsUrl);
    activeWs = ws;
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (typeof msg.seq === "number") {
          if (msg.seq <= lastHandledSeq) return;
          lastHandledSeq = msg.seq;
        }
        if (msg.type === "lease") {
          const wasMine = isLeaseMine();
          state.lease = msg.lease || null;
          if (wasMine && !isLeaseMine()) {
            stopLocalAudio(true);
          }
          renderChrome();
        } else if (msg.type === "interrupt") {
          stopLocalAudio(true);
        } else if (msg.type === "play" && msg.clip) {
          const c = msg.clip;
          // Single-Speaker Playback rule: ONLY the active lease target plays!
          if (c.targetClientId && c.targetClientId === myClientId) {
            // Skip duplicate if originated by this exact tab's direct requestSpeak response
            if (c.originClientId === myClientId) return;
            enqueueClip({
              key: c.key,
              token: c.token,
              streamUrl: c.streamUrl,
              captionText: c.captionText,
              speakerLabel: c.speakerLabel,
              pack: c.pack,
            }, Boolean(c.breakIn));
          }
        }
      } catch {}
    };
    ws.onclose = (ev) => {
      activeWs = null;
      if (ev.code === 4401) return;
      setTimeout(connectWs, 2000);
    };
  }

  let pollIntervalId = null;
  async function bootstrap() {
    try {
      const data = await apiJson("/bottle/voice/api/bootstrap", { method: "GET" });
      showError("");
      state.speakers = Array.isArray(data.speakers) ? data.speakers : [];
      state.defaultSpeaker = data.defaultSpeaker || "default";
      state.lease = data.lease || null;
      // If we already hold the active lease across a page reload, immediately refresh full 90s TTL
      if (isLeaseMine()) {
        void apiJson("/bottle/voice/api/lease", {
          method: "POST",
          body: JSON.stringify({ action: "heartbeat", clientId: myClientId }),
        }).then((d) => {
          state.lease = d.lease || state.lease;
          renderChrome();
        }).catch(() => {});
      }
      state.vibeAvailable = Boolean(data.vibeAvailable);
      if (!state.autoInitDone && data.autoSpeak === true) {
        state.autoSpeak = true;
      }
      if (data.defaultView === "radio" || data.defaultView === "chat") {
        state.viewMode = data.defaultView;
      }
      state.sessions = Array.isArray(data.sessions) ? data.sessions : [];
      els.sessionSelect.textContent = "";
      if (state.sessions.length === 0) {
        const opt = document.createElement("option");
        opt.value = "";
        opt.textContent = "No active session";
        els.sessionSelect.appendChild(opt);
      } else {
        for (const s of state.sessions) {
          const opt = document.createElement("option");
          opt.value = s.session;
          opt.textContent = s.name;
          els.sessionSelect.appendChild(opt);
        }
        if (!state.selectedSession || !state.sessions.some((s) => s.session === state.selectedSession)) {
          state.selectedSession = state.sessions[0].session;
        }
        els.sessionSelect.value = state.selectedSession;
      }
      renderChrome();
      void refreshHistory();
      void refreshBuddyStage();
      connectWs();
      if (!pollIntervalId) {
        pollIntervalId = setInterval(() => {
          void refreshHistory();
          if (state.buddyAvailable) void refreshBuddyStage();
        }, 3000);
      }
    } catch (err) {
      if (!err || !err.isAuthError) {
        showError(String((err && err.message) || err));
      }
    }
  }

  // Wake-up resync after mobile sleep/background (NEVER steals lease; only reconnects WS + refreshes history)
  function handleWakeResync() {
    if (document.visibilityState === "hidden") return;
    if (!activeWs || activeWs.readyState !== 1) {
      try { if (activeWs) activeWs.close(); } catch {}
      activeWs = null;
      connectWs();
    }
    void refreshHistory();
    if (state.buddyAvailable) void refreshBuddyStage();
    if (isLeaseMine()) {
      void apiJson("/bottle/voice/api/lease", {
        method: "POST",
        body: JSON.stringify({ action: "heartbeat", clientId: myClientId }),
      }).then((d) => {
        state.lease = d.lease || state.lease;
        renderChrome();
      }).catch(() => {});
    }
  }
  document.addEventListener("visibilitychange", handleWakeResync);
  window.addEventListener("pageshow", handleWakeResync);
  window.addEventListener("online", handleWakeResync);

  renderChrome();
  void bootstrap();
})();
</script>
</body>
</html>`;
}

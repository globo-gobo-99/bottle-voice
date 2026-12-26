// Bottle-Voice v0.2 server facet:
// - Standalone multi-provider TTS & STT (`providers.ts`: optional `bridgeUrl` → Direct ElevenLabs
//   `/stream/with-timestamps` + Scribe v2 → Direct OpenAI)
// - Explicit Single-Speaker Audio Lease (`lease.ts`) with remote `🔊` play routing & universal `🎙️` barge-in
// - Progressive `ClipStream` audio (`GET /bottle/voice/clip`) & word-synced caption cues (`GET /bottle/voice/cues`)
// - Standalone mobile-first Pocket HUD at `GET /bottle/hud` (plus `GET /bottle/voice` → `302` redirect)
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import {
	allow,
	type Ctx,
	constant,
	contribute,
	defineFacet,
	deny,
	idOf,
	type JsonValue,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	type PluginName,
	SelectionList,
	type SessionId,
	sessionOf,
	ThingsList,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import {
	cookie,
	Http,
	type HttpRequest,
	type HttpResponse,
	readCookie,
	ServerRuntime,
	serveSelections,
	uuidv7,
	type WebSocketHandle,
} from "@earendil-works/pi-roam/v1/server";
import { AgentKind, SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import type { ClipStream } from "./clip-stream.ts";
import { BottleVoice, BottleVoiceBot, VoiceSessionFeed } from "./contract.ts";
import { hudCspHeader, renderHudHtml } from "./hud.ts";
import { type AudioLease, LeaseManager, type LeaseSurface } from "./lease.ts";
import { voicePlugin } from "./plugin.ts";
import {
	loadVoiceConfig,
	resolveSpeakerFromConfig,
	type SpeakerProfile,
	selectVoiceProvider,
	synthesizeToClipStream,
	transcribeAudio,
} from "./providers.ts";
import { cleanForSpeech, stripCaptionTags } from "./speech.ts";

const BOTTLE_EMOTE_URL = process.env.BOTTLE_BUDDY_EMOTE_URL ?? "http://127.0.0.1:8799/bottle/emote";
const BOTTLE_STATE_URL = process.env.BOTTLE_BUDDY_STATE_URL ?? "http://127.0.0.1:8799/bottle/state";
const NOT_PERSON = deny("bottle.voice: only a signed-in person may use voice");
const NOT_ALLOWED = deny("bottle.voice: sign-in or session worker required");
const PLUGIN_NAME = "bottle.voice" as PluginName;
const HUD_COOKIE_NAME = "bottle_hud_token";
const SAFE_PACK_ID = /^[a-zA-Z0-9._-]+$/;
const MAX_SPRITE_BYTES = 4 * 1024 * 1024;
const CLIP_TTL_MS = 15 * 60 * 1000;
const MAX_CACHED_CLIPS = 64;
const CLIP_MEDIA_CSP: Readonly<Record<string, readonly string[]>> = {
	"media-src": ["'self'", "blob:", "data:"],
};

const LiveSessions = voicePlugin.selection("live-sessions", {
	kinds: [SessionWorkspace],
	depth: "everything",
	sort: [],
});
const HUD_SESSIONS_SCREEN = voicePlugin.id("hud-sessions");

type ClipEntry = {
	readonly token: string;
	readonly cacheKey: string;
	readonly clip: ClipStream;
	readonly createdAt: number;
};

const clipByToken = new Map<string, ClipEntry>();
const tokenByCacheKey = new Map<string, string>();
const inFlightByCacheKey = new Map<string, Promise<{ token: string; clip: ClipStream; cached: boolean }>>();
export const leaseManager = new LeaseManager();

// Unref'd background sweep so expired 90s leases broadcast `lease: null` to open tabs
const leaseExpiryTimer = setInterval(() => {
	leaseManager.getLease();
}, 10_000);
leaseExpiryTimer.unref?.();

function pruneExpiredClips(now = Date.now()): void {
	for (const [token, entry] of clipByToken) {
		if (now - entry.createdAt > CLIP_TTL_MS) {
			clipByToken.delete(token);
			if (tokenByCacheKey.get(entry.cacheKey) === token) {
				tokenByCacheKey.delete(entry.cacheKey);
			}
		}
	}
	while (clipByToken.size > MAX_CACHED_CLIPS) {
		const oldest = clipByToken.keys().next().value;
		if (!oldest) break;
		const entry = clipByToken.get(oldest);
		clipByToken.delete(oldest);
		if (entry && tokenByCacheKey.get(entry.cacheKey) === oldest) {
			tokenByCacheKey.delete(entry.cacheKey);
		}
	}
}

function makeClipCacheKey(providerTag: string, profile: SpeakerProfile, cleanText: string): string {
	return createHash("sha256")
		.update(`${providerTag}|${profile.id}|${profile.voiceId ?? ""}|${cleanText}`)
		.digest("hex");
}

function isLoopbackAddress(addr: string): boolean {
	return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1" || addr.startsWith("127.");
}

function safeTokenMatch(expected: string, candidate: string): boolean {
	const a = Buffer.from(expected, "utf8");
	const b = Buffer.from(candidate, "utf8");
	if (a.byteLength === 0 || a.byteLength !== b.byteLength) return false;
	return timingSafeEqual(a, b);
}

function configuredHudToken(): string | null {
	const envTok = process.env.BOTTLE_HUD_TOKEN?.trim();
	if (envTok) return envTok;
	const cfgTok = loadVoiceConfig().hudToken?.trim();
	return cfgTok || null;
}

function hudCookieSecret(hudTok: string): Buffer {
	return createHash("sha256").update(`bottle.voice.hud:${hudTok}`).digest();
}

function readRawCookieValue(request: HttpRequest, cookieName: string): string | null {
	const header = request.headers.get("cookie") ?? "";
	if (!header) return null;
	for (const part of header.split(";")) {
		const eq = part.indexOf("=");
		if (eq < 0) continue;
		if (part.slice(0, eq).trim() !== cookieName) continue;
		const val = part.slice(eq + 1).trim();
		try {
			return decodeURIComponent(val);
		} catch {
			return val;
		}
	}
	return null;
}

function buildHudSetCookie(request: HttpRequest, hudTok: string): string {
	const signed = cookie(HUD_COOKIE_NAME, hudTok, {
		secret: hudCookieSecret(hudTok),
		request,
		sameSite: "Lax",
		maxAge: 365 * 24 * 60 * 60,
	});
	// When proxied over HTTPS (e.g. Tailscale Serve -> 127.0.0.1), ensure Secure attribute matches HTTPS
	const isHttps =
		request.origin.startsWith("https://") ||
		request.headers.get("x-forwarded-proto")?.toLowerCase() === "https";
	if (isHttps && !signed.includes("; Secure")) {
		return `${signed}; Secure`;
	}
	return signed;
}

/**
 * Authenticates HUD API & WebSocket requests via any of:
 * 1. Pi Roam's built-in `SignIns` authenticator (`ctx.principal?.kind === "person"` via `Authorization: Bearer <pi.sign-in>`
 *    on HTTP or `pi.token.<pi.sign-in>` WebSocket subprotocol).
 * 2. Configured `hudToken` (`BOTTLE_HUD_TOKEN` / `voices.json.hudToken`) via `?token=...`, `Authorization: Bearer ...`,
 *    Chord HMAC-signed `bottle_hud_token` cookie, or legacy raw `bottle_hud_token` cookie.
 * 3. Direct unproxied loopback (`127.0.0.1` / `::1` with no `x-forwarded-for`).
 */
function authorizeHudRequest(
	request: HttpRequest,
	ctx: Ctx,
): { authorized: boolean; setCookie?: string } {
	if (ctx.principal?.kind === "person") {
		return { authorized: true };
	}
	const hudTok = configuredHudToken();
	if (hudTok) {
		const secret = hudCookieSecret(hudTok);
		const queryTok = request.query.get("token")?.trim() ?? "";
		if (queryTok && safeTokenMatch(hudTok, queryTok)) {
			return {
				authorized: true,
				setCookie: buildHudSetCookie(request, hudTok),
			};
		}
		const authHeader = request.headers.get("authorization") ?? "";
		if (authHeader.startsWith("Bearer ") && safeTokenMatch(hudTok, authHeader.slice(7).trim())) {
			return { authorized: true };
		}
		const signedCookieTok = readCookie(request, HUD_COOKIE_NAME, secret)?.trim() ?? "";
		if (signedCookieTok && safeTokenMatch(hudTok, signedCookieTok)) {
			return { authorized: true };
		}
		const rawCookieTok = readRawCookieValue(request, HUD_COOKIE_NAME)?.trim() ?? "";
		if (rawCookieTok && safeTokenMatch(hudTok, rawCookieTok)) {
			return {
				authorized: true,
				setCookie: buildHudSetCookie(request, hudTok),
			};
		}
	}
	if (!request.headers.get("x-forwarded-for")) {
		const remote = request.remoteAddress ?? "";
		if (remote && isLoopbackAddress(remote)) {
			return { authorized: true };
		}
	}
	return { authorized: false };
}

async function postBuddyCaption(args: {
	text?: string;
	speaker?: string;
	pack?: string;
	mood?: string;
	session?: string;
	clear?: boolean;
}): Promise<boolean> {
	try {
		const targetSession = args.session?.trim() || "active";
		const cleanBubble = args.text ? stripCaptionTags(args.text).slice(0, 140) : "";
		const payload = args.clear
			? { session: targetSession, clear: true }
			: {
					session: targetSession,
					mood: args.mood?.trim() || "working",
					bubble: cleanBubble,
					...(args.speaker ? { speaker: args.speaker.slice(0, 64) } : {}),
					...(args.pack ? { pack: args.pack.slice(0, 64) } : {}),
					ttlSeconds: 12,
				};
		const headers: Record<string, string> = { "Content-Type": "application/json" };
		if (process.env.BOTTLE_STREAM_TOKEN?.trim()) {
			headers.Authorization = `Bearer ${process.env.BOTTLE_STREAM_TOKEN.trim()}`;
		}
		const res = await fetch(BOTTLE_EMOTE_URL, {
			method: "POST",
			headers,
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(1500),
		});
		return res.ok;
	} catch {
		return false;
	}
}

function packsRoot(): string {
	if (process.env.BOTTLE_PACKS_DIR?.trim()) return resolve(process.env.BOTTLE_PACKS_DIR.trim());
	const unifiedDir = join(homedir(), ".config", "bottle", "packs");
	if (existsSync(unifiedDir)) return unifiedDir;
	return join(homedir(), ".config", "bottle-packs");
}

function mimeForSpriteExt(ext: string): string | null {
	switch (ext.toLowerCase()) {
		case ".png":
			return "image/png";
		case ".webp":
			return "image/webp";
		case ".gif":
			return "image/gif";
		case ".jpg":
		case ".jpeg":
			return "image/jpeg";
		case ".svg":
			return "image/svg+xml";
		default:
			return null;
	}
}

function loadLocalPackSpriteDataUrl(packId: string | null | undefined, mood: string): string | null {
	const root = packsRoot();
	if (!existsSync(root)) return null;
	const chosenPack = packId && SAFE_PACK_ID.test(packId) ? packId : null;
	if (!chosenPack) return null;
	try {
		const packDir = join(root, chosenPack);
		const manifestPath = join(packDir, "pack.json");
		if (!existsSync(manifestPath)) return null;
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
			sprites?: Record<string, string>;
		};
		const rel = manifest.sprites?.[mood] ?? manifest.sprites?.idle;
		if (!rel) return null;
		const spritePath = resolve(packDir, rel);
		if (!existsSync(spritePath)) return null;
		const st = statSync(spritePath);
		if (!st.isFile() || st.size > MAX_SPRITE_BYTES) return null;
		const mime = mimeForSpriteExt(extname(spritePath));
		if (!mime) return null;
		return `data:${mime};base64,${readFileSync(spritePath).toString("base64")}`;
	} catch {
		return null;
	}
}

async function fetchBuddyStageSnapshot(
	askedSession: string | null,
	defaultPack?: string,
): Promise<{
	available: boolean;
	active: Record<string, unknown> | null;
	spriteDataUrl: string | null;
}> {
	try {
		const url = new URL(BOTTLE_STATE_URL);
		if (askedSession) url.searchParams.set("session", askedSession);
		const headers: Record<string, string> = {};
		if (process.env.BOTTLE_STREAM_TOKEN?.trim()) {
			headers.Authorization = `Bearer ${process.env.BOTTLE_STREAM_TOKEN.trim()}`;
		}
		const res = await fetch(url, {
			headers,
			signal: AbortSignal.timeout(1200),
		});
		if (!res.ok) return { available: false, active: null, spriteDataUrl: null };
		const data = (await res.json()) as {
			ok?: boolean;
			active?: Record<string, unknown> | null;
		};
		if (!data?.ok) return { available: false, active: null, spriteDataUrl: null };
		const active = data.active ?? null;
		const mood = typeof active?.mood === "string" ? active.mood : "idle";
		const pack = (typeof active?.pack === "string" && active.pack) || defaultPack || null;
		const spriteDataUrl = active ? loadLocalPackSpriteDataUrl(pack, mood) : null;
		return {
			available: true,
			active,
			spriteDataUrl,
		};
	} catch {
		return { available: false, active: null, spriteDataUrl: null };
	}
}

function isPluginActive(runtime: ServerRuntime | undefined, pluginName: string): boolean {
	try {
		const rows = runtime?.plugins.rows();
		if (!rows) return false;
		const applied = rows.applied;
		return Boolean(
			applied?.server?.[pluginName as PluginName] ||
				applied?.web?.[pluginName as PluginName] ||
				applied?.worker?.[pluginName as PluginName],
		);
	} catch {
		return false;
	}
}

async function listHudSessions(
	runtime: ServerRuntime | undefined,
	ctx: Ctx,
): Promise<{ session: string; name: string; state: string; lastActivityAt: number }[]> {
	const serverHost = runtime?.host;
	if (!serverHost) return [];
	const out: { session: string; name: string; state: string; lastActivityAt: number }[] = [];
	try {
		await serverHost.root(async (root) => {
			const listObj = await root.get(SelectionList, {
				screen: HUD_SESSIONS_SCREEN,
				selection: LiveSessions.name,
				workspace: PI_WORKSPACE,
			});
			const watched = await listObj.list.watch(ctx);
			watched.start(async () => {});
			try {
				for (const row of watched.value.rows) {
					const session = sessionOf(row.row as WorkspaceId);
					try {
						const things = await root.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
						const tWatch = await things.list.watch(ctx);
						tWatch.start(async () => {});
						const own = tWatch.value.rows.find((r) => r.from === null);
						await tWatch.stop();
						if (!own) continue;
						const thing = idOf(AgentKind, own);
						const agent = await root.get(AgentKind.contract, { workspace: session, thing });
						const convWatch = await agent.conversations.watch(ctx);
						convWatch.start(async () => {});
						const mainKey = agent.main.value;
						const primary = convWatch.value.rows.find((c) => c.conversation === mainKey) ?? convWatch.value.rows[0];
						await convWatch.stop();
						out.push({
							session,
							name: row.name || primary?.name || session.slice(0, 8),
							state: primary?.run?.kind ?? "idle",
							lastActivityAt: primary?.lastActivityAt ?? 0,
						});
					} catch {
						// Skip archived or inaccessible sessions
					}
				}
			} finally {
				await watched.stop();
			}
		}, ctx);
	} catch {
		return [];
	}
	out.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
	const extTargets = loadVoiceConfig().externalTargets;
	for (const t of extTargets) {
		out.push({
			session: `ext:${t.id}`,
			name: `⚡ ${t.label}`,
			state: "external",
			lastActivityAt: 0,
		});
	}
	return out;
}

async function prepareStreamClip(args: {
	text: string;
	profile: SpeakerProfile;
	breakIn?: boolean;
}): Promise<{ token: string; clip: ClipStream; cached: boolean }> {
	pruneExpiredClips();
	const cfg = loadVoiceConfig();
	const provider = selectVoiceProvider(cfg);
	const cleanText = cleanForSpeech(args.text);
	const providerTag =
		provider.kind === "bridge"
			? `bridge:${provider.bridgeUrl}`
			: provider.kind === "elevenlabs"
				? `el:${provider.ttsModel}`
				: `oa:${provider.ttsModel}`;
	const cacheKey = makeClipCacheKey(providerTag, args.profile, cleanText);

	const existingToken = tokenByCacheKey.get(cacheKey);
	if (existingToken) {
		const existing = clipByToken.get(existingToken);
		if (existing && !existing.clip.error) {
			return { token: existing.token, clip: existing.clip, cached: true };
		}
		tokenByCacheKey.delete(cacheKey);
	}
	const inflight = inFlightByCacheKey.get(cacheKey);
	if (inflight) {
		const res = await inflight;
		return { ...res, cached: true };
	}
	const job = (async () => {
		const { clip } = await synthesizeToClipStream({
			rawText: args.text,
			profile: args.profile,
			breakIn: args.breakIn,
			config: cfg,
		});
		const token = randomBytes(24).toString("hex");
		const entry: ClipEntry = { token, cacheKey, clip, createdAt: Date.now() };
		clipByToken.set(token, entry);
		tokenByCacheKey.set(cacheKey, token);
		pruneExpiredClips();
		return { token, clip, cached: false };
	})();
	inFlightByCacheKey.set(cacheKey, job);
	try {
		return await job;
	} finally {
		inFlightByCacheKey.delete(cacheKey);
	}
}

async function handleSpeakAndRoute(args: {
	text: string;
	key?: string;
	speaker?: string;
	voiceId?: string;
	speakerLabel?: string;
	breakIn?: boolean;
	clientId?: string;
	routeToLease?: boolean;
	session?: string;
}) {
	const cfg = loadVoiceConfig();
	const profile = resolveSpeakerFromConfig(cfg, {
		speaker: args.speaker,
		voiceId: args.voiceId,
		speakerLabel: args.speakerLabel,
	});
	const cleanText = cleanForSpeech(args.text);
	if (!cleanText) {
		return {
			audioBase64: "",
			mimeType: "audio/mpeg",
			speaker: profile.id,
			speakerLabel: profile.label,
			...(profile.pack ? { pack: profile.pack } : {}),
		};
	}

	const { token, clip, cached } = await prepareStreamClip({
		text: args.text,
		profile,
		breakIn: args.breakIn,
	});
	const streamUrl = `/bottle/voice/clip?tok=${token}`;
	const cuesUrl = `/bottle/voice/cues?tok=${token}`;
	const clipKey = args.key?.trim() || `clip-${token.slice(0, 12)}`;

	const routed = leaseManager.routePlay(
		{
			id: randomBytes(8).toString("hex"),
			key: clipKey,
			token,
			streamUrl,
			cuesUrl,
			mimeType: clip.mimeType,
			captionText: args.text,
			speaker: profile.id,
			speakerLabel: profile.label,
			...(profile.pack ? { pack: profile.pack } : {}),
			breakIn: Boolean(args.breakIn),
			...(args.session ? { session: args.session } : {}),
		},
		{
			originClientId: args.clientId,
			routeToLease: args.routeToLease !== false,
		},
	);

	return {
		audioBase64: "",
		token,
		streamUrl,
		cuesUrl,
		cached,
		mimeType: clip.mimeType,
		speaker: profile.id,
		speakerLabel: profile.label,
		...(profile.pack ? { pack: profile.pack } : {}),
		routedRemote: routed.routedRemote,
		...(routed.routedToDevice ? { routedToDevice: routed.routedToDevice } : {}),
		...(routed.targetClientId ? { targetClientId: routed.targetClientId } : {}),
	};
}

function serveClipRoute(request: HttpRequest): HttpResponse {
	pruneExpiredClips();
	const tok = request.query.get("tok")?.trim() ?? "";
	if (!/^[a-f0-9]{48}$/.test(tok)) {
		return { kind: "error", status: 404, message: "Audio clip not found" };
	}
	const entry = clipByToken.get(tok);
	if (!entry) {
		return { kind: "error", status: 404, message: "Audio clip expired or not found" };
	}
	const { clip } = entry;
	if (clip.error && clip.totalBytes === 0) {
		return { kind: "error", status: 502, message: clip.error };
	}
	if (clip.done && !clip.error) {
		return {
			kind: "bytes",
			mime: clip.mimeType,
			size: clip.totalBytes,
			ranges: true,
			inline: true,
			headers: { "cache-control": "private, max-age=300" },
			read: (offset, length, ctx) => clip.read(offset, length, ctx.abortSignal),
		};
	}
	return {
		kind: "bytes",
		mime: clip.mimeType,
		inline: true,
		headers: { "cache-control": "no-store" },
		read: (offset, length, ctx) => clip.read(offset, length, ctx.abortSignal),
	};
}

function serveCuesRoute(request: HttpRequest): HttpResponse {
	pruneExpiredClips();
	const tok = request.query.get("tok")?.trim() ?? "";
	if (!/^[a-f0-9]{48}$/.test(tok)) {
		return { kind: "error", status: 404, message: "Cue stream not found" };
	}
	const entry = clipByToken.get(tok);
	if (!entry) {
		return { kind: "error", status: 404, message: "Cue stream expired or not found" };
	}
	return {
		kind: "json",
		headers: { "cache-control": "no-store" },
		value: {
			ok: true,
			done: entry.clip.done,
			hasTimestampCues: entry.clip.hasTimestampCues,
			cues: [...entry.clip.cues],
		},
	};
}

function admitBotOrPerson(principal: PiRoamPrincipal) {
	if (principal.kind === "person") return allow({ role: "person" });
	if (principal.kind === "worker") return allow({ role: "worker" });
	return NOT_ALLOWED;
}

export default defineFacet((host) => {
	serveSelections(host, [LiveSessions]);

	contribute(host, voicePlugin.id("http-routes"), (self) => {
		const runtime = self.registry(ServerRuntime);

		self.contribute(Http, {
			csp: CLIP_MEDIA_CSP,
			routes: {
				"GET /bottle/voice": {
					public: true,
					page: true,
					handler: async (request): Promise<HttpResponse> => {
						const qs = request.query.toString();
						return {
							kind: "redirect",
							to: qs ? `/bottle/hud?${qs}` : "/bottle/hud",
							status: 302,
						};
					},
				},

				"GET /bottle/hud": {
					public: true,
					page: true,
					handler: async (request, ctx): Promise<HttpResponse> => {
						// Static zero-data HTML shell (matching Pi Roam's `GET /` SPA shell): Pi Roam stores browser sign-ins
						// in `localStorage["pi.sign-in"]` (no sign-in cookies), so serving the shell lets already-signed-in
						// Pi Roam tabs authenticate immediately via `Authorization: Bearer <pi.sign-in>`, while `?token=`
						// also mints a signed HttpOnly cookie for Home Screen PWAs. All `/bottle/voice/api/*` & WS routes enforce auth.
						const auth = authorizeHudRequest(request, ctx);
						const csp = hudCspHeader(request.nonce, request.origin);
						return {
							kind: "html",
							status: 200,
							headers: {
								"Content-Security-Policy": csp,
								...(auth.setCookie ? { "Set-Cookie": auth.setCookie } : {}),
							},
							body: renderHudHtml({ nonce: request.nonce }),
						};
					},
				},

				"GET /bottle/voice/clip": {
					public: true,
					handler: async (request) => serveClipRoute(request),
				},

				"GET /bottle/voice/cues": {
					public: true,
					handler: async (request) => serveCuesRoute(request),
				},

				"GET /bottle/voice/api/bootstrap": {
					public: true,
					handler: async (request, ctx): Promise<HttpResponse> => {
						if (!authorizeHudRequest(request, ctx).authorized) {
							return { kind: "error", status: 401, message: "bottle.voice: sign-in or HUD token required" };
						}
						const cfg = loadVoiceConfig();
						let providerKind: string | null = null;
						try {
							providerKind = selectVoiceProvider(cfg).kind;
						} catch {
							providerKind = null;
						}
						const sessions = await listHudSessions(runtime.value, ctx);
						const vibeAvailable = isPluginActive(runtime.value, "bottle.vibe");
						return {
							kind: "json",
							headers: { "cache-control": "no-store" },
							value: {
								ok: true,
								providerKind,
								defaultSpeaker: cfg.defaultSpeaker,
								speakers: Object.values(cfg.speakers).map((s) => ({
									id: s.id,
									label: s.label,
									...(s.pack ? { pack: s.pack } : {}),
								})),
								defaultView: cfg.defaultView,
								modules: [...cfg.modules],
								pinEnabled: cfg.pinEnabled,
								autoSpeak: cfg.autoSpeak,
								lease: leaseManager.getLease(),
								sessions,
								vibeAvailable,
							},
						};
					},
				},

				"POST /bottle/voice/api/lease": {
					public: true,
					handler: async (request, ctx): Promise<HttpResponse> => {
						if (!authorizeHudRequest(request, ctx).authorized) {
							return { kind: "error", status: 401, message: "bottle.voice: sign-in or HUD token required" };
						}
						const body = (await request.json(4096)) as {
							action?: string;
							clientId?: string;
							device?: string;
							surface?: string;
						} | null;
						const clientId = (body?.clientId ?? "").trim();
						if (!clientId) {
							return { kind: "error", status: 400, message: "clientId required" };
						}
						const action = (body?.action ?? "claim").trim().toLowerCase();
						if (action === "release") {
							const released = leaseManager.release(clientId);
							return { kind: "json", value: { ok: true, released, lease: leaseManager.getLease() } };
						}
						if (action === "grace") {
							const lease = leaseManager.grace(clientId);
							return { kind: "json", value: { ok: true, lease } };
						}
						if (action === "heartbeat") {
							const lease = leaseManager.heartbeat(clientId);
							return { kind: "json", value: { ok: true, lease } };
						}
						const surface: LeaseSurface = body?.surface === "hud" ? "hud" : "roam";
						const device = (body?.device ?? "").trim() || "Browser";
						const lease = leaseManager.claim({ clientId, device, surface });
						return { kind: "json", value: { ok: true, lease } };
					},
				},

				"POST /bottle/voice/api/speak": {
					public: true,
					handler: async (request, ctx): Promise<HttpResponse> => {
						if (!authorizeHudRequest(request, ctx).authorized) {
							return { kind: "error", status: 401, message: "bottle.voice: sign-in or HUD token required" };
						}
						const body = (await request.json(65536)) as {
							text?: string;
							key?: string;
							speaker?: string;
							voiceId?: string;
							speakerLabel?: string;
							breakIn?: boolean;
							clientId?: string;
							routeToLease?: boolean;
							session?: string;
						} | null;
						try {
							const res = await handleSpeakAndRoute({
								text: body?.text ?? "",
								key: body?.key,
								speaker: body?.speaker,
								voiceId: body?.voiceId,
								speakerLabel: body?.speakerLabel,
								breakIn: body?.breakIn,
								clientId: body?.clientId,
								routeToLease: body?.routeToLease,
								session: body?.session,
							});
							return { kind: "json", value: { ok: true, ...res } };
						} catch (err) {
							return {
								kind: "json",
								status: 502,
								value: { ok: false, message: err instanceof Error ? err.message : String(err) },
							};
						}
					},
				},

				"POST /bottle/voice/api/stt": {
					public: true,
					handler: async (request, ctx): Promise<HttpResponse> => {
						if (!authorizeHudRequest(request, ctx).authorized) {
							return { kind: "error", status: 401, message: "bottle.voice: sign-in or HUD token required" };
						}
						const body = (await request.json(12 * 1024 * 1024)) as {
							audioBase64?: string;
							mimeType?: string;
						} | null;
						const b64 = (body?.audioBase64 ?? "").trim();
						if (!b64) {
							return { kind: "json", value: { ok: true, text: "" } };
						}
						try {
							const bytes = new Uint8Array(Buffer.from(b64, "base64"));
							const result = await transcribeAudio({
								audioBytes: bytes,
								mimeType: body?.mimeType || "audio/webm",
							});
							return { kind: "json", value: { ok: true, text: result.text } };
						} catch (err) {
							return {
								kind: "json",
								status: 502,
								value: { ok: false, message: err instanceof Error ? err.message : String(err) },
							};
						}
					},
				},

				"POST /bottle/voice/api/interrupt": {
					public: true,
					handler: async (request, ctx): Promise<HttpResponse> => {
						if (!authorizeHudRequest(request, ctx).authorized) {
							return { kind: "error", status: 401, message: "bottle.voice: sign-in or HUD token required" };
						}
						const body = (await request.json(4096)) as {
							clientId?: string;
							reason?: string;
							session?: string;
						} | null;
						leaseManager.interrupt({
							originClientId: body?.clientId,
							reason: body?.reason,
						});
						await postBuddyCaption({ clear: true, session: body?.session });
						return { kind: "json", value: { ok: true } };
					},
				},

				"POST /bottle/voice/api/caption": {
					public: true,
					handler: async (request, ctx): Promise<HttpResponse> => {
						if (!authorizeHudRequest(request, ctx).authorized) {
							return { kind: "error", status: 401, message: "bottle.voice: sign-in or HUD token required" };
						}
						const body = (await request.json(4096)) as {
							text?: string;
							speaker?: string;
							pack?: string;
							mood?: string;
							session?: string;
							clear?: boolean;
						} | null;
						const ok = await postBuddyCaption(body ?? { clear: true });
						return { kind: "json", value: { ok } };
					},
				},

				"GET /bottle/voice/api/stage": {
					public: true,
					handler: async (request, ctx): Promise<HttpResponse> => {
						if (!authorizeHudRequest(request, ctx).authorized) {
							return { kind: "error", status: 401, message: "bottle.voice: sign-in or HUD token required" };
						}
						const cfg = loadVoiceConfig();
						const defaultPack = cfg.speakers[cfg.defaultSpeaker]?.pack;
						const snap = await fetchBuddyStageSnapshot(request.query.get("session"), defaultPack);
						return {
							kind: "json",
							headers: { "cache-control": "no-store" },
							value: {
								ok: true,
								available: snap.available,
								active: (snap.active ?? null) as JsonValue,
								spriteDataUrl: snap.spriteDataUrl,
							},
						};
					},
				},

				"GET /bottle/voice/api/history": {
					public: true,
					handler: async (request, ctx): Promise<HttpResponse> => {
						if (!authorizeHudRequest(request, ctx).authorized) {
							return { kind: "error", status: 401, message: "bottle.voice: sign-in or HUD token required" };
						}
						const session = (request.query.get("session") ?? "").trim() as SessionId;
						if (session.startsWith("ext:")) {
							return {
								kind: "json",
								headers: { "cache-control": "no-store" },
								value: { ok: true, session, sessionState: "external", entries: [] },
							};
						}
						const serverHost = runtime.value?.host;
						if (!session || !serverHost) {
							return { kind: "json", value: { ok: true, entries: [], sessionState: "idle" } };
						}
						try {
							const sessions = await listHudSessions(runtime.value, ctx);
							const found = sessions.find((s) => s.session === session);
							const result = await serverHost.root(async (root) => {
								const feed = await root.get(VoiceSessionFeed, { session });
								return feed.history({ limit: 24 }, ctx);
							}, ctx);
							return {
								kind: "json",
								headers: { "cache-control": "no-store" },
								value: {
									ok: true,
									session,
									sessionState: found?.state ?? "idle",
									entries: result.entries as JsonValue[],
								},
							};
						} catch {
							return { kind: "json", value: { ok: true, entries: [], sessionState: "idle" } };
						}
					},
				},

				"POST /bottle/voice/api/send": {
					public: true,
					handler: async (request, ctx): Promise<HttpResponse> => {
						if (!authorizeHudRequest(request, ctx).authorized) {
							return { kind: "error", status: 401, message: "bottle.voice: sign-in or HUD token required" };
						}
						const body = (await request.json(65536)) as {
							session?: string;
							text?: string;
						} | null;
						const session = (body?.session ?? "").trim() as SessionId;
						const text = (body?.text ?? "").trim();
						if (!session || !text) {
							return { kind: "error", status: 400, message: "session and text required" };
						}
						if (session.startsWith("ext:")) {
							const targetId = session.slice(4);
							const cfg = loadVoiceConfig();
							const target = cfg.externalTargets.find((t) => t.id === targetId);
							if (!target) {
								return { kind: "error", status: 404, message: `Unknown external target: ${targetId}` };
							}
							const headers: Record<string, string> = { "Content-Type": "application/json" };
							if (target.bearerToken) {
								headers.Authorization = `Bearer ${target.bearerToken}`;
							} else if (target.useBridgeAuth) {
								const sel = selectVoiceProvider(cfg);
								if (sel.kind === "bridge" && sel.bearerToken) {
									headers.Authorization = `Bearer ${sel.bearerToken}`;
								}
							}
							const payload: Record<string, unknown> = {
								...(target.extraBody ?? {}),
								[target.bodyField || "text"]: text,
							};
							try {
								const upstream = await fetch(target.webhookUrl, {
									method: "POST",
									headers,
									body: JSON.stringify(payload),
									signal: AbortSignal.timeout(10_000),
								});
								if (!upstream.ok) {
									const detail = await upstream.text().catch(() => upstream.statusText);
									return {
										kind: "error",
										status: 502,
										message: `External target '${target.label}' failed (${upstream.status}): ${detail.slice(0, 160)}`,
									};
								}
								return { kind: "json", value: { ok: true, session, external: true, target: target.id } };
							} catch (e) {
								return {
									kind: "error",
									status: 502,
									message: `External target '${target.label}' unreachable: ${e instanceof Error ? e.message : String(e)}`,
								};
							}
						}
						const serverHost = runtime.value?.host;
						if (!serverHost) {
							return { kind: "error", status: 503, message: "server host unavailable" };
						}
						const reqId = uuidv7();
						await serverHost.root(async (root) => {
							const ctrl = await root.get(SessionControl, { session });
							await ctrl.send(
								{
									text,
									author: { kind: "plugin", plugin: PLUGIN_NAME, name: "hud" },
									requestId: reqId,
								},
								ctx,
							);
						}, ctx);
						return { kind: "json", value: { ok: true, session, requestId: reqId } };
					},
				},
			},

			sockets: {
				"/bottle/voice/ws": {
					public: true,
					handler: async (socket: WebSocketHandle, request: HttpRequest, ctx): Promise<void> => {
						if (!authorizeHudRequest(request, ctx).authorized) {
							socket.close(4401, "sign-in or HUD token required");
							return;
						}
						const sendJson = (payload: unknown) => {
							if (socket.readyState === 1) {
								socket.send(JSON.stringify(payload));
							}
						};

						sendJson({
							seq: 0,
							type: "lease",
							lease: leaseManager.getLease(),
							ts: Date.now(),
						});

						const unsub = leaseManager.subscribe((ev) => {
							sendJson(ev);
						});
						const ping = setInterval(() => {
							sendJson({ type: "ping", ts: Date.now() });
						}, 25_000);

						await new Promise<void>((resolve) => {
							socket.on("close", () => resolve());
							socket.on("error", () => resolve());
						});
						clearInterval(ping);
						unsub();
					},
				},
			},
		});
	});

	host.serve(
		BottleVoice,
		(_params, _principal, _admitted, self) => {
			const leaseSig = self.writable<AudioLease | null>(leaseManager.getLease());
			const eventSig = self.writable<JsonValue>((leaseManager.getLastEvent() ?? null) as unknown as JsonValue);

			const unsub = leaseManager.subscribe((ev) => {
				try {
					if (ev.type === "lease") {
						leaseSig.set(ev.lease);
					}
					eventSig.set(ev as unknown as JsonValue);
				} catch {
					unsub();
				}
			});

			return {
				ok: constant(true),
				lease: self.derive([leaseSig], ([v]) => v),
				lastEvent: self.derive([eventSig], ([v]) => v),

				listSpeakers: async () => {
					const cfg = loadVoiceConfig();
					let providerKind: string | undefined;
					try {
						providerKind = selectVoiceProvider(cfg).kind;
					} catch {
						providerKind = undefined;
					}
					return {
						defaultSpeaker: cfg.defaultSpeaker,
						speakers: Object.values(cfg.speakers).map((s) => ({
							id: s.id,
							label: s.label,
							...(s.pack ? { pack: s.pack } : {}),
						})),
						defaultView: cfg.defaultView,
						modules: [...cfg.modules],
						pinEnabled: cfg.pinEnabled,
						autoSpeak: cfg.autoSpeak,
						...(providerKind ? { providerKind } : {}),
					};
				},

				stt: async ({ audioBase64, mimeType }) => {
					const trimmed = audioBase64.trim();
					if (!trimmed) return { text: "" };
					const bytes = new Uint8Array(Buffer.from(trimmed, "base64"));
					const result = await transcribeAudio({ audioBytes: bytes, mimeType });
					return { text: result.text };
				},

				speak: async (args) => handleSpeakAndRoute(args),

				cues: async ({ token }) => {
					pruneExpiredClips();
					const entry = clipByToken.get(token.trim());
					if (!entry) {
						return { done: true, hasTimestampCues: false, cues: [] };
					}
					return {
						done: entry.clip.done,
						hasTimestampCues: entry.clip.hasTimestampCues,
						cues: [...entry.clip.cues],
					};
				},

				claimLease: async ({ clientId, device, surface }) => {
					const lease = leaseManager.claim({
						clientId,
						device,
						surface: surface === "hud" ? "hud" : "roam",
					});
					return { lease };
				},

				heartbeatLease: async ({ clientId }) => ({
					lease: leaseManager.heartbeat(clientId),
				}),

				releaseLease: async ({ clientId }) => ({
					released: leaseManager.release(clientId),
				}),

				interrupt: async ({ clientId, reason, session }) => {
					leaseManager.interrupt({ originClientId: clientId, reason });
					await postBuddyCaption({
						...(reason?.trim() && reason !== "barge-in" ? { text: `⚡ ${reason.trim()}`, mood: "idle" } : { clear: true }),
						session,
					});
					return { ok: true };
				},

				caption: async (args) => {
					const ok = await postBuddyCaption(args);
					return { ok };
				},
			};
		},
		{
			admit: (_params, principal) =>
				constant(principal.kind === "person" ? allow({ person: principal.person }) : NOT_PERSON),
		},
	);

	host.serve(
		BottleVoiceBot,
		() => ({
			ok: constant(true),
			speak: async ({ text, speaker, voiceId, speakerLabel, breakIn, caption, session }) => {
				const cfg = loadVoiceConfig();
				const profile = resolveSpeakerFromConfig(cfg, { speaker, voiceId, speakerLabel });
				const cleanText = cleanForSpeech(text);
				if (!cleanText) {
					return {
						ok: false,
						speaker: profile.id,
						speakerLabel: profile.label,
						...(profile.pack ? { pack: profile.pack } : {}),
					};
				}

				const routed = await handleSpeakAndRoute({
					text,
					key: `bot-${Date.now()}`,
					speaker,
					voiceId,
					speakerLabel,
					breakIn: breakIn ?? true,
					routeToLease: true,
					session,
				});

				// When no active browser lease holder is open (e.g. TTY-only session), still push initial buddy bubble
				if (caption !== false && !routed.targetClientId) {
					void postBuddyCaption({
						text: `${profile.label}: ${stripCaptionTags(cleanText)}`,
						speaker: profile.label,
						pack: profile.pack,
						mood: "working",
						session,
					});
				}

				return {
					ok: true,
					speaker: profile.id,
					speakerLabel: profile.label,
					audioUrl: routed.streamUrl,
					streamUrl: routed.streamUrl,
					...(routed.routedToDevice ? { routedToDevice: routed.routedToDevice } : {}),
					...(profile.pack ? { pack: profile.pack } : {}),
				};
			},

			interrupt: async ({ reason, session }) => {
				leaseManager.interrupt({ reason });
				const ok = await postBuddyCaption({
					...(reason?.trim() ? { text: `⚡ ${reason.trim()}`, mood: "idle" } : { clear: true }),
					session,
				});
				return { ok };
			},
		}),
		{
			admit: (_params, principal) => constant(admitBotOrPerson(principal)),
		},
	);
});

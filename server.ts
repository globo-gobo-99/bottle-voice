// Bottle-Voice server facet: proxies STT and multi-speaker TTS requests to the local voice-bridge voice bridge (:8443),
// loads optional external speaker profiles from ~/.config/bench-buddy/voices.json, and forwards live captions
// (with speaker & pack hints) to Desk Goblin / BenchBuddy.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { allow, constant, defineFacet, deny, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { EchoVoice, EchoVoiceBot } from "./contract.ts";

const ECHO_D_BASE = process.env.BOTTLE_VOICE_URL ?? "http://127.0.0.1:8443";
const BOTTLE_EMOTE_URL =
	process.env.BOTTLE_BUDDY_EMOTE_URL ?? process.env.GOBLIN_EMOTE_URL ?? "http://127.0.0.1:8799/bottle/emote";
const TOKENS_PATH = process.env.BOTTLE_VOICE_TOKENS_PATH ?? "";
const NOT_PERSON = deny("bottle.voice: only a signed-in person may use voice");
const NOT_ALLOWED = deny("bottle.voice: sign-in or session worker required");

type SpeakerProfile = {
	readonly id: string;
	readonly label: string;
	readonly voiceId?: string;
	readonly pack?: string;
};

type VoiceConfig = {
	readonly bridgeUrl?: string;
	readonly tokensPath?: string;
	readonly defaultSpeaker: string;
	readonly speakers: Record<string, SpeakerProfile>;
	readonly defaultView: "auto" | "radio" | "chat";
	readonly modules: readonly string[];
	readonly pinEnabled: boolean;
};

function profilesPath(): string {
	if (process.env.BOTTLE_VOICE_CONFIG_PATH) return resolve(process.env.BOTTLE_VOICE_CONFIG_PATH);
	const bottlePath = join(homedir(), ".config", "bottle", "voices.json");
	if (existsSync(bottlePath)) return bottlePath;
	return join(homedir(), ".config", "bench-buddy", "voices.json");
}

function loadVoiceConfig(): VoiceConfig {
	const path = profilesPath();
	if (!existsSync(path)) {
		return {
			defaultSpeaker: "default",
			speakers: {
				default: { id: "default", label: "Default" },
			},
			defaultView: "auto",
			modules: [],
			pinEnabled: false,
		};
	}
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as {
			bridgeUrl?: string;
			tokensPath?: string;
			defaultSpeaker?: string;
			defaultView?: string;
			modules?: unknown;
			pinEnabled?: boolean;
			pin_enabled?: boolean;
			speakers?: Record<string, { label?: string; voiceId?: string; voice_id?: string; pack?: string }>;
		};
		const speakers: Record<string, SpeakerProfile> = {};
		for (const [key, entry] of Object.entries(raw.speakers ?? {})) {
			const id = key.trim().toLowerCase();
			if (!id || !entry || typeof entry !== "object") continue;
			const voiceId = (entry.voiceId ?? entry.voice_id ?? "").trim() || undefined;
			const pack = entry.pack?.trim() || undefined;
			speakers[id] = {
				id,
				label: (entry.label ?? id).trim() || id,
				...(voiceId ? { voiceId } : {}),
				...(pack ? { pack } : {}),
			};
		}
		const keys = Object.keys(speakers);
		if (keys.length === 0) {
			speakers.default = { id: "default", label: "Default" };
		}
		const requestedDefault = (raw.defaultSpeaker ?? "").trim().toLowerCase();
		const defaultSpeaker = requestedDefault && speakers[requestedDefault] ? requestedDefault : (keys[0] ?? "default");
		const viewRaw = (raw.defaultView ?? "").trim().toLowerCase();
		const defaultView: "auto" | "radio" | "chat" = viewRaw === "radio" || viewRaw === "chat" ? viewRaw : "auto";
		const modules = Array.isArray(raw.modules)
			? raw.modules.map((m) => String(m ?? "").trim()).filter((m) => m.length > 0 && m.length <= 48)
			: [];
		const pinEnabled = Boolean(raw.pinEnabled ?? raw.pin_enabled ?? false);
		return {
			...(raw.bridgeUrl?.trim() ? { bridgeUrl: raw.bridgeUrl.trim() } : {}),
			...(raw.tokensPath?.trim() ? { tokensPath: raw.tokensPath.trim() } : {}),
			defaultSpeaker,
			speakers,
			defaultView,
			modules,
			pinEnabled,
		};
	} catch {
		return {
			defaultSpeaker: "default",
			speakers: {
				default: { id: "default", label: "Default" },
			},
			defaultView: "auto",
			modules: [],
			pinEnabled: false,
		};
	}
}

function resolveSpeaker(args: {
	speaker?: string;
	voiceId?: string;
	speakerLabel?: string;
}): SpeakerProfile {
	const cfg = loadVoiceConfig();
	const key = (args.speaker ?? cfg.defaultSpeaker).trim().toLowerCase();
	const base = cfg.speakers[key] ?? cfg.speakers[cfg.defaultSpeaker] ?? { id: key || "default", label: key || "Default" };
	const voiceId = args.voiceId?.trim() || base.voiceId;
	const label = args.speakerLabel?.trim() || base.label;
	return {
		id: base.id,
		label,
		...(voiceId ? { voiceId } : {}),
		...(base.pack ? { pack: base.pack } : {}),
	};
}

function effectiveBridgeUrl(): string {
	return process.env.BOTTLE_VOICE_URL?.trim() || loadVoiceConfig().bridgeUrl || ECHO_D_BASE;
}

function loadVoiceToken(): string | null {
	if (process.env.BOTTLE_VOICE_TOKEN?.trim()) return process.env.BOTTLE_VOICE_TOKEN.trim();
	const tokPath = process.env.BOTTLE_VOICE_TOKENS_PATH?.trim() || loadVoiceConfig().tokensPath || TOKENS_PATH;
	if (!tokPath) return null;
	try {
		const raw = readFileSync(tokPath, "utf8");
		const m =
			raw.match(/^\s*["']?voice-bridge["']?\s*=\s*["']([^"']+)["']/m) ??
			raw.match(/^\s*["']?local-cli["']?\s*=\s*["']([^"']+)["']/m);
		return m?.[1] ?? null;
	} catch {
		return null;
	}
}

function authHeaders(): Record<string, string> {
	const token = loadVoiceToken();
	return token ? { Authorization: `Bearer ${token}` } : {};
}

function extForMime(mimeType: string): string {
	const m = mimeType.toLowerCase();
	if (m.includes("mp4") || m.includes("m4a")) return "m4a";
	if (m.includes("ogg")) return "ogg";
	if (m.includes("wav")) return "wav";
	return "webm";
}

async function postGoblinCaption(args: {
	text?: string;
	speaker?: string;
	pack?: string;
	mood?: string;
	session?: string;
	clear?: boolean;
}): Promise<boolean> {
	try {
		const targetSession = args.session?.trim() || "active";
		const payload = args.clear
			? { session: targetSession, clear: true }
			: {
					session: targetSession,
					mood: args.mood?.trim() || "working",
					bubble: (args.text ?? "").slice(0, 140),
					...(args.speaker ? { speaker: args.speaker.slice(0, 64) } : {}),
					...(args.pack ? { pack: args.pack.slice(0, 64) } : {}),
					ttlSeconds: 12,
				};
		const res = await fetch(BOTTLE_EMOTE_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(1500),
		});
		return res.ok;
	} catch {
		return false;
	}
}

async function callEchoSpeak(args: {
	text: string;
	profile: SpeakerProfile;
	breakIn?: boolean;
}): Promise<{ audioUrl: string }> {
	const body: Record<string, unknown> = {
		text: args.text,
		force: true,
		speaker_label: args.profile.label,
	};
	if (args.profile.voiceId) body.voice_id = args.profile.voiceId;
	if (args.breakIn) body.break_in = true;

	const res = await fetch(`${effectiveBridgeUrl()}/v2/voice/speak`, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...authHeaders() },
		body: JSON.stringify(body),
	});
	if (!res.ok) {
		const detail = await res.text().catch(() => res.statusText);
		throw new Error(`voice-bridge TTS failed (${res.status}): ${detail.slice(0, 200)}`);
	}
	const data = (await res.json()) as { audio_url?: string };
	if (!data.audio_url) {
		throw new Error("voice-bridge TTS returned no audio_url");
	}
	const audioUrl = data.audio_url.startsWith("http") ? data.audio_url : `${effectiveBridgeUrl()}${data.audio_url}`;
	return { audioUrl };
}

function admitBotOrPerson(principal: PiRoamPrincipal) {
	if (principal.kind === "person") return allow({ role: "person" });
	if (principal.kind === "session") return allow({ role: "session" });
	return NOT_ALLOWED;
}

export default defineFacet((host) => {
	host.serve(
		EchoVoice,
		() => ({
			ok: constant(true),
			listSpeakers: async () => {
				const cfg = loadVoiceConfig();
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
				};
			},

			stt: async ({ audioBase64, mimeType }) => {
				const bytes = Buffer.from(audioBase64, "base64");
				const ext = extForMime(mimeType);
				const blob = new Blob([bytes], { type: mimeType || "audio/webm" });
				const form = new FormData();
				form.append("audio", blob, `dictate.${ext}`);
				form.append("send", "false");
				form.append("device", "pi-roam");

				const res = await fetch(`${effectiveBridgeUrl()}/v2/voice/stt`, {
					method: "POST",
					headers: authHeaders(),
					body: form,
				});
				if (!res.ok) {
					const detail = await res.text().catch(() => res.statusText);
					throw new Error(`voice-bridge STT failed (${res.status}): ${detail.slice(0, 200)}`);
				}
				const data = (await res.json()) as { text?: string };
				return { text: (data.text ?? "").trim() };
			},

			speak: async ({ text, speaker, voiceId, speakerLabel, breakIn }) => {
				const trimmed = text.trim();
				const profile = resolveSpeaker({ speaker, voiceId, speakerLabel });
				if (!trimmed) {
					return {
						audioBase64: "",
						mimeType: "audio/mpeg",
						speaker: profile.id,
						speakerLabel: profile.label,
						...(profile.pack ? { pack: profile.pack } : {}),
					};
				}

				const { audioUrl } = await callEchoSpeak({ text: trimmed, profile, breakIn });
				const audioRes = await fetch(audioUrl, { headers: authHeaders() });
				if (!audioRes.ok) {
					throw new Error(`voice-bridge audio fetch failed (${audioRes.status})`);
				}
				const buf = Buffer.from(await audioRes.arrayBuffer());
				const ct = audioRes.headers.get("content-type") ?? "audio/mpeg";
				return {
					audioBase64: buf.toString("base64"),
					mimeType: ct,
					speaker: profile.id,
					speakerLabel: profile.label,
					...(profile.pack ? { pack: profile.pack } : {}),
				};
			},

			caption: async (args) => {
				const ok = await postGoblinCaption(args);
				return { ok };
			},
		}),
		{
			admit: (_params, principal) =>
				constant(principal.kind === "person" ? allow({ person: principal.person }) : NOT_PERSON),
		},
	);

	host.serve(
		EchoVoiceBot,
		() => ({
			ok: constant(true),
			speak: async ({ text, speaker, voiceId, speakerLabel, breakIn, caption, session }) => {
				const trimmed = text.trim();
				const profile = resolveSpeaker({ speaker, voiceId, speakerLabel });
				if (!trimmed) {
					return {
						ok: false,
						speaker: profile.id,
						speakerLabel: profile.label,
						...(profile.pack ? { pack: profile.pack } : {}),
					};
				}
				const { audioUrl } = await callEchoSpeak({ text: trimmed, profile, breakIn });
				if (caption !== false) {
					void postGoblinCaption({
						text: `${profile.label}: ${trimmed}`,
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
					audioUrl,
					...(profile.pack ? { pack: profile.pack } : {}),
				};
			},
			interrupt: async ({ reason, session }) => {
				const ok = await postGoblinCaption({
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

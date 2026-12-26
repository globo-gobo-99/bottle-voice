// Bottle-Voice provider layer:
// Auto-selects voice backend in strict priority order:
//   1. Optional `bridgeUrl` override (`BOTTLE_VOICE_URL` or `voices.json.bridgeUrl`)
//   2. Direct ElevenLabs (`ELEVENLABS_API_KEY` or `voices.json.elevenlabsApiKey` / `elevenlabsApiKeyPath`)
//      - TTS: `/v1/text-to-speech/{voiceId}/stream/with-timestamps?optimize_streaming_latency=3&output_format=mp3_44100_128`
//        with `previous_text` / `next_text` prosody stitching & `ttsModel` (default `eleven_turbo_v2_5`)
//      - STT: `/v1/speech-to-text` (`scribe_v2`) with optional `keyterms` / `glossaryPath`
//   3. Direct OpenAI (`OPENAI_API_KEY` or `voices.json.openaiApiKey` / `openaiApiKeyPath`)
//      - TTS: `/v1/audio/speech` (`gpt-4o-mini-tts` / `tts-1`, `mp3`)
//      - STT: `/v1/audio/transcriptions` (`gpt-4o-mini-transcribe` / `whisper-1`)
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
	ClipStream,
	pumpBinaryChunkToClip,
	pumpElevenLabsTimestampStream,
	startUpstreamClipPump,
} from "./clip-stream.ts";
import { buildEstimatedCues, chunkForLowLatency, cleanForSpeech, stripCaptionTags } from "./speech.ts";

export type SpeakerProfile = {
	readonly id: string;
	readonly label: string;
	readonly voiceId?: string;
	readonly openaiVoice?: string;
	readonly pack?: string;
};

export type ExternalTarget = {
	readonly id: string;
	readonly label: string;
	readonly webhookUrl: string;
	readonly bearerToken?: string;
	readonly useBridgeAuth?: boolean;
	readonly bodyField?: string;
	readonly extraBody?: Record<string, unknown>;
};

export type VoiceConfig = {
	readonly bridgeUrl?: string;
	readonly tokensPath?: string;
	readonly hudToken?: string;
	readonly elevenlabsApiKey?: string;
	readonly elevenlabsApiKeyPath?: string;
	readonly ttsModel: string;
	readonly keyterms: readonly string[];
	readonly glossaryPath?: string;
	readonly openaiApiKey?: string;
	readonly openaiApiKeyPath?: string;
	readonly openaiTtsModel: string;
	readonly openaiSttModel: string;
	readonly defaultSpeaker: string;
	readonly speakers: Record<string, SpeakerProfile>;
	readonly externalTargets: readonly ExternalTarget[];
	readonly defaultView: "auto" | "radio" | "chat";
	readonly modules: readonly string[];
	readonly pinEnabled: boolean;
	readonly autoSpeak: boolean;
};

export type SelectedProvider =
	| {
			readonly kind: "bridge";
			readonly bridgeUrl: string;
			readonly bearerToken: string | null;
	  }
	| {
			readonly kind: "elevenlabs";
			readonly apiKey: string;
			readonly ttsModel: string;
			readonly keyterms: readonly string[];
	  }
	| {
			readonly kind: "openai";
			readonly apiKey: string;
			readonly ttsModel: string;
			readonly sttModel: string;
	  };

const OPENAI_KNOWN_VOICES = new Set([
	"alloy",
	"ash",
	"ballad",
	"coral",
	"fable",
	"nova",
	"onyx",
	"sage",
	"shimmer",
	"verse",
]);

export function expandHomePath(p: string): string {
	const trimmed = p.trim();
	if (trimmed === "~") return homedir();
	if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
	return resolve(trimmed);
}

export function profilesPath(env: NodeJS.ProcessEnv = process.env): string {
	if (env.BOTTLE_VOICE_CONFIG_PATH?.trim()) return expandHomePath(env.BOTTLE_VOICE_CONFIG_PATH);
	return join(homedir(), ".config", "bottle", "voices.json");
}

export function extractSecretFromText(rawText: string, keyHints?: readonly string[]): string | null {
	const raw = rawText.trim();
	if (!raw) return null;

	if (keyHints && keyHints.length > 0) {
		// 1. Check TOML table sections such as `[tokens.voice-bridge]` or `[voice-bridge]` containing `token = "..."`
		for (const hint of keyHints) {
			const escaped = hint.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			const sectionRe = new RegExp(
				`^\\s*\\[(?:tokens\\.)?["']?${escaped}["']?\\]\\s*$([\\s\\S]*?)(?=^\\s*\\[|\\z)`,
				"mi",
			);
			// Note: JS RegExp doesn't support \z; split from matching section header to next `^[` header
			const headerRe = new RegExp(`^\\s*\\[(?:tokens\\.)?["']?${escaped}["']?\\]\\s*$`, "mi");
			const hm = headerRe.exec(raw);
			if (hm) {
				const afterHeader = raw.slice(hm.index + hm[0].length);
				const nextSection = afterHeader.search(/^\s*\[/m);
				const block = nextSection >= 0 ? afterHeader.slice(0, nextSection) : afterHeader;
				const enabledMatch = block.match(/^\s*enabled\s*=\s*(true|false)\b/mi);
				if (enabledMatch?.[1]?.toLowerCase() !== "false") {
					const tokMatch = block.match(/^\s*token\s*=\s*["']([^"'\r\n]+)["']/mi);
					if (tokMatch?.[1]?.trim()) return tokMatch[1].trim();
				}
			}
			void sectionRe;
		}

		// 2. Check flat TOML / .env `key = "value"` entries
		for (const hint of keyHints) {
			const escaped = hint.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			const kvRe = new RegExp(`^\\s*["']?${escaped}["']?\\s*=\\s*["']?([^"'\\r\\n#]+)["']?`, "mi");
			const m = raw.match(kvRe);
			if (m?.[1]?.trim()) return m[1].trim();
		}
	}

	// 3. Plain single-line secret file (must not look like TOML/INI `[section]`, JSON `{...}`, or `k=v`)
	const nonCommentLines = raw
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l.length > 0 && !l.startsWith("#"));
	if (nonCommentLines.length === 1) {
		const single = nonCommentLines[0]!;
		if (!single.startsWith("[") && !single.startsWith("{") && !single.includes("=") && !/\s/.test(single)) {
			return single;
		}
	}
	return null;
}

function readSecretFromFile(filePath: string | undefined, keyHints?: readonly string[]): string | null {
	if (!filePath?.trim()) return null;
	try {
		const resolved = expandHomePath(filePath);
		if (!existsSync(resolved)) return null;
		return extractSecretFromText(readFileSync(resolved, "utf8"), keyHints);
	} catch {
		return null;
	}
}

/**
 * Parses STT keyterms from a Markdown bullet list (skipping YAML frontmatter, headings,
 * and `— description` suffixes) or a plain newline-separated text glossary.
 */
export function parseGlossaryTerms(raw: string, maxTerms = 100): string[] {
	if (!raw) return [];
	let body = raw;
	if (body.startsWith("---")) {
		const fm = body.match(/^---\s*\r?\n[\s\S]*?\r?\n---\s*(?:\r?\n|$)/);
		if (fm) body = body.slice(fm[0].length);
	}
	const out: string[] = [];
	const seen = new Set<string>();
	for (const line of body.split(/\r?\n/)) {
		const s = line.trim();
		if (!s || s.startsWith("#") || s.startsWith("//") || s.startsWith(">")) continue;
		let item = s.startsWith("- ") || s.startsWith("* ") ? s.slice(2).trim() : s;
		// Strip trailing commentary (`— explanation`, `– explanation`, `# comment`)
		item = item.split(/\s+(?:[—–]|#)\s+/, 1)[0]?.trim() ?? "";
		if (item.length >= 2 && item.startsWith("`") && item.endsWith("`")) {
			item = item.slice(1, -1).trim();
		}
		if (!item || item.length > 50 || item.split(/\s+/).length > 5) continue;
		if (/[<>[\]{}|\\]/.test(item)) continue;
		if (!seen.has(item)) {
			seen.add(item);
			out.push(item);
			if (out.length >= maxTerms) break;
		}
	}
	return out;
}

const glossaryCache = new Map<string, { mtimeMs: number; size: number; terms: readonly string[] }>();

function loadGlossaryFromPath(glossaryPath: string | undefined): readonly string[] {
	if (!glossaryPath?.trim()) return [];
	try {
		const resolved = expandHomePath(glossaryPath);
		if (!existsSync(resolved)) return [];
		const st = statSync(resolved);
		const cached = glossaryCache.get(resolved);
		if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
			return cached.terms;
		}
		const terms = parseGlossaryTerms(readFileSync(resolved, "utf8"), 100);
		glossaryCache.set(resolved, { mtimeMs: st.mtimeMs, size: st.size, terms });
		return terms;
	} catch {
		return [];
	}
}

function mergeKeyterms(inlineTerms: readonly string[], fileTerms: readonly string[], maxTerms = 100): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of [...inlineTerms, ...fileTerms]) {
		const t = raw.trim();
		if (!t || t.length > 50 || seen.has(t)) continue;
		seen.add(t);
		out.push(t);
		if (out.length >= maxTerms) break;
	}
	return out;
}

export function defaultVoiceConfig(): VoiceConfig {
	return {
		ttsModel: "eleven_turbo_v2_5",
		keyterms: [],
		openaiTtsModel: "gpt-4o-mini-tts",
		openaiSttModel: "gpt-4o-mini-transcribe",
		defaultSpeaker: "default",
		speakers: {
			default: { id: "default", label: "Default" },
		},
		externalTargets: [],
		defaultView: "auto",
		modules: [],
		pinEnabled: false,
		autoSpeak: false,
	};
}

export function loadVoiceConfig(env: NodeJS.ProcessEnv = process.env): VoiceConfig {
	const path = profilesPath(env);
	if (!existsSync(path)) {
		return defaultVoiceConfig();
	}
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as {
			bridgeUrl?: string;
			tokensPath?: string;
			hudToken?: string;
			elevenlabsApiKey?: string;
			elevenlabsApiKeyPath?: string;
			ttsModel?: string;
			tts_model?: string;
			keyterms?: unknown;
			glossaryPath?: string;
			glossary_path?: string;
			openaiApiKey?: string;
			openaiApiKeyPath?: string;
			openaiTtsModel?: string;
			openaiSttModel?: string;
			defaultSpeaker?: string;
			defaultView?: string;
			modules?: unknown;
			pinEnabled?: boolean;
			pin_enabled?: boolean;
			autoSpeak?: boolean;
			auto_speak?: boolean;
			externalTargets?: unknown;
			speakers?: Record<
				string,
				{
					label?: string;
					voiceId?: string;
					voice_id?: string;
					openaiVoice?: string;
					openai_voice?: string;
					pack?: string;
				}
			>;
		};

		const speakers: Record<string, SpeakerProfile> = {};
		for (const [key, entry] of Object.entries(raw.speakers ?? {})) {
			const id = key.trim().toLowerCase();
			if (!id || !entry || typeof entry !== "object") continue;
			const voiceId = (entry.voiceId ?? entry.voice_id ?? "").trim() || undefined;
			const openaiVoice = (entry.openaiVoice ?? entry.openai_voice ?? "").trim() || undefined;
			const pack = entry.pack?.trim() || undefined;
			speakers[id] = {
				id,
				label: (entry.label ?? id).trim() || id,
				...(voiceId ? { voiceId } : {}),
				...(openaiVoice ? { openaiVoice } : {}),
				...(pack ? { pack } : {}),
			};
		}
		const keys = Object.keys(speakers);
		if (keys.length === 0) {
			speakers.default = { id: "default", label: "Default" };
		}
		const requestedDefault = (raw.defaultSpeaker ?? "").trim().toLowerCase();
		const defaultSpeaker =
			requestedDefault && speakers[requestedDefault] ? requestedDefault : (keys[0] ?? "default");
		const viewRaw = (raw.defaultView ?? "").trim().toLowerCase();
		const defaultView: "auto" | "radio" | "chat" =
			viewRaw === "radio" || viewRaw === "chat" ? viewRaw : "auto";
		const modules = Array.isArray(raw.modules)
			? raw.modules.map((m) => String(m ?? "").trim()).filter((m) => m.length > 0 && m.length <= 48)
			: [];
		const keyterms = Array.isArray(raw.keyterms)
			? raw.keyterms
					.map((k) => String(k ?? "").trim())
					.filter((k) => k.length > 0 && k.length <= 50)
					.slice(0, 100)
			: [];
		const ttsModel = (raw.ttsModel ?? raw.tts_model ?? "").trim() || "eleven_turbo_v2_5";
		const glossaryPath = (raw.glossaryPath ?? raw.glossary_path ?? "").trim() || undefined;
		const openaiTtsModel = (raw.openaiTtsModel ?? "").trim() || "gpt-4o-mini-tts";
		const openaiSttModel = (raw.openaiSttModel ?? "").trim() || "gpt-4o-mini-transcribe";

		const externalTargets: ExternalTarget[] = [];
		const seenExt = new Set<string>();
		if (Array.isArray(raw.externalTargets)) {
			for (const item of raw.externalTargets) {
				if (!item || typeof item !== "object") continue;
				const rec = item as Record<string, unknown>;
				const id = String(rec.id ?? "")
					.trim()
					.toLowerCase();
				const webhookUrl = String(rec.webhookUrl ?? rec.webhook_url ?? "").trim();
				if (!id || !/^[a-z0-9][a-z0-9._-]{0,47}$/.test(id) || seenExt.has(id)) continue;
				if (!/^https?:\/\/\S+$/i.test(webhookUrl)) continue;
				seenExt.add(id);
				const label = String(rec.label ?? id).trim() || id;
				const bearerToken = String(rec.bearerToken ?? rec.bearer_token ?? "").trim() || undefined;
				const bodyField = String(rec.bodyField ?? rec.body_field ?? "").trim() || undefined;
				const useBridgeAuth = Boolean(rec.useBridgeAuth ?? rec.use_bridge_auth ?? false);
				const extraBody =
					rec.extraBody && typeof rec.extraBody === "object" && !Array.isArray(rec.extraBody)
						? (rec.extraBody as Record<string, unknown>)
						: undefined;
				externalTargets.push({
					id,
					label,
					webhookUrl,
					...(bearerToken ? { bearerToken } : {}),
					...(useBridgeAuth ? { useBridgeAuth: true } : {}),
					...(bodyField ? { bodyField } : {}),
					...(extraBody ? { extraBody } : {}),
				});
			}
		}

		return {
			...(raw.bridgeUrl?.trim() ? { bridgeUrl: raw.bridgeUrl.trim().replace(/\/+$/, "") } : {}),
			...(raw.tokensPath?.trim() ? { tokensPath: raw.tokensPath.trim() } : {}),
			...(raw.hudToken?.trim() ? { hudToken: raw.hudToken.trim() } : {}),
			...(raw.elevenlabsApiKey?.trim() ? { elevenlabsApiKey: raw.elevenlabsApiKey.trim() } : {}),
			...(raw.elevenlabsApiKeyPath?.trim() ? { elevenlabsApiKeyPath: raw.elevenlabsApiKeyPath.trim() } : {}),
			ttsModel,
			keyterms,
			...(glossaryPath ? { glossaryPath } : {}),
			...(raw.openaiApiKey?.trim() ? { openaiApiKey: raw.openaiApiKey.trim() } : {}),
			...(raw.openaiApiKeyPath?.trim() ? { openaiApiKeyPath: raw.openaiApiKeyPath.trim() } : {}),
			openaiTtsModel,
			openaiSttModel,
			defaultSpeaker,
			speakers,
			externalTargets,
			defaultView,
			modules,
			pinEnabled: Boolean(raw.pinEnabled ?? raw.pin_enabled ?? false),
			autoSpeak: Boolean(raw.autoSpeak ?? raw.auto_speak ?? false),
		};
	} catch {
		return defaultVoiceConfig();
	}
}

export function resolveSpeakerFromConfig(
	cfg: VoiceConfig,
	args: {
		speaker?: string;
		voiceId?: string;
		speakerLabel?: string;
	},
): SpeakerProfile {
	const key = (args.speaker ?? cfg.defaultSpeaker).trim().toLowerCase();
	const base = cfg.speakers[key] ??
		cfg.speakers[cfg.defaultSpeaker] ?? { id: key || "default", label: key || "Default" };
	const voiceId = args.voiceId?.trim() || base.voiceId;
	const label = args.speakerLabel?.trim() || base.label;
	return {
		id: base.id,
		label,
		...(voiceId ? { voiceId } : {}),
		...(base.openaiVoice ? { openaiVoice: base.openaiVoice } : {}),
		...(base.pack ? { pack: base.pack } : {}),
	};
}

function loadBridgeToken(cfg: VoiceConfig, env: NodeJS.ProcessEnv): string | null {
	if (env.BOTTLE_VOICE_TOKEN?.trim()) return env.BOTTLE_VOICE_TOKEN.trim();
	const tokPath = env.BOTTLE_VOICE_TOKENS_PATH?.trim() || cfg.tokensPath;
	return readSecretFromFile(tokPath, ["voice-bridge", "local-cli", "BOTTLE_VOICE_TOKEN"]);
}

/**
 * Selects the active voice backend in strict priority order:
 *   1. Explicit `bridgeUrl` (`BOTTLE_VOICE_URL` or `voices.json.bridgeUrl`)
 *   2. Direct ElevenLabs (`ELEVENLABS_API_KEY` or `voices.json.elevenlabsApiKey` / `elevenlabsApiKeyPath`)
 *   3. Direct OpenAI (`OPENAI_API_KEY` or `voices.json.openaiApiKey` / `openaiApiKeyPath`)
 */
export function selectVoiceProvider(
	cfg: VoiceConfig,
	env: NodeJS.ProcessEnv = process.env,
): SelectedProvider {
	const bridgeUrl = (env.BOTTLE_VOICE_URL?.trim() || cfg.bridgeUrl || "").replace(/\/+$/, "");
	if (bridgeUrl) {
		return {
			kind: "bridge",
			bridgeUrl,
			bearerToken: loadBridgeToken(cfg, env),
		};
	}

	const elKey =
		env.ELEVENLABS_API_KEY?.trim() ||
		cfg.elevenlabsApiKey ||
		readSecretFromFile(cfg.elevenlabsApiKeyPath, ["ELEVENLABS_API_KEY", "elevenlabs_api_key", "elevenlabs"]);
	if (elKey) {
		const glossaryTerms = loadGlossaryFromPath(cfg.glossaryPath);
		return {
			kind: "elevenlabs",
			apiKey: elKey,
			ttsModel: env.ELEVENLABS_TTS_MODEL?.trim() || cfg.ttsModel || "eleven_turbo_v2_5",
			keyterms: mergeKeyterms(cfg.keyterms, glossaryTerms, 100),
		};
	}

	const oaKey =
		env.OPENAI_API_KEY?.trim() ||
		cfg.openaiApiKey ||
		readSecretFromFile(cfg.openaiApiKeyPath, ["OPENAI_API_KEY", "openai_api_key", "openai"]);
	if (oaKey) {
		return {
			kind: "openai",
			apiKey: oaKey,
			ttsModel: env.OPENAI_TTS_MODEL?.trim() || cfg.openaiTtsModel || "gpt-4o-mini-tts",
			sttModel: env.OPENAI_STT_MODEL?.trim() || cfg.openaiSttModel || "gpt-4o-mini-transcribe",
		};
	}

	throw new Error(
		"bottle.voice: no voice provider configured. Set ELEVENLABS_API_KEY (or elevenlabsApiKey in ~/.config/bottle/voices.json), OPENAI_API_KEY (or openaiApiKey), or optional bridgeUrl / BOTTLE_VOICE_URL.",
	);
}

export function extForMime(mimeType: string): string {
	const m = mimeType.toLowerCase();
	if (m.includes("mp4") || m.includes("m4a")) return "m4a";
	if (m.includes("ogg")) return "ogg";
	if (m.includes("wav")) return "wav";
	if (m.includes("mpeg") || m.includes("mp3")) return "mp3";
	return "webm";
}

function resolveOpenAiVoice(profile: SpeakerProfile): string {
	if (profile.openaiVoice && OPENAI_KNOWN_VOICES.has(profile.openaiVoice.toLowerCase())) {
		return profile.openaiVoice.toLowerCase();
	}
	if (profile.voiceId && OPENAI_KNOWN_VOICES.has(profile.voiceId.toLowerCase())) {
		return profile.voiceId.toLowerCase();
	}
	return "alloy";
}

/**
 * Starts progressive synthesis of `rawText` into a `ClipStream` using the highest-priority
 * configured provider (`bridge` → `elevenlabs` `/stream/with-timestamps` → `openai`).
 *
 * For `bridge`, awaits the `/v2/voice/speak` handshake and starts pumping the audio stream.
 * For `elevenlabs` and `openai`, awaits the first chunk's HTTP `200` headers (so configuration/auth
 * errors surface cleanly) and pumps all stitched chunks sequentially into a single continuous `ClipStream`.
 */
export async function synthesizeToClipStream(args: {
	rawText: string;
	profile: SpeakerProfile;
	breakIn?: boolean;
	config?: VoiceConfig;
	env?: NodeJS.ProcessEnv;
	fetchImpl?: typeof fetch;
}): Promise<{ clip: ClipStream; providerKind: SelectedProvider["kind"] }> {
	const fetchFn = args.fetchImpl ?? fetch;
	const env = args.env ?? process.env;
	const cfg = args.config ?? loadVoiceConfig(env);
	const provider = selectVoiceProvider(cfg, env);
	const cleanText = cleanForSpeech(args.rawText);

	if (!cleanText) {
		const empty = new ClipStream("audio/mpeg");
		empty.finish();
		return { clip: empty, providerKind: provider.kind };
	}

	// 1. Optional bridgeUrl override
	if (provider.kind === "bridge") {
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			...(provider.bearerToken ? { Authorization: `Bearer ${provider.bearerToken}` } : {}),
		};
		const body: Record<string, unknown> = {
			text: cleanText,
			force: true,
			speaker_label: args.profile.label,
		};
		if (args.profile.voiceId) body.voice_id = args.profile.voiceId;
		if (args.breakIn) body.break_in = true;

		const res = await fetchFn(`${provider.bridgeUrl}/v2/voice/speak`, {
			method: "POST",
			headers,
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
		const audioUrl = data.audio_url.startsWith("http")
			? data.audio_url
			: `${provider.bridgeUrl}${data.audio_url.startsWith("/") ? "" : "/"}${data.audio_url}`;
		const audioHeaders: Record<string, string> = provider.bearerToken
			? { Authorization: `Bearer ${provider.bearerToken}` }
			: {};
		const audioRes = await fetchFn(audioUrl, { headers: audioHeaders });
		if (!audioRes.ok) {
			throw new Error(`voice-bridge audio fetch failed (${audioRes.status})`);
		}
		const mimeType = audioRes.headers.get("content-type") ?? "audio/mpeg";
		const clip = new ClipStream(mimeType);
		clip.setEstimatedCues(buildEstimatedCues(cleanText, 15.5));
		startUpstreamClipPump(audioRes, clip);
		return { clip, providerKind: "bridge" };
	}

	const chunks = chunkForLowLatency(cleanText);

	// 2. Direct ElevenLabs (`/stream/with-timestamps` + `previous_text`/`next_text` stitching)
	if (provider.kind === "elevenlabs") {
		const voiceId = args.profile.voiceId?.trim() || env.ELEVENLABS_VOICE_ID?.trim();
		if (!voiceId) {
			throw new Error(
				`bottle.voice: ElevenLabs requires a voiceId for speaker "${args.profile.id}" in ~/.config/bottle/voices.json (or ELEVENLABS_VOICE_ID).`,
			);
		}

		const fetchElevenChunk = async (chunkIdx: number): Promise<Response> => {
			const ch = chunks[chunkIdx]!;
			const payload: Record<string, unknown> = {
				text: ch.text,
				model_id: provider.ttsModel,
				...(ch.previousText ? { previous_text: ch.previousText } : {}),
				...(ch.nextText ? { next_text: ch.nextText } : {}),
			};
			const primaryUrl = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream/with-timestamps?optimize_streaming_latency=3&output_format=mp3_44100_128`;
			const res = await fetchFn(primaryUrl, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"xi-api-key": provider.apiKey,
				},
				body: JSON.stringify(payload),
			});
			if ((res.status === 400 || res.status === 422) && /eleven_v[34]/i.test(provider.ttsModel)) {
				const errText = await res.text().catch(() => "");
				if (errText.includes("optimize_streaming_latency")) {
					const fallbackUrl = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream/with-timestamps?output_format=mp3_44100_128`;
					const retry = await fetchFn(fallbackUrl, {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							"xi-api-key": provider.apiKey,
						},
						body: JSON.stringify(payload),
					});
					if (!retry.ok) {
						const detail = await retry.text().catch(() => retry.statusText);
						throw new Error(`ElevenLabs TTS failed (${retry.status}): ${detail.slice(0, 200)}`);
					}
					return retry;
				}
				throw new Error(`ElevenLabs TTS failed (${res.status}): ${errText.slice(0, 200)}`);
			}
			if (!res.ok) {
				const detail = await res.text().catch(() => res.statusText);
				throw new Error(`ElevenLabs TTS failed (${res.status}): ${detail.slice(0, 200)}`);
			}
			return res;
		};

		const firstRes = await fetchElevenChunk(0);
		const clip = new ClipStream("audio/mpeg");
		clip.setEstimatedCues(buildEstimatedCues(cleanText, 15.5));

		void (async () => {
			try {
				let timeOffsetSec = 0;
				const firstResult = await pumpElevenLabsTimestampStream(firstRes, clip, {
					timeOffsetSec: 0,
					stripLeadingId3: false,
				});
				timeOffsetSec = firstResult.endSec;

				for (let i = 1; i < chunks.length; i++) {
					const nextRes = await fetchElevenChunk(i);
					const nextResult = await pumpElevenLabsTimestampStream(nextRes, clip, {
						timeOffsetSec,
						stripLeadingId3: true,
					});
					timeOffsetSec = nextResult.endSec;
				}
				clip.finish();
			} catch (err) {
				clip.finish(err instanceof Error ? err.message : String(err));
			}
		})();

		return { clip, providerKind: "elevenlabs" };
	}

	// 3. Direct OpenAI (`gpt-4o-mini-tts` / `tts-1`)
	const openAiVoice = resolveOpenAiVoice(args.profile);
	const fetchOpenAiChunk = async (chunkIdx: number, modelName: string): Promise<Response> => {
		const spoken = stripCaptionTags(chunks[chunkIdx]!.text) || chunks[chunkIdx]!.text;
		return fetchFn("https://api.openai.com/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${provider.apiKey}`,
			},
			body: JSON.stringify({
				model: modelName,
				voice: openAiVoice,
				input: spoken,
				response_format: "mp3",
			}),
		});
	};

	let activeModel = provider.ttsModel;
	let firstRes = await fetchOpenAiChunk(0, activeModel);
	if ((firstRes.status === 404 || firstRes.status === 400) && activeModel !== "tts-1") {
		const errBody = await firstRes.text().catch(() => "");
		if (errBody.includes("model") || firstRes.status === 404) {
			activeModel = "tts-1";
			firstRes = await fetchOpenAiChunk(0, activeModel);
		} else {
			throw new Error(`OpenAI TTS failed (${firstRes.status}): ${errBody.slice(0, 200)}`);
		}
	}
	if (!firstRes.ok) {
		const detail = await firstRes.text().catch(() => firstRes.statusText);
		throw new Error(`OpenAI TTS failed (${firstRes.status}): ${detail.slice(0, 200)}`);
	}

	const clip = new ClipStream("audio/mpeg");
	clip.setEstimatedCues(buildEstimatedCues(cleanText, 15.5));

	void (async () => {
		try {
			await pumpBinaryChunkToClip(firstRes, clip, { stripLeadingId3: false });
			for (let i = 1; i < chunks.length; i++) {
				const nextRes = await fetchOpenAiChunk(i, activeModel);
				if (!nextRes.ok) {
					const detail = await nextRes.text().catch(() => nextRes.statusText);
					throw new Error(`OpenAI TTS chunk ${i + 1} failed (${nextRes.status}): ${detail.slice(0, 200)}`);
				}
				await pumpBinaryChunkToClip(nextRes, clip, { stripLeadingId3: true });
			}
			clip.finish();
		} catch (err) {
			clip.finish(err instanceof Error ? err.message : String(err));
		}
	})();

	return { clip, providerKind: "openai" };
}

/**
 * Transcribes raw audio bytes using the highest-priority configured provider:
 *   1. `bridge` (`/v2/voice/stt`, `send=false`)
 *   2. `elevenlabs` (`/v1/speech-to-text`, `scribe_v2` + optional `keyterms` / `glossaryPath`)
 *   3. `openai` (`/v1/audio/transcriptions`, `gpt-4o-mini-transcribe` / `whisper-1`)
 */
export async function transcribeAudio(args: {
	audioBytes: Uint8Array;
	mimeType: string;
	config?: VoiceConfig;
	env?: NodeJS.ProcessEnv;
	fetchImpl?: typeof fetch;
}): Promise<{ text: string; providerKind: SelectedProvider["kind"] }> {
	const fetchFn = args.fetchImpl ?? fetch;
	const env = args.env ?? process.env;
	const cfg = args.config ?? loadVoiceConfig(env);
	const provider = selectVoiceProvider(cfg, env);
	const mime = args.mimeType || "audio/webm";
	const ext = extForMime(mime);
	const blob = new Blob([Buffer.from(args.audioBytes)], { type: mime });

	if (provider.kind === "bridge") {
		const form = new FormData();
		form.append("audio", blob, `dictate.${ext}`);
		form.append("send", "false");
		form.append("device", "pi-roam");
		const headers: Record<string, string> = provider.bearerToken
			? { Authorization: `Bearer ${provider.bearerToken}` }
			: {};
		const res = await fetchFn(`${provider.bridgeUrl}/v2/voice/stt`, {
			method: "POST",
			headers,
			body: form,
		});
		if (!res.ok) {
			const detail = await res.text().catch(() => res.statusText);
			throw new Error(`voice-bridge STT failed (${res.status}): ${detail.slice(0, 200)}`);
		}
		const data = (await res.json()) as { text?: string };
		return { text: (data.text ?? "").trim(), providerKind: "bridge" };
	}

	if (provider.kind === "elevenlabs") {
		const form = new FormData();
		form.append("file", blob, `dictate.${ext}`);
		form.append("model_id", "scribe_v2");
		form.append("tag_audio_events", "false");
		for (const term of provider.keyterms) {
			form.append("keyterms", term);
		}
		const res = await fetchFn("https://api.elevenlabs.io/v1/speech-to-text", {
			method: "POST",
			headers: {
				"xi-api-key": provider.apiKey,
			},
			body: form,
		});
		if (!res.ok) {
			const detail = await res.text().catch(() => res.statusText);
			throw new Error(`ElevenLabs STT failed (${res.status}): ${detail.slice(0, 200)}`);
		}
		const data = (await res.json()) as { text?: string };
		return { text: (data.text ?? "").trim(), providerKind: "elevenlabs" };
	}

	// OpenAI STT (`gpt-4o-mini-transcribe` with `whisper-1` fallback)
	const callOpenAiStt = async (modelName: string): Promise<Response> => {
		const form = new FormData();
		form.append("file", blob, `dictate.${ext}`);
		form.append("model", modelName);
		return fetchFn("https://api.openai.com/v1/audio/transcriptions", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${provider.apiKey}`,
			},
			body: form,
		});
	};

	let res = await callOpenAiStt(provider.sttModel);
	if ((res.status === 404 || res.status === 400) && provider.sttModel !== "whisper-1") {
		const errText = await res.text().catch(() => "");
		if (errText.includes("model") || res.status === 404) {
			res = await callOpenAiStt("whisper-1");
		} else {
			throw new Error(`OpenAI STT failed (${res.status}): ${errText.slice(0, 200)}`);
		}
	}
	if (!res.ok) {
		const detail = await res.text().catch(() => res.statusText);
		throw new Error(`OpenAI STT failed (${res.status}): ${detail.slice(0, 200)}`);
	}
	const data = (await res.json()) as { text?: string };
	return { text: (data.text ?? "").trim(), providerKind: "openai" };
}

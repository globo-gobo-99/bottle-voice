// Bottle-Voice contracts:
// 1. BottleVoice (`bottle.voice.service`): person-admitted STT dictation, multi-speaker streaming TTS,
//    explicit single-speaker audio lease management, word-synced caption cues, and Bottle-Buddy caption sync.
// 2. BottleVoiceBot (`bottle.voice.bot`): person/worker-admitted direct speech + universal barge-in routed
//    through `ClipStream` and the active single-speaker audio lease.
// 3. VoiceSessionFeed (`bottle.voice.feed`): server-admitted compact session message reader for `/bottle/hud`.
import {
	arr,
	bool,
	int,
	method,
	nul,
	num,
	obj,
	opt,
	PersonId,
	Server,
	Session,
	SessionId,
	str,
	union,
	unknown,
} from "@earendil-works/pi-roam/v1";
import { voicePlugin } from "./plugin.ts";

export const SpeakerInfo = obj({
	id: str(),
	label: str(),
	pack: opt(str()),
});

export const CaptionCueInfo = obj({
	startSec: num(),
	endSec: num(),
	text: str(),
});

export const AudioLeaseInfo = obj({
	clientId: str(),
	device: str(),
	surface: str(),
	claimedAt: num(),
	expiresAt: num(),
});

/** Person-facing voice service RPC on the Pi server. */
export const BottleVoice = voicePlugin.remote("service", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({ person: PersonId }),
	state: {
		ok: bool(),
		lease: union([AudioLeaseInfo, nul()]),
		lastEvent: unknown(),
	},
	methods: {
		/** Lists configured speaker profiles & UI options from `~/.config/bottle/voices.json` (if present). */
		listSpeakers: method(
			obj({}),
			obj({
				defaultSpeaker: str(),
				speakers: arr(SpeakerInfo),
				defaultView: opt(str()),
				modules: opt(arr(str())),
				pinEnabled: opt(bool()),
				autoSpeak: opt(bool()),
				providerKind: opt(str()),
			}),
		),
		/** Transcribes a base64-encoded audio clip via the active configured STT provider. */
		stt: method(obj({ audioBase64: str(), mimeType: str() }), obj({ text: str() })),
		/**
		 * Synthesizes speech into a progressive `ClipStream` and optionally routes playback
		 * directly to the active single-speaker audio lease holder.
		 */
		speak: method(
			obj({
				text: str(),
				key: opt(str({ max: 200 })),
				speaker: opt(str({ max: 64 })),
				voiceId: opt(str({ max: 128 })),
				speakerLabel: opt(str({ max: 64 })),
				breakIn: opt(bool()),
				clientId: opt(str({ max: 128 })),
				routeToLease: opt(bool()),
				session: opt(str({ max: 128 })),
			}),
			obj({
				audioBase64: str(),
				token: opt(str()),
				streamUrl: opt(str()),
				cuesUrl: opt(str()),
				cached: opt(bool()),
				mimeType: str(),
				speaker: str(),
				speakerLabel: str(),
				pack: opt(str()),
				routedRemote: opt(bool()),
				routedToDevice: opt(str()),
				targetClientId: opt(str()),
			}),
		),
		/** Reads parsed word/phrase closed-caption cues for an active or completed `ClipStream`. */
		cues: method(
			obj({ token: str({ max: 96 }) }),
			obj({
				done: bool(),
				hasTimestampCues: bool(),
				cues: arr(CaptionCueInfo),
			}),
		),
		/** Explicitly claims the single-speaker audio lease for `clientId` on a user gesture. */
		claimLease: method(
			obj({
				clientId: str({ max: 128 }),
				device: str({ max: 48 }),
				surface: opt(str({ max: 16 })),
			}),
			obj({ lease: AudioLeaseInfo }),
		),
		/** Refreshes TTL if and only if `clientId` currently holds the active lease (never steals). */
		heartbeatLease: method(
			obj({ clientId: str({ max: 128 }) }),
			obj({ lease: union([AudioLeaseInfo, nul()]) }),
		),
		/** Releases the active lease if held by `clientId`. */
		releaseLease: method(obj({ clientId: str({ max: 128 }) }), obj({ released: bool() })),
		/** Broadcasts universal barge-in interruption across all open tabs and `/bottle/hud` devices. */
		interrupt: method(
			obj({
				clientId: opt(str({ max: 128 })),
				reason: opt(str({ max: 140 })),
				session: opt(str({ max: 128 })),
			}),
			obj({ ok: bool() }),
		),
		/** Best-effort closed caption push to Bottle-Buddy's loopback `/bottle/emote` endpoint (no-op if off). */
		caption: method(
			obj({
				text: opt(str()),
				speaker: opt(str({ max: 64 })),
				pack: opt(str({ max: 64 })),
				mood: opt(str({ max: 32 })),
				session: opt(str({ max: 128 })),
				clear: opt(bool()),
			}),
			obj({ ok: bool() }),
		),
	},
});

/** Bot/worker-facing RPC so parallel agents can speak directly onto the active audio lease device + barge-in. */
export const BottleVoiceBot = voicePlugin.remote("bot", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({ role: str() }),
	state: { ok: bool() },
	methods: {
		speak: method(
			obj({
				text: str({ max: 4000 }),
				speaker: opt(str({ max: 64 })),
				voiceId: opt(str({ max: 128 })),
				speakerLabel: opt(str({ max: 64 })),
				breakIn: opt(bool()),
				caption: opt(bool()),
				session: opt(str({ max: 128 })),
			}),
			obj({
				ok: bool(),
				speaker: str(),
				speakerLabel: str(),
				audioUrl: opt(str()),
				streamUrl: opt(str()),
				routedToDevice: opt(str()),
				pack: opt(str()),
			}),
		),
		interrupt: method(
			obj({
				reason: opt(str({ max: 140 })),
				session: opt(str({ max: 128 })),
			}),
			obj({ ok: bool() }),
		),
	},
});

/** Server-only session transcript reader for `/bottle/hud` Chat mode (zero dependency on other plugins). */
export const VoiceSessionFeed = voicePlugin.remote("feed", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: { ok: bool() },
	methods: {
		history: method(
			obj({ limit: opt(int({ min: 1, max: 80 })) }),
			obj({ conversation: str(), entries: arr(unknown()) }),
		),
	},
});

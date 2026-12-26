// Bottle-Voice contracts:
// 1. EchoVoice (`bottle.voice.service`): person-admitted STT dictation, multi-speaker ElevenLabs TTS,
//    speaker discovery, and audio-synced closed captions forwarded to Desk Goblin (`POST /goblin/emote`).
// 2. EchoVoiceBot (`bottle.voice.bot`): person/worker-admitted direct Voice Bridge speech + barge-in
//    so parallel bots (e.g. Echo & Dex) can hit `/v2/voice/speak` with distinct voices and `break_in`.
import { arr, bool, method, obj, opt, PersonId, Server, str } from "@earendil-works/pi-roam/v1";
import { voicePlugin } from "./plugin.ts";

export const SpeakerInfo = obj({
	id: str(),
	label: str(),
	pack: opt(str()),
});

/** Person-facing voice bridge RPC on the Pi server. */
export const EchoVoice = voicePlugin.remote("service", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({ person: PersonId }),
	state: { ok: bool() },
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
			}),
		),
		/** Transcribes a base64-encoded audio clip via voice-bridge `/v2/voice/stt` (`send=false`). */
		stt: method(obj({ audioBase64: str(), mimeType: str() }), obj({ text: str() })),
		/** Synthesizes speech via voice-bridge `/v2/voice/speak` and returns an immediate streaming URL (plus cache info). */
		speak: method(
			obj({
				text: str(),
				speaker: opt(str({ max: 64 })),
				voiceId: opt(str({ max: 128 })),
				speakerLabel: opt(str({ max: 64 })),
				breakIn: opt(bool()),
			}),
			obj({
				audioBase64: str(),
				streamUrl: opt(str()),
				cached: opt(bool()),
				mimeType: str(),
				speaker: str(),
				speakerLabel: str(),
				pack: opt(str()),
			}),
		),
		/** Best-effort closed caption push to Desk Goblin's loopback emote endpoint (no-op if off). */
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

/** Bot/worker-facing Voice Bridge RPC so parallel bots can speak directly with distinct voices + barge-in. */
export const EchoVoiceBot = voicePlugin.remote("bot", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({ role: str() }),
	state: { ok: bool() },
	methods: {
		speak: method(
			obj({
				text: str({ max: 2000 }),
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

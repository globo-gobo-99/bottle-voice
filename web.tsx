// Bottle-Voice v0.2 web facet:
// - Minimal Pi Roam Title Bar chrome (`pageHold` + `TitleBarItem`):
//   `🎧 On <device>` / `Claim here`, `🔇/🔊 Auto`, speaker cycle pill, `⚡ Stop`, and `↗ HUD` (`/bottle/hud`)
// - Composer `🎙️` (`composerPart`, slot "controls") with strictly local per-tab mic & universal barge-in
// - Answer footer `🔊` (`AnswerFoot` replacement): plays locally if lease holder, else routes straight
//   to the active lease holder (e.g. click `🔊` on iPad → hear in iPhone AirPods!)
// - Word-synced captions (ElevenLabs `/with-timestamps` cues + smooth `~15.5 chars/sec` fallback snapping
//   to `audio.duration` on `durationchange`) pushed to `bottle.buddy` (`/bottle/emote`)
import { Button } from "@earendil-works/elanor-react";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { Components, componentOf, pageHold, useAction, useHeld } from "@earendil-works/pi-roam/v1/web";
import { TitleBarItem } from "@earendil-works/pi-roam/v1/web/chrome";
import {
	AnswerFoot,
	type AnswerFootProps,
	type ComposerButtonProps,
	composerPart,
	SessionParts,
	sidePart,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useRef, useState } from "react";
import { BottleVoice } from "./contract.ts";
import { VoiceRemotePane } from "./contract.web.ts";
import { type AudioLease, detectDeviceLabel, type LeaseBusEvent } from "./lease.ts";
import { voicePlugin } from "./plugin.ts";
import { buildEstimatedCues, type CaptionCue, scaleCuesToDuration } from "./speech.ts";

// --- Per-tab identity, single-speaker audio lease state, and FIFO playback queue ---

type SpeakerOption = { readonly id: string; readonly label: string; readonly pack?: string };

type QueueItem = {
	readonly key: string;
	readonly token?: string;
	readonly streamUrl?: string;
	readonly audioBase64?: string;
	readonly mimeType: string;
	readonly captionText: string;
	readonly speakerLabel: string;
	readonly pack?: string;
	readonly fetchCues?: (token: string) => Promise<{
		done: boolean;
		hasTimestampCues: boolean;
		cues: readonly CaptionCue[];
	} | null>;
	readonly onCaption: (text: string | null, speaker?: string, pack?: string) => void;
};

const SPEAKER_STORAGE_KEY = "bottle.voice.selectedSpeaker";
const AUTO_SPEAK_STORAGE_KEY = "bottle.voice.autoSpeak";
const CLIENT_ID_SESSION_KEY = "bottle.voice.roam.clientId";
// Tiny valid 1-sample silent WAV to synchronously unlock HTMLAudioElement inside iOS Safari click gestures
const SILENT_WAV_DATA_URL =
	"data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";

function initTabClientId(): string {
	try {
		const existing = globalThis.sessionStorage?.getItem(CLIENT_ID_SESSION_KEY);
		if (existing) return existing;
		const minted = `roam-${Math.random().toString(36).slice(2, 10)}-${Date.now().toString(36)}`;
		globalThis.sessionStorage?.setItem(CLIENT_ID_SESSION_KEY, minted);
		return minted;
	} catch {
		return `roam-${Math.random().toString(36).slice(2, 10)}`;
	}
}

function initTabDeviceName(): string {
	if (typeof navigator === "undefined") return "Browser";
	return detectDeviceLabel(navigator.userAgent ?? "", navigator.maxTouchPoints ?? 0);
}

const MY_CLIENT_ID = initTabClientId();
const MY_DEVICE = initTabDeviceName();

let sharedAudioEl: HTMLAudioElement | null = null;
let audioUnlocked = false;
let activeBlobUrl: string | null = null;
let currentAudio: HTMLAudioElement | null = null;
let currentKey: string | null = null;
let currentSpeakerLabel: string | null = null;
let currentCaption = "";
let currentPaused = false;
let currentTimeSec = 0;
let currentDurationSec = 0;
let lastPlaybackError: string | null = null;
let lastPlayedItem: QueueItem | null = null;
let activeLease: AudioLease | null = null;
let routedFeedback: { readonly key: string; readonly device: string; readonly until: number } | null = null;
let lastHandledBusSeq = 0;
let autoSpeakEnabled = readSavedAutoSpeak() ?? false;
let autoSpeakInitializedFromConfig = false;
let playbackEpoch = 0;
let selectedSpeakerId: string | null = readSavedSpeaker();
let clearCaptionFn: (() => void) | null = null;
let pagehideInstalled = false;
const playbackQueue: QueueItem[] = [];
const spokenKeys = new Set<string>();
const loadingKeys = new Set<string>();
const listeners = new Set<() => void>();

function ensurePagehideReleaseHook(): void {
	if (pagehideInstalled || typeof window === "undefined") return;
	pagehideInstalled = true;
	window.addEventListener("pagehide", () => {
		if (activeLease?.clientId === MY_CLIENT_ID && typeof navigator !== "undefined" && navigator.sendBeacon) {
			const payload = new Blob(
				[JSON.stringify({ action: "release", clientId: MY_CLIENT_ID })],
				{ type: "application/json" },
			);
			navigator.sendBeacon("/bottle/voice/api/lease", payload);
		}
	});
}

function readSavedAutoSpeak(): boolean | null {
	try {
		const raw = globalThis.localStorage?.getItem(AUTO_SPEAK_STORAGE_KEY);
		if (raw === "true") return true;
		if (raw === "false") return false;
		return null;
	} catch {
		return null;
	}
}

function setAutoSpeak(next: boolean, persist = true): void {
	autoSpeakEnabled = next;
	if (persist) {
		try {
			globalThis.localStorage?.setItem(AUTO_SPEAK_STORAGE_KEY, next ? "true" : "false");
		} catch {
			// Ignore private browsing storage errors
		}
	}
	if (!next && (currentKey || loadingKeys.size > 0 || playbackQueue.length > 0)) {
		stopPlayback(true);
		return;
	}
	notify();
}

function syncLeaseState(next: AudioLease | null): void {
	const wasMine = activeLease?.clientId === MY_CLIENT_ID;
	const isMineNow = next?.clientId === MY_CLIENT_ID;
	if (
		activeLease?.clientId === next?.clientId &&
		activeLease?.device === next?.device &&
		activeLease?.expiresAt === next?.expiresAt
	) {
		return;
	}
	activeLease = next;
	// If another device explicitly claimed the lease away from us, immediately silence this tab
	if (wasMine && !isMineNow) {
		stopPlayback(true);
		return;
	}
	notify();
}

function setRoutedFeedback(key: string, device: string): void {
	routedFeedback = { key, device, until: Date.now() + 3500 };
	notify();
	setTimeout(() => {
		if (routedFeedback && routedFeedback.until <= Date.now()) {
			routedFeedback = null;
			notify();
		}
	}, 3600);
}

function getSharedAudio(): HTMLAudioElement {
	if (!sharedAudioEl) {
		sharedAudioEl = new Audio();
		sharedAudioEl.preload = "auto";
		(sharedAudioEl as HTMLAudioElement & { playsInline?: boolean }).playsInline = true;
	}
	return sharedAudioEl;
}

/** MUST be called synchronously inside a user click/tap handler before any `await` so iOS Safari allows playback. */
function unlockAudioForGesture(): void {
	const el = getSharedAudio();
	if (audioUnlocked) return;
	try {
		el.src = SILENT_WAV_DATA_URL;
		const p = el.play();
		if (p && typeof p.then === "function") {
			void p
				.then(() => {
					el.pause();
					audioUnlocked = true;
				})
				.catch(() => {
					// Will retry on next gesture
				});
		} else {
			audioUnlocked = true;
		}
	} catch {
		// Ignore gesture unlock errors
	}
}

function base64ToBlobUrl(b64: string, mimeType: string): string {
	const bin = atob(b64);
	const bytes = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) {
		bytes[i] = bin.charCodeAt(i);
	}
	return URL.createObjectURL(new Blob([bytes], { type: mimeType || "audio/mpeg" }));
}

function revokeActiveBlobUrl(): void {
	if (activeBlobUrl) {
		URL.revokeObjectURL(activeBlobUrl);
		activeBlobUrl = null;
	}
}

function readSavedSpeaker(): string | null {
	try {
		return globalThis.localStorage?.getItem(SPEAKER_STORAGE_KEY) || null;
	} catch {
		return null;
	}
}

function setSavedSpeaker(id: string) {
	selectedSpeakerId = id;
	try {
		globalThis.localStorage?.setItem(SPEAKER_STORAGE_KEY, id);
	} catch {
		// Ignore private browsing storage errors
	}
	notify();
}

function notify() {
	for (const fn of listeners) fn();
}

function useVoiceState() {
	const [, setTick] = useState(0);
	useEffect(() => {
		ensurePagehideReleaseHook();
		const fn = () => setTick((t) => t + 1);
		listeners.add(fn);
		return () => {
			listeners.delete(fn);
		};
	}, []);
	const isLeaseMine = activeLease?.clientId === MY_CLIENT_ID;
	return {
		clientId: MY_CLIENT_ID,
		myDevice: MY_DEVICE,
		lease: activeLease,
		isLeaseMine,
		routedFeedback,
		playingKey: currentKey,
		playingSpeaker: currentSpeakerLabel,
		caption: currentCaption,
		isPaused: currentPaused,
		currentTime: currentTimeSec,
		duration: currentDurationSec,
		hasLastClip: lastPlayedItem !== null,
		playbackError: lastPlaybackError,
		queuedCount: playbackQueue.length,
		loadingCount: loadingKeys.size,
		isKeyLoading: (key: string) => loadingKeys.has(key),
		autoSpeak: autoSpeakEnabled,
		selectedSpeaker: selectedSpeakerId,
	};
}

function togglePlayPause() {
	unlockAudioForGesture();
	if (!currentAudio) {
		if (lastPlayedItem) startQueueItem(lastPlayedItem);
		return;
	}
	if (currentAudio.paused) {
		currentPaused = false;
		void currentAudio.play().catch((e) => {
			lastPlaybackError = e instanceof Error ? e.message : String(e);
			notify();
		});
	} else {
		currentAudio.pause();
		currentPaused = true;
	}
	notify();
}

function seekBy(deltaSec: number) {
	if (!currentAudio) return;
	const dur = Number.isFinite(currentAudio.duration) && currentAudio.duration > 0 ? currentAudio.duration : 0;
	const next = Math.max(0, currentAudio.currentTime + deltaSec);
	currentAudio.currentTime = dur > 0 ? Math.min(dur - 0.1, next) : next;
	currentTimeSec = currentAudio.currentTime;
	notify();
}

function replayLast(): boolean {
	if (lastPlayedItem) {
		stopPlayback(false);
		startQueueItem(lastPlayedItem);
		return true;
	}
	return false;
}

/** Immediate local barge-in stop: kills active audio, flushes queued clips, and clears Bottle-Buddy caption. */
function stopPlayback(flushQueue = true) {
	if (flushQueue) {
		playbackEpoch += 1;
		playbackQueue.length = 0;
		loadingKeys.clear();
	}
	if (currentAudio) {
		currentAudio.onended = null;
		currentAudio.onerror = null;
		currentAudio.ontimeupdate = null;
		currentAudio.ondurationchange = null;
		currentAudio.pause();
		currentAudio.removeAttribute("src");
		currentAudio = null;
	}
	revokeActiveBlobUrl();
	currentKey = null;
	currentSpeakerLabel = null;
	currentCaption = "";
	currentPaused = false;
	currentTimeSec = 0;
	currentDurationSec = 0;
	if (clearCaptionFn) {
		const fn = clearCaptionFn;
		clearCaptionFn = null;
		fn();
	}
	notify();
}

function startQueueItem(item: QueueItem) {
	let activeCues: CaptionCue[] = buildEstimatedCues(item.captionText, 15.5);
	let hasTimestampCues = false;
	let lastCueIdx = -1;

	lastPlayedItem = item;
	lastPlaybackError = null;
	clearCaptionFn = () => item.onCaption(null, item.speakerLabel, item.pack);
	const audio = getSharedAudio();
	audio.onended = null;
	audio.onerror = null;
	audio.ontimeupdate = null;
	audio.ondurationchange = null;
	audio.pause();
	revokeActiveBlobUrl();

	if (item.streamUrl) {
		audio.src = item.streamUrl;
	} else if (item.audioBase64) {
		activeBlobUrl = base64ToBlobUrl(item.audioBase64, item.mimeType);
		audio.src = activeBlobUrl;
	} else {
		return;
	}
	audio.currentTime = 0;
	currentAudio = audio;
	currentKey = item.key;
	currentSpeakerLabel = item.speakerLabel;
	currentPaused = false;
	currentTimeSec = 0;
	currentDurationSec = activeCues[activeCues.length - 1]?.endSec ?? 0;
	currentCaption = activeCues[0]?.text ?? "";
	notify();

	if (activeCues.length > 0) {
		lastCueIdx = 0;
		item.onCaption(activeCues[0]!.text, item.speakerLabel, item.pack);
	}

	// Poll server for word-synced `/with-timestamps` cues while stream is in flight
	if (item.token && item.fetchCues) {
		const pollCues = async () => {
			if (currentAudio !== audio || !item.token || !item.fetchCues) return;
			try {
				const res = await item.fetchCues(item.token);
				if (currentAudio !== audio || !res) return;
				if (res.cues.length > 0) {
					hasTimestampCues = res.hasTimestampCues;
					const realDur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
					activeCues = !hasTimestampCues && realDur > 0 ? scaleCuesToDuration(res.cues, realDur) : [...res.cues];
				}
				if (!res.done && currentAudio === audio) {
					setTimeout(() => void pollCues(), 550);
				}
			} catch {
				// Keep fallback estimated cues
			}
		};
		void pollCues();
	}

	// Snap ~15.5 chars/sec fallback cues to actual `audio.duration` as soon as `durationchange` fires
	audio.ondurationchange = () => {
		if (currentAudio !== audio) return;
		const dur = audio.duration;
		if (Number.isFinite(dur) && dur > 0) {
			currentDurationSec = dur;
			if (!hasTimestampCues && activeCues.length > 0) {
				activeCues = scaleCuesToDuration(activeCues, dur);
			}
			notify();
		}
	};

	audio.ontimeupdate = () => {
		if (currentAudio !== audio) return;
		const t = audio.currentTime;
		const finiteDur =
			Number.isFinite(audio.duration) && audio.duration > 0
				? audio.duration
				: (activeCues[activeCues.length - 1]?.endSec ?? 0);
		currentTimeSec = t;
		currentDurationSec = finiteDur;

		if (activeCues.length > 0) {
			let idx = activeCues.findIndex((c) => t >= c.startSec && t < c.endSec);
			if (idx < 0 && t >= (activeCues[activeCues.length - 1]?.endSec ?? 0)) {
				idx = activeCues.length - 1;
			}
			if (idx >= 0 && idx !== lastCueIdx) {
				lastCueIdx = idx;
				const text = activeCues[idx]!.text;
				currentCaption = text;
				item.onCaption(text, item.speakerLabel, item.pack);
			}
		}
		notify();
	};

	const finish = (err?: unknown) => {
		if (currentAudio !== audio) return;
		if (err) {
			const msg = err instanceof Error ? err.message : String(err);
			lastPlaybackError = msg.toLowerCase().includes("notallowed")
				? "Browser blocked autoplay — tap 🎧 Claim here, 🔊, or ▶ once to unlock audio"
				: msg;
		}
		audio.onended = null;
		audio.onerror = null;
		audio.ontimeupdate = null;
		audio.ondurationchange = null;
		currentAudio = null;
		currentKey = null;
		currentSpeakerLabel = null;
		currentCaption = "";
		currentPaused = false;
		currentTimeSec = 0;
		currentDurationSec = 0;
		const next = playbackQueue.shift();
		if (next) {
			startQueueItem(next);
		} else {
			if (clearCaptionFn) {
				const fn = clearCaptionFn;
				clearCaptionFn = null;
				fn();
			}
			notify();
		}
	};
	audio.onended = () => finish();
	audio.onerror = () => finish(new Error("Audio element failed to decode/play"));
	void audio.play().catch((e) => finish(e));
}

function enqueueAudio(item: QueueItem, breakIn = false) {
	if (!item.streamUrl && !item.audioBase64) return;
	if (breakIn) {
		stopPlayback(true);
		startQueueItem(item);
		return;
	}
	if (currentAudio) {
		playbackQueue.push(item);
		notify();
		return;
	}
	startQueueItem(item);
}

function blobToBase64(blob: Blob): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onloadend = () => {
			const res = typeof reader.result === "string" ? reader.result : "";
			const comma = res.indexOf(",");
			resolve(comma >= 0 ? res.slice(comma + 1) : res);
		};
		reader.onerror = () => reject(reader.error ?? new Error("FileReader failed"));
		reader.readAsDataURL(blob);
	});
}

// --- Facet registration ---

export default defineFacet((_host, self) => {
	pageHold(self, VoiceTitleBarHold);
	composerPart(self, {
		slot: "controls",
		part: voicePlugin.id("dictate"),
		component: DictateButton,
	});
	self.contribute(Components, [componentOf(AnswerFoot, VoiceAnswerFoot, { replaces: true })]);
	self.contribute(SessionParts, [
		{
			slot: "header",
			part: voicePlugin.id("auto-speak"),
			component: VoiceHeaderControls,
		},
		sidePart({
			token: VoiceRemotePane,
			title: "Voice Remote",
			icon: () => <span aria-hidden="true">🎙️</span>,
			component: VoiceRemotePanel,
		}),
	]);
});

const EMPTY_PARAMS = {} as const;
const NO_READ = [] as const;
const BUS_READ = ["lease", "lastEvent"] as const;

function useSpeakersList() {
	const hold = useHeld(BottleVoice, EMPTY_PARAMS, NO_READ);
	const voice = hold.kind === "ready" ? hold.held.plain : undefined;
	const action = useAction();
	const [speakers, setSpeakers] = useState<readonly SpeakerOption[]>([]);
	const [defaultSpeaker, setDefaultSpeaker] = useState<string>("default");

	useEffect(() => {
		if (!voice) return;
		let alive = true;
		void (async () => {
			const res = await action.run((ctx) => voice.listSpeakers({}, ctx));
			if (alive && res.kind === "done") {
				setSpeakers(res.value.speakers);
				setDefaultSpeaker(res.value.defaultSpeaker);
				if (!autoSpeakInitializedFromConfig) {
					autoSpeakInitializedFromConfig = true;
					if (readSavedAutoSpeak() === null && res.value.autoSpeak === true) {
						setAutoSpeak(true, false);
					}
				}
			}
		})();
		return () => {
			alive = false;
		};
	}, [voice]);

	return { voice, speakers, defaultSpeaker };
}

// --- Persistent Title Bar Controls (`🎧 On <device>` / `Claim here`, `🔇/🔊 Auto`, speaker, `⚡ Stop`, `↗ HUD`) ---

function VoiceTitleBarHold() {
	const busHold = useHeld(BottleVoice, EMPTY_PARAMS, BUS_READ);
	const voice = busHold.kind === "ready" ? busHold.held.plain : undefined;
	const watchedLease = (busHold.kind === "ready" ? busHold.held.data.lease : null) as AudioLease | null;
	const watchedEvent = (busHold.kind === "ready" ? busHold.held.data.lastEvent : null) as LeaseBusEvent | null;

	const leaseAction = useAction();
	const hbAction = useAction();
	const stopAction = useAction();
	const cuesAction = useAction();
	const captionAction = useAction();

	const { speakers, defaultSpeaker } = useSpeakersList();
	const {
		lease,
		isLeaseMine,
		myDevice,
		autoSpeak,
		playingKey,
		playingSpeaker,
		queuedCount,
		loadingCount,
		playbackError,
		selectedSpeaker,
	} = useVoiceState();

	// Sync reactive server lease state into module store (zero passive focus/visibility listeners!)
	useEffect(() => {
		if (busHold.kind !== "ready") return;
		syncLeaseState(watchedLease ?? null);
	}, [busHold.kind, watchedLease]);

	// Handle live bus events: universal `interrupt`, remote `🔊` play routed here, and `bottle__voice__speak`
	useEffect(() => {
		if (!watchedEvent || typeof watchedEvent.seq !== "number" || !voice) return;
		if (watchedEvent.seq <= lastHandledBusSeq) return;
		lastHandledBusSeq = watchedEvent.seq;

		if (watchedEvent.type === "interrupt") {
			stopPlayback(true);
			return;
		}
		if (watchedEvent.type === "lease") {
			syncLeaseState(watchedEvent.lease);
			return;
		}
		if (watchedEvent.type === "play") {
			const c = watchedEvent.clip;
			// Single-Speaker Playback rule: ONLY the tab matching `targetClientId` plays!
			if (c.targetClientId === MY_CLIENT_ID && c.originClientId !== MY_CLIENT_ID) {
				enqueueAudio(
					{
						key: c.key,
						token: c.token,
						streamUrl: c.streamUrl,
						mimeType: c.mimeType,
						captionText: c.captionText,
						speakerLabel: c.speakerLabel,
						pack: c.pack,
						fetchCues: async (tok) => {
							const res = await cuesAction.run((ctx) => voice.cues({ token: tok }, ctx));
							return res.kind === "done" ? res.value : null;
						},
						onCaption: (caption, speaker, pack) => {
							void captionAction.run((ctx) =>
								caption === null
									? voice.caption({ clear: true, session: c.session }, ctx)
									: voice.caption({ text: caption, speaker, pack, mood: "working", session: c.session }, ctx),
							);
						},
					},
					c.breakIn,
				);
			}
		}
	}, [watchedEvent, voice]);

	// Refresh 90s TTL every 30s ONLY while this tab holds the lease (never claims/steals!)
	useEffect(() => {
		if (!voice || !isLeaseMine) return;
		const timer = setInterval(() => {
			if (activeLease?.clientId !== MY_CLIENT_ID) return;
			void hbAction.run(async (ctx) => {
				const res = await voice.heartbeatLease({ clientId: MY_CLIENT_ID }, ctx);
				syncLeaseState(res.lease);
			});
		}, 30_000);
		return () => clearInterval(timer);
	}, [voice, isLeaseMine]);

	const activeId = selectedSpeaker && speakers.some((s) => s.id === selectedSpeaker) ? selectedSpeaker : defaultSpeaker;
	const activeObj = speakers.find((s) => s.id === activeId);

	const claimHere = () => {
		unlockAudioForGesture();
		if (!voice) return;
		void leaseAction.run(async (ctx) => {
			const res = await voice.claimLease({ clientId: MY_CLIENT_ID, device: myDevice, surface: "roam" }, ctx);
			syncLeaseState(res.lease);
		});
	};

	const releaseMine = () => {
		if (!voice) return;
		stopPlayback(true);
		void leaseAction.run(async (ctx) => {
			await voice.releaseLease({ clientId: MY_CLIENT_ID }, ctx);
			syncLeaseState(null);
		});
	};

	const universalStop = () => {
		stopPlayback(true);
		if (!voice) return;
		void stopAction.run((ctx) => voice.interrupt({ clientId: MY_CLIENT_ID, reason: "stopped" }, ctx));
	};

	const cycleSpeaker = () => {
		if (speakers.length <= 1) return;
		const idx = speakers.findIndex((s) => s.id === activeId);
		const next = speakers[(idx + 1) % speakers.length];
		if (next) setSavedSpeaker(next.id);
	};

	const isBusy = Boolean(playingKey || loadingCount > 0 || queuedCount > 0);
	const muteLabel = loadingCount > 0 && !playingKey ? "⏳" : autoSpeak ? "🔊 Auto" : "🔇";

	return (
		<>
			<TitleBarItem id="bottle.voice.lease">
				<div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
					{isLeaseMine ? (
						<Button
							size="small"
							variant="primary"
							title={`Audio active on this ${myDevice} (click to release speaker lease)`}
							onClick={releaseMine}
						>
							{`🎧 On ${myDevice}`}
						</Button>
					) : lease ? (
						<>
							<span
								title={`Audio output is currently routed to ${lease.device}`}
								style={{ fontSize: 12, opacity: 0.82, padding: "0 4px", whiteSpace: "nowrap" }}
							>
								{`🎧 Audio on ${lease.device}`}
							</span>
							<Button
								size="small"
								variant="ghost"
								title={`Move audio playback to this ${myDevice}`}
								disabled={!voice}
								onClick={claimHere}
							>
								Claim here
							</Button>
						</>
					) : (
						<Button
							size="small"
							variant="ghost"
							title={`Unlock audio & claim speaker lease on this ${myDevice}`}
							disabled={!voice}
							onClick={claimHere}
						>
							🎧 Claim here
						</Button>
					)}
				</div>
			</TitleBarItem>
			<TitleBarItem id="bottle.voice.mute">
				<div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
					<Button
						size="small"
						variant={autoSpeak ? "primary" : "ghost"}
						title={
							playbackError
								? `${playbackError} — click to toggle auto-speak`
								: autoSpeak
									? "Auto-speak ON (click to mute)"
									: "Auto-speak OFF (click to enable)"
						}
						onClick={() => {
							unlockAudioForGesture();
							const next = !autoSpeakEnabled;
							setAutoSpeak(next);
							if (next && !activeLease && voice) {
								claimHere();
							}
						}}
					>
						{muteLabel}
					</Button>
					{speakers.length > 1 ? (
						<Button size="small" variant="ghost" title="Switch voice speaker" onClick={cycleSpeaker}>
							{`🗣️ ${activeObj?.label ?? activeId}`}
						</Button>
					) : null}
					<Button
						size="small"
						variant="ghost"
						title={
							isBusy
								? `Stop speech${playingSpeaker ? ` (${playingSpeaker})` : ""}`
								: "Universal stop (interrupts playback on active speaker device)"
						}
						onClick={universalStop}
					>
						{isBusy
							? `⚡ Stop${playingSpeaker ? ` ${playingSpeaker}` : ""}${queuedCount > 0 ? ` +${queuedCount}` : ""}`
							: "⚡ Stop"}
					</Button>
					<a
						href="/bottle/hud"
						target="_blank"
						rel="noopener noreferrer"
						title="Open standalone Pocket HUD (/bottle/hud)"
						style={{
							display: "inline-flex",
							alignItems: "center",
							padding: "3px 8px",
							borderRadius: 6,
							fontSize: 12,
							fontWeight: 500,
							textDecoration: "none",
							color: "inherit",
							opacity: 0.85,
						}}
					>
						↗ HUD
					</a>
					{playbackError ? (
						<span title={playbackError} style={{ fontSize: 12 }}>
							⚠️
						</span>
					) : null}
				</div>
			</TitleBarItem>
		</>
	);
}

// --- Composer Mic Button (Strictly Local Per-Tab Mic + Universal Cross-Device Barge-In) ---

function DictateButton({ insert, focus }: ComposerButtonProps) {
	const hold = useHeld(BottleVoice, EMPTY_PARAMS, NO_READ);
	const voice = hold.kind === "ready" ? hold.held.plain : undefined;
	const action = useAction();
	const interruptAction = useAction();
	const claimAction = useAction();
	const [recording, setRecording] = useState(false);
	const [err, setErr] = useState<string | null>(null);
	const recorderRef = useRef<MediaRecorder | null>(null);
	const chunksRef = useRef<Blob[]>([]);

	const toggle = async () => {
		unlockAudioForGesture();
		setErr(null);
		if (recording) {
			recorderRef.current?.stop();
			setRecording(false);
			return;
		}
		// Universal Barge-In: tapping 🎙️ on ANY device cuts off local AND remote (e.g. iPhone AirPods) playback immediately!
		stopPlayback(true);
		if (!voice) return;
		void interruptAction.run((ctx) => voice.interrupt({ clientId: MY_CLIENT_ID, reason: "barge-in" }, ctx));
		if (!activeLease) {
			void claimAction.run(async (ctx) => {
				const res = await voice.claimLease({ clientId: MY_CLIENT_ID, device: MY_DEVICE, surface: "roam" }, ctx);
				syncLeaseState(res.lease);
			});
		}
		try {
			const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
			const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
				? "audio/webm;codecs=opus"
				: MediaRecorder.isTypeSupported("audio/mp4")
					? "audio/mp4"
					: "";
			const rec = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
			chunksRef.current = [];
			rec.ondataavailable = (ev) => {
				if (ev.data.size > 0) chunksRef.current.push(ev.data);
			};
			rec.onstop = () => {
				for (const track of stream.getTracks()) track.stop();
				const finalMime = rec.mimeType || mimeType || "audio/webm";
				const blob = new Blob(chunksRef.current, { type: finalMime });
				void (async () => {
					try {
						const audioBase64 = await blobToBase64(blob);
						const res = await action.run((ctx) => voice.stt({ audioBase64, mimeType: finalMime }, ctx));
						if (res.kind === "done" && res.value.text) {
							insert(res.value.text);
							focus();
						} else if (res.kind === "failed") {
							setErr(res.error);
						}
					} catch (e) {
						setErr(e instanceof Error ? e.message : String(e));
					}
				})();
			};
			recorderRef.current = rec;
			rec.start();
			setRecording(true);
		} catch (e) {
			setErr(e instanceof Error ? e.message : "Mic unavailable");
		}
	};

	const label = recording ? "⏹ Stop" : action.pending ? "…" : !voice ? `🎙️(${hold.kind})` : "🎙️";
	return (
		<Button
			size="small"
			variant={recording ? "primary" : "ghost"}
			title={
				err ? `Voice error: ${err}` : recording ? "Stop & transcribe" : "Dictate (universal barge-in stops active audio)"
			}
			disabled={!voice || action.pending}
			onClick={() => void toggle()}
		>
			{label}
		</Button>
	);
}

// --- Placed Session Header Controls ---

function VoiceHeaderControls() {
	const { voice, speakers, defaultSpeaker } = useSpeakersList();
	const stopAction = useAction();
	const { autoSpeak, playingKey, playingSpeaker, queuedCount, loadingCount, selectedSpeaker } = useVoiceState();

	const activeId = selectedSpeaker && speakers.some((s) => s.id === selectedSpeaker) ? selectedSpeaker : defaultSpeaker;
	const activeObj = speakers.find((s) => s.id === activeId);

	const cycleSpeaker = () => {
		if (speakers.length <= 1) return;
		const idx = speakers.findIndex((s) => s.id === activeId);
		const next = speakers[(idx + 1) % speakers.length];
		if (next) setSavedSpeaker(next.id);
	};

	return (
		<div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
			<Button
				size="small"
				variant={autoSpeak ? "primary" : "ghost"}
				title={autoSpeak ? "Auto-speak ON (click to mute)" : "Auto-speak OFF"}
				onClick={() => {
					unlockAudioForGesture();
					setAutoSpeak(!autoSpeakEnabled);
				}}
			>
				{loadingCount > 0 && !playingKey ? "⏳ Voice" : autoSpeak ? "🔊 Voice" : "🔇 Voice"}
			</Button>
			{speakers.length > 1 ? (
				<Button size="small" variant="ghost" title="Switch voice speaker" onClick={cycleSpeaker}>
					{`🗣️ ${activeObj?.label ?? activeId}`}
				</Button>
			) : null}
			{playingKey || loadingCount > 0 ? (
				<Button
					size="small"
					variant="ghost"
					title="Interrupt active speech & clear queue"
					onClick={() => {
						stopPlayback(true);
						if (voice) {
							void stopAction.run((ctx) => voice.interrupt({ clientId: MY_CLIENT_ID, reason: "stopped" }, ctx));
						}
					}}
				>
					{`⚡ Stop${playingSpeaker ? ` (${playingSpeaker})` : ""}${queuedCount > 0 ? ` +${queuedCount}` : ""}`}
				</Button>
			) : null}
		</div>
	);
}

// --- Answer Foot Speak Button (Local Play if Lease Holder, Remote Route to Active Lease Holder Otherwise!) ---

function VoiceAnswerFoot(props: AnswerFootProps) {
	const { BuiltIn, answer, arrived } = props;
	const hold = useHeld(BottleVoice, EMPTY_PARAMS, NO_READ);
	const voice = hold.kind === "ready" ? hold.held.plain : undefined;
	const action = useAction();
	const claimAction = useAction();
	const stopAction = useAction();
	const cuesAction = useAction();
	const captionAction = useAction();
	const {
		lease,
		isLeaseMine,
		routedFeedback: feedback,
		playingKey,
		autoSpeak,
		selectedSpeaker,
		playbackError,
		isKeyLoading,
	} = useVoiceState();
	const [rpcErr, setRpcErr] = useState<string | null>(null);
	const isPlaying = playingKey === answer.key;
	const isLoading = isKeyLoading(answer.key);
	const routedHere = feedback?.key === answer.key ? feedback.device : null;

	const speakNow = async (breakIn = false, fromUserTap = false) => {
		if (fromUserTap) {
			unlockAudioForGesture();
		}
		setRpcErr(null);
		if (isPlaying) {
			stopPlayback(true);
			if (voice) {
				void stopAction.run((ctx) => voice.interrupt({ clientId: MY_CLIENT_ID, reason: "stopped" }, ctx));
			}
			return;
		}
		if (!voice) return;

		// If no device holds the lease yet and user tapped 🔊, claim the lease on this tab automatically
		if (fromUserTap && !activeLease) {
			const claimed = await claimAction.run((ctx) =>
				voice.claimLease({ clientId: MY_CLIENT_ID, device: MY_DEVICE, surface: "roam" }, ctx),
			);
			if (claimed.kind === "done") {
				syncLeaseState(claimed.value.lease);
			}
		}

		const myEpoch = playbackEpoch;
		loadingKeys.add(answer.key);
		notify();
		try {
			const res = await action.run((ctx) =>
				voice.speak(
					{
						text: answer.markdown,
						key: answer.key,
						...(selectedSpeaker ? { speaker: selectedSpeaker } : {}),
						...(breakIn ? { breakIn: true } : {}),
						clientId: MY_CLIENT_ID,
						routeToLease: true,
					},
					ctx,
				),
			);
			if (res.kind === "failed") {
				setRpcErr(res.error);
				return;
			}
			if (!breakIn && myEpoch !== playbackEpoch) {
				return;
			}
			if (res.kind === "done") {
				// Remote `🔊` Routing: another device (e.g. iPhone w/ AirPods) holds the lease — stay silent here!
				if (res.value.routedRemote) {
					setRoutedFeedback(answer.key, res.value.routedToDevice ?? "remote speaker");
					return;
				}
				if (
					(!res.value.targetClientId || res.value.targetClientId === MY_CLIENT_ID) &&
					(res.value.streamUrl || res.value.audioBase64)
				) {
					enqueueAudio(
						{
							key: answer.key,
							token: res.value.token,
							streamUrl: res.value.streamUrl,
							audioBase64: res.value.audioBase64,
							mimeType: res.value.mimeType,
							captionText: answer.markdown,
							speakerLabel: res.value.speakerLabel,
							pack: res.value.pack,
							fetchCues: async (tok) => {
								const cr = await cuesAction.run((ctx) => voice.cues({ token: tok }, ctx));
								return cr.kind === "done" ? cr.value : null;
							},
							onCaption: (caption, speaker, pack) => {
								void captionAction.run((ctx) =>
									caption === null
										? voice.caption({ clear: true }, ctx)
										: voice.caption({ text: caption, speaker, pack, mood: "working" }, ctx),
								);
							},
						},
						breakIn,
					);
				}
			}
		} finally {
			loadingKeys.delete(answer.key);
			notify();
		}
	};

	// Single-Speaker Auto-Play: ONLY the tab holding the active lease auto-plays incoming answers!
	useEffect(() => {
		if (!autoSpeak || !isLeaseMine || !arrived || !voice) return;
		if (spokenKeys.has(answer.key)) return;
		spokenKeys.add(answer.key);
		void speakNow(false, false);
	}, [autoSpeak, isLeaseMine, arrived, answer.key, voice]);

	const remoteDevice = lease && !isLeaseMine ? lease.device : null;

	return (
		<div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
			<BuiltIn {...props} />
			<Button
				size="small"
				variant="ghost"
				pending={action.pending}
				disabled={!voice}
				title={
					rpcErr
						? `Voice error: ${rpcErr}`
						: playbackError
							? `Playback error: ${playbackError}`
							: !voice
								? `Voice status: ${hold.kind}${hold.kind === "failed" ? ` (${hold.error})` : ""}`
								: isLoading
									? "Synthesizing audio…"
									: isPlaying
										? "Stop playback"
										: remoteDevice
											? `Play on ${remoteDevice} (remote audio lease active)`
											: "Speak answer"
				}
				onClick={() => void speakNow(true, true)}
			>
				{isLoading
					? "⏳"
					: isPlaying
						? "⏹"
						: routedHere
							? `📲 ${routedHere}`
							: rpcErr
								? "⚠️"
								: !voice
									? `🔊(${hold.kind})`
									: "🔊"}
			</Button>
		</div>
	);
}

// --- Responsive Radio / Chat Voice Remote Side Pane ---

function formatClock(sec: number): string {
	const s = Math.max(0, Math.floor(sec));
	const m = Math.floor(s / 60);
	const r = s % 60;
	return `${m}:${r < 10 ? "0" : ""}${r}`;
}

function VoiceRemotePanel() {
	const hold = useHeld(BottleVoice, EMPTY_PARAMS, NO_READ);
	const voice = hold.kind === "ready" ? hold.held.plain : undefined;
	const action = useAction();
	const claimAction = useAction();
	const stopAction = useAction();
	const cuesAction = useAction();
	const captionAction = useAction();
	const vs = useVoiceState();

	const [speakers, setSpeakers] = useState<readonly SpeakerOption[]>([]);
	const [defaultSpeaker, setDefaultSpeaker] = useState<string>("default");
	const [modules, setModules] = useState<readonly string[]>([]);
	const [pinEnabled, setPinEnabled] = useState<boolean>(false);
	const [viewMode, setViewMode] = useState<"radio" | "chat">(() =>
		typeof window !== "undefined" && window.innerWidth < 640 ? "radio" : "chat",
	);
	const [recording, setRecording] = useState(false);
	const [transcriptText, setTranscriptText] = useState("");
	const [draftSpeak, setDraftSpeak] = useState("");
	const [err, setErr] = useState<string | null>(null);
	const recorderRef = useRef<MediaRecorder | null>(null);
	const chunksRef = useRef<Blob[]>([]);

	useEffect(() => {
		if (!voice) return;
		let alive = true;
		void (async () => {
			const res = await action.run((ctx) => voice.listSpeakers({}, ctx));
			if (alive && res.kind === "done") {
				setSpeakers(res.value.speakers);
				setDefaultSpeaker(res.value.defaultSpeaker);
				setModules(res.value.modules ?? []);
				setPinEnabled(Boolean(res.value.pinEnabled));
				if (res.value.defaultView === "radio" || res.value.defaultView === "chat") {
					setViewMode(res.value.defaultView);
				}
			}
		})();
		return () => {
			alive = false;
		};
	}, [voice]);

	const activeId =
		vs.selectedSpeaker && speakers.some((s) => s.id === vs.selectedSpeaker) ? vs.selectedSpeaker : defaultSpeaker;
	const activeObj = speakers.find((s) => s.id === activeId);

	const claimThisTab = async () => {
		unlockAudioForGesture();
		if (!voice) return;
		const res = await claimAction.run((ctx) =>
			voice.claimLease({ clientId: MY_CLIENT_ID, device: MY_DEVICE, surface: "roam" }, ctx),
		);
		if (res.kind === "done") syncLeaseState(res.value.lease);
	};

	const toggleTalk = async () => {
		unlockAudioForGesture();
		setErr(null);
		if (recording) {
			recorderRef.current?.stop();
			setRecording(false);
			return;
		}
		stopPlayback(true);
		if (!voice) return;
		void stopAction.run((ctx) => voice.interrupt({ clientId: MY_CLIENT_ID, reason: "barge-in" }, ctx));
		void claimThisTab();
		try {
			const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
			const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
				? "audio/webm;codecs=opus"
				: MediaRecorder.isTypeSupported("audio/mp4")
					? "audio/mp4"
					: "";
			const rec = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
			chunksRef.current = [];
			rec.ondataavailable = (ev) => {
				if (ev.data.size > 0) chunksRef.current.push(ev.data);
			};
			rec.onstop = () => {
				for (const track of stream.getTracks()) track.stop();
				const finalMime = rec.mimeType || mimeType || "audio/webm";
				const blob = new Blob(chunksRef.current, { type: finalMime });
				void (async () => {
					try {
						const audioBase64 = await blobToBase64(blob);
						const res = await action.run((ctx) => voice.stt({ audioBase64, mimeType: finalMime }, ctx));
						if (res.kind === "done" && res.value.text) {
							setTranscriptText(res.value.text);
							setDraftSpeak(res.value.text);
						} else if (res.kind === "failed") {
							setErr(res.error);
						}
					} catch (e) {
						setErr(e instanceof Error ? e.message : String(e));
					}
				})();
			};
			recorderRef.current = rec;
			rec.start();
			setRecording(true);
		} catch (e) {
			setErr(e instanceof Error ? e.message : "Mic unavailable");
		}
	};

	const speakDraft = async () => {
		unlockAudioForGesture();
		const text = draftSpeak.trim();
		if (!text || !voice) return;
		setErr(null);
		if (!activeLease) await claimThisTab();
		const key = `remote-${Date.now()}`;
		loadingKeys.add(key);
		notify();
		try {
			const res = await action.run((ctx) =>
				voice.speak(
					{
						text,
						key,
						speaker: activeId,
						breakIn: true,
						clientId: MY_CLIENT_ID,
						routeToLease: true,
					},
					ctx,
				),
			);
			if (res.kind === "done") {
				setDraftSpeak("");
				if (!res.value.routedRemote && (res.value.streamUrl || res.value.audioBase64)) {
					enqueueAudio(
						{
							key,
							token: res.value.token,
							streamUrl: res.value.streamUrl,
							audioBase64: res.value.audioBase64,
							mimeType: res.value.mimeType,
							captionText: text,
							speakerLabel: res.value.speakerLabel,
							pack: res.value.pack,
							fetchCues: async (tok) => {
								const cr = await cuesAction.run((ctx) => voice.cues({ token: tok }, ctx));
								return cr.kind === "done" ? cr.value : null;
							},
							onCaption: (caption, speaker, pack) => {
								void captionAction.run((ctx) =>
									caption === null
										? voice.caption({ clear: true }, ctx)
										: voice.caption({ text: caption, speaker, pack, mood: "working" }, ctx),
								);
							},
						},
						true,
					);
				}
			} else if (res.kind === "failed") {
				setErr(res.error);
			}
		} finally {
			loadingKeys.delete(key);
			notify();
		}
	};

	const pct = vs.duration > 0 ? Math.min(100, Math.round((vs.currentTime / vs.duration) * 100)) : 0;

	return (
		<div
			style={{
				display: "flex",
				flexDirection: "column",
				gap: 12,
				padding: 12,
				height: "100%",
				boxSizing: "border-box",
				fontFamily: "var(--font-sans, system-ui, sans-serif)",
			}}
		>
			{/* Top bar: Radio | Chat segmented toggle + Auto-speak + Speaker + Pocket HUD link */}
			<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flexWrap: "wrap" }}>
				<div style={{ display: "inline-flex", gap: 4 }}>
					<Button size="small" variant={viewMode === "radio" ? "primary" : "ghost"} onClick={() => setViewMode("radio")}>
						Radio
					</Button>
					<Button size="small" variant={viewMode === "chat" ? "primary" : "ghost"} onClick={() => setViewMode("chat")}>
						Chat
					</Button>
				</div>
				<div style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
					{!vs.isLeaseMine ? (
						<Button size="small" variant="ghost" onClick={() => void claimThisTab()}>
							{vs.lease ? `🎧 On ${vs.lease.device} · Claim` : "🎧 Claim here"}
						</Button>
					) : null}
					<Button
						size="small"
						variant={vs.autoSpeak ? "primary" : "ghost"}
						onClick={() => {
							unlockAudioForGesture();
							setAutoSpeak(!vs.autoSpeak);
						}}
					>
						{vs.autoSpeak ? "🔊 Auto" : "🔇 Auto"}
					</Button>
					{speakers.length > 1 ? (
						<Button
							size="small"
							variant="ghost"
							onClick={() => {
								const idx = speakers.findIndex((s) => s.id === activeId);
								const next = speakers[(idx + 1) % speakers.length];
								if (next) setSavedSpeaker(next.id);
							}}
						>
							{`🗣️ ${activeObj?.label ?? activeId}`}
						</Button>
					) : null}
					<a
						href="/bottle/hud"
						target="_blank"
						rel="noopener noreferrer"
						style={{ fontSize: 12, color: "inherit", textDecoration: "none", padding: "2px 6px" }}
					>
						↗ HUD
					</a>
				</div>
			</div>

			{/* Live Caption + Progress */}
			<div
				style={{
					padding: "10px 12px",
					borderRadius: 10,
					border: "1px solid rgba(255,255,255,0.12)",
					background: "rgba(0,0,0,0.22)",
					minHeight: viewMode === "radio" ? 72 : 48,
					display: "flex",
					flexDirection: "column",
					justifyContent: "space-between",
					gap: 6,
				}}
			>
				<div style={{ fontSize: 13, lineHeight: 1.4, opacity: vs.caption || vs.loadingCount > 0 ? 1 : 0.65 }}>
					{vs.caption
						? `${vs.playingSpeaker ? `${vs.playingSpeaker}: ` : ""}${vs.caption}`
						: vs.loadingCount > 0
							? "⏳ Synthesizing voice stream…"
							: transcriptText
								? `Heard: ${transcriptText}`
								: "Standby — tap Play on any answer or tap Talk below."}
				</div>
				<div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11, opacity: 0.7 }}>
					<div
						style={{
							flex: 1,
							height: 4,
							borderRadius: 99,
							background: "rgba(255,255,255,0.14)",
							overflow: "hidden",
						}}
					>
						<div
							style={{
								width: `${pct}%`,
								height: "100%",
								background: "currentColor",
								transition: "width 120ms linear",
							}}
						/>
					</div>
					<span>{`${formatClock(vs.currentTime)} / ${formatClock(vs.duration)}`}</span>
				</div>
			</div>

			{/* Universal Audio Deck */}
			<div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 6, flexWrap: "wrap" }}>
				<Button size="small" variant="ghost" disabled={!vs.playingKey} onClick={() => seekBy(-5)}>
					−5s
				</Button>
				<Button
					size="small"
					variant="primary"
					disabled={!vs.playingKey && !vs.hasLastClip}
					onClick={() => {
						void claimThisTab();
						togglePlayPause();
					}}
				>
					{vs.playingKey && !vs.isPaused ? "⏸ Pause" : "▶ Play"}
				</Button>
				<Button size="small" variant="ghost" disabled={!vs.playingKey} onClick={() => seekBy(5)}>
					+5s
				</Button>
				<Button
					size="small"
					variant="ghost"
					disabled={!vs.hasLastClip}
					onClick={() => {
						void claimThisTab();
						replayLast();
					}}
				>
					🔁
				</Button>
				<Button
					size="small"
					variant="ghost"
					onClick={() => {
						stopPlayback(true);
						if (voice) {
							void stopAction.run((ctx) => voice.interrupt({ clientId: MY_CLIENT_ID, reason: "stopped" }, ctx));
						}
					}}
				>
					⚡ Stop
				</Button>
			</div>

			{/* Radio mode: big thumb Talk button | Chat mode: quick speak composer */}
			{viewMode === "radio" ? (
				<button
					type="button"
					disabled={!voice || action.pending}
					onClick={() => void toggleTalk()}
					style={{
						marginTop: "auto",
						padding: "24px 16px",
						borderRadius: 16,
						border: recording ? "2px solid #ff5c8a" : "1px solid rgba(255,255,255,0.18)",
						background: recording ? "rgba(255,92,138,0.18)" : "rgba(255,255,255,0.06)",
						color: "inherit",
						fontSize: 16,
						fontWeight: 600,
						cursor: "pointer",
					}}
				>
					{recording ? "⏹ TAP TO STOP & TRANSCRIBE" : action.pending ? "⏳ Working…" : "🎙️ TAP TO TALK (BARGE-IN)"}
				</button>
			) : (
				<div style={{ display: "flex", gap: 6, marginTop: "auto" }}>
					<input
						type="text"
						value={draftSpeak}
						onChange={(e) => setDraftSpeak(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter") void speakDraft();
						}}
						placeholder="Type a line to speak or tap 🎙️ to dictate…"
						style={{
							flex: 1,
							padding: "6px 10px",
							borderRadius: 8,
							border: "1px solid rgba(255,255,255,0.16)",
							background: "rgba(0,0,0,0.2)",
							color: "inherit",
							fontSize: 13,
						}}
					/>
					<Button
						size="small"
						variant={recording ? "primary" : "ghost"}
						disabled={!voice}
						onClick={() => void toggleTalk()}
					>
						{recording ? "⏹" : "🎙️"}
					</Button>
					<Button
						size="small"
						variant="primary"
						disabled={!voice || !draftSpeak.trim() || action.pending}
						onClick={() => void speakDraft()}
					>
						🔊
					</Button>
				</div>
			)}

			{modules.length > 0 || pinEnabled ? (
				<div style={{ display: "flex", gap: 6, flexWrap: "wrap", fontSize: 11, opacity: 0.7 }}>
					{modules.map((mod) => (
						<span key={mod} style={{ padding: "2px 6px", borderRadius: 6, border: "1px solid rgba(255,255,255,0.14)" }}>
							{mod}
						</span>
					))}
					{pinEnabled ? (
						<span style={{ padding: "2px 6px", borderRadius: 6, border: "1px solid rgba(255,255,255,0.14)" }}>
							📍 Pin enabled (one-shot)
						</span>
					) : null}
				</div>
			) : null}

			{err || vs.playbackError ? <div style={{ fontSize: 12, color: "#ff7a9e" }}>{err ?? vs.playbackError}</div> : null}
		</div>
	);
}

// Bottle-Voice web facet:
// - Title Bar mute / auto-speak / stop / speaker controls (`pageHold` + `TitleBarItem`, visible on every page)
// - Mic/PTT dictation button in the composer (`composerPart`, slot "controls") with instant barge-in interrupt
// - Speak/Stop button on every finished answer (`AnswerFoot` replacement) with streaming HTTP proxy + multi-speaker FIFO queue
// - Header controls in placed sessions (`SessionParts`, slot "header") + Voice Remote side pane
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
import { EchoVoice } from "./contract.ts";
import { VoiceRemotePane } from "./contract.web.ts";
import { voicePlugin } from "./plugin.ts";

// --- Shared multi-speaker FIFO audio queue & barge-in interruption state (per browser tab) ---

type SpeakerOption = { readonly id: string; readonly label: string; readonly pack?: string };

type QueueItem = {
	readonly key: string;
	readonly streamUrl?: string;
	readonly audioBase64?: string;
	readonly mimeType: string;
	readonly captionText: string;
	readonly speakerLabel: string;
	readonly pack?: string;
	readonly onCaption: (text: string | null, speaker?: string, pack?: string) => void;
};

const SPEAKER_STORAGE_KEY = "bottle.voice.selectedSpeaker";
const AUTO_SPEAK_STORAGE_KEY = "bottle.voice.autoSpeak";
// Tiny valid 1-sample silent WAV to synchronously unlock HTMLAudioElement inside iOS Safari click gestures
const SILENT_WAV_DATA_URL =
	"data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";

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
let autoSpeakEnabled = readSavedAutoSpeak() ?? false;
let autoSpeakInitializedFromConfig = false;
let playbackEpoch = 0;
let selectedSpeakerId: string | null = readSavedSpeaker();
let clearCaptionFn: (() => void) | null = null;
const playbackQueue: QueueItem[] = [];
const spokenKeys = new Set<string>();
const loadingKeys = new Set<string>();
const listeners = new Set<() => void>();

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

function splitCaptionChunks(markdown: string, maxLen = 78): string[] {
	const clean = markdown
		.replace(/```[\s\S]*?```/g, " [code] ")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
		.replace(/[*_~#>]/g, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!clean) return [];
	const words = clean.split(" ");
	const chunks: string[] = [];
	let cur = "";
	for (const w of words) {
		const next = cur ? `${cur} ${w}` : w;
		if (next.length > maxLen && cur) {
			chunks.push(cur);
			cur = w;
		} else {
			cur = next;
		}
	}
	if (cur) chunks.push(cur);
	return chunks;
}

function useVoiceState() {
	const [, setTick] = useState(0);
	useEffect(() => {
		const fn = () => setTick((t) => t + 1);
		listeners.add(fn);
		return () => {
			listeners.delete(fn);
		};
	}, []);
	return {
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

/** Immediate barge-in stop: kills active audio, flushes queued speakers, and clears Bottle-Buddy caption. */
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
	const chunks = splitCaptionChunks(item.captionText);
	let lastIdx = -1;
	lastPlayedItem = item;
	lastPlaybackError = null;
	clearCaptionFn = () => item.onCaption(null, item.speakerLabel, item.pack);
	const audio = getSharedAudio();
	audio.onended = null;
	audio.onerror = null;
	audio.ontimeupdate = null;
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
	currentDurationSec = 0;
	currentCaption = chunks[0] ?? item.captionText.slice(0, 78);
	notify();

	if (chunks.length > 0) {
		lastIdx = 0;
		item.onCaption(chunks[0]!, item.speakerLabel, item.pack);
	}
	audio.ontimeupdate = () => {
		if (currentAudio !== audio) return;
		const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
		currentTimeSec = audio.currentTime;
		currentDurationSec = dur;
		if (chunks.length > 0 && dur > 0) {
			const idx = Math.min(chunks.length - 1, Math.floor((audio.currentTime / dur) * chunks.length));
			if (idx !== lastIdx) {
				lastIdx = idx;
				currentCaption = chunks[idx]!;
				item.onCaption(chunks[idx]!, item.speakerLabel, item.pack);
			}
		}
		notify();
	};
	const finish = (err?: unknown) => {
		if (currentAudio !== audio) return;
		if (err) {
			const msg = err instanceof Error ? err.message : String(err);
			lastPlaybackError = msg.toLowerCase().includes("notallowed")
				? "Browser blocked autoplay — tap 🔊 or ▶ once to unlock audio"
				: msg;
		}
		audio.onended = null;
		audio.onerror = null;
		audio.ontimeupdate = null;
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

function useSpeakersList() {
	const hold = useHeld(EchoVoice, EMPTY_PARAMS, NO_READ);
	const voice = hold.kind === "ready" ? hold.held.plain : undefined;
	const action = useAction();
	const [speakers, setSpeakers] = useState<readonly SpeakerOption[]>([]);
	const [defaultSpeaker, setDefaultSpeaker] = useState<string>("echo");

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

// --- Persistent Title Bar Mute / Status / Speaker Controls (supported on every Coding & Home screen) ---

function VoiceTitleBarHold() {
	const { speakers, defaultSpeaker } = useSpeakersList();
	const { autoSpeak, playingKey, playingSpeaker, queuedCount, loadingCount, playbackError, selectedSpeaker } =
		useVoiceState();

	const activeId = selectedSpeaker && speakers.some((s) => s.id === selectedSpeaker) ? selectedSpeaker : defaultSpeaker;
	const activeObj = speakers.find((s) => s.id === activeId);

	const cycleSpeaker = () => {
		if (speakers.length <= 1) return;
		const idx = speakers.findIndex((s) => s.id === activeId);
		const next = speakers[(idx + 1) % speakers.length];
		if (next) setSavedSpeaker(next.id);
	};

	const isBusy = Boolean(playingKey || loadingCount > 0 || queuedCount > 0);
	const muteIcon = loadingCount > 0 && !playingKey ? "⏳" : autoSpeak ? "🔊" : "🔇";
	const muteLabel = loadingCount > 0 && !playingKey ? "⏳" : autoSpeak ? "🔊 Auto" : "🔇";

	return (
		<>
			<TitleBarItem id="bottle.voice.mute">
				<div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
					<Button
						size="small"
						variant={autoSpeak ? "primary" : "ghost"}
						title={
							playbackError
								? `${playbackError} — click to toggle auto-speak`
								: autoSpeak
									? "Auto-speak ON (click to mute & stop)"
									: "Voice muted (click to enable auto-speak)"
						}
						onClick={() => {
							unlockAudioForGesture();
							setAutoSpeak(!autoSpeakEnabled);
						}}
					>
						{muteLabel}
					</Button>
					{isBusy ? (
						<Button
							size="small"
							variant="ghost"
							title={`Stop speech${playingSpeaker ? ` (${playingSpeaker})` : ""}`}
							onClick={() => stopPlayback(true)}
						>
							{`⏹${playingSpeaker ? ` ${playingSpeaker}` : ""}${queuedCount > 0 ? ` +${queuedCount}` : ""}`}
						</Button>
					) : playbackError ? (
						<span title={playbackError} style={{ fontSize: 12 }}>
							{muteIcon === "🔇" ? "" : "⚠️"}
						</span>
					) : null}
				</div>
			</TitleBarItem>
			{speakers.length > 1 ? (
				<TitleBarItem id="bottle.voice.speaker">
					<Button
						size="small"
						variant="ghost"
						title="Switch voice persona"
						onClick={cycleSpeaker}
					>
						{`🗣️ ${activeObj?.label ?? activeId}`}
					</Button>
				</TitleBarItem>
			) : null}
		</>
	);
}

// --- Composer Mic Button (STT + Instant Barge-In Interruption) ---

function DictateButton({ insert, focus }: ComposerButtonProps) {
	const hold = useHeld(EchoVoice, EMPTY_PARAMS, NO_READ);
	const voice = hold.kind === "ready" ? hold.held.plain : undefined;
	const action = useAction();
	const [recording, setRecording] = useState(false);
	const [err, setErr] = useState<string | null>(null);
	const recorderRef = useRef<MediaRecorder | null>(null);
	const chunksRef = useRef<Blob[]>([]);

	const toggle = async () => {
		setErr(null);
		if (recording) {
			recorderRef.current?.stop();
			setRecording(false);
			return;
		}
		// Barge-in: tapping the mic immediately cuts off active TTS + queued replies
		if (currentAudio || playbackQueue.length > 0) {
			stopPlayback(true);
		}
		if (!voice) return;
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
			title={err ? `Voice error: ${err}` : recording ? "Stop & transcribe" : "Dictate (barge-in interrupts playback)"}
			disabled={!voice || action.pending}
			onClick={() => void toggle()}
		>
			{label}
		</Button>
	);
}

// --- Placed Session Header Auto-Speak + Multi-Speaker Picker + Interrupt ---

function VoiceHeaderControls() {
	const { speakers, defaultSpeaker } = useSpeakersList();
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
				<Button
					size="small"
					variant="ghost"
					title="Switch voice persona (e.g. Echo / Dex Faux-Alexa)"
					onClick={cycleSpeaker}
				>
					{`🗣️ ${activeObj?.label ?? activeId}`}
				</Button>
			) : null}
			{playingKey || loadingCount > 0 ? (
				<Button
					size="small"
					variant="ghost"
					title="Interrupt active speech & clear queue"
					onClick={() => stopPlayback(true)}
				>
					{`⚡ Stop${playingSpeaker ? ` (${playingSpeaker})` : ""}${queuedCount > 0 ? ` +${queuedCount}` : ""}`}
				</Button>
			) : null}
		</div>
	);
}

// --- Answer Foot Speak Button (Streaming TTS + Multi-Speaker Queue) ---

function VoiceAnswerFoot(props: AnswerFootProps) {
	const { BuiltIn, answer, arrived } = props;
	const hold = useHeld(EchoVoice, EMPTY_PARAMS, NO_READ);
	const voice = hold.kind === "ready" ? hold.held.plain : undefined;
	const action = useAction();
	const captionAction = useAction();
	const { playingKey, autoSpeak, selectedSpeaker, playbackError, isKeyLoading } = useVoiceState();
	const [rpcErr, setRpcErr] = useState<string | null>(null);
	const isPlaying = playingKey === answer.key;
	const isLoading = isKeyLoading(answer.key);

	const speakNow = async (breakIn = false) => {
		unlockAudioForGesture();
		setRpcErr(null);
		if (isPlaying) {
			stopPlayback(true);
			return;
		}
		if (!voice) return;
		const myEpoch = playbackEpoch;
		loadingKeys.add(answer.key);
		notify();
		try {
			const res = await action.run((ctx) =>
				voice.speak(
					{
						text: answer.markdown,
						...(selectedSpeaker ? { speaker: selectedSpeaker } : {}),
						...(breakIn ? { breakIn: true } : {}),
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
			if (res.kind === "done" && (res.value.streamUrl || res.value.audioBase64)) {
				enqueueAudio(
					{
						key: answer.key,
						streamUrl: res.value.streamUrl,
						audioBase64: res.value.audioBase64,
						mimeType: res.value.mimeType,
						captionText: answer.markdown,
						speakerLabel: res.value.speakerLabel,
						pack: res.value.pack,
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
		} finally {
			loadingKeys.delete(answer.key);
			notify();
		}
	};

	useEffect(() => {
		if (!autoSpeak || !arrived || !voice) return;
		if (spokenKeys.has(answer.key)) return;
		spokenKeys.add(answer.key);
		void speakNow(false);
	}, [autoSpeak, arrived, answer.key, voice]);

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
										: "Speak answer (click to play/barge-in)"
				}
				onClick={() => void speakNow(true)}
			>
				{isLoading ? "⏳" : isPlaying ? "⏹" : rpcErr ? "⚠️" : !voice ? `🔊(${hold.kind})` : "🔊"}
			</Button>
		</div>
	);
}

// --- Responsive Radio / Chat Voice Remote Side Pane (config-driven, character-agnostic) ---

function formatClock(sec: number): string {
	const s = Math.max(0, Math.floor(sec));
	const m = Math.floor(s / 60);
	const r = s % 60;
	return `${m}:${r < 10 ? "0" : ""}${r}`;
}

function VoiceRemotePanel() {
	const hold = useHeld(EchoVoice, EMPTY_PARAMS, NO_READ);
	const voice = hold.kind === "ready" ? hold.held.plain : undefined;
	const action = useAction();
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

	const toggleTalk = async () => {
		setErr(null);
		if (recording) {
			recorderRef.current?.stop();
			setRecording(false);
			return;
		}
		if (vs.playingKey || vs.queuedCount > 0) {
			stopPlayback(true);
		}
		if (!voice) return;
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
		const key = `remote-${Date.now()}`;
		loadingKeys.add(key);
		notify();
		try {
			const res = await action.run((ctx) =>
				voice.speak({ text, speaker: activeId, breakIn: true }, ctx),
			);
			if (res.kind === "done" && (res.value.streamUrl || res.value.audioBase64)) {
				enqueueAudio(
					{
						key,
						streamUrl: res.value.streamUrl,
						audioBase64: res.value.audioBase64,
						mimeType: res.value.mimeType,
						captionText: text,
						speakerLabel: res.value.speakerLabel,
						pack: res.value.pack,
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
				setDraftSpeak("");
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
			{/* Top bar: Radio | Chat segmented toggle + Auto-speak + Speaker */}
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
								: "Standby — tap Play on any answer or hold Talk below."}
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
						<div style={{ width: `${pct}%`, height: "100%", background: "currentColor", transition: "width 120ms linear" }} />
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
					onClick={() => togglePlayPause()}
				>
					{vs.playingKey && !vs.isPaused ? "⏸ Pause" : "▶ Play"}
				</Button>
				<Button size="small" variant="ghost" disabled={!vs.playingKey} onClick={() => seekBy(5)}>
					+5s
				</Button>
				<Button size="small" variant="ghost" disabled={!vs.hasLastClip} onClick={() => void replayLast()}>
					🔁
				</Button>
				{vs.playingKey ? (
					<Button size="small" variant="ghost" onClick={() => stopPlayback(true)}>
						⚡ Stop
					</Button>
				) : null}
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
					<Button size="small" variant={recording ? "primary" : "ghost"} disabled={!voice} onClick={() => void toggleTalk()}>
						{recording ? "⏹" : "🎙️"}
					</Button>
					<Button size="small" variant="primary" disabled={!voice || !draftSpeak.trim() || action.pending} onClick={() => void speakDraft()}>
						🔊
					</Button>
				</div>
			)}

			{/* Config-driven optional modules footer (zero hardcoded personal UI) */}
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

			{err || vs.playbackError ? (
				<div style={{ fontSize: 12, color: "#ff7a9e" }}>{err ?? vs.playbackError}</div>
			) : null}
		</div>
	);
}

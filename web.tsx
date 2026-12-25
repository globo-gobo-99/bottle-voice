// Bottle-Voice web facet:
// - Mic/PTT dictation button in the composer (`composerPart`, slot "controls") with instant barge-in interrupt
// - Speak/Stop button on every finished answer (`AnswerFoot` replacement) with multi-speaker FIFO queue
// - Auto-speak toggle + Speaker selector pill in the session header (`SessionParts`, slot "header")
import { Button } from "@earendil-works/elanor-react";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { Components, componentOf, useAction, useHeld } from "@earendil-works/pi-roam/v1/web";
import {
	AnswerFoot,
	type AnswerFootProps,
	type ComposerButtonProps,
	composerPart,
	SessionParts,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useRef, useState } from "react";
import { EchoVoice } from "./contract.ts";
import { voicePlugin } from "./plugin.ts";

// --- Shared multi-speaker FIFO audio queue & barge-in interruption state (per browser tab) ---

type SpeakerOption = { readonly id: string; readonly label: string; readonly pack?: string };

type QueueItem = {
	readonly key: string;
	readonly audioBase64: string;
	readonly mimeType: string;
	readonly captionText: string;
	readonly speakerLabel: string;
	readonly pack?: string;
	readonly onCaption: (text: string | null, speaker?: string, pack?: string) => void;
};

const SPEAKER_STORAGE_KEY = "bottle.voice.selectedSpeaker";

let currentAudio: HTMLAudioElement | null = null;
let currentKey: string | null = null;
let currentSpeakerLabel: string | null = null;
let autoSpeakEnabled = false;
let selectedSpeakerId: string | null = readSavedSpeaker();
let clearCaptionFn: (() => void) | null = null;
const playbackQueue: QueueItem[] = [];
const spokenKeys = new Set<string>();
const listeners = new Set<() => void>();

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
		queuedCount: playbackQueue.length,
		autoSpeak: autoSpeakEnabled,
		selectedSpeaker: selectedSpeakerId,
	};
}

/** Immediate barge-in stop: kills active audio, flushes queued speakers, and clears BenchBuddy caption. */
function stopPlayback(flushQueue = true) {
	if (flushQueue) {
		playbackQueue.length = 0;
	}
	if (currentAudio) {
		currentAudio.pause();
		currentAudio.src = "";
		currentAudio = null;
	}
	currentKey = null;
	currentSpeakerLabel = null;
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
	clearCaptionFn = () => item.onCaption(null, item.speakerLabel, item.pack);
	const audio = new Audio(`data:${item.mimeType};base64,${item.audioBase64}`);
	currentAudio = audio;
	currentKey = item.key;
	currentSpeakerLabel = item.speakerLabel;
	notify();

	if (chunks.length > 0) {
		lastIdx = 0;
		item.onCaption(chunks[0]!, item.speakerLabel, item.pack);
	}
	audio.ontimeupdate = () => {
		if (currentAudio !== audio || chunks.length === 0) return;
		const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
		if (dur <= 0) return;
		const idx = Math.min(chunks.length - 1, Math.floor((audio.currentTime / dur) * chunks.length));
		if (idx !== lastIdx) {
			lastIdx = idx;
			item.onCaption(chunks[idx]!, item.speakerLabel, item.pack);
		}
	};
	const finish = () => {
		if (currentAudio !== audio) return;
		currentAudio = null;
		currentKey = null;
		currentSpeakerLabel = null;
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
	audio.onended = finish;
	audio.onerror = finish;
	void audio.play().catch(finish);
}

function enqueueAudio(item: QueueItem, breakIn = false) {
	if (!item.audioBase64) return;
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
	]);
});

const EMPTY_PARAMS = {} as const;
const NO_READ = [] as const;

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

// --- Session Header Auto-Speak + Multi-Speaker Picker + Interrupt ---

function VoiceHeaderControls() {
	const hold = useHeld(EchoVoice, EMPTY_PARAMS, NO_READ);
	const voice = hold.kind === "ready" ? hold.held.plain : undefined;
	const action = useAction();
	const { autoSpeak, playingKey, playingSpeaker, queuedCount, selectedSpeaker } = useVoiceState();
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
			}
		})();
		return () => {
			alive = false;
		};
	}, [voice]);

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
					autoSpeakEnabled = !autoSpeakEnabled;
					if (!autoSpeakEnabled && playingKey) stopPlayback(true);
					notify();
				}}
			>
				{autoSpeak ? "🔊 Voice" : "🔇 Voice"}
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
			{playingKey ? (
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

// --- Answer Foot Speak Button (TTS + Multi-Speaker Queue) ---

function VoiceAnswerFoot(props: AnswerFootProps) {
	const { BuiltIn, answer, arrived } = props;
	const hold = useHeld(EchoVoice, EMPTY_PARAMS, NO_READ);
	const voice = hold.kind === "ready" ? hold.held.plain : undefined;
	const action = useAction();
	const captionAction = useAction();
	const { playingKey, autoSpeak, selectedSpeaker } = useVoiceState();
	const isPlaying = playingKey === answer.key;

	const speakNow = async (breakIn = false) => {
		if (isPlaying) {
			stopPlayback(true);
			return;
		}
		if (!voice) return;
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
		if (res.kind === "done" && res.value.audioBase64) {
			enqueueAudio(
				{
					key: answer.key,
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
					!voice
						? `Voice status: ${hold.kind}${hold.kind === "failed" ? ` (${hold.error})` : ""}`
						: isPlaying
							? "Stop playback"
							: "Speak answer (click to play/barge-in)"
				}
				onClick={() => void speakNow(true)}
			>
				{isPlaying ? "⏹" : !voice ? `🔊(${hold.kind})` : "🔊"}
			</Button>
		</div>
	);
}

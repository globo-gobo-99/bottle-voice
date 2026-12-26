// Streaming audio buffer, ElevenLabs `/stream/with-timestamps` NDJSON parser,
// and word/phrase closed-caption cue storage for Bottle-Voice.
import { type CaptionCue, stripCaptionTags } from "./speech.ts";

export type ElevenLabsAlignment = {
	readonly characters?: readonly string[];
	readonly character_start_times_seconds?: readonly number[];
	readonly character_end_times_seconds?: readonly number[];
};

type TimedWord = {
	readonly word: string;
	readonly startSec: number;
	readonly endSec: number;
};

/** Strips a leading ID3v2 tag when concatenating subsequent MP3 chunks into one continuous stream. */
export function stripLeadingId3v2(bytes: Uint8Array): Uint8Array {
	if (bytes.byteLength < 10) return bytes;
	if (bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return bytes;
	const b6 = bytes[6] ?? 0;
	const b7 = bytes[7] ?? 0;
	const b8 = bytes[8] ?? 0;
	const b9 = bytes[9] ?? 0;
	// Synchsafe 28-bit integer
	const tagSize = ((b6 & 0x7f) << 21) | ((b7 & 0x7f) << 14) | ((b8 & 0x7f) << 7) | (b9 & 0x7f);
	const hasFooter = ((bytes[5] ?? 0) & 0x10) !== 0;
	const totalHeader = 10 + tagSize + (hasFooter ? 10 : 0);
	return totalHeader < bytes.byteLength ? bytes.subarray(totalHeader) : new Uint8Array(0);
}

/**
 * Converts an ElevenLabs character-level `alignment` payload into clean phrase `CaptionCue`s,
 * stripping bracketed expressive `[audio tags]` while preserving exact word start/end seconds.
 */
export function parseElevenLabsAlignmentToCues(
	alignment: ElevenLabsAlignment | null | undefined,
	timeOffsetSec = 0,
	maxPhraseLen = 78,
): { cues: CaptionCue[]; endSec: number } {
	const chars = alignment?.characters ?? [];
	const starts = alignment?.character_start_times_seconds ?? [];
	const ends = alignment?.character_end_times_seconds ?? [];
	const count = Math.min(chars.length, starts.length, ends.length);
	if (count === 0) return { cues: [], endSec: timeOffsetSec };

	const words: TimedWord[] = [];
	let curWord = "";
	let wordStart = -1;
	let wordEnd = timeOffsetSec;
	let maxEnd = timeOffsetSec;
	let inBracketTag = false;
	let bracketBuf = "";
	let bracketStart = -1;

	const flushWord = () => {
		const trimmed = curWord.trim();
		if (trimmed && wordStart >= 0) {
			words.push({
				word: trimmed,
				startSec: Number(wordStart.toFixed(3)),
				endSec: Number(Math.max(wordStart + 0.01, wordEnd).toFixed(3)),
			});
		}
		curWord = "";
		wordStart = -1;
	};

	for (let i = 0; i < count; i++) {
		const ch = String(chars[i] ?? "");
		const s = timeOffsetSec + Math.max(0, Number(starts[i] ?? 0));
		const e = timeOffsetSec + Math.max(0, Number(ends[i] ?? s));
		if (e > maxEnd) maxEnd = e;

		if (inBracketTag) {
			bracketBuf += ch;
			if (ch === "]") {
				inBracketTag = false;
				// If it wasn't an expressive tag (e.g. `[1]`), keep it; otherwise drop the audio tag
				if (!/^\[[a-zA-Z][a-zA-Z0-9\s_-]{0,36}\]$/.test(bracketBuf)) {
					if (wordStart < 0) wordStart = bracketStart;
					curWord += bracketBuf;
					wordEnd = e;
				}
				bracketBuf = "";
				bracketStart = -1;
			}
			continue;
		}

		if (ch === "[") {
			inBracketTag = true;
			bracketBuf = "[";
			bracketStart = s;
			continue;
		}

		if (/\s/.test(ch)) {
			flushWord();
			continue;
		}

		if (wordStart < 0) wordStart = s;
		curWord += ch;
		wordEnd = e;
	}

	if (inBracketTag && bracketBuf) {
		if (wordStart < 0) wordStart = bracketStart >= 0 ? bracketStart : timeOffsetSec;
		curWord += bracketBuf;
	}
	flushWord();

	if (words.length === 0) return { cues: [], endSec: maxEnd };

	const cues: CaptionCue[] = [];
	let phraseWords: TimedWord[] = [];
	let phraseLen = 0;

	const flushPhrase = () => {
		if (phraseWords.length === 0) return;
		const rawText = phraseWords.map((w) => w.word).join(" ");
		const cleanText = stripCaptionTags(rawText);
		if (cleanText) {
			cues.push({
				startSec: phraseWords[0]!.startSec,
				endSec: phraseWords[phraseWords.length - 1]!.endSec,
				text: cleanText,
			});
		}
		phraseWords = [];
		phraseLen = 0;
	};

	for (const tw of words) {
		const nextLen = phraseLen === 0 ? tw.word.length : phraseLen + 1 + tw.word.length;
		if (nextLen > maxPhraseLen && phraseWords.length > 0) {
			flushPhrase();
		}
		phraseWords.push(tw);
		phraseLen = phraseLen === 0 ? tw.word.length : phraseLen + 1 + tw.word.length;
		if (phraseLen >= 24 && /[.!?]["')\]]?$/.test(tw.word)) {
			flushPhrase();
		}
	}
	flushPhrase();

	return { cues, endSec: maxEnd };
}

export class ClipStream {
	readonly mimeType: string;
	readonly createdAt: number;
	private readonly chunks: Uint8Array[] = [];
	private waiters = new Set<() => void>();
	private _totalBytes = 0;
	private _done = false;
	private _error: string | null = null;
	private readonly maxBytes: number;
	private _cues: CaptionCue[] = [];
	private _hasTimestampCues = false;

	constructor(mimeType = "audio/mpeg", maxBytes = 24 * 1024 * 1024, now = Date.now()) {
		this.mimeType = mimeType;
		this.maxBytes = maxBytes;
		this.createdAt = now;
	}

	get totalBytes(): number {
		return this._totalBytes;
	}

	get done(): boolean {
		return this._done;
	}

	get error(): string | null {
		return this._error;
	}

	get cues(): readonly CaptionCue[] {
		return this._cues;
	}

	get hasTimestampCues(): boolean {
		return this._hasTimestampCues;
	}

	/** Sets fallback estimated cues (overwritten automatically if real timestamp cues arrive). */
	setEstimatedCues(cues: readonly CaptionCue[]): void {
		if (this._hasTimestampCues) return;
		this._cues = [...cues];
	}

	/** Appends real word-synced timestamp cues from ElevenLabs `/stream/with-timestamps`. */
	appendTimestampCues(cues: readonly CaptionCue[]): void {
		if (cues.length === 0) return;
		if (!this._hasTimestampCues) {
			this._hasTimestampCues = true;
			this._cues = [];
		}
		this._cues.push(...cues);
	}

	push(chunk: Uint8Array): boolean {
		if (this._done || chunk.byteLength === 0) return false;
		if (this._totalBytes + chunk.byteLength > this.maxBytes) {
			this.finish("Audio clip exceeded maximum buffer size");
			return false;
		}
		this.chunks.push(chunk);
		this._totalBytes += chunk.byteLength;
		this.wakeAll();
		return true;
	}

	finish(error?: string): void {
		if (this._done) return;
		this._done = true;
		this._error = error ?? null;
		this.wakeAll();
	}

	private wakeAll(): void {
		const pending = [...this.waiters];
		this.waiters.clear();
		for (const fn of pending) fn();
	}

	private sliceFrom(offset: number, length: number): Uint8Array {
		const avail = this._totalBytes - offset;
		if (avail <= 0 || length <= 0) return new Uint8Array(0);
		const targetLen = Math.min(length, avail);
		const out = new Uint8Array(targetLen);
		let pos = 0;
		let written = 0;
		for (const chunk of this.chunks) {
			const chunkEnd = pos + chunk.byteLength;
			if (chunkEnd <= offset) {
				pos = chunkEnd;
				continue;
			}
			const startInChunk = Math.max(0, offset - pos);
			const take = Math.min(chunk.byteLength - startInChunk, targetLen - written);
			out.set(chunk.subarray(startInChunk, startInChunk + take), written);
			written += take;
			pos = chunkEnd;
			if (written >= targetLen) break;
		}
		return out;
	}

	private waitForUpdate(abortSignal?: AbortSignal): Promise<void> {
		if (abortSignal?.aborted) return Promise.resolve();
		return new Promise<void>((resolve) => {
			let settled = false;
			const onWake = () => {
				if (settled) return;
				settled = true;
				this.waiters.delete(onWake);
				abortSignal?.removeEventListener("abort", onWake);
				resolve();
			};
			this.waiters.add(onWake);
			abortSignal?.addEventListener("abort", onWake, { once: true });
		});
	}

	async read(offset: number, length: number, abortSignal?: AbortSignal): Promise<Uint8Array> {
		while (true) {
			if (abortSignal?.aborted) return new Uint8Array(0);
			if (offset < this._totalBytes) {
				return this.sliceFrom(offset, length);
			}
			if (this._done) {
				if (this._error) throw new Error(this._error);
				return new Uint8Array(0);
			}
			await this.waitForUpdate(abortSignal);
		}
	}
}

export function startUpstreamClipPump(
	res: Response,
	clip: ClipStream,
	onComplete?: () => void,
): void {
	const reader = res.body?.getReader();
	if (!reader) {
		void res
			.arrayBuffer()
			.then((ab) => {
				if (ab.byteLength > 0) clip.push(new Uint8Array(ab));
				clip.finish();
				onComplete?.();
			})
			.catch((err: unknown) => {
				clip.finish(err instanceof Error ? err.message : String(err));
			});
		return;
	}
	void (async () => {
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value && value.byteLength > 0) {
					if (!clip.push(value)) break;
				}
			}
			clip.finish();
			onComplete?.();
		} catch (err: unknown) {
			clip.finish(err instanceof Error ? err.message : String(err));
		} finally {
			try {
				reader.releaseLock();
			} catch {
				// Ignore reader lock cleanup errors
			}
		}
	})();
}

/**
 * Progressively reads a raw binary audio `Response` into `clip` without necessarily calling `clip.finish()`,
 * allowing multi-chunk stitched OpenAI/HTTP streams to concatenate into one seamless `ClipStream`.
 */
export async function pumpBinaryChunkToClip(
	res: Response,
	clip: ClipStream,
	options?: { stripLeadingId3?: boolean },
): Promise<number> {
	let pushed = 0;
	let first = Boolean(options?.stripLeadingId3);
	const reader = res.body?.getReader();
	if (!reader) {
		const ab = await res.arrayBuffer();
		let buf = new Uint8Array(ab);
		if (first && buf.byteLength > 0) buf = stripLeadingId3v2(buf);
		if (buf.byteLength > 0 && clip.push(buf)) pushed += buf.byteLength;
		return pushed;
	}
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value && value.byteLength > 0) {
				let buf: Uint8Array = value;
				if (first) {
					buf = stripLeadingId3v2(buf);
					first = false;
				}
				if (buf.byteLength > 0) {
					if (!clip.push(buf)) break;
					pushed += buf.byteLength;
				}
			}
		}
	} finally {
		try {
			reader.releaseLock();
		} catch {
			// Ignore lock release errors
		}
	}
	return pushed;
}

/**
 * Progressively pumps an ElevenLabs `/stream/with-timestamps` NDJSON response into `clip`,
 * pushing decoded MP3 frames as each JSON line arrives and appending aligned `CaptionCue`s.
 */
export async function pumpElevenLabsTimestampStream(
	res: Response,
	clip: ClipStream,
	options?: {
		timeOffsetSec?: number;
		stripLeadingId3?: boolean;
		finishOnEnd?: boolean;
	},
): Promise<{ endSec: number; bytesPushed: number }> {
	const baseOffset = options?.timeOffsetSec ?? 0;
	let maxEndSec = baseOffset;
	let lastLocalEnd = 0;
	let bytesPushed = 0;
	let needStripId3 = Boolean(options?.stripLeadingId3);
	const decoder = new TextDecoder();

	const handleLine = (line: string) => {
		const trimmed = line.trim();
		if (!trimmed) return;
		const payload = JSON.parse(trimmed) as {
			audio_base64?: string;
			alignment?: ElevenLabsAlignment | null;
			normalized_alignment?: ElevenLabsAlignment | null;
		};
		if (payload.audio_base64) {
			let mp3: Uint8Array = new Uint8Array(Buffer.from(payload.audio_base64, "base64"));
			if (needStripId3 && mp3.byteLength > 0) {
				mp3 = stripLeadingId3v2(mp3);
				needStripId3 = false;
			}
			if (mp3.byteLength > 0 && clip.push(mp3)) {
				bytesPushed += mp3.byteLength;
			}
		}
		const align = payload.alignment ?? payload.normalized_alignment;
		if (align && Array.isArray(align.characters) && align.characters.length > 0) {
			const firstStart = Number(align.character_start_times_seconds?.[0] ?? 0);
			// Handle both stream-monotonic timestamps and per-frame relative timestamps cleanly
			const effectiveOffset =
				lastLocalEnd > 0 && firstStart + 0.05 < lastLocalEnd ? baseOffset + lastLocalEnd : baseOffset;
			const parsed = parseElevenLabsAlignmentToCues(align, effectiveOffset);
			if (parsed.cues.length > 0) {
				clip.appendTimestampCues(parsed.cues);
			}
			if (parsed.endSec > maxEndSec) {
				maxEndSec = parsed.endSec;
			}
			lastLocalEnd = Math.max(lastLocalEnd, maxEndSec - baseOffset);
		}
	};

	const reader = res.body?.getReader();
	if (!reader) {
		const text = await res.text();
		for (const line of text.split("\n")) {
			handleLine(line);
		}
		if (options?.finishOnEnd) clip.finish();
		return { endSec: maxEndSec, bytesPushed };
	}

	let buffer = "";
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value && value.byteLength > 0) {
				buffer += decoder.decode(value, { stream: true });
				let nl = buffer.indexOf("\n");
				while (nl >= 0) {
					const line = buffer.slice(0, nl);
					buffer = buffer.slice(nl + 1);
					handleLine(line);
					nl = buffer.indexOf("\n");
				}
			}
		}
		buffer += decoder.decode();
		if (buffer.trim()) {
			for (const line of buffer.split("\n")) {
				handleLine(line);
			}
		}
		if (options?.finishOnEnd) clip.finish();
	} catch (err) {
		if (options?.finishOnEnd) {
			clip.finish(err instanceof Error ? err.message : String(err));
		}
		throw err;
	} finally {
		try {
			reader.releaseLock();
		} catch {
			// Ignore lock release errors
		}
	}
	return { endSec: maxEndSec, bytesPushed };
}

// Speech sanitizer, expressive audio-tag caption stripper, low-latency sentence chunker,
// and smooth ~15.5 chars/sec fallback cue estimator for Bottle-Voice.

export type SpeechChunk = {
	readonly text: string;
	readonly previousText?: string;
	readonly nextText?: string;
};

export type CaptionCue = {
	readonly startSec: number;
	readonly endSec: number;
	readonly text: string;
};

const FENCED_CODE_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const MD_IMAGE_RE = /!\[([^\]]*)\]\([^)]+\)/g;
const MD_LINK_RE = /\[([^\]]+)\]\([^)]+\)/g;
const WIKILINK_ALIASED_RE = /\[\[([^\]|]+)\|([^\]]+)\]\]/g;
const WIKILINK_PLAIN_RE = /\[\[([^\]]+)\]\]/g;
const BARE_URL_RE = /\b(?:https?|file):\/\/[^\s<>()[\]"'`]+/gi;
const LOCAL_PATH_RE = /(?:^|(?<=[\s("'`]))\/(?:home|Users|tmp|var|etc|opt|srv|usr|mnt)(?:\/[^\s,;)"'`<>[\]]+)+/g;
const INLINE_CODE_RE = /`([^`]+)`/g;
const HEADING_OR_QUOTE_RE = /^\s*(?:#{1,6}\s+|>\s*)/gm;
const LIST_BULLET_RE = /^\s*[-*+]\s+/gm;
const MD_PUNCT_RE = /[*_~#>]/g;
const AUDIO_TAG_RE = /\[[a-zA-Z][a-zA-Z0-9\s_-]{0,36}\]/g;

function stripUrlPreservingTrailingPunct(match: string): string {
	const trailing = match.match(/[.,!?;:]+$/)?.[0] ?? "";
	return trailing;
}

/**
 * Sanitizes Markdown prose for TTS synthesis while preserving expressive audio tags
 * such as `[laughs]`, `[sighs]`, and `[whispers]`.
 */
export function cleanForSpeech(markdown: string): string {
	if (!markdown) return "";
	let out = markdown
		.replace(HTML_COMMENT_RE, " ")
		.replace(FENCED_CODE_RE, " ")
		.replace(MD_IMAGE_RE, "$1")
		.replace(MD_LINK_RE, "$1")
		.replace(WIKILINK_ALIASED_RE, "$2")
		.replace(WIKILINK_PLAIN_RE, "$1")
		.replace(BARE_URL_RE, stripUrlPreservingTrailingPunct)
		.replace(INLINE_CODE_RE, "$1")
		.replace(LOCAL_PATH_RE, (m) => stripUrlPreservingTrailingPunct(m))
		.replace(HEADING_OR_QUOTE_RE, "")
		.replace(LIST_BULLET_RE, "")
		.replace(MD_PUNCT_RE, "");

	out = out
		.replace(/\s+([.,!?;:])/g, "$1")
		.replace(/\(\s*\)/g, "")
		.replace(/\s+/g, " ")
		.trim();
	return out;
}

/**
 * Removes bracketed expressive audio tags (`[laughs]`, `[sighs]`, `[whispers]`)
 * for clean closed-caption display while keeping normal words and punctuation intact.
 */
export function stripCaptionTags(text: string): string {
	if (!text) return "";
	return text
		.replace(AUDIO_TAG_RE, " ")
		.replace(/\s+([.,!?;:])/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
}

function findSplitIndex(text: string, maxLen: number): number {
	if (text.length <= maxLen) return text.length;
	const window = text.slice(0, maxLen + 1);
	const minSentencePos = Math.min(24, Math.floor(maxLen * 0.2));

	// 1. Prefer natural sentence boundaries (. ! ? followed by whitespace or closing quote)
	let bestSentence = -1;
	const sentenceRe = /[.!?]["')\]]?\s+/g;
	for (let m = sentenceRe.exec(window); m !== null; m = sentenceRe.exec(window)) {
		const endPos = m.index + m[0].trimEnd().length;
		if (endPos >= minSentencePos && endPos <= maxLen) {
			bestSentence = endPos;
		}
	}
	if (bestSentence > 0) return bestSentence;

	// 2. Fall back to clause boundaries (; : , — - followed by whitespace)
	let bestClause = -1;
	const clauseRe = /(?:[;:,]\s+|\s+[—–-]\s+)/g;
	for (let m = clauseRe.exec(window); m !== null; m = clauseRe.exec(window)) {
		const endPos = m.index + m[0].trimEnd().length;
		if (endPos >= minSentencePos && endPos <= maxLen) {
			bestClause = endPos;
		}
	}
	if (bestClause > 0) return bestClause;

	// 3. Fall back to last word boundary within maxLen
	const lastSpace = window.lastIndexOf(" ", maxLen);
	if (lastSpace > 0) return lastSpace;

	// 4. Hard cut for single unspaced token exceeding maxLen
	return maxLen;
}

/**
 * Low-latency prosody-preserving chunker:
 * - `<= 350` chars: 1 seamless clip (zero seams on short replies).
 * - `> 350` chars: short first chunk (`<= 180` chars) at a natural boundary for sub-second
 *   time-to-first-audio, followed by `<= 450`-char stitched chunks carrying `previousText` / `nextText`.
 */
export function chunkForLowLatency(rawText: string): SpeechChunk[] {
	const text = rawText.replace(/\s+/g, " ").trim();
	if (!text) return [];
	if (text.length <= 350) {
		return [{ text }];
	}

	const rawChunks: string[] = [];
	let remaining = text;
	let isFirst = true;

	while (remaining.length > 0) {
		const limit = isFirst ? 180 : 450;
		isFirst = false;
		if (remaining.length <= limit) {
			rawChunks.push(remaining);
			break;
		}
		const splitAt = findSplitIndex(remaining, limit);
		const head = remaining.slice(0, splitAt).trim();
		if (head) rawChunks.push(head);
		remaining = remaining.slice(splitAt).trim();
	}

	return rawChunks.map((chunkText, idx) => {
		const prev = idx > 0 ? rawChunks[idx - 1] : undefined;
		const next = idx + 1 < rawChunks.length ? rawChunks[idx + 1] : undefined;
		return {
			text: chunkText,
			...(prev ? { previousText: prev } : {}),
			...(next ? { nextText: next } : {}),
		};
	});
}

/** Splits Markdown/speech text into clean closed-caption phrase lines (`<= maxLen` chars). */
export function splitCaptionPhrases(markdownOrText: string, maxLen = 78): string[] {
	const clean = stripCaptionTags(cleanForSpeech(markdownOrText));
	if (!clean) return [];
	const words = clean.split(" ");
	const phrases: string[] = [];
	let cur = "";
	for (const w of words) {
		if (!w) continue;
		const next = cur ? `${cur} ${w}` : w;
		if (next.length > maxLen && cur) {
			phrases.push(cur);
			cur = w;
		} else {
			cur = next;
			if (cur.length >= 28 && /[.!?]["')\]]?$/.test(w)) {
				phrases.push(cur);
				cur = "";
			}
		}
	}
	if (cur) phrases.push(cur);
	return phrases;
}

/**
 * Builds smooth fallback `CaptionCue`s using a `~15.5 chars/sec` speech-rate estimate
 * (or an exact known `durationSec` when available).
 */
export function buildEstimatedCues(
	markdownOrText: string,
	charsPerSec = 15.5,
	knownDurationSec?: number,
): CaptionCue[] {
	const phrases = splitCaptionPhrases(markdownOrText);
	if (phrases.length === 0) return [];
	const totalChars = Math.max(
		1,
		phrases.reduce((acc, p) => acc + p.length, 0),
	);
	const rate = charsPerSec > 0 ? charsPerSec : 15.5;
	const totalSec =
		knownDurationSec !== undefined && Number.isFinite(knownDurationSec) && knownDurationSec > 0
			? knownDurationSec
			: Math.max(0.6, totalChars / rate);

	const cues: CaptionCue[] = [];
	let cursor = 0;
	for (let i = 0; i < phrases.length; i++) {
		const phrase = phrases[i]!;
		const span = i === phrases.length - 1 ? totalSec - cursor : (phrase.length / totalChars) * totalSec;
		const startSec = Number(cursor.toFixed(3));
		const endSec = Number(Math.max(startSec + 0.05, cursor + span).toFixed(3));
		cues.push({ startSec, endSec, text: phrase });
		cursor += span;
	}
	return cues;
}

/** Proportionally snaps estimated fallback cues to actual `audio.duration` once `durationchange` fires. */
export function scaleCuesToDuration(cues: readonly CaptionCue[], durationSec: number): CaptionCue[] {
	if (cues.length === 0 || !Number.isFinite(durationSec) || durationSec <= 0) {
		return [...cues];
	}
	const lastEnd = cues[cues.length - 1]?.endSec ?? 0;
	if (lastEnd <= 0) return [...cues];
	const ratio = durationSec / lastEnd;
	return cues.map((c, idx) => {
		const startSec = Number((c.startSec * ratio).toFixed(3));
		const rawEnd = idx === cues.length - 1 ? durationSec : c.endSec * ratio;
		const endSec = Number(Math.max(startSec + 0.02, rawEnd).toFixed(3));
		return { startSec, endSec, text: c.text };
	});
}

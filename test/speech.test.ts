import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	buildEstimatedCues,
	chunkForLowLatency,
	cleanForSpeech,
	scaleCuesToDuration,
	stripCaptionTags,
} from "../speech.ts";

describe("speech.ts", () => {
	describe("cleanForSpeech & stripCaptionTags", () => {
		it("strips fenced code blocks, URLs, local paths, and markdown noise while preserving [audio tags]", () => {
			const md = [
				"## Quick Update",
				"Hey there [laughs]! Check [the design spec](file:///home/user/docs/spec.md) and `ClipStream`.",
				"```ts",
				"const secret = 42;",
				"```",
				"Live preview at https://example.com/bottle/hud. Config lives in /home/user/.config/bottle/voices.json.",
				"[sighs] That was **super** clean!",
			].join("\n");

			const spoken = cleanForSpeech(md);
			assert.ok(!spoken.includes("const secret"), "fenced code block removed");
			assert.ok(!spoken.includes("```"), "backticks removed");
			assert.ok(!spoken.includes("file://"), "file:// URL removed");
			assert.ok(!spoken.includes("https://"), "https:// URL removed");
			assert.ok(!spoken.includes("/home/user"), "local /home/... path removed");
			assert.ok(!spoken.includes("**"), "markdown bold markers removed");
			assert.ok(spoken.includes("the design spec"), "markdown link label preserved");
			assert.ok(spoken.includes("ClipStream"), "inline code identifier unwrapped");
			assert.ok(spoken.includes("[laughs]"), "expressive [laughs] tag preserved for TTS");
			assert.ok(spoken.includes("[sighs]"), "expressive [sighs] tag preserved for TTS");

			const caption = stripCaptionTags(spoken);
			assert.ok(!caption.includes("[laughs]"), "[laughs] stripped from caption");
			assert.ok(!caption.includes("[sighs]"), "[sighs] stripped from caption");
			assert.ok(caption.includes("Hey there!"), "clean punctuation after tag removal");
		});
	});

	describe("chunkForLowLatency", () => {
		it("keeps replies <= 350 chars as 1 seamless clip with zero stitching seams", () => {
			const short =
				"Short spoken reply that fits comfortably under three hundred and fifty characters. Zero seams and natural prosody from start to finish.";
			assert.ok(short.length <= 350);
			const chunks = chunkForLowLatency(short);
			assert.equal(chunks.length, 1);
			assert.equal(chunks[0]?.text, short);
			assert.equal(chunks[0]?.previousText, undefined);
			assert.equal(chunks[0]?.nextText, undefined);
		});

		it("splits replies > 350 chars into a <= 180-char first sentence plus <= 450-char stitched chunks", () => {
			const s1 = "First sentence arrives fast so playback starts in under half a second.";
			const s2 =
				"Second sentence continues the explanation with enough detail to push the overall response well past the three hundred and fifty character threshold.";
			const s3 =
				"Third sentence adds architecture context about single-speaker audio leases, remote play routing across devices, and universal barge-in.";
			const s4 =
				"Fourth sentence wraps up the test case cleanly at a natural sentence boundary so prosody stays smooth across every stitched request.";
			const full = `${s1} ${s2} ${s3} ${s4}`;
			assert.ok(full.length > 350);

			const chunks = chunkForLowLatency(full);
			assert.ok(chunks.length >= 2);
			assert.ok(chunks[0]!.text.length <= 180, `first chunk length ${chunks[0]!.text.length} <= 180`);
			assert.ok(chunks[0]!.text.endsWith("."), "first chunk splits at natural sentence boundary");

			for (let i = 1; i < chunks.length; i++) {
				assert.ok(chunks[i]!.text.length <= 450, `chunk ${i} length <= 450`);
				assert.equal(chunks[i]!.previousText, chunks[i - 1]!.text);
			}
			for (let i = 0; i < chunks.length - 1; i++) {
				assert.equal(chunks[i]!.nextText, chunks[i + 1]!.text);
			}
			assert.equal(chunks[0]!.previousText, undefined);
			assert.equal(chunks[chunks.length - 1]!.nextText, undefined);
			assert.equal(chunks.map((c) => c.text).join(" "), full);
		});
	});

	describe("buildEstimatedCues & scaleCuesToDuration", () => {
		it("estimates cues at ~15.5 chars/sec and snaps proportionally when actual duration arrives", () => {
			const text =
				"First phrase for smooth fallback captions. Second phrase advances automatically during live streaming before total duration is known.";
			const estimated = buildEstimatedCues(text, 15.5);
			assert.ok(estimated.length >= 2);
			assert.equal(estimated[0]!.startSec, 0);
			const estEnd = estimated[estimated.length - 1]!.endSec;
			assert.ok(estEnd > 4 && estEnd < 15);

			const snapped = scaleCuesToDuration(estimated, 12.0);
			assert.equal(snapped[0]!.startSec, 0);
			assert.equal(snapped[snapped.length - 1]!.endSec, 12.0);
		});
	});
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	ClipStream,
	parseElevenLabsAlignmentToCues,
	pumpElevenLabsTimestampStream,
	startUpstreamClipPump,
	stripLeadingId3v2,
} from "../clip-stream.ts";

describe("ClipStream & /with-timestamps cue parsing", () => {
	it("wakes blocked readers immediately as chunks arrive before finish()", async () => {
		const clip = new ClipStream("audio/mpeg");
		const pending = clip.read(0, 1024);

		clip.push(new Uint8Array([1, 2, 3, 4]));
		const first = await pending;
		assert.deepEqual([...first], [1, 2, 3, 4]);
		assert.equal(clip.done, false);

		clip.finish();
		const eof = await clip.read(4, 1024);
		assert.equal(eof.byteLength, 0);
	});

	it("reads exact slices across chunk boundaries and supports offset replays", async () => {
		const clip = new ClipStream("audio/mpeg");
		clip.push(new Uint8Array([10, 11, 12]));
		clip.push(new Uint8Array([13, 14, 15, 16]));
		clip.push(new Uint8Array([17, 18]));
		clip.finish();

		const mid = await clip.read(2, 5);
		assert.deepEqual([...mid], [12, 13, 14, 15, 16]);

		const tail = await clip.read(7, 100);
		assert.deepEqual([...tail], [17, 18]);

		const replay = await clip.read(0, 4);
		assert.deepEqual([...replay], [10, 11, 12, 13]);
	});

	it("propagates upstream stream errors after buffered bytes are read", async () => {
		const clip = new ClipStream("audio/mpeg");
		clip.push(new Uint8Array([42]));
		clip.finish("upstream 502");

		const head = await clip.read(0, 10);
		assert.deepEqual([...head], [42]);

		await assert.rejects(() => clip.read(1, 10), /upstream 502/);
	});

	it("unblocks cleanly when abortSignal fires", async () => {
		const clip = new ClipStream("audio/mpeg");
		const ac = new AbortController();
		const pending = clip.read(0, 64, ac.signal);
		ac.abort();
		const out = await pending;
		assert.equal(out.byteLength, 0);
	});

	it("pumps a streaming Response progressively without buffering whole body first", async () => {
		let controller!: ReadableStreamDefaultController<Uint8Array>;
		const stream = new ReadableStream<Uint8Array>({
			start(c) {
				controller = c;
			},
		});
		const res = new Response(stream, { headers: { "content-type": "audio/mpeg" } });
		const clip = new ClipStream("audio/mpeg");
		let completed = false;
		startUpstreamClipPump(res, clip, () => {
			completed = true;
		});

		controller.enqueue(new Uint8Array([7, 8, 9]));
		const first = await clip.read(0, 16);
		assert.deepEqual([...first], [7, 8, 9]);
		assert.equal(completed, false);

		controller.enqueue(new Uint8Array([10, 11]));
		controller.close();
		const second = await clip.read(3, 16);
		assert.deepEqual([...second], [10, 11]);
		const eof = await clip.read(5, 16);
		assert.equal(eof.byteLength, 0);
		assert.equal(completed, true);
	});

	it("parses ElevenLabs character alignment into word-synced phrase cues while omitting [audio tags]", () => {
		const text = "[laughs] Live captions rock!";
		const chars = [...text];
		const starts = chars.map((_, i) => i * 0.04);
		const ends = chars.map((_, i) => (i + 1) * 0.04);

		const parsed = parseElevenLabsAlignmentToCues(
			{
				characters: chars,
				character_start_times_seconds: starts,
				character_end_times_seconds: ends,
			},
			1.5,
		);

		assert.equal(parsed.cues.length, 1);
		assert.equal(parsed.cues[0]?.text, "Live captions rock!");
		// `[laughs] ` is 9 chars (9 * 0.04 = 0.36s), plus 1.5s offset => 1.86s
		assert.equal(parsed.cues[0]?.startSec, 1.86);
		assert.equal(parsed.cues[0]?.endSec, Number((1.5 + chars.length * 0.04).toFixed(3)));
	});

	it("progressively pumps NDJSON /stream/with-timestamps lines into ClipStream bytes & cues", async () => {
		const encoder = new TextEncoder();
		let controller!: ReadableStreamDefaultController<Uint8Array>;
		const stream = new ReadableStream<Uint8Array>({
			start(c) {
				controller = c;
			},
		});
		const res = new Response(stream, { headers: { "content-type": "application/json" } });
		const clip = new ClipStream("audio/mpeg");

		const pumpPromise = pumpElevenLabsTimestampStream(res, clip, { finishOnEnd: true });

		const line1 = JSON.stringify({
			audio_base64: Buffer.from([0xaa, 0xbb]).toString("base64"),
			alignment: {
				characters: [..."Hello "],
				character_start_times_seconds: [0, 0.05, 0.1, 0.15, 0.2, 0.25],
				character_end_times_seconds: [0.05, 0.1, 0.15, 0.2, 0.25, 0.3],
			},
		});
		controller.enqueue(encoder.encode(`${line1}\n`));

		// Reader wakes immediately before stream closes!
		const firstAudio = await clip.read(0, 16);
		assert.deepEqual([...firstAudio], [0xaa, 0xbb]);
		assert.equal(clip.done, false);

		const line2 = JSON.stringify({
			audio_base64: Buffer.from([0xcc, 0xdd]).toString("base64"),
			alignment: {
				characters: [..."there!"],
				character_start_times_seconds: [0.3, 0.35, 0.4, 0.45, 0.5, 0.55],
				character_end_times_seconds: [0.35, 0.4, 0.45, 0.5, 0.55, 0.6],
			},
		});
		controller.enqueue(encoder.encode(`${line2}\n`));
		controller.close();

		const summary = await pumpPromise;
		const secondAudio = await clip.read(2, 16);
		assert.deepEqual([...secondAudio], [0xcc, 0xdd]);
		assert.equal(clip.done, true);
		assert.equal(summary.bytesPushed, 4);
		assert.equal(summary.endSec, 0.6);
		assert.equal(clip.hasTimestampCues, true);
		assert.deepEqual(
			clip.cues.map((c) => c.text),
			["Hello", "there!"],
		);
	});

	it("strips leading ID3v2 headers on stitched MP3 chunks", () => {
		// 10-byte ID3v2 header with size = 4 bytes, followed by MP3 sync 0xff 0xfb
		const buf = new Uint8Array([
			0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04,
			0xde, 0xad, 0xbe, 0xef,
			0xff, 0xfb, 0x90, 0x64,
		]);
		const stripped = stripLeadingId3v2(buf);
		assert.deepEqual([...stripped], [0xff, 0xfb, 0x90, 0x64]);
	});
});

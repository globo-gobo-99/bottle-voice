import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ClipStream, startUpstreamClipPump } from "../clip-stream.ts";

describe("ClipStream", () => {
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
});

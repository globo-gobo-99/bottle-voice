import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	defaultVoiceConfig,
	extractSecretFromText,
	parseGlossaryTerms,
	selectVoiceProvider,
	synthesizeToClipStream,
	transcribeAudio,
	type VoiceConfig,
} from "../providers.ts";

describe("providers.ts", () => {
	it("selects providers in priority order: bridgeUrl -> ElevenLabs -> OpenAI -> actionable error", () => {
		const base = defaultVoiceConfig();

		// Error when nothing configured
		assert.throws(
			() => selectVoiceProvider(base, {}),
			/no voice provider configured/,
		);

		// Priority 3: OpenAI
		const oa = selectVoiceProvider(base, { OPENAI_API_KEY: "test-oa-token" });
		assert.equal(oa.kind, "openai");
		assert.equal(oa.ttsModel, "gpt-4o-mini-tts");
		assert.equal(oa.sttModel, "gpt-4o-mini-transcribe");

		// Priority 2: ElevenLabs beats OpenAI
		const el = selectVoiceProvider(base, {
			ELEVENLABS_API_KEY: "test-el-token",
			OPENAI_API_KEY: "test-oa-token",
		});
		assert.equal(el.kind, "elevenlabs");
		assert.equal(el.ttsModel, "eleven_turbo_v2_5");

		// Priority 1: Explicit bridgeUrl beats ElevenLabs & OpenAI
		const br = selectVoiceProvider(
			{ ...base, bridgeUrl: "http://127.0.0.1:9443/" },
			{
				ELEVENLABS_API_KEY: "test-el-token",
				OPENAI_API_KEY: "test-oa-token",
			},
		);
		assert.equal(br.kind, "bridge");
		assert.equal(br.bridgeUrl, "http://127.0.0.1:9443");
	});

	it("parses glossary markdown files and passes Scribe v2 keyterms to ElevenLabs STT", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bottle-voice-test-"));
		try {
			const glossaryFile = join(dir, "glossary.md");
			writeFileSync(
				glossaryFile,
				[
					"---",
					"title: Custom Glossary",
					"---",
					"# Terms",
					"- `ClipStream` — progressive audio buffer",
					"- Pi Roam — plugin host",
					"* Scribe v2",
				].join("\n"),
				"utf8",
			);

			const parsed = parseGlossaryTerms(
				"---\ntitle: t\n---\n# H\n- `ClipStream` — note\n- Pi Roam\n",
			);
			assert.deepEqual(parsed, ["ClipStream", "Pi Roam"]);

			let capturedUrl = "";
			let capturedModel = "";
			let capturedTerms: string[] = [];
			const mockFetch: typeof fetch = async (input, init) => {
				capturedUrl = String(input);
				const form = init?.body as FormData;
				capturedModel = String(form.get("model_id") ?? "");
				capturedTerms = form.getAll("keyterms").map(String);
				return new Response(JSON.stringify({ text: "ClipStream works in Pi Roam" }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			};

			const cfg: VoiceConfig = {
				...defaultVoiceConfig(),
				elevenlabsApiKey: "test-el-token",
				keyterms: ["Bottle HUD"],
				glossaryPath: glossaryFile,
			};

			const res = await transcribeAudio({
				audioBytes: new Uint8Array([1, 2, 3, 4]),
				mimeType: "audio/webm",
				config: cfg,
				env: {},
				fetchImpl: mockFetch,
			});

			assert.equal(res.providerKind, "elevenlabs");
			assert.equal(capturedUrl, "https://api.elevenlabs.io/v1/speech-to-text");
			assert.equal(capturedModel, "scribe_v2");
			assert.deepEqual(capturedTerms, ["Bottle HUD", "ClipStream", "Pi Roam", "Scribe v2"]);
			assert.equal(res.text, "ClipStream works in Pi Roam");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("streams multi-chunk ElevenLabs /with-timestamps with previous_text/next_text stitching & offset cues", async () => {
		const calls: { url: string; body: Record<string, unknown> }[] = [];

		const makeNdjsonLine = (mp3Bytes: number[], word: string, start: number, step: number) => {
			const characters = [...word];
			const starts = characters.map((_, i) => Number((start + i * step).toFixed(3)));
			const ends = characters.map((_, i) => Number((start + (i + 1) * step).toFixed(3)));
			return JSON.stringify({
				audio_base64: Buffer.from(mp3Bytes).toString("base64"),
				alignment: {
					characters,
					character_start_times_seconds: starts,
					character_end_times_seconds: ends,
				},
			});
		};

		const mockFetch: typeof fetch = async (input, init) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			calls.push({ url: String(input), body });
			const idx = calls.length;
			const ndjson =
				idx === 1
					? `${makeNdjsonLine([0xff, 0xfb, 0x90, 0x01], "[laughs] Hello world.", 0, 0.05)}\n`
					: `${makeNdjsonLine([0xff, 0xfb, 0x90, 0x02], "Stitched second chunk.", 0, 0.05)}\n`;
			return new Response(ndjson, {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		};

		const longReply = [
			"[laughs] Hello world, this opening sentence starts playing right away.",
			"Now we continue with a detailed second sentence that pushes the reply well beyond three hundred and fifty characters so prosody stitching engages.",
			"Every chunk carries previous_text and next_text while streaming into one continuous MP3 ClipStream with monotonic word-synced cues.",
			"And here is a final sentence to comfortably clear the threshold.",
		].join(" ");
		assert.ok(longReply.length > 350);

		const cfg: VoiceConfig = {
			...defaultVoiceConfig(),
			elevenlabsApiKey: "test-el-token",
			ttsModel: "eleven_turbo_v2_5",
		};

		const { clip, providerKind } = await synthesizeToClipStream({
			rawText: longReply,
			profile: { id: "assistant", label: "Assistant", voiceId: "voice_abc123" },
			config: cfg,
			env: {},
			fetchImpl: mockFetch,
		});
		assert.equal(providerKind, "elevenlabs");

		const received: number[] = [];
		let offset = 0;
		while (true) {
			const slice = await clip.read(offset, 64);
			if (slice.byteLength === 0) break;
			received.push(...slice);
			offset += slice.byteLength;
		}

		assert.ok(calls.length >= 2, "multi-chunk reply issued stitched requests");
		assert.ok(
			calls[0]!.url.includes(
				"/v1/text-to-speech/voice_abc123/stream/with-timestamps?optimize_streaming_latency=3&output_format=mp3_44100_128",
			),
		);
		assert.equal(calls[0]!.body.model_id, "eleven_turbo_v2_5");
		assert.ok(String(calls[0]!.body.text).includes("[laughs]"), "[laughs] sent to ElevenLabs TTS");
		assert.ok(typeof calls[0]!.body.next_text === "string", "chunk 0 carries next_text");
		assert.equal(calls[1]!.body.previous_text, calls[0]!.body.text, "chunk 1 carries previous_text");

		assert.equal(clip.hasTimestampCues, true);
		assert.ok(clip.cues.length >= 2);
		assert.ok(!clip.cues[0]!.text.includes("[laughs]"), "[laughs] stripped from closed-caption cues");
		assert.ok(
			clip.cues[1]!.startSec >= clip.cues[0]!.endSec,
			"chunk 2 cues offset monotonically after chunk 1",
		);
		assert.ok(received.length >= 8);
	});

	it("supports standalone OpenAI TTS & STT when OPENAI_API_KEY is configured", async () => {
		const urls: string[] = [];
		let ttsInput = "";
		const mockFetch: typeof fetch = async (input, init) => {
			const url = String(input);
			urls.push(url);
			if (url.endsWith("/v1/audio/speech")) {
				const parsed = JSON.parse(String(init?.body ?? "{}")) as { input?: string };
				ttsInput = parsed.input ?? "";
				return new Response(new Uint8Array([11, 22, 33]), {
					status: 200,
					headers: { "content-type": "audio/mpeg" },
				});
			}
			return new Response(JSON.stringify({ text: "OpenAI transcription" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		};

		const env = { OPENAI_API_KEY: "test-oa-token" };
		const { clip, providerKind } = await synthesizeToClipStream({
			rawText: "[whispers] Quiet test line.",
			profile: { id: "default", label: "Default" },
			config: defaultVoiceConfig(),
			env,
			fetchImpl: mockFetch,
		});
		assert.equal(providerKind, "openai");
		const audio = await clip.read(0, 32);
		assert.deepEqual([...audio], [11, 22, 33]);
		assert.equal(ttsInput, "Quiet test line.", "audio tags stripped for OpenAI TTS");

		const stt = await transcribeAudio({
			audioBytes: new Uint8Array([9, 9]),
			mimeType: "audio/mp4",
			config: defaultVoiceConfig(),
			env,
			fetchImpl: mockFetch,
		});
		assert.equal(stt.providerKind, "openai");
		assert.equal(stt.text, "OpenAI transcription");
		assert.deepEqual(urls, [
			"https://api.openai.com/v1/audio/speech",
			"https://api.openai.com/v1/audio/transcriptions",
		]);
	});

	it("extracts tokens from TOML [tokens.<name>] sections, flat key=value files, and single-line key files", () => {
		const toml = [
			"[auth]",
			"allow_loopback = true",
			"",
			"[tokens.other-client]",
			'token = "wrong-token"',
			"enabled = true",
			"",
			"[tokens.voice-bridge]",
			'token = "bridge-test-placeholder"',
			"enabled = true",
		].join("\n");
		assert.equal(
			extractSecretFromText(toml, ["voice-bridge", "local-cli"]),
			"bridge-test-placeholder",
		);
		assert.equal(extractSecretFromText("[unmatched-section]\nfoo = 1", ["voice-bridge"]), null);
		assert.equal(extractSecretFromText("# comment\nraw-single-line-placeholder\n"), "raw-single-line-placeholder");
	});
});

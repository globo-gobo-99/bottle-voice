// Bottle-Voice worker facet: exposes `bottle__voice__speak` and `bottle__voice__interrupt` so parallel bots
// (e.g. Echo and Dex) can hit the Voice Bridge with distinct voices, `breakIn` barge-in, and synced BenchBuddy captions.
import { bool, contribute, defineFacet, nul, obj, opt, str, union } from "@earendil-works/pi-roam/v1";
import { chord, defineExtension, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { EchoVoiceBot } from "./contract.ts";
import { voicePlugin } from "./plugin.ts";

export default defineFacet((host) => {
	contribute(host, voicePlugin.id("worker-tools"), (part) => {
		const runtime = part.registry(WorkerRuntime);

		const speakTool = defineTool({
			name: "bottle__voice__speak",
			description:
				"Speak text out loud via the local Voice Bridge (`voice-bridge /v2/voice/speak`) using a configured speaker profile " +
				"(e.g. `echo` or `dex`), with optional `breakIn: true` barge-in interruption and live BenchBuddy caption sync.",
			parameters: obj({
				text: str({ max: 2000 }),
				speaker: opt(str({ max: 64 })),
				voiceId: opt(str({ max: 128 })),
				speakerLabel: opt(str({ max: 64 })),
				breakIn: opt(bool()),
				caption: opt(bool()),
			}),
			structuredOutputSchema: obj({
				ok: bool(),
				speaker: str(),
				speakerLabel: str(),
				audioUrl: union([str(), nul()]),
				pack: union([str(), nul()]),
			}),
			execute: async (args, _api, context) => {
				const session = runtime.value?.session;
				const result = await chord(
					async (ctx) =>
						(await ctx.get(EchoVoiceBot, {})).speak(
							{
								...args,
								...(session ? { session: String(session) } : {}),
							},
							ctx,
						),
					context,
				);
				return answered({
					ok: result.ok,
					speaker: result.speaker,
					speakerLabel: result.speakerLabel,
					audioUrl: result.audioUrl ?? null,
					pack: result.pack ?? null,
				});
			},
		});

		const interruptTool = defineTool({
			name: "bottle__voice__interrupt",
			description: "Clear or interrupt active BenchBuddy speech captions (barge-in helper).",
			parameters: obj({
				reason: opt(str({ max: 140 })),
			}),
			structuredOutputSchema: obj({ ok: bool() }),
			execute: async (args, _api, context) => {
				const session = runtime.value?.session;
				const result = await chord(
					async (ctx) =>
						(await ctx.get(EchoVoiceBot, {})).interrupt(
							{
								...args,
								...(session ? { session: String(session) } : {}),
							},
							ctx,
						),
					context,
				);
				return answered({ ok: result.ok });
			},
		});

		part.contribute(HarnessPlugins, [
			defineExtension({
				name: voicePlugin.id("voice-tools"),
				tools: [speakTool, interruptTool],
			}),
		]);
	});
});

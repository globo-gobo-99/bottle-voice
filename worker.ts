// Bottle-Voice worker facet:
// 1. Exposes `bottle__voice__speak` and `bottle__voice__interrupt` so session agents can synthesize
//    streaming speech directly onto the active single-speaker audio lease device with barge-in & captions.
// 2. Serves `VoiceSessionFeed` (server-only) so `/bottle/hud` Chat mode can render compact session transcripts.
import {
	allow,
	bool,
	constant,
	contribute,
	defineFacet,
	deny,
	type JsonValue,
	nul,
	obj,
	opt,
	type PiRoamPrincipal,
	str,
	union,
	until,
} from "@earendil-works/pi-roam/v1";
import { conversationId, INPUT_ENTRY } from "@earendil-works/pi-roam/v1/harness";
import { chord, defineExtension, type EntryRecord, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import {
	answered,
	defineTool,
	HarnessPlugins,
	SessionHarness,
	SessionSettings,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { BottleVoiceBot, VoiceSessionFeed } from "./contract.ts";
import { voicePlugin } from "./plugin.ts";

const NOT_SERVER = deny("bottle.voice: session feed is restricted to the server");

function extractText(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const b = block as Record<string, unknown>;
		if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
			parts.push(b.text.trim());
		}
	}
	return parts.join("\n").trim();
}

function projectHudEntry(entry: EntryRecord): JsonValue | null {
	const kind = String(entry.kind ?? "");
	const rawModel = entry.model as unknown;
	const model = (Array.isArray(rawModel) ? rawModel[0] : rawModel) as Record<string, unknown> | undefined;
	const ts = typeof entry.createdAt === "number" ? entry.createdAt : undefined;

	if (kind === INPUT_ENTRY || kind === "pi.user" || model?.role === "user") {
		const clean = extractText(model?.content)
			.replace(/^<sender\b[^>]*\/>\s*/i, "")
			.replace(/^\[(?:from|sender)[^\]]*\]\s*/i, "")
			.trim();
		if (!clean) return null;
		return {
			id: Number(entry.id),
			role: "user",
			text: clean,
			...(ts ? { ts } : {}),
		};
	}

	if (kind === "pi.assistant" || model?.role === "assistant") {
		const text = extractText(model?.content);
		if (!text) return null;
		return {
			id: Number(entry.id),
			role: "assistant",
			text,
			...(ts ? { ts } : {}),
		};
	}

	return null;
}

export default defineFacet((host) => {
	host.serve(
		VoiceSessionFeed,
		(_params, _principal, _admitted, self) => {
			const harness = self.registry(SessionHarness);
			const settings = self.registry(SessionSettings);
			self.retryOn(harness);
			return {
				ok: constant(true),
				history: async ({ limit }, ctx) => {
					const opened = (await until(harness, (v) => v !== undefined, ctx))!;
					const known = await until(settings, (v) => v !== undefined && v !== null && v.known, ctx);
					const key = known?.main ?? ("1" as typeof known.main);
					const id = conversationId(key);
					const conv = await opened.durable.conversation(id, ctx);
					if (!conv) return { conversation: String(key), entries: [] };
					const page = await conv.entries({}, Math.min(80, limit ?? 24), undefined, ctx);
					const rawEntries: { id: number; role: string; text: string; ts?: number }[] = [];
					for (const item of page.items) {
						const projected = projectHudEntry(item) as { id: number; role: string; text: string; ts?: number } | null;
						if (projected) rawEntries.push(projected);
					}
					// `conv.entries` returns newest-first; sort chronologically (oldest -> newest) for Chat feed & auto-speak
					rawEntries.sort((a, b) => a.id - b.id);
					return { conversation: String(key), entries: rawEntries as unknown as JsonValue[] };
				},
			};
		},
		{
			admit: (_params, principal: PiRoamPrincipal) =>
				constant(principal.kind === "server" ? allow({}) : NOT_SERVER),
		},
	);

	contribute(host, voicePlugin.id("worker-tools"), (part) => {
		const runtime = part.registry(WorkerRuntime);

		const speakTool = defineTool({
			name: "bottle__voice__speak",
			description:
				"Speak text out loud via Bottle-Voice onto the active single-speaker audio lease device using a configured " +
				"speaker profile, with optional `breakIn: true` barge-in interruption and word-synced Bottle-Buddy captions.",
			parameters: obj({
				text: str({ max: 4000 }),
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
				routedToDevice: union([str(), nul()]),
				pack: union([str(), nul()]),
			}),
			execute: async (args, _api, context) => {
				const session = runtime.value?.session;
				const result = await chord(
					async (ctx) =>
						(await ctx.get(BottleVoiceBot, {})).speak(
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
					audioUrl: result.streamUrl ?? result.audioUrl ?? null,
					routedToDevice: result.routedToDevice ?? null,
					pack: result.pack ?? null,
				});
			},
		});

		const interruptTool = defineTool({
			name: "bottle__voice__interrupt",
			description: "Interrupt active speech playback across open tabs/HUDs and clear Bottle-Buddy captions.",
			parameters: obj({
				reason: opt(str({ max: 140 })),
			}),
			structuredOutputSchema: obj({ ok: bool() }),
			execute: async (args, _api, context) => {
				const session = runtime.value?.session;
				const result = await chord(
					async (ctx) =>
						(await ctx.get(BottleVoiceBot, {})).interrupt(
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

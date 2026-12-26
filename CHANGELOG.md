# Changelog

## [0.2.0]

- **Standalone Multi-Provider TTS & STT (`providers.ts`):** Automatic backend selection in priority order: optional `bridgeUrl` override → Direct ElevenLabs (`/stream/with-timestamps` with `previous_text`/`next_text` prosody stitching + Scribe v2 STT with `keyterms`/`glossaryPath`) → Direct OpenAI (`gpt-4o-mini-tts` / `gpt-4o-mini-transcribe`).
- **Speech Sanitizer & Low-Latency Chunking (`speech.ts`):** Strips Markdown noise, URLs, code blocks, and local paths while keeping expressive `[audio tags]` for TTS and stripping them from captions; seamless single-clip replies `<= 350` chars and stitched `<= 180` + `<= 450` chunks for long replies.
- **Explicit Single-Speaker Audio Lease (`lease.ts`):** Server-managed 90s lease with zero passive focus/visibility stealing, synchronous iOS Safari gesture unlock, remote `🔊` play routing across devices, and universal `🎙️` barge-in.
- **Word-Synced Captions & Standalone Pocket HUD (`/bottle/hud`):** ElevenLabs alignment cue parsing (plus `~15.5 chars/sec` fallback snapping on `durationchange`) forwarded to `bottle.buddy` (`/bottle/emote`), `bottle__voice__speak` routed directly onto the active lease holder, and mobile-first responsive `Radio` | `Chat` HUD at `/bottle/hud` (`302` redirect from `/bottle/voice`).

## [0.1.0]

- Initial streaming `ClipStream` HTTP TTS proxy, Title Bar controls, `AnswerFoot` playback, and composer STT dictation.

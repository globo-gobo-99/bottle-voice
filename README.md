# Bottle-Voice

Standalone, low-latency STT dictation, progressive streaming TTS, explicit single-speaker audio lease, word-synced **Bottle-Buddy** closed captions, and a bookmarkable **`/bottle/hud`** Pocket HUD for **Pi Roam**.

## Highlights

- **Zero External Daemon Required:** Auto-selects voice backend in priority order:
  1. **Optional `bridgeUrl` override** (`BOTTLE_VOICE_URL` or `voices.json.bridgeUrl`)
  2. **Direct ElevenLabs** (`ELEVENLABS_API_KEY` or `elevenlabsApiKey` / `elevenlabsApiKeyPath`): streams `/stream/with-timestamps` (`eleven_turbo_v2_5` default, `eleven_v4` / `eleven_v3` configurable) with `previous_text` / `next_text` prosody stitching, plus Scribe v2 STT with optional `keyterms` / `glossaryPath`
  3. **Direct OpenAI** (`OPENAI_API_KEY` or `openaiApiKey` / `openaiApiKeyPath`): `gpt-4o-mini-tts` and `gpt-4o-mini-transcribe`
- **Explicit Single-Speaker Audio Lease:** Only one active speaker tab/device plays audio at a time (90s heartbeat TTL, `pagehide` release, **zero** passive focus/visibility stealing).
- **Remote `🔊` Routing & Universal Barge-In:** Clicking `🔊` on a message in Pi Roam on one device (e.g. tablet/laptop) while your phone holds the active lease routes playback directly to your phone headphones; tapping `🎙️` on *any* device interrupts active playback immediately.
- **Two Clean UI Surfaces:**
  - **Pi Roam Chrome:** Title Bar lease indicator / 1-tap `Claim here`, `🔇 / 🔊 Auto`, speaker picker, `⚡ Stop`, `↗ HUD`, composer `🎙️`, and per-answer `🔊`.
  - **Pocket HUD (`/bottle/hud`):** Mobile-first responsive **`Radio`** (thumb PTT + live captions + audio deck) and **`Chat`** (session feed + deck + composer) web app (`GET /bottle/voice` redirects `302` to `/bottle/hud`), auto-discovering optional `bottle.buddy` live sprite stage and reserving an optional drawer slot for `bottle.vibe`.
- **Agent Tools:** `bottle__voice__speak` and `bottle__voice__interrupt` stream directly through `ClipStream` onto the active lease device.

## Configuration (`~/.config/bottle/voices.json`)

Zero API keys, hostnames, or voice IDs are hardcoded in the plugin. Configure via environment variables (`ELEVENLABS_API_KEY`, `OPENAI_API_KEY`) and/or `~/.config/bottle/voices.json`:

```json
{
  "ttsModel": "eleven_turbo_v2_5",
  "elevenlabsApiKeyPath": "~/.config/bottle/elevenlabs.key",
  "glossaryPath": "~/.config/bottle/stt-glossary.md",
  "defaultSpeaker": "assistant",
  "autoSpeak": false,
  "speakers": {
    "assistant": {
      "label": "Assistant",
      "voiceId": "<your-elevenlabs-voice-id>",
      "pack": "volt"
    }
  }
}
```

## Install

> **Prerequisites (bare Linux VMs):** `pi-roam plugin install git:...` requires system `git` and `npm` on `PATH` (e.g. `sudo apt-get install -y git npm` on Debian/Ubuntu).

```bash
pi-roam plugin install git:github.com/globo-gobo-99/bottle-voice --yes
pi-roam plugin on bottle.voice
```

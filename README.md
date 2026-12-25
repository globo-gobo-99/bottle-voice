# Bottle-Voice

Multi-speaker STT dictation, ElevenLabs/HTTP TTS playback, instant barge-in interruption, and synced **Bottle-Buddy** captions for **Pi Roam**.

## Features

- **Browser UI:** Composer mic (`🎙️`) with instant barge-in interrupt, per-answer speak (`🔊`), session-header auto-speak toggle, and speaker persona selector (`🗣️`).
- **Bot/Agent Tools:** Exposes `bottle__voice__speak({ text, speaker?, breakIn?, caption? })` and `bottle__voice__interrupt({ reason? })` so parallel bots can speak in distinct voices and interrupt cleanly.
- **100% Shareable:** Zero hardcoded hostnames, tokens, or voice IDs in the repo. Configure speakers and bridge URL in `~/.config/bottle/voices.json` (or `BOTTLE_VOICE_URL` / `BOTTLE_VOICE_TOKEN`).

## Install

> **Prerequisites (bare Linux VMs):** `pi-roam plugin install git:...` requires system `git` and `npm` on `PATH` (e.g. `sudo apt-get install -y git npm` on Debian/Ubuntu), since Pi Roam bundles `node` without `npm`.

```bash
pi-roam plugin install git:github.com/globo-gobo-99/bottle-voice --yes
pi-roam plugin on bottle.voice
```

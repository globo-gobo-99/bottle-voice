# Browser & iOS Safari Audio Quirks (`bottle.voice`)

Every non-obvious audio/browser workaround in `bottle.voice` is documented here so nobody accidentally "cleans up" a load-bearing fix — and so future platform changes can cleanly retire or toggle them.

---

## 1. Synchronous Silent-WAV Gesture Unlock (`web.tsx`, `hud.ts`)
- **Symptom:** Clicking `🔊` awaits a 1–2 s TTS API call before calling `audio.play()`. iOS Safari expires the user tap gesture across `await` and rejects `play()` with `NotAllowedError`.
- **Fix:** Maintain a single reusable `HTMLAudioElement` (`playsInline = true`) and synchronously play a 44-byte silent WAV data URI inside the click handler *before* any `await`. Subsequent `src` swaps and `play()` calls on that same element succeed without re-prompting.
- **Applies to:** iOS / iPadOS Safari.

## 2. Keep `navigator.audioSession.type = "play-and-record"` (`hud.ts`)
- **Symptom:** After TTS playback finishes on iPhone + AirPods, flipping `navigator.audioSession.type` back to `"playback"` and then back to `"play-and-record"` on the next Talk tap causes iOS Safari to wedge the Bluetooth HFP mic transition — `MediaRecorder` emits a valid MP4 container containing silence (`No speech detected`).
- **Fix:** Set `navigator.audioSession.type = "play-and-record"` on first recording and **leave it there** for the lifetime of the HUD tab instead of toggling back to `"playback"` in `rec.onstop`.
- **Applies to:** iOS 17+ Safari + Bluetooth headsets (AirPods).

## 3. `MediaRecorder.start(250)` Timeslice & Track Stop Order (`hud.ts`)
- **Symptom:** On iOS Safari (`audio/mp4`), calling `rec.start()` with no timeslice (or stopping `MediaStreamTrack`s before building the final `Blob`) can drop audio frames on short utterances.
- **Fix:** Pass a `250 ms` timeslice (`rec.start(250)`), prefer `audio/mp4` when supported on Safari, build the `Blob` first in `rec.onstop`, and stop stream tracks afterward.

## 4. `pagehide` 15-Second Lease Grace Window (`lease.ts`, `hud.ts`)
- **Symptom:** `window.pagehide` fires on normal page reloads (`Cmd+R` / Safari refresh), so sending an immediate `release` beacon wipes the active audio lease right before the reloaded page re-bootstraps.
- **Fix:** `pagehide` sends `action: "grace"` (shortening the active lease TTL to `15 s` instead of deleting it). Reloaded pages immediately re-heartbeat back to the full `90 s` TTL using their persisted `clientId`, while genuinely closed tabs still release cleanly within 15 s.

## 5. Pi Roam SPA Auth (`localStorage["pi.sign-in"]`, `server.ts`, `hud.ts`)
- **Symptom:** Pi Roam authenticates browser sessions via `localStorage["pi.sign-in"]` (`Authorization: Bearer` + WS subprotocol `pi.token.<tok>`), not cookies — so gating top-level `GET /bottle/hud` HTML navigation rejects already-signed-in browsers before JS can run.
- **Fix:** `GET /bottle/hud` serves a zero-data static HTML shell; all `/bottle/voice/api/*` and `/bottle/voice/ws` routes strictly require either a valid Pi Roam sign-in token, an HMAC-signed `bottle_hud_token` cookie, or `Authorization: Bearer <hudToken>`.

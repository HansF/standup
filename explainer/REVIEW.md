# Review — Standup Stick explainer (NL), 2026-12-10

## What it is
- **Interactive demo**: `public/demo/index.html` (served at `/standup/demo/` once deployed). Three live copies of the real app
  (Hans on a laptop, Maya and Sam on phones) in one page, syncing through BroadcastChannel with Nostr off. A Dutch narrated tour
  (8 chapters, ~1:37) drives them with a visible cursor; the viewer can pause, jump to any chapter or click around freely.
- **Video**: this HyperFrames project. A 1920×1080 frame capture of that tour (`assets/footage/tour.mp4`) with chapter
  punch-ins, the ElevenLabs voice placed at the times the demo played it, and soft clicks on the logged click times. 1:48.

## Checked
- `hyperframes check`: lint, runtime, layout, motion, contrast, craft, audio all clean.
- Snapshots at 1, 12, 20, 35, 46, 58, 63.5, 70, 80, 88, 95, 104 s: each push-in frames the element the voice names.
- Headless full run of the demo: all 8 chapters complete, 3 peers online, vote parks the topic, pop-out shows live queue.
- Dutch narration transcribed back with whisper: words as written (whisper writes "Standup Stick"/"Nostr" phonetically; it
  heard "AES 250" in line 7 — listen once to confirm "tweehonderdzesenvijftig").

## Not checked / known
- Sound was measured, not heard. No music bed: no music source here (no HeyGen sign-in, no local MusicGen).
- The pop-out mini window in the demo joins as an extra peer, so a second "Hans" chip shows while it is open.
- The demo keeps Hans's peer identity across the overnight reload. The real app gives a new identity after a browser
  restart, and `pickNextQueuedTopic` (src/lib/standupStore.ts) matches online authors by client id only, so **Start
  stand-up skips a topic whose author reopened the browser** (the card still says "ready", which matches by name).
  Fix in the app: let start/pass also accept an online author by name, as `isSpeakerOnline` already does.
- The tour turns Nostr on in chapter 7, so viewers briefly connect to the public relays with a random demo room.
- The demo and video show the app's UI in English; narration, captions and callouts are Dutch.

## BANNED (kept out)
Dark void with floating UI, fake redrawn screens, three cards in a row, docked logo, "Zero servers" / "no tracking" claims.

## Update — scene 4 reworded
"Alleen wie spreekt, kan de stok doorgeven…" removed (Hans: everyone can pass via the topic cards). New line: "Klaar met je
onderwerp? Geef de stok door, of tik op een kaartje om te kiezen wie volgt." Callout now "Geef door met één tik". Demo
re-timed and re-recorded; `build.py` now times camera moves per chapter. Check clean; render −15.8 LUFS, no clipping.
Note: the app's own hint "Only Maya can pass the talking stick" is still visible, small, in the footage.

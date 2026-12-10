# Standup Stick — explainer script (tightened)

Source: Antigravity draft `explainer_script.md` (2026-12-10). Same seven scenes, same order; voiceover cut from ~265 to ~215 words so
it fits ~1:40 at natural TTS pace (the draft's Scene 6 put ~75 words into 18 s).

## Fixes against the code

| Draft said | Code says | Now |
| --- | --- | --- |
| "Zero servers" (CTA, callout) | Public Nostr relays carry the encrypted updates; GitHub Pages hosts the app | "No accounts. No backend." |
| "no tracking" | The page loads Google Fonts from fonts.googleapis.com | dropped |
| "never reaches the host" | True: the `#` fragment is never sent in HTTP requests | "never reaches the web server" |
| Pop-out "always-on-top" | Only via Document Picture-in-Picture (Chrome, Edge); other browsers get a normal popup window | callout adds "in Chrome & Edge" |
| "Connect peer … over your local network" | True (`iceServers: []`), but peers swap an invite code by hand | "swap a code and connect directly" |
| Demo topics differ between scene 2 and the notes | — | one set everywhere (below) |
| "Only the speaker can pass the stick" | Hans, 2026-12-10: everyone can pass via the topic cards | dropped |
| "Meet Standup Stick" | — | kept after the pain line |

Verified true as written: wrap-up vote threshold ≥50 % of online peers, min 2
(`getMoveOnThreshold`), 5-minute pace (`RUNNING_LONG_SECONDS = 300`), local cache (localStorage + IndexedDB, last room remembered),
AES-GCM with a 256-bit key derived from the room code, Copy recap, mobile bottom bar.

## Demo data (fun edition)
Room `#3zq2-cya5-m7cm` · team Hans (you), Maya, Sam.
- **Friday deploy: brave or reckless?** — Hans, typed at 3:15 PM the day before. The carrier topic: it travels through the whole film.
- **Coffee machine returns 418: I'm a teapot** — Maya
- **The rubber duck wants a promotion** — Sam
- **Who named the database final_final_v3?** — Sam (runs long, gets voted to wrap up → parked)
- **Office plant needs a code owner** — Maya (already covered, so the Done list isn't empty)

## Voiceover

1. **Hook** — Morning stand-ups shouldn't need another login, another workspace, or a moderator. Meet Standup Stick: a calm stand-up board that starts with one private link.
2. **The afternoon thought** — Think of something at three in the afternoon? Drop it in and close your browser. Your room and topics wait on your device overnight, and sync the moment your teammates join.
3. **The stick** — Once everyone's in, anyone can start the stand-up. Whoever holds the talking stick has the floor, with a gentle five-minute pace bar.
4. **Handoff** — Done with your topic? Pass the stick, or tap a card to pick who's next. If a topic runs long, the team can vote to wrap it up and park it for later.
5. **Pop-out & phone** — Sharing your screen? Pop out a small window that floats over your other apps: who's speaking, what's next, what's done. On a phone, every control sits under your thumb.
6. **Recap** — When you're done, copy a clean recap for Teams or Slack in one click: what's covered, what's parked, and what's still waiting.
7. **Privacy** — There are no accounts and no backend. The room code lives after the hash in the link, so it never reaches the web server. Every update is encrypted with AES-256 before it touches a public Nostr relay. Or switch Nostr off, swap a code, and connect directly on your local network.
8. **Close** — One link. Equal voices. No accounts. Run your next stand-up with Standup Stick.

## On-screen callouts
1. No accounts · No setup · One private link
2. Saved on your device · Syncs when the team joins
3–4. Pass with one tap · Anyone can vote to wrap up
5. Pop-out HUD (Chrome & Edge) · Thumb-friendly phone bar
7. No backend · AES-256-GCM end to end · Nostr-free LAN mode
8. hansf.github.io/standup

---

# Nederlandse versie (gebruikt voor de demo en de video)

## Demo-onderwerpen
- **Vrijdag deployen: moedig of roekeloos?** — Hans, om 15:15 de dag ervoor
- **Koffiemachine geeft 418: ik ben een theepot** — Maya
- **De badeend wil promotie** — Sam
- **Wie noemde de database final_final_v3?** — Sam (loopt uit, wordt weggestemd → geparkeerd)
- **De kamerplant zoekt een code owner** — Maya

## Voice-over (NL)
1. **Haak** — Een ochtendstand-up zou geen extra login, geen extra werkruimte en geen gespreksleider moeten vragen. Maak kennis met Standup Stick: een rustig stand-upbord dat begint met één privélink.
2. **Een ingeving om drie uur** — Schiet je om drie uur 's middags iets te binnen? Zet het erin en sluit je browser. Je kamer en je onderwerpen wachten op je eigen toestel, en synchroniseren zodra je collega's aansluiten.
3. **De spreekstok** — Is iedereen er? Dan kan iedereen de stand-up starten. Wie de spreekstok heeft, heeft het woord, met een rustige tempobalk van vijf minuten.
4. **Doorgeven** — Klaar met je onderwerp? Geef de stok door, of tik op een kaartje om te kiezen wie volgt. Loopt een onderwerp uit? Dan stemt het team om af te ronden, en het wordt geparkeerd voor later.
5. **Pop-out en smartphone** — Deel je je scherm? Open een klein venster dat boven je andere apps zweeft: wie spreekt, wat volgt en wat klaar is. Op je smartphone zit elke knop onder je duim.
6. **Samenvatting** — Klaar? Kopieer met één klik een samenvatting voor Teams of Slack: wat besproken is, wat geparkeerd staat en wat nog wacht.
7. **Privacy** — Geen accounts en geen backend. De kamercode staat achter het hekje in de link, dus de webserver krijgt hem nooit te zien. Elke wijziging wordt met AES-256 versleuteld voor ze een publieke Nostr-relay raakt. Of zet Nostr uit, wissel een code uit en verbind rechtstreeks via je lokale netwerk.
8. **Slot** — Eén link. Gelijke stemmen. Geen accounts. Start je volgende stand-up met Standup Stick.

## Teksten in beeld (NL)
1. Geen accounts · Geen installatie · Eén privélink
2. Bewaard op je toestel · Synchroniseert zodra het team er is
3–4. Geef door met één tik · Iedereen kan stemmen om af te ronden
5. Pop-outvenster (Chrome & Edge) · Knoppen onder je duim
6. Eén klik · Klaar om te plakken in Teams of Slack
7. Geen backend · AES-256-GCM end-to-end · LAN-modus zonder Nostr
8. hansf.github.io/standup

# Chord Changes

A "one-minute changes" practice timer for guitar. Pick two chords as tablature, press **Start**, and switch between them for 60 seconds (after a 5-second get-ready countdown). The app listens to your microphone, counts the chord changes it hears, and saves each result so you can track your progress per chord pair.

## Running it

Live version: https://343n.github.io/guitar-chord-change-app/

To run locally (no build step or dependencies), either:

- Open `index.html` directly in Chrome, Edge or Firefox, or
- Serve the folder locally, e.g. `npx serve .` or `python -m http.server 8000`, then open the printed `http://localhost` URL.

Allow microphone access when the browser asks.

## Using it

1. **Chords**: edit each chord in the tab editor (one fret per string, `x` = muted), pick a saved chord, or type shorthand like `x32010` (low E → high e; use separators for frets ≥ 10, e.g. `x-10-12-12-12-10`). Standard tuning is assumed.
2. **Test mic** (optional): strum a few times and check that each strum produces one orange marker on the live graph and one flash of the screen (tinted with the detected chord's colour; can be turned off in *Detection settings*). Adjust **Sensitivity** in *Detection settings* if strums are missed or noise is counted.
3. **Start**: you get a 5s countdown (beeps on 3-2-1-go), then 60s of listening. The count updates live and each detected strum appears on the timeline.
4. When time is up the result is saved automatically. Use **−1 / +1** if the count was off.

### Chord library

The **Chord library** button (top right) lists your saved chords. It starts empty; a chord is added when you add it in the library, name it on a chord card, or finish a session with it. Each row shows the diagram, notes, and the chord's **best score**: the most changes in a single session that used it, with whichever chord it was paired with. Sort by best score or name, or filter by name or tab.

Names belong to the fingering, so renaming a chord (in the library or on a chord card) updates it everywhere it appears, including past sessions in the history. Press **1** or **2** on a row to load that chord into the slot, or pick it from the **Saved chord** dropdown on a card. **×** deletes a chord from the library; sessions that used it stay in the history, and adding the same fingering again brings its best score back.

### Counting modes

- **Every strum** (default): strum once per chord. Every strum after the first counts as a change. This is the most reliable mode.
- **Chord matching**: each strum is compared against the notes of your two chords, and a change is counted only when the heard chord switches. You can strum more than once per chord, but it can misjudge chords that share most of their notes.

## How detection works

`js/detector.js` polls the mic's spectrum about every 10ms and measures *spectral flux*: how much energy suddenly appears across the spectrum. A strum lights up almost every frequency at once, while a ringing chord or background noise changes slowly. A strum is registered when the flux crosses an adaptive threshold (recent median plus a noise-floor margin), at least the *minimum gap* after the previous strum.

Percussive hits like knocking the body or slapping the strings to mute them also cause a spike, so each candidate is checked ~200ms later. A strum keeps ringing. A tap dies away more than 15 dB from its peak, and a mute leaves the guitar quieter than it was before the hit. A tap while a chord is still ringing passes both of those, so a strum must also add lasting energy: the spectrum ~150ms after the attack is compared with the one just before it, and a strum makes the strings louder or adds new notes, while after a tap the old chord simply carries on. Sounds that fade more than 10 dB (like a tap and its room echo) need to add clearly more energy to count. Rejected sounds are shown as grey dashed markers on the graph and aren't counted. You can turn this off with *Ignore taps and string mutes* in the detection settings.

For chord matching, a higher-resolution spectrum taken ~160ms after the strum is folded into 12 pitch classes and compared with the pitch classes in your tab.

Results are stored in the browser's `localStorage` (per browser, per origin), so the live site and a local copy keep separate data.

- **Export JSON** saves a full backup: every session, your chord names, the current chord pair and detection settings.
- **Import JSON** merges a backup into the current browser, which is also how you move data between devices or from a local copy to the live site. Existing sessions are kept, and sessions already present are skipped. Chord names from the file replace yours for the same fingering, and the file's chord pair and detection settings replace the current ones. You'll see a summary to confirm before anything changes.
- **Export CSV** gives a spreadsheet-friendly list of sessions (it can't be imported back).

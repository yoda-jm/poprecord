# 02 — Audio and time

## One clock

The app runs one `AudioContext` at the project's sample rate. Project frame `f` plays at context
time `t0 + (f − f0) / rate`, where playback started at `t0` from frame `f0`. Every lane (ref,
validated version, live comp, main mix) is an `AudioBufferSourceNode` started at that time, so all
lanes are sample-aligned.

## Recording and latency

The recorder `AudioWorklet` stamps each 128-frame block with `currentFrame`. A sample captured at
context frame `F` was sung against project frame `f0 + F − t0·rate − roundTrip`, where `roundTrip`
is the time from the output buffer to the speaker/headphones plus from the microphone to the input
buffer. It is measured once per microphone (Settings): 8 chirps played through the outputs are
recorded by the microphone and located by cross-correlation (median of the accepted ones; spread
shown). Without a measurement the browser's hints are used (often wrong) and the singer is told.
A manual adjustment (ms) is added on top. Bluetooth headphones are discouraged (large, variable).

Takes keep the whole captured audio including the pre-roll (handles for cross-fades); the comp
uses the punched range only. The microphone is opened without echo cancellation, noise
suppression or automatic gain.

## Punch-in

- No selection: from the playhead to the end (or until Stop).
- Selection (drag on the ruler or any lane): playback starts `prerollS` (default 2 s; at least one
  bar when count-in clicks are on and the song has a tempo) before the selection, recording runs to
  0.6 s after it; the new take replaces the comp in the selection.
- The track being recorded is muted in the monitor mix while recording.

## Comping

- A click on a take lane takes that take for the whole section under the click (between two markers,
  within the take's extent); without markers, for the comp segment under the click.
- A drag on a take lane takes exactly the dragged range.
- Right-click (or long press) on my comp lane lists the takes covering the section, the one in use
  ticked; on a take: this section / the selection / its whole length, nudge, download, delete.

## Menus and downloads

Right-click or long press opens a menu for the place clicked (ruler and overview: playhead, select or
loop the section; guides and mix: mute, solo, download; tracks and takes: see Comping, downloads,
import, validate). Menus are drawn over the page and kept inside the window (`ui/Menu.tsx`). The
"⤓ Télécharger" dialog lists the stems zip, each guide, the mixes, the validated voices and, for my
tracks, the comp as heard (rendered in the browser) and the takes + guides zip.

## Starting note and count-in

Before a recording the voice's first note at or after the punch point is played on a grand piano
(`meta.pistes[].notes`, onsets as `[frame, midi]`; samples in `public/piano`, a synthetic note when
one cannot be loaded), in silence, then the song pre-rolls with the
count-in: one bar of clicks at the **local tempo**. With a beat map (`meta.beats`, songs that change
tempo) the tempo is the beat interval at the punch point, extrapolated before the first beat; with
`bpm`/`beatFrame` a regular grid. The clicks lead to the first beat at or after the punch point. A
large overlay shows the note, then 1-2-3-4, then "● REC". Both are switchable (transport).
End of playback and loop wraps are watched on the audio clock (not a wall-clock timer).

## Listening effects

Per lane: high-pass, low shelf, mid peak, high shelf, compressor, reverb send; master: 3-band EQ,
glue compressor, limiter, reverb return, output (`audio/fx.ts`). Voices default to a gentle voice
preset, guides to flat. Each voice also gets an automatic listening level (its sung parts brought
to about -20 dBFS). None of this touches the audio files: takes, exports and validated versions
stay raw. Every path crosses the same number of compressor nodes (fixed look-ahead), including
the latency-measurement chirps, so alignment holds.

### Effects switch and lag detection

"✨ Effets" (per device) turns every listening effect off: the effect nodes leave the audio graph
(nothing is computed); a DelayNode equal to the compressors' look-ahead (measured once offline,
6 ms in Chromium) takes their place, so lanes, cues and the latency measurement keep the same
timing. Muted lanes are not played at all. While playing, the audio clock is compared with the wall
clock over 4 s windows: below 96 % (audio thread overloaded) — or a choppy display for two windows
in a row — the effects are switched off once, with a message (never during a recording).

## Level checks

During a take the input peak is watched ("⚠ sature" in the transport). After it, the punched range
is analysed: runs of samples at full scale (clipping) or a very soft take (peak < -24 dBFS or sung
level < -42 dBFS) give advice that does not assume a gain knob (distance to the microphone, the
system's input volume). Every take shows a "⚠ sature" / "⚠ faible" badge when relevant.

## Comping

Segments are non-overlapping; touching segments cross-fade over `fadeMs` (default 20 ms) centred on
the boundary (equal power); free edges get a 6 ms fade inside the segment. Click on a take = this
take for the comp segment under the click (or fills the gap); drag on a take = this take for the
dragged range (clipped to the take). The comp is rendered in the browser and played as one lane;
validating uploads that render.

## Import alignment

An imported file is decoded (resampled to the project rate), mixed to mono and compared with the
current comp: cross-correlation of the loudness envelopes (10 ms, then 1 ms around the peak), within
±20 s. Confident matches (peak/second peak > 1.15, normalised score > 0.3) set the take's start;
otherwise the file is placed at the song's start and the singer is told to check by ear. Tested on a
pitch-shifted take: 2–4 ms error.

## People in the lanes

Other singers' tracks are grouped by person (sorted by name), each group under a header: fold it to
one line (remembered per song on this device: `poprecord.fold.<project>`), mute all of that
person's tracks, or right-click for "Replier tout le monde sauf moi" / "Tout déplier". Folding only
hides lanes; the audio plays as set.

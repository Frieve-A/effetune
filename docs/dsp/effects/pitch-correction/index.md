---
layout: dsp
title: "Pitch Correction — EffeTune DSP"
description: "Corrects the pitch of individual notes toward a selected scale."
lang: en
permalink: /dsp/effects/pitch-correction/
---
# Pitch Correction

Semantic type: `PitchCorrection` · Category: modulation

Corrects the pitch of individual notes toward a selected scale.

## Contract

- Seeded: **no**
- Catalog sample rates: **44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000 Hz**
- Assets: **none**
- Catalog-declared latency: **sampleRateDependent**; depends on sampleRate

| Semantic name | Python constructor keyword | Type / count | Default | Unit | Range or values |
|---|---|---:|---|---|---|
| `amount` | `amount` | number / 1 | `100` | % | 0 … 100 |
| `speed` | `speed` | number / 1 | `250` | ms | 0 … 500 |
| `scale` | `scale` | string / 1 | `"Chromatic"` | Not declared in catalog | `Chromatic`, `Auto`, `Ionian`, `Dorian`, `Phrygian`, `Lydian`, `Mixolydian`, `Aeolian`, `Locrian`, `Harmonic Minor`, `Melodic Minor (Ascending)` |
| `key` | `key` | string / 1 | `"C"` | Not declared in catalog | `C`, `C#`, `D`, `D#`, `E`, `F`, `F#`, `G`, `G#`, `A`, `A#`, `B` |
| `reference` | `reference` | number / 1 | `440` | Hz | 400 … 480 |
| `maxVoices` | `max_voices` | integer / 1 | `8` | Not declared in catalog | 1 … 32 |
| `maxWarps` | `max_warps` | integer / 1 | `2` | Not declared in catalog | 0 … 7 |

### Processing rate, channels, and latency

Latency is 11,264 samples at 44.1 or 48 kHz, 22,654 at 88.2 or 96 kHz,
45,434 at 176.4 or 192 kHz, and 90,994 at 352.8 or 384 kHz. Other processing rates raise a `ValidationError`.

Use the default `channel="all"` for mono or stereo audio. On a multichannel bus,
select a stereo pair with `channel="stereo"` for the first pair or a pair
selector such as `"34"` for channels 3 and 4. The other channels are delayed by
the same number of samples to keep them aligned. Selecting a single channel on
a stereo or wider bus, or `"all"` on a bus wider than stereo, raises a
`ValidationError`.

When an EffeTune app preset routes Pitch Correction to **All** or a single
channel, import retains the channel and parameter settings and sets `enabled: false`
to preserve the app's bypass behavior. **Stereo** and stereo-pair entries keep
their enabled state.

The app's default **Stereo** routing becomes `channel: "stereo"` in the imported
Chain entry. For a mono Graph, change the entry to `channel: "all"` before
converting the Chain to a Graph.

Chain streams accept [scheduled updates](/dsp/concepts/streaming-and-events/) to
`amount`, `speed`, `scale`, `key`, and `reference`. With [Graph v1](/dsp/reference/graph-v1/#apis), open a new
Graph stream with the updated settings.

At higher rates, the same frequency range is shifted as at the base rate.
The delayed original signal preserves frequencies above that range.

To recover the full output from a finite input, send zeros after the final frame
for the total processing latency and align the output by that latency.

## EffeTune app documentation

> The following section is reproduced from the English EffeTune app documentation. It describes the app UI, so it can mention controls, meters, and displays that the library does not provide, and its parameter names and values can differ from the API through transforms or value maps. Only the parameters in the Contract table above, plus the telemetry described in [Compatibility](/dsp/reference/compatibility/#analyzers-and-telemetry), are part of the library API; the Contract is authoritative. Some parameters take effect only when a related setting enables them.

## Pitch Correction

Pitch Correction brings musical notes in a recording closer to the pitches of a selected scale in equal temperament. It adjusts each detected note separately, even in chords and ensembles, while leaving unpitched sounds such as percussion and consonants largely intact. Use it to correct out-of-tune singing or instruments, or to reduce expressive pitch variation for a deliberately synthetic sound.

### Listening Guide

- **Natural** (default, **Speed** 250 ms, **Chromatic**) corrects the center pitch of notes while preserving most vibrato and expressive slides. Start with this preset for everyday listening and lower **Amount** if the result sounds overly corrected.
- **Fast Tune** (**Speed** 5 ms, **Chromatic**) makes sustained notes steadier. Try it for a more synthesizer-like sound in orchestral recordings or to reduce pitch fluctuations in fretless or upright bass recordings. Increase **Speed** to retain more natural slides.
- **Hard Tune** (**Speed** 0 ms, **Auto**) produces the stepped, electronic-sounding pitch changes associated with strongly corrected vocals. Set **Scale** and **Key** to match the music if the automatic estimate is incorrect.

### Parameters

- **Amount** (0–100%, default 100%) sets the strength of the correction. At 0% the pitch is unchanged. At 100% the full calculated correction is applied.
- **Speed** (0–500 ms, default 250 ms) controls how quickly the correction follows pitch changes. Lower values flatten vibrato and slides. At 0 ms the correction follows pitch changes immediately, making transitions between notes sound stepped. Higher values preserve more of the original pitch movement while correcting the center of sustained notes.
- **Scale** chooses the allowed target notes. **Chromatic** (default) allows all 12 notes in each octave. **Auto** uses the detected major or minor scale, with chromatic correction while the key is unknown. For manual selection, choose **Ionian** (major), **Dorian**, **Phrygian**, **Lydian**, **Mixolydian**, **Aeolian** (natural minor), **Locrian**, **Harmonic Minor**, or **Melodic Minor (Ascending)**.
- **Key** sets the tonic from **C** to **B**, including the sharps. This control is disabled with **Chromatic** or **Auto**.
- **Reference** (400–480 Hz, 0.1 Hz steps, default 440 Hz) sets the frequency of A4. For a recording originally tuned to A = 442 Hz, change this to 442 Hz to retain that tuning.
- **Max Voices** (1–32, default 8) limits how many pitches can be corrected at once. For dense chords, try 12 or 16.
- **Max Warps** (0–7, default 2) limits how many of those pitches can receive extra correction that follows rapid changes such as vibrato. At 0, all pitches use standard correction. Raise this if several voices wobble at once. Higher limits can increase CPU use. If playback breaks up, lower either limit.

All three system presets set **Amount** to 100% and retain your selected **Key** and **Reference**.

### Status

**Latency** below the controls shows the delay added by the effect in milliseconds. With **Auto**, **Key** shows the estimated key, such as **C Major** or **A Minor**. A dash indicates that the key is still unknown. If the estimate is incorrect, choose the scale and key manually.

### Compatibility and Limits

- When several singers or instruments play the same note, the effect adjusts their combined pitch. Beating between performers can remain. Closely spaced harmonics, particularly those less than about 8 Hz apart, may be corrected together according to the stronger note, and overlapping harmonics can produce imperfect correction or audible traces of the original pitch.
- The beginnings of notes may be incompletely corrected while their pitches are being detected. Incorrectly detected pitches can move toward the wrong scale note, and reverb tails can retain some of the original pitch.
- At very low **Speed**, slides between notes become more stepped along with the reduction in vibrato. When many pitches fluctuate at once, the less prominent ones may retain pitch variation even with **Speed** set to 0 ms.
- The supported fundamental pitch range is A0 to C8 (approximately 27.5 Hz to 4.19 kHz at standard tuning). Harmonics above approximately 12.8 kHz retain their original pitch.
- Use a processing rate of 44.1, 48, 88.2, 96, 176.4, 192, 352.8, or 384 kHz. For **Channel**, choose **Stereo** for mono output or the first stereo pair, or select another available stereo pair. If the effect is unavailable, the audio passes through unchanged and the reason appears below the controls.
- Pitch Correction adds about a quarter of a second of fixed delay. Audio file export ends at the input file's length, so add silence at the end of the input file equal to at least the total effect latency to retain the ending.

[Back to all effects](/dsp/effects/)

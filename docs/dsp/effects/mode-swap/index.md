---
layout: dsp
title: "Mode Swap — EffeTune DSP"
description: "Converts major to the selected minor scale or minor to major while keeping the tonic."
lang: en
permalink: /dsp/effects/mode-swap/
---
# Mode Swap

Semantic type: `ModeSwap` · Category: modulation

Converts major to the selected minor scale or minor to major while keeping the tonic.

## Contract

- Seeded: **no**
- Catalog sample rates: **44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000 Hz**
- Assets: **none**
- Catalog-declared latency: **sampleRateDependent**; depends on sampleRate

| Semantic name | Python constructor keyword | Type / count | Default | Unit | Range or values |
|---|---|---:|---|---|---|
| `inputMode` | `input_mode` | string / 1 | `"Auto"` | Not declared in catalog | `Auto`, `Major`, `Minor` |
| `key` | `key` | string / 1 | `"C"` | Not declared in catalog | `C`, `C#`, `D`, `D#`, `E`, `F`, `F#`, `G`, `G#`, `A`, `A#`, `B` |
| `minorScale` | `minor_scale` | string / 1 | `"Natural"` | Not declared in catalog | `Natural`, `Harmonic`, `Melodic` |

### Processing rate, channels, and latency

Latency is 11,264 samples at 44.1 or 48 kHz, 22,654 at 88.2 or 96 kHz,
45,434 at 176.4 or 192 kHz, and 90,994 at 352.8 or 384 kHz. Other processing rates raise a `ValidationError`.

Use the default `channel="all"` for mono or stereo audio. On a multichannel bus,
select a stereo pair with `channel="stereo"` for the first pair or a pair
selector such as `"34"` for channels 3 and 4. The other channels are delayed by
the same number of samples to keep them aligned. Selecting a single channel on
a stereo or wider bus, or `"all"` on a bus wider than stereo, raises a
`ValidationError`.

When an EffeTune app preset routes Mode Swap to **All** or a single
channel, import retains the channel and parameter settings and sets `enabled: false`
to preserve the app's bypass behavior. **Stereo** and stereo-pair entries keep
their enabled state.

The app's default **Stereo** routing becomes `channel: "stereo"` in the imported
Chain entry. For a mono Graph, change the entry to `channel: "all"` before
converting the Chain to a Graph.

Chain streams accept [scheduled updates](/dsp/concepts/streaming-and-events/) to
`key`, `inputMode`, and `minorScale`. With [Graph v1](/dsp/reference/graph-v1/#apis), open a new
Graph stream with the updated settings.

`minorScale` applies when the input is major, whether selected with `inputMode`
or detected in `Auto`.

At higher rates, the same frequency range is shifted as at the base rate.
The delayed original signal preserves frequencies above that range.

To recover the full output from a finite input, send zeros after the final frame
for the total processing latency and align the output by that latency.

## EffeTune app documentation

> The following section is reproduced from the English EffeTune app documentation. It describes the app UI, so it can mention controls, meters, and displays that the library does not provide, and its parameter names and values can differ from the API through transforms or value maps. Only the parameters in the Contract table above, plus the telemetry described in [Compatibility](/dsp/reference/compatibility/#analyzers-and-telemetry), are part of the library API; the Contract is authoritative. Some parameters take effect only when a related setting enables them.

## Mode Swap

Mode Swap lets you hear a major-key recording in natural, harmonic, or melodic minor, or hear a minor-key recording in major. It keeps the same home note and shifts selected pitches by a semitone while preserving the rhythm.

### Listening Guide

- Try a clear melody in C major. Set **Input Mode** to **Major** and **Key** to **C**, then switch **Minor Scale** while listening to the same passage. Use the table below to listen for what happens to E, A, and B.
- With **Melodic**, listen to a phrase like G–A–B–A–G. The intended result is G–A–B–A♭–G. The first A is approached from below and stays A. The second is approached from above and becomes A♭.
- For a passage in C minor, select **Minor** and set **Key** to **C**. E♭, A♭, and B♭ are raised to E, A, and B where present. Any A or B already in the recording keeps its pitch.
- If you don't know the key, start with **Auto** and a passage that stays in one key. The estimate takes time to settle and can lag behind key changes. If the effect shifts the wrong notes, try setting the input mode and key manually.

### Parameters

- **Input Mode** selects the mode of the recording. **Auto** (default) estimates the input key and mode. The audio keeps its original pitches while the key is undetermined. **Major** converts to the selected minor scale, and **Minor** converts to major.
- **Key** sets the recording's home note from **C** to **B** and is available in **Major** and **Minor**.
- **Minor Scale** selects the output scale for major input, including when **Auto** detects a major key. With **Input Mode** set to **Minor**, the control is disabled and retains its selection.

| **Minor Scale** | Notes lowered by a semitone | What you hear for E, A, and B in C major |
|---|---|---|
| **Natural** (default) | Third, sixth, and seventh | E♭, A♭, B♭ |
| **Harmonic** | Third and sixth | E♭, A♭, B |
| **Melodic** | Third always. Sixth and seventh when approached from above. | E♭, A, B ascending. E♭, A♭, B♭ descending. |

The status line below the controls shows the delay added by the effect (**Latency**) in milliseconds. In **Auto**, it also shows the detected key before conversion, such as **C Major** or **A Minor**. A dash means the key is still unknown.

### Compatibility and Limits

- In dense recordings, some of an original pitch may remain audible alongside the shifted note. Dense accompaniment or repeated notes can make direction harder to estimate in **Melodic**. Try **Natural** or **Harmonic** for a fixed scale.
- Use a processing rate of 44.1, 48, 88.2, 96, 176.4, 192, 352.8, or 384 kHz. For **Channel**, select **Stereo** for mono or the first stereo pair, or choose an available pair such as **3+4**. If the effect is unavailable, the message below its controls explains why and the audio passes through unchanged.
- The effect adds about a quarter of a second of delay. Audio file export ends at the input file's length. To keep the ending, add silence to the end of the input file before exporting. Allow at least the total delay of the effects in use.

[Back to all effects](/dsp/effects/)

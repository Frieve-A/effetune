---
layout: dsp
title: "Harmonic EQ — EffeTune DSP"
description: "Adjusts the estimated fundamental and harmonic components of the input by harmonic order."
lang: en
permalink: /dsp/effects/harmonic-eq/
---
# Harmonic EQ

Semantic type: `HarmonicEQ` · Category: eq

Adjusts the estimated fundamental and harmonic components of the input by harmonic order.

## Contract

- Seeded: **no**
- Catalog sample rates: **44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000 Hz**
- Assets: **none**
- Catalog-declared latency: **sampleRateDependent**; depends on sampleRate

| Semantic name | Python constructor keyword | Type / count | Default | Unit | Range or values |
|---|---|---:|---|---|---|
| `harmonicGain` | `harmonic_gain` | number / 16 | `[0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]` | dB | -18 … 18 |

### Processing rate, channels, and latency

Latency is 4,800 samples at 44.1 or 48 kHz, 9,726 at 88.2 or 96 kHz,
19,578 at 176.4 or 192 kHz, and 39,282 at 352.8 or 384 kHz. Other processing rates raise a `ValidationError`.

Use the default `channel="all"` for mono or stereo audio. On a multichannel bus,
select a stereo pair with `channel="stereo"` for the first pair or a pair
selector such as `"34"` for channels 3 and 4. The other channels are delayed by
the same number of samples to keep them aligned. Selecting a single channel on
a stereo or wider bus, or `"all"` on a bus wider than stereo, raises a
`ValidationError`.

When an EffeTune app preset routes Harmonic EQ to **All** or a single
channel, import retains the channel and gain settings and sets `enabled: false`
to preserve the app's bypass behavior. **Stereo** and stereo-pair entries keep
their enabled state.

The app's default **Stereo** routing becomes `channel: "stereo"` in the imported
Chain entry. For a mono Graph, change the entry to `channel: "all"` before
converting the Chain to a Graph.

Chain streams accept [scheduled updates](/dsp/concepts/streaming-and-events/) to
`harmonicGain`. With [Graph v1](/dsp/reference/graph-v1/#apis), open a new
Graph stream with the updated settings.

The 16 entries of `harmonicGain` are in order from H1 (the fundamental) through
H16. Each value is a gain in dB. The same estimated gain changes apply to both
channels of a stereo pair. The effect uses one complete gain setting per
analysis window and blends overlapping windows, so updates take effect smoothly.
All-zero gains preserve the delayed input after existing correction tails have
cleared. At high sample rates, frequencies above the analysis bandwidth remain
in the delayed original signal.

To recover the full output from a finite input, send zeros after the final frame
for the total processing latency and align the output by that latency.

## EffeTune app documentation

> The following section is reproduced from the English EffeTune app documentation. It describes the app UI, so it can mention controls, meters, and displays that the library does not provide, and its parameter names and values can differ from the API through transforms or value maps. Only the parameters in the Contract table above, plus the telemetry described in [Compatibility](/dsp/reference/compatibility/#analyzers-and-telemetry), are part of the library API; the Contract is authoritative. Some parameters take effect only when a related setting enables them.

## Harmonic EQ

Harmonic EQ adjusts the balance of the fundamental and harmonics already present in music. For example, the second harmonic is at twice the fundamental frequency, and the third is at three times that frequency. The effect estimates harmonic orders from the spectrum as the pitch changes, so you can adjust the character of voices and instruments across different notes with the same settings. The same settings apply to simultaneous notes and to both channels of a stereo pair.

When several notes share a frequency or the recording contains noise, reverberation, or complex spectra, the estimated harmonic orders may be ambiguous. Some components may change less than requested, or components you did not intend to change may be affected.

### Sound Enhancement Guide

- Raise H2 to +2 dB and listen to a voice or an acoustic instrument to hear the effect of more second-harmonic content. Compare with the default settings.
- Try reducing H8 through H16 to -2 dB for a gentler balance of higher harmonics. Change a few orders at a time and listen with different music.
- Large gain changes can also magnify unintended changes to other components. Start with small adjustments and increase the amounts gradually.
- Strong boosts can substantially increase signal peaks. Reduce the level before the effect to leave plenty of headroom, then check the output peak level to avoid clipping.

### Parameters

- **H1 Fundamental (dB)** - Adjusts the estimated fundamental of each note, from -18 to +18 dB. Increase it to emphasize the fundamental or decrease it to reduce the fundamental relative to the higher harmonics.
- **H2 (dB)–H16 (dB)** - Adjusts each harmonic at 2 to 16 times the fundamental frequency, from -18 to +18 dB. Positive values emphasize that harmonic, negative values reduce it, and 0 dB requests no adjustment to that order.
- **Reset All to 0 dB** - Returns all sixteen gains to 0 dB.

The effect works at processing sample rates of 44.1, 48, 88.2, 96, 176.4, 192, 352.8, and 384 kHz. Choose Stereo for mono or stereo audio, or a stereo pair for multichannel audio. The effect requires WASM on the web and with Standard playback, and also supports native DSP. It is bypassed when the processing conditions are unavailable.

With the effect enabled, latency is about 100 ms at 48 kHz and 109 ms at 44.1 kHz, including when all gains are 0 dB. File processing normally ends at the original input length. To preserve the ending, add silence to the input equal to at least the total latency of your effect chain.

[Back to all effects](/dsp/effects/)

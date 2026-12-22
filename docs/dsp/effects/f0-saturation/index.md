---
layout: dsp
title: "F0 Saturation — EffeTune DSP"
description: "Saturates separately estimated notes to reduce intermodulation distortion between them."
lang: en
permalink: /dsp/effects/f0-saturation/
---
# F0 Saturation

Semantic type: `F0Saturation` · Category: saturation

Saturates separately estimated notes to reduce intermodulation distortion between them.

## Contract

- Seeded: **no**
- Catalog sample rates: **44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000 Hz**
- Assets: **none**
- Catalog-declared latency: **sampleRateDependent**; depends on sampleRate

| Semantic name | Python constructor keyword | Type / count | Default | Unit | Range or values |
|---|---|---:|---|---|---|
| `drive` | `drive` | number / 1 | `2` | x | 1 … 64 |
| `bias` | `bias` | number / 1 | `0` | Not declared in catalog | -0.3 … 0.3 |
| `mix` | `mix` | number / 1 | `50` | % | 0 … 100 |

### Processing rate, channels, and latency

Latency is 9,925 samples at 44.1 kHz, 10,526 at 48 kHz, 19,976 at 88.2 kHz,
21,178 at 96 kHz, 40,078 at 176.4 kHz, 42,482 at 192 kHz, 80,282 at 352.8 kHz,
and 85,090 at 384 kHz. Other processing rates raise a `ValidationError`.

Use the default `channel="all"` for mono or stereo audio. On a multichannel bus,
select a stereo pair with `channel="stereo"` for the first pair or a pair
selector such as `"34"` for channels 3 and 4. The other channels are delayed by
the same number of samples to keep them aligned. Selecting a single channel on
a stereo or wider bus, or `"all"` on a bus wider than stereo, raises a
`ValidationError`.

When an EffeTune app preset routes F0 Saturation to **All** or a single
channel, import retains the channel and parameter settings and sets `enabled: false`
to preserve the app's bypass behavior. **Stereo** and stereo-pair entries keep
their enabled state.

The app's default **Stereo** routing becomes `channel: "stereo"` in the imported
Chain entry. For a mono Graph, change the entry to `channel: "all"` before
converting the Chain to a Graph.

Chain streams accept [scheduled updates](/dsp/concepts/streaming-and-events/) to
`drive`, `bias`, and `mix`. With [Graph v1](/dsp/reference/graph-v1/#apis), open a new
Graph stream with the updated settings.

The `drive`, `bias`, and `mix` settings are applied to the corresponding input time.
A steady `mix` of zero preserves the delayed original signal. Frequencies above
the analysis bandwidth at high sample rates remain in the original signal.

To recover the full output from a finite input, send zeros after the final frame
for the total processing latency and align the output by that latency.

## EffeTune app documentation

> The following section is reproduced from the English EffeTune app documentation. It describes the app UI, so it can mention controls, meters, and displays that the library does not provide, and its parameter names and values can differ from the API through transforms or value maps. Only the parameters in the Contract table above, plus the telemetry described in [Compatibility](/dsp/reference/compatibility/#analyzers-and-telemetry), are part of the library API; the Contract is authoritative. Some parameters take effect only when a related setting enables them.

## F0 Saturation

F0 Saturation estimates individual pitched sounds in the recording and applies soft saturation to each estimated sound separately. When the sounds can be separated, this reduces the extra tones (intermodulation distortion) that ordinary saturation creates between simultaneous notes. The rest of the original recording remains present. Separation becomes less reliable with dense arrangements, notes of the same pitch, and shared harmonics. Distortion already present in the recording remains.

### Listening Enhancement Guide

- Try sustained guitar, piano or synthesizer chords with **Drive** at 2.0x and **Mix** at 50%. Increase Drive gradually towards 64.0x or Mix towards 100% for stronger distortion.
- Start with **Bias** at 0.0 for symmetrical saturation. Try 0.1 or -0.1 for a different harmonic character. At high Drive, a large positive or negative Bias can make quiet notes much quieter.
- The amount of distortion depends on the input level. At Bias 0.0, quiet notes receive less saturation than loud notes. Saturation compresses peaks and can change the perceived loudness. Compare at similar output levels.
- Output peaks can increase. If peaks approach clipping, try reducing the input by 6 dB with a Volume effect placed before F0 Saturation, then adjust Drive and Mix again.

### Parameters

- **Drive** (1.0–64.0x, default 2.0x) - Controls the saturation applied to each estimated sound. Higher values compress loud portions more strongly and create stronger harmonics. Above 4.0x, level compensation limits the decrease in loudness caused by stronger saturation.
- **Bias** (-0.3 to 0.3, default 0.0) - Adjusts the symmetry of the saturation curve. At zero the curve is symmetric. Moving away from zero creates even-order harmonics as well. Positive values make the negative side of the waveform more prominent, and negative values make the positive side more prominent.
- **Mix** (0–100%, default 50%) - Controls how much of the saturation difference is added. 0% gives the delayed original; 100% gives the full saturation of each estimated sound.

[Back to all effects](/dsp/effects/)

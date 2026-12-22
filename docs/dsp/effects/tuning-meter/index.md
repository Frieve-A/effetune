---
layout: dsp
title: "Tuning Meter — EffeTune DSP"
description: "Passes audio through while exposing the estimated A4 tuning frequency of a mix, cents offset, confidence, and tuning distribution."
lang: en
permalink: /dsp/effects/tuning-meter/
---
# Tuning Meter

Semantic type: `TuningMeter` · Category: analyzer

Passes audio through while exposing the estimated A4 tuning frequency of a mix, cents offset, confidence, and tuning distribution.

Use the opt-in decoded telemetry callback or subscription API to observe this effect. See [Compatibility](/dsp/reference/compatibility/#analyzers-and-telemetry).

## Contract

- Seeded: **no**
- Catalog sample rates: **not declared; this does not mean unsupported**
- Assets: **none**
- Catalog-declared latency: **zero**
- Telemetry: **decoded semantic observations are available**

| Semantic name | Python constructor keyword | Type / count | Default | Unit | Range or values |
|---|---|---:|---|---|---|
| `referenceA4` | `reference_a4` | number / 1 | `440` | Not declared in catalog | 400 … 480 |
| `averagingSeconds` | `averaging_seconds` | number / 1 | `10` | Not declared in catalog | 2 … 60 |



## EffeTune app documentation

> The following section is reproduced from the English EffeTune app documentation. It describes the app UI, so it can mention controls, meters, and displays that the library does not provide, and its parameter names and values can differ from the API through transforms or value maps. Only the parameters in the Contract table above, plus the telemetry described in [Compatibility](/dsp/reference/compatibility/#analyzers-and-telemetry), are part of the library API; the Contract is authoritative. Some parameters take effect only when a related setting enables them.

## Tuning Meter

Estimates the overall tuning of finished recordings, including chords, vocals, and drums, and shows it as the frequency of A4. The audio is not changed. Use it to find out whether an album is tuned to 440 Hz, 442 Hz, or another pitch, or to match your own instrument to a recording.

### Listening Guide

- Start with the default settings and play a passage with sustained chords or a clear melody. A reading appears as soon as the pitches agree, and settles as **Averaging Time** passes.
- Compare recordings: many pop recordings read close to 440 Hz, and orchestral recordings often read a little higher.
- For music tuned far from 440 Hz, set **Reference A4** near the expected tuning. For example, set it to 415 Hz for Baroque performances at that pitch. With the default 440 Hz, a recording at 415 Hz reads close to 440 Hz because the two are almost exactly a semitone apart.
- To check a solo voice or instrument note by note, use [Pitch Meter](/dsp/effects/pitch-meter/).
- Drum solos, noise, speech, and constantly gliding sounds have no steady tuning, so the reading may disappear or wander.
- The first two channels are averaged for analysis, so sound with opposite polarity in the two channels can cancel out.

### Parameters

- **Reference A4** (400 to 480 Hz; default 440 Hz) - Sets the center of the graph and the zero point of the cents value. The reading always falls within half a semitone (50 cents) of this frequency.
- **Averaging Time** (2 to 60 s; default 10 s) - Sets how much recent music the estimate reflects. Raise it for a steadier reading of a whole piece; lower it to follow tuning changes or react sooner after a track change.

### Visualization Guide

- The number at the top left is the estimated A4 frequency. The value in cents is its distance from **Reference A4**: `+` is higher, `-` is lower. With a 440 Hz reference, 442 Hz reads about `+7.8 cents`.
- **Confidence** shows how strongly the pitches agree on one tuning. When no common tuning is found, the numbers change to `---`.
- The horizontal axis is the A4 frequency, and the curve shows how strongly the recent sound supports each tuning, with the strongest point at 100%. A single narrow peak means the instruments agree; a wide or double peak means vibrato, detuned sounds, or mixed tunings. The vertical line marks the estimate.
- The last reading stays on screen during silence.
- Hover over the graph, or touch and drag on it, to read the values at that point.

[Back to all effects](/dsp/effects/)

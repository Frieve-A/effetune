---
layout: dsp
title: "Swing — EffeTune DSP"
description: "Adjusts swing strength and timing without changing pitch."
lang: en
permalink: /dsp/effects/swing/
---
# Swing

Semantic type: `Swing` · Category: modulation

Adjusts swing strength and timing without changing pitch.

## Contract

- Seeded: **no**
- Catalog sample rates: **44100, 48000, 88200, 96000, 176400, 192000 Hz**
- Assets: **none**
- Catalog-declared latency: **sampleRateDependent**; depends on sampleRate

| Semantic name | Python constructor keyword | Type / count | Default | Unit | Range or values |
|---|---|---:|---|---|---|
| `quarterNote` | `quarter_note` | number / 1 | `12.5` | % | -12.5 … 12.5 |
| `eighthNote` | `eighth_note` | number / 1 | `0` | % | -12.5 … 12.5 |
| `sixteenthNote` | `sixteenth_note` | number / 1 | `0` | % | -12.5 … 12.5 |
| `phase` | `phase` | number / 1 | `0` | % | -50 … 50 |



## EffeTune app documentation

> The following section is reproduced from the English EffeTune app documentation. It describes the app UI, so it can mention controls, meters, and displays that the library does not provide, and its parameter names and values can differ from the API through transforms or value maps. Only the parameters in the Contract table above, plus the telemetry described in [Compatibility](/dsp/reference/compatibility/#analyzers-and-telemetry), are part of the library API; the Contract is authoritative. Some parameters take effect only when a related setting enables them.

## Swing

Swing follows the beat and changes the timing of the whole mix between beats. Pitch stays steady. By default, each beat starts in the same place. Use it to add swing to an even rhythm or soften the swing already in a recording.

Swing follows the beat positions and tempo changes in a MIDI file first. Otherwise, it can share the beat detected by **Rhythm Analyzer**. Place it directly before Swing on the same bus and channels, keep the range at 40–240 BPM and turn **Metronome Click** off. If neither source is available, Swing detects the beat itself.

### Sound Enhancement Guide

For two evenly spaced hi-hat hits per beat, try **Light Swing**. It sets **1/4** to **+5%** and leaves the other sliders at zero. Listen for a longer gap followed by a shorter one. Try **Compound Swing** to combine all three rhythms or **Push and Pull** to hear how a negative **1/8** setting offsets some of the **1/4** swing.

### Parameters

Each of the three note sliders shifts the midpoint of its cycle by −12.5% to +12.5% of the cycle’s length. Positive values delay the sound and negative values bring it forward. Set all three to **0%** to keep the original rhythm.

| Slider | Cycles per beat | Default | Delay at +10% and 120 BPM |
|---|---:|---:|---:|
| **1/4** | 1 | +12.5% | 50 ms |
| **1/8** | 2 | 0% | 25 ms |
| **1/16** | 4 | 0% | 12.5 ms |

The table shows the delay at each midpoint with only that slider active. When you combine sliders, **1/16** shifts the shortest subdivisions first. **1/8** then moves those sounds together, followed by **1/4**.

**Phase** (−50% to +50% of one beat, default 0%) moves the starting point of all three cycles together. Positive values move it later and negative values move it earlier. If Swing detects the offbeat as the beat, try **+50%** with **1/4** alone. This keeps the midpoint between detected beats fixed and shifts the sounds on the detected beats.

The meter shows the current combined shift as a percentage of one beat. The center means no shift. The bar extends left for earlier sounds and right for later sounds. **Latency** below the meter shows the fixed processing delay separately.

### Compatibility and Limits

- If the beat is unclear or the tempo changes abruptly, Swing can follow the wrong pulse. Sustained chords may waver. Reduce the sliders toward zero if either sounds distracting.
- Swing adds 280 ms of delay even at **0%** on all three sliders. Turn it off if the sound falls behind the video. EffeTune exports audio files at their original length. To avoid cutting off the last notes, add one second of silence to the end of the source file before processing.
- Swing supports 44.1, 48, 88.2, 96, 176.4 and 192 kHz. At other processing rates the app passes the audio through unchanged. Try 48 kHz.

[Back to all effects](/dsp/effects/)

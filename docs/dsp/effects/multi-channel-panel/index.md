---
layout: dsp
title: "Multi Channel Panel — EffeTune DSP"
description: "Applies per-channel gain, mute, solo, delay, and polarity inversion to multichannel audio."
lang: en
permalink: /dsp/effects/multi-channel-panel/
---
# Multi Channel Panel

Semantic type: `MultiChannelPanel` · Category: basics

Applies per-channel gain, mute, solo, delay, and polarity inversion to multichannel audio.

This type has catalog telemetry metadata but no public observation API. See [Compatibility](/dsp/reference/compatibility/#analyzers-and-telemetry).

## Contract

- Seeded: **no**
- Catalog sample rates: **not declared; this does not mean unsupported**
- Assets: **none**
- Catalog-declared latency: **zero**
- Telemetry: **catalog metadata only; no public observation API**

| Semantic name | Python constructor keyword | Type / count | Default | Unit | Range or values |
|---|---|---:|---|---|---|
| `mute` | `mute` | boolean / 16 | `[false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false]` | Not declared in catalog | Not declared in catalog |
| `solo` | `solo` | boolean / 16 | `[false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false]` | Not declared in catalog | Not declared in catalog |
| `volume` | `volume` | number / 16 | `[0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]` | dB | -20 … 10 |
| `delay` | `delay` | number / 16 | `[0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]` | ms | 0 … 30 |
| `link` | `link` | boolean / 15 | `[false,false,false,false,false,false,false,false,false,false,false,false,false,false,false]` | Not declared in catalog | Not declared in catalog |
| `invertPolarity` | `invert_polarity` | boolean / 16 | `[false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false]` | Not declared in catalog | Not declared in catalog |



## EffeTune app documentation

> The following section is reproduced from the English EffeTune app documentation. It describes the app UI, so it can mention controls, meters, and displays that the library does not provide, and its parameter names and values can differ from the API through transforms or value maps. Only the parameters in the Contract table above, plus the telemetry described in [Compatibility](/dsp/reference/compatibility/#analyzers-and-telemetry), are part of the library API; the Contract is authoritative. Some parameters take effect only when a related setting enables them.

## MultiChannel Panel

A control panel for adjusting volume, mute, solo, delay, and polarity on up to 16 audio channels, with a level meter for each channel.

Scroll within the panel to reach channels below the visible area.

### When to Use
- When working with multi-channel audio (up to 16 channels)
- To create custom volume balance between different channels
- When you need to apply individual delay to specific channels
- For monitoring levels across multiple channels simultaneously

In EffeTune, you can [set speaker levels, delays, and relative polarity from an acoustic measurement](https://github.com/Frieve-A/effetune/blob/main/docs/measurement.md#matching-speaker-levels-and-arrival-times).

### Features
- Individual controls for up to 16 audio channels
- Real-time level meters with peak hold for visual monitoring
- Channel linking capability for grouped parameter changes

### Parameters

#### Per Channel Controls
- **Mute (M)** - Silences individual channels
  - Toggle on/off for each channel
  - Works in conjunction with solo feature

- **Solo (S)** - Isolates individual channels
  - When any channel is soloed, only soloed channels play
  - Multiple channels can be soloed simultaneously

- **Ø** - Inverts the channel’s signal polarity. This rectangular button sits to the right of **M** and **S** and is off by default. Set it independently on each channel, including linked channels.

- **Volume** - Adjusts individual channel loudness (-20dB to +10dB)
  - Fine control with slider or direct value input
  - Linked channels maintain the same volume

- **Delay** - Adds time delay to individual channels (0-30ms)
  - Precise delay control in milliseconds
  - Useful for time-alignment between channels
  - Allows phase adjustment between channels

#### Channel Linking
- **Link** - Synchronizes mute, solo, volume, and delay across adjacent channels
  - Useful for stereo pairs or multi-channel groups

### Practical Applications
- Balancing surround sound or multi-speaker playback
- Matching speaker timing when speakers are at different distances
- Comparing how reversing one speaker’s polarity affects the combined sound
- Temporarily muting or soloing individual speakers during setup
- Linking stereo pairs or speaker groups for easier adjustment

[Back to all effects](/dsp/effects/)

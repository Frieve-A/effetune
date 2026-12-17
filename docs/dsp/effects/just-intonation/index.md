---
layout: dsp
title: "Just Intonation — EffeTune DSP"
description: "Retunes notes toward just intonation in the detected or selected key."
lang: en
permalink: /dsp/effects/just-intonation/
---
# Just Intonation

Semantic type: `JustIntonation` · Category: modulation

Retunes notes toward just intonation in the detected or selected key.

## Contract

- Seeded: **no**
- Catalog sample rates: **48000, 96000 Hz**
- Assets: **none**
- Catalog-declared latency: **sampleRateDependent**; depends on sampleRate

| Semantic name | Python constructor keyword | Type / count | Default | Unit | Range or values |
|---|---|---:|---|---|---|
| `key` | `key` | string / 1 | `"C"` | Not declared in catalog | `C`, `C#`, `D`, `D#`, `E`, `F`, `F#`, `G`, `G#`, `A`, `A#`, `B` |
| `mode` | `mode` | string / 1 | `"Auto"` | Not declared in catalog | `Major`, `Minor`, `Auto` |

### Processing rate, channels, and latency

Use 48 or 96 kHz. The effect reports 5,963 samples of latency at 48 kHz and
11,956 samples at 96 kHz. Other processing rates raise a `ValidationError`.

Use the default `channel="all"` for mono or stereo audio. On a multichannel bus,
select a stereo pair with `channel="stereo"` for the first pair or a pair
selector such as `"34"` for channels 3 and 4. The other channels are delayed by
the same number of samples to keep them aligned. Selecting a single channel on
a stereo or wider bus, or `"all"` on a bus wider than stereo, raises a
`ValidationError`.

When an EffeTune app preset routes Just Intonation to **All** or a single
channel, import retains the channel and tuning settings and sets `enabled: false`
to preserve the app's bypass behavior. **Stereo** and stereo-pair entries keep
their enabled state.

The app's default **Stereo** routing becomes `channel: "stereo"` in the imported
Chain entry. For a mono Graph, change the entry to `channel: "all"` before
converting the Chain to a Graph.

Chain streams accept [scheduled updates](/dsp/concepts/streaming-and-events/) to
`key` and `mode`. With [Graph v1](/dsp/reference/graph-v1/#apis), open a new
Graph stream with the updated settings.

## EffeTune app documentation

> The following section is reproduced from the English EffeTune app documentation. It describes the app UI, so it can mention controls, meters, and displays that the library does not provide, and its parameter names and values can differ from the API through transforms or value maps. Only the parameters in the Contract table above, plus the telemetry described in [Compatibility](/dsp/reference/compatibility/#analyzers-and-telemetry), are part of the library API; the Contract is authoritative. Some parameters take effect only when a related setting enables them.

## Just Intonation

Just Intonation adjusts the pitch of notes in practice recordings and rendered MIDI accompaniments to bring their intervals closer to simple frequency ratios. This can reduce the audible pulsing, or beating, in sustained chords played in equal temperament.

### Sound Enhancement Guide

- If you don't know the key or the music changes key, try **Auto** under **Mode**. Detection can lag behind a key change. If the tuning sounds off, set the key manually.
- For a C major accompaniment, set **Mode** to **Major** and **Key** to **C**. For A minor, choose **Minor** and **A**.
- For MIDI practice, load a SoundFont in [**SoundFont Player**](/dsp/effects/soundfont-player/) with **SoundFont Library…**, then place **Just Intonation** after it in the **Effect Pipeline**.
- Compare the effect on and off while listening to a held chord with clear, steady notes, such as a brass chord. Listen for a change in the beating between notes.

### Parameters

- **Mode** — **Auto** (default) detects the tonic and whether the music is in major or minor. Notes keep their original pitch until a key is detected. Choosing **Major** or **Minor** fixes the mode and changes the tuning of the note a minor seventh above the tonic.
- **Key** sets the tonic from **C** (default) through **B** in **Major** or **Minor**. Changing it changes which notes are raised or lowered. This control is disabled in **Auto**.

The status line below the controls shows the delay added by the effect (**Latency**) in milliseconds. In **Auto**, it also shows the detected input key, such as **C Major** or **A Minor**. A dash means the key is still unknown.

### Compatibility and Limits

- Set **Sample Rate** in **Audio Configuration** to 48 or 96 kHz, then check that the **Effect Pipeline** header shows **48000 Hz** or **96000 Hz**. The displayed processing rate can differ from the requested setting or the file’s sample rate.
- For **Channel**, the default **Stereo** processes the first two channels or the single channel on a mono output. You can also choose an available pair such as **3+4**. **All** and individual channel selections such as **Left** bypass the effect.
- The effect adds about 124–125 ms of delay. If it is bypassed, the status below the controls explains why and the audio passes through unchanged.
- Note detection covers E1 through G6. Harmonics whose frequencies generally stay above 4 kHz keep their original pitch. Vibrato and sounds with irregular harmonics are harder to track, so some notes may stay unchanged. Piano can still be corrected.
- In dense choir, string, or organ passages, some of the original pitch can remain audible alongside the adjusted note. Some organ and choir recordings can also beat more after processing.
- Chords outside the detected or selected key and recordings already tuned differently can sound worse. Compare with the effect off if the beating becomes stronger or notes sound doubled.

For use in Python, JavaScript, or AudioWorklet, see the [DSP Library API reference](/dsp/effects/just-intonation/#contract).

[Back to all effects](/dsp/effects/)

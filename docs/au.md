---
title: "Audio Unit Plug-ins - EffeTune"
description: "Use installed Audio Units on macOS and AUv3 effects or instruments in the iPhone and iPad development build."
lang: en
---

# Audio Unit Plug-ins

Add an installed Audio Unit effect to shape playback, or add an Audio Unit instrument to play it from a MIDI file or keyboard. Both work alongside EffeTune's built-in effects in the effect pipeline.

**iPhone and iPad (development build).** Install the iOS app that provides the AUv3 effect or instrument, then add it from EffeTune’s Audio Unit list. Each instance uses one or two channels. Core Audio is the default driver on iOS. The driver-specific file processing instructions below are for macOS.

On iPhone and iPad, **Editor** opens the plug-in’s own screen when it has one. With Core Audio, tap **Parameters** to adjust its settings directly, or tap **Editor** if the plug-in has no screen of its own.

## macOS · Requirements

- The macOS desktop app on Apple silicon or Intel.
- **Core Audio** as the **Driver** in **Settings > Audio Configuration**.
- An Audio Unit effect or instrument that supports your Mac. Install plug-ins from sources you trust.

## Find your plug-ins

EffeTune checks the Audio Units registered with macOS when it starts. After installing or updating a plug-in, choose **Rescan** in **Settings > VST 3 / Audio Unit Plug-ins...**. If a plug-in appears under **Failed plug-ins**, check that it supports your Mac or install an updated version, then choose **Retry**.

## Add a plug-in

Look between **Analyzer** and **Basics** in the effect list for **Audio Unit: &lt;manufacturer&gt;** and **Audio Unit Instruments: &lt;manufacturer&gt;**. You can also search by name. Add the plug-in to the pipeline as you would a built-in effect.

- **Editor** opens the plug-in's own window when it provides one. For plug-ins without a custom layout, macOS displays the controls in a standard window.
- **Program** appears when the plug-in provides factory presets. Pick one to load all its settings at once.
- **Import** and **Export** open and save `.aupreset` files.
- **Retry** appears when loading the plug-in again may help.
- The bottom line shows the status and latency in samples and milliseconds. **active** means the plug-in is processing. **bypass** means the signal passes through unchanged.

You can turn the plug-in on or off, reorder it, change its routing, and remove it the same way as built-in effects. If an Audio Unit reports latency, EffeTune aligns the other signal paths with it.

### Instruments

Play an instrument by opening a MIDI file in Music Player or by choosing a **MIDI Input Device** in **Audio Configuration** and playing your keyboard. The instrument adds its sound to the audio already passing through the pipeline. Use **MIDI Channel** to enable or disable individual channels and **All** to change all 16 together. Music Player's volume and mute also affect the instrument.

### Channels

Use the routing button to choose which channels the plug-in processes. EffeTune supports up to 16 channels, within the plug-in's limits. If the selected channels are unsupported, audio passes through and the node asks you to choose another setting. Try stereo.

## Presets, saving, and sharing

Pipeline saves, pipeline and effect presets, Undo, and shared links include the plug-in's settings, including changes made in **Editor**. Effect presets belong to the plug-in you saved them from. **Reset effect settings** restores the plug-in's defaults.

Use **Import** to open an `.aupreset` file for that plug-in and **Export** to save its current settings as a file. A file for another plug-in leaves the current settings in place. A shared link carries the settings, so the recipient needs the same Audio Unit installed on a Mac. If the settings are too large for a link, share a pipeline preset file.

## Process files, analyze, and measure

With **Core Audio**, **Process Audio Files with Effects...**, **Pipeline Analyzer**, and pipeline measurements in **Acoustic Measurement** use Audio Unit plug-ins. When one fails during processing, processing stops before a result is saved. Try again with the plug-in turned off or removed.

With the **Standard** driver, Audio Units stay in the pipeline with their settings and audio passes through. File processing asks you before it starts. Analysis and measurement show a notice when they skip plug-ins.

## Status messages

| Status | What to do |
|---|---|
| Loading the plug-in... | Wait for the plug-in to start. The effect passes audio through and an instrument stays silent while it loads. |
| This plug-in is not installed on this computer. | Install the same Audio Unit on the Mac, then choose **Rescan**. |
| This plug-in could not be loaded. | Update the plug-in or check its compatibility, then choose **Retry**. |
| This plug-in does not support the selected channels. Choose a different channel setting. | Choose a routing the plug-in supports, such as stereo. |
| The plug-in stopped unexpectedly and was reloaded. | EffeTune reloaded the plug-in with its latest settings. |
| The plug-in stopped repeatedly and has been turned off. | Choose **Retry** after checking for a plug-in update. |

See [VST 3 Plug-ins](vst3.md) for the other plug-in format supported by the desktop app.

## Trademarks

Audio Units is an audio plug-in technology developed by Apple Inc. macOS is a trademark of Apple Inc., registered in the U.S. and other countries and regions.

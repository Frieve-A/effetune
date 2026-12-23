---
title: "VST 3 Plug-ins - EffeTune"
description: "Use your installed VST 3 effects and instruments in the EffeTune desktop app's effect pipeline with a native audio driver."
lang: en
---

# VST® 3 Plug-ins

The EffeTune desktop app can run the VST 3 effects and VST 3 instruments installed on your computer as part of the effect pipeline, together with EffeTune's own effects. If a plug-in crashes or stops responding, music playback and the other effects keep running.

On macOS, see [Audio Unit Plug-ins](au.md) for effects and instruments in Audio Unit format.

## Requirements

- The desktop app on Windows, macOS, or Linux, including the Microsoft Store edition. VST 3 plug-ins are not available in the web app or the Android app.
- A native audio driver. Open **Settings > Audio Configuration** and choose a **Driver** other than **Standard**, such as **WASAPI**, **ASIO®**, **Core Audio**, or **PulseAudio**. With **Standard**, VST 3 nodes stay in the pipeline but do not process audio.
- A plug-in built for your operating system and processor. VST 2 plug-ins are not supported.

A VST 3 plug-in is a program from its own developer. Install plug-ins only from sources you trust.

## Find your plug-ins

When the desktop app starts, EffeTune looks for plug-ins in the background. It checks the standard VST 3 folders and any folders you have added:

| System | Standard folders |
|---|---|
| Windows | `C:\Program Files\Common Files\VST3` and `%LOCALAPPDATA%\Programs\Common\VST3` |
| macOS | `/Library/Audio/Plug-Ins/VST3` and `~/Library/Audio/Plug-Ins/VST3` |
| Linux | `~/.vst3`, `/usr/lib/vst3`, and `/usr/local/lib/vst3` |

Open **Settings > VST 3 Plug-ins...** (on macOS: **Settings > VST 3 / Audio Unit Plug-ins...**) to manage the search:

- **Standard folders** lists the folders above.
- Under **Added folders**, choose **Add** to search another folder, or **Remove** to stop searching one.
- **Rescan** looks again for new, changed, or removed plug-ins. While it runs, **Scanning plug-ins...** is shown. Later scans read only the plug-ins that changed, so they are usually quick.
- **Failed plug-ins** lists plug-ins that could not be loaded. EffeTune does not try them again until the file changes or you choose **Retry**. Update the plug-in or check that it matches your system, then choose **Retry**.

## Add a plug-in

Found plug-ins appear in the effect list, grouped by the category each plug-in declares and sorted by name. Effects are in categories named **VST 3: <category>**, such as **VST 3: EQ** or **VST 3: Dynamics**. Instruments are in categories named **VST 3 Instruments: <category>**, such as **VST 3 Instruments: Synth**. Plug-ins that declare no category are in **Other**. These categories appear after Spatial and before Others, effects first, and a category appears only when it has plug-ins. The effect search finds plug-ins by name. Add one to the pipeline as you would any other effect; the node is named after the plug-in.

Open the node to show its controls:

- **Editor** opens the plug-in's own window. Adjust the plug-in there; EffeTune does not show a separate parameter list. **Editor** is available once the plug-in has loaded. On Linux, plug-in windows need an X11 display (XWayland in a Wayland session); without one, **Editor** stays unavailable.
- **Program** appears when the plug-in provides its own list of programs. Choose one to switch the plug-in's sound.
- **Import** and **Export** read and write `.vstpreset` files (see below).
- **Retry** appears only when loading the plug-in again may help.
- The bottom line shows the plug-in's status and its latency in samples and milliseconds, followed by **active** while it processes audio or **bypass** while it does not.

The ON button, reordering, routing, and removal work as they do for EffeTune's own effects. When a plug-in reports latency, EffeTune delays the other paths to match, so branches and buses stay aligned.

### Instruments

A VST 3 instrument plays MIDI from Music Player's MIDI file playback and from live MIDI input, just like SoundFont Player. To play from a MIDI keyboard, choose a **MIDI Input Device** in **Audio Configuration**. Incoming audio passes through unchanged, with the instrument's sound added at this position. **MIDI Channel** turns each of the 16 MIDI channels on or off (all on by default); **All** turns every channel on or off at once. The Music Player's volume and mute also control the instrument.

### Channels

Use the routing button to choose the channels that the plug-in processes. A plug-in can handle mono, stereo, or up to 16 channels, depending on what it supports. Surround channels follow EffeTune's usual order, such as L, R, C, LFE, Ls, Rs for 5.1.

If the plug-in does not accept the selected channels, the sound passes through unchanged and the node shows **This plug-in does not support the selected channels. Choose a different channel setting.** Choose another channel setting with the routing button, such as stereo.

## Presets, saving, and sharing

The plug-in's settings, including changes made in its **Editor**, are saved with the node. Pipeline saving, **Pipeline Presets**, **Effect Presets**, Undo, and shared links include them, just as for EffeTune's own effects. Each change made in the plug-in's window, or each **Program** selection, can be undone as one step. **Effect Presets** saved for one plug-in are offered only for that plug-in. **Reset effect settings** in the node header returns the plug-in to its default settings.

`.vstpreset` files are the common preset format for VST 3 plug-ins. Use **Import** to load one, for example a file made in another app, and **Export** to save the current settings for use elsewhere. A file made for a different plug-in is rejected and the current settings are kept. EffeTune's own presets and shared links do not need these files.

A shared link stores the plug-in's settings but not the plug-in itself, so the plug-in must also be installed on the receiving computer. A plug-in with very large settings cannot be shared as a link.

## Process files, analyze, and measure

With a native audio driver, **Process Audio Files with Effects**, **Pipeline Analyzer**, and pipeline measurements in **Acoustic Measurement** pass the sound through VST 3 plug-ins just as during playback. If a plug-in stops working during this processing, the processing stops and no result is saved.

With **Standard**, these features run without VST 3 plug-ins. File processing asks for confirmation before it starts, and analysis and measurement results show a note.

## Status messages

| Message | Meaning and what to do |
|---|---|
| VST 3 plug-ins work only with a native audio driver. | The **Standard** driver is selected. Choose a native driver in **Audio Configuration**. The node's settings are kept. |
| VST 3 plug-ins are available only in the desktop app. | The pipeline came from the desktop app, for example through a shared link. The node's settings are kept and work again in the desktop app. |
| This plug-in is not installed on this computer. | The plug-in was not found. Install it, or add its folder in **Settings > VST 3 Plug-ins...** (on macOS: **Settings > VST 3 / Audio Unit Plug-ins...**). After a **Rescan** finds it, the node loads automatically. |
| Loading the plug-in... | The plug-in is starting. An effect passes the sound through unchanged and an instrument stays silent until it is ready. |
| This plug-in could not be loaded. | The plug-in failed to start or rejected its saved settings. The settings are kept. Choose **Retry**, or update the plug-in. |
| This plug-in does not support the selected channels. Choose a different channel setting. | See **Channels** above. |
| The plug-in stopped unexpectedly and was reloaded. | The plug-in crashed and EffeTune restarted it with its latest settings. The message disappears after a few seconds. |
| The plug-in stopped repeatedly and has been turned off. | The plug-in kept crashing. The sound passes through unchanged, or an instrument stays silent. Choose **Retry** to try again. |
| VST 3 plug-ins are skipped when processing files with this audio driver. | Shown before file processing with **Standard**. Continue to process without the plug-ins, or cancel and choose a native driver. |
| VST 3 plug-ins are not included with this audio driver. | Analysis or measurement ran without the plug-ins because **Standard** is selected. |
| Some VST 3 plug-ins could not be used and were skipped. | A plug-in was missing or did not accept the channels, so it was left out of the result. |
| Processing stopped because a VST 3 plug-in did not work. No result was saved. | A plug-in failed during file processing, analysis, or measurement. Try again, or turn off or remove the plug-in. |
| This preset file could not be loaded. | The `.vstpreset` file is damaged or made for a different plug-in. The current settings are kept. |
| This preset file could not be saved. | The file could not be written. Choose another location and try again. |
| The settings of a VST 3 plug-in are too large to share as a URL. | Save a pipeline preset and share the preset file instead. |

## Microsoft Store edition

The Microsoft Store edition finds and runs plug-ins in the same folders. Windows keeps the settings and license activations that plug-ins save from inside this edition separately, so they may not be shared with the same plug-in in other apps, and they are removed when EffeTune is uninstalled. If a plug-in asks you to activate it again in EffeTune, follow the plug-in's own instructions.

## Trademark

VST is a registered trademark of Steinberg Media Technologies GmbH. ASIO is a registered trademark of Steinberg Media Technologies GmbH.

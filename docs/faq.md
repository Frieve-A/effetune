---
title: "FAQ & Troubleshooting - EffeTune"
description: "Frequently asked questions and troubleshooting guide for Frieve EffeTune audio processor."
lang: en
---

# EffeTune FAQ

EffeTune is a real-time DSP application for audio enthusiasts available as both a web app and a desktop app. This document covers setup, troubleshooting, multichannel usage, effect operation, and frequency correction.

For audio from a Chrome or Edge tab, see the [Browser Extension guide](browser-extension.md).

## Contents
1. Initial Setup for Streaming
   1. System Audio (Windows desktop app)
   2. Virtual audio device (VB-CABLE)
2. Troubleshooting
   1. Audio playback quality
   2. CPU usage
   3. Echo
   4. Input, output, or effect issues
   5. Multichannel output mismatch
   6. Display troubleshooting
   7. Reporting a problem on [GitHub Issues](https://github.com/Frieve-A/effetune/issues)
3. Multichannel & Hardware Connections
   1. HDMI + AV receiver
   2. Interfaces without multichannel drivers
   3. Channel delay & time alignment
   4. 16ch limit and expansion
4. Frequently Asked Questions
5. Frequency Response & Room Correction
6. Effect Operation Tips
7. Reference Links

---

## 1. Initial Setup for Streaming

On macOS 15 or later, builds that show **App Audio** under **Core Audio** can process one playing app on the same stereo output. Windows desktop users can choose **System Audio** with two output devices, or with just one if they use **ASIO®**. A virtual audio device such as VB-CABLE is another option.

**Why is my Mac app missing or silent?** Start playback in the target app. If you’re choosing the app for the first time, choose **Refresh apps**. Check that the app and EffeTune use the same stereo output and that **This device** is on in **Network Output**. EffeTune reconnects automatically when an app it was waiting for is ready. If access was denied, allow EffeTune to record system audio in **System Settings > Privacy & Security**, then select the app again.

### 1.1. System Audio (Windows desktop app)

**System Audio** captures the sound that other apps play through the Windows default output, so no virtual audio device is needed.

Unless **ASIO** is selected under **Driver**, EffeTune's output must be a different device from the Windows default output. For example, keep the Windows default output on your built-in speakers or HDMI, and use your USB DAC as EffeTune's output. With ASIO, you can use System Audio even if your USB DAC is the Windows default output.

1. Open **Audio Configuration** from the Settings menu.
2. **Output Device:** Choose your DAC or speakers. Unless you use ASIO, do not choose the Windows default output.
3. **Input Device:** Choose **System Audio (sound from other apps)**.
4. Play music in your streaming app, toggle the master **ON/OFF** in EffeTune, and confirm the sound changes.

While EffeTune uses System Audio, the Windows default output is muted, so other apps are heard only through EffeTune. The mute is lifted when you choose another input or quit EffeTune.

With a driver other than ASIO, System Audio cannot be selected if **Output Device** is the Windows default output or the same device, and Audio Configuration explains why. EffeTune also switches the input to silence and shows a message if the Windows default output later changes to EffeTune's output device. In that case, choose an output device other than the Windows default output, then select System Audio again in Audio Configuration. If the capture stops, EffeTune likewise switches the input to silence and shows a message; select System Audio again.

If EffeTune can’t verify the output devices, check their connections and reopen **Audio Configuration**. If several outputs have the same name, select the intended device manually before choosing **System Audio**.

### 1.2. Virtual audio device (VB-CABLE)

Use this method in the web app or when direct capture is unavailable. Windows example: Spotify → VB-CABLE → EffeTune → DAC/AMP. Concepts are similar for other services and OSes.

#### 1.2.1. Installing VB-CABLE and the optional 96 kHz aliasing fix

Download the VB-CABLE Driver Pack45, run `VBCABLE_Setup_x64.exe` as administrator, and reboot. Installation may change the OS default output to **CABLE Input**; if so, change it back to your speakers or DAC.

If using VB-CABLE produces aliasing noise above 20 kHz, its internal 48 kHz rate is the cause. For this specific problem, set both **CABLE Input** and **CABLE Output** formats to 24-bit, 96,000 Hz. Then launch `VBCABLE_ControlPanel.exe` as administrator, choose **Menu▸Internal Sample Rate = 96000 Hz**, and click **Restart Audio Engine**. Administrator access is required for this setting to remain after reboot. This changes VB-CABLE itself and is not required for normal use of EffeTune at 96 kHz.

#### 1.2.2. Streaming service routing (Spotify example)
Open **Settings▸System▸Sound▸Volume mixer**, and set `Spotify.exe` output to **CABLE Input**. Play a track to confirm silence from the speakers.
On macOS, use Rogue Amoeba's **SoundSource** to assign Spotify output to **CABLE Input** in the same manner.

#### 1.2.3. EffeTune audio settings
Open EffeTune and choose **Audio Configuration** from the Settings menu.
- **Input Device:** CABLE Output (VB-Audio Virtual Cable)
- **Output Device:** Physical DAC/Speakers
- **Sample Rate:** Select 96 kHz. This sets EffeTune's internal processing rate to reduce audible aliasing in nonlinear effects and works independently of your OS, DAC, or VB-CABLE sample rate. Confirm the effective Sample Rate shown in the app; if playback drops out, reduce heavy effects or lower the sample rate.

#### 1.2.4. Operation check
With Spotify playing, toggle the master **ON/OFF** in EffeTune and confirm the sound changes.

---

## 2. Troubleshooting

### 2.1. Audio playback quality issues

| Symptom | Solution |
| ------ | ------ |
| Dropouts or glitches | Choose **Reset Audio** from the Settings menu or mobile overflow menu. In the desktop app, you can also choose **Reload** from the **View** menu. Reduce the number of active effects if necessary. |
| Distortion or clipping | Insert **Level Meter** at the end of the chain and keep levels below 0 dBFS. Add **Brickwall Limiter** before Level Meter if needed. |
| Aliasing above 20 kHz when using VB-CABLE | Its internal rate may still be 48 kHz. Follow the optional 96 kHz procedure in section 1.2.1. |

### 2.2. High CPU usage
Disable effects you're not using or remove them from the **Effect Pipeline**.

### 2.3. Echo
Your input and output devices may be looping back. Ensure EffeTune's output does not return to its input.

### 2.4. Input, output, or effect problems

| Symptom | Solution |
| ------ | ------ |
| No audio input | Make sure the player outputs to **CABLE Input**. Allow microphone permission in the browser and select **CABLE Output** in **Audio Configuration**. |
| Effect not working | Confirm the master, each effect, and any **Section** are **ON**. Reset parameters if needed. |
| No audio output | Check **Audio Configuration**. If your browser cannot select an output device, check that the OS and browser default output point to your DAC/AMP. |
| Other players report "CABLE Input in use" | Ensure no other application is using **CABLE Input**. |
| No sound from other apps after quitting EffeTune | The Windows default output may still be muted after using **System Audio**. Unmute it in Windows sound settings. |

Effects that require WebAssembly show a notice at the top of their controls when they cannot run. In **Audio Configuration**, enable **Use WebAssembly audio processing**. If it is already enabled, choose **Reset Audio** or reload EffeTune. The notice disappears when the effect is running again.

### 2.5. Multichannel output mismatch

EffeTune supports up to 16 processing channels. For multichannel speaker playback, match **Output Channels** in **Audio Configuration** to the device layout. For instance, set both to 8 channels for 7.1 playback and use the device's channel labels when routing rear audio. In the web app and with the Standard driver, physical output generally follows the channels recognized by the browser. On Linux, Standard can use an alternative output path of up to eight channels when a wider PulseAudio output is confirmed. Browsers with audio-element-only device selection send a stereo signal to explicitly selected outputs.

For processing multichannel audio on stereo headphones, you can select more channels than the output device supports. EffeTune sends the channels in numeric order, starting at channel 1, and drops channels the device cannot play. Use [Speaker Virtualizer](plugins/spatial.md#speaker-virtualizer) to combine the surround channels into a headphone signal before output.

### 2.6. Display troubleshooting

In the desktop app, **Use hardware acceleration** is on by default. If the window flickers or stops updating, turn it off in **Settings > Config...** and restart EffeTune. After repeated display failures, EffeTune turns it off and restarts automatically. To try it again, turn the setting on and restart.

In a browser, 3D graphs and Drums in Visualizer need hardware acceleration. If "3D view is unavailable" appears, open your browser's settings, search for "acceleration", and turn on the hardware (graphics) acceleration setting. Then restart the browser and open Visualizer again.

### 2.7. Reporting a problem

If the sound cuts out, save diagnostic information while the problem is happening, preferably before using **Reset Audio**. If you have already reset the audio, save what is still available. Reloading clears the window's recent activity, and restarting EffeTune clears the whole history. Resetting audio with a native audio driver reloads the window.

In EffeTune 2.20.0, choose **Diagnostic Information…** from **Help** on desktop, **Settings** on the web, or the **⋮** menu at the top right on mobile. The top of the window shows a readable summary: the OS, the audio driver and devices, whether sample rate conversion is applied, and the latency of each buffer. Below it, use **Show file contents** to review the detailed report, then save it. It includes the selected audio device names. EffeTune replaces names and paths it recognizes, but some may remain. You can edit the saved text file before sharing it.

Open a bug report and drag the text file into its description. Include the approximate local time of the problem and what restored the sound, such as bringing the window to the front or clicking a control. If your version or browser extension has no diagnostic menu, report the problem without a file. [GitHub Issues](https://github.com/Frieve-A/effetune/issues)

---

## 3. Multichannel & Hardware Connections

### 3.1. HDMI + AV receiver
Set your PC's HDMI output to match the receiver's speaker layout and connect it to an AV receiver. EffeTune can send up to 16 channels through a single cable when the PC, receiver, and HDMI connection support them. Older receivers may degrade sound quality or remap channels unexpectedly.

### 3.2. Interfaces without multichannel drivers (e.g., MOTU M4)
Out 1‑2 and Out 3‑4 appear as separate devices, preventing 4‑channel output. Workarounds:
- In the Windows desktop app, if the manufacturer provides an ASIO driver, choose **ASIO** under **Driver** in **Audio Configuration**. Outputs that the driver offers together, up to 16 channels, work as one device.
- Use **Voicemeeter** to merge channels via ASIO.
- Use **ASIO Link Pro** to expose one virtual 4‑channel device (advanced).

### 3.3. Channel delay & time alignment
Use **MultiChannel Panel** or **Time Alignment** to delay channels in 10 µs steps (minimum 1 sample). When matching front speakers to Bluetooth or wireless rear speakers with much greater measured latency, delay the front channels by 100‑400 ms; this is not a typical value for speaker-distance correction. Video sync must be adjusted on the player side.

### 3.4. 16ch limit and expansion
EffeTune currently supports up to 16 output channels.

---

## 4. Frequently Asked Questions

| Question | Answer |
| ------ | ------ |
| Which devices can use the PWA version? | EffeTune works on major mobile and desktop environments, including Android phones and tablets, iPhone/iPad, Windows, macOS, Linux, and ChromeOS. Because the PWA runs in the browser rather than as a device-specific native app, installation steps, audio input/output device selection, and supported music file formats depend on the browser and OS. |
| I can't install the PWA version | Use the **Install PWA version** button on the EffeTune site, or open the gear menu in the upper-right of the web app and choose **Install App**. If the install option does not appear, open the site in Chrome or Edge on Android or desktop. On iPhone/iPad, open it in Safari and add it to the Home Screen from the Share menu. In-app browsers, private browsing, and older browsers may not show an install option. |
| How do I update the Web/PWA app? | Open the gear or three-dot menu in the upper-right and choose **Check for updates**. When a notification says the update is ready, choose **Update now** when you can interrupt playback. EffeTune saves the current effect settings, stops audio, and reloads. A completion message appears when the updated app starts. |
| Where can I find the EffeTune version number? | In the mobile layout, open the **…** menu in the upper-right corner and choose **About**. In the desktop app, choose **Help > About**. |
| Surround input (5.1ch etc.)? | The Web Audio API limits input to 2 channels. Output and effects support up to 16 channels. |
| Recommended effect chain length? | Use as many effects as your CPU allows without causing dropouts or high latency. |
| How to get the best sound quality? | Set EffeTune's **Sample Rate** to 96 kHz, start with subtle effect settings, and monitor headroom with **Level Meter**. If playback drops out, first reduce demanding effects or the number of active effects, then lower the sample rate if needed. Add **Brickwall Limiter** if needed. |
| Does it work with any source? | Yes. With **App Audio** (where available on Mac), **System Audio** (Windows desktop app) or a virtual audio device you can process streaming and other apps, and with an audio input you can process physical equipment. |
| Can EffeTune play DRM-protected content? | Not directly. EffeTune processes audio, while protected content is designed to play only in environments authorized by its provider and may not be available to third-party audio processing apps. Use the provider's official app or website, following its terms and supported audio-output methods. EffeTune does not remove or bypass content protection. |
| Can I use only the music file player without an audio input? | Yes. If microphone audio bleeds into your headphones or earphones after startup, open **Audio Configuration** and set **Input Device:** to **None (music file player only)**. EffeTune uses a silent source so the effect pipeline remains active for the player and signal-generating effects such as **Oscillator**. If you select an audio input instead, you can process sound from external equipment through a USB audio interface or monitor the input with **Spectrum Analyzer**. |
| Can the mobile web app process audio from other apps? | Usually no. Mobile browsers do not provide a general loopback input from other apps, so mobile use is centered on EffeTune's music player. |
| Which music file formats are supported? | Support depends on the browser and OS audio decoder. As a practical baseline, MP3, WAV, and AAC/M4A work in many environments, while FLAC, OGG/Vorbis, and Opus/WebM vary by environment. The macOS desktop app automatically converts Apple Lossless (ALAC) files in M4A/MP4 for playback. EffeTune can also play the audio in MP4, M4V, MOV, MKV, WebM, and 3GP video files, and Visualizer's **Video** item can show their picture; playback depends on the audio codec inside, with AAC being the most common compatible choice. If a file does not play, try MP3, AAC/M4A, or WAV. |
| Can I play multiple music files? | Yes. Use **Open music files** and select multiple files in the device's standard file picker before opening them; EffeTune loads them as a playlist. Multiple selection and selecting all files in a folder depend on the device, browser, and file picker. |
| What does Music Library do? | It indexes selected music folders so you can browse and search by track, album, artist, genre, or direct parent subfolder, then play results through EffeTune. It stores library metadata and playlists in the app, not in the audio files. |
| Where is Music Library available? | The desktop app has the full folder scanner. Chromium browsers use File System Access when available. Safari and Firefox use an import fallback, so folder or file access may need to be selected again after reload or permission loss. |
| How do I refresh or reconnect Music Library folders? | Use **Rescan Music Library** after adding, removing, or editing files. If a folder reports missing access, use its **Reconnect** button and grant access to the same folder again. |
| Which playlist formats can Music Library import or export? | Music Library can import M3U, M3U8, PLS, and XSPF playlists, and can export M3U8 or XSPF playlists. |
| Does Music Library change my audio files? | No. Scanning, metadata reading, artwork caching, playlist editing, and playback actions stay inside the app and never modify audio files on disk. |
| Why is output device selection unavailable in the web app? | Browser support and permissions vary. Use Chrome/Chromium on a secure page, or set the desired DAC/AMP as the OS/browser default output. |
| Why did Sample Rate fall back to another value? | The settings screen shows 96 kHz as the Sample Rate default, but before you save a setting the app may start at the OS or browser default. In the Web version, the browser or device may reject 96 kHz or another unsupported value, so EffeTune uses an available rate instead. Check the effective Sample Rate shown in the app. |
| Why did the sample-rate and channel indicator turn red? | EffeTune detected that enabled effect processing could not finish in real time. The red warning disappears about 10 seconds after processing recovers. Reduce the number of enabled effects. |
| Does the web player remember my playlist? | Repeat/shuffle settings are saved, but the selected music files are not restored after reload because browsers do not keep normal file selections. |
| Does mobile playback continue when the screen turns off? | Not reliably on all browsers, especially iOS. EffeTune uses Wake Lock where available, but background playback is browser-dependent. |
| How do EffeTune's power-saving modes differ? | Open **Config > Power saving** (Web/PWA and desktop apps). **Background processing priority** keeps external-input processing active during silence. In the desktop app, it also prevents Windows from slowing audio processing to save power and keeps the macOS app from being suspended during playback. **Balanced power saving (Default)** reduces DSP and visual updates during silence while keeping the selected audio input connected. **Maximum power saving** also releases the audio input after it stays silent in the background or unused in Player mode for the configured delay. To resume a released input device such as a microphone, open EffeTune and choose **Resume audio processing** (or **Resume audio input**) from the menu. On macOS, **App Audio** reconnects automatically when the selected app starts a new playback session on the same stereo output as EffeTune. While a **System Audio** input is released, other apps play directly through the Windows default output until you resume. |
| What does Skip display-only DSP when hidden do? | Enabled by default. When analyzer graphs are not visible (for example, while browsing Music Library, using Mini Player, during a Double Blind Test, or when the window is minimized), EffeTune bypasses Analyzer effects to save CPU without changing the sound. Turn it off if analyzer history must continue updating in the background. |
| What does Sync Visuals to Audio do? | Aligns graphs and meters with the sound you hear. Off by default because it can add audio latency (unavailable in the browser extension). Bluetooth or similar devices may still leave the visuals slightly out of sync. |
| What do Silence threshold and Stop audio input after change? | **Silence threshold** (-90 to -20 dBFS in 10 dB steps) sets the level below which audio is treated as silent; a lower value is less likely to treat quiet passages as silence. In **Maximum power saving**, **Stop audio input after** (1/5/15 minutes or **Never**) sets how long the input must stay silent in the background or unused in Player mode before EffeTune releases it. |
| Will Background processing priority guarantee processing while the Web/PWA app is hidden? | No. It prevents EffeTune from suspending external-input processing during silence, but the browser or OS may still throttle or suspend background tabs. |
| AV receiver vs. interface cost? | Reusing an AV receiver with HDMI is simple. For PC-centric setups, a multichannel interface plus small amps offers good cost and quality. |
| No sound from other apps right after installing VB-CABLE | The OS default output was switched to **CABLE Input**. Change it back in sound settings. |
| Only channels 3+4 change volume after splitting | Place a **Volume** effect after the splitter and set **Channel** to 3+4. If placed before, all channels change. |
| Why does shared IR Reverb sound dry or report a missing IR? | URLs and presets store only the IR content ID, not the audio file. Import the exact original file to relink automatically, or choose a substitute in **Impulse Response Library**. Also check **Dry** and **Dry Level**: with a missing IR, no wet signal is produced. |
| How can another person reproduce my IR Reverb result? | Share the preset or URL together with the original IR file and its source/license information. The recipient should import the unchanged file; identical bytes produce the same ID. Also match audio sample rate, output-channel selection, and IR Reverb settings. |

---

## 5. Frequency Response & Room Correction

### 5.1. Importing AutoEQ settings into 15Band PEQ
Import AutoEQ equalizer settings directly from the button in the top right. To design the correction from the headphone measurement curve instead, search for your headphone model in [Headphone EQ](plugins/eq.md#headphone-eq).

### 5.2. Pasting measurement correction settings
Copy the 5Band PEQ settings from the measurement page and paste into the **Effect Pipeline** view using **Ctrl+V** or the menu.

### 5.3. Using a multichannel measurement with Room EQ
On the measurement page, select the individual channels you want under **Output Channel** to measure them in one session. After saving, Room EQ lists a separate entry for each channel, such as `Measurement name [Ch 1]`, in **Measurement Ch 1**, **Measurement Ch 2**, and the other channel-specific lists. In each **Measurement Ch** list, select the entry that matches that output channel. Room EQ does not assign channels automatically.

Use **Copy Channel PEQ Settings** when you want to paste a static frequency-response correction into the **Effect Pipeline**. Use Room EQ when you want impulse-response-based room correction for each channel.

---

## 6. Effect Operation Tips
* Signal flow is top to bottom.
* Use the **Matrix** effect for conversions like 2→4ch or 16→2ch (set **Channel = All** in bus routing).
* Manage level, mute, and delay for up to 16 channels with **MultiChannel Panel**.
* For a multichannel reverb send/return, use **Matrix** to copy the desired source channels to a spare bus, place **IR Reverb** on that bus with **Dry** off and **Wet Level** at 0 dB, then use Matrix gains as send levels. Route the wet bus back only to the intended output channels so the original dry path is not duplicated.

---

## 7. Reference Links
* [Report a problem on GitHub Issues](https://github.com/Frieve-A/effetune/issues)
* EffeTune Desktop: <https://github.com/Frieve-A/effetune/releases>
* EffeTune Web App: <https://effetune.frieve.com/effetune.html>
* Frequency Response Measurement: <https://effetune.frieve.com/features/measurement/measurement.html>
* VB-CABLE: <https://vb-audio.com/Cable/>
* Voicemeeter: <https://vb-audio.com/Voicemeeter/>
* ASIO Link Pro (unofficial fixed version): search for "ASIO Link Pro 2.4.1"

ASIO is a registered trademark of Steinberg Media Technologies GmbH.

[← Back to README](../README.md)

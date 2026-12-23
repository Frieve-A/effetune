---
layout: platform-comparison
lang: en
title: Compare EffeTune editions
description: Compare features and individual effects across EffeTune editions and audio engines.
labels:
  ios: iOS (development)
  configurations: Configurations to compare
  all: All configurations
  empty: Select a configuration to see its features and effects.
  features: Features
  effects: Effects
  item: Feature
  effect: Effect
  supported: Available
  limited: Available with conditions
  unavailable: Unavailable
  web: Web / PWA
  extension: Browser extension
  library: DSP Library
  native: Native
groups:
  playback: Playback and audio input
  effects: Audio processing
  tools: Measurement, files and presets
  network: Network playback
features:
  local-files: Music player and local library
  live-input: Microphone or line input
  desktop-browser: Play websites in the built-in browser
  tab-capture: Process up to four browser tabs independently
  url-presets: Switch presets by website
  system-audio: Capture Windows system audio
  app-audio: Capture audio from one Mac app
  dpad: Navigate menus and controls with arrow keys or a remote’s directional pad
  pipeline: Build effect chains
  multichannel: Multichannel processing and output
  fir-room-eq: Use a measured response with Room EQ
  visualizer: Live Visualizer
  vst3: Host VST 3 effects and instruments
  audio-unit: Host Audio Unit effects and instruments
  resampling-quality: Resampling quality
  exclusive: Exclusive WASAPI output
  asio: Audio input and output through ASIO drivers
  acoustic: Measure speakers with a microphone
  room-tuning: Room Tuning
  vibration: Measure vibration with a phone
  benchmark-native: Benchmark native DSP in the app
  offline: Process audio files in batches
  presets: Back up and restore app presets
  programming: Process audio from Python or JavaScript
  receive: Receive OpenHome or UPnP AV / DLNA playback
  airplay: Receive AirPlay audio
  network-output: Send processed audio to DLNA or Chromecast speakers
  share-folders: Share music folders on the network
  subsonic: Play music from a Subsonic server
notes:
  multichannel: Set Output Channels to use up to 16 processing channels, even with a stereo device. The device receives only as many channels as it supports, starting with channel 1. In the web app and with the Standard driver on desktop or iOS, physical output generally follows the channels recognized by the browser. On Linux, Standard can use an alternative output path of up to eight channels when a wider PulseAudio output is confirmed. Browsers with audio-element-only device selection send a stereo signal to explicitly selected outputs. The extension is stereo. The DSP Library processes multichannel buffers supplied by the host application, which handles audio output.
  local-files: In the web app, folder access depends on the browser. You may need to select your folder again when you reopen the app. On iOS, choose the music folder in Files to give EffeTune access.
  system-audio: Choose an EffeTune output device other than the Windows default output, or use the ASIO driver.
  app-audio: On macOS 15 or later, use Core Audio and select the same stereo output device as the source app.
  fir-room-eq: The extension can import a measurement. For the DSP Library, supply a prepared correction impulse response.
  visualizer: The extension shows the audio visualization without track information or cover art.
  audio-unit: On iOS, install an app that provides an AUv3 effect or instrument. Each plug-in can use one or two channels.
  vibration: Recording requires a phone with a motion sensor. The phone’s web browser cannot detect vibrations as small as the Android app can. A computer can play the test tones and compare imported results.
  offline: Keep the Android app or iOS development build in the foreground while processing files. The DSP Library includes a Python command-line tool for batch processing.
  receive: On iOS, allow local network access. Automatic discovery requires a build signed for multicast. With a compatible controller, you can also enter the device description URL manually.
  airplay: Network discovery requires Bonjour or Avahi. On iOS, use the system output picker to send audio to AirPlay speakers. The iOS app cannot receive AirPlay audio.
  network-output: On iOS, you can select multiple DLNA speakers and one Cast device or speaker group at a time.
  share-folders: On iOS, choose which folders to share in Files. Keep EffeTune open when idle. iOS may suspend sharing if you switch to another app while no audio is playing.
  subsonic: Direct web/PWA connections require HTTPS and a server that allows browser access (CORS). You can also connect through an EffeTune gateway. Android and the iOS development build require HTTPS.
effect_intro: Each column shows what you can use with the selected engine. With WASM selected on the web/PWA or the desktop Standard driver, some effects can switch to JavaScript if WASM cannot run them. WASM-only effects are bypassed. The extension requires WASM to process tab audio. The iOS column shows the default Core Audio driver with native DSP. Choose Standard in Audio Configuration to use Web Audio on iOS.
effect_notes:
  js-capacity: These effects share the available JavaScript processing capacity in pipeline order. At 48 kHz in stereo, Chorus alone can use the full allowance, causing a Phaser placed after it to be bypassed.
  divider: Channel Divider and FIR Crossover need an even number of channels from 4 to 16. In the app, select All for channel routing.
  measurement: Import the measurement in the extension. With the DSP Library, provide the prepared correction data.
  distortion: Import a compatible speaker distortion measurement to use Distortion Correction in the extension.
  just-intonation: Use a processing rate of 48 or 96 kHz. In the app, choose the default Stereo routing (also works with mono output) or a stereo pair. All and individual channel selections bypass the effect. In the DSP Library, use mono or stereo audio, or select a stereo pair on a multichannel bus.
  mono-stereo-8-rates: Use mono audio or a stereo pair at 44.1, 48, 88.2, 96, 176.4, 192, 352.8, or 384 kHz.
  swing: Use a processing rate of 44.1, 48, 88.2, 96, 176.4, or 192 kHz.
  room-tuning-reverb: Use a stereo pair. The extension can play saved reverb but cannot generate it. Restore a backup containing the preset and its impulse response (IR).
  speaker-virtualizer: Use a stereo pair or select a surround layout with enough processing channels at 44.1, 48, 88.2, 96, 176.4 or 192 kHz. The browser extension supports only layout 2.0.
  bass-extender: Use a processing sample rate of 44.1, 48, 88.2, 96, 176.4, or 192 kHz. In the app, choose the default Stereo routing (also works with mono output) or a stereo pair. In the DSP Library, supply one or two input channels.
  soundfont-note: The extension cannot apply a preset with a selected instrument bank or stream the samples needed for normal SF2/SF3 playback.
  hosted-au: The iOS app hosts mono and stereo AUv3 effects and instruments.
---

Choose the editions and audio engines you want to compare. The first tables cover playback, devices and other features. The effect tables list individual effects by category.

On iPhone or iPad, select **Web / PWA** for the app you can use in Safari. **iOS (development)** shows the [native app you can build from source](../BUILD.md#ios-builds) for iOS or iPadOS 17 and later.

On the web and with the desktop **Standard** audio driver, you can choose JavaScript or WebAssembly (WASM). Desktop native audio uses **WASAPI or ASIO®** on Windows, **Core Audio** on macOS and **PulseAudio or ALSA** on Linux. The browser extension uses WASM for stereo tab audio. Android uses native processing for live playback and WASM for offline processing.

The **DSP Library** is for developers adding effects to their own applications. Python uses the native engine and JavaScript uses WASM. The host application supplies the audio devices and user interface.

ASIO is a registered trademark of Steinberg Media Technologies GmbH.

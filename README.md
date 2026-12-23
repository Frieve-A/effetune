# Frieve EffeTune <img src="images/icon_64x64.png" alt="EffeTune Icon" width="30" height="30" align="bottom">

[[中文 (简体)](docs/i18n/zh/README.md)] [[Español](docs/i18n/es/README.md)] [[हिन्दी](docs/i18n/hi/README.md)] [[العربية](docs/i18n/ar/README.md)] [[Português](docs/i18n/pt/README.md)] [[Русский](docs/i18n/ru/README.md)] [[日本語](docs/i18n/ja/README.md)] [[한국어](docs/i18n/ko/README.md)] [[Français](docs/i18n/fr/README.md)]

<div class="doc-primary-actions" aria-label="Primary actions">
  <a class="button button-primary" href="https://effetune.frieve.com/effetune.html">Open Web App</a>
  <details class="distribution-more">
    <summary>More options</summary>
    <div class="distribution-links">
      <a class="button button-secondary" data-distribution="android" href="https://play.google.com/store/apps/details?id=com.frieve.effetune">Get the Android App on Google Play</a>
      <a class="button button-secondary" data-distribution="desktop" href="https://github.com/Frieve-A/effetune/releases/">Download Desktop App</a>
      <install class="button button-secondary"><a href="https://effetune.frieve.com/effetune.html">Install PWA Version</a></install>
      <a class="button button-secondary" data-distribution="chrome" href="https://chromewebstore.google.com/detail/effetune/fhjhnpepnhkcdggogicifibfegpbhibp">Install Chrome Extension</a>
      <a class="button button-secondary" data-distribution="edge" href="https://microsoftedge.microsoft.com/addons/detail/effetune/kjpcfdidpphaclfkfdahchhibgjcngdk">Install Edge Extension</a>
      <a class="button button-secondary" data-distribution="vst" href="https://github.com/Frieve-A/effetune-mixwright/releases">Download VST® Version</a>
      <a class="button button-secondary" data-distribution="dsp" href="dsp/">DSP Library</a>
    </div>
  </details>
</div>

[Compare features across EffeTune editions](docs/platform-comparison.md)

A real-time audio effect processor designed for audio enthusiasts to enhance their music listening experience. EffeTune allows you to process any audio source through various high-quality effects, enabling you to customize and perfect your listening experience in real-time.

[![Screenshot](images/screenshot.png)](https://effetune.frieve.com/effetune.html)

## Introduction video

[![YouTube Video](images/video_thumbnail.jpg)](https://www.youtube.com/watch?v=Qb5Airg0kI8)

## Concept

EffeTune was created for audio enthusiasts who want to elevate their music listening experience. Whether you're streaming music or playing from physical media, EffeTune lets you add high-quality effects to customize the sound to your exact preferences. Transform your computer into a powerful audio effects processor that sits between your audio source and your speakers or amplifier.

No audiophile myths, Just pure science.

## Features

- Real-time audio processing
- Drag-and-drop interface for building effect chains
- Expandable effect system with categorized effects
- Live audio visualization
- Customizable Visualizer layouts with animated graphs, artwork, and track details
- Audio pipeline that can be modified in real-time
- Offline audio file processing with current effect chain
- Music Library for browsing local subfolders, metadata, and playlists
- Compact, always-on-top mini player for the desktop app
- Frequency response measurement and correction for system calibration
- Multi-channel processing and output
- Mobile-friendly web layout for phone and tablet use

## Setup Guide

### iPhone and iPad

Open the web app in Safari. To keep it on your Home Screen, open the Share menu and choose **Add to Home Screen**. The separate native app for iOS 17 and later is available as a development project for device testing. [Build the iOS app](BUILD.md#ios-builds)

In Audio Configuration, choose **Find audio inputs** to list connected microphones and USB inputs while live input is off. Audio capture starts only after you choose an input and apply the change. A smaller **Target buffer (ms)** can reduce delay. If playback breaks up, increase it. The current buffer shows the size the device actually uses.

Web links in the native app open in your default browser. Audio played there does not pass through the EffeTune effects.

The native app uses **Core Audio** and native DSP by default. Choose **Standard** in **Audio Configuration** to use Web Audio. To measure native DSP performance, open **Performance Benchmark**, select **Native** under **Processing Engine**, and choose **Run Benchmarks**.

### Android app

Use Android 10 or later with an up-to-date Android System WebView. Open music files or select a folder in Music Library; Android asks which files and folders EffeTune may use. If a folder becomes unavailable, select it again in the library. Playback continues with the screen off, and notification and lock-screen controls operate the same player. Swiping EffeTune away from the recent apps screen quits it and stops playback, library sharing, and remote control.

In **Audio Configuration**, the output buffer starts near 40 ms and adapts to interruptions. For a fixed size, choose 2–12 bursts. A burst is the number of frames the device transfers at once. Smaller values reduce delay. If playback breaks up, increase the value or choose the system mixer buffer. **Restore default buffer** returns to adaptive buffering when you apply the change.

Save or share exported files through Android's file and sharing screens. Batch audio export asks for an output folder and runs while the app is open. The Android app and the web app keep separate data. Use Backup / Restore to exchange presets, impulse responses, measurements, and visualizer data (up to 256 MB); music files, the music catalog, connection credentials, and settings are not included. Effects process audio played or received by EffeTune; they do not replace the sound of other Android apps.

MIDI parameter mappings and scheduled parameter changes continue with the screen off. Keyboard and gamepad controls require the app to be open. Android supports MIDI input and output; motor-fader and LED feedback are not sent. Tap the **Remote Control** toolbar icon to allow incoming control and copy a pairing link. Keep that link private. To control another EffeTune, paste its pairing link into the **Join another EffeTune** field and tap **Join**.

Choose the setup below that matches the audio source you want to listen to.

### Music File Player Setup

- Open the EffeTune web app in your browser, or launch the EffeTune desktop app
- Open and play a music file to ensure proper playback
   - Click the **Open music files** button and select a music file
   - Or open a music file and select EffeTune as the application (desktop app only)
   - Or select Open music file... from the File menu (desktop app only)
   - Or drag the music file into the window
- For player-only use, set Input Device to None (music file player only) in Audio Configuration to avoid using a live audio input. This is the desktop app's default; saved input device selections are preserved.

[Music Player](docs/music-player.md)

### Desktop Browser Setup

The desktop app's **Browser** plays audio from websites through your current effects without a virtual audio device.

1. Click **Browser** in the header, choose **View > Browser**, or press **Ctrl+Shift+B** (**Cmd+Shift+B** on macOS). This starts browser audio processing.
2. Enter an HTTP or HTTPS address, then sign in and play music using the website's controls. An address without a scheme opens with HTTPS.
3. Switch to **Effect Pipeline** to adjust the sound. Switching views keeps browser audio playing.

Use Back, Forward, Reload, and Stop to navigate. Open **Bookmarks** to add the current page, open a saved page, rename a bookmark, or delete it. The browser menu contains **Show start page**, **Open in default browser**, **Use as start page**, and **Clear site data**. Bookmarks and the chosen start page are saved. Website sign-ins are kept separately, so you can return to a site after restarting the app. Browser pages follow the app's zoom level. Default scrollbars follow the app's theme colors; websites can supply their own scrollbar styles.

While the browser toolbar has focus, use **F5** to reload, **F6** to select the address, **Alt+Left/Right** to go back or forward, and **Alt+Home** to show the start page. These shortcuts also work within a page. With a page focused, **Ctrl/Cmd+L** selects the address, **Ctrl/Cmd+R** reloads, and **Ctrl/Cmd+D** opens Bookmarks; on macOS, **Cmd+[/]** goes back or forward. **Escape** stops a loading page. Right-click a page for navigation, a link to open it here or in your default browser or copy its address, and selected text or a text field for available editing commands. Outside the page, existing app shortcuts keep their usual functions.

Opening or returning to **Browser** automatically selects browser audio. Browser audio is mixed with your selected input device. Choose **None** for the input device to listen to browser audio alone. The Player input option does not affect Browser playback. Local music playback can continue alongside browser audio. If audio capture stops, click **Browser** again to retry. **Clear site data** signs you out of websites and clears their stored data while keeping bookmarks.

Websites that use Web MIDI see a single MIDI output named **EffeTune**. EffeTune plays what the page sends to it as live MIDI input, like a MIDI keyboard, through SoundFont Player in your effect pipeline; it never reaches your MIDI devices. From the first MIDI message the page sends, it replaces your MIDI input device until you click **Close** on the browser toolbar, leave the page, or reload it; the selected device then takes over again. Keep an instrument loaded in SoundFont Player and close Music Player, which takes priority over live MIDI input. See [Live MIDI Input](docs/plugins/others.md#live-midi-input).

Use **Close** on the browser toolbar to stop browser audio processing and return to **Effect Pipeline**. The page and browsing history are kept. Open **Browser** again to resume audio processing on the same page.

In **Settings > Config... > Browser**:

- **Start page** sets the HTTP or HTTPS address shown when Browser first opens. The field is blank by default; when blank, it opens the [EffeTune streaming guide](https://effetune.frieve.com/streaming/). **Reset** clears the field without changing the current page.
- **Open new tabs in the default browser** is enabled by default. Turn it off to open new-tab links in EffeTune's Browser instead. Separate windows, such as sign-in windows, stay inside EffeTune either way.
- **Open music files in Music Player** is off by default, so downloads are saved to a location you choose. Turn it on to open downloaded music files in Music Player instead of saving them; other files are saved as usual. When it is on, a MIDI file that a website plays with its own built-in synthesizer also opens in Music Player, and the page is muted until you leave or reload it. Control playback in Music Player. Reload the page after changing this setting.
- **User-Agent** is the browser identification sent to websites. The default identifies Browser as Chrome-compatible and includes the EffeTune name. Leave the field blank or click **Reset** to restore the default. After changing it, reload the page in Browser.

To switch effects automatically between websites, save your pipelines as presets first. Under **URL rules**, click **Add rule**, enter a website and path such as `example.com/music/*`, and select a pipeline preset. Omit `http://` or `https://`, query strings, and `#` fragments; `*` matches any text. Use the up/down buttons to set priority, then click **Save rules**. The first enabled matching rule with an available preset wins.

Rules apply while Browser audio is selected, including when you switch to another view. Saving rules, opening Browser, or navigating to a matching page can load its preset. Navigation within the same preset's rule keeps your manual adjustments. If no rule matches, your current pipeline stays unchanged.

Some websites do not allow embedded browsers, sign-in, protected playback, or audio capture. Availability depends on the website and operating system; DRM playback is not guaranteed. If sign-in is refused, try another sign-in method offered by the site or use your normal browser. Signing in there does not sign you in inside EffeTune.

### Browser Extension Setup

Process up to four Chrome or Edge tabs with separate effect pipelines, URL-based preset selection, and a selectable sample rate, without a virtual audio device. See the [Browser Extension guide](docs/browser-extension.md).

1. Install the EffeTune extension for [Chrome](https://chromewebstore.google.com/detail/effetune/fhjhnpepnhkcdggogicifibfegpbhibp) or [Edge](https://microsoftedge.microsoft.com/addons/detail/effetune/kjpcfdidpphaclfkfdahchhibgjcngdk).
2. Play audio in the tab you want to process, open EffeTune from the browser toolbar, and choose **Start on this tab**.
3. Choose **Edit pipeline** to add effects and adjust the sound.

### Streaming Service Setup

To process audio from streaming services (Spotify, YouTube Music, etc.):

In the desktop app, first try [Desktop Browser Setup](#desktop-browser-setup). To use a separate streaming app or a source that the built-in browser cannot play, the Windows desktop app can capture sound from other apps directly: in **Audio Configuration**, set **Output Device** to a device other than the Windows default output (for example, a USB DAC) and **Input Device** to **System Audio (sound from other apps)**. If **App Audio** is available in Audio Configuration on your Mac, you can select one playing app. For other setups, use the virtual audio device instructions below.

1. Prerequisites:
   - Install a virtual audio device (e.g., VB Cable, Voice Meeter, or ASIO Link Tool)
   - Configure your streaming service to output audio to the virtual audio device

2. Configuration:
   - Open the EffeTune web app in your browser, or launch the EffeTune desktop app
   - Select the virtual audio device as the input source
     - In Chrome, the first time you open it, a dialog box appears asking you to select and allow audio input
     - Open Audio Configuration from the Settings menu to choose input/output devices and audio format
   - Start playing music from your streaming service
   - Verify that audio is flowing through EffeTune
   - For more detailed setup instructions, see the [FAQ](docs/faq.md)

### Physical Audio Source Setup

To use EffeTune with CD players, network players, or other physical sources:

- Connect your audio interface to your computer
- Open the EffeTune web app in your browser, or launch the EffeTune desktop app
- Select your audio interface as the input and output source
   - In Chrome, the first time you open it, a dialog box appears asking you to select and allow audio input
   - Open Audio Configuration from the Settings menu to choose input/output devices and audio format
- Your audio interface now functions as a multi-effects processor:
   * Input: Your CD player, network player, or other audio source
   * Processing: Real-time effects through EffeTune
   * Output: Processed audio to your amplifier or speakers

### Desktop audio drivers

In the desktop app, open **Settings > Audio Configuration** and choose a **Driver**. New settings profiles use **WASAPI** on Windows, **Core Audio** on macOS, and **PulseAudio** on Linux (**ALSA** if PulseAudio is unavailable). These drivers connect directly to audio devices, run DSP natively, and support inputs with three or more channels. If your current profile uses **Standard**, you can switch here and review your input and output selections before applying the change.

Set **Sample Rate** for your effects as usual. EffeTune converts the processed audio when your output device uses a different rate. Small rounding differences can change the exact sample values compared with **Standard**.

With a native driver, choose **Resampling quality** below **Sample Rate**. The default **Standard** is sufficient across the audible range. In conversion tests, **High**, **Very High**, and **Maximum** reduced signal components in their filters’ rejection band by at least 120 dB, 150 dB, and 180 dB, respectively. With **Maximum**, filter leakage and interpolation artifacts stayed below the overall rounding noise of full-scale 32-bit floating-point test signals. Higher levels use more CPU and add latency when conversion runs.

The setting applies to playback and live input, including when EffeTune converts audio to keep clocks in sync at the same sample rate. When EffeTune plays a WAV or FLAC file directly with **Gapless Playback** enabled, it skips conversion if the file, processing, and output device rates all match. Audio sent to network speakers uses separate sample rate conversion.

For live input, reduce the buffer to hear changes sooner. If playback crackles or drops out, raise it one step. Core Audio offers 16–4096 frames and starts at 512. WASAPI offers 3–80 ms and starts at 50 ms. PulseAudio offers 5–80 ms and starts at 40 ms. With ALSA, choose 32–4096 frames per period and 2–8 periods per buffer. The default is 512 frames × 3 periods. The device can round the request. The dialog shows the current output buffer in frames and milliseconds. Choose **Restore default buffer**, then **Apply**, to restore the selected driver’s defaults.

On Windows, choose WASAPI and enable **Exclusive mode** under **Output Device** to send WASAPI output directly to the device, bypassing the Windows mixer and sample rate conversion. This option is off by default. EffeTune uses the processing sample rate if the device supports it. Otherwise, EffeTune converts to the nearest supported higher rate or, if all supported rates are lower, the highest supported rate. EffeTune holds the device exclusively even when playback is idle, so other apps and system sounds cannot play through it. Windows volume may have no effect. If the device won't open, close other apps using it and check **Allow applications to take exclusive control of this device** in the Windows sound settings for that device.

If a 64-bit ASIO® driver for your audio interface or DAC is installed on Windows, you can choose **ASIO** under **Driver** and select it under **Output Device**. For input, choose the same ASIO device, another Windows input such as a USB microphone, or **System Audio (sound from other apps)**. The buffer size follows the setting in the ASIO driver. To change it, apply your ASIO selection, reopen **Audio Configuration**, and choose **ASIO Control Panel**.

EffeTune uses the channels that the operating system reports for the selected input device. To capture up to 16 channels together, choose an interface that your operating system lists as a single multichannel device. Enable **Audio input even when using Player** to mix the input with the music player. On Windows, **System Audio (sound from other apps)** requires an output device different from the Windows default, except with ASIO.

To use channels other than the first ones, such as outputs 3 and 4 of an audio interface, choose **Choose Channels** under **Input Device** or **Output Channels**. This is available with every driver except **Standard**, after you select a specific device and apply it. EffeTune remembers the choice for each device. If a chosen channel is no longer available, that input or output stays silent until you choose the channels again.

On macOS 15 or later, if **App Audio** appears under **Input Device** with **Core Audio** selected, you can listen to one app through EffeTune. Start playback in that app and select the same stereo output device in EffeTune. If you change the driver or output, choose **Apply** and reopen **Audio Configuration** first. Choose **App Audio**, select the **Target app**, and choose **Apply**. Allow system audio recording if macOS asks. Other apps keep playing normally.

EffeTune remembers the selected app after a reload or restart. It waits if the app closes or its audio is unavailable, then resumes processing automatically when the app plays on the same stereo output as EffeTune. Opening or closing **Browser** keeps the selection.

If you change your mind while connecting, choose **Cancel connection**. To hear the original sound and clear the saved selection, choose **Stop capture** or switch to a different **Input Device**.

If audio does not start, choose **Reset Audio** or return to **Standard**. On macOS, allow microphone access for EffeTune when prompted if you want to use a hardware input.

ASIO is a registered trademark of Steinberg Media Technologies GmbH.

### VST 3 and Audio Unit plug-ins

With a native audio driver, the desktop app can run the VST 3 effects and VST 3 instruments installed on your computer in the effect pipeline. Found plug-ins appear in the effect list under categories such as **VST 3: EQ** for effects and **VST 3 Instruments: Synth** for instruments, based on the category each plug-in declares. Choose **Editor** on a node to open the plug-in's own window. Use **Settings > VST 3 Plug-ins...** (on macOS: **Settings > VST 3 / Audio Unit Plug-ins...**) to add plug-in folders, **Rescan**, and **Retry** plug-ins that failed to load. See [VST 3 Plug-ins](docs/vst3.md) for details.

On macOS with **Core Audio**, you can also add Audio Unit effects and instruments, grouped by manufacturer. Open **Settings > VST 3 / Audio Unit Plug-ins...** to scan for plug-ins or retry one that could not load. See [Audio Unit Plug-ins](docs/au.md).

VST is a registered trademark of Steinberg Media Technologies GmbH.

## Usage

The desktop app opens maximized on first launch. On subsequent launches, it restores the window's previous size, position, and maximized state.

On your first launch, a short tour shows you where to play music, add effects, and adjust your sound. You can reopen it anytime with **Take the tour** in the settings menu, the desktop app's **Help** menu, or **More** on mobile.

### Building Your Effect Chain

1. Available effects are listed on the left side of the screen
   - Use the search button next to "Available Effects" to filter effects
   - Type any text to find effects by name or category
   - Press ESC to clear the search
2. Drag effects from the list to the Effect Pipeline area
   - On mobile, open the Effects tab and tap the + button to add effects from the full-screen list
3. Effects are processed in order from top to bottom
4. Drag the handle (⋮) or click the ▲▼ buttons to reorder the effects
   - For Section effects: Shift+click the ▲▼ buttons to move entire sections (from one Section to the next Section, pipeline beginning, or end of pipeline)
5. Click an effect's name to expand/collapse its settings
   - Shift+click on a Section effect to collapse/expand all effects within that section
   - Shift+click on other effects to collapse/expand all effects except for the Analyzer category
   - Ctrl+click to collapse/expand all effects
   - On mobile, open the Effects tab and choose **Collapse all** or **Expand all** from **More**
6. Use the ON button to bypass individual effects
7. Click the ? button to open its detailed documentation in a new tab
8. Remove effects using the × button
   - For Section effects: Shift+click the × button to remove entire sections
9. Click the routing button to set the channels to be processed and the input and output busses
   - [More about bus functions](docs/bus-function.md)
10. Click an effect's Effect Presets button to save or apply settings for that effect only

Click the padlock next to × to lock or unlock an effect's settings. Locking prevents changes through its parameter controls, reset, Effect Presets, and routing. Audio processing, ON/OFF, reordering, collapsing, and removal remain available. Collapsed and locked states are saved and restored with the pipeline, including pipeline presets and the last session. The padlock is yellow while locked and blinks if you try to edit. Graph readouts and display tabs remain available.

### Browsing Your Music Library

You can organize the music files stored on your device in a library.

1. Open **Music Library** from the PC header, the mobile **Library** tab, or **View > Music Library** in the desktop app.
2. Select **Add Music Folder** to index a folder of music files. External CUE sheets can divide WAV or FLAC album files in the same folder into individual tracks.
3. Browse **Tracks**, **Albums**, **Artists**, **Genres**, **Subfolders**, **Folders**, **Recently Added**, or **Playlists**, and use **Search library** to filter your collection.
4. Use **Play** to listen through the current effect pipeline, or use **Play Next**, **Add to Queue**, and **Add to Playlist** to manage playback.
5. Use **Rescan** after changing files, and **Reconnect** if a browser or folder permission is lost.
   - [More about Music Library](docs/music-library.md)

### Visualizer

You can enjoy visualizations based on the music that is playing.

Open **Visualizer** from the PC header, the mobile **Visualizer** tab, or the desktop **View** menu. Choose a built-in layout or select **Edit** to arrange audio graphs, artwork, and track information. Changes take effect immediately and return at the next launch; use the preset dialog to save a named copy. Hover over or tap the display and select **⛶** to fill the app window. See the [Visualizer guide](docs/visualizer.md) for editing, effects, and display options.

### Using Presets

You can save and load the effect pipelines you create.

Click the **Pipeline Presets** button in the Effect Pipeline header to open the preset dialog.

1. Load a preset by selecting it from the saved preset list. This restores the complete effect chain, including effect order, settings, and ON/OFF states.
2. Save the current effect chain by entering a name and selecting **Save**.
3. Rename a saved preset with its rename button.
4. Select one or more saved presets, then choose **Delete Selected** and confirm to remove them.
5. Press Ctrl+S (or Cmd+S on macOS) to open the dialog with the current preset name ready to edit.

Each effect also has its own **Effect Presets** button. It opens system presets when the effect provides them and lets you save, rename, load, or remove your own settings for that effect. Effect presets change only that effect's parameters; they do not change its ON/OFF state or routing.

Every preset dialog shows a search box at the top when its list is long. Type part of a name to narrow the list as you type.

The existing `.effetune_preset` file import, export, and sharing features continue to use complete effect-chain presets.

For finished stereo mixes, **System Presets > Mastering** offers ten genre-based chains, including a heavily compressed **J-Pop Dense** preset. See [Mastering Presets](docs/mastering-presets.md) for choosing a chain, adjusting input level, and exporting processed audio.

### Common Effect Controls

- For fine slider adjustment, hold Shift while dragging; the value changes by one minimum step at a time
   - For sliders with both negative and positive values, the fill extends from 0 to the current value. Ratio sliders use 1.0 as their starting point.
- On supported frequency and note graphs, drag along the graph's axis to preview the selected frequency through the effect chain. In **Config > General > Frequency Preview Sound**, choose **Sine Wave** (default, -12 dB) or **Band-pass Noise**, which plays noise centered on that frequency. Note Spectrogram, Pitch Meter, Chroma Spiral, and piano-key displays always use a sine wave. Piano-key displays snap to the nearest semitone; dragging over a key previews that key's pitch

[Control effect parameters with MIDI, gamepads, or the keyboard](docs/controller-mapping.md)

### Using Section Features

You can group multiple effects and control them together.

1. Section Effect Usage:
   - Add a Section effect at the beginning of a group of effects
   - Enter a descriptive name in the Comment field
   - Toggling the Section ON/OFF bypasses or restores that section while preserving each effect's own ON/OFF state
   - Use multiple Section effects to organize your effect chain into logical groups
   - [More about control effects](docs/plugins/control.md)

### Using AB Pipeline Features

You can switch between two effect pipelines to compare how they sound.

1. AB Pipeline Overview:
   - EffeTune can maintain two separate effect pipelines: Pipeline A and Pipeline B
   - At startup, only Pipeline A is loaded; Pipeline B is created when needed
   - All processing, saving, loading, and editing operations work on the currently selected pipeline

2. AB Toggle Button:
   - Located to the right of the Effect Pipeline header
   - Shows "A" by default (Pipeline A active)
   - Click to switch between Pipeline A and Pipeline B
   - If Pipeline B doesn't exist when toggling, Pipeline A's settings are copied to Pipeline B

3. AB Menu (Dropdown Button):
   - Located to the right of the AB toggle button
   - "A → B": Copy Pipeline A settings to Pipeline B and switch to Pipeline B
   - "B → A": Copy Pipeline B settings to Pipeline A and switch to Pipeline A

4. Double Blind Test:
   - Compare Pipeline A and Pipeline B by ear without knowing which one is playing
   - Run an ABX test to check whether you can really tell the two pipelines apart, or an A/B preference test to find out which one you prefer, with a statistical significance check
   - Open it from the ▼ pipeline menu to the right of the AB toggle button (also available from the File menu in the desktop app)
   - [More about the Double Blind Test](docs/double-blind-test.md)

### Effect Selection and Keyboard Shortcuts

1. Effect Selection Methods:
   - Click on effect headers to select individual effects
   - Hold Ctrl while clicking to select multiple effects
   - Click on empty space in the Pipeline area to deselect all effects

2. Keyboard Shortcuts:
   - Ctrl + Z: Undo
   - Ctrl + Y: Redo
   - Ctrl + S: Save the current pipeline
   - Ctrl + Shift + S: Save current pipeline as
   - Ctrl + X: Cut selected effects
   - Ctrl + C: Copy selected effects
   - Ctrl + V: Paste effects from clipboard
   - Ctrl + F: Search for effects
   - Ctrl + A: Select all effects in the pipeline
   - Delete: Delete selected effects
   - ESC: Deselect all effects
   - T: Toggle between Pipeline A and Pipeline B
   - A: Switch to Pipeline A
   - B: Switch to Pipeline B

3. Keyboard Shortcuts (when using the player):
   - Space: Play/Pause
   - Ctrl + → or N: Next track
   - Ctrl + ← or P: Previous track
   - Shift + → or F or .: Fast-forward 10 seconds
   - Shift + ← or R or ,: Rewind 10 seconds
   - Ctrl + M: Toggle Repeat mode
   - Ctrl + H: Toggle Shuffle mode
   - T: Toggle Pipeline A/B
   - A: Switch to Pipeline A
   - B: Switch to Pipeline B

### Processing Audio Files

You can apply the effect chain to music files and save the processed audio as new files.

1. File Drop or File Specification Area:
   - A dedicated drop area is always visible below the Effect Pipeline
   - Supports single or multiple audio files
   - Files are processed using the current Pipeline settings
   - Effects are processed at the Pipeline's sample rate; any output sample-rate conversion happens afterward

2. Processing Status:
   - Progress bar shows current processing status
   - Processing time depends on file size and effect chain complexity

3. Download or Save Options:
   - In **Settings > Config > Offline file output**, choose WAV or FLAC, plus its sample rate and quality. For FLAC, choose 16-bit or 24-bit lossless encoding. The default is WAV at 96 kHz with 24-bit PCM
   - Formats have different channel limits. EffeTune stops with guidance instead of automatically downmixing a file that exceeds the selected format's limit
   - For multiple files, select an output folder before processing begins; each file is saved directly to that folder as it completes
   - On older browsers without folder selection support, multiple files are packaged into a ZIP file for download

### Sharing Effect Chains

You can share your effect chain configuration with other users.
1. After setting up your desired effect chain, click the "Share" button in the top-right corner of the Effect Pipeline area
2. The web app URL will be automatically copied to your clipboard. In the Android app, Android's sharing screen opens instead so you can choose where to send it
3. Share the copied URL with others - they can recreate your exact effect chain by opening it
4. Shared URLs store the effect settings needed for reproduction; the web app also restores your normal working state from browser storage
5. In the desktop app version, export the settings to an `.effetune_preset` file from the File menu
6. Share the exported `.effetune_preset` file. The `.effetune_preset` file can also be loaded by dragging it into the web app window

### Backing Up and Restoring Saved Data

Open **Settings > Backup / Restore** to move saved pipeline presets, effect presets, impulse responses, and measurements between the web app, desktop app, and browser extension. In the web and desktop apps, named Visualizer presets can also be included. Selecting a preset automatically selects any measurement or impulse-response data it uses.

**Include measurement data** and **Include impulse response data** are enabled by default so backups are self-contained. Turn either option off only when the destination already has the matching measurement or impulse-response files. Restored impulse responses are added to EffeTune's **Impulse Response Library**. Restoring a backup does not change the current pipeline, volume, selected preset, device settings, Music Library, or extension URL rules. Each `.effetune_backup` file supports up to 256 MB; split larger backups into separate files if needed. If restoration stops, completed items remain and you can safely restore the same file again.

Before sharing a backup, review the selection: it can contain preset names and comments, original impulse-response files, and measurement details. Music files, Music Library data, application preferences, device choices, URL rules, credentials, and an unsaved current pipeline are not included.

### Application Settings

Open **Settings > Config...** to choose **Language**, set **Startup view:** (`Effect Pipeline (Default)`, `Music Library`, or `Visualizer`), configure **Effect Pipeline at startup:**, and select a **Theme** (`Graphite`, `Paper`, `Midnight`, `Ember`, or `Mint`). When **Startup view:** is set to **Music Library**, you can also choose which library category opens first. In the desktop app, you can also select **Browser** as the startup view.

In the header, use the **Settings** gear in the Desktop layout or the three-dot menu in the Mobile layout. Then go to **Config > Display > Layout** and choose **Desktop**, **Mobile**, or **Auto**. **Desktop** and **Mobile** keep that layout at every window width. **Auto** switches to Mobile at widths of 1158 CSS pixels or less and to Desktop above that, including when you resize the window. The default is **Desktop** in the desktop app and **Auto** on the web and Android.

To keep separate desktop settings, add a settings name when launching EffeTune. For example, on Windows:

```text
EffeTune.exe --settings-name=Headphones
EffeTune.exe --settings-name=Speakers
```

Each name starts with default settings and restores its own audio devices, effect pipeline, and display and startup settings on later launches. Put names containing spaces in quotes, such as `--settings-name="Living room"`. Omit the option to use your usual settings. Measurements, saved presets, and music, IR, and instrument libraries use the same storage regardless of the settings name. Close the app using measurement data before opening that data in another EffeTune instance.

Different settings names can run at the same time. **Startup > Allow multiple instances** also allows several windows using the same settings name; it is off by default. After changing it, close all EffeTune windows and restart the app. Windows using the same settings name share saved settings.

For **Effect Pipeline columns**, choose **Manual** to adjust the column count with the +/− buttons, or **Automatic** (default) to fit the columns alongside the effect list within the window width. Automatic mode adjusts the column count when you resize the window.

The Microsoft Store edition receives updates through Microsoft Store. In **Settings > Config...**, use **Open Microsoft Store updates** to check for updates and **Open Windows startup settings** to choose whether EffeTune starts automatically. This edition stores its settings and Browser sign-ins separately from other desktop editions.

### Acoustic Measurement

Measure your audio system with a microphone to inspect frequency response, impulse response, distortion, and decay, and create a correction EQ that can be imported into EffeTune; see [Acoustic Measurement](docs/measurement.md) and the [Pipeline Analyzer guide](docs/pipeline-analyzer.md).

Use a phone’s motion sensor to measure vibration on a speaker or shelf and compare results before and after adding isolation.

### Room Tuning

Compare speaker and seat positions and acoustic treatments before moving them with [Room Tuning](docs/room-tuning.md).

### Audio Reset

If you experience audio issues (dropouts, glitches):
1. Choose "Reset Audio" from the Settings menu or mobile overflow menu. In the desktop app, you can also select Reload from the View menu
2. The audio pipeline will be rebuilt automatically
3. Your effect chain configuration will be preserved

### Network Music and Remote Control

**Desktop and Android apps:** Browse network music servers, including Subsonic / OpenSubsonic, share selected music folders, and choose this device, an OpenHome player, or a UPnP AV / DLNA player for playback. An EffeTune player's effects can be edited in the same window after pairing. Sharing and incoming remote control start disabled. See [network music and remote control](docs/openhome.md). UPnP AV / DLNA reception (and AirPlay in the desktop app) can also be enabled to listen to music sent from other devices through this device’s effects.

The PWA can play a registered EffeTune desktop or Android app’s shared music and permitted network libraries through this device’s effects, or control a permitted network player. Direct Subsonic connections are also available. See [PWA setup and playback](docs/openhome.md#pwa) for browser and connection requirements.

### Control EffeTune with an AI Assistant (MCP)

Codex or Claude Code can set up MCP and then help you add effects, adjust their settings, and load or save presets in the EffeTune desktop app. Use an agent that can run commands on your computer.

1. In the EffeTune desktop app, open **Settings > Remote Control...**, turn on **Allow remote control**, and select **Copy link**.
2. Paste the prompt below into your AI agent, replacing the placeholder with the copied link:

```text
Set up EffeTune MCP following the official guide below.
https://github.com/Frieve-A/effetune/blob/main/mcp/README.md
Pairing link: <paste the copied link here>
```

After setup, follow any restart instructions, then try asking, "Show my current effects." Keep the pairing link private; if you select **New token** or change the port, repeat setup with the new link.

Add songs to the paired EffeTune app's Music Library, then ask, "Play [song]." The assistant checks that app's library first and plays through its player by default; you do not need to share its music folder. To use another library or player, name it in your request: "Find [song] in [library] and play it on [player]." If another EffeTune device supplies the music, share its folder there first.

## Common Effect Combinations

Here are some popular effect combinations to enhance your listening experience:

### Headphone Enhancement
1. Stereo Blend -> RS Reverb
   - Stereo Blend: Adjusts stereo width for comfort (60-100%)
   - RS Reverb: Adds subtle room ambience (10-20% mix)
   - Result: More natural, less fatiguing headphone listening

### Vinyl Simulation
1. Wow Flutter -> Noise Blender -> Saturation
   - Wow Flutter: Adds gentle pitch variation
   - Noise Blender: Creates vinyl-like atmosphere
   - Saturation: Adds analog warmth
   - Result: Authentic vinyl record experience

### FM Radio Style
1. Multiband Compressor -> Stereo Blend
   - Multiband Compressor: Creates that "radio" sound
   - Stereo Blend: Adjusts stereo width for comfort (100-150%)
   - Result: FM-radio-style polished sound

### Lo-Fi Character
1. Bit Crusher -> Simple Jitter -> RS Reverb
   - Bit Crusher: Reduces bit depth for retro feel
   - Simple Jitter: Adds digital imperfections
   - RS Reverb: Creates atmospheric space
   - Result: Classic lo-fi aesthetic

## Troubleshooting and FAQ

If you encounter any issues, please refer to the [Troubleshooting and FAQ](docs/faq.md).
If the problem persists, report it through [GitHub Issues](https://github.com/Frieve-A/effetune/issues).
When available, attach the diagnostic information file described in the FAQ.

## Available Effects

| Category | Effect | Description | Documentation |
|-----------|--------|-------------|---------------|
| Analyzer  | Analog Meter | Shows channel levels on a needle meter with VU, PPM, peak, and loudness scales | [Details](docs/plugins/analyzer.md#analog-meter) |
| Analyzer  | Chroma Spiral | Shows frequency components by note and octave on a spiral | [Details](docs/plugins/analyzer.md#chroma-spiral) |
| Analyzer  | Level Meter | Displays audio level with peak hold | [Details](docs/plugins/analyzer.md#level-meter) |
| Analyzer  | Note Spectrogram | Shows estimated pitches over time as a scrolling piano roll | [Details](docs/plugins/analyzer.md#note-spectrogram) |
| Analyzer  | Oscilloscope | Real-time waveform visualization | [Details](docs/plugins/analyzer.md#oscilloscope) |
| Analyzer  | Pitch Meter | Tracks one fundamental pitch and its tuning over time | [Details](docs/plugins/analyzer.md#pitch-meter) |
| Analyzer  | Rhythm Analyzer | Shows tempo and hit timing by frequency band or drum class | [Details](docs/plugins/analyzer.md#rhythm-analyzer) |
| Analyzer  | Spectrogram | Shows frequency spectrum changes over time | [Details](docs/plugins/analyzer.md#spectrogram) |
| Analyzer  | Spectrum Analyzer | Shows the strength of bass, mids, and treble in real time | [Details](docs/plugins/analyzer.md#spectrum-analyzer) |
| Analyzer  | Stereo Meter | Visualizes stereo balance and channel correlation | [Details](docs/plugins/analyzer.md#stereo-meter) |
| Analyzer  | Tuning Meter | Estimates the tuning of mixed music, such as A4 = 440 Hz or 442 Hz | [Details](docs/plugins/analyzer.md#tuning-meter) |
| Audio Unit / Audio Unit Instruments | (your installed plug-ins) | Runs your installed Audio Unit effects and instruments on macOS with Core Audio. | [Details](docs/au.md) |
| Basics    | Bass Management | Redirects low frequencies to one or more subwoofers and sums LFE with main-channel bass | [Details](docs/plugins/basics.md#bass-management) |
| Basics    | Channel Divider | Splits stereo signal into frequency bands and routes each band to separate stereo output pairs | [Details](docs/plugins/basics.md#channel-divider) |
| Basics    | DC Offset | DC offset adjustment | [Details](docs/plugins/basics.md#dc-offset) |
| Basics    | FIR Crossover | FIR crossover that routes steeply separated frequency bands to stereo output pairs | [Details](docs/plugins/basics.md#fir-crossover) |
| Basics    | Matrix | Routes and mixes audio channels with flexible control | [Details](docs/plugins/basics.md#matrix) |
| Basics    | MultiChannel Panel | Control panel for multiple channels with volume, mute, solo and delay | [Details](docs/plugins/basics.md#multichannel-panel) |
| Basics    | Mute | Completely silences the audio signal | [Details](docs/plugins/basics.md#mute) |
| Basics    | Polarity Inversion | Signal polarity inversion | [Details](docs/plugins/basics.md#polarity-inversion) |
| Basics    | Stereo Balance | Stereo channel balance control | [Details](docs/plugins/basics.md#stereo-balance) |
| Basics    | Volume | Basic volume control | [Details](docs/plugins/basics.md#volume) |
| Delay     | Delay          | Standard delay effect                                   | [Details](docs/plugins/delay.md#delay) |
| Delay     | Time Alignment | Fine-tunes playback timing for speaker and listening-position alignment | [Details](docs/plugins/delay.md#time-alignment) |
| Dynamics  | Attack Tonal Balance | Balances short attacks and sustained tonal structure | [Details](docs/plugins/dynamics.md#attack-tonal-balance) |
| Dynamics  | Auto Leveler | Automatic volume adjustment based on LUFS measurement for consistent listening experience | [Details](docs/plugins/dynamics.md#auto-leveler) |
| Dynamics  | Brickwall Limiter | Limits signal peaks to prevent digital clipping | [Details](docs/plugins/dynamics.md#brickwall-limiter) |
| Dynamics  | Compressor | Smooths sudden loud passages for more comfortable listening | [Details](docs/plugins/dynamics.md#compressor) |
| Dynamics  | Expander | Restores dynamic contrast by making below-threshold quiet sounds quieter | [Details](docs/plugins/dynamics.md#expander) |
| Dynamics  | Gate | Reduces low-level sound during gaps or quiet sections | [Details](docs/plugins/dynamics.md#gate) |
| Dynamics  | Multiband Compressor | 5-band volume balancing for a steady, radio-like listening sound | [Details](docs/plugins/dynamics.md#multiband-compressor) |
| Dynamics  | Multiband Expander | 5-band expander for restoring natural contrast in overly flat recordings | [Details](docs/plugins/dynamics.md#multiband-expander) |
| Dynamics  | Multiband Transient | Shapes attack and sustain separately across bass, mid, and treble ranges | [Details](docs/plugins/dynamics.md#multiband-transient) |
| Dynamics  | Power Amp Sag | Simulates power amplifier voltage sag under high load conditions | [Details](docs/plugins/dynamics.md#power-amp-sag) |
| Dynamics  | Transient Shaper | Adjusts the punch and body of music by shaping attacks and sustain | [Details](docs/plugins/dynamics.md#transient-shaper) |
| EQ        | 15Band GEQ | 15-band graphic equalizer | [Details](docs/plugins/eq.md#15band-geq) |
| EQ        | 15Band PEQ | 15-band parametric equalizer for detailed listening tone adjustment | [Details](docs/plugins/eq.md#15band-peq) |
| EQ        | 5Band Dynamic EQ | 5-band dynamic equalizer with threshold-based frequency adjustment | [Details](docs/plugins/eq.md#5band-dynamic-eq) |
| EQ        | 5Band FIR PEQ | Five-band parametric tone shaping implemented as a minimum- or linear-phase FIR filter | [Details](docs/plugins/eq.md#5band-fir-peq) |
| EQ        | 5Band PEQ | Flexible 5-band equalizer for shaping bass, mids, and treble | [Details](docs/plugins/eq.md#5band-peq) |
| EQ        | Band Pass Filter | Focus on specific frequencies | [Details](docs/plugins/eq.md#band-pass-filter) |
| EQ        | Comb Filter | Adds phasey, hollow, or metallic coloration | [Details](docs/plugins/eq.md#comb-filter) |
| EQ        | Earphone Cable Sim | Helps check how small normal earphone-cable response shifts usually are | [Details](docs/plugins/eq.md#earphone-cable-sim) |
| EQ        | Group Delay EQ | Adjusts the delay of each frequency band without changing the tone | [Details](docs/plugins/eq.md#group-delay-eq) |
| EQ        | Group Delay PEQ | Five-band parametric control of per-frequency delay without changing the tone | [Details](docs/plugins/eq.md#group-delay-peq) |
| EQ        | Harmonic EQ | Adjusts existing fundamental and harmonic components by harmonic order | [Details](docs/plugins/eq.md#harmonic-eq) |
| EQ        | Headphone EQ | FIR correction of headphones from a measurement curve toward a target curve | [Details](docs/plugins/eq.md#headphone-eq) |
| EQ        | Hi Pass Filter | Remove unwanted low frequencies with precision | [Details](docs/plugins/eq.md#hi-pass-filter) |
| EQ        | Lo Pass Filter | Remove unwanted high frequencies with precision | [Details](docs/plugins/eq.md#lo-pass-filter) |
| EQ        | Loudness Equalizer | Frequency balance correction for low-volume listening | [Details](docs/plugins/eq.md#loudness-equalizer) |
| EQ        | Narrow Range | Combination of high-pass and low-pass filters | [Details](docs/plugins/eq.md#narrow-range) |
| EQ        | Room EQ      | FIR correction from saved room measurements | [Details](docs/plugins/eq.md#room-eq)      |
| EQ        | Tilt EQ      | Tilt equalizer for quick tone shaping | [Details](docs/plugins/eq.md#tilt-eq)      |
| EQ        | Tonal Balance EQ | Automatically corrects the long-term tonal balance toward a music-style target | [Details](docs/plugins/eq.md#tonal-balance-eq) |
| EQ        | Tone Control | Three-band tone control | [Details](docs/plugins/eq.md#tone-control) |
| Lo-Fi     | AM Radio Simulator | Passes music through a modeled AM broadcast and receiver chain | [Details](docs/plugins/lofi.md#am-radio-simulator) |
| Lo-Fi     | Bit Crusher | Bit depth reduction and zero-order hold effect | [Details](docs/plugins/lofi.md#bit-crusher) |
| Lo-Fi     | Cassette Artifacts | Records music onto a modeled compact cassette and plays it back through a Type I/II/IV deck with Dolby B/C | [Details](docs/plugins/lofi.md#cassette-artifacts) |
| Lo-Fi     | Digital Error Emulator | Simulates various digital audio transmission errors and vintage digital equipment characteristics | [Details](docs/plugins/lofi.md#digital-error-emulator) |
| Lo-Fi     | DSD64 IMD Simulator | Simulates audible intermodulation distortion from DSD64 ultrasonic noise | [Details](docs/plugins/lofi.md#dsd64-imd-simulator) |
| Lo-Fi     | FM Radio Simulator | Passes music through a physically simulated FM broadcast and receiver chain | [Details](docs/plugins/lofi.md#fm-radio-simulator) |
| Lo-Fi     | G.726 Simulator | Simulates an ITU-T G.726 speech-codec encode/decode round trip with an optional noisy radio link | [Details](docs/plugins/lofi.md#g726-simulator) |
| Lo-Fi     | GSM-FR Simulator | Simulates a 13 kbit/s GSM-FR speech-codec encode/decode round trip over a radio link with frame erasure concealment | [Details](docs/plugins/lofi.md#gsm-fr-simulator) |
| Lo-Fi     | Hum Generator | Adds controllable 50/60 Hz electrical hum ambience for vintage/lo-fi listening | [Details](docs/plugins/lofi.md#hum-generator) |
| Lo-Fi     | MD Simulator | Simulates a MiniDisc-era ATRAC encode and decode round trip | [Details](docs/plugins/lofi.md#md-simulator) |
| Lo-Fi     | MP3 Codec Simulator | Simulates a clean low-bitrate MPEG Layer III encode/decode round trip | [Details](docs/plugins/lofi.md#mp3-codec-simulator) |
| Lo-Fi     | Noise Blender | Adds adjustable background noise texture for lo-fi ambience | [Details](docs/plugins/lofi.md#noise-blender) |
| Lo-Fi     | SBC Codec Simulator | Simulates a Bluetooth A2DP SBC encode/decode round trip with optional link packet loss and concealment | [Details](docs/plugins/lofi.md#sbc-codec-simulator) |
| Lo-Fi     | Simple Jitter | Digital jitter simulation | [Details](docs/plugins/lofi.md#simple-jitter) |
| Lo-Fi     | SW Radio Simulator | Passes music through a modeled shortwave broadcast, ionospheric path, and receiver chain | [Details](docs/plugins/lofi.md#sw-radio-simulator) |
| Lo-Fi     | Tape Artifacts | Records music onto a modeled reel-to-reel tape and plays it back | [Details](docs/plugins/lofi.md#tape-artifacts) |
| Lo-Fi     | TV Audio Simulator | Passes music through modeled analogue and NICAM television broadcast sound paths | [Details](docs/plugins/lofi.md#tv-audio-simulator) |
| Lo-Fi     | Vinyl Artifacts | Adds vinyl-style pops, crackle, hiss, rumble, and stereo noise bleed | [Details](docs/plugins/lofi.md#vinyl-artifacts) |
| Lo-Fi     | Vinyl Simulator | Cuts the input into a modeled groove and plays it back with a physical stylus model | [Details](docs/plugins/lofi.md#vinyl-simulator) |
| Modulation | Auto Filter | Sweeps a resonant filter with an LFO or the music's amplitude envelope | [Details](docs/plugins/modulation.md#auto-filter) |
| Modulation | Auto Pan | Moves stereo-pair level smoothly across the listening field | [Details](docs/plugins/modulation.md#auto-pan) |
| Modulation | Chorus | Adds moving delayed voices for chorus, ensemble, flanging, or vibrato | [Details](docs/plugins/modulation.md#chorus) |
| Modulation | Doppler Distortion | Simulates natural, dynamic changes in sound caused by subtle speaker cone movements | [Details](docs/plugins/modulation.md#doppler-distortion) |
| Modulation | Frequency Shifter | Translates frequencies, applies ring modulation, or creates a barber-pole shift | [Details](docs/plugins/modulation.md#frequency-shifter) |
| Modulation | Just Intonation | Retunes practice recordings and MIDI accompaniments toward just intonation | [Details](docs/plugins/modulation.md#just-intonation) |
| Modulation | Mode Swap | Lets you hear the same recording in major and minor | [Details](docs/plugins/modulation.md#mode-swap) |
| Modulation | Phaser | Creates moving peaks and notches with classic or barber-pole sweeps | [Details](docs/plugins/modulation.md#phaser) |
| Modulation | Pitch Correction | Corrects the pitch of individual notes in recordings and chords | [Details](docs/plugins/modulation.md#pitch-correction) |
| Modulation | Pitch Shifter | Raises or lowers music pitch without changing tempo | [Details](docs/plugins/modulation.md#pitch-shifter) |
| Modulation | Pitch Shifter HQ | Raises or lowers pitch with fewer phase artifacts for careful listening | [Details](docs/plugins/modulation.md#pitch-shifter-hq) |
| Modulation | Rotary Speaker | Combines independent horn and drum motion for a rotary-speaker effect | [Details](docs/plugins/modulation.md#rotary-speaker) |
| Modulation | Swing | Adjusts swing strength and timing without changing pitch | [Details](docs/plugins/modulation.md#swing) |
| Modulation | Tremolo | Volume-based modulation effect | [Details](docs/plugins/modulation.md#tremolo) |
| Modulation | Wow Flutter | Adds subtle tape or record-style pitch wavering for vintage character | [Details](docs/plugins/modulation.md#wow-flutter) |
| Resonator | Adaptive Prediction | Learns audio predictions to extract residuals or create evolving resonance | [Details](docs/plugins/resonator.md#adaptive-prediction) |
| Resonator | Horn Resonator | Horn resonance simulation with customizable dimensions | [Details](docs/plugins/resonator.md#horn-resonator) |
| Resonator | Horn Resonator Plus | Smoother horn-speaker resonance for natural listening color | [Details](docs/plugins/resonator.md#horn-resonator-plus) |
| Resonator | Modal Resonator | Frequency resonance effect with up to 5 resonators | [Details](docs/plugins/resonator.md#modal-resonator) |
| Restoration | Click Remover | Repairs short clicks, crackles, pops, and dropouts | [Details](docs/plugins/restoration.md#click-remover) |
| Restoration | Clip Restorer | Restores peaks flattened by hard clipping | [Details](docs/plugins/restoration.md#clip-restorer) |
| Restoration | Hum Remover | Removes steady electrical hum and its harmonics | [Details](docs/plugins/restoration.md#hum-remover) |
| Restoration | Noise Reduction | Reduces steady background noise while preserving the music | [Details](docs/plugins/restoration.md#noise-reduction) |
| Reverb    | Dattorro Plate Reverb | Classic plate reverb based on Dattorro algorithm | [Details](docs/plugins/reverb.md#dattorro-plate-reverb) |
| Reverb    | FDN Reverb | Feedback Delay Network reverb with rich, dense reverb textures | [Details](docs/plugins/reverb.md#fdn-reverb) |
| Reverb    | IR Reverb | Convolution reverb using imported room and equipment impulse responses | [Details](docs/plugins/reverb.md#ir-reverb) |
| Reverb    | Room Tuning Reverb | Hear the predicted reverb at the main seat in a saved room | [Details](docs/plugins/reverb.md#room-tuning-reverb) |
| Reverb    | RS Reverb | Random scattering reverb with natural diffusion | [Details](docs/plugins/reverb.md#rs-reverb) |
| Saturation| Bandwidth Extender | Generates high-frequency content above a detected or specified cutoff | [Details](docs/plugins/saturation.md#bandwidth-extender) |
| Saturation| Bass Extender | Generates low bass one octave below suitable bass content | [Details](docs/plugins/saturation.md#bass-extender) |
| Saturation| Dynamic Saturation | Simulates the nonlinear displacement of speaker cones | [Details](docs/plugins/saturation.md#dynamic-saturation) |
| Saturation| Exciter | Add harmonic content to enhance clarity and presence | [Details](docs/plugins/saturation.md#exciter) |
| Saturation| F0 Saturation | Saturates estimated notes separately to reduce intermodulation in chords | [Details](docs/plugins/saturation.md#f0-saturation) |
| Saturation| Hard Clipping | Digital hard clipping effect | [Details](docs/plugins/saturation.md#hard-clipping) |
| Saturation | Harmonic Distortion | Adds character with adjustable 2nd- to 5th-order harmonic distortion | [Details](docs/plugins/saturation.md#harmonic-distortion) |
| Saturation| Multiband Saturation | Adds warmth or edge separately to low, mid, and high ranges | [Details](docs/plugins/saturation.md#multiband-saturation) |
| Saturation| Saturation | Adds warm analog-style richness and character | [Details](docs/plugins/saturation.md#saturation) |
| Saturation| Sub Synth | Mixes in a filtered low-frequency signal for bass enhancement | [Details](docs/plugins/saturation.md#sub-synth) |
| Saturation| Tube Simulator | Models tube line stages and push-pull or single-ended triode (300B/2A3) power amplifiers | [Details](docs/plugins/saturation.md#tube-simulator) |
| Spatial   | Crossfeed Filter | Headphone crossfeed filter for natural stereo imaging | [Details](docs/plugins/spatial.md#crossfeed-filter) |
| Spatial   | Crosstalk Cancellation | Uses in-ear measurements to reduce crosstalk between stereo speakers | [Details](docs/plugins/spatial.md#crosstalk-cancellation) |
| Spatial   | MS Matrix | Converts between stereo and Mid/Side for center/ambience adjustments | [Details](docs/plugins/spatial.md#ms-matrix) |
| Spatial   | Multiband Balance | 5-band frequency-dependent stereo balance control | [Details](docs/plugins/spatial.md#multiband-balance) |
| Spatial   | Phase Select EQ | Boosts or cuts frequency components selected by L/R phase difference and Balance | [Details](docs/plugins/spatial.md#phase-select-eq) |
| Spatial   | Spatial Mapper | Separates direct, diffuse, and residual sound for flexible multichannel routing | [Details](docs/plugins/spatial.md#spatial-mapper) |
| Spatial   | Speaker Virtualizer | Simulates stereo and surround speakers over headphones | [Details](docs/plugins/spatial.md#speaker-virtualizer) |
| Spatial   | Stereo Blend | Controls stereo width from polarity-swapped stereo through mono to enhanced stereo | [Details](docs/plugins/spatial.md#stereo-blend) |
| VST 3 / VST 3 Instruments | (your installed plug-ins) | Runs your installed VST 3 effects and instruments with a native audio driver in the desktop app. VST is a registered trademark of Steinberg Media Technologies GmbH. | [Details](docs/vst3.md) |
| Others    | Distortion Correction | Reduces the distortion of your own speakers using a measurement made in EffeTune | [Details](docs/plugins/others.md#distortion-correction) |
| Others    | Oscillator | Test tone and noise generator for checking speakers/headphones | [Details](docs/plugins/others.md#oscillator) |
| Others    | SoundFont Note Player | Plays detected notes with SF2/SF3 SoundFonts and SFZ instruments | [Details](docs/plugins/others.md#sfz-note-player) |
| Others    | SoundFont Player | Plays MIDI with SF2/SF3 SoundFonts or SFZ instruments, with 16 independent SF2/SF3 channels | [Details](docs/plugins/others.md#soundfont-player) |
| Control   | Live Audio Receive | Starts processing a live stream from another EffeTune at this position | [Details](docs/plugins/control.md#live-audio-receive) |
| Control   | Live Audio Send | Sends the sound at this position to Network Output while continuing through local effects | [Details](docs/plugins/control.md#live-audio-send) |
| Control   | Section | Groups effects so a whole section can be bypassed or restored | [Details](docs/plugins/control.md) |

## Technical Information

### Browser Compatibility

Frieve EffeTune has been tested and verified to work on Google Chrome. The application requires a modern browser with support for:
- Web Audio API
- Audio Worklet
- getUserMedia API
- Drag and Drop API
- Service Worker, for installable/offline web app support

### Browser Support Details
1. Chrome/Chromium
   - Fully supported and recommended
   - Update to latest version for best performance

2. Firefox/Safari
   - Limited support
   - Some features such as output device selection, Wake Lock, install behavior, or audio file formats may vary by browser
   - Consider using Chrome for best experience

### Recommended Sample Rate

Set EffeTune's **Sample Rate** to 96 kHz. This reduces audible aliasing from nonlinear effects such as saturation. This setting controls EffeTune's internal processing rate and works independently of your OS, audio interface, or virtual audio device sample rate. Check the effective Sample Rate shown in the app: until you save a setting, it may follow the OS or browser default, and the web app may fall back to another rate if 96 kHz is unavailable. If playback drops out, first disable demanding effects or shorten the chain; lower the sample rate only if needed.

## Development Guide

[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/Frieve-A/effetune)

Want to create your own audio plugins? Check out our [Plugin Development Guide](docs/plugin-development.md).

## DSP Library

EffeTune's DSP engine is also an independent, deterministic MIT-licensed
library for Python, JavaScript, and browser AudioWorklets. Its public Chain
schema and generated effect catalog can be used without the EffeTune app.
See the [EffeTune DSP Library documentation](https://effetune.frieve.com/dsp/).

<!-- BEGIN DSP-LIBRARY-BRIDGE -->
Use the package quickstarts for installation and complete runnable examples:

- [Python package](https://effetune.frieve.com/dsp/getting-started/python/)
- [JavaScript and AudioWorklet package](https://effetune.frieve.com/dsp/getting-started/javascript/)

The [DSP Library guide](https://effetune.frieve.com/dsp/) covers effects,
schemas, processing behavior, and required assets.
<!-- END DSP-LIBRARY-BRIDGE -->

## Links

[Version History](docs/version-history.md)

[Source Code](https://github.com/Frieve-A/effetune)

[YouTube](https://www.youtube.com/@frieveamusic)

[Discord](https://discord.gg/gf95v3Gza2)

[Support on Ko-fi](https://ko-fi.com/frievea)

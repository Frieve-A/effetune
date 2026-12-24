---
title: "Visualizer Guide - Music Visualizer with Spectrum, VU Meters & Album Art - EffeTune"
description: "Combine spectrum, spectrogram, oscilloscope, VU meter, album art, and track info displays into your own music visualizer, or start from built-in presets."
lang: en
---

# Visualizer

Visualizer turns EffeTune's processed audio into a customizable display. It can show a waveform, spectrum, scrolling spectrogram, stereo image, or note spectrogram alongside artwork, video, and track information, or turn the sound into a moving 3D scene. Changing the display does not change the sound.

## Open and display

On PC, select **Visualizer** beside **Effect Pipeline** and **Music Library**. On mobile, tap the **Visualizer** tab at the bottom of the screen. In the desktop app, choose **View > Visualizer**. In the [browser extension](browser-extension.md), select **Visualizer** in the Pipeline Editor header. You can also set Visualizer as the startup view in **Settings > Config...**. When Visualizer is selected, enable **Fill app window at startup** to start with the visualizer filling the app window.

Choose a built-in preset to start. Presets are grouped by 16:9, 21:9, 4:3, 1:1, and 9:16 proportions, with groups closest to your current app window's proportions shown first. Selecting a preset replaces the current layout. Graphs display the audio signal just before it reaches the output, including all active effects.

Every proportion offers eleven shared presets:
- **Mastering Console**: Overlaid left and right spectra, a spectrogram, a stereo display, a loudness meter, and segmented level meters on dark panels.
- **Spectral Studio**: A large high-resolution spectrogram paired with a vertical bar spectrum.
- **Harmony Lab**: A piano-roll view of detected notes with a chroma spiral showing pitch classes.
- **Phosphor Scope**: An oscilloscope and stereo display in the green glow of an analog CRT.
- **Hi-Fi Deck**: Segmented spectrum and level displays styled after a classic hi-fi fluorescent panel.
- **Vintage VU**: Left and right channels on backlit cream-faced VU meters in walnut bezels.
- **Now Playing**: Album art, track information, and spectrum bars over a blurred artwork background.
- **Neon Pulse**: A neon bar spectrum with a reflection and a bass-pulsing background.
- **Phase Galaxy**: The phase map rendered as a glowing, turning star.
- **Chroma Mandala**: The chroma spiral rendered as a kaleidoscope.
- **Groove Lounge**: Album art and track details with detected chords, key, and a drum kit that lights up with the music. A subtle spectrum, playback controls, seek bar, and elapsed time complete the teal and gold layout.

Twelve more presets appear in the proportions they suit best:
- **Nocturne** (16:9, 9:16) — Follow the melody and bass on **Live Staff** alongside the chord and key. The portrait layout adds album art.
- **Nocturne Paper** (16:9, 9:16) — The Nocturne layout with black notation and text on white, like printed sheet music.
- **Fretboard** (21:9, 9:16): Detected notes on a guitar neck with a beat indicator; the 21:9 layout adds a piano-roll view above the neck.
- **Power Amp** (21:9, 16:9): Blue-lit VU meters on a black amplifier front panel.
- **Round Dials** (1:1, 9:16): Round VU meters in brass rims.
- **Beat Stage** (16:9, 9:16): Detected tempo inside a large bass-reactive beat circle with neon spectrum bars.
- **Lyric Stage** (16:9, 9:16): Synchronized lyrics over a bass-reactive artwork glow that fills the current line word by word (or a calm artwork screen when no lyrics are present).
- **Cinema Strip** (21:9): A full-width spectrogram, ten-second waveform, and scrolling lyrics line.
- **Meter Bridge** (21:9, 4:3): True Peak, VU, slow RMS, and loudness meters lined up above a level meter and waveform strip so you can compare how each meter responds to the same music.
- **Counter Gallery** (16:9): Eight live counters demonstrate mechanical, LED, VFD, LCD, dot-matrix, flip, and Nixie looks, including a calculated 30 fps display. Compare them, enjoy the display, or copy an individual Counter into your own layout.
- **Listening Room** (16:9): Large album artwork and track details with playback buttons, a seek bar, elapsed time, and a subtle spectrum strip, in warm tones on graphite.
- **MIDI Monitor** (21:9, 9:16): A 16-channel MIDI mixer and event list with track details, playback controls, elapsed time, and a seek bar for everyday MIDI listening. The 21:9 layout also includes a single lyrics line.

Eleven presets are built around [3D graphs](#3d-graphs):
- **Aurora Ridges** (16:9): The spectrum as glowing ridgelines that recede into the distance.
- **Note Valley** (16:9): Detected notes flowing as ribbons of light through a valley.
- **Light Piano** (16:9): Notes streaming away from a glowing keyboard, seen from above.
- **Reactor** (16:9): A turning sphere whose surface swells with the spectrum.
- **Harmony Lattice** (16:9): A lattice of notes that lights up as harmonies form, with the chord name.
- **Neon Skyline** (21:9): Spectrum bars seen from the front like a city at night, reflected in the floor.
- **Night Runway** (21:9): Beats and hits rushing along a dark runway.
- **Helix** (1:1): Pitches climbing a turning spiral, one turn per octave.
- **Halo** (1:1): A ring of spectrum bars seen from directly above.
- **Warp Tunnel** (9:16): Spectrum outlines receding through a tunnel.
- **Silk Waves** (9:16): Layered waveforms with a 3D stereo display.

Hover over or tap the display to reveal **⛶**. Select it to fill the app window while preserving the chosen proportions (edges may be cropped). Select **⛶** again, press **Esc**, or use mobile Back to return. In the desktop app, switching to Mini Player while Visualizer is open places the display above the playback controls.

In the desktop app with two or more displays, **View > Visualizer Clean Feed** shows Visualizer full screen on the selected display without a window frame or controls. The layout keeps its proportions, with black bars filling any remaining space. While Clean Feed is active, the in-app Visualizer preview renders at the feed's resolution so both match. Clean Feed hides automatically while another app is active (unless **Show While Inactive** is enabled in the same menu), while the main window overlaps that display, or during a Double Blind Test. To stop it, select **Off**, or click the feed and press **Esc**. With a single display, this menu item is unavailable.

## MIDI displays

**MIDI** adds a channel mixer display like the SoundFont Player's MIDI Mixer. It shows each channel's patch, piano keyboard, level, and Volume, Pan, Expression, Reverb, and Chorus knobs. When the first enabled SoundFont Player in the effect list has a loaded font, its patch names, voice count, controls, and measured channel levels appear. A SoundFont Player that is standing by because its **Respond to** setting for the song's standard is off is skipped. Otherwise, the keyboard shows held MIDI notes and the knobs show values from the MIDI file or connected device; measured levels and Mute/Solo remain unavailable. This item only displays the state; adjust playback in SoundFont Player.

Use **First channel** and **Last channel** to show fewer rows. Toggle **Patch**, **Sounding notes**, **Level**, **Controllers**, **Mute and Solo**, and **Voices** to fit the item. **Mute and Solo** is hidden by default. **Values** places controller numbers to the **Right** (default) or **Below** each knob; choose **None (knobs only)** to hide them. Adjust **Knob size** (50–150%, default 100%) and choose a **Filled** (default) or **Outline** **Knob style**. **Knob fill**, **Knob outline**, and **Knob indicator** set the knob body, border, and pointer colors; fill applies only to Filled knobs.

**Flash on MIDI changes** briefly highlights a patch or knob when its MIDI value changes, then fades; it is on by default. Set its color with **Flash color**. **Keyboard color** selects **Normal**, **Channel**, or **Note Colors**; **Sounding key color** sets the highlighted key color in Normal mode. **Font** and **Text size** adjust table text. The item palette colors all table text and starts white. A wider item makes the full mixer easier to read.

Under **Level meter**, adjust the channel meters with the same scale, orientation, segments, fall time, peak, axes, values, and palette controls as **Level Meter**. They start horizontal with a −48 dB range, with axes and numeric values hidden. The meter palette is separate from the table text.

**MIDI Event List** shows every event in the current MIDI file, including notes, controllers, program changes, tempo, time signatures, and lyrics. The **Channel**, **Bar:Beat:Tick**, **Type**, and **Contents** columns show when each event occurs and what it contains. The current playback position stays at the center: earlier events appear above it and upcoming events below. The list follows playback, pauses, and seeking. Live MIDI input alone has no song timeline to show.

Use **Font** (Monospace by default), **Text size** (8–32 px, default 14 px), and **Row spacing** (100–300%, default 150%) to make the table readable. Make the item wider to give **Contents** more room. **Scroll mode** selects **Row** (default), which advances one row at a time, or **Smooth** for continuous scrolling. The item palette colors all text and starts white.

**Notes**, **Live Staff**, **Drums**, **Guitar**, **Rhythm Analyzer**, **Notes 3D**, **Rhythm Analyzer 3D**, and **Tonnetz 3D** have **Prefer MIDI**, enabled by default and saved with the layout. For a MIDI song, they use note and timing information from the file, even during rests or without a loaded instrument. Turn it off to use normal audio analysis. Other items that analyze audio keep their audio displays.

Notes shows non-drum notes with sustain and pitch bend; intensity represents MIDI velocity, not measured audio level. Guitar maps the pitches to the selected tuning, capo, and fret range. Fingering and chord names are interpretations, not the original performance instructions. Drums follows standard GM percussion notes on drum channels, including channels assigned by GS/XG drum-part messages; custom mappings may differ. Rhythm Analyzer's tempo, beat indicator, and beat grid follow the file's timing, with playback speed applied. Onset detection, drum detection, and **Beat lens** continue to use audio analysis. Notes 3D and Tonnetz 3D treat MIDI notes the same way as Notes, and Rhythm Analyzer 3D takes only its beats from the file.

## Edit a layout

Select **Edit** to customize the layout. Changes appear immediately and are restored the next time you open EffeTune. Editing alone does not overwrite a saved preset; use **Save** in the preset dialog when you want to keep a named copy.

In Edit mode, the left pane holds overall scene settings, the item list, and **Quality**. The canvas is in the center, and the selected item's controls are on the right. Adjust numeric settings with the slider or enter a value directly.

Zoom in for precise placement using **−** and **+** in the canvas toolbar, or **Ctrl+scroll** (**Cmd+scroll** on Mac) centered on the pointer (10–400%). **Fit** centers the entire frame. Pan with the mouse wheel or trackpad (hold **Shift** for horizontal scroll), or drag with the middle mouse button or **Space+left-drag**. With the canvas focused, **+** and **−** zoom around the center and **0** fits the frame. Panning and zooming do not add **Undo** steps.

Moving or resizing an item beyond the frame crops it at the edge in both Edit and normal view, while keeping its selection handles accessible in the editing area. For example, place a **Shape** partly outside the frame to create a panel flush with the display edge.

- Choose display proportions, background color, or a background image (large images are resized automatically). **Theme colors** lets you customize the graph base, soft graph fill, fine and major grid lines, graph labels, axis titles, and meter ticks for the layout without changing the trace palette. Untouched colors use the default dark theme regardless of EffeTune's UI theme. Click **Use default colors** to reset.
- **Graph scale** (×0.50 to ×3.00, default ×1.00): Graphs scale proportionally from small windows up to 4K. **Graph scale** enlarges or shrinks lines, ticks, peak marks, and graph labels across the layout, while Title, Album, Artist, and Text keep their own font sizes.
- Add an **Oscilloscope**, **Spectrum**, **Spectrogram**, **Stereo**, **Level Meter**, **Analog Meter**, **Notes**, **Live Staff**, **MIDI**, **MIDI Event List**, **Drums**, **Guitar**, **Chroma Spiral**, **Phase Map**, **Rhythm Analyzer**, or **Tuning Meter** graph, a [3D graph](#3d-graphs) (**Spectrum 3D**, **Notes 3D**, **Oscilloscope 3D**, **Stereo 3D**, **Chroma Spiral 3D**, **Rhythm Analyzer 3D**, or **Tonnetz 3D**), or add **Lyrics**, **Artwork**, **Video**, **Title**, **Album**, **Artist**, **Track information**, **Playback Control**, **Seek Bar**, **Counter**, **Key**, **Chord**, **Text**, or **Shape**. Drag an item to move it and drag its handles to resize (**Shift** preserves aspect ratio, **Ctrl**/**Cmd** resizes from center). Use **Snap to grid** for alignment, or hold **Alt** while dragging to bypass snapping. **Move up**, **Move down**, **Bring to front**, and **Send to back** control layering (items lower in the list appear in front). Press **Ctrl+D** (**Cmd+D** on Mac) or **Alt-drag** to duplicate selected items.
- **Shift+click** items on the canvas or list (or **Ctrl/Cmd+click** in the list) to select multiple items, or drag a selection box on empty canvas (**Shift+drag** adds to selection). Where items overlap, **Ctrl+click** (**Cmd+click** on Mac) cycles through items behind the pointer. **Ctrl+A** (**Cmd+A**) selects all; **Esc** clears the selection. Moving, deleting, duplicating, cutting, copying, and pasting apply to all selected items. When all selected items are the same type, edits in the right pane apply to all of them, along with edge and center alignment buttons.
- **Undo** and **Redo** (**Ctrl+Z** / **Ctrl+Y**; **Cmd** on Mac) step through layout edits, preset loads, and link imports during the current session. **Cut items**, **Copy items**, and **Paste items** (**Ctrl+X**, **Ctrl+C**, **Ctrl+V**) move items through the clipboard, and **Paste items** also imports a Visualizer share link on the clipboard. Press **Delete** to remove selected items. Right-click (or long-press) the canvas for quick access to these commands.
- Each graph defaults to output channels 1–2. Selecting a single channel displays it across the graph (or as a single bar/meter in Level Meter and Analog Meter). Either axis can be flipped.
- **Color mode**: **Solid** uses a single color picker. **Gradient** provides editable color stops and 24 presets (select a preset and click **Apply**). **Reverse gradient** flips the stop order. **Hue** cycles colors over time and **Scroll** moves the gradient, with adjustable **Speed** and **Reverse color motion**.

For **Title**, **Album**, and **Artist**, set font, size, horizontal/vertical alignment, letter spacing, case, **Bold**, **Italic**, **Outline**, and **Shadow** independently. **Artwork** and **Video** support **Rounded corners**.

Add **Track information** to show the available tags and audio format for the current file or network track. For AirPlay, it also shows supplied sender information, the received codec, receiver PCM format, and sender volume. Unavailable fields are omitted. Use the same text styling controls as Title. **Title**, **Artist**, **Album**, and **Artwork** also show the information supplied by an AirPlay sender.

In the desktop app, **Title**, **Artist**, **Album**, **Artwork**, and **Track information** can also show the song information that a page in the built-in browser provides to the operating system's media controls. The browser's information is shown while the browser is playing or when the Player has no track; otherwise the Player's track is shown. If the site provides no song information, **Title**, **Artist**, **Album**, and **Artwork** are blank. The first line of **Track information** reads "Browser - " followed by the site's host name.

Add **Text** for a static label or room name (up to 4096 characters, multiline supported) using the same typography, outline, and shadow controls as Title.

Add **Playback Control** to place a player button in your layout. Choose **Action**: **Play / Pause**, **Stop**, **Previous track**, **Next track**, **Shuffle**, or **Repeat**; add separate items for the buttons you want. Outside **Edit**, click or tap a button, or focus it with **Tab** and press **Enter** or **Space**. With the player open, unavailable controls are dimmed. Shuffle is unavailable while repeating one track.

- **Appearance** offers **Minimal**, **Glass**, and **Raised** starting points without changing the action or placement. **Button shape** chooses **Rounded rectangle** or **Ellipse**; use equal width and height for a circle. **Fill color** and **Fill opacity** set the background, **Border color** and **Border width** set the frame (0 hides it), and **Corner radius** rounds rectangular corners. Increase **Surface depth** for stronger shading, or set it to 0 for a flat surface.
- **Content** selects **Icon**, **Icon and label**, or **Label**. **Icon size** changes the symbol's size; leave **Custom label** empty to show the action automatically. Label modes also provide the usual text styling. The palette colors the icon and label; **Active color** highlights enabled Shuffle and Repeat. Combine these controls with the existing item effects to match the layout.

Add **Seek Bar** for a horizontal playback-position control. Outside **Edit**, click or drag to choose a position and release to seek. You can also focus it with **Tab** and use the arrow keys, **Home**, or **End**. The bar is dimmed when the current track cannot be seeked.

- **Appearance** offers **Slim**, **Classic**, and **Bold** starting points. **Track color**, **Track opacity**, and **Track thickness** adjust the background bar; **Rounded ends** rounds its ends. The palette colors the played portion. **Show thumb** toggles the position marker, with **Thumb size** and **Thumb color** controlling its appearance. **Thumb shape** chooses **Circle**, **Square**, **Diamond**, or a vertical **Bar**. **Thumb border width** and **Thumb border color** add an outline; set the width to 0 to hide it. Existing item effects also apply.

Playback Control and Seek Bar stay visible when the player is paused or stopped. When no player is open and the built-in browser has no song to show, both are hidden outside **Edit**, including in Clean Feed; you can still configure them in the editor.

Add **Counter** to show the built-in player's current position, including pauses and seeking. With external input, it counts elapsed time from when the Counter is added or the layout is loaded in the current session, even while Visualizer is hidden. Outside **Edit**, click or tap it to reset that Counter's external elapsed time; this does not change player playback.

During AirPlay, **Counter** and **Seek Bar** show the sender-reported track position when available; updates follow the sender’s reports. Seeking and unsupported playback actions are unavailable. **Stop** ends the current reception. See the [network music guide](openhome.md) for setup and audio-format details.

While the Player is open, **Playback Control** operates the Player. Close it to control music in the built-in browser. You can play, pause, stop, or skip to the previous or next track where the page supports those actions. Unavailable buttons are dimmed. **Counter** and **Seek Bar** show the browser track’s position and duration. Use the site’s controls to seek, shuffle, or repeat.

- **Playlist index**, **Hours**, **Minutes**, **Seconds**, and **Subseconds** independently show or hide each field. The default is `hh:mm:ss.mmm`, with the index off. The index starts at 1 for the player's playlist and shows 00 for external input. The highest visible whole-time field accumulates: hide Hours to show total minutes, or hide Hours and Minutes to show total seconds.
- **Fraction digits** (1–4, default 3) sets decimal places; 3 shows milliseconds. **Separators** › **Time** (default `:`), **Subseconds** (default `.`), and **Index** (default a space) accept up to eight characters each, or can be empty.
- **Subsecond format** chooses **Decimal** or **Frames**. Fraction digits applies to Decimal. Frames are calculated from playback time at the selected **Frame rate** (1–120, default 30), counting from 0 to one less than that rate. Set the rate to match your video when needed; this is not an exact readout of frames in the file.
- **Font** includes **Seven Segment**, **Dot Matrix**, and **Wire Digits** numeric fonts, bundled for offline use. Combine them with the existing colors and **Glow** effect.
- **Transition** › **Style** selects **None** (default), **Roll**, **Flip**, or **Crossfade**. Roll continuously turns the smallest displayed time digit; higher digits move as the lower digits carry over. Flip turns split flaps, and Crossfade blends old and new digits. **Duration** (0–1000 ms, default 150 ms) controls Flip and Crossfade.
- **Minimum digits** (1–8, default 2) sets the minimum width of the highest visible whole-time field. **Leading zeros** (on by default) pads it with zeros; turn it off for spaces. Longer values remain fully visible.
- **Background** › **Pattern** selects **None**, **Full pattern** (all seven segments or every dot in the grid; otherwise an 8), or **All digits** (0–9 overlaid). **Opacity** and **Color** control these faint shapes behind the active digit. Use Full pattern for unlit display segments or dots, or All digits for a Nixie-style display.
- **Digit windows** › **Show** adds a window around each digit. Adjust **Border color**, **Border width**, **Fill color**, **Fill opacity**, and **Corner radius**; **Inset shading** adds depth. Flip includes its own center seam and shading.
- **Preset** offers **Mechanical**, **Red LED**, **Blue-green VFD**, **Classic LCD**, **Dot Matrix**, **Flip**, and **Nixie** as starting points. Presets preserve your time fields, separators, precision, minimum digits, leading-zero setting, and item position and size. For a tape-deck look, hide **Subseconds** and choose Mechanical.

Add **Lyrics** to display synchronized or plain lyrics for the built-in player's current track (including in Clean Feed). Lyrics load from embedded tags or a matching `.lrc` file in the same folder (for CUE sheets, `Artist - Title.lrc` or `Title.lrc` takes priority over album-level timed lyrics). For music opened or dropped directly in the browser, select or drop the `.lrc` file together with the music; streams have no lyrics. Outside **Edit**, click or tap a timed lyric line to seek to that line. In LRC files, Japanese readings written as `歌(うた)`, `漢字[かんじ]`, or `漢字《かんじ》` are drawn above the lyric line; brackets that do not follow a Japanese word stay literal.

MIDI files can show their embedded lyrics or a same-name `.wrd` file. The `.wrd` file takes priority when it contains readable text. On desktop, keep it beside the MIDI file; in a browser, select or drop both files together, or play the MIDI from an accessible Music Library folder. WRD text appears as a complete page that changes with the music; **View**, **Scroll**, and **Word highlight** do not apply to these pages. If WRD is unavailable, embedded MIDI Lyric events take priority over karaoke text in `.kar` files, `@KMIDI`-marked MIDI files, or Tune1000 files with `@L`/`@T` headers; a matching `.lrc` file is the fallback. Yamaha XF karaoke lyrics are read from their `XFKM`/`XFIH` chunks, including the XF lyrics offset, and reading or ruby marks are drawn above the lyric line instead of being shown as brackets. Karaoke headers, XF song-information tags and chord markers are not shown as lyrics. MusicXML lyrics use the usual line and word display settings. Choose **Part** and **Verse** to select which lyrics to show, or leave both on **Automatic**.
- Choose **List** or **Single line** (with optional **Show next line**). List view supports **Scroll (vertical)**, **Step (vertical)**, **Scroll (horizontal)**, and **Step (horizontal)** with adjustable **Step transition time** (0–2 s, default 0.18 s) and **Current line position** (0–100%, default 50%). **Word highlight** progressively fills the current line when word timings exist, and **Offset** (−10 to +10 s) fine-tunes sync; positive values show lyrics later. Lyrics without timing always appear as a list that scrolls with track progress, without highlighting.
- **Line spacing** (50–300%, default 100%) adjusts line gaps. **Readings** (on by default) shows or hides lyric readings. **Fade-in time** (0–10 s, default 1 s) and **Fade-out time** (0–10 s, default 3 s) fade the Lyrics item at the start and end of each track; set either to 0 to turn that fade off.

Add **Video** to display the video stream of a file playing in the built-in player (MP4, M4V, MOV, MKV, WebM, 3GP supported by the browser/OS). **Fit** chooses **Fit inside** (default), **Fill and crop**, or **Stretch**. **Show artwork when there is no video** (on by default) falls back to album art for audio-only tracks. Tracks played from a CUE sheet show no video.

Add **Shape** (**Rectangle**, **Ellipse**, **Triangle**, or horizontal **Line**) to create panels, frames, or dividers with adjustable **Fill opacity**, **Border color**, **Border width**, **Border opacity**, and **Corner radius**. Give an **Ellipse** equal width and height for a circle, set **Fill opacity** to 0% for a frame, or set **Border width** to 0 to remove the border.

## Tune and read the graphs

**Spectrum** shows level by frequency with falling peak marks. **Orientation** switches between **Horizontal** (default) and **Vertical**. **Display** selects **Line** or **Bar**. In **Bar**, **Bands** (8–128, default 48) sets the number of bars, **dB per Segment** (0.5–12 dB, default 1 dB, or 0 for **Continuous**) sets the size of each block (smaller values give finer steps), and **Quantize** (on by default) rounds the bars and peaks to whole blocks without changing the measured levels. **Points** sets the analysis size: more points separate nearby frequencies but respond more slowly. **Frequency Scale** selects **Log (HQ)** (default), **Log**, or **Linear**, **Max Frequency** sets the upper limit (1–40 kHz, default 40 kHz), **Smoothing** blends up to 1 octave for a calmer curve (default 0), and **DB Range** sets the quietest level shown (default −96 dB; more negative values reveal quieter content). **Keyboard** adds a piano reference, and **Keyboard Length** sets the key length (default 100% is half a real piano key; 200% matches a real piano). **Keyboard**, **Axes and grid**, and **Axis labels and numbers** start off.

**Spectrogram** scrolls frequency vertically over time, using the same **Points** (default 4096), **Frequency Scale** (default **Log (HQ)**), **DB Range**, **Max Frequency**, **Keyboard**, and axis controls as Spectrum.

**Stereo** shows the stereo image as dots on a diamond (sound shared by both channels spreads vertically, left/right differences horizontally) with a peak outline. **Peak**, **Correlation**, and **Balance** (all on by default) show or hide the peak outline, the correlation bar (+1 when the channels match, −1 when they are opposite in polarity), and the balance bar (which side is louder, in dB). **Window** (10–1000 ms, default 100 ms) sets how much recent audio is shown: shorter windows follow transients, longer ones look steadier.

Under **Display**, **Classic dots** (default) fades dots over the window. **CRT dots** plots individual samples and **CRT Lissajous** connects them with straight lines. In both CRT modes, slow or repeated passes brighten the trace. **Decay** (1–1000 ms, default 20 ms) sets the time to fade to 10% brightness. Increase it for longer trails within the window.

**Level Meter** displays channel levels (default −48 to 0 dB, **DB Range** −144 to −48 dB) in horizontal or vertical orientation, with continuous or segmented bars (**dB per Segment**), peak hold markers, and a 5-second **OVERLOAD** warning. **Axes and grid**, **Axis labels and numbers**, and **Level values** (held peak readings, or current levels while **Peak** is off) toggle the scale and numeric readouts; all three start off, and **OVERLOAD** is always shown. Supports **Solid**, **Gradient**, and **Heatmap** colors.

**Oscilloscope** plots waveform amplitude over **Display Time** (1–10000 ms, default 10 ms). Short intervals draw a line trace; long intervals draw a min/max envelope band. **Trigger Mode** selects **Auto** (default; keeps updating without a trigger), **Normal** (holds the last trace until the signal crosses **Trigger Level** in the **Trigger Edge** direction), or **Off** (continuous scrolling waveform; trigger settings are ignored). **Trigger Level** (−1 to 1, default 0), **Trigger Edge** (**Rising** (default) / **Falling**), and **Holdoff** (0.1–10 ms, default 0.1 ms; longer values reduce rapid retriggers) set the capture point. **Display Level** (−96 to 0 dB, default 0 dB) makes quieter waveforms larger at lower values, and **Vertical Offset** (−1 to 1, default 0) moves the waveform up with positive values.

**Notes** displays detected pitches over a 1–10 s **Time Span** in **Horizontal** or **Vertical** layout, with **Pitch Resolution** (**1/12 Octave** or **High**), **Volume** (on by default; shows each note's relative volume as bar thickness), **Lowest Note** / **Highest Note**, and optional **Keyboard** and axes.

Turn on **Chords & Key** (off by default) to show the chord lane and **Key** in Notes. **Key** shows the estimated key of the current passage and disappears when no key is identified. Note and chord names use # or ♭ spellings based on the current local key. See [Note Spectrogram](plugins/analyzer.md#note-spectrogram) for how to read the display.

Add **Key** or **Chord** to place those names as separate text items, even without Notes. **Key** shows the estimated key of the current passage (for example, F major); **Chord** shows the latest confirmed chord name (for example, B♭/D), with spelling based on the current local key. Each stays blank when its result is unavailable. Choose **Channel** and use the same font, size, alignment, outline, shadow, and color controls as Title. **Note Colors** colors Key by its tonic and Chord by its root, using the same colors as Note Spectrogram.

**Live Staff** shows when each note starts with an oval and how long it sounds with a line extending to the right. New notes appear at the right and move left. Recent pitch estimates fade in or out as they are refined. Closely spaced notes can sit side by side, with a short tick marking the onset and accidentals inside crowded noteheads.

Choose a grand staff or a single treble or bass staff under **Staff**. Select **Grand staff (continuous pitch spacing)** to leave two staff spaces between the staves, with B3, middle C and D4 evenly spaced. Shorten **Time Span** (1–10 s) to separate fast notes. Narrow the range with **Lowest Note** and **Highest Note** to enlarge the staff. Raise **Threshold** if stray notes flicker. **Accidentals** follows the estimated key when available or lets you choose ♯ or ♭. Adjust **Notehead size**, **Staff line opacity** and **Sustain line width** (0 hides the lines). **Volume** varies line width with loudness or MIDI velocity. **Playhead** marks the current time.

Turn on **Pitch contour** to see vibrato and small pitch changes in the sustain lines. The noteheads stay in place. MIDI notes keep straight lines. **Scrolling chord names** adds a row above the staff. Chord names scroll with the notes and may change as more audio is analyzed. If a brief change is too short to label, the same chord on either side appears only once.

In **Nocturne**, **Key signature** uses the detected key for all visible notes. Read the sharps or flats beside each clef first. Each note shows only its own exceptions, including ♮ to cancel a signature accidental and 𝄪 for a double sharp. In G♯ minor, the leading tone is F𝄪. Until a key is detected, read the accidentals on individual notes.

**Guitar** maps detected pitches onto a fretboard. Choose a preset guitar, bass, or ukulele **Tuning** or enter custom **Open Strings** (up to 10 strings), and set **Lowest Fret**, **Highest Fret**, and **Capo**. **Positions** selects **All Positions** (every matching fret), **One Shape** (one playable position per note, on separate strings with a small stretch near the previous hand position), or **One Shape + Alternatives** (the other positions shown faintly). **Chord** shows a suggested fingering for the detected chord using the selected tuning, capo, and fret range. The fingering follows the latest confirmed chord and clears when no chord is detected. **Note Labels** selects **None**, **Note Names (♯)**, **Note Names (♭)**, **Note Names (Detected Scale)** (# or ♭ according to the detected key), or **Intervals** from **Root**; **Root** follows the lowest detected note with **Auto (Lowest Note)**, and choosing a fixed note enables the **Scale Guide** overlay. **Threshold** (10–90%, default 50%) sets how strong a note must be to appear; raise it if stray notes flicker. **Size by Volume** draws louder notes larger (the quietest at one third size). Also adjust **Fall Time** (0–2 s), **Layout** (horizontal tab or vertical chord chart), **Fretless** (continuous pitch placement for bends, vibrato, and slides), **Realistic Fret Spacing**, **Fretboard Fill**, **Fret Markers**, **Fret Numbers**, **String Names**, and **Flip horizontally**.

**Drums** shows a 3D drum kit that lights up at detected Kick, Snare, Hi-hat, Tom, and Cymbals hits, making it easy to follow the drum part while listening. Recognition can miss hits or mistake other sounds for drums. Tom recognition is particularly prone to false detections, so treat its flashes as a visual guide. Rhythm Analyzer shows only the other four drum types.

- **Viewing angle** (−180° to 180°) rotates the view around the kit. **Elevation** (5°–80°) raises the viewpoint as you increase it, revealing more of the drumheads.
- **Shell color**, **Cymbal color**, **Hardware color**, and **Drumhead color** set the colors of the drum bodies, cymbals, metal fittings, and heads. **Color** under **Palette** sets the hit glow; Drums uses **Solid** only. Start with a glow that contrasts with the kit so hits stand out.

**Chroma Spiral** arranges detected pitches around an octave spiral in **Dots** or **Fill** mode, with **Lowest Octave**, **Highest Octave**, **Frequency Tilt**, **Level Range**, and **Display Floor**.

**Phase Map** plots frequency components vertically against left/right **Phase** (0° center, ±180° edges) or **Balance** on the **X Axis**, matching the Phase Select EQ view; brighter, larger dots are stronger. **DB Range** (−96 to −24 dB, default −72 dB) sets the range shown below the strongest component (more negative values reveal quieter content), **Reference Floor** (−120 to −24 dB, default −40 dB) sets the lowest reference level, so dots shrink and fade when even the strongest component is quieter than this, and longer **Persistence** (0.1–2.0 s, default 0.5 s) leaves a fuller trail. Axes start off.

**Analog Meter** provides classic needle meters in **VU** (default), **PPM**, **RMS**, **Sample Peak**, **True Peak**, **Loudness**, or **Custom** mode using the same ballistic and scale controls as the [Analog Meter](plugins/analyzer.md#analog-meter) effect; only the controls that apply to the selected mode appear. **Custom** adds **Detector**, **Needle Response**, **Overshoot**, and **Dial** to choose the measurement, needle speed, needle bounce, and scale; controls that do not apply to the chosen detector or dial stay in place but are disabled. In **Loudness**, a program meter showing Momentary, Short-term, Integrated, LRA, and maximum True Peak comes before the channel meters; Integrated, LRA, and maximum True Peak restart when you close or hide Visualizer, or change the channel, **Mode**, or **Needle**. In addition to measurement settings, appearance controls let you design flat amplifier meters or round vintage dials:
- **Dial geometry**: **Dial curvature** (0% straight to 100% circular), **Dial sweep** (30°–160°, default 100°), and **Pivot below dial** (0–100%).
- **Needle appearance**: **Hidden needle base** (0–90%), **Needle length** (50–120%, default 102%), **Needle width** (0.5–8), **Needle tip** (**Line**, **Tapered**, or **Arrow** with **Arrow tip aspect ratio** 0.25–4.00), and **Pivot hub size** (0–20).
- **Dial labels**: **Secondary % scale** and **Reading unit** in VU modes (100% = 0 VU at the selected **Reference**; 50% ≈ −6 VU, because the percentage is a voltage ratio), plus toggles for **Numeric reading**, **Channel heading**, **Mode heading**, **− / + marks**, **Positive value signs**, and **Red zone**.
- **Meter face**: **Window shape** (**Rectangle**, **Ellipse**, **Circle**), **Face color**, **Face opacity**, **Face border color**, **Face border width**, and **Vignette** (0–100%).

**Rhythm Analyzer** displays tempo, beat-by-beat hit timing, and band micro-timing using the same analysis as the [Rhythm Analyzer](plugins/analyzer.md#rhythm-analyzer) effect; **Metronome Click** is not available here. **Min BPM** (40–192, default 40) and **Max BPM** (50–240, default 240) set the tempo search range, and changing either restarts the analysis. **Span (beats)** (4, 6, 8, 12, or 16; default 8) sets how many beats each row of **Timing lanes** and **Echo rows** covers. The **Tempogram**, **Timing lanes**, **Echo rows**, and **Beat lens** toggles show or hide each panel (**Timing lanes** and **Beat lens** are on by default); a tall item stacks the panels, and a wide item places **Beat lens** beside **Timing lanes**. In addition, Visualizer provides a central **Beat** flash circle and **BPM** text overlay that work even with all four graph panels turned off. BPM and the beat lens show the confirmed analysis about 1–2 seconds behind the sound, and the BPM text uses the same text settings as Title. **Display** selects **Frequency bands** (default) or **Drums** without restarting tempo analysis. **Drums** uses Kick, Snare, Hi-hat and Cymbals in all three hit panels; toms are omitted. Recognized hits remain visible while beat timing is unavailable. Drum recognition can miss hits or mistake other sounds for drums.
- **Beat circle**: Adjust **Circle size** (10–100%, default 90%), **Border width** (0–20, default 2; 0 hides the border), **Fill opacity** (default 30%), **Border opacity** (default 100%), **Use palette colors** (or custom **Fill color** / **Border color**), **Fit BPM inside circle** (shrinks centered BPM text to fit inside the circle), **Beat hold time** (0–1000 ms, default 0 ms; how long the full flash stays before fading), and **Beat decay time** (10–2000 ms, default 90 ms). **Orbit dot** (on by default) shows a dot making one trip around the circle per beat with either audio analysis or MIDI timing.

**Tuning Meter** shows the tuning of the playing music as the A4 frequency, using the same analysis as the [Tuning Meter](plugins/analyzer.md#tuning-meter) effect. **Reference A4** (400–480 Hz, default 440 Hz) sets the center of the graph, and **Averaging Time** (2–60 s, default 10 s) sets how much recent music the estimate reflects. **Numeric reading** shows or hides the numbers above the graph.

For Spectrum, Spectrogram, Stereo, Spectrum 3D, and Stereo 3D, **Input gain** (−24 to +24 dB) scales only the graph display without affecting audio playback. Spectrum, Level Meter, Chroma Spiral, and Spectrum 3D provide **Fall Time** (0–5 s per 20 dB), and Spectrum, Level Meter, and Stereo provide **Peak**, **Peak Hold** (0–10 s), and **Peak Fall Time** (0.1–10 s per 20 dB; 1–10 s for Stereo).

Under **Color mode**, Spectrum, Chroma Spiral, and their 3D versions also support fixed **Note Colors** and **Heatmap**; Spectrogram, Level Meter, and Phase Map support **Heatmap**; Notes, Live Staff, Guitar, Key, Chord, Notes 3D, and Tonnetz 3D support **Note Colors**; apart from Drums, all other items with color settings offer only **Solid** and **Gradient**. Under **Gradient**, Spectrum, Spectrogram, Notes, Live Staff, Guitar, Chroma Spiral, and Phase Map offer **Gradient direction** (**Frequency**, **Intensity** (colors from weaker to stronger signals), or **Radial**); other 2D items offer **Linear** and **Radial**. For 3D graphs, choose **Frequency** or **Intensity** in Spectrum 3D, Notes 3D, Chroma Spiral 3D, and Tonnetz 3D, and **Linear** or **Intensity** in the others. **Gradient angle (°)** (−180° to +180°, default 0°) rotates any non-radial gradient in 2D items clockwise for positive values. With **Frequency**, Notes, Live Staff, Guitar, Chroma Spiral, Notes 3D, Chroma Spiral 3D, and Tonnetz 3D also offer **Full range** or **One octave** color mapping.

With **Prefer MIDI** enabled, **Notes**, **Live Staff**, **Guitar**, and **Notes 3D** also offer **Channel Colors** under **Color mode**. This uses the same colors as the MIDI keyboard’s Channel mode, with colors arranged to distinguish neighboring channels. Set **Color** for the single color used when no MIDI data is available or Prefer MIDI is off.

## 3D graphs

3D graphs turn the sound into a scene with depth. In most of them, the newest sound is at the front and earlier sound flows into the distance, so you can watch a phrase or rhythm take shape. Use the 2D graphs when you want to read exact values. During silence, only the resting scene remains, such as the floor, keyboard, sphere, or lattice.

3D graphs and Drums need hardware acceleration. If "3D view is unavailable" appears in a browser, enable the browser's hardware acceleration and reopen Visualizer. In the desktop app, turn on **Use hardware acceleration** in **Settings > Config...** and restart EffeTune. See [Display troubleshooting](faq.md#26-display-troubleshooting).

### Choose the look

Start with **Layout** and **Shape**, then adjust depth and height. Each graph shows only the choices that apply to it.

- **Layout** sets where the sound is placed:
  - **Flat**: Position runs from left to right, and time runs from front to back.
  - **Valley**: Like Flat, with both sides rising around you.
  - **Ring**: A circle lying on the floor. The newest sound is on the outside, and earlier sound moves toward the center.
  - **Tunnel**: An upright loop that follows the proportions of the item. The newest sound is at the entrance, and earlier sound recedes inside. Strong sounds rise toward the middle of the tunnel.
  - **Sphere**: The newest sound circles the equator, and earlier sound moves toward the poles.
  - **Helix** (Chroma Spiral 3D only): A spiral that rises one turn per octave.
- **Shape** sets how the values are drawn:
  - **Bars**: Separate bars, best for seeing each level.
  - **Lines**: A ridgeline for each moment. Nearer ridges hide those behind them.
  - **Surface**: One continuous, rolling surface.
  - **Ribbons**: Bands that follow each position through time, wider and brighter where the sound is stronger.
- **Time Span** (0–10 s) sets how much of the past fills the depth. Increase it to see longer passages. Set it to 0 to show only the present; a Sphere then pulses as a whole.
- **Height** (0–200%) sets how far strong sounds rise. Lower it if peaks hide what is behind them. At 0% the graph becomes a flat pattern of light, much like a spectrogram when viewed from above.
- **Bloom** (0–200%, default 100%) sets how far bright parts glow. Lower it for crisper edges.
- **Floor** selects **Off**, **Grid**, or **Mirror**, which reflects the scene.
- **Keyboard** (Spectrum 3D and Notes 3D, in Flat and Valley) adds a piano keyboard along the front. **Axis labels and numbers** (on by default) shows labels such as frequencies, note names, or L and R.

### Set the viewpoint

Under **View**, select **Front**, **Angled**, **Low**, or **Top** for a starting point, then fine-tune it:

- **Viewing angle** (−180° to 180°) moves the viewpoint around the scene.
- **Elevation** (0°–90°) raises it, from level with the scene to directly above.
- **Distance** (30–200%) moves closer at lower values. At 100% the main part of the scene fills the item; lower values can take you inside a tunnel or ring.
- **Camera motion** selects **Still**, **Sway** (a gentle movement from side to side), or **Rotate** (continuous turning). **Motion speed** (25–400%, default 100%) sets its pace.

You can also turn the scene directly. In **Edit**, select one 3D graph and choose **Rotate view** in the canvas toolbar. Drag left or right to change the viewing angle and up or down to change the elevation. Use the mouse wheel, **−** and **+** to change the distance, or the arrow keys to turn in small steps. Camera motion pauses while you adjust. Select **Rotate view** again or press **Esc** to finish.

If you change **Layout** before adjusting the viewpoint, the view changes to suit the new layout. A viewpoint you have set yourself is kept.

### Combinations to try

| Look | Graph | Settings |
|---|---|---|
| City skyline on a mirror floor | Spectrum 3D | Bars, Flat, Time Span 0, Front, Mirror, Keyboard off |
| Glowing terrain from a low viewpoint | Spectrum 3D | Surface, Flat, Time Span 4, Low |
| Journey through a tunnel | Spectrum 3D | Surface or Lines, Tunnel, Time Span 4 |
| Ripples toward the center | Spectrum 3D | Lines, Ring, Time Span 3, Top |
| Pulsing sphere | Spectrum 3D | Surface, Sphere, Time Span 0, Rotate |
| Glowing spectrogram | Spectrum 3D | Surface, Flat, Time Span 8, Height 0, Top |
| Columns of light on a keyboard | Notes 3D | Bars, Flat, Time Span 0, Low, Mirror, Keyboard on |
| Tunnel of notes | Notes 3D | Ribbons, Tunnel, Time Span 6 |
| Circular waveform | Oscilloscope 3D | Lines, Ring, Time Span 0, Top |

### Read each 3D graph

- **Spectrum 3D**: Low frequencies are on the left and high frequencies on the right; height and brightness show level. Ring and Tunnel mirror the spectrum so that both halves match: low frequencies are at the front of the ring or the bottom of the tunnel, and high frequencies are opposite. Sphere repeats this mirrored pattern around the equator. **Max Frequency** (1–40 kHz, default 20 kHz) sets the upper limit, and **Bands** (8–128, default 64) sets the number of Bars or Ribbons. Sphere shows up to 32 from low to high.
- **Notes 3D**: Pitch rises from left to right, and detected notes flow away as they sound. Ribbons draws notes as bands of light that are brighter and wider for stronger notes; the other shapes become brighter and taller. Notes flash when they start, and their keys light and sink while they sound. Narrow **Lowest Note** and **Highest Note** to spread out the range you want to watch.
- **Oscilloscope 3D**: The current waveform is at the front, with earlier waveforms lined up behind it. **Display Time** (1–10000 ms, default 20 ms) sets the length of each waveform, while **Time Span** sets how far back the rows go. Lower **Display Level** (−96 to 0 dB, default −6 dB) to enlarge quiet waveforms.
- **Stereo 3D**: Height shows how strong the sound is in each direction. In Flat and Valley, the center is sound shared equally by both channels, and the outer edges are sound with opposite polarity. In Ring and Sphere, shared sound is at the front, left and right are at the sides, and opposite polarity is at the back. Tunnel is the same except that shared sound is at the bottom and opposite polarity at the top. A mono signal rises only where shared sound is shown. With the default Surface and Sphere, a translucent film swells and brightens where the sound is strong, and rings move from the equator toward the poles to show how the past flows.
- **Chroma Spiral 3D**: Height shows the current strength of each pitch. The same note always lies in the same direction, one turn farther along for each octave, so octaves line up. In Flat, the spiral lies on the floor with lower octaves nearer the center; in Helix, higher octaves are higher up, and the vertical line that joins the octaves of a note lights while it sounds. Set the range with **Lowest Octave** and **Highest Octave**. This graph shows only the present.
- **Rhythm Analyzer 3D**: Each lane shows one part of the rhythm. Hits rise at the front as curtains of light across the lane, then sink and flow away as lines. Stronger hits are taller and brighter. The thin lines across all lanes mark beats once the timing is known; until then, they are only evenly spaced guides. **Display** selects three **Frequency bands** (default) or **Drums** (Kick, Snare, Hi-hat, and Cymbals), with the same detection limits as [Rhythm Analyzer](#tune-and-read-the-graphs).
- **Tonnetz 3D**: Shows harmony as shapes on a lattice of notes. Horizontal neighbors are a perfect fifth apart, and diagonal neighbors a major or minor third apart. Notes rise and glow with their strength, lines light when both of their notes sound, and a triangle lights when its three notes form a major or minor triad. As the chords change, the lattice glides to keep the sounding notes near the middle. The same notes repeat across the lattice, and the repeats farther away light only faintly.

## Add motion and effects

Attach visual effects to any item or the background and reorder them to shape the look:
- **Opacity**, **Glow**, **Outline**, **Blur**, **Trail**, **Scale Pulse**, **Symmetry**, **Shake**, **Particles**, **Ken Burns** (for artwork/video/background images), **Flash** (background), and **Backplate** (a customizable plate behind the item with **Fill color**, **Fill opacity**, **Border color**, **Border width**, **Corner radius**, and **Margin**).
- **Edge Fade**: Softens the edges of an item to transparency in **Rectangle** (**Top**, **Bottom**, **Left**, **Right** fade widths, 0–100%) or **Circle** (**Fade width**, 0–100%) shape (defaults: 10% top and bottom, 0% left and right, 20% for Circle), always applied last; it also hides anything outside the item area.
- **Transform**: Scales (**Horizontal scale** / **Vertical scale**, 0–300%, default 100% = unchanged), skews (**Horizontal skew (°)** / **Vertical skew (°)**, −60° to +60°), rotates (**Rotation angle (°)**, −180° to +180°; positive turns clockwise), and shifts (**Horizontal offset** / **Vertical offset**, −100% to +100%; positive moves right or down) an item or the background around its center. Skew, rotation, and offsets start at 0.
- **Trail Feedback**: Resizes (**Zoom**, −2% to +2%, default +2%; positive expands), rotates (**Rotation angle (°)**, −3° to +3°, default 1.15°; positive turns clockwise), and drifts (**Horizontal flow** / **Vertical flow**, −1% to +1%, default 0%; positive moves right or down) repeated trail echoes.

Effects can run steadily or respond to **Time**, overall **Level**, or the strength of low, mid, and high frequencies with **Bass**, **Mid**, and **Treble**. **Beat** peaks on each beat and dips smoothly between beats, following the detected beat or, during MIDI playback, the file's beats; **Width** responds to the stereo spread. **Amount** (0–1) sets the effect strength: for **Opacity** it is the item's visibility (1 is fully visible); for **Transform** 0 leaves the item unchanged and 1 applies the settings fully; for **Trail Feedback** 0 stops the resizing, rotation, and drift and leaves only a short trail. **Depth** sets how far the selected modulation source moves the effect away from **Amount**, and **Speed** sets how fast a **Time**-driven change cycles. If animation slows down, lower **Quality** or use **Auto**.

In Safari on a Mac, and in every browser and app on iPhone and iPad, **Blur**, **Color Adjust**, and **Color Map** have no effect, and **Glow** looks weaker.

### Color Adjust and Color Map

Use **Color Adjust** to correct artwork or video colors, or **Color Map** to recolor an image by its brightness. Both work on items and the background. **Amount** blends the original (0) with the full result (1, the default); the modulation controls above can animate this blend.

**Color Adjust** starts with neutral settings:

- **Brightness** (−100–100%, default 0) darkens or lightens the image. **Contrast** (0–300%, default 100%) increases or reduces the difference between dark and light areas. **Saturation** (0–300%, default 100%) controls color intensity; 0 makes the image grayscale. **Hue** (−180–180°, default 0°) rotates the colors.
- Open **Advanced** for **Levels** and **White balance**. **Input black** (0–99%, default 0%) and **Input white** (1–100%, default 100%) select the original levels treated as black and white. Raise Input black to deepen shadows, or lower Input white to brighten highlights; values beyond these limits lose detail. Input black must stay below Input white. **Gamma** (0.1–4, default 1) adjusts midtones: higher values lighten them, lower values darken them.
- **Output black** and **Output white** (0–100%, defaults 0% and 100%) set the resulting endpoints: raise Output black for faded shadows or lower Output white for dimmer whites. Swapping these endpoints reverses the tonal range. **Temperature** (−100–100%, default 0) shifts toward warm red at positive values and cool blue at negative values. **Tint** (the same range) shifts toward magenta at positive values and green at negative values. **Invert** reverses each color channel and starts off.

For a subdued background behind lyrics, start with Saturation 60% and Brightness −15%. To reveal dark artwork without strongly lifting black, try Gamma 1.2.

**Color Map** assigns palette colors from dark to light, starting with a continuous black-to-white palette. Edit the palette stops or apply a preset; **Reverse gradient** swaps the color order, and the existing color-motion controls animate it. **Steps** selects **Continuous** for smooth transitions or 2–16 distinct levels. With 2 steps, **Threshold** (0–100%, default 50%) divides the image into dark and light regions mapped to two colors; raising it expands the region using the dark-side color. For a two-color poster, use a dark blue-to-gold palette with 2 steps and adjust Threshold to retain the subject. For a softer tint, use Continuous and lower Amount.

## Presets, sharing, backup, and display settings

Use the preset dialog to save, reload, rename, or delete named layouts; built-in presets stay available. When the list is long, type part of a name in the search box at the top of the dialog to narrow it. **Settings > Backup / Restore** backs up saved Visualizer presets and their background images, but not the current working layout.

Select **Share** in the toolbar to copy a link to the current layout (background images are not included in links; use **Backup / Restore** for images). In the desktop app or browser extension, copy a share link and select **Import Link** or press **Ctrl+V** (**⌘V** on Mac) in Visualizer. An imported layout replaces the current one without asking; to go back, open **Edit** and select **Undo**.

In **Settings > Config...**, enable **Sync Visuals to Audio** to align the display with speaker output; audio may be delayed to keep them in sync. If graphs do not move, ensure **Use WebAssembly audio processing** is enabled in **Audio Configuration** and that audio is playing through EffeTune.

**Visualizer HDR** in **Settings > Config... > Display** is off by default. Enable it to allow brighter highlights on a compatible HDR display, with HDR enabled in the operating system. Your browser or desktop app and graphics hardware must also support HDR output. Each display automatically uses SDR when HDR output is unavailable. This setting applies to the whole Visualizer and Clean Feed, is remembered on this device, and is separate from presets and share links.

[Display Troubleshooting](faq.md#26-display-troubleshooting)

[← Back to README](../README.md)

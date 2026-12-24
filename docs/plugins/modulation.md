---
title: "Modulation Plugins - Chorus, Phaser & Pitch Shifter - EffeTune"
description: "Modulation effects including Auto Filter, Auto Pan, Chorus, Doppler Distortion, Frequency Shifter, Phaser, Pitch Correction, Pitch Shifter, Rotary Speaker, Tremolo, and Wow Flutter."
lang: en
---

# Modulation Plugins

A collection of plugins that add movement and variation to your music through modulation effects. These effects can make your digital music feel more organic and dynamic, enhancing your listening experience with subtle or dramatic variations in sound.

## Plugin List

- [Auto Filter](#auto-filter) - Sweeps a resonant filter with an LFO or the music's amplitude envelope
- [Auto Pan](#auto-pan) - Moves stereo-pair level smoothly across the listening field
- [Chorus](#chorus) - Adds moving delayed voices for chorus, ensemble, flanging, or vibrato
- [Doppler Distortion](#doppler-distortion) - Simulates the natural, dynamic shifts in sound from subtle speaker cone movement
- [Frequency Shifter](#frequency-shifter) - Translates frequencies, applies ring modulation, or creates a barber-pole shift
- [Just Intonation](#just-intonation) - Retunes practice recordings and MIDI accompaniments toward just intonation
- [Mode Swap](#mode-swap) - Compare scales and modes without changing the home note
- [Phaser](#phaser) - Creates moving peaks and notches with classic or barber-pole sweeps
- [Pitch Correction](#pitch-correction) - Corrects the pitch of individual musical notes, including notes sounding together
- [Pitch Shifter](#pitch-shifter) - Changes the pitch of your music without affecting playback speed
- [Pitch Shifter HQ](#pitch-shifter-hq) - Changes pitch with fewer phase artifacts when sound quality matters more than latency or CPU use
- [Rotary Speaker](#rotary-speaker) - Combines independent horn and drum motion for a rotary-speaker effect
- [Swing](#swing) - Adjusts swing strength and timing without changing pitch
- [Tremolo](#tremolo) - Creates rhythmic volume variations for a pulsing, dynamic sound
- [Wow Flutter](#wow-flutter) - Recreates the gentle pitch variations of vinyl records and tape players

## Auto Filter

Auto Filter moves a resonant filter automatically. **LFO** mode repeats a sweep, while **Envelope** mode follows the music's level for Envelope Filter and Auto Wah sounds.

### Sound Enhancement Guide

- For gentle tonal motion, choose **LFO**, **Low-pass**, a wide frequency range, low **Resonance**, and **Mix** around 30–50%.
- For an Auto Wah response, choose **Envelope**, **Band-pass**, raise **Resonance**, and adjust **Sensitivity** until accents open the filter without holding it fully open.
- Use a slower **Attack** to soften the reaction to percussion; use a longer **Release** for a smoother return between notes.

### Parameters

- **System Presets** — use **Auto Filter Sweep**, **Stereo Filter Sweep**, **Envelope Filter**, **Auto Wah**, or **Reverse Auto Wah** to load a complete starting point. Adjust individual parameters afterwards to refine it.
- **Mode** — **LFO** sweeps periodically; **Envelope** follows signal level.
- **Filter Type** — **Low-pass** retains frequencies below the moving cutoff, **Band-pass** emphasizes the region around it, and **High-pass** retains frequencies above it.
- **Minimum Frequency / Maximum Frequency** (20–20,000 Hz) — set the sweep limits. If supplied in reverse order, EffeTune sorts them; equal values hold the filter stationary. The available upper limit can be lower at lower playback sample rates.
- **Resonance** (Q 0.5–20) — higher values emphasize the moving cutoff more strongly.
- **Mix** (0–100%) — blends dry and filtered sound; 0% is transparent dry.
- **Rate** (0.05–20 Hz), **Waveform** (Sine/Triangle), and **Stereo Phase** (0–180°) — control LFO speed, trajectory, and the offset within each stereo pair. They are used only in LFO mode.
- **Sensitivity** (0–60 dB), **Attack** (1–500 ms), **Release** (10–2,000 ms), and **Direction** (Up/Down) — control how strongly and how quickly the envelope moves, and whether louder sound raises or lowers the cutoff. They are used only in Envelope mode.

## Auto Pan

Auto Pan moves the level of each stereo pair between left and right. If the audio has an unpaired channel, that channel remains centered.

### Sound Enhancement Guide

- Start with **Rate** around 0.2–0.5 Hz and moderate **Depth** for slow, unobtrusive movement.
- Reduce **Width** when headphone movement feels too wide; offset **Center** when the recording needs a stable bias to one side.
- **Triangle** gives a more uniform traverse; **Sine** slows near the ends for gentler motion.

### Parameters

- **System Presets** — use **Gentle Auto Pan**, **Wide Auto Pan**, or **Fast Auto Pan** to load a complete starting point. Adjust individual parameters afterwards to refine it.
- **Rate** (0.05–20 Hz) — sets movement speed.
- **Depth** (0–100%) — sets how far level moves around the center; 0% is neutral.
- **Center** (-100–100%) — shifts the midpoint left or right.
- **Width** (0–100%) — sets the usable stereo span.
- **Waveform** — chooses **Sine** or **Triangle** motion.
- **Phase** (0–360°) — sets the starting point of the repeating movement.

## Chorus

Chorus adds moving delayed copies of the music. Its modes cover **Stereo Chorus**, **Ensemble**, **Flanger**, and **Vibrato**; Delay and Depth can make the processed sound feel slightly behind the original.

### Sound Enhancement Guide

- Use **Classic Chorus** or **Stereo Chorus** for moderate width and animation on dense recordings.
- Use **Ensemble** with more **Voices** for a denser, smoother layer; excessive depth can make pitch motion obvious.
- **Flanger** uses the shortest delay and is the only mode that uses **Feedback**. Positive and negative values give different comb-filter polarity.
- **Vibrato** is fully wet by design: use a moderate **Rate** and **Depth** for controlled pitch movement.

### Parameters

- **System Presets** — use **Classic Chorus**, **Stereo Chorus**, **Ensemble**, **Flanger**, **Jet Flanger**, or **Vibrato** to load a complete starting point. Adjust individual parameters afterwards to refine it.
- **Mode** — selects Chorus, Stereo Chorus, Ensemble, Flanger, or Vibrato.
- **Rate** (0.05–10 Hz) — sets modulation speed.
- **Delay** (0.5–30 ms) — sets nominal wet-path delay.
- **Depth** (0–20 ms) — sets delay excursion and is automatically limited to the current **Delay** value.
- **Voices** (1–6) — sets the number of moving voices in Chorus and Ensemble; other modes ignore it.
- **Stereo Spread** (0–100%) — offsets motion within each stereo pair in Stereo Chorus, Ensemble, Flanger, and Vibrato. Chorus mode ignores it.
- **Feedback** (-75–75%) — returns wet output to the delay in Flanger mode only.
- **Mix** (0–100%) — linearly blends dry and wet sound; Vibrato ignores it and remains 100% wet. 0% is transparent in other modes.

Changing Mode or Voices may briefly emphasize the original sound to keep the transition smooth.

## Doppler Distortion

Experience a unique audio effect that brings a touch of natural movement to your music. Doppler Distortion simulates the gentle distortions created by the physical movement of a speaker cone. This effect introduces slight changes in the sound's depth and tone, much like the familiar pitch shifts you hear when a sound source moves relative to you. It adds a dynamic, immersive quality to your listening experience by making the audio feel more alive and engaging.

### Parameters

- **Coil Force (N / V)**
  Controls how strongly the input signal drives the simulated speaker coil movement. Higher values result in a more pronounced Doppler distortion.

- **Speaker Mass (kg)**  
  Simulates the weight of the speaker cone, affecting how naturally the movement is reproduced.  
  - **Higher values:** Increase the inertia, resulting in a slower response and smoother, subtler distortions.  
  - **Lower values:** Reduce the inertia, causing a quicker, more pronounced modulation effect.

- **Spring Constant (N/m)**  
  Determines the stiffness of the speaker's suspension. A higher spring constant produces a crisper, more defined response.

- **Damping Factor (N·s/m)**  
  Adjusts how quickly the simulated movement settles, balancing lively motion with smooth transitions.  
  - **Higher values:** Lead to faster stabilization, reducing oscillations and producing a tighter, more controlled effect.  
  - **Lower values:** Allow the movement to persist longer, resulting in a looser, more extended dynamic fluctuation.

### Recommended Settings

For a balanced and natural enhancement, start with:
- **Coil Force:** 8.0 N / V
- **Speaker Mass:** 0.03 kg  
- **Spring Constant:** 6000 N/m  
- **Damping Factor:** 1.5 N·s/m  

These settings provide a subtle Doppler Distortion that enriches the listening experience without overpowering the original sound.

## Frequency Shifter

Frequency Shifter moves every frequency component by a fixed number of hertz rather than by a musical interval. **Ring Mod** creates metallic sidebands, while **Barber-pole** creates the impression of a shift that keeps rising or falling. The effect adds a short processing delay that varies with sample rate, including when Mix is 0%.

### Sound Enhancement Guide

- For subtle animation, choose **Shift** and begin near ±5–15 Hz. Unlike pitch shifting, harmonic intervals are intentionally changed.
- Choose **Ring Mod** for metallic or bell-like sidebands; lower **Carrier Frequency** values retain more of the source's rhythm.
- Use **Barber-pole** at a slow **Rate** for a continuous spectral-motion illusion. Keep **Mix** moderate when the effect masks pitch or speech clarity.

### Parameters

- **System Presets** — use **Shift Up**, **Shift Down**, **Fine Detune**, **Ring Modulator**, **Barber-pole Up**, or **Barber-pole Down** to load a complete starting point. Adjust individual parameters afterwards to refine it.
- **Mode** — selects Shift, Ring Mod, or Barber-pole processing.
- **Shift** (-5,000–5,000 Hz) — fixed signed translation in Shift mode; positive moves components upward and negative moves them downward.
- **Carrier Frequency** (0.1–10,000 Hz) — multiplication frequency in Ring Mod mode.
- **Minimum Shift / Maximum Shift** (0–5,000 Hz) — barber sweep limits. EffeTune sorts reversed values; equal values make the barber shift stationary.
- **Rate** (0.01–2 Hz) and **Direction** (Up/Down) — control barber sweep speed and direction.
- **Stereo Phase** (0–180°) — offsets the carrier or sweep between the left and right channels of each stereo pair in all modes.
- **Mix** (0–100%) — blends matched-delay dry and shifted sound; 0% is dry in level but still carries the documented fixed latency.

If a large shift sounds rough or metallic in an unwanted way, reduce Shift or Mix.

## Just Intonation

Just Intonation adjusts the pitch of notes in practice recordings and rendered MIDI accompaniments to bring their intervals closer to simple frequency ratios. This can reduce the audible pulsing, or beating, in sustained chords played in equal temperament.

### Sound Enhancement Guide

- If you don't know the key or the music changes key, try **Auto** under **Mode**. Detection can lag behind a key change. If the tuning sounds off, set the key manually.
- For a C major accompaniment, set **Mode** to **Major** and **Key** to **C**. For A minor, choose **Minor** and **A**.
- For MIDI practice, load a SoundFont in [**SoundFont Player**](others.md#soundfont-player) with **SoundFont Library…**, then place **Just Intonation** after it in the **Effect Pipeline**.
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

## Mode Swap

Mode Swap lets you hear the same recording in different scales. It raises or lowers selected notes by a semitone while keeping the home note and rhythm. Set **Conversion** to **Swap** (default) to switch between major and minor, or **Scales** to choose both scales yourself.

### Listening Guide

- Try a clear melody in C major. Set **Input Mode** to **Major** and **Key** to **C**, then switch **Minor Scale** while listening to the same passage. Use the table below to listen for what happens to E, A, and B.
- With **Melodic**, listen to a phrase like G–A–B–A–G. The intended result is G–A–B–A♭–G. The first A is approached from below and stays A. The second is approached from above and becomes A♭.
- For a passage in C minor, select **Minor** and set **Key** to **C**. E♭, A♭, and B♭ are raised to E, A, and B where present. Any A or B already in the recording keeps its pitch.
- If you don't know the key, start with **Auto** and a passage that stays in one key. The estimate takes time to settle and can lag behind key changes. If the effect shifts the wrong notes, try setting the input mode and key manually.
- For a passage in C Dorian, choose **Scales**, set **Key** to **C** and **From** to **Dorian**. Switch **To** between **Dorian** and **Harmonic Minor**. Listen for A moving down to A♭ and B♭ moving up to B, even when the two notes sound together.

### Parameters

**Key** sets the recording's home note from **C** to **B**. Set it manually in **Scales** or when you select **Major** or **Minor** in **Swap**.

#### Swap

- **Input Mode** selects the mode of the recording. **Auto** (default) estimates the input key and mode. The audio keeps its original pitches while the key is undetermined. **Major** converts to the selected minor scale, and **Minor** converts to major.
- **Minor Scale** selects the output scale for major input, including when **Auto** detects a major key. With **Input Mode** set to **Minor**, the control is disabled and retains its selection.

| **Minor Scale** | Notes lowered by a semitone | What you hear for E, A, and B in C major |
|---|---|---|
| **Natural** (default) | Third, sixth, and seventh | E♭, A♭, B♭ |
| **Harmonic** | Third and sixth | E♭, A♭, B |
| **Melodic** | Third always. Sixth and seventh when approached from above. | E♭, A, B ascending. E♭, A♭, B♭ descending. |

#### Scales

- **From** selects the scale of the recording. **To** selects the scale you want to hear. Start with **Ionian** for major or **Aeolian** for natural minor. Each note moves to the same position in the new scale. Notes outside **From** keep their pitch. Choose the same scale in both fields to hear the original with the same delay.
- **Melodic Minor (Ascending)** uses the ascending form even when the melody descends. To hear the sixth and seventh change with the direction of the melody, use **Swap** with **Melodic**.
- Open **Edit degrees** under either scale to customize it. Count from the home note (1). Relative to major, **♭** lowers a note by a semitone and **♯** raises it by a semitone. Adjust 2, 3, 6 and 7 individually. For 4 and 5, choose **4 / 5**, **♯4 / 5** or **4 / ♭5**. Each field offers 48 scales in all. Nine have names and the others show **Custom** with the selected degrees.

### Status

The status line below the controls shows the delay added by the effect (**Latency**) in milliseconds. In **Auto**, it also shows the detected key before conversion, such as **C Major** or **A Minor**. A dash means the key is still unknown.

### Compatibility and Limits

- In dense recordings, some of an original pitch may remain audible alongside the shifted note. Dense accompaniment or repeated notes can make direction harder to estimate in **Melodic**. Try **Natural** or **Harmonic** for a fixed scale.
- Use a processing rate of 44.1, 48, 88.2, 96, 176.4, 192, 352.8, or 384 kHz. For **Channel**, select **Stereo** for mono or the first stereo pair, or choose an available pair such as **3+4**. If the effect is unavailable, the message below its controls explains why and the audio passes through unchanged.
- The effect adds about a quarter of a second of delay. Audio file export ends at the input file's length. To keep the ending, add silence to the end of the input file before exporting. Allow at least the total delay of the effects in use.

## Phaser

Phaser mixes the original sound with filtered copies to create moving peaks and notches. **Classic** sweeps back and forth, while **Barber-pole** suggests continuous upward or downward movement.

### Sound Enhancement Guide

- Start with **Classic Phaser**, 4–6 **Stages**, moderate **Range**, and **Mix** near 50% for clear notches without excessive resonance.
- Raise **Stages** and **Feedback** for a deeper pattern; reduce them if transients become too colored.
- Use **Stereo Phase** for width while remembering that each adjacent stereo pair repeats the same relation.
- Choose **Barber-pole Up/Down** for continuous motion rather than an ordinary returning sweep.

### Parameters

- **System Presets** — use **Classic Phaser**, **Deep Phaser**, **Stereo Phaser**, **Barber-pole Up**, or **Barber-pole Down** to load a complete starting point. Adjust individual parameters afterwards to refine it.
- **Mode** — selects Classic or Barber-pole.
- **Rate** (0.05–10 Hz) — sets sweep speed.
- **Center Frequency** (80–8,000 Hz) — sets the geometric center of the sweep.
- **Range** (0–6 octaves) — sets sweep span in logarithmic frequency.
- **Stages** (2–12, even) — sets the number of all-pass sections; more stages create more notches.
- **Feedback** (-90–90%) — returns phased output to the input; magnitude sharpens the pattern and sign changes emphasis.
- **Stereo Phase** (0–180°) — offsets motion within each stereo pair.
- **Direction** (Up/Down) — controls Barber-pole direction and is ignored in Classic mode.
- **Mix** (0–100%) — linearly blends dry and phased sound; the middle region normally produces the deepest cancellation.

Changing Mode, Stages, or Direction may briefly emphasize the original sound to keep the transition smooth.

## Pitch Correction

Pitch Correction brings musical notes in a recording closer to the pitches of a selected scale in equal temperament. It adjusts each detected note separately, even in chords and ensembles, while leaving unpitched sounds such as percussion and consonants largely intact. Use it to correct out-of-tune singing or instruments, or to reduce expressive pitch variation for a deliberately synthetic sound.

### Listening Guide

- **Natural** (default, **Speed** 250 ms, **Chromatic**) corrects the center pitch of notes while preserving most vibrato and expressive slides. Start with this preset for everyday listening and lower **Amount** if the result sounds overly corrected.
- **Fast Tune** (**Speed** 5 ms, **Chromatic**) makes sustained notes steadier. Try it for a more synthesizer-like sound in orchestral recordings or to reduce pitch fluctuations in fretless or upright bass recordings. Increase **Speed** to retain more natural slides.
- **Hard Tune** (**Speed** 0 ms, **Auto**) produces the stepped, electronic-sounding pitch changes associated with strongly corrected vocals. Set **Scale** and **Key** to match the music if the automatic estimate is incorrect.

### Parameters

- **Amount** (0–100%, default 100%) sets the strength of the correction. At 0% the pitch is unchanged. At 100% the full calculated correction is applied.
- **Speed** (0–500 ms, default 250 ms) controls how quickly the correction follows pitch changes. Lower values flatten vibrato and slides. At 0 ms the correction follows pitch changes immediately, making transitions between notes sound stepped. Higher values preserve more of the original pitch movement while correcting the center of sustained notes.
- **Scale** chooses the allowed target notes. **Chromatic** (default) allows all 12 notes in each octave. **Auto** uses the detected major or minor scale, with chromatic correction while the key is unknown. For manual selection, choose **Ionian** (major), **Dorian**, **Phrygian**, **Lydian**, **Mixolydian**, **Aeolian** (natural minor), **Locrian**, **Harmonic Minor**, or **Melodic Minor (Ascending)**.
- **Key** sets the tonic from **C** to **B**, including the sharps. This control is disabled with **Chromatic** or **Auto**.
- **Reference** (400–480 Hz, 0.1 Hz steps, default 440 Hz) sets the frequency of A4. For a recording originally tuned to A = 442 Hz, change this to 442 Hz to retain that tuning.
- **Max Voices** (1–32, default 8) limits how many pitches can be corrected at once. For dense chords, try 12 or 16.
- **Max Warps** (0–7, default 2) limits how many of those pitches can receive extra correction that follows rapid changes such as vibrato. At 0, all pitches use standard correction. Raise this if several voices wobble at once. Higher limits can increase CPU use. If playback breaks up, lower either limit.

All three system presets set **Amount** to 100% and retain your selected **Key** and **Reference**.

### Status

**Latency** below the controls shows the delay added by the effect in milliseconds. With **Auto**, **Key** shows the estimated key, such as **C Major** or **A Minor**. A dash indicates that the key is still unknown. If the estimate is incorrect, choose the scale and key manually.

### Compatibility and Limits

- When several singers or instruments play the same note, the effect adjusts their combined pitch. Beating between performers can remain. Closely spaced harmonics, particularly those less than about 8 Hz apart, may be corrected together according to the stronger note, and overlapping harmonics can produce imperfect correction or audible traces of the original pitch.
- The beginnings of notes may be incompletely corrected while their pitches are being detected. Incorrectly detected pitches can move toward the wrong scale note, and reverb tails can retain some of the original pitch.
- At very low **Speed**, slides between notes become more stepped along with the reduction in vibrato. When many pitches fluctuate at once, the less prominent ones may retain pitch variation even with **Speed** set to 0 ms.
- The supported fundamental pitch range is A0 to C8 (approximately 27.5 Hz to 4.19 kHz at standard tuning). Harmonics above approximately 12.8 kHz retain their original pitch.
- Use a processing rate of 44.1, 48, 88.2, 96, 176.4, 192, 352.8, or 384 kHz. For **Channel**, choose **Stereo** for mono output or the first stereo pair, or select another available stereo pair. If the effect is unavailable, the audio passes through unchanged and the reason appears below the controls.
- Pitch Correction adds about a quarter of a second of fixed delay. Audio file export ends at the input file's length, so add silence at the end of the input file equal to at least the total effect latency to retain the ending.

## Pitch Shifter

An effect that changes the pitch of your music without affecting its playback speed. This allows you to experience your favorite songs in different keys, making them sound higher or lower while maintaining the original tempo and rhythm.

### Parameters
- **Pitch Shift** - Changes the overall pitch in semitones (-6 to +6)
  - Negative values: Lowers the pitch (deeper, lower sound)
  - Zero: No change (original pitch)
  - Positive values: Raises the pitch (higher, brighter sound)
- **Fine Tune** - Makes subtle pitch adjustments in cents (-50 to +50)
  - Allows for precise tuning between semitones
  - Perfect for minor adjustments when a full semitone is too much
- **Window Size** - Controls the analysis window size in milliseconds (80 to 500ms)
  - Smaller values (80-150ms): Better for transient-rich material like percussion
  - Medium values (150-300ms): Good balance for most music
  - Larger values (300-500ms): Better for smooth, sustained sounds
- **XFade Time** - Sets the crossfade time between processed segments in milliseconds (20 to 40ms)
  - Affects how smoothly the pitch-shifted segments blend together
  - Lower values may sound more immediate but potentially less smooth
  - Higher values create smoother transitions between segments, but may increase sound wavering and create an overlapping sensation

## Pitch Shifter HQ

A higher-quality pitch shifter for careful listening when reduced phase smearing is worth extra CPU use and about 107-116ms of delay. It changes pitch without changing playback speed and keeps spectral components more firmly grouped than the standard Pitch Shifter. If this effect is unavailable on your device, the audio passes through unchanged.

Pitch Shifter HQ does not preserve formants. Larger shifts therefore change the apparent character of voices and instruments as well as their pitch.

### Listening Experience Guide

- For a subtle change, start with **Pitch Shift** at -1 or +1 and leave **Fine Tune** at 0.
- Use **Fine Tune** to match music that is slightly sharp or flat without moving by a full semitone.
- Choose Pitch Shifter HQ instead of the standard Pitch Shifter when fewer phase artifacts are worth the extra CPU use and delay. Use the standard version for latency-sensitive listening or lower-powered devices.
- Compare larger shifts carefully: the pitch remains stable, but the lack of formant preservation makes the tonal character change more obvious.

### Parameters

- **Pitch Shift** - Changes the overall pitch in semitones (-6 to +6)
  - Negative values lower the pitch; positive values raise it
  - Zero leaves the pitch unchanged
- **Fine Tune** - Adjusts pitch in cents (-50 to +50)
  - Use it for precise adjustment between semitones
  - 100 cents equals one semitone

## Rotary Speaker

Rotary Speaker splits the sound between a high-frequency horn and low-frequency drum, then gives them different rotation rates. Level movement and a short Doppler delay create the characteristic dual-rotor motion.

### Sound Enhancement Guide

- Select **Slow** for broad, relaxed movement and **Fast** for a more urgent rotary texture.
- Set **Acceleration** long enough to hear the rotors gather speed naturally when changing Speed State.
- Increase **Doppler Depth** for stronger pitch motion or **Amplitude Depth** for stronger level motion; moderate both for ordinary listening.
- Use **Rotor Balance** to favor the drum or horn, and reduce **Stereo Width** when headphones make the movement too broad.

### Parameters

- **System Presets** — use **Rotary Slow**, **Rotary Fast**, **Gentle Rotary**, **Vintage Rotor Slow**, or **Vintage Rotor Fast** to load a complete starting point. Adjust individual parameters afterwards to refine it.
- **Speed State** — **Stop**, **Slow**, or **Fast** target. During a change, the rotors accelerate or slow down smoothly without interrupting the sound.
- **Speed** (25–200%) — scales both internal rotor rates while preserving their difference.
- **Acceleration** (0.1–10 s) — sets how quickly the rotors approach a new speed.
- **Crossover** (200–2,000 Hz) — divides drum and horn bands.
- **Rotor Balance** (-100–100%) — favors the drum at negative values and horn at positive values.
- **Stereo Width** (0–100%) — sets paired-channel spatial separation.
- **Doppler Depth** (0–100%) — sets moving-delay pitch motion.
- **Amplitude Depth** (0–100%) — sets level modulation from virtual rotor orientation.
- **Mix** (0–100%) — blends dry and rotary sound; 0% is transparent dry.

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

## Tremolo

An effect that adds rhythmic volume variations to your music, similar to the pulsing sound found in vintage amplifiers and classic recordings. This creates a dynamic, expressive quality that adds movement and interest to your listening experience.

### Listening Experience Guide
- Classic Amplifier Experience:
  - Recreates the iconic pulsing sound of vintage tube amplifiers
  - Adds rhythmic movement to static recordings
  - Creates a hypnotic, engaging listening experience
- Vintage Recording Character:
  - Simulates the natural tremolo effects used in classic recordings
  - Adds vintage character and warmth
  - Perfect for jazz, blues, and rock listening
- Creative Atmosphere:
  - Creates dramatic swells and fades
  - Adds emotional intensity to music
  - Perfect for ambient and atmospheric listening

### Parameters
- **Rate** - How fast the volume changes (0.1 to 50 Hz)
  - Slower (0.1-2 Hz): Gentle, subtle pulsing
  - Medium (2-6 Hz): Classic tremolo effect
  - Faster (6-20 Hz): Dramatic, choppy effects
  - Very fast (20-50 Hz): Extremely rapid volume modulation that can add a rough or buzzy texture; use sparingly for comfortable listening
- **Depth** - How much the volume changes (0 to 12 dB)
  - Subtle (0-3 dB): Gentle volume variations
  - Medium (3-6 dB): Noticeable pulsing effect
  - Strong (6-12 dB): Dramatic volume swells
- **Ch Phase** - Phase difference between stereo channels (-180 to 180 degrees)
  - 0°: Both channels pulse together (mono tremolo)
  - 90° or -90°: Creates a swirling, rotating effect
  - 180° or -180°: Channels pulse in opposite directions (maximum stereo width)
- **Randomness** - How irregular the volume changes become (0 to 96 dB)
  - Low: More predictable, regular pulsing
  - Medium: Natural vintage variation
  - High: More unstable, organic sound
- **Randomness Cutoff** - How quickly the random changes happen (1 to 1000 Hz)
  - Lower: Slower, more gentle random variations
  - Higher: Quicker, more erratic changes
- **Randomness Slope** - Controls how aggressive the randomness filtering is (-12 to 0 dB)
  - -12 dB: Smoother, more gradual random variations (gentler effect)
  - -6 dB: Balanced response
  - 0 dB: Sharper, more pronounced random variations (stronger effect)
- **Ch Sync** - How synchronized the randomness is between channels (0 to 100%)
  - 0%: Each channel has independent randomness
  - 50%: Partial synchronization between channels
  - 100%: Both channels share the same randomness pattern

### Recommended Settings for Different Styles

1. Classic Guitar Amp Tremolo
   - Rate: 4-6 Hz (medium speed)
   - Depth: 6-8 dB
   - Ch Phase: 0° (mono)
   - Randomness: 0-5 dB
   - Perfect for: Blues, Rock, Surf Music

2. Stereo Psychedelic Effect
   - Rate: 2-4 Hz
   - Depth: 4-6 dB
   - Ch Phase: 180° (opposite channels)
   - Randomness: 10-20 dB
   - Perfect for: Psychedelic Rock, Electronic, Experimental

3. Subtle Enhancement
   - Rate: 1-2 Hz
   - Depth: 2-3 dB
   - Ch Phase: 0-45°
   - Randomness: 5-10 dB
   - Perfect for: Any music needing gentle movement

4. Dramatic Pulsing
   - Rate: 8-12 Hz
   - Depth: 8-12 dB
   - Ch Phase: 90°
   - Randomness: 20-30 dB
   - Perfect for: Electronic, Dance, Ambient

### Quick Start Guide

1. For a Classic Tremolo Sound:
   - Start with medium Rate (4-5 Hz)
   - Add moderate Depth (6 dB)
   - Set Ch Phase to 0° for mono or 90° for stereo movement
   - Keep Randomness low (0-5 dB)
   - Adjust to taste

2. For More Character:
   - Increase Randomness gradually
   - Experiment with different Ch Phase settings
   - Try different Rate and Depth combinations
   - Trust your ears

## Wow Flutter

An effect that adds subtle pitch variations to your music, similar to the natural wavering sound you might remember from vinyl records or cassette tapes. This creates a warm, nostalgic feeling that many people find pleasing and relaxing.

### Listening Experience Guide
- Vinyl Record Experience:
  - Recreates the gentle wavering of turntables
  - Adds organic movement to the sound
  - Creates a cozy, nostalgic atmosphere
- Cassette Tape Memory:
  - Simulates the characteristic flutter of tape decks
  - Adds vintage tape deck character
  - Perfect for lo-fi and retro vibes
- Creative Atmosphere:
  - Creates dreamy, underwater-like effects
  - Adds movement and life to static sounds
  - Perfect for ambient and experimental listening

### System Presets

Click **Effect Presets** in the effect header to compare complete transport behaviors.

- **Warped Record** - Deep, cyclic record warp.
- **Worn Cassette Motor** - Faster flutter with irregular movement.
- **Seasick Tape** - Extreme slow motion with independent stereo movement.

### Parameters
- **Rate** - How fast the sound wavers (0.1 to 20 Hz)
  - Slower (0.1-2 Hz): Vinyl record-like movement
  - Medium (2-6 Hz): Cassette tape-like flutter
  - Faster (6-20 Hz): Creative effects
- **Depth** - How strongly the delay time is modulated, which makes the pitch waver (0 to 40 ms)
  - Subtle (0-6 ms): Gentle vintage character
  - Medium (6-15 ms): Clearly audible tape/vinyl feel
  - Strong (15-40 ms): Dramatic special effects
- **Ch Phase** - Phase difference between stereo channels (-180 to 180 degrees)
  - 0°: Both channels waver together
  - 90° or -90°: Creates a swirling, rotating effect
  - 180° or -180°: Channels waver in opposite directions
- **Randomness** - How irregular the wavering becomes (0 to 40 ms)
  - Low: More predictable, regular movement
  - Medium: Natural vintage variation
  - High: More unstable, worn equipment sound
- **Randomness Cutoff** - How quickly the random changes happen (0.1 to 20 Hz)
  - Lower: Slower, more gentle changes
  - Higher: Quicker, more erratic changes
- **Randomness Slope** - Controls how aggressive the randomness filtering is (-12 to 0 dB)
  - -12 dB: Smoother, more gradual random variations (gentler effect)
  - -6 dB: Balanced response
  - 0 dB: Sharper, more pronounced random variations (stronger effect)
- **Ch Sync** - How synchronized the randomness is between channels (0 to 100%)
  - 0%: Each channel has independent randomness
  - 50%: Partial synchronization between channels
  - 100%: Both channels share the same randomness pattern

### Recommended Settings for Different Styles

1. Classic Vinyl Experience
   - Rate: 0.3-0.8 Hz (slow, gentle movement)
   - Depth: 2-6 ms
   - Randomness: 1-4 ms
   - Randomness Cutoff: 0.5-3 Hz
   - Ch Phase: 0°
   - Ch Sync: 100%
   - Perfect for: Jazz, Classical, Vintage Rock

2. Retro Cassette Feel
   - Rate: 4-6 Hz (faster flutter)
   - Depth: 1-3 ms
   - Randomness: 1-5 ms
   - Randomness Cutoff: 3-8 Hz
   - Ch Phase: 0-30°
   - Ch Sync: 80-100%
   - Perfect for: Lo-Fi, Pop, Rock

3. Dreamy Atmosphere
   - Rate: 1-2 Hz
   - Depth: 25-30 ms
   - Randomness: 20-25 ms
   - Ch Phase: 90-180°
   - Ch Sync: 50-70%
   - Perfect for: Ambient, Electronic, Experimental

4. Subtle Enhancement
   - Rate: 1-2 Hz
   - Depth: 2-5 ms
   - Randomness: 1-3 ms
   - Ch Phase: 0°
   - Ch Sync: 100%
   - Perfect for: Any music needing gentle vintage character

### Quick Start Guide

1. For a Natural Vintage Sound:
   - Start with slow Rate (0.5-1 Hz)
   - Add light Depth (2-6 ms)
   - Include a little Randomness (1-4 ms)
   - Use Randomness Cutoff around 0.5-3 Hz
   - Keep Ch Phase at 0° and Ch Sync at 100%
   - Adjust to taste

2. For More Character:
   - Increase Depth gradually
   - Add more Randomness
   - Experiment with different Ch Phase settings
   - Reduce Ch Sync for more stereo variation
   - Trust your ears

Remember: The goal is to add pleasant vintage character to your music. Start subtle and adjust until you find the sweet spot that enhances your listening experience!

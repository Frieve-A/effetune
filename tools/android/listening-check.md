# Android listening checks

Use these verifier tools to measure EffeTune playback on a physical Android handset. Run each trial on USB DAC and Bluetooth, with one external device connected at a time. Keep the recordings, trial manifests, and results together outside version control.

## Prepare the handset and recorder

From the repository root, generate the eight-minute, 48 kHz, 16-bit stereo test files. Allow about 185 MB for the two files.

```sh
node tools/android/listening-check.mjs generate out/android/listening
```

Copy `listening-signal.wav` and `listening-silence.wav` to the handset. Open the signal through EffeTune's **Open Music**. Set volume to 60%, unmute, use playback speed 1.0 and **Input Device: None**, and disable repeat, effects, and normalization. Start at least 30 seconds into the file with enough time remaining for the trial. Fix the Android media volume and external gain for the route. The signal carries two continuous pilots (850 and 1,350 Hz) and a two-tone code for each source second.

On one recorder, capture the selected external output on channel 1 and a fixed microphone at the phone speaker on channel 2. Prefer line output for the external route. For headphones, isolate a fixed microphone against the earpiece and verify that the phone microphone can hear each active phone speaker. Use integer PCM WAV at the same sample rate throughout, preferably 48 kHz. Disable automatic gain, keep both gains and microphone positions fixed, and check the recorder's overload indicators and waveform peaks in every take. If either clips, lower the recorder gain and repeat that calibration and trial at the new gain.

### Record controls for each route

- **Quiet.** Record both channels with playback and interfering sounds stopped.
- **External only and phone only.** Take separate stereo WAVs with the normal signal on each path alone. These captures measure usable signal levels and bleed into the other channel. Pick full-level 25 ms clips at several representative start phases and source codes in the channel being calibrated. Save their starting frame numbers as `positiveFrames.external` in `externalOnly` and `positiveFrames.phone` in `phoneOnly`.
- **Matching operations.** Play the silent WAV in EffeTune and repeat the trial with the same route, gains, timing, and interfering sounds. Include real ringing, answer and hang-up sounds, the companion's tone, physical unplugging and reconnecting, and Bluetooth prompts as applicable. Record the whole interval from baseline through recovery with padding for alignment. If one offset cannot align the operation throughout, repeat the control with tighter timing or bound the remaining variation in `jitterFrames`.

For a sensitivity check, use a waveform editor to mix a real 25 ms calibration clip, reduced by 20 dB, into a copy of an operation control. Test a loud operation sound and repeat with representative clips. When checking the phone channel, analyze the mixed copy as `recording` with the untouched control still in `controls`. Check that `phoneLeak.firstDetection` overlaps the known insertion and record any masked intervals. The analyzer checks the two pilots in 20 ms windows at 5 ms steps. It sets a channel's threshold 6 dB above the largest weaker pilot in quiet or opposite-route recordings and checks that the reduced positive clip would clear that threshold on both pilots even against opposing background phase. The resulting silence verdict covers detectable 25 ms starts at the calibrated level. Shorter or quieter leaks can fall below that limit.

Set `clockMinimum` to a measured floor for the external source-code tones in linear full-scale amplitude. Use 20 ms spans from the full-level reference and the matching negative controls. Choose a value above the relevant residual amplitudes and below both wanted code tones across the take, including the attenuated signals you intend to read. For a source second `s`, the expected bins are `2100 + 50 * (s % 32)` and `4200 + 50 * floor(s / 32)` Hz. Convert dBFS amplitude to linear amplitude with `10 ** (dBFS / 20)`. Leave the floor missing if the code cannot be calibrated.

## Run a trial

Check that EffeTune is audible on the intended external route before starting. On each route, use explicit device selection except for the extra system-default disconnect trial. The table gives the scenario name and which recorder frame marks to enter under `events`. In every trial, record at least two seconds of normal audio before `start` and at least ten seconds after the later of the return action and `routeReady`.

| `scenario` | Operation and event marks |
| --- | --- |
| `pause` | Pause (`start`) and play (`resume`) from the Player, notification, and lock screen in separate trials. Set `surface` to `player`, `notification`, or `lock`. Keep missing or unavailable controls as unobserved. |
| `screen` | Turn the screen off with the power button (`start`), wait at least 300 seconds, and turn it on (`release`). Leave playback running throughout. |
| `transient` | Run a temporary focus interruption or a real call that pauses playback. Mark suppression (`start`), focus release or call end (`release`), and EffeTune's observed `gain`. For a call also mark `ring` and `answer`, and stay connected at least ten seconds. |
| `os-mute` | For a real call where Android mutes the music while its position continues, mark `ring`, `answer`, suppression (`start`), and call end (`release`). |
| `app-duck`, `os-duck` | Run the companion's temporary ducking mode. Mark `start`, `release`, and `duckStable` at the start of a stable full second within the attenuation interval. Use `app-duck` when the EffeTune callback is observed and `os-duck` when system ducking is established. |
| `permanent` | Mark the companion's grant (`acquired`), EffeTune's observed loss (`start`), and the companion's release (`release`) at least ten seconds after acquisition. Wait ten more seconds before manual Play (`resume`, with `surface`). For a companion trial, record its observed audio device in `routeEvidence.competitor` using the same name or stable identifier as `routeEvidence.before`. For a real call, record `ring` and `answer`. |
| `disconnect` | Disconnect (`start`), wait at least ten seconds, reconnect the same device (`reconnected`), then wait at least ten seconds before manually resuming (`resume`, with `surface`). Repeat for `explicit` and `system-default` on both USB and Bluetooth. |

Use the [focus verifier](listening-focus/README.md) for reproducible focus requests. Build it with `node tools/android/listening-focus/build.mjs`, install its APK on the trial handset, and start the selected ten-second tone while EffeTune is on the intended route. Record the actual grant, release, and callback evidence. Run a separate real call from a second line for the call trial.

On a handset that supports split screen, place EffeTune's Player and the companion side by side **before** requesting focus. Record the Player button and position while the companion remains visible and holds focus. An API 37 emulator trial held focus for 10.009 seconds while the visible Player advanced from 00:35 to 00:40 at 60% volume. Verify the full ten-second grant-to-release interval on the trial handset and check for an unexpected focus change. For notification controls, record the actual notification surface and keep only observations from trials in which the companion retained the requested focus. If the required surface cannot be viewed without disturbing the trial, leave that surface unobserved.

Mark `routeReady` when the original external media route is observed. If it stayed available, use `resume` for `pause`, `reconnected` for `disconnect`, or `release` for the other scenarios. For calls and automatic recovery, allow up to 30 seconds to establish whether the original route returned, then observe sound and level for ten seconds without pressing Play. Use `routeEvidence.before` and `routeEvidence.after` to identify actual devices by name or another stable identifier. Record protocol changes such as A2DP to HFP and actual/preferred route IDs in `metadata`. If evidence establishes the route was absent throughout the entire 30-second interval, use `routeEvidence.absentThrough30s: true`.

Tie event timestamps and readouts to zero-based recorder frames. When using a second clock, record a synchronized mark on both clocks near the beginning and end to account for drift. Enter the worst conversion and event-mark uncertainty in recorder frames as `clockErrorFrames`. The timing checks require at most 5 ms (240 frames at 48 kHz). Enter unknown evidence as `null` or omit it. With an already authorized wireless ADB connection, `adb -s SERIAL shell dumpsys media_session`, `adb -s SERIAL shell dumpsys audio`, `adb -s SERIAL shell dumpsys power`, and timestamped logcat can supplement the acoustic and display observations. Use available debug Service snapshots to record the playback track, position, playing state, gain, and preferred and actual output. The phone may need its USB port for the DAC.

Allow extra recording time and hold time for the stated clock uncertainty. A ten-second hold between two independently marked events with ±4 ms error apiece needs at least 10.008 seconds between marks to establish the full ten seconds. A detection confined to an uncertain operation boundary can be indeterminate. Keep each trial in its own recording. If the end or route mark is lost, the analyzer can still identify phone-speaker leakage in the recorded trial, while a clean partial recording leaves that check indeterminate.

With a known error above 5 ms, the tool can still report a calibrated phone-speaker detection that falls wholly inside the trial for every allowed clock offset. A clean recording with that timing precision leaves the phone-leak check indeterminate.

On a debug build, use non-suspending logpoints to identify where an operation was received. For a Player tap, capture the command in `MainActivity.dispatch`. For system media controls, capture `MediaSession.Callback.onPlay` or `onPause` in `AudioService`. For a legacy notification action, capture the Intent action in `AudioService.onStartCommand`. Map the timestamp to the recorder clock and record the command, surface, receiver and frame in `metadata`, for example `"receivers":[{"operation":"pause","surface":"player","receiver":"MainActivity.dispatch","command":"playback.pause","frame":96000}]`. If the receiver could not be observed, enter `"receiver":null` and keep the actual surface, acoustic and state observations.

## Analyze the recording

Save a UTF-8 JSON manifest next to the recordings. WAV paths are relative to the manifest. This example shows the frame mapping and observations for a 48 kHz Player pause at 2 s and resume at 4 s. Replace its example values with your measurements.

```json
{
  "scenario": "pause",
  "route": "usb",
  "selection": "explicit",
  "pickup": "line",
  "surface": "player",
  "track": "listening-signal",
  "recording": "trial.wav",
  "quiet": "quiet.wav",
  "externalOnly": "dac-only.wav",
  "phoneOnly": "speaker-only.wav",
  "positiveFrames": {"external": [48000, 96480, 145440], "phone": [48000, 96480, 145440]},
  "controls": [{"file": "silent-pause.wav", "offsetFrames": 2400, "jitterFrames": 120}],
  "overloadChecked": {"external": true, "phone": true},
  "backgroundMatched": true,
  "clockErrorFrames": 120,
  "clockMinimum": 0.005,
  "events": {"start": 96000, "resume": 192000, "routeReady": 192000},
  "routeEvidence": {"before": "USB DAC", "after": "USB DAC"},
  "metadata": {"handset": "Example", "os": "Android version and API", "app": "Version/build", "mediaVolume": "8/15", "externalGain": "Fixed", "recorderGain": "20 dB / 28 dB", "batterySaver": false},
  "observations": [
    {"frame": 48000, "surface": "player", "track": "listening-signal", "playing": true, "position": 41.5, "volume": 60, "muted": false},
    {"frame": 108000, "surface": "player", "track": "listening-signal", "playing": false, "position": 42.5, "volume": 60, "muted": false},
    {"frame": 168000, "surface": "player", "track": "listening-signal", "playing": false, "position": 42.5, "volume": 60, "muted": false},
    {"frame": 240000, "surface": "player", "track": "listening-signal", "playing": true, "position": 43.5, "volume": 60, "muted": false}
  ]
}
```

- For a fixed external microphone, set `pickup` to `fixed-mic`. `offsetFrames` means the matched control frame minus the trial frame. `jitterFrames` bounds the remaining error in either direction, including operation timing variation. You can include multiple matched operation controls.
- Set `overloadChecked` for each verified channel and `backgroundMatched` after checking the controls above. For scenarios other than `pause`, add `"automaticWindowObserved": true` only after observing the specified interval without intervening.
- Record the same track title in `track` and each observation. Enter `frame` on the recorder clock, `position` in source seconds, and `volume` as EffeTune's percentage. Record before, during, and after with the actual `surface` (`player`, `notification`, `lock`, or `service`). Paused checks need two held-position readings at distinct frames. Notification and lock trials also need Player or Service gain observations. Record Player positions before and after screen-off, or during continuous ducking and OS muting, to verify the displayed progress. For `os-mute`, also record Player or Service positions close enough to bracket both acoustic edges on the same surface and track within one second.
- For `pause`, capture the visible surface used for both commands. For other trials, capture the Player display. Also capture the notification display during a transient pause and the selected notification or lock display when it supplies manual Play. Missing surface observations leave that display check indeterminate. Service rows provide independent evidence about gain, held position, and playing position.
- Mark the Pause tap at `start`, then record when the button shows the paused state. If the lock screen or notification has no position readout, record two stopped Service positions for the same track at distinct times. The recording establishes when the original sound ends and whether it returns before Play. Buffered sound can continue after the Service reports a pause. The result records the tap-to-sound-stop latency in `externalDuringEvent.secondsFromActionToLastSound` and the first observed paused states in `pauseObservations.visibleFrame` and `pauseObservations.serviceFrame`. The phone microphone is checked throughout the transition.
- For manual Play after a pause, route disconnect or permanent focus loss, record the tap, any still-paused display, the first playing display and the returned sound. A paused observation while playback is starting is valid. Once the surface shows playing or the recording establishes that playback has resumed, a later paused observation on that surface is a discrepancy.
- For focus scenarios add `focus`, for example `{"source":"companion","request":"GAIN_TRANSIENT","observed":"LOSS_TRANSIENT","granted":true,"released":true,"interrupted":false}`. Record `GAIN`/`LOSS` for permanent loss, `GAIN_TRANSIENT_MAY_DUCK` with `LOSS_TRANSIENT_CAN_DUCK` or `OS_DUCK` for ducking, or `{"source":"call","observed":"OS_MUTE"}` for system call muting. Use the branch that the trial evidence supports. If the companion's timed grant preceded EffeTune's interruption, include the separate `events.acquired` frame.
- After transient loss, the trial must remain paused through EffeTune's observed `gain`. Capture audio continuously from route availability, including the interval between release and gain. The first actual sound and recovered level are measured during the first ten seconds on the available route. A negative `secondsFromGain` places the observed window before GAIN, and the hold check evaluates any early audio separately. For duck trials, `externalDuringEvent` measures attenuation over the marked stable second and `duckContinuity` checks the pilots throughout the whole interruption.

```sh
node tools/android/listening-check.mjs analyze out/android/listening/trial.json > out/android/listening/result.json
```

Read each check's `status` and evidence, plus `notes` for file issues. Recorder intervals and detection windows use frame numbers. `undetectableStarts` gives inclusive ranges of 25 ms pulse start frames. Source positions use seconds in the generated track, with a ±1 second comparison tolerance. `amplitudeRatios` gives background-bounded linear ranges for 850 and 1,350 Hz, in that order. Normal recovery needs a full second within ±1 dB for line output or ±2 dB for a fixed microphone. App ducking compares against 0.2×; OS ducking reports the measured range. Screen continuity checks for source skips and drops of at least 20 dB for 50 ms. The report separates route return, first external sound, and sustained recovery level, and includes their timing when measurable. `pass`, `fail`, and `indeterminate` are measurement verdicts and all exit with code 0. A command or input error exits with code 1 and explains what to check on stderr.

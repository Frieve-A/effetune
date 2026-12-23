---
title: "Build - EffeTune"
description: "Documentation for build in Frieve EffeTune audio processor."
lang: en
---

# EffeTune Build and Packaging Guide

This document covers the shared development environment, web verification, and builds for desktop, Android, iPhone, and iPad.

## Temporary desktop FLAC decoder workaround

For [Issue #72](https://github.com/Frieve-A/effetune/issues/72), desktop startup disables
`SymphoniaAudioDecoding` and uses Chromium's FFmpeg fallback. Some 32-bit stereo
FLAC frames need a 33-bit side channel; the affected Symphonia decoder truncates
it and produces noise. This is temporary and does not change the browser version.

When updating Electron or preparing a desktop release, check
[Chromium issue 572363272](https://issues.chromium.org/issues/572363272),
[the Chromium fix](https://chromium.googlesource.com/chromium/src/+/3d2d8d9b2e7f7fdf7179a452088bfd537d72ecb0),
and [Symphonia #585](https://github.com/pdeljanov/Symphonia/issues/585).
Development Electron 45.8.2 uses Chromium 156.0.8078.159, whose decoder source still has the
affected 32-bit side-channel path. An upstream fix alone is not enough: verify
that the Electron runtime being shipped contains it.

Before removing the switch, decode Chromium's synthetic
[`sine-s32-stereo.flac`](https://chromium.googlesource.com/chromium/src/+/main/media/test/data/sine-s32-stereo.flac)
with and without the workaround and compare the PCM with a reference FFmpeg
decode. Verify both `decodeAudioData` and normal desktop player playback without
sending the test signal to speakers. The fixture generation commands are in
Chromium's `media/test/data/README.md`. Once the default decoder passes, remove
the workaround and its switch assertion, retain a PCM regression check, and
update this section. Do not automatically retire the workaround based on a date
or an unverified Chromium version cutoff.

## Android builds

The Android application uses the shared Web UI and the same C++ DSP core. Its Service owns realtime audio and uses the desktop host library from `native/audio-engine` with `ET_AUDIO_ENGINE_HOST_ONLY` enabled. Foreground file conversion uses the existing offline Web/WASM processors. Install JDK 17, Android SDK platform 37, Build Tools 36.0.0, NDK 28.2.13676358, and CMake 3.31.6. Set `JAVA_HOME` and `ANDROID_HOME` to those installations (or set `sdk.dir` in the untracked `android/local.properties`). The Gradle wrapper pins Gradle 9.9.4. The project pins Android Gradle Plugin 9.5.3, Oboe 1.11.2, and AndroidX WebKit 1.18.0.

Android 10 (API 29) is the minimum, and API 37 is the target. Use an updated Android System WebView with `WEB_MESSAGE_LISTENER` support; an old system-image WebView is not sufficient even when native audio tests pass. The supported APK ABIs are `arm64-v8a` and `x86_64`.

Before the first Android build, run `node scripts/build-openhome-sidecar.mjs --android-sources` once to prepare the pinned OpenHome sources under `out/openhome-android`. It requires Python 3.

### Build or install the development APK

Run `python tools/android/build-debug.py` from the repository root to build **`android/app/build/outputs/apk/debug/app-debug.apk`**. This is the only development APK used for USB updates. The command clears previous debug APKs from the command-line and IDE output directories, regenerates the Web assets, runs `:app:assembleDebug` and prints the APK path and SHA-256.

To build and install in one step, select the device serial from `adb devices -l`. Set `ANDROID_HOME` and `ANDROID_SERIAL` (in PowerShell, `$env:ANDROID_SERIAL='device-serial'`), then run the following command.

```sh
python tools/android/build-debug.py --install
```

The command requires a fresh APK and matching Gradle output metadata at the path above. It updates `com.frieve.effetune.development` with `adb install -r` and compares the installed APK's SHA-256 with the build. Android Studio options such as `-Pandroid.injected.build.abi` can put a test-only APK under `android/app/build/intermediates/apk/debug/` while leaving an older APK in `outputs/`. Never select an APK by filename, timestamp or version alone.

### Instrumentation and release builds

For instrumentation, first use `python tools/android/build-debug.py --install` with the test device selected. Keep the same `ANDROID_SERIAL` for the test APK and runner. On Windows replace `sh android/gradlew` with `.\android\gradlew.bat` in the commands below.

```sh
sh android/gradlew -p android :app:assembleDebugAndroidTest :app:testDebugUnitTest
adb install -r android/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk
node tools/android/test-device.mjs
```

The device runner retains installed packages and detects JUnit failures even when adb exits successfully. Use `--class` for focused classes and `--arg upgradePhase=seed` or `--arg upgradePhase=verify` for the upgrade test. AGP's connected-test task removes test installations, so use the retained runner when checking MCP connections or upgrade storage continuity.

To build candidate packages from the repository root, run the following commands.

```sh
node scripts/build-android-assets.mjs
sh android/gradlew -p android -Pcandidate=true :app:assembleRelease :app:bundleRelease
```

Build the Web assets again after changing shared UI, plugin, or measurement inputs. Assets are generated under `out/android/assets/web`. The bundled page opens at `/assets/web/effetune.html`. Android does not register the PWA service worker. WebView storage belongs to the application's bundled HTTPS origin and is separate from the public PWA's storage.

Debug packages use the `.development` application ID suffix. Candidate Release APK/AAB packages use `.candidate` and the development signing key; they are for validation and do not establish a production signing identity. For a normally signed Release, set `EFFETUNE_ANDROID_KEYSTORE`, `EFFETUNE_ANDROID_STORE_PASSWORD`, `EFFETUNE_ANDROID_KEY_ALIAS`, and `EFFETUNE_ANDROID_KEY_PASSWORD`; without a keystore, an ordinary Release is unsigned. Keep credentials outside the repository. Inspect the resulting APK/AAB, validate 16 KB native-library alignment and signatures, and test installation and data retention when updating a package signed with the same key. Run instrumentation with the minimum and target Android versions and current WebViews. Emulator checks cover software behavior; they do not establish device-specific microphone calibration, USB/Bluetooth routing, latency, or OEM background-power behavior.

Focused host contract tests are in `tests/esm/android-host.test.mjs`. Existing file-export, library, MIDI, measurement, and remote protocol tests also apply to the corresponding shared paths. Use `tools/android/verify-native.mjs` to exercise the shared host through Android's `native_engine_test.cpp`. Run the desktop host tests in a separate desktop build. Instrumentation lives under `android/app/src/androidTest`. Keep Android build outputs and local SDK/toolchain installations untracked. Bundled third-party dependency notices must accompany distributed packages.

For the API 37 local-network permission check, run `node tools/android/test-lan.mjs` with the same `ANDROID_HOME` and `ANDROID_SERIAL`. This test owns a temporary gateway peer, resets only the development app's local-network permission, and verifies denial, approval, and an authenticated request through the emulator's non-loopback host address. It closes its peer when finished.

## iOS builds

The development target supports iPhone and iPad from iOS 17. Building it requires a Mac with Xcode 16 or later, the iOS SDK, CMake 3.24 or later, and Python 3.10 or later. Make CMake and Python visible on the build's `PATH`. To select a different Python interpreter for the native audio build, set the Xcode build setting `Python3_EXECUTABLE` to its absolute path. Xcode resolves the pinned Google Cast SDK package. The web asset check also runs on Windows and Linux.

```sh
npm install
node scripts/build-ios-assets.mjs
```

Before the first Xcode build, run `node scripts/build-openhome-sidecar.mjs --android-sources` from the repository root. This prepares the same pinned ohNet sources used by both mobile targets. The helper invokes Python as `python`. Activate a Python 3 virtual environment if your Mac only provides `python3` on its normal path.

The asset command gathers the web application, effects, DSP binaries, and measurement tools under `out/ios/web`. Each Xcode build bundles its own copy. The app opens these resources locally and keeps its library and settings separate from Safari. The Xcode build also compiles the shared C++ audio engine. The default **Core Audio** driver uses it for live effects and plays through RemoteIO. Choose **Standard** to use the Web Audio engine. **Native** in the Performance Benchmark uses the C++ engine independently of the hardware I/O session.

Open `ios/EffeTune.xcodeproj`, choose the **EffeTune** scheme, and select an iPhone or iPad simulator. For a physical device, set your development team under **Signing & Capabilities** and choose a bundle identifier available to your team. To compile for the simulator from the repository root, run:

```sh
xcodebuild -project ios/EffeTune.xcodeproj -scheme EffeTune -configuration Debug \
  -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
```

Use a physical device to verify microphone input, USB and Bluetooth routing, AirPlay, lock-screen playback, interruptions, and MIDI. Check file-provider permissions after relaunch, and test an installed third-party Audio Unit in a live effect chain. Simulator results do not establish performance or compatibility with that hardware. This project is a development build.

For SSDP discovery and OpenHome/UPnP AV announcements on a physical device, request the multicast entitlement for the App ID, regenerate its provisioning profile, and set `CODE_SIGN_ENTITLEMENTS=Multicast.entitlements` when signing. Manual UPnP control accepts a descriptor URL on a private IPv4 address. Chromecast discovery uses Bonjour and the system local-network permission. Test the receiver with an independent controller and send a live stream to a separate DLNA and Cast player. [Apple local network privacy](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy) · [Google Cast iOS SDK](https://developers.google.com/cast/docs/ios_sender)

## Prerequisites

Before you begin, ensure you have the following installed on your system:

- **Node.js** (v22.12 or later)
- **npm** (v10 or later)
- **Git** (for cloning the repository)
- **Ruby** with the GitHub Pages gem used by the deployment workflow (`gem install github-pages -v 232`) when previewing the documentation site

## Development Environment Setup

### 1. Clone the Repository

```bash
git clone https://github.com/your-username/effetune.git
cd effetune
```

### 2. Install Dependencies

Install all required dependencies for the project:

```bash
npm install
```

This will install:
- Electron (as specified in `package.json`)
- Electron Builder
- Other dependencies required by the application

The committed `.npmrc` sets `ignore-scripts=true`, so no dependency runs a
`preinstall`, `install`, or `postinstall` script during any install in this
repository. Nothing in the tree needs one: Electron downloads its binary lazily
on first use rather than from an install script, esbuild resolves its executable
from the `@esbuild/*` platform package, and the remaining two packages that ship
install scripts (`electron-winstaller`, `fsevents`) are never on a path this
project builds. `npm run check:install-scripts` fails when that stops holding or
when the setting is removed, and it runs as part of `npm run verify`.

To run a blocked script deliberately, name its package; a plain `npm rebuild`
silently does nothing while the setting is active:

```bash
npm rebuild --ignore-scripts=false --foreground-scripts <package>
```

Because `ignore-scripts` also suppresses implicit `pre`/`post` hooks for
`npm run`, every script in `package.json` chains its prerequisites explicitly
with `&&`. Keep new scripts self-contained the same way instead of relying on a
`pre<name>` entry, which would be skipped without warning.

CI installs with `npm ci --ignore-scripts` and runs
`npm run verify:npm-signatures` with the pinned npm CLI to verify registry
signatures and provenance attestations. CI also checks that every workflow
action is pinned to a full commit SHA, as described in CONTRIBUTING.md.

### 3. Run Quality Checks

Run the default validation before handing code changes back:

```bash
npm run verify
```

This runs:

- `npm run assets:web:check`: rebuilds the browser vendor assets and checks the committed PWA precache for freshness without writing it
- `npm run check:install-scripts`: dependency install-script audit that fails when a package ships a `preinstall`, `install`, or `postinstall` script or when `ignore-scripts` is removed
- `npm run lint`: ESLint checks for JavaScript syntax and high-confidence correctness hazards across Electron, renderer, plugin, feature, tool, and test code
- `npm test`: Node.js tests with the repository's coverage thresholds and test hygiene checks

The Node coverage gates include `.js`, `.cjs`, and `.mjs` modules under `electron/`
and `js/`. Each phase requires 90% lines, 90% functions, and 80% branches.
Upstream bundles under `js/vendor/` are excluded; additional runtime exclusions
are listed in `tools/run-tests.mjs`. Node reports
only code loaded by that phase, so these percentages are not whole-product
coverage. Review unloaded modules and the owning feature, plugin, browser,
Electron, and native DSP tests when assessing a gap. Add assertions for observable
results, failure recovery, and resource cleanup instead of testing unreachable
defensive paths or duplicating existing integration assertions to raise a number.

Keep test subprocesses in the background on Windows with `windowsHide: true`.
Browser tests use headless Chromium by default. Electron fixtures keep windows
hidden when native presentation is not under test. Fixtures that exercise native
show, maximize, restore, or minimize use `tests/helpers/electron-test-display.cjs`
to keep those operations real while making windows transparent, unfocusable, and
absent from the taskbar on Windows/macOS. Do not explicitly focus a window when
the test only needs a visibility change.

Desktop Browser tests need visible windows for native input and screen capture.
Their fixture installs the same helper with `visible: true`: it positions windows
on a non-primary monitor before presentation, including newly opened popups, and
preserves logical dimensions across Windows monitors with different DPI. Capture
tests remain unfocusable on Windows/macOS unless they explicitly request
`nativeInput: true` to exercise native key or mouse events. With one monitor,
visible tests use that monitor. On Linux, native presentation tests
also use the secondary monitor when available; use a virtual display in CI.

Use `browserTestLaunchOptions` from `tests/helpers/browser-test-display.mjs` for
Chromium runners with a headed mode. It keeps headless runs independent of the
Electron runtime and queries monitors without creating a window when a display
is needed. The extension audio smoke requires headed Chromium for tab audio;
it and explicitly requested headed Web tests open on the non-primary monitor
when available. Keep native focus and capture tests visible rather than changing
the behavior they verify.

Desktop startup loads `effetune.html` once while the splash is visible. The main
window is presented when the renderer finishes its initial pipeline and view
setup. Independently, the splash closes three seconds after it appears.
Browser audio capture starts after presentation because Chromium needs a visible
capture target; the audio graph and power controller are already initialized.
`npm run test:rolling-pcm:electron` checks
this with fresh settings, a command-line preset and music file, minimized startup,
and tray startup, including the real preload readiness signal. Maximized startup
also runs without a debugger attached: Chromium can withhold animation frames
and `ready-to-show` while the restored window is hidden, so neither event may
gate application preparation or presentation.

For the Browser output measurement, set both `EFFETUNE_TEST_AUDIO_OUTPUT` and
`EFFETUNE_TEST_AUDIO_INPUT` to the exact output and input labels of a stereo
virtual cable such as VB-CABLE or BlackHole. The test verifies DSP gains and
mute through that cable. With both variables unset, the usual system-loopback
test also verifies direct-sound suppression. These variables apply only to
this measurement. To avoid other tests that use the system default, run
`node --test --test-name-pattern="^desktop Browser captures HTTP and MSE playback" tests/esm/desktop-browser-electron-browser.test.mjs`.

The precache check never regenerates a stale `sw-precache.js`; if it fails, run
`npm run assets:web` and then rerun `npm run verify`.

Before every commit, run the owning audit and outdated checks for every
dependency manifest. For the root npm dependency graph, run:

```bash
npm audit --audit-level=moderate
npm outdated
```

Also inspect all current Dependabot alerts and pull requests, including GitHub
Actions updates. Resolve every available update in the prospective commit or an
earlier local commit; routine and development-only updates are not deferred to a
later Dependabot run.

Install or configure missing audit and analysis tooling as part of commit
readiness. Run every check supported by the current host. When a check genuinely
requires an unavailable operating system, hardware capability, credential,
external service, or equivalent environment, record only that omitted scope and
its residual risk and continue with the remaining checks; a missing local tool or
ordinary configuration is not by itself an acceptable omission.

When dependency metadata changes, reproduce the CI install and supply-chain
checks before the normal verification. Do not use `--force` or
`--legacy-peer-deps` to conceal an incompatible update.

```bash
npm ci --ignore-scripts
npm run verify:npm-signatures
npm run verify
```

For narrower verification, use:

```bash
npm run lint
npm test
```

### Music Library Web correctness and scale diagnostics

The Web Music Library catalog uses the vendored official SQLite WASM build in a dedicated
Worker, with one `opfs-sahpool` connection and rollback journaling. The browser contract and
browser checks start and stop their own temporary loopback origin and use an isolated
Playwright browser context; do not start a separate development server.

Changes that affect Music Library storage, scanning, paging, search, durable operations,
playlists, playback sequences, or artwork must run the browser contract:

```bash
npm run test:library-sqlite:web
```

Performance measurements are local, manually invoked development diagnostics. They are not
required before a commit or release, are not part of `npm test` or `npm run verify`, and must not
be added to GitHub Actions. The recommended production-path measurement uses one retained
reference-computer manifest; see `tests/scale/README.md` for the initialization and measurement
commands. You can also run the Web-only million-track diagnostic explicitly:

```bash
npm run test:library-scale:web-sqlite
```

Do not treat either result as a release gate or a general performance guarantee.

- `test:library-sqlite:web` covers fresh creation, reopen, Worker restart, the repository
  domains, one-to-two-character word-prefix search, three-or-more-character trigram
  substring search, message limits, foreign keys, and integrity.
- `test:library-scale:reference` measures the production Electron utility, Web catalog Worker,
  and AudioWorklet on the same retained reference computer.
- `test:library-scale:web-sqlite` writes one million tracks through the production Web
  repository in bounded batches with realistic metadata and path lengths, verifies
  first/middle/end pages and the reopen order digest, and records insertion time, OPFS
  size, browser/Worker memory, and page and search timings.
- SQLite vendor hashes and the Web precache are verified by `npm run assets:web` and
  `npm run verify` before the browser checks.

Release notes should state that EffeTune starts with a new Music Library, earlier Library state is not inherited, and folders must be added and scanned again. This is ordinary release information, not a migration detector or prerequisite workflow.

Changes to the power-saving policy, audio-pipeline lifetime, input ownership, or resume
behavior must also pass the browser smoke test:

```bash
npx playwright install chromium
npm run test:power-browser
```

The Playwright install command is needed only when Chromium is not already available.
The smoke-test runner starts and stops its own temporary loopback server; do not start a
separate development server for this command.

Windows sleep-resume recovery also requires `npm run test:rolling-pcm:electron`.
For hardware verification, play audio through the desktop direct output,
put Windows to sleep, and confirm that playback and live input recover without a
page reload after waking. Check that the effect settings and playback position are
preserved. With audio intentionally suspended by the power policy, waking Windows
must leave it suspended; requesting audio again should recreate the audio resources
before resuming. Automated resume tests simulate the notification and resource
states; actual driver recovery requires this hardware check.

### 4. Build and Test the DSP Core

The committed WebAssembly DSP artifacts let JavaScript-only contributors run the app
without Emscripten. Changes under `dsp/`, `plugins/dsp/`, or a plugin's DSP parameter
schema require the pinned toolchain recorded in `dsp/EMSDK_VERSION` (currently 6.0.13),
CMake 3.24 or newer, Ninja, Python 3.10 or newer, and a C++20 compiler.

```bash
npm run gen:dsp
npm run test:dsp:warnings
npm run test:dsp -- --native-build-type=Debug
npm run test:dsp -- --native-build-type=Release
npm run build:dsp
npm run test:dsp:parity
```

- `gen:dsp` validates every `params.json` and updates the generated C++ and JavaScript
  parameter layouts.
- `test:dsp:warnings` uses the pinned Emscripten Clang frontend to compile every native
  test source registered with CMake using warnings as errors, including
  `-Wunused-but-set-variable`.
- The two `test:dsp` runs build the native core, allocation guard, and parity
  runner, then run CTest in both configurations used by CI.
- `build:dsp` verifies the active Emscripten version and rebuilds the committed baseline
  and SIMD modules plus deterministic metadata under `plugins/dsp/`; it also runs the
  native-test warning check before building the modules.
- `test:dsp:parity` checks both shipped modules against the committed JavaScript goldens.

Note Spectrogram ships five immutable binary model files in
`dsp/plugins/analyzer/note_spectrogram/`. These are `harmnet_weights.bin` (pitch
and note boundaries), `timbre_weights.bin` (instrument recognition),
`chord_key_weights.bin` (chords and keys), `pitch_display_weights.bin` (early
display pitch correction), and `pedal_trajectory_weights.bin` (display pitch
continuation). Each `.json` manifest has format version 1, `"layout": "dense"`,
the ordered arrays' names, floating-point types and dimensions, declaration
container (`stdArray` or `array`), and the complete binary's SHA-256. The
binary stores the arrays in manifest order as little-endian IEEE 754 binary32
(`float`) or binary64 (`double`), aligned to each element width. When replacing
a model, export those exact values to the binary, apply zero padding for
alignment, and update the manifest's hash and adjacent `.provenance.json`.
The embedding step aligns each floating-point array to 32 bytes in the object
file, independently of its offset in the canonical binary, and declares the
same alignment for the compiler's vectorized loads.
Retain dataset-level training provenance and update affected reference fixtures,
native parity goldens and DSP modules when model predictions change. The small
C++ headers retain the model interfaces and layout constants.

Rhythm Analyzer's onset lanes (`rhythm_d_low`, `rhythm_d_mid`, and
`rhythm_d_high` in `dsp/plugins/analyzer/rhythm_analyzer/`) ship learned tree
models as `.bin` files with small JSON manifests. The shared
`dsp/plugins/analyzer/tree_models/` folder
owns the format, the evaluators (`heap_tree_model.h` and `oblivious_tree_model.h`),
the tools (`compact_model.py` and `embed_models.py`), and `models.cmake`, which
lists every model and embeds it into the `effetune_tree_models` target. Replace a
complete binary and its manifest when updating a model; retain the training
provenance at dataset level and update the reference fixtures if the predictions
change. The binary format concatenates, in
order and all little-endian: split feature indices (`uint8`); split thresholds;
for `index8` thresholds, the per-feature borders (IEEE 754 binary32) and their
start offsets (`uint32`); leaf values; and for integer leaves, one binary32 scale
per tree and output. Align each array to its element width with zero padding.
`thresholdType` is `float` (binary32 values) or `index8` (indices into the
feature's strictly increasing borders). `leafType` is `float`, `double`, `int16`,
or `int8` (value = stored integer × scale). With `"layout": "oblivious"`, each
tree stores one split per level, and split k sets bit k of the leaf index. The
manifest records format version 1, model dimensions, constants, output count,
layout, threshold and leaf types, the border count for `index8`, the source-model
hash, and the SHA-256 of the complete binary.
Export float thresholds and float or double leaves, then run
`python compact_model.py <manifest.json>` to rewrite the model in place. It
converts the thresholds to `index8` when no feature has more than 256 distinct
thresholds, which is exact. Add `--oblivious` to store symmetric trees in the
oblivious layout, which is also exact, and `--leaves int16` or `--leaves int8` to
quantize float leaves; this is lossy, so accept it only after evaluating the
model's predictions. The oblivious layout requires `index8` thresholds and `int16`
or `int8` leaves, and `int8` leaves require the oblivious layout, so pass `--leaves`
together with `--oblivious`.

CMake runs `embed_models.py` when a model or its generator changes, validating the
hash, dimensions and finite numeric values, and the feature and threshold indices
and border order for tree models. It produces small declaration headers and
embeds the data directly in a read-only section, using assembler `.incbin` for
Linux, macOS, and WASM, or a
relocation-free COFF object for MSVC x64 and ARM64. Generated files stay in the
build directory. Embedding requires no runtime file access or parsing.
The model arrays link directly into the DSP module. Binary inputs are hashed byte-for-byte
by the DSP artifact freshness check. Model reader tests run in native CTest.

Rhythm Analyzer uses the same dense format for three model files.
`tc_tcn_weights.bin` contains the dual-rate causal TCN's float32 input
normalization and binary16 weights. The last three layers update every fourth
hop. The network predicts beat activity now and 12 hops ahead, plus 61 tempo
probabilities. `beat_calibration.bin` holds two confidence gate coefficients
and two sets of 36 early beat coefficients, all binary64. The `binary16`
manifest type represents finite IEEE 754 half values. The DSP receives their
exact bit patterns as `std::uint16_t` for portable conversion to float32.
`tc_constants.h` supplies derived frontend and rate-conversion tables;
`rhythm_d_tables.h` supplies the onset detector and supported-rate constants.
See `rd6_decoder.provenance.json` for the decoder settings.

Rhythm Analyzer's drum display uses `drum_weights.bin`, a frozen EMA CRNN with
three causal convolution layers and two unidirectional GRU layers. The 566,669
parameters are stored as binary16 (1,133,338 bytes) and expanded to float32 during
prepare. Frontend features and recurrent state remain float32. The file begins
with five float32 logit thresholds (20 bytes). `drum_weights.provenance.json`
records the checkpoint and shipped-artifact digests. The frontend uses 44.1 kHz,
a 2048-sample periodic Hann window, a 441-sample hop and 128 HTK mel bands.
A causal broadband AGC scales mel power before log compression using a
bias-corrected EMA of total mel power; its state clears at stream start and reset.
`tools/rhythm-analyzer/export.py --drums` exports the weights and the deterministic
10-second reference fixture from explicit offline inputs, including an optional
`--thresholds` JSON file with `thresholds` (five-class logit thresholds) and
`selection` (selection information copied unchanged to provenance
`threshold_selection`). Normal builds use only
the committed artifacts. Native and WASM checks compare event classes and frames
exactly; reference-versus-product logit differences are reported separately.
Byte-identical fixture reproduction requires running the export with the default BLAS thread settings; limiting `*_NUM_THREADS` to 1 changes the feature fixture bit patterns.

Each shipped model and generated header has adjacent provenance describing its
artifact digest, dataset-level training information or derived-constant method,
and numerical or runtime contract. Update that provenance with the artifact;
keep individual input files and selection records private.
`tools/rhythm-analyzer/export.py` reproduces the frozen TCN export and generates
the dense binary, manifest and derived frontend tables. The Python numerical
reference covers the frontend and network. Use the native driver to evaluate
production beat decoding. See
`tools/rhythm-analyzer/README.md` for the required inputs and commands. Normal
DSP builds compile or embed the committed artifacts without retraining or
regenerating their values.

Regenerate an affected golden whenever DSP behavior or an input that defines
the golden changes. Those inputs include the reference implementation, cases,
comparison policy or tolerance, and revision metadata; a metadata-only mismatch
is still stale generated state. Exact native parity can also vary by compiler or
architecture, so run the native acceptance path on every available
CI-equivalent platform and report unavailable platforms as residual risk rather
than changing a tolerance from CI evidence alone.

The root Node.js suite does not run installed Python wheel tests. Changes to a
DSP binding, generated cross-language contract, or its tests must also run that
binding's package and acceptance checks. For Python, build and install a
candidate wheel, then use the same unittest, native-export audit, and golden
runner sequence defined in `.github/workflows/dsp-library-ci.yml`.

Windows wheel repair uses `tools/repair-dsp-windows-wheel.py` through the shared
cibuildwheel configuration. It selects the redistributable for the compiler
recorded by CMake and verifies the bundled runtime after repair. An unrelated
Java or Python installation earlier on `PATH` must not select an older C++
runtime. Use the shared repair command for local release candidates too; do not
replace it with a bare `delvewheel repair` command.

Set `EMSDK` to the activated SDK root on Windows. Use `npm run build:dsp -- --check` for
a write-free freshness check. Kernel preparation and instance creation run between audio quanta and may
grow WASM memory; processing itself must never allocate, lock, perform I/O, or grow
memory. See `dsp/README.md` for the ABI and kernel workflow.

Before rebuilding artifacts for a commit that changes C++ under `dsp/`, format the changed
sources and run the same repository-wide non-vendor check as the DSP Core workflow:

```bash
find dsp -path dsp/vendor -prune -o \( -name '*.cpp' -o -name '*.h' \) -print0 | xargs -0 clang-format --dry-run --Werror
```

On Windows PowerShell, use the equivalent check:

```powershell
Get-ChildItem dsp -Recurse -File |
  Where-Object { $_.Extension -in '.cpp', '.h' -and $_.FullName -notmatch '[\\/]dsp[\\/]vendor[\\/]' } |
  ForEach-Object { clang-format --dry-run --Werror $_.FullName }
```

For C++ changes under `native/audio-engine/`, run the check that CI applies with the same style file:

```bash
find native/audio-engine -path native/audio-engine/vendor -prune -o \( -name '*.cpp' -o -name '*.h' \) -print0 |
  xargs -0 clang-format --style=file:dsp/.clang-format --dry-run --Werror
```

Use a current clang-format version that accepts the repository's `.clang-format`; the LLVM
binary bundled with the current Visual Studio installation is suitable on Windows. A parser
or configuration error is a failed check. `npm run verify` does not include this C++ check.
Run formatting before `npm run build:dsp` because formatting changes the committed DSP source
digest. After the build, rerun it and confirm that no managed files change on the second run.

For a browser runtime check, open the served app, start the audio graph with a user
gesture, and confirm the console stays free of `[dsp-wasm]` warnings. Repeat once with
`?dsp=off` and confirm that the JavaScript compatibility path starts without any
`[dsp-wasm]` messages. Browsers that do not acknowledge a cloned compiled module are
retried automatically with the retained WASM bytes.

### 5. Run in Development Mode

To start the application in development mode:

```bash
npm start
```

On Windows x64, the renderer power helper requires Visual Studio 2022 C++ build
tools with the x64 compiler. Build it before `npm start` from a checkout so
continuous playback can manage renderer process throttling:

```bash
npm run build:renderer-power
```

The helper is written to `out/native/renderer-power/win32-x64/effetune-renderer-power.exe`.
Windows `npm run pack:win` and `npm run dist` build and include it automatically.

To debug the web version in a browser with no-cache dynamic loading for plugins:

```bash
npm run dev
```

To test only the web app without building the DSP library or documentation site:

```bash
npm run dev -- --web-only
```

Open `http://127.0.0.1:8000/effetune.html`. This mode serves the working tree directly
with development cache suppression and uses the existing DSP artifacts. Ruby and
Jekyll are not required. Documentation pages are not rendered in this mode.
Add `--port 8080` to use another port. Stop the server with Ctrl+C.

Network features can be tested from either development mode using an HTTP origin on
`127.0.0.1` or `localhost`, including a custom port. The desktop app hosting the network
connection must also include the development-origin support; restart it with the updated
code before connecting from the web app. Its PWA API and effects WebSocket accept these
local origins while still requiring the connection token and validating the destination
Host. LAN-address origins and other websites are not allowed by this development exception.

The standalone measurement helper, `python features/measurement/server.py`, listens only on
`127.0.0.1:8000` and serves the measurement page and public app assets from this checkout,
independently of the shell's current directory. Open
`http://127.0.0.1:8000/features/measurement/measurement.html`. Directory listings, hidden paths,
Python sources and files outside the public asset folders are not served. Its tests run with
`python -m unittest discover -s tests -p test_measurement_server.py`.

With the full `npm run dev` command, open:

- `http://localhost:8000/effetune.html` for the web app
- `http://localhost:8000/` for the local documentation site home
- `http://localhost:8000/dsp/` for the DSP library documentation
- `http://localhost:8000/docs/i18n/ja/` for a localized documentation page

The development server first builds the DSP browser package, builds `_site` with GitHub
Pages 232 in the production environment, and stages the complete DSP site snapshot under
the rendered guide. It then serves that output while Jekyll watches for changes, refreshing
the staged demo, schemas, catalog, LLM index, and site manifest after every Jekyll rebuild.
The initial build can take a few minutes. Documentation pages therefore use the real Liquid
layouts, kramdown renderer, navigation data, and permalink handling instead of a separate
development-only Markdown implementation. Web application assets still receive the
development server's no-cache behavior.

### Preview Multichannel UI Without Multichannel Hardware

After the app has loaded, run this in the developer Console:

```javascript
uiManager.setDebugChannelCount(16);
```

This immediately refreshes the channel selectors, Matrix, Multi Channel Panel,
Pipeline Analyzer controls, and channel-count label for layout inspection. It does
not change the audio device, AudioContext, worklet, or DSP channel count. This is
only a UI debug preview: playback, processing, analysis, and other operations may
fail or disagree with the displayed channel count. Making those operations work
in this mode is explicitly not a requirement; do not add compatibility fixes or
tests requiring full functionality. Use it to inspect layouts, not to validate audio.

Pass an integer from 1 to 16 to preview another count. Clear the override with
`uiManager.setDebugChannelCount(null)` or reload the page. The override is not saved;
ordinary plugin edits made during the preview still follow normal save behavior.

## Building the Application

EffeTune can be built as a portable application or as an installer. The build process is configured in the `package.json` file under the `build` section.

### Build Configuration

The build configuration in `package.json` includes:

- **appId**: `com.frieve.effetune`
- **productName**: `EffeTune`
- **Output directory**: `dist`
- **File associations**: `.effetune_preset` files
- **Build targets**:
  - Windows: NSIS installer and portable executable
  - macOS: DMG (x64 and arm64 architectures)
  - Linux: AppImage

### Build Commands

To build the application, use the following npm commands:

- **Build all versions**:
  ```bash
  npm run build
  ```

- **Build portable app only**:
  ```bash
  npm run build:portable
  ```

- **Build installer only**:
  ```bash
  npm run build:installer
  ```

- **Build macOS application (ARM64 only)**:
  ```bash
  npm run build:mac:arm64
  ```

- **Build macOS application (x64 only)**:
  ```bash
  npm run build:mac:x64
  ```

- **Build Linux application**:
  Use Ubuntu 24.04 x64 for release builds. On Linux, the package smoke test uses
  `readelf` from binutils to reject glibc requirements above 2.39 in either
  audio engine variant or the plug-in host. It also rejects x86-64 ISA
  requirements above baseline so the loader can start all three executables
  even on CPUs without AVX2.
  ```bash
  npm run build:linux
  npm run smoke:audio-engine-package
  ```

- **Clean the build directory**:
  ```bash
  npm run clean
  ```

The Electron build scripts and GitHub Pages workflow run `npm run assets:web` automatically before packaging or deployment. This regenerates the browser metadata parser bundle, its third-party notice file, and `sw-precache.js`. If you add or remove web assets outside those flows, run `npm run assets:web` before committing.

DSD/DST decoding uses the committed `js/audio/dsd/dsd-wasm.generated.js` module.
Ordinary JavaScript builds need no additional toolchain. After changing its C
sources or `scripts/build-dsd-wasm.mjs`, use Emscripten 6.0.13 (the same SDK as
the DSP core), set `EMSDK` to its root or install it at `.emsdk`, and run
`npm run build:dsd`. The dedicated freestanding build uses no C runtime or
external imports and does not rebuild the DSP effect library. It targets
WebAssembly SIMD128: independent PCM outputs use Float64 lanes, with the
original per-sample summation order and no fast-math or fused operations.
An exact fractional-position coefficient cache is limited to 1 MiB per decoder;
filter coefficients, precision and PCM output format are unchanged. Rebuild twice
and confirm the generated file is unchanged, then run
`node --test tests/esm/dsd-*.test.mjs tests/esm/dst-decoder.test.mjs`.
`npm run build:dsd -- --check` checks source freshness without the SDK; vendor
builds also perform this check. Finally run `npm run assets:web` to update the
Worker and PWA assets. The distributed C sources, build script and DST license
notice allow rebuilding the module; see `js/audio/dsd/dst-decoder.NOTICE.txt`.

Room Tuning uses a freestanding SIMD128 WebAssembly module for the room's
finite-volume eigensolver. After editing `features/room-tuning/modal-kernel.c`
or `scripts/build-room-wasm.mjs`, use the SDK version in `dsp/EMSDK_VERSION`
and run `npm run build:room-wasm`. Include the generated
`features/room-tuning/modal-wasm.generated.js` with the sources.
`npm run build:room-wasm -- --check` verifies freshness without the SDK.

Keep each vendored library's complete license and bundled dependency notices in
`js/vendor/` beside its code. Update those notices when replacing a vendor file;
a license name or upstream link alone does not replace a required license text.
For desktop dependencies whose published package omits that text, retain the
upstream author and declared license in `electron/THIRD_PARTY_NOTICES.txt`.
Browser extension builds preserve legal comments and include the notices for
the vendor files they ship. Keep the extension's vendor notice mapping current
when introducing another vendor file.

`plugins/dsp/NOTICE.txt` is the shared DSP and WebAssembly runtime notice,
including PFFFT, fdlibm, Emscripten, and musl. Desktop and web distributions
ship it under `plugins/dsp/`; the JavaScript package copies it to
`dist/assets/NOTICE.txt`, and the Python wheel installs it as
`effetune/licenses/DSP-NOTICE.txt`.

Keep public training-data records at dataset level, retaining the broad dataset
names already published. Do not publish details identifying individual training
files for reproducibility, including track IDs, file lists, paths, or hashes.
Apply this granularity to the current worktree and future changes, and keep
detailed usage and licensing evidence private. Model artifact hashes and
structural metadata used to verify the shipped artifacts may remain public.
Preserve notices required for third-party code and material actually
redistributed; learning parameters from a dataset does not by itself establish
a disclosure or attribution obligation.

The Tonal Balance EQ target-table generator publishes counts by style and license,
without individual track identifiers or input archive fingerprints. Verify this
with `python -m unittest discover -s dsp/plugins/eq/tonal_balance_eq -p test_learn_targets.py`.

### Official ECS builds and Widevine signing

Desktop release packages use Castlabs' official Electron for Content Security
(ECS) for Windows x64, Linux x64, and macOS x64/arm64. Windows and macOS require
production streaming VMP signatures from its EVS service; Linux does not use VMP.
The regular development dependency and local build commands remain unchanged.

#### GitHub Actions release setup

In the repository's **Settings → Secrets and variables → Actions → Secrets**,
select **New repository secret** and add these two values from your existing
EVS account:

| Repository secret | Value |
| --- | --- |
| `EVS_ACCOUNT_NAME` | The Account Name chosen during EVS signup |
| `EVS_PASSWD` | The EVS account password |

Use repository secrets for this configuration, not Actions variables or environment
secrets. Do not put either value in source files, command arguments, or build logs.
See [GitHub's secret setup](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets#creating-secrets-for-a-repository).

The existing `desktop-release.yml` workflow accepts only a tag exactly matching
`v${package.version}` in `Frieve-A/effetune`. Its Windows and macOS jobs pass the
two named secrets explicitly to the reusable `build.yml` workflow after source preflight
succeeds. Ordinary CI, pull requests, forks, and Dependabot runs do not sign.
Missing credentials, authentication failures, or signature verification failures
fail the affected release job; it does not fall back to an unsigned release.

The workflow downloads the official ECS 45.5.0+wvcus archive for the runner's
architecture and verifies its pinned SHA-256. Linux packages that runtime as an
AppImage, retaining the separate GPG signing and OpenHome provenance checks.

Windows uses environment variables to authenticate with the Castlabs EVS CLI
pinned in the desktop build workflow and
`--no-ask`. It signs and verifies `dist/win-unpacked`, packages that directory
with `--prepackaged`, and verifies VMP again before uploading artifacts.
macOS authenticates with the same client, finalizes the application resources,
then requests VMP in electron-builder's `afterPack` hook before macOS ad-hoc code
signing. The app and its helpers use `build/entitlements.mac.plist`, including
the library-validation entitlement needed for the downloaded Widevine CDM.
The workflow verifies VMP after code signing, creates the DMG from that exact
prepackaged `.app` without re-signing it, and verifies VMP again afterward.
The authentication configuration is stored through `EVS_CONFIG_FILE` under the
runner's temporary directory and removed after the signing step, including on
failure. Credentials and this configuration are not included in artifacts or caches.
The Windows packaging step checks that the executable is unchanged; its final VMP check
uses the local signature and needs no EVS credentials.

These secrets authorize Widevine VMP signing. They do not provide Windows
Authenticode or Apple Developer ID signatures. macOS uses an explicit ad-hoc
identity and does not require Apple credentials or notarization. Windows
Authenticode, if added, must run before VMP signing. This workflow produces
artifacts for the existing desktop Release draft process; it does not publish
a GitHub Release.

#### Local ECS packaging

Use the opt-in ECS pack command to prepare a local Widevine-enabled build.
Download the Windows x64 ZIP from the [pinned ECS release](https://github.com/castlabs/electron-releases/releases/tag/v45.5.0%2Bwvcus), then run:

```powershell
npm run pack:ecs:win -- --runtime-zip 'C:\Downloads\electron-v45.5.0+wvcus-win32-x64.zip'
```

For an already prepared application snapshot with its own installed dependencies,
`node scripts/pack-ecs.mjs --runtime-zip '<ZIP>' --app-dir '<snapshot>'`
packs that snapshot. Prepare its assets and sidecars, including the native audio engine
with `npm run build:audio-engine`, before invoking the runner directly;
keep the development-only `build` configuration in the root package, not the snapshot's
`package.json`.

The command verifies the official archive hash and prepares
`out/ecs/win32-x64/win-unpacked`. The executable's icon and version resources
are finalized during packing. OS code signing is disabled for this command,
and it does not request a VMP signature;
the original ECS development signature cannot be reused after executable edits.

Install the [official EVS client](https://pypi.org/project/castlabs-evs/) in a
dedicated Python environment. Use an existing EVS account; if authentication is
needed, run `python -m castlabs_evs.account reauth` in your own terminal and enter
credentials there. Do not put passwords in command arguments or repository files.
On Windows, apply Authenticode signing first if it is part of your distribution
process, then request and verify the streaming VMP signature:

```powershell
python -m castlabs_evs.vmp --no-ask sign-pkg --streaming 'out/ecs/win32-x64/win-unpacked'
python -m castlabs_evs.vmp --no-ask verify-pkg --streaming 'out/ecs/win32-x64/win-unpacked'
```

The EVS client uploads the executable when a new signature is needed and writes
its `.sig` sidecar. Keep that file with the application. After verification,
freeze the application directory and package that exact directory:

```powershell
node scripts/pack-ecs.mjs --prepackaged 'out/ecs/win32-x64/win-unpacked' --output 'out/ecs/win32-x64/installers'
```

Do not run a fresh pack over the signed directory. Verify the VMP signature again
after extracting or installing the resulting package. VMP and OS code signing
are separate: Windows requires VMP **after** OS signing; macOS requires VMP
**before** OS signing. Linux does not use VMP. See the [official EVS signing order](https://github.com/castlabs/electron-releases/wiki/EVS#signing-an-ecs-application-package).

On Linux x64 and macOS x64/arm64, prepare the assets and sidecars, including the
native audio engine with `npm run build:audio-engine`, then use
`node scripts/prepare-ecs.mjs` to download and check the matching runtime and
`node scripts/pack-ecs.mjs --output '<directory>'` to package it. Both helpers
select the host architecture. Linux produces an AppImage; macOS produces a
directory containing `EffeTune.app`, with OS and VMP signing disabled by default.
On macOS, explicitly adding `--sign-vmp` requests VMP before ad-hoc signing and
verifies it afterward; authenticate with EVS first. Package the verified app with
`node scripts/pack-ecs.mjs --prepackaged '<directory>/mac/EffeTune.app' --output '<directory>'`
(use `mac-arm64` for arm64). This produces a DMG without changing the signed app.

ECS downloads the Widevine CDM through its component updater; do not copy a CDM
from a development profile into the package. Its pinned Electron version may lag
the normal dependency, so validate the completed application on that runtime.
A valid VMP signature does not establish
compatibility with a particular streaming service or guarantee audio capture.

### Linux AppImage signing

Desktop release builds create a GPG detached signature of the final AppImage.
`EffeTune-<version>-Linux-AppImage.zip` contains the executable AppImage,
`EffeTune-<version>.AppImage.asc`, and `EffeTune-AppImage-signing-key.asc`.
The signature authenticates the AppImage bytes without repacking it. It is a
separate file, not an embedded AppImage signature, and Linux does not automatically
enforce it when launching the application. Local `npm run build:linux` builds
remain unsigned.

#### Create a signing key on Windows

Install [Gpg4win](https://www.gpg4win.org/download.html), open a new PowerShell
terminal, and check `gpg --version`. Create a dedicated signing key using a
public contact address you control in place of the example:

```powershell
gpg --quick-generate-key "EffeTune AppImage Signing <you@example.com>" rsa4096 sign 2y
gpg --list-secret-keys --keyid-format long --with-fingerprint "EffeTune AppImage Signing"
```

Enter a new, unique passphrase in GnuPG's prompt. Generate and store it in your
password manager; for example, use at least 24 random printable ASCII characters
without line breaks. Do not put it in a command or send it in chat. Record the
full 40-character fingerprint shown below the `sec` line, without spaces.
The name and contact address are public parts of the exported key.

Export the passphrase-protected private key and the public key to a private
directory outside this repository:

```powershell
$signingDirectory = Join-Path $env:USERPROFILE 'EffeTune-signing'
New-Item -ItemType Directory -Path $signingDirectory -Force | Out-Null
$fingerprint = 'REPLACE_WITH_THE_FULL_40_CHARACTER_FINGERPRINT'
gpg --armor --output "$signingDirectory\appimage-private-key.asc" --export-secret-keys $fingerprint
gpg --armor --output "$signingDirectory\EffeTune-AppImage-signing-key.asc" --export $fingerprint
gpg --output "$signingDirectory\appimage-revocation.asc" --gen-revoke $fingerprint
```

Keep an encrypted offline backup of the private key, its passphrase, and the
revocation certificate. The revocation certificate can invalidate this key, so
keep it private as well. Do not import it unless you intend to revoke the key.
The key expires after two years. Before expiry, run
`gpg --quick-set-expire $fingerprint 2y`, export the keys again, update the
private-key secret, and publish the renewed public key. The fingerprint stays
the same.

#### Configure repository secrets

Open **Settings → Secrets and variables → Actions → Secrets → New repository
secret** in `Frieve-A/effetune`, and register:

| Repository secret | Value |
| --- | --- |
| `APPIMAGE_GPG_PRIVATE_KEY` | The entire `appimage-private-key.asc` text, including the BEGIN/END lines and line breaks; no Base64 conversion |
| `APPIMAGE_GPG_PASSPHRASE` | The passphrase entered when creating the key |
| `APPIMAGE_GPG_KEY_FINGERPRINT` | The full 40-character fingerprint, without spaces |

Use repository secrets, not Actions variables. The fingerprint is public but is
passed as a named secret alongside the other signing inputs. With an authenticated
[GitHub CLI](https://cli.github.com/manual/gh_secret_set), the equivalent PowerShell
commands are:

```powershell
Get-Content -Raw "$signingDirectory\appimage-private-key.asc" | gh secret set APPIMAGE_GPG_PRIVATE_KEY --repo Frieve-A/effetune
gh secret set APPIMAGE_GPG_PASSPHRASE --repo Frieve-A/effetune
gh secret set APPIMAGE_GPG_KEY_FINGERPRINT --repo Frieve-A/effetune --body $fingerprint
gh secret list --repo Frieve-A/effetune
```

Enter the passphrase at the CLI's hidden prompt. Verify each command succeeds.
After verifying the encrypted backup and secret registration, remove the temporary
private-key export from this directory. Never commit private keys, passphrases,
or revocation certificates.

The Linux job in `desktop-release.yml` passes only these three named secrets to
`build.yml`. Signing requires the official repository and an exact
`v${package.version}` tag after the common preflight. It imports the key into an
isolated temporary GnuPG home, checks the exported public key's fingerprint, signs
with that exact key using the passphrase on stdin, and verifies the result with
`gpgv` and the exported public key before creating the release ZIP. Missing secrets,
an incorrect passphrase or fingerprint, an unusable key, or a failed verification
fails the job before artifact upload. The temporary keyring and its GnuPG agent
are cleaned up on success or failure. Signing secrets are not passed to Windows,
macOS, ordinary CI, or pull-request builds. The workflow creates artifacts; it
does not publish a GitHub Release.

#### Verify a downloaded release

Publish the public key and full fingerprint on an official project channel, and
include the fingerprint in the desktop Release notes. A public key bundled beside
an untrusted download does not by itself establish who signed it.
After extracting the Linux ZIP, compare the key's fingerprint with the official
one, then verify the signature before running the AppImage:

```bash
gpg --show-keys --with-fingerprint EffeTune-AppImage-signing-key.asc
gpg --import EffeTune-AppImage-signing-key.asc
gpg --verify EffeTune-<version>.AppImage.asc EffeTune-<version>.AppImage
```

Replace `<version>` with the downloaded version. Require a successful exit status
and `Good signature` from the expected fingerprint. GnuPG may warn that the key is
not certified by a trusted signature; independently checking the official
fingerprint is still necessary. The detached `.asc` signature is verified by GnuPG,
not by `--appimage-signature`, which only displays an embedded signature.
See the [GnuPG key-management manual](https://www.gnupg.org/documentation/manuals/gnupg/OpenPGP-Key-Management.html)
and [AppImage's signature documentation](https://docs.appimage.org/packaging-guide/optional/signatures.html).

### Browser Extension

Build the Chrome and Edge extension separately from the desktop application:

```bash
npm run build:extension
```

The build writes the unpacked extension to `out/extension/` and a distributable archive
to `out/effetune-extension-<package.json version>.zip`. The unpacked directory is the
manual-load target for Chrome or Edge; extract the ZIP before using **Load unpacked**.

Run the extension smoke check after changing its packaging, manifest, session handling,
or editor integration:

```bash
npm run test:extension-browser
```

The extension is its own Manifest V3 package. Do not add extension-only files or assets
to the desktop and Web/PWA packages, and keep the generated `out/` artifacts untracked.

For automated Chrome CRX signing and Chrome/Edge store submission from release tags,
see [Browser extension releases](extension/RELEASING.md), including the required
repository secrets, store API setup, and manual upload-only runs.

### Web and PWA Assets

The web app uses `manifest.json`, `sw.js`, and generated `sw-precache.js` for installable/offline app-shell support. Service Worker registration is web-only and is skipped in Electron.

Before release, verify that the web app loads normally, can be installed where supported, and still opens after going offline once the app shell has been cached.

The original numeric fonts in `css/fonts/` are committed assets; normal builds
do not require Python. To regenerate them after editing their geometry, install
the optional authoring tools with
`python -m pip install "fonttools[woff]==4.57.0" "brotli==1.0.9"`, then run
`python scripts/generate-numeric-fonts.py` and include the regenerated fonts.

### Native Audio Engine

The desktop native audio engine requires Node.js, Python 3.10 or newer, CMake 3.24 or newer, and Ninja. Use Visual Studio C++ tools on Windows x64, Xcode clang on macOS, or clang on Linux x64. Build each architecture on a matching host. On Windows, install Visual Studio's C++ Clang Compiler for Windows component. If your Visual Studio installation has no bundled clang-cl, add the `bin` directory of an LLVM version compatible with its Microsoft C++ standard library to `PATH`.

```bash
npm run build:audio-engine
npm run test:audio-engine
```

The build produces the engine and `effetune-plugin-host` in `out/native/audio-engine/<platform>-<arch>/`. x64 builds include baseline SSE2 and an AVX2/FMA `-v3` variant. The sidecar checks instruction support before starting the v3 engine, and the desktop host selects the baseline executable if the CPU cannot run v3. Set `EFFETUNE_AUDIO_ENGINE_FORCE_BASELINE=1` to exercise that fallback. `test:audio-engine` verifies Debug and Release for every variant on the host. On Linux or WSL, also run `npm run test:audio-engine -- --gcc` for the GCC Debug warning build.

ASIO® support is optional and Windows-only. Release and CI builds include it, while the plain commands above build without it. To add it to the engine and its native tests, pass `--asio`:

```bash
npm run build:audio-engine -- --asio
npm run test:audio-engine -- --asio
```

`--asio` downloads the Steinberg ASIO SDK pinned in `native/audio-engine/asio-sdk.lock.json` to `out/native/asio-sdk/`, and the build fails if the download or its SHA-256 check fails. To use a local copy instead, set `EFFETUNE_ASIO_SDK_DIR` to the SDK root that contains `common/iasiodrv.h`. This variable enables ASIO even without `--asio`. The SDK license does not allow redistribution, so never commit any part of the SDK. To update it, change `version`, `url`, and `sha256` in the lock file together, review the license and trademark guidelines in the new SDK, then run both commands above. As an optional check on a machine with ASIO drivers installed, run `npm run smoke:audio-engine:device -- --backend asio`. It opens each registered driver with muted output and reports drivers that cannot be opened. ASIO is a registered trademark of Steinberg Media Technologies GmbH.

On macOS, run `node tests/helpers/run-au-host-tests.mjs` from a logged-in desktop session after both native commands. The runner registers a temporary Audio Unit in the current user's plug-in folder and removes it at exit. Add `--electron` to include the app and plug-in editor checks.

Run the Release `rate_conversion_tests` binary with `--benchmark` to report resampler processing time relative to audio duration and filter table generation time. On Windows x64, use `rate_conversion_tests.exe` in `out/native/audio-engine/win32-x64/tests/clang-cl-baseline-Release-tests/` or `rate_conversion_tests-v3.exe` in `out/native/audio-engine/win32-x64/tests/clang-cl-v3-Release-tests/`.

The native build uses the DSP Core with the PFFFT SIMD path and enables equivalent floating-point transformations in its own build tree. The native test build uses an independent output tree so it can check allocation guards without replacing packaged executables. To isolate numerical differences, configure the sidecar CMake project with `-DET_AUDIO_ENGINE_OPTIMIZE_FP=OFF` and use a separate output directory.

The sidecar’s `--backend null` mode allows tests to run without hardware. Set `EFFETUNE_AUDIO_ENGINE_REQUIRED=1` when running the Node integration, parity, or Electron tests in an environment that already built the engine, so a missing executable fails verification. Run `npm run smoke:audio-engine:device` on Windows or with an existing WSLg PulseAudio connection. Run `npm run smoke:audio-engine:app` and `npm run bench:audio-engine` on the Windows development machine. The device and app checks mute the final samples written to the device. The benchmark compares 128-frame processing against the production SIMD worklet and records the device-period measurements alongside that comparison.

On the first Windows build, confirm the two engine executables and the native test executable remain in `out/native/audio-engine/win32-x64/` after several minutes and run successfully when spawned from Node. If antivirus removes them, ask the machine owner to allow the audio-engine output directory before rerunning the Windows execution checks.

Desktop packaging copies the platform executables and their notices. `npm run smoke:audio-engine-package` checks the unpacked resources and opens a null session through each compatible executable. The macOS release also verifies their signatures. When updating miniaudio, follow its [pinned source and verification notes](native/audio-engine/vendor/miniaudio/README.md).

### OpenHome Sidecar

The native OpenHome sidecar requires Node.js, npm, CMake 3.21 or newer, and a
64-bit native C++ toolchain. Platform prerequisites are:

- Windows x64: Visual Studio 2022 C++ build tools, including the x64 compiler
  and NMake.
- macOS x64 or arm64: Xcode Command Line Tools, CMake, and Make. Build each
  architecture on its matching GitHub Actions runner or host architecture.
- Linux x64: GCC or Clang, CMake, Make, pkg-config, `libnl-3-dev`,
  `libnl-genl-3-dev`, `dpkg-dev`, `readelf`, and `ldd`. Exact source bundle
  generation also requires enabled `deb-src` entries for the same Ubuntu
  repositories that supplied the installed binary packages.

Use the canonical producer before packaging:

```bash
npm run build:openhome-sidecar -- --no-publish-development
```

For macOS, select exactly one architecture on both the producer and
electron-builder command line. The maintained package entry points do this and
start from a clean output directory:

```bash
npm run build:mac:x64
npm run build:mac:arm64
```

The producer downloads revisions pinned in
`native/openhome-sidecar/dependencies.lock.json`, verifies every archive's
SHA-256 hash, and reuses the ignored `out/cache/openhome-sidecar/` directory.
It runs CTest and a stdio handshake smoke, then writes one of:

- `out/native/openhome-sidecar/win32-x64/effetune-openhome-sidecar.exe`
- `out/native/openhome-sidecar/darwin-x64/effetune-openhome-sidecar`
- `out/native/openhome-sidecar/darwin-arm64/effetune-openhome-sidecar`
- `out/native/openhome-sidecar/linux-x64/effetune-openhome-sidecar`

Linux builds dynamically link libnl. The producer copies the exact libnl and
libnl-genl shared objects resolved by the build host's loader beside the
sidecar, and the executable resolves them through `$ORIGIN`. The AppImage keeps
those files beside the sidecar under `resources/openhome/` and includes the
tracked libnl license text. On Linux, the canonical producer also writes
`libnl-runtime-manifest.json` with each packaged binary's SHA-256, exact dpkg
package/version/architecture, and exact source package/version before packaging
can begin. `npm run smoke:openhome-package` verifies that manifest against the
package contents and, on Linux, verifies packaged loader resolution.

Tagged desktop release builds enable Ubuntu `deb-src` entries and run:

```bash
npm run collect:openhome-linux-provenance -- --with-source
npm run verify:openhome-linux-provenance -- --require-source
```

This downloads the exact Debian source package set referenced by the installed
libnl binaries, verifies the `.dsc` SHA-256 list and `dpkg-source` extraction,
and fails the release if the upstream source or distribution patch/build
archive is missing. The unified `EffeTune-<version>-ThirdParty-Source.zip`
contains these files and the same provenance manifest shipped inside the
AppImage under `openhome/linux-x64/`. It also contains AirPlay corresponding
sources for Windows x64, Linux x64, and macOS x64/arm64 under `airplay/`.

Each platform build verifies and uploads its sources with
`node scripts/collect-desktop-sources.mjs`. The desktop release `sources` job
requires all platform jobs to succeed, downloads their source artifacts,
checks all four AirPlay slices and the OpenHome source hashes, and produces
one public ZIP. Publish that ZIP alongside the application downloads in the
same GitHub Release, with a clearly labeled corresponding-source link in the
release description. The platform source artifacts are intermediate inputs;
only `third-party-source-release-artifacts` supplies the public source ZIP.
Do not publish the application downloads without the matching source ZIP.

Use `npm run pack:win` for an unpacked Windows package and smoke check, or
`npm run build:linux` for the Linux AppImage. The macOS commands above produce
one DMG architecture per clean build.

Desktop release packaging runs only in `Frieve-A/effetune` for an exact
`v${package.version}` tag. A preflight job must succeed before any platform job
runs. That preflight performs the full source verification once; the platform
jobs retain only host-filesystem checks plus packaged DSP and OpenHome smoke
checks. Windows release packages use ECS and require EVS VMP signing as described
above; Linux packages require the GPG detached signature described above.
macOS retains its existing Electron packaging. Windows Authenticode and Apple
Developer ID signing are not configured by this workflow. Central CI verifies the app's DSP
core on a desktop tag but leaves desktop package production to this release
workflow, and it does not rebuild the separately released Python/npm DSP
Library matrix. Tags beginning with `dsp-v` belong to the separate DSP library
release workflow and cannot start the desktop release workflow.

For a Windows release, attach `latest.yml` and
`EffeTune-<version>-Setup.exe.blockmap` beside the NSIS installer. The in-app
updater requires these files. They are generated for that exact installer, so
do not combine a regenerated installer with metadata from another build. The
updater reads them from the `v<version>` release it selected, never from the
newest release of the repository, which is often a DSP library release.

### AirPlay Receiver

For AirPlay packaging, use Node.js 22.17 or newer for Zstandard source-archive
support. The POSIX toolchain and source-collection requirements are described
in [the native build recipe](native/airplay-receiver/BUILD-POSIX.md).

Build the pinned UxPlay receiver and its runtime resources before packaging:

```bash
npm run build:airplay-receiver
```

The resource directory is `out/native/airplay-receiver/<platform>-<arch>/`.
Package that directory as `resources/airplay/`, excluding `source/` but keeping
the receiver, runtime libraries and audio plugins, `runtime-manifest.json`,
`THIRD_PARTY_NOTICES.txt`, and licenses. The build output retains `source/`
for hash verification and the unified third-party source release archive.
The installed notice directs users to that archive in the matching release.
Do not replace it with an executable found on the developer's PATH. Build the
matching slice for Windows x64, macOS x64/arm64, or Linux x64; do not reuse a
different architecture's resources.

Windows discovery uses the source-built mDNSResponder service and DNS-SD DLL.
The producer compiles `electron/airplay-discovery-installer.nsi` with NSIS,
defining `AIRPLAY_DISCOVERY_DIR` as the directory holding `mDNSResponder.exe`
and its required DLLs, and `AIRPLAY_DISCOVERY_INSTALLER` as the output
`discovery/install-discovery.exe`. The NSIS application installer uses
`electron/airplay-installer.nsh` to request elevation for this helper only when
`Bonjour Service` is absent. The helper rechecks after elevation and installs
into the machine's Common Files directory. It does not replace an existing
service, and app uninstall leaves the shared service available. Portable and
MSIX builds require an existing discovery service; packaging must not install,
start, stop, or remove a host service as a build or smoke-check side effect.

macOS uses the system's Bonjour service. Linux requires an active system
Avahi / DNS-SD service; bundling its client libraries does not provide the
daemon. App startup must not manage that system service. Resolve runtime
libraries from the packaged resources rather than development-only framework
or package-manager paths.

Check the packaged resource closure with:

```bash
npm run smoke:airplay-package
```

The smoke check must verify the runtime manifest and packaged loader paths.
On an available matching host, also check helper startup and shutdown without
leaving child processes or sockets behind. Signing and notarization cover the
bundled native helpers and libraries as well as the main application. Keep
unavailable platform execution or signing checks explicit in release records.

## Build Output

After a successful build, you'll find the following in the `dist` directory:

- **Windows Portable application**: `EffeTune-x.xx.x-Portable.exe` (where x.xx.x is the version number)
- **Windows Installer**: `EffeTune-x.xx.x-Setup.exe` (NSIS installer)
- **Windows update metadata**: `latest.yml`
- **Windows installer block map**: `EffeTune-x.xx.x-Setup.exe.blockmap`
- **macOS application**:
  - `EffeTune-x.xx.x-x64.dmg` (Intel Mac)
  - `EffeTune-x.xx.x-arm64.dmg` (Apple Silicon Mac)
- **Linux application**: `EffeTune-x.xx.x.AppImage`
- **Other build artifacts**: Various files created during the build process

The file naming convention has been configured in the `package.json` file to clearly distinguish between the portable application and the installer.

## Application Structure

The EffeTune Electron application consists of several key components:

### Main Process (`main.js`)

The main process is responsible for:
- Creating and managing the application window
- Setting up the application menu
- Handling IPC (Inter-Process Communication) with the renderer process
- Managing file system operations
- Handling audio device enumeration

### Preload Script (`preload.js`)

The preload script securely exposes Electron APIs to the renderer process through the contextBridge:
- File system operations
- Documentation rendering
- Audio device operations
- IPC event listeners

### Electron Integration (`js/electron-integration.js`)

This module integrates the web application with Electron-specific features:
- Detecting the Electron environment
- Handling file import/export
- Managing audio preferences
- Processing audio files
- Displaying dialogs

## Customizing the Build

### Application Icon

To change the application icon:
1. Replace `images/favicon.ico` (Windows) and `images/icon.png` (macOS/Linux) with your custom icons
2. Ensure the icons are referenced correctly in the `build` section of `package.json`

### Application Metadata

To modify application metadata:
1. Update the relevant fields in `package.json`:
   - `name`
   - `version`
   - `description`
   - `author`
   - `license`

### Installer Options

To customize the installer behavior:
1. Modify the `nsis` section in the `build` configuration in `package.json`

### Bundled Files

The `build.files` array in `package.json` is an explicit allowlist of top-level directories and files to bundle into the application. This keeps repo-only assets (Jekyll site files, dev scripts, docs metadata, untracked work-in-progress files outside the allowlisted directories, etc.) out of the installer.

When adding a new top-level directory or root file that must ship with the app, add a matching entry to `build.files`. Otherwise the build will silently omit it.

Keep the stylesheets, vendor scripts, icons and DSP binaries used by the desktop app and its LAN remote client. The remote server reads `sw-precache.js` to determine which assets it can serve. Desktop help opens the hosted documentation, and the Music Library uses Electron's built-in SQLite.

Production dependencies are bundled separately by electron-builder. When changing dependency exclusions, keep the entry points used by the main process and the corresponding source and license files for redistributed components.

## Troubleshooting

### Common Build Issues

1. **Missing dependencies**:
   - Ensure all dependencies are installed with `npm install`
   - Check for any peer dependency warnings

2. **Electron download fails**:
   - Check your internet connection

3. **Antivirus blocking the build**:
   - Temporarily disable antivirus software
   - Add exceptions for the project directory

### Runtime Issues

To see the original caller of a wrapped `console.warn` or `console.error` in DevTools, add `js/diagnostics/diagnostic-log.js` to the Ignore List.

1. **Audio device access problems**:
   - Ensure proper permissions are granted to the application
   - Check the audio device configuration in the application settings

2. **File association issues**:
   - Reinstall the application using the installer
   - Manually associate `.effetune_preset` files with the application

### Network Receiver Diagnostics

Routine OpenHome and AirPlay diagnostic output is quiet by default; errors still
appear in the console. To enable detailed network receiver logs when launching
from the checkout, set `EFFETUNE_NETWORK_DEBUG=1` before starting Electron:

```powershell
$env:EFFETUNE_NETWORK_DEBUG = '1'
npm start
```

Remove the variable with `Remove-Item Env:EFFETUNE_NETWORK_DEBUG` before the next
launch to restore the default logging.

## DSP Library documentation verification

Generate the public library pages with `npm run docs:dsp`, then check them with
`npm run docs:dsp:check`. The source prose and runnable examples live under
`examples/dsp-library/`; do not edit generated pages directly.

Run `node tools/verify-dsp-library-goldens.mjs` to check the frozen reference
suites. The generator validates their coverage against the current catalog.
The suites include JavaScript-derived, native direct-double, independent native,
and production-native-promoted references. The independent filter reference uses
RBJ biquads in direct form I and direct FIR convolution.

The visual-editor acceptance test freezes `Date.now()` and compares its export
with the committed fixture. It then copies that fixture into a temporary working
directory as `listening.effetune_preset` and runs the public Python example there.

CI acceptance summaries are temporary workflow artifacts, not public Release
assets. The repository Chromium harness uses a special `file:` flag for testing;
public browser integrations still require HTTPS or localhost.

## Distribution

After building the application:

1. **Testing**:
   - Test the application thoroughly on the target platforms
   - Verify all features work as expected

2. **Distribution**:
   - Upload the installer and/or portable application to your distribution platform
   - Update the download links in your documentation

3. **Updates**:
   - Increment the version number in `package.json` for new releases
   - For Windows installer releases, upload the matching `latest.yml` and installer block map with the installer so the in-app update can download it

## Microsoft Store MSIX packaging

The Store package wraps the final Windows x64 ECS application with Windows SDK
MakePRI and MakeAppx. It does not rebuild the application or change its executable.
Complete the existing EVS VMP signing and verification first, and package before
adding `effetune_settings` for the Portable ZIP. Never edit the executable after
VMP signing. The existing NSIS and Portable outputs remain separate artifacts.

Set `name`, `publisher`, `publisherDisplayName`, and `productId` in
`build/msix/store-identity.json` to the exact Partner Center values. They are public
identifiers, not credentials. The checked-in null values deliberately stop a
submission build. For local packaging checks only, `--test-identity` selects
`build/msix/test-identity.json` and marks the metadata `testOnly: true`; that
artifact must never be submitted to the Store.

```powershell
npm run pack:msix:win -- --prepackaged out/ecs/win32-x64/win-unpacked --output dist/store
# Without a Partner Center identity, exercise the same SDK packaging with:
npm run pack:msix:win -- --prepackaged out/ecs/win32-x64/win-unpacked --output out/msix/test --test-identity
```

The command selects the newest installed Windows SDK containing MakePRI and
MakeAppx; `--sdk-dir <Windows-Kits-bin/version/x64>` overrides that selection.
It stages beneath `out/msix`, rejects local settings/cache folders and links,
checks the packaged application version, generates file associations from
`package.json`, and unpacks the result to verify the manifest and unchanged EXE
and `.sig` hashes. The source application directory is left intact.
The manifest uses `Windows.Desktop`, x64, disabled-by-default `EffeTuneStartup`,
the `effetune` protocol, microphone access, and `runFullTrust`. Its Windows 10
22H2 minimum (`10.0.19045.0`) is a candidate pending the initial OS trials.
Images under `build/msix/Assets` are resized from `build/icon.png`: StoreLogo
50/100 px, Square44x44Logo 44/88 px, and Square150x150Logo 150/300 px.

Outputs are the unsigned `EffeTune-<version>-Store-x64.msix` and
`store-package.json`. The metadata records the source tag/commit, three-part
application version, four-part Windows version (`X.Y.Z.0`), Identity, hashes,
ECS version, SDK version, and test-only status. The Store signs the submitted
original. Do not distribute the unsigned package as a general installation file.

### Optional local installed-package and WACK trial

Routine desktop releases use GitHub-hosted checks and do not start a VM or
require an installed-test report. Run this local trial when changes to MSIX
packaging, package identity, activation, startup, or other Windows integration
need installed-package verification. Keep the results as local evidence; they
are not an input to Actions or Store publication.

Use a dedicated local Windows 11 VM with an interactive test-user session, Node/npm
dependencies, the Windows SDK, and the Windows App Certification Kit. Provision
one QA administrator account with UAC enabled and an active desktop session, then
run the orchestrator elevated as that same account. The local trial must use this
interactive session, not a Session 0 service. Certificate trust, WACK and cleanup
run in the administrative orchestrator without per-release UAC prompts. Registered
launch, restart, file and protocol activation use a temporary Task Scheduler task
with that QA SID, the exact desktop session and explicit Interactive/Limited
permissions; no password is stored. The helper's identity/session and the app's
actual token are checked. Launch uses COM activation; file and protocol operations
use the registered Shell associations and verify their effect in the existing app.
The runner removes its task and package processes before
cleaning the test data and certificate. Do not run the trial on a personal workstation.

```powershell
npm run test:msix:installed -- -Package dist/store/EffeTune-2.15.0-Store-x64.msix -Metadata dist/store/store-package.json -ReportDirectory out/msix/installed-test -DedicatedTestVm
# To choose a different validated baseline explicitly:
# -PreviousPackage <previous-version.msix>
```

`-DryRun` only checks input metadata, hashes, and installed SDK/WACK paths. It
does not install, trust certificates, start the app, or certify the package.
Without `-PreviousPackage`, the first full trial creates an older manifest
version in a disposable copy, leaving `package.json` and the submission original
unchanged. Successful trials preserve the unsigned original and metadata in
`%LOCALAPPDATA%\EffeTuneMsixValidation\validated`, and select that validated
baseline automatically for a newer candidate. `-ValidatedPackageDirectory`
changes this VM-local cache location. `-PreviousPackage` overrides selection.

The runner refuses an existing registration or Store data, signs test copies,
checks clean installation and restart, then upgrades the older package to the
candidate. It activates through Windows package registration and uses a temporary
loopback CDP connection with the bundled Playwright probe. Checks cover the
Store flag, rendered main window, dedicated userData path, configuration,
presets, a library playlist, Browser bookmarks, OpenHome start/stop, application
of an identifiable file preset, restoration of a minimized
window by protocol activation, StartupTask registration, and a complete WACK pass
or pass with warnings. Required failures, unknown results and incomplete runs fail
validation. WACK warnings and optional failures remain in the report and console;
`wack.xml` retains the original SDK findings.
The report evaluator can be checked without installing or launching an app:
`powershell -NoProfile -File tests/msix-wack.test.ps1`.
The runner removes its packages, test certificate, processes, and scratch files, while
preserving `installed-test.json`, probe JSON/screenshots, and `wack.xml`.

The initial Windows 10/11 compatibility trial, actual audio devices, LAN clients
and Firewall behavior, login-triggered StartupTask operation, and Store-delivered
Widevine playback still require their dedicated environment checks. A successful
SDK pack or `-DryRun` does not establish those results.

### Store release automation

After the formal Identity is configured, repository variable
`MSSTORE_BUILD_ENABLED=true` adds the unsigned `store-msix-x64` artifact to the
desktop release build. The artifact is retained for 90 days. Configure this
variable only when the formal Identity and packaging inputs are ready. Store
release automation uses GitHub-hosted runners; it does not consume
`MSSTORE_VALIDATION_ENABLED`, start a local VM, or upload/download an installed-test
report. The optional local trial above retains its own validation baseline.

Configure the `microsoft-store` GitHub Environment with variables
`MSSTORE_TENANT_ID`, `MSSTORE_SELLER_ID`, and `MSSTORE_CLIENT_ID`, and secret
`MSSTORE_CLIENT_SECRET`. Set repository variable `MSSTORE_CREDENTIAL_EXPIRES_AT`
to the credential expiry date in ISO format. Keep credentials out of Git and
artifacts. Initial listing drafts live in `build/msix/store-listing`.
Only after initial Partner Center publication and Store-installed validation,
enable `MSSTORE_AUTOPUBLISH_ENABLED=true` once to connect subsequent formal
GitHub Release publication to Store updates.

The release workflow checks the exact published tag, commit and MSIX hash from a
successful desktop build, including its signed Windows package checks. GitHub
Deployments record the release input and submission ID; six-hour checks resume pending work without
holding a runner during certification. A submitted package remains pending until
the Store confirms publication. Manual workflow dispatch with an empty
`release_tag` resumes recorded work; an explicit tag must already be published.
Do not edit a submission concurrently in Partner Center. If an upload/commit
result is unknown or an unrelated draft exists, preserve it and investigate
before resubmitting. The pinned Microsoft Store CLI uses the MSIX positional
argument; submission metadata, commit and polling use Microsoft's submission API.
The Linux submission job runs the CLI inside a private D-Bus session with a
temporary, password-protected keyring. The wrapper stops its credential service
and removes its private files on exit; the CLI's interactive reset command is
not suitable for unattended cleanup. CLI failures report the failed stage without
exposing credentials or upload URLs.

The Store app uses its own `EffeTune Store` data directory and leaves existing
NSIS/Portable data in place. It does not invoke the GitHub updater, legacy login
registration, or protocol registration. Windows handles package associations,
startup settings and updates; ordinary Store package updates retain the same
Identity and userData location.

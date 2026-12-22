# EffeTune DSP Library and Core

The DSP core is published as the **EffeTune DSP Library** for Python,
JavaScript, and browser AudioWorklets. Start with the
[DSP Library documentation](https://effetune.frieve.com/dsp/) for the complete
guides, effect catalog, API reference, live demo, and details about streaming,
assets, and deterministic processing.

The library can process audio independently of the EffeTune app. Python and
JavaScript use the same C++20 DSP core and the same semantic Chain JSON format,
so a chain can be shared between the two packages. The app can optionally be
used as a visual preset editor.

Choose the section that matches your goal:

- **Use the library:** [Python quick start](#python-quick-start),
  [JavaScript quick start](#javascript-quick-start), and
  [Chains and Effects](#chains-and-effects)
- **Develop the C++ core:** [DSP Core Development](#dsp-core-development),
  including the [verification workflow](#verification-workflow),
  [ABI and memory rules](#abi-and-real-time-memory), and
  [kernel capacity decisions](#kernel-capacity-decisions)

## Python Quick Start

Install the package from PyPI:

```console
pip install effetune
```

Pass a C-contiguous `float32` NumPy array with shape `(channels, frames)` to a
chain. The library does not resample audio.

```python
import numpy as np
import effetune as et

frames = 512
phase = np.arange(frames, dtype=np.float32)
mono = (0.5 * np.sin(2 * np.pi * phase / 97)).astype(np.float32)
audio = np.ascontiguousarray(np.stack((mono, mono)))

chain = et.Chain([et.Volume(volume=-6)])
output = chain.process(audio, sample_rate=48_000)
print(output.shape)
```

Generated effect constructors use Python `snake_case` parameter names. Use
`Chain.stream()` instead of `Chain.process()` when filter history, delay or
reverb tails, or seeded random state must continue across blocks. See the
[Python guide](https://effetune.frieve.com/dsp/getting-started/python/) for
audio-file processing and the full API.

## JavaScript Quick Start

Install the ESM-only package from npm:

```console
npm install @effetune/dsp
```

Pass one equal-length `Float32Array` per channel. The package does not decode,
encode, or resample audio.

```js
import { createChain } from '@effetune/dsp';

const frames = 512;
const mono = Float32Array.from(
  { length: frames },
  (_, frame) => 0.5 * Math.sin(2 * Math.PI * frame / 97)
);
const input = [mono.slice(), mono.slice()];

const chain = await createChain({
  version: 1,
  chain: [{
    id: 'volume',
    type: 'Volume',
    parameters: { volume: -6 }
  }]
});
const output = await chain.process(input, { sampleRate: 48000 });
console.log(output.length, output[0].length);
chain.close();
```

Node.js 18 or newer is required. In a browser, use a bundler or import map and
serve the package's JavaScript, WebAssembly, and metadata assets from the same
secure origin. For real-time browser audio, use the package-owned AudioWorklet.
See the [JavaScript guide](https://effetune.frieve.com/dsp/getting-started/javascript/)
and [AudioWorklet guide](https://effetune.frieve.com/dsp/getting-started/audioworklet/)
for complete setup.

## Chains and Effects

A Chain is an ordered serial effect pipeline. Each effect has a semantic type,
an ID, and parameters; the same Chain JSON is accepted by both language
bindings. The generated
[effect reference](https://effetune.frieve.com/dsp/effects/) lists every
available effect and its parameter names, defaults, ranges, channel behavior,
latency, and asset requirements. Offline processing starts with fresh DSP
state, while streaming preserves state across blocks.

For file and batch processing without writing an application, see the
[CLI guide](https://effetune.frieve.com/dsp/getting-started/cli/).

### Graph v1

Graph v1 is an experimental, opt-in API for static directed acyclic processing
graphs. It keeps the same Effect objects as Chain v1 while adding fan-out,
deterministic additive fan-in, edge gain/mute/stereo-pan/solo controls, wet/dry
and send/return routing, and automatic delay compensation. Chain remains the
default for serial processing, and existing Chain documents and behavior are
unchanged.

A Graph is fully validated, prepared, and allocated before its immutable plan
is installed. The audio callback does not validate or traverse the document,
allocate memory, activate assets, or change the graph structure. See the
[Graph v1 guide](https://effetune.frieve.com/dsp/reference/graph-v1/) for the
document, JavaScript and Python APIs, recipes, snapshots, errors, and deliberate
first-version limitations.

The generated Graph contract is the capacity authority for the schema, core,
bindings, and public guide. Delay-compensation storage shares its published
workspace limit rather than a separate delay quota.

## DSP Core Development

This directory contains the host-neutral C++20 DSP core. It has no browser or
WebAudio API dependencies. The build produces:

- A native static library used by tests
- A baseline standalone WebAssembly module
- A SIMD128 standalone WebAssembly module

The WebAssembly modules are used by the web, PWA, and Electron hosts.

### Prerequisites

- CMake 3.24 or newer
- Ninja
- Python 3.10 or newer (standard library only, for binary model embedding)
- A C++20 compiler for native tests
- Emscripten SDK 6.0.13 for WebAssembly builds

On Windows, install and activate the version recorded in `EMSDK_VERSION`, then
set `EMSDK` to the activated SDK root. The build script checks `emcc --version`
and rejects other SDK versions.

### Verification Workflow

Run these commands in order:

```text
npm run gen:dsp
npm run test:dsp:warnings
npm run test:dsp
node tools/dsp-parity/run.mjs --native
npm run build:dsp
node tools/dsp-parity/run.mjs --wasm
node tools/dsp-parity/run.mjs --wasm --simd
```

The commands perform these checks:

1. `npm run gen:dsp` validates every `dsp/plugins/**/params.json` and
   deterministically updates the C++ headers and runtime JavaScript packers in
   `js/audio/dsp-params.generated.js`. Add `-- --check` to verify freshness
   without writing.
2. `npm run test:dsp:warnings` uses the pinned Emscripten Clang frontend to
   compile every registered native test source with warnings as errors,
   including `-Wunused-but-set-variable`. It does not link or run the tests.
3. `npm run test:dsp` configures a native build and runs CTest.
4. `node tools/dsp-parity/run.mjs --native` runs every golden through the native
   runner.
5. `npm run build:dsp` repeats the warning check, builds the baseline and
   SIMD128 modules, copies them to `plugins/dsp/`, smoke-instantiates both
   artifacts, and writes deterministic metadata.
6. The final two parity commands verify baseline WASM and baseline-plus-SIMD
   processing.

The native test and parity steps do not require emsdk; the warning check does.
Build directories are created below the repository-root `out/dsp/` directory.

### ABI and Real-Time Memory

#### Native asset updates

Native hosts using `core/engine.h` can prepare slot 0 assets while the pipeline
continues running. The supported effects are 5-Band FIR PEQ, Bass Management,
Crosstalk Cancellation, FIR Crossover, Group Delay EQ, Group Delay PEQ,
Headphone EQ, IR Reverb, Room EQ, SFZ Note Player, SoundFont Player,
Speaker Distortion Correction, and Speaker Virtualizer. The Engine remains
single-owner. The host provides the synchronized handoff. The C ABI and
legacy asset API are unchanged.

1. On the Engine owner, between blocks, call
   `captureInstanceAssetSnapshot(instance, 0, snapshot)` for each new load or
   clear request. Capture allocates nothing and supersedes earlier requests for
   that instance, even if the new preparation later fails. Transfer the copied
   snapshot to control without borrowing the live kernel.
2. Off audio, call
   `Engine::prepareInstanceAssetUpdate(snapshot, info, payload, byteSize,
   ET_ASSET_F32_MULTICH, update)`. Use the effect's existing `AssetBeginInfo` and
   payload format. Preparation accesses only the snapshot and supplied bytes.
   Keep the source bytes readable and unchanged until this call returns. Use
   `Engine::prepareInstanceAssetClear(snapshot, update)` to clear an asset. This
   also calls the preparer so it can supply storage for the retired asset.
3. Transfer exclusive access to the update to the Engine owner. Immediately
   before a processing block, call `applyInstanceAssetUpdate(update)`. It checks
   the Engine lifetime, full instance handle, asset slot and request revision, then
   exchanges asset ownership without allocation or deallocation. Observe
   the effect's asset state and check its latency after the exchange. Sampler
   banks become `ACTIVE` immediately. Convolution effects and Speaker Distortion
   Correction report `PREPARING` while processing makes the replacement active.
4. Return exclusive access to control after every application attempt. Call
   `update.reclaim()`, reuse the update for another preparation, or destroy it
   there. On success, `update.hasRetiredAsset()` indicates that it owns the
   previous asset, including after clear if the effect returns retired storage.
   On a rejected apply, it still owns the uninstalled candidate. Release both
   off audio.

While audio is stopped, transfer Engine ownership to control after callbacks
are quiescent and run the same capture, prepare and apply sequence there. Apply
does not depend on a subsequent callback; do not overlap it with processing or
wait for an audio callback that will not occur.

Capture returns `ET_ERR_UNSUPPORTED` for an unsupported effect or slot and
`ET_ERR_ARGS` for an invalid instance. Apply returns `ET_ERR_STATE` for an
unprepared, consumed, superseded, wrong-Engine (including a reused address) or
deleted-instance update. An altered convolution slicing offset (`sliceOffset`)
also makes apply return `ET_ERR_STATE`. Capture a fresh snapshot to retry.
Effects may reject malformed data during preparation or report an asset error
at apply time, following their staged asset behavior. Instance or Engine reset,
deletion, re-preparation and legacy asset mutations invalidate outstanding
requests. A successful apply consumes the update and invalidates duplicate
results from its snapshot.

Snapshots and updates may be prepared or reclaimed after the originating
Engine is destroyed: they never dereference it during those operations. Never
apply them to a replacement Engine, and keep the DSP library loaded until all
snapshots and updates are discarded. During state replacement, quiesce the
owner, invalidate requests through reset or instance replacement, then capture
new requests for the restored state. Do not prepare, reclaim, destroy or access
an update concurrently with application. Each live, pending or retired asset
occupies its own storage; promptly reclaim rejected candidates and retired
assets on control.

The legacy `beginInstanceAsset`/copy/`commitInstanceAsset` path remains serialized
with Engine ownership and performs incremental preparation during processing.
Only capture and the bounded apply belong at the block boundary. Keep processing
the existing pipeline while control prepares the replacement.

#### Native pipeline latency updates

Native hosts using `core/engine.h` can update compensation for an existing
pipeline without rebuilding its topology or stopping processing. The C ABI and
language bindings are unchanged. The Engine remains owned by one thread; these
methods do not provide a mailbox or make other Engine operations thread-safe.

1. On the Engine's owning audio thread, between blocks, stage parameters using
   the existing instance API and call `capturePipelineLatencySnapshot(snapshot)`.
   The fixed-size snapshot records the configured topology and the kernels'
   latest reported latencies. Transfer its value to a control thread using the
   host's synchronized handoff.
2. Off the audio thread, call the static
   `Engine::preparePipelineLatencyUpdate(snapshot, update)`. It reads only the
   snapshot, calculates the plan and allocates compensation storage. It never
   reads or modifies the live Engine. `update.plannedLatency()` is a proposed
   value, not the applied latency.
3. Transfer exclusive access to the prepared update to the audio thread. After
   staging that block's parameters and before `processPipeline`, call
   `applyPipelineLatencyUpdate(update)`. It verifies the Engine, configuration
   revision and latest kernel latencies, then installs the compensation without
   allocation, deallocation, locks or I/O. On success, read `pipelineLatency()`
   on that thread and publish that applied value to the host.
4. Transfer the update back to the control thread before reusing or destroying
   it. After a successful application it can own retired buffers. Snapshots and
   updates must not outlive their originating Engine. Never prepare, destroy or
   access an update concurrently with its application.

`ET_ERR_STATE` from capture means no pipeline is configured. Preparation returns
`ET_ERR_OOM` when storage cannot be allocated; any failure makes that update
unusable. Application returns `ET_ERR_STATE` for an unprepared, consumed, wrong
Engine or stale update. All these failures leave the active compensation and
its reported latency unchanged. Discard stale results on the control thread,
capture the latest state and prepare again. A successful application consumes
its update and invalidates other results captured against the previous plan.

Parameter staging and compensation preparation are separate. Kernels can report
staged latency before their next processing call; latency changes also may arise
from asset activation during processing. While preparation is outstanding,
processing continues using the existing compensation. `pipelineLatency()` still
reports that applied plan, not a promise that newly changed kernels already
align with it. The host must request another snapshot when a kernel changes,
apply a matching result at a block boundary, and update its bypass delay and
host notification only after that application succeeds. This API does not
provide an atomic transaction covering parameter changes, host bypass and host
notifications, or guarantee click-free retiming.

Each processor receives its selected channels aligned to their longest input
latency, whether it processes a stereo pair or all channels. Its selected outputs
then share that latency plus the processor's own latency. This keeps channel
splits and mixes aligned on every bus. A cross-bus send aligns its working copy
without changing the source bus; additive bus merges and final output alignment
apply the remaining delays.

Unchanged delays retain their history. Shorter delays reuse existing storage;
longer delays copy all retained recent samples into prepared storage before
swapping it in. History older than the previous capacity starts at zero. A
merge changing which signal it delays clears only that channel's compensation
history, since the old signal is not valid history for the new one. Output
alignment retains history on channels even when their current delay is zero,
once output delay storage exists. No effect state is reset and no processing
block is replaced by silence or dry audio. The existing channel, bus, block-size,
master-bypass and explicit reset contracts remain in effect.

#### ABI Contract

The C ABI in `include/effetune/abi.h` is the host ABI for the bundled
WebAssembly modules. ABI version 1 is not a supported public native ABI or a
native binary-compatibility promise. See the
[Phase 0 native ABI audit](../experiments/dsp-library-phase0/native-abi-audit.md).

Native hosts can compile the C interface with the matching core source and
header. Use `et_instance_asset_begin_ptr` to upload a compiled bank: it returns
a native pointer, including on 64-bit systems. The older
`et_instance_asset_begin` entry returns a WASM32 address and fails without
changing the asset on native 64-bit builds. This source-level hosting interface
does not extend ABI version 1 into a cross-release native binary guarantee.

The main ABI rules are:

- Exported signatures use only 32-bit handles and offsets; they contain no
  `i64` values.
- Each engine is independent and owns all of its DSP state.
- `et_engine_memory_required` validates and preflights the engine arena.
- Memory may grow only during `et_engine_prepare` or kernel setup from
  `et_instance_create`.
- Hosts must refresh arena views after either lifecycle call and before the
  next audio quantum.
- Audio processing never allocates or grows memory.

#### Native MIDI sample-player hosts

`SoundFontPlayerPlugin` accepts ordinary MIDI independently of the app, an
SMF file, a browser, or a virtual MIDI device. The host prepares the engine and
compiled SF2/SFZ bank off audio, then supplies `et_midi_event` batches through
`et_instance_set_midi_events` before processing. A batch uses the instrument's
generation; `offset_frames` is relative to the current instrument-input block,
and `note_id` identifies the corresponding note on/off. The absolute MIDI
render clock is distinct from this block offset. Advance that clock only by
frames actually processed, rather than by wall time or a changing project
position. Use `et_instance_midi_clock_low/high` to observe the committed clock.

Set `et_host_transport` with `et_engine_set_host_transport` before each process
call. Tempo is quarter-note beats per minute; PPQ and bar start are quarter
notes. Set validity flags only for host-supplied fields. The engine copies the
context, does not advance it, and shifts playing PPQ back by each node's input
latency. `NULL` clears the context; non-finite or invalid fields lose their
validity flags, and unknown flags are rejected without changing the prior
context. A stopped project can still deliver live MIDI and process sample
voices. A seek or loop is a host lifecycle decision, not an instruction to
derive the instrument clock from project time. Reset/retime the generation and
send current controller state deliberately; CC120/CC123 provide the ordinary
MIDI sound-off/note-off actions.

A host mixer sends bank-select, program-change and CC messages through that same
event ingress. For an editor changing channel state, use `ET_MIDI_CONTROL_ONLY`
alone with the current generation and offset-zero messages: bank select,
program change, CC7/10/11/91/93. This validated control operation is also accepted
while paused; it leaves queued musical events, scripts, triggers and clocks
untouched. Incoming musical MIDI remains authoritative. A host retaining paused
checkpoints recaptures its existing checkpoint after an accepted editor change
so resume does not restore older controller state.

`et_instance_set_midi_channel_mix` atomically changes one channel's mute/solo
flag between blocks. Channel is zero-based 0..15; actions are `UNMUTE` (0), `MUTE` (1),
`UNSOLO` (2) and `SOLO` (3) (the public `ET_MIDI_CHANNEL_*` constants). Other channel
bits remain unchanged. Mute takes precedence over solo. It gates voice
output and new effect sends while voice/controller/filter clocks continue.
Already accumulated shared effect tails follow the ordinary drain policy. A new
MIDI generation or reset clears the masks. These session controls are not saved
plugin parameters or checkpoint fields. Telemetry frame 35/version 1 reports each
channel's resolved preset, accepted controllers, active-note bitmap and release
voice count; its fixed layout is documented beside the C declaration.

Recognized complete GM, GS or XG reset packets map to a typed
`ET_MIDI_SYSTEM_RESET` event: `message = 0`, `note_id` is
`ET_MIDI_SYSTEM_GM/GS/XG`, clock fields are zero, and `offset_frames` is the
packet's block offset. It clears voices and channel/controller/program/drum
state at that offset without rewinding transport, the committed clock or the
remaining event batch. Later events at the same offset retain their order.
A state-hydration batch uses the same marker for channel/global state only,
without replaying voice actions or clearing current session mute/solo controls.
The host recognizes these packets; this marker is not a general SysEx decoder.

GS/XG drum-part designations use `ET_MIDI_DRUM_MODE` on the same event API:
`message = (channel << 8) | (mode << 16)`, with zero-based channel 0..15,
`note_id = 0`, zero clock fields, and the original block offset. Mode 0 selects
melodic playback; modes 1..3 select the SF2 percussion bank 128. Program Change
selects the kit, using the existing missing-preset fallback. Switching back to
melodic playback restores the committed melodic bank; a pending Bank Select
still waits for Program Change. Existing voices keep their original preset.
The marker is also accepted in channel hydration and sample forecasts; seek,
checkpoints and reset use the same channel state. Reset restores channel 10 to
percussion and all other channels to melodic playback.

Hosts recognize complete Roland GS packets
`F0 41 1n 42 12 40 1p 15 mm cc F7`, where `mm` is 0..2 and the address, data
and checksum sum to zero modulo 128. Block `p=0` maps to channel 10; blocks
1..9 map to channels 1..9, and A..F to channels 11..16. Yamaha XG packets are
`F0 43 1n 4C 08 pp 07 mm F7`, where `pp` is 0..15 and `mm` is 0..3.
Ignore incomplete packets, invalid values and incorrect GS checksums. Map/setup
numbers designate percussion parts; this SF2 profile does not implement GS/XG
per-key drum setup editing or manufacturer-specific sound sets. Packet definitions:
[Roland MIDI implementation](https://static.roland.com/assets/media/pdf/FP-50_MI.pdf),
[Yamaha S03 data list](https://jp.yamaha.com/files/download/other_assets/0/316550/S03J2.pdf).
As with reset, native and VST3 adapters normalize their incoming complete SysEx
to this typed event; the kernel does not parse raw SysEx or depend on JavaScript.

For VST3 adapters, register an event input and consume note on/off and poly
pressure from `IEventList`. Map controllers, pitch bend and channel pressure
through `IMidiMapping` and all points in `IParameterChanges`; program selection
uses the host's program/unit mapping. Do not assume all MIDI messages arrive in
the event list. Split events alongside the existing audio slices: an event at
host offset `e` in a slice starting at `s`, with oversampling factor `r`, has
engine offset `(e - s) * r`. Apply the factor once. Account for the target
instrument's input latency when aligning MIDI with routed audio. A source-only
host can provide a prepared zero-filled planar input buffer to the same process
API; missing physical input is not a reason to stop generating audio.

The existing JS SF2/SFZ compiler produces the bank payload and sample metadata;
a native host does not need another SF2 parser. Query
`et_sample_player_preparation_bytes` on the target native build using the
complete control-metadata prefix and declared full payload size. The query
does not read or copy inline source PCM. Required `footprintBytes` is exactly
the declared compiled payload byte count plus the returned additional bytes.
This includes native bank/index/script/typed-state/cache/forecast storage and
processing preparation, including banks without bus effects. Do not add a
compiler-private base estimate or repeat native `sizeof` calculations. The
compiled payload extent is distinct from the external sample library extent;
a streamed library can be much larger without being copied into the payload.
Fixed instance preparation, allocator metadata and process RSS are separate.
Use the real processing rate, maximum block and
output width. Pass the same minimum physical BPM to
`et_instance_asset_begin_ptr` when uploading the queried bank. A value of zero
uses the same standalone 120 BPM fallback as the size query, independently of
the current MIDI map. The C++ transactional bank-update path likewise accepts
an explicit bound in `captureInstanceAssetSnapshot`. This bound controls
preparation capacity; it is not a live transport clock. The legacy WASM32
`et_instance_asset_begin` entry uses the current context and has no separate
caller-selected floor.

Streaming hosts configure a bank generation with
`et_instance_stream_configure`, take bounded requests with
`et_instance_stream_take_requests`, and supply decoded pages with
`et_instance_stream_publish`. Page PCM is **interleaved**; engine process audio
is **planar**. Preserve full 64-bit sample-page and generation identities.
SF2 collection admission requires validated metadata and prepared DSP, not a
resident onset from every preset. Prime pages for the actual MIDI lookahead and
active voices before starting where possible. V10 SFZ preparation pins authored
loading windows, generated cycles and required impulse responses; automatic
ordinary sample onsets do not require whole-collection residency. Mode0 keeps
F32 cache storage; mode1 uses signed PCM16 slots and rounds/saturates F32 pages
on control. Native IDs distinguish format variants even when they share the
same file reader. Transfer/publish PCM remains F32. File/range access and decoding belong to an
editor-independent control service. Transfer completed page buffers through
the host's ownership handoff, and serialize configure/take/publish with the
engine owner between blocks; these calls do not make an Engine thread-safe.

For budget-admitted lookahead, use `et_instance_stream_prefetch` with
`ET_STREAM_FORECAST_ADMIT | ET_STREAM_FORECAST_BEGIN`, subsequent ADMIT chunks,
then ADMIT|COMMIT with count0. Supply sorted `offset_frames` relative to the
prediction's first processed output frame, not file/source frames or wall
time. Convert SMF times by playback speed; a VST host's block offsets are already
on its processing axis. The native maximum is two seconds, not an instruction
to request that much unconditionally. Choose a working window that includes
the intended control-service interruption and refill interval, and admit it
against the prepared fixed budget. NoteOn birth regions and relevant later
SF2 CC/RPN/bend states share the same source/pitch/FIR/loop page geometry.

An ADMIT `ET_ERR_OOM` means this optional plan did not fit: the previous valid
prediction and asset remain usable, without latching a cache error. It is not
permission to ignore ordinary allocation failures or mandatory overflow.
Unexpected actual sample demand takes precedence over optional predictions;
retiring those predictions also invalidates their readiness snapshot.
`ET_NEED_SAMPLE` at COMMIT means planned data ACKs are still pending. Reuse the
existing take/publish operations; do not wait inside an audio callback.

`et_instance_stream_readiness` returns six uint32 fields: MIDI generation,
scope, admitted frames, ready-ahead frames, planned pages and pending pages.
It is a control-only, allocation/scan-free snapshot. KNOWN_MIDI ready-ahead is
positive only after every planned page is actually ready, and expires with the
native completed-render sample counter even before MIDI ownership is attached.
Generation0 is valid for an unjoined instance. SELECTED_PRESETS covers short
current-preset onsets using the prepared maximum block plus native source/FIR
geometry; existing voices retain the requested horizon. It does not predict
unknown future live notes. BEST_EFFORT uses conservative SFZ/analysis preview
and reports real page ACKs with unknown future horizon. These latter scopes
always report zero ready-ahead; pending-pages0 describes the bounded plan,
not an entirely resident font.

Renew a prediction after source, generation or unplanned controller changes.
An initial preparation gate belongs to the instrument, not the media clock:
continue the player's processed-sample timeline silently while preparing,
hydrate current controls and join future notes once usable. Do not replay old
NoteOns. If optional capacity is exhausted, permit limited best-effort playback
instead of a permanent preparing state. An already-playing instrument continues
its ordinary availability-gap/recovery behavior during refill.

Real-time valid page unavailability supplies zero for unavailable source PCM
while the whole processed quantum commits once. The existing runtime-event
interface reports nonlatched availability-gap and recovery episodes. This is
observable underrun behavior, not lossless reproduction of missing PCM.
Invalid metadata or exhausted request capacity remains an error.

Offline export must use the strict graph path, not treat that real-time policy
as successful export. Configure the prepared instances and assets with
`et_graph_configure_offline`, then obtain a token with
`et_graph_prepare_offline`. For each block, send its MIDI batch once and call
`et_graph_process_offline`. On `ET_NEED_SAMPLE`, keep the same block dimensions,
time and token, service sample requests off audio, then retry without resending
events. No musical state or clock commits until the block succeeds. The same
public node handles remain available to the page APIs while a block waits.
Do not perform blocking file I/O in the host's real-time callback; an offline
driver must own the retry loop or finish its required preparation before
starting the host callback.

The native `testNativeMidiHostAndStrictOffline` acceptance in
`test/graph_test.cpp` exercises this public path with a generated SF2 bank,
64-bit-safe asset upload, host block slicing, late-page retry and recovery.

#### Engine Arena

The arena contains:

- The combined buffer (bus 0) and buses 1-4
- Four full-size scratch slabs: `allChannels`, `mixing`, `stereo`, and `mono`
- A 4 KiB byte scratch slab
- The telemetry ring and an equally sized telemetry staging slab

Neither engine processing nor a pipeline descriptor call allocates memory.

#### Deterministic Seeds

Random kernels receive deterministic 64-bit seeds through
`et_instance_set_seed(seedLow, seedHigh)`. Splitting the seed keeps `i64` out of
exported signatures. Parity hosts set each golden case seed explicitly; normal
instance creation uses a deterministic, instance-derived default.

### Kernel Capacity Decisions

The following kernels preallocate their maximum supported working storage.
This keeps `process` allocation-free while preserving the documented parameter
range.

#### Pitch Shifter

**Allocation model**

During `prepare`, Pitch Shifter allocates the maximum legal 500 ms window for
the prepared sample rate, maximum channel count, and maximum frame count. Each
channel receives:

- One input window
- One output ring with space for three windows

Both rings use Float32 storage. Each channel tracks its pending window and ring
positions. A shared array holds one double-precision pitch factor per frame.

**Maximum supported shape**

At 192 kHz and sixteen channels, the rings contain 6,144,000 floats, or
24,576,000 bytes (about 23.44 MiB), plus the pitch factors and per-channel state.

Kernel heap is additional to the engine arena and shares the WebAssembly
module's 256 MiB limit. The combined allocation of all effect instances must
remain within that limit.

**Why this capacity is retained**

A smaller fixed allocation would either reject the documented combination of
a 500 ms window, 192 kHz audio, and sixteen channels, or require an incompatible
allocation during processing. Shape changes therefore clear only the active
logical regions. Pitch and fine-tune changes retain the existing state.

#### Modal Resonator

**Allocation model**

The JavaScript implementation creates a two-second Float32 ring for every
resonator and channel. The public frequency range starts at log-frequency 3.0,
where `exp(3) = 20.0855 Hz`, so the longest legal integer delay is:

```text
floor(sampleRate / exp(3))
```

The native kernel allocates that delay plus one ring slot. This is observably
equivalent to the two-second ring because every read is relative to the write
position, and samples older than the longest legal delay cannot be read—even
after a live frequency change. Disabled resonators freeze both their position
and storage.

**Maximum supported shape**

At 192 kHz and sixteen channels:

- Ring length: 9,560 samples
- Five-resonator storage: 3,059,200 bytes (about 2.92 MiB)
- Literal two-second-ring storage avoided: 122,880,000 bytes

This keeps one maximal instance comfortably within the module's 256 MiB limit.
The ring is allocated only during `prepare`; processing does not allocate.

A defensive clamp maps an out-of-schema delay to the largest allocated delay,
preventing malformed raw parameter blocks from indexing outside the ring.

#### Noise Reduction

Noise Reduction reserves approximately 6 MiB of working storage at 192 kHz and
sixteen channels. This allocation is made during `prepare`; processing does not
allocate memory.

#### Spatial Mapper

Spatial Mapper reserves approximately 5.1 MiB at 192 kHz, sixteen channels and
48 analysis bands. The four channel timelines use 2.5 MiB, input and routed
spectra use 2 MiB, and FFT scratch, band tables, covariance state and the stage
schedule account for the remainder. Allocation occurs during `prepare`;
processing and parameter changes do not allocate. The 8192-sample transform
uses a 2048-sample hop and reports 10240 samples of latency at this rate.

The incremental PFFFT transforms and spatial operations share a 16-sample
stage schedule. Scalar FFT steps receive a higher cost weight than SIMD steps
based on their measured execution time; routing skips exact zero coefficients.

#### RS Reverb

**Allocation model**

RS Reverb preallocates every legal room-size delay during `prepare`. Each of
its eight comb lines receives a separate capacity derived from that line's base
delay:

```text
capacity[i] = ceil(sampleRate * baseDelay[i] * 1.03 * 5 * 0.001)
```

The public maximum room size is 50 m. The 1.03 factor covers the largest
positive delay jitter, and the room-size scale can multiply that delay by five.
Channels share one line-capacity table and use fixed offsets into a single
Float32 buffer.

Room-size changes select active lengths within the existing capacities. They
do not reallocate memory, and neither does audio processing.

**Maximum supported shape**

At 192 kHz and sixteen channels:

| Storage | Float32 samples | Bytes |
| --- | ---: | ---: |
| Comb buffers | 4,271,680 | 17,086,720 |
| Complete instance | 4,456,016 | 17,824,064 |

The complete instance includes the comb buffers, a pre-delay ring with
`ceil(sampleRate * .05) + 1` samples, and two 5 ms all-pass buffers per
channel. Its total is about 17.00 MiB. Giving every comb line a uniform stride
based on the longest line would waste more than 3 MiB at this shape.

**State behavior**

- Sample-rate preparation recalculates line lengths.
- Fixed delay-jitter table values are retained; this kernel has no random
  generator or seed.
- An explicit reset clears delay-line history and restores the fixed initial
  state.

### Structured Parameters

ABI version 1 supports bounded structured parameter blocks without changing
the numeric float layout.

- `et_kernel_param_bytes_capacity` returns zero for numeric-only kernels and
  the maximum accepted byte count for other kernels.
- Hosts call `et_instance_set_param_bytes` after `et_instance_set_params` to
  stage a structured block.
- Both calls use the same generated layout hash and become visible at the next
  process boundary.

Matrix routing uses the `matrix-routes-v1` codec: a four-byte
version/reserved/route-count header followed by ordered three-byte
input/output/phase records. The 1,024-route limit fits the 4 KiB scratch slab
and preserves duplicate route order.
Instance and engine resets preserve both active routes and routes staged for the
next process boundary. Only a new Matrix instance starts with the default stereo routing.

### Telemetry

Telemetry is emitted at 60 Hz by default.
`et_engine_set_telemetry_rate` changes the engine-wide rate; a value of zero
disables emission. `et_telemetry_staging_ptr` and `et_telemetry_capacity`
expose the prepared staging slab read through `et_telemetry_read`.

All payloads are little-endian and four-byte aligned. Consumers must accept the
exact payload size for the selected format version. The default format version
is 1; `TAP_SCOPE_SNAPSHOT` (type 3), `TAP_STEREO_FIELD` (type 6), and
`TAP_AM_RADIO_SIMULATOR` (type 17) use version 2. `TAP_NOTE_SPECTROGRAM`
(type 24) uses version 6; `TAP_RHYTHM_ANALYZER` (type 28) uses version 4.
`TAP_SPECTRUM` (type 4) and `TAP_SPECTROGRAM`
(type 5) use version 2 for HQ output; Chroma Spiral always uses type 4 version 2.

#### Frame Types

- **Types 1-6 — analyzer frames.** Type 2, `TAP_GAIN_REDUCTION`, contains one
  nonnegative float32 dB value and is shared by Compressor, Gate, Expander, and
  BrickwallLimiter.
- **Types 4 and 5 — `TAP_SPECTRUM` and `TAP_SPECTROGRAM`.** Format version 2
  is emitted for the HQ spectrum and spectrogram paths, including Chroma Spiral's
  type 4 spectrum. It has a 48-byte header with sample rate,
  FFT-size exponent, nominal hop, analysis generation, capture-end sample index,
  frame index, log-grid count and bounds, and the first valid grid index and count.
  Type 4 then carries current and peak-held float32 dBFS values for every grid cell;
  type 5 carries 256 high-to-low log-frequency uint8 display intensities. Public
  JavaScript and Python decoders expose these as `SpectrumHqTelemetryFrame` with
  `kind` `spectrumHq` and `SpectrogramHqTelemetryFrame` with `kind`
  `spectrogramHq`. Version 1 remains the non-HQ frame format.
- **Type 7 — `TAP_LOUDNESS_LEVELS`.** Two float32 LUFS values.
- **Type 8 — `TAP_TRANSIENT_GAIN`.** One signed float32 dB value.
- **Type 9 — `TAP_CHANNEL_COUNT`.** One little-endian `u32` in the range 1-16.
- **Type 10 — `TAP_MULTI_CHANNEL_LEVELS`.** A `u8` channel count, three zero
  bytes, then one eight-byte record per channel. Each record contains a
  nonnegative float32 raw window peak, a zero-or-one effective-mute byte, and
  three zero bytes. Payload size is `4 + 8 * channelCount` bytes.
- **Type 14 — `TAP_FIVE_BAND_DYNAMIC_EQ`.** Exactly 24 bytes: a five-band
  count, three zero reserved bytes, and five signed float32 gain values in band
  order.
- **Type 15 — `TAP_VINYL_SIMULATOR`.** Exactly 48 bytes: eight float32 values
  followed by four cumulative little-endian `u32` counters. The float values
  describe left/right contact force in N, left/right mean pressure in Pa,
  tip-velocity RMS in m/s, left/right tracking signal-to-error ratio in dB, and
  contact-centroid jitter in ns. The counters track mistracks, skips, static
  pops, and dust hits.
- **Type 16 — `TAP_FM_RADIO_SIMULATOR`.** Exactly 216 bytes: five float32
  values, one cumulative little-endian `u32` counter, and forty-eight float32
  spectrum magnitudes. The first values report RF input level in dBuV,
  estimated CNR in dB, pilot-lock quality from 0-1, stereo blend from 0-1, and
  multipath echo depth in dB. The counter tracks FM threshold clicks. The
  spectrum uses dBFS on a fixed logarithmic grid from 300 Hz to 60 kHz.
- **Type 17 — `TAP_AM_RADIO_SIMULATOR`.** Format version 2 is exactly 28 bytes.
  Five float32 values at offsets 0, 4, 8, 12, and 16 report carrier level before
  AGC in dB, AGC gain in dB, modulation depth in percent, fading level in dB,
  and stereo blend. Cumulative `u32` counters at offsets 20 and 24 track static
  and clipping events. Legacy version 1 is 24 bytes, omits stereo blend, and
  stores the counters at offsets 16 and 20; the parser accepts it for backward
  compatibility.
- **Type 18 — `TAP_SW_RADIO_SIMULATOR`.** Format version 1 is exactly 24 bytes.
  Four float32 values at offsets 0, 4, 8, and 12 report carrier level before AGC
  in dB, AGC gain in dB, modulation depth in percent, and fading level in dB.
  Cumulative `u32` counters at offsets 16 and 20 track static and clipping
  events. Shortwave reception is mono, so there is no stereo-blend field.

  The layout is the same in every reception mode, but several values are
  mode-dependent:

  - In AM, the pre-AGC IF level includes the carrier. In suppressed-carrier USB
    and LSB, it depends on the programme.
  - In USB and LSB, fading reports the virtual path gain at the suppressed
    carrier, not the attenuation or programme level of the sideband as a whole.
  - In USB and LSB, modulation depth represents transmitter sideband drive.
  - The clipping counter records only AM over-modulation and envelope-detector
    clipping, so it never advances in USB or LSB.

- **Type 19 — `TAP_TUBE_SIMULATOR`.** Format version 1 is exactly 72 bytes:
  eighteen little-endian float32 values, first for the left channel and then
  for the right. Each channel contains stage 1 cathode voltage, stage 2 cathode
  voltage, B+ voltage, stage 1 grid-to-cathode voltage, stage 1 plate-to-cathode
  voltage, stage 1 plate current, stage 2 grid-to-cathode voltage, stage 2
  plate-to-cathode voltage, and stage 2 plate current, in that order.
- **Type 20 — `TAP_PHASE_SELECT_MAP`.** Format version 1 is a 16-byte header
  followed by `pointCount` 12-byte records, for an exact payload size of
  `16 + 12 * pointCount` bytes. The header contains sample rate as float32,
  `pointCount` as `u16` (maximum 512), flags as `u16`, FFT size as `u32`, and
  frame maximum level in dB as float32. Each record contains float32 frequency
  in Hz, signed L/R phase difference in degrees (-180 to +180), and level in dB
  relative to the frame maximum.
- **Type 24 — `TAP_NOTE_SPECTROGRAM`.** Format version 6 is exactly 9,192 bytes:
  a 32-byte header followed by 440 float32 pitch-confidence levels in [0, 1],
  440 float32 volume levels in dB, and 440 float32 revised pitch-confidence
  levels in [0, 1], followed by two revision records. Each record contains a
  `u32` revision age and 440 float32 pitch-confidence levels in [0, 1].
  The payload ends with 88 float32 estimated cent offsets at byte 8840.
  The volume values include a 3 dB/octave
  correction above 100 Hz and use -240 dB for pitches without a measured level.
  The header contains float32 sample rate, observation time, and hop duration;
  `u16` pitch count 440 and first MIDI note 21; and `u32` frame index,
  divisions per semitone 5, non-zero analysis generation, and revision age.
  The revision age at offset 28 is 0 when there is no final revision (the revised
  confidence array is then zero-filled), or 8 when the revised confidences
  refer to the frame eight observations earlier in the same generation.
  The three arrays start at offsets 32, 1792, and 3552. The additional records
  start at offsets 5312 and 7076; their ages are 2 and 4 when available, or 0
  with a zero-filled confidence array when unavailable. Their confidence
  arrays start at offsets 5316 and 7080. Public JavaScript
  and Python decoders expose this as `NoteSpectrogramTelemetryFrame` with
  `kind` `noteSpectrogram`; `levels` and `volumeDb` / `volume_db` are owned
  `Float32Array` or tuple values. Index `i` maps to MIDI
  `firstMidi + (i - 2) / divisionsPerSemitone`, placing five bins at -40, -20,
  0, +20, and +40 cents around each piano-key center.
  `pitchCents` / `pitch_cents` contains the current frame's unrounded estimated
  cent offsets as an owned `Float32Array[88]` or tuple. Index `n` maps to MIDI
  `firstMidi + n + pitchCents[n] / 100`. These offsets are separate from the
  five-bin confidence grid and are not changed by confidence revisions.
  `revisionAge` / `revision_age` exposes the revision age; `revisedLevels` /
  `revised_levels` is an owned confidence array or tuple when the age is 8,
  otherwise null / `None`. Its pitch indexing matches `levels`; the revised
  frame index is `(frameIndex - revisionAge)` modulo 2^32. `revisions` lists
  available updates in age order 2, 4, and 8 (40, 80, and 160 ms), each with
  `age` and owned `levels`; identify each revised frame by subtracting its age
  from `frameIndex` modulo 2^32 within the same generation.

- **Type 25 — `TAP_TV_AUDIO_SIMULATOR`.** Format version 1 is exactly 216 bytes:
  five float32 values, one cumulative little-endian `u32` error counter, and
  forty-eight float32 spectrum magnitudes. The float values report received
  carrier level in dBuV, estimated CNR in dB, scheme health from 0-1, selected
  path blend from 0-1, and multipath depth in dB. The spectrum uses dBFS on a
  fixed logarithmic grid. It represents recovered multiplex audio for analogue
  FM, detected audio for L AM, and selected output audio for NICAM.

- **Type 26 — `TAP_PITCH_METER`.** Format version 1 is exactly 44 bytes. It
  contains float32 sample rate, observation time, hop duration, fundamental
  frequency in Hz, fractional MIDI note, cents offset, confidence, and input
  level in dB; `u32` frame index and non-zero analysis generation; and `u16`
  flags followed by a reserved `u16`. Flag bit 0 marks a voiced observation.
  Unvoiced observations set frequency, MIDI note, cents, and confidence to zero.
  Public JavaScript and Python decoders expose this as
  `PitchMeterTelemetryFrame` with `kind` `pitch`.

- **Type 27 — `TAP_ANALOG_METER`.** Format version 1 is a 4-byte header
  followed by `channelCount` 8-byte records, plus a 24-byte program record in
  Loudness mode, for an exact payload size of `4 + 8 * channelCount` bytes
  (`+ 24` in Loudness). The header contains `u8` mode (0 VU, 1 PPM, 2 RMS,
  3 Sample Peak, 4 True Peak, 5 Loudness, 6 Custom), `u8` channel count (1-16),
  and `u16` flags: bit 0 marks a valid Integrated value and bit 1 a valid LRA, and both
  are zero outside Loudness. Outside Loudness each record holds the float32
  needle level in dB and the float32 maximum in dB since the last accepted
  frame; VU, RMS, and every Custom detector read a sine at its peak level. In
  Loudness each record holds that channel's unweighted, ungated Momentary and
  Short-term loudness in LUFS,
  and the program record holds float32 Momentary, Short-term, Integrated, and
  LRA, the maximum true peak in dBTP, and the Integrated accumulation time in
  seconds. Integrated and LRA read zero while their flag bits are clear. Levels
  are floored at -240 dB, and true peaks above 0 dBFS are not clamped. Public
  JavaScript and Python decoders expose this as `AnalogMeterTelemetryFrame`
  with `kind` `analogMeter`.

- **Type 28 — `TAP_RHYTHM_ANALYZER`.** Format version 5 is exactly 2024 bytes.
  A 32-byte header holds float32 sample rate, `u32` non-zero analysis
  generation, envelope hop in samples, and envelope frame count `E`, float32
  observation time and latency in seconds, `u32` count of events dropped since
  the previous accepted frame, and `u32` current event count. A 32-byte tracker
  record follows: `u32` flags (bit 0 marks the shown-beat gate), `u32` stored
  grid epoch, float32 evidence-derived confidence and stored grid period in
  seconds, `u32` stored anchor envelope frame, float32 fraction of that frame,
  `u32` anchor beat index, and float32 best tempo candidate in BPM. The gate
  is independent of the stored grid: period and anchor fields may remain
  available with the gate closed, but are zero on digital silence or before
  a committed grid exists. 192 float32 tempogram values
  from 0-1 follow, then 16 event slots of 32 bytes, of which the first
  `eventCount` are valid: `u32` envelope frame, float32 fraction, `u32` lock
  epoch, `i32` beat index, float32 beat fraction from 0-1 and period in
  seconds, float32 strength, `u8` band (0 low, 1 mid, 2 high), `u8` event kind,
  and a zero `u16`. Event kinds are 0 committed onset, 1 unlocated onset,
  2 shown forward beat, 3 provisional onset, 4 hidden forward beat, and
  5 committed beat. Kind 5 uses a signed `i32` envelope frame. Onset strength
  is the band detector's hit probability in (0, 1]; beat strength is confidence
  in [0, 1], with band and beat fraction both zero. An onset can be delivered
  provisionally and later with committed coordinates at the same timestamp.
  At offset 1344, `u32` preview count (maximum 12) and float32 preview period
  precede twelve 12-byte preview slots: `i32` envelope frame, float32 fraction
  in [0, 1), and `i32` beat index. The preview replaces the previous path and
  remains revisable independently of the gate; its period is zero when unavailable.
  At offset 1496, `u32` display mode (0 frequency bands, 1 drums), `u32`
  drum-event count (maximum 16), float32 drum analysis latency in seconds
  (70 ms model/peak lookahead plus the resampler and per-instance scheduling delays),
  and a zero `u32` precede sixteen 32-byte drum slots at offset 1512.
  Each slot contains `u32` audio-time tick, float32 tick fraction, `u32`
  beat-grid epoch, `i32` beat index, float32 beat fraction and period in seconds,
  float32 raw class logit, `u8` lane (0 Kick, 1 Snare, 2 Hi-hat, 3 Cymbals, 4 Tom),
  `u8` annotation flag (0 committed, 1 unavailable, 3 provisional), and a zero
  `u16`. Audio time is `(tick + fraction) * 256 / 24000` seconds; beat-grid
  revisions never change that time or the recognized class. Drum display strength
  is sigmoid(logit), independently of beat confidence. The Rhythm Analyzer display
  uses lanes 0–3; Visualizer Drums uses all five lanes. A stream boundary
  finishes the partial input hop and delivers accepted events before resetting;
  if the telemetry ring is full, the boundary remains pending for a retry.
  Public JavaScript and Python decoders expose this as
  `RhythmAnalyzerTelemetryFrame` with `kind` `rhythmAnalyzer`.

- **Type 29 — `TAP_TONAL_BALANCE_EQ`.** Format version 1 is exactly 1564
  bytes, emitted at most 15 times per second. A 24-byte header holds float32
  sample rate, `u16` band count (41) and grid count (128), `u8` state flags
  (bit 0 the last 400 ms block passed the -70 LKFS absolute gate, bit 1 it also
  passed the relative gate, bit 2 a valid integrated loudness, bit 3 a target
  with data), `u8` target index, a zero `u16`, float32 integrated gated
  loudness in LKFS (zero while bit 2 is clear) and make-up gain in dB, and
  `u32` gated-in analysis hop count. Six float32 arrays of 41 values follow
  for ERB-rate bands `f_b = (10^((b+1)/21.4) - 1) * 1000 / 4.37` Hz (26 Hz to
  18.6 kHz): measured level in dB on the Average SPL scale, persistence and
  presence from 0-1, the correction command in dB, and the active target mean
  and standard deviation in dB. 41 `u8` band flags follow (bit 0 stationary,
  bit 1 noise floor, bit 2 has target, bit 3 has level, bit 4 inside Low-High),
  then three zero bytes and 128 float32 values of the applied response,
  including make-up gain, in dB at `20 * 1000^(i/127)` Hz. Public JavaScript
  and Python decoders expose this as `TonalBalanceEQTelemetryFrame` with `kind`
  `tonalBalance`.

- **Type 39 — `TAP_TUNING_METER`.** Format version 1 is exactly 436 bytes and
  is emitted once per analysis hop (about 85 ms). A 36-byte header holds float32
  sample rate, stream time and hop interval in seconds, `u32` frame index and
  nonzero reset generation, float32 estimated A4 in Hz, its offset in cents
  from the Reference A4 parameter folded to within 50 cents, and confidence from 0-1, then `u16` flags (bit 0 marks a valid estimate) and `u16`
  bin count (100). The estimate fields are zero while bit 0 is clear. 100 float32
  values follow: the time-averaged distribution of peak deviations, where bin `i`
  lies `i` cents above the 440 Hz semitone grid, normalized to a maximum of 1.
  Public JavaScript and Python decoders expose this as
  `TuningMeterTelemetryFrame` with `kind` `tuning`.

### Latency and Pipeline Descriptors

`et_instance_latency` reflects staged parameters immediately.
BrickwallLimiter reports:

- At 1x oversampling:
  `max(1, ceil(lookaheadMs * sampleRate / 1000))` samples
- At 2x, 4x, or 8x oversampling: the same lookahead term plus
  `ceil(62 / oversampling)` samples

The routed EffeTune host reports and compensates aggregate pipeline latency.
Serial library bindings report latency without trimming or padding rendered
output, leaving offline placement to the host application.

The Phase-5 pipeline descriptor is validated transactionally. A malformed
descriptor returns `ET_ERR_DESC` and leaves the previous valid descriptor
active. Processing supports the existing channel-slice, section-gate, replace,
and cross-bus additive semantics.

### Shared DSP Primitives

Reusable real-time helpers live under `include/effetune/dsp/`:

- `biquad.h` provides binary64 DF-I and TDF-II coefficients/state plus explicit legacy
  Float32 persistence-point quantization.
- `delay_line.h` provides a prepare-time allocated, multichannel circular delay with
  integer and linearly interpolated reads.
- `smoothing.h` provides one-pole, attack/release envelope, and linear smoothing state.
- `math.h` provides dB/linear conversion, branch-based clamping, and denormal flushing.
- `xorshift_rng.h` provides the reference-compatible xorshift64 13/7/17 sequence and
  53-bit float conversion used by parity-sensitive noise and modulation kernels.

Prefer these helpers when their state and coefficient semantics match the JavaScript
reference. Parity takes precedence when a legacy processor intentionally uses a different
formula or persistence point.

### Adding a Kernel

1. Add `dsp/plugins/<category>/<plugin>/params.json` and `kernel.cpp`.
2. Add one alphabetical `EFFETUNE_PLUGIN` entry to `registry.inc`.
3. Run `npm run gen:dsp` and the parity generator before implementing the kernel.
4. Derive from `PluginKernel`, use `EFFETUNE_PARAMS`, and register with
   `EFFETUNE_REGISTER_KERNEL` using the exact JavaScript constructor name.
5. Allocate persistent state only in `prepare`; `process` must not allocate, lock, throw,
   perform I/O, or depend on a fixed frame count.

The shared native parity runner needs no per-plugin CMake entry. A dedicated complex
`native_test.cpp` is not auto-discovered, so it must also be registered explicitly with
`add_executable` and `add_test` in `dsp/CMakeLists.txt`.

Production kernels are registered in `dsp/registry.inc`; the committed WASM metadata
records that registry and each generated parameter-layout hash. Native unit tests also add
a test-only gain kernel to exercise lifecycle, parameter, routing, and telemetry contracts.

### Native Spectrum Taps (C++ host API)

`effetune/spectrum_tap.h` provides per-effect **Normal / HQ** analysis in **After /
Compare** modes. `SpectrumTap` averages the actual routed channels, aligns Before
to After by the effect's latency, and returns spectra with peaks and timing. Normal
matches the browser overlay's 4096-point Hann FFT and 1/12-octave power smoothing.
HQ reuses the shared two-window analyzer and its logarithmic frequency cells.
After omits input analysis; Off stops capture.

Allocate one tap per observed effect and call `prepare(sampleRate, maxFrames)`
while its audio producer is idle. A serialized control/polling thread calls
`configure(mode, quality)` and `read(droppedBlocks)`. The audio callback calls
`capture` for the matching Before/After pair from `Engine::PipelineObserver`,
using the same exclusive block timeline, channel count and frame count. Capture
only copies into a bounded SPSC queue; FFTs, delay storage and result allocation
belong to `read`. Poll frequently enough to drain the queue. A gap, queue overflow,
configuration change, latency change or explicit `invalidate()` starts fresh
analysis with a new generation. Call `invalidate()` for bypass, topology changes
and audio resets, even when the next block's frame number remains continuous.

`Engine::pipelineTapLatency(instance, result)` supplies the remaining delay from
the observed input/output to final pipeline output, including routing compensation.
Read it on the engine owner or inside its observer. Pass `result.output` as
`capture`'s `tapDelayFrames`, and the observer's effect latency as
`effectLatencyFrames`. The host supplies `firstFrame` on its processing timeline;
it need not use the DAW's seekable musical timeline.

The shared Spectrum Tap timing contract is **version 1**, represented by
`SpectrumTapTiming` in C++ and `SpectrumTapContract` in `plugins/multires-spectrum.js`.
Browser worklet messages carry the same object as `timing`; older PCM messages
remain accepted. All fields use sample frames at the reported `sampleRate`:

| Field | Meaning |
| --- | --- |
| `generation`, `frameIndex` | Monotonic capture lifetime and sequence within it; discard older generations and duplicate frames. |
| `captureEndFrame` | Exclusive analysis capture end on the producer timeline. HQ already removes its 48-frame FIR group delay. |
| `windowAgeFrames` | Distance from capture end to the low-frequency window center: Normal 2048, HQ 8192. HQ's short window ends at the same capture end. |
| `completionFrames` | Analysis work after capture end: Normal 0; HQ 48 plus its hop rounded down to 16 frames. The hop is `max(2048, ceil(sampleRate / 30))`. |
| `tapDelayFrames` | Remaining audio delay from the After tap to final pipeline output, excluding any additional host output delay. |

The matching audible position is
`captureEndFrame - windowAgeFrames + tapDelayFrames + outputDelayFrames`.
Convert that position through the host's audio-output clock for display; polling
time and wall-clock arrival time are not capture timestamps. Normal spectra use
linear FFT bins, HQ spectra use 2048 log-spaced cells from 20 Hz to 40 kHz, and
`validCellCount` excludes cells above Nyquist. Publish `inputSpectrum` in Compare
and `outputSpectrum` in both modes; each contains `current`, `peaks` and
`validCellCount`, accepted by the shared overlay.

**Display synchronization also requires audio delay.** Use
`timing.requiredOutputDelay(existingDelayFrames, deviceDelayFrames, maxFrames,
deliveryBudgetFrames)` (C++) or `SpectrumTapContract.requiredOutputDelay`
(JavaScript) to reserve the deficit between analysis completion and audible output.
The delivery budget covers the host's bounded polling/transport/render interval.
Take the maximum requirement across active taps and apply it through the host's
output delay, preserving normal effect and resampler latency. In a VST host, include
this additional delay in `getLatencySamples()` and notify the host when it changes;
the library does not call host interfaces. Schedule displays against the **applied**
delay, and invalidate pending display frames when the output timeline changes.

Build the native tests, then run
`node tools/verify-spectrum-tap.mjs <path-to-effetune_dsp_spectrum_tap_tests>` to
compare Normal/HQ spectra, capture positions and timing against the browser at
48 and 96 kHz. This API does not add hidden pipeline nodes, alter processed audio
or change the public C ABI.

### Vendored Code

`vendor/pffft/` contains the minimal float PFFFT v1.1.0 source used directly by the
Spectrum Analyzer and Spectrogram kernels. The baseline artifact uses PFFFT's scalar
path; the SIMD artifact compiles PFFFT with WebAssembly SIMD128 enabled. See
`vendor/pffft/LICENSE.txt` and `plugins/dsp/NOTICE.txt`.

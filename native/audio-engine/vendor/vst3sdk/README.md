# VST 3 SDK subset

These files come from the [Steinberg VST 3 SDK](https://github.com/steinbergmedia/vst3sdk) tag `v3.8.1_build_84` (commit `3cdf9ca5d1f5b1b21e0a86832aa4abe55607bd96`). The submodule commits are `base` `fcf9da0bd27a16f7f03773a3a39822f28f5c8477`, `pluginterfaces` `4f547e8e102b47de4a8b8aaf343c73b700786372`, and `public.sdk` `586dc5e6c8012c3e4b01c79389375cbe96bdb1da`. The SDK is distributed under the MIT license in `LICENSE.txt`. VST is a registered trademark of Steinberg Media Technologies GmbH.

The files are byte-for-byte copies of the upstream blobs with their original paths. EffeTune does not modify them; build adjustments live in `native/audio-engine/vst3-host/CMakeLists.txt`.

The subset is the include closure of these sources:

- Hosting: `public.sdk/source/vst/hosting/` (module loading for Windows, Linux, and macOS, `PlugProvider`, `ConnectionProxy`, host classes, parameter changes, event list, `HostProcessData`, and interface support), `public.sdk/source/common/memorystream.cpp`, the `moduleinfo.json` parser, `vstpresetfile.cpp`, and `public.sdk/source/vst/utility/stringconvert.cpp`.
- Plug-in side, used only by the test plug-ins under `vst3-host/tests/`: the module entry points in `public.sdk/source/main/`, `AudioEffect`, `Component`, `EditController`, parameters, buses, and `CPluginView`.
- The `pluginterfaces` and `base` sources these files include, plus the thread checker and string conversion helpers in `public.sdk/source/common/`.

VSTGUI, the documentation, the samples, the tutorials, and the SDK's CMake support are not included. To update, check out the new tag with the `base`, `pluginterfaces`, and `public.sdk` submodules, recompute the include closure of the same sources, copy the blobs (not the checked-out files, whose line endings may differ), and review the changes to these files.

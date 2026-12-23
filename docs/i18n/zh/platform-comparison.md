---
layout: platform-comparison
lang: zh
title: EffeTune 各版本功能对比
description: 比较 EffeTune 各版本及音频引擎支持的功能和效果器。
labels:
  ios: iOS（开发版）
  configurations: 选择要比较的配置
  all: 全部配置
  empty: 请选择至少一种配置，查看可用的功能和效果器。
  features: 功能
  effects: 效果器
  item: 功能
  effect: 效果器
  supported: 支持
  limited: 有条件支持
  unavailable: 不支持
  web: 网页版 / PWA
  extension: 浏览器扩展
  library: DSP 库
  native: 原生
groups:
  playback: 播放与音频输入
  effects: 音频处理
  tools: 测量、文件处理与预设
  network: 网络播放
features:
  local-files: 音乐播放器和本地音乐库
  live-input: 麦克风或线路输入
  desktop-browser: 在内置浏览器中播放网页音频
  tab-capture: 分别处理最多四个浏览器标签页的音频
  url-presets: 按网站切换预设
  system-audio: 采集 Windows 系统音频
  app-audio: 采集 Mac 上单个应用的音频
  dpad: 使用键盘方向键或遥控器方向键操作菜单和控件
  pipeline: 串联多个效果器
  multichannel: 多声道处理与输出
  fir-room-eq: 在 Room EQ 中使用实测响应进行校正
  visualizer: 实时音频可视化（Visualizer）
  vst3: 加载 VST 3 效果器和乐器
  audio-unit: 加载 Audio Unit 效果器和乐器
  resampling-quality: 重采样质量
  exclusive: WASAPI 独占模式输出
  asio: 通过 ASIO 驱动程序输入和输出音频
  acoustic: 使用麦克风测量扬声器
  room-tuning: 房间声学调校
  vibration: 使用手机测量振动
  benchmark-native: 在应用中测试原生 DSP 的性能
  offline: 批量处理音频文件
  presets: 备份和恢复应用预设
  programming: 通过 Python 或 JavaScript 处理音频
  receive: 接收 OpenHome 或 UPnP AV / DLNA 播放请求
  airplay: 接收 AirPlay 音频
  network-output: 将处理后的音频发送到 DLNA 或 Chromecast 扬声器
  share-folders: 在网络上共享音乐文件夹
  subsonic: 播放 Subsonic 服务器上的音乐
notes:
  multichannel: 即使使用立体声设备，也可以在输出通道设置中选择最多 16 个处理通道。设备从通道 1 开始按顺序接收其支持的通道数。网页版及桌面版、iOS 版的「标准」驱动的实际输出通常受浏览器识别的通道数限制。 在 Linux 上，如果确认 PulseAudio 输出设备支持更多通道，「标准」驱动可以通过另一输出路径发送最多 8 个通道。如果浏览器仅支持通过音频元素选择输出设备，则向所选设备发送立体声信号。浏览器扩展仅支持立体声。DSP 库处理宿主应用提供的多通道音频缓冲区，由宿主应用负责输出。
  local-files: 网页版访问文件夹的方式取决于浏览器。再次打开应用时，可能需要重新选择文件夹。在 iOS 上，请在“文件”App 中选择音乐文件夹，授权 EffeTune 访问。
  system-audio: 请为 EffeTune 选择与 Windows 默认输出设备不同的设备，或使用 ASIO 驱动程序。
  app-audio: 在 macOS 15 或更新版本中使用 Core Audio，并选择与音源应用相同的立体声输出设备。
  fir-room-eq: 浏览器扩展可以导入测量结果。使用 DSP 库时，需要提供预先准备好的校正脉冲响应。
  visualizer: 浏览器扩展可实时显示音频图像，但不显示曲目信息和封面。
  audio-unit: 在 iOS 上，请安装提供所需 AUv3 效果器或乐器的 App。每个插件都可使用单声道或立体声。
  vibration: 记录振动需要有运动传感器的手机。手机浏览器的检测下限比 Android 版应用更高。电脑可以播放测试音，并比较导入的测量结果。
  offline: 在 Android 版和 iOS 原生开发版中批量处理文件时，请让应用保持在前台。DSP 库提供了用于批处理的 Python 命令行工具。
  receive: 在 iOS 上，请允许 EffeTune 访问本地网络。要让控制器自动发现设备，需要使用签名时已获组播权限的应用版本。如果控制器支持手动添加，也可以输入设备描述 URL。
  airplay: 发现网络设备需要 Bonjour 或 Avahi。在 iOS 上，可以在系统的音频输出菜单中选择 AirPlay 扬声器来播放声音。iOS 版无法接收 AirPlay 音频。
  network-output: 在 iOS 上，可以同时选择多台 DLNA 扬声器和一台 Cast 设备，也可以用一组 Cast 扬声器代替这台设备。
  share-folders: 在 iOS 上，请在“文件”App 中选择要共享的文件夹。如果没有播放音频，请让 EffeTune 保持在前台，以便继续共享。切换到其他 App 时，iOS 可能会暂停共享。
  subsonic: 网页版和 PWA 直接连接时必须使用 HTTPS，且服务器须允许浏览器跨域访问（CORS）。也可以通过 EffeTune 网关连接。Android 版和 iOS 原生开发版要求使用 HTTPS。
effect_intro: 每一列对应一种引擎配置。在网页版、PWA 或使用「标准」驱动的桌面版中选择 WASM 时，某些效果器无法在 WASM 中运行时可改用 JavaScript。必须使用 WASM 的效果器会被旁路。浏览器扩展需要 WASM 才能处理标签页音频。 iOS 栏显示使用默认的 Core Audio 驱动和原生 DSP 时可用的效果。在 iOS 上使用 Web Audio，请在音频设置中选择「标准」驱动。
effect_notes:
  js-capacity: 这些效果器按照在处理链中的顺序共享 JavaScript 的处理额度。例如，在 48 kHz 立体声下，单个 Chorus 就可能用尽额度，使排在后面的 Phaser 被旁路。
  divider: Channel Divider 和 FIR Crossover 需要 4 至 16 个声道，且声道数必须为偶数。在应用中，请将声道路由设为 All。
  measurement: 使用浏览器扩展时需导入测量结果。使用 DSP 库时需提供预先准备好的校正数据。
  distortion: 要在浏览器扩展中使用 Distortion Correction，请导入兼容的扬声器失真测量结果。
  just-intonation: 处理采样率须为 48 或 96 kHz。在应用中，选择默认的 Stereo 路由（也可用于单声道输出）或一对立体声声道。选择 All 或单个声道时会旁路此效果器。DSP 库可处理单声道或立体声音频。对于多声道音频，请选择一对立体声声道。
  mono-stereo-8-rates: 使用单声道或一对立体声通道，处理采样率设为 44.1、48、88.2、96、176.4、192、352.8 或 384 kHz。
  swing: 将处理采样率设为 44.1、48、88.2、96、176.4 或 192 kHz。
  room-tuning-reverb: 请选择一对立体声通道。浏览器扩展可以播放已保存的混响，但无法生成混响。请恢复同时包含预设及其脉冲响应（IR）的备份。
  speaker-virtualizer: 采样率设为 44.1、48、88.2、96、176.4 或 192 kHz，使用一对立体声通道或在通道数足够时选择环绕声 Layout。浏览器扩展仅支持 2.0。
  bass-extender: 处理采样率可设为 44.1、48、88.2、96、176.4 或 192 kHz。在应用中，选择默认的 Stereo 路由（也支持单声道输出）或一对立体声声道。使用 DSP 库时，请提供一个或两个输入声道。
  soundfont-note: 浏览器扩展无法应用已选定音色库的预设，也不支持常规 SF2/SF3 播放所需的采样流式加载。
  hosted-au: iOS 版可以加载单声道或立体声的 AUv3 效果器和乐器。
---

选择要比较的版本和音频引擎，即可并排查看各自支持的功能。先看播放和音频输入输出等功能，再按类别查看各款效果器。

在 iPhone 或 iPad 上通过 Safari 使用 EffeTune 时，请选择 **Web / PWA**。**iOS（开发版）** 一栏介绍的是[可从源码构建的原生应用](../../../BUILD.md#ios-builds)，适用于 iOS 17、iPadOS 17 及更高版本。

网页版和使用 **标准** 音频驱动的桌面版可以选择 JavaScript 或 WebAssembly（WASM）。桌面版使用原生处理时，Windows 采用 **WASAPI 或 ASIO®**，macOS 采用 **Core Audio**，Linux 采用 **PulseAudio 或 ALSA**。浏览器扩展通过 WASM 处理标签页的立体声音频。Android 版实时播放时使用原生引擎，离线处理时使用 WASM。

**DSP 库**适合希望在自己的应用中加入效果器的开发者。Python 使用原生引擎，JavaScript 使用 WASM。音频设备和用户界面由接入该库的应用提供。

ASIO is a registered trademark of Steinberg Media Technologies GmbH.

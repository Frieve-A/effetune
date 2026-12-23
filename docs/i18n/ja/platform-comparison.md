---
layout: platform-comparison
lang: ja
title: EffeTune 各版の機能比較
description: EffeTune の各版とオーディオエンジンで使える機能やエフェクトを比較できます。
labels:
  ios: iOS（開発版）
  configurations: 比較する構成
  all: すべての構成
  empty: 機能とエフェクトを表示するには、比較する構成を選んでください。
  features: 機能
  effects: エフェクト
  item: 機能
  effect: エフェクト
  supported: 利用可
  limited: 条件付きで利用可
  unavailable: 利用不可
  web: Web / PWA
  extension: ブラウザ拡張版
  library: DSP ライブラリ
  native: ネイティブ
groups:
  playback: 再生と音声入力
  effects: 音声処理
  tools: 測定・ファイル処理・プリセット
  network: ネットワーク再生
features:
  local-files: 音楽プレーヤーとローカルの音楽ライブラリ
  live-input: マイク入力・ライン入力
  desktop-browser: 内蔵ブラウザでのウェブサイトの再生
  tab-capture: 最大4つのブラウザタブの音声を個別に処理
  url-presets: ウェブサイトごとのプリセット切り替え
  system-audio: Windows のシステム音声の取り込み
  app-audio: Mac の特定のアプリの音声を取り込み
  dpad: 矢印キーやリモコンの方向キーでメニューや設定項目を操作
  pipeline: エフェクトをつないで音声を処理
  multichannel: マルチチャンネルの処理と出力
  fir-room-eq: Room EQ で測定結果を使った補正
  visualizer: 再生音の可視化（Visualizer）
  vst3: VST 3 エフェクト・インストゥルメントの読み込み
  audio-unit: Audio Unit エフェクト・インストゥルメントの読み込み
  resampling-quality: リサンプリング品質
  exclusive: WASAPI 排他モードでの出力
  asio: ASIO ドライバーでの入出力
  acoustic: マイクを使ったスピーカーの測定
  room-tuning: ルームチューニング
  vibration: スマートフォンを使った振動の測定
  benchmark-native: アプリでネイティブ DSP の処理性能を測定
  offline: 音声ファイルの一括処理
  presets: アプリのプリセットのバックアップと復元
  programming: Python または JavaScript からの音声処理
  receive: OpenHome・UPnP AV / DLNA での再生要求の受信
  airplay: AirPlay の音声を受信
  network-output: 処理した音声を DLNA・Chromecast スピーカーに送信
  share-folders: ネットワークでの音楽フォルダーの共有
  subsonic: Subsonic サーバーにある音楽の再生
notes:
  multichannel: 出力チャンネル数は、ステレオの機器を使う場合も最大16チャンネルまで設定できます。機器にはチャンネル1から順に、出力可能な数だけ送られます。Web版やデスクトップ版・iOS版の「標準」ドライバーでは、実際の出力は原則としてブラウザが認識するチャンネル数までです。Linuxの「標準」では、より多くのチャンネルを持つPulseAudioの出力機器を確認できる場合に、別の経路で最大8チャンネルを出力できます。ブラウザが音声要素でのみ出力機器の選択に対応している場合、選んだ機器にはステレオ信号を送ります。ブラウザ拡張版はステレオです。DSPライブラリは組み込み先のアプリから受け取ったマルチチャンネル音声を処理し、機器への出力はそのアプリが担当します。
  local-files: Web 版では、フォルダーへのアクセス方法がブラウザによって異なります。次に開いたときにフォルダーを選び直すことがあります。iOS 版では「ファイル」で音楽フォルダを選び、EffeTune にアクセスを許可します。
  system-audio: EffeTune の出力先に Windows の既定の出力とは別のデバイスを選ぶか、ASIO ドライバーを使います。
  app-audio: macOS 15 以降で Core Audio を使い、取り込み元のアプリと同じステレオ出力デバイスを選びます。
  fir-room-eq: ブラウザ拡張版では測定結果をインポートできます。DSP ライブラリでは、あらかじめ用意した補正用インパルス応答を渡します。
  visualizer: ブラウザ拡張版では音声を可視化できます。曲情報とジャケット画像の表示には対応していません。
  audio-unit: iOS 版では、使いたい AUv3 エフェクトや音源を提供するアプリをインストールします。各プラグインで使えるのはモノラルまたはステレオです。
  vibration: 記録にはモーションセンサーを備えたスマートフォンが必要です。スマートフォンのブラウザは Android 版アプリより検出下限が高くなります。PC では試験音の再生と、取り込んだ測定結果の比較ができます。
  offline: Android版とiOSネイティブ開発版では処理中もアプリを前面に表示してください。DSP ライブラリには一括処理用の Python コマンドラインツールがあります。
  receive: iOS 版ではローカルネットワークへのアクセスを許可してください。自動検出にはマルチキャスト通信を許可する署名が必要です。対応するコントローラーでは、機器の記述 URL を手動でも登録できます。
  airplay: ネットワーク上で機器を検出するには Bonjour または Avahi が必要です。iOS 版ではシステムの出力先選択から AirPlay スピーカーへ送信できます。AirPlay の音声は受信できません。
  network-output: iOS 版では、複数の DLNA スピーカーと、Cast 対応機器1台またはスピーカーグループ1組を同時に選べます。
  share-folders: iOS 版では「ファイル」で共有するフォルダを選びます。無音のまま別のアプリに切り替えると共有が中断されることがあるため、共有を続けたいときは EffeTune を前面に表示してください。
  subsonic: Web 版・PWA から直接接続するには、HTTPS を使い、サーバー側でブラウザからのアクセス（CORS）を許可します。EffeTune のゲートウェイ経由でも接続できます。Android版とiOSネイティブ開発版では HTTPS が必要です。
effect_intro: 各列は、そのエンジンを選んだときに使えるエフェクトを示します。Web 版・PWA またはデスクトップ版の「標準」で WASM を選んだ場合、WASM で動作しないエフェクトは、対応していれば JavaScript で処理できます。WASM が必須のエフェクトはバイパスされます。ブラウザ拡張版でタブの音声を処理するには WASM が必要です。iOS 版の列は、初期設定の Core Audio ドライバーでネイティブ DSP を使用した場合の対応を示します。iOS 版で Web Audio を使うには、オーディオ設定でドライバーを「標準」に切り替えます。
effect_notes:
  js-capacity: これらのエフェクトは、JavaScript で使える処理量をパイプラインの先頭から順に分け合います。たとえば 48 kHz のステレオでは、Chorus だけで上限に達し、後ろに置いた Phaser がバイパスされることがあります。
  divider: Channel Divider と FIR Crossover には、4〜16の偶数チャンネルが必要です。アプリではチャンネルの割り当てを All に設定してください。
  measurement: ブラウザ拡張版では測定結果をインポートします。DSP ライブラリでは、あらかじめ用意した補正データを渡します。
  distortion: ブラウザ拡張版で Distortion Correction を使うには、対応するスピーカーの歪み測定結果をインポートします。
  just-intonation: 処理時のサンプリング周波数を 48 kHz または 96 kHz に設定します。アプリでは既定の Stereo（モノラル出力でも使用可）またはステレオペアを選びます。All や単独のチャンネルを指定するとバイパスされます。DSP ライブラリではモノラル、ステレオ、または多チャンネル音声から選んだステレオペアを処理できます。
  mono-stereo-8-rates: 44.1、48、88.2、96、176.4、192、352.8、384 kHz で、モノラルまたはステレオペアを使います。
  swing: 処理時のサンプリング周波数を 44.1、48、88.2、96、176.4、192 kHz のいずれかに設定します。
  room-tuning-reverb: ステレオペアを選びます。ブラウザ拡張版では保存済みの残響を再生できますが、生成はできません。プリセットとインパルス応答（IR）の両方を含むバックアップを復元してください。
  speaker-virtualizer: 44.1、48、88.2、96、176.4、192 kHzでステレオペアを使うか、必要なチャンネル数を確保してサラウンドのLayoutを選びます。ブラウザ拡張版では2.0のみ使用できます。
  bass-extender: 処理時のサンプリング周波数は 44.1、48、88.2、96、176.4、192 kHz に対応します。アプリでは既定の Stereo（モノラル出力でも使用可）またはステレオペアを選びます。DSP ライブラリでは入力を 1 または 2 チャンネルにします。
  soundfont-note: ブラウザ拡張版では、音色バンクを指定したプリセットを適用できません。また、通常の SF2/SF3 再生に必要なサンプルのストリーミングにも対応していません。
  hosted-au: iOS 版では、モノラルまたはステレオの AUv3 エフェクト・音源を読み込めます。
---

比較したい版とオーディオエンジンを選ぶと、使える機能を並べて確認できます。最初の表で再生や入出力などの機能を、続く表で各エフェクトの対応状況をカテゴリー別に確認できます。

iPhone・iPad の Safari で使う場合は **Web / PWA** を選んでください。**iOS（開発版）** は、iOS 17・iPadOS 17 以降を対象に[ソースからビルドするネイティブアプリ](../../../BUILD.md#ios-builds)です。

Web 版と、オーディオドライバーに **標準** を選んだデスクトップ版では、JavaScript と WebAssembly（WASM）を切り替えられます。デスクトップ版のネイティブ処理では、Windows は **WASAPI または ASIO®**、macOS は **Core Audio**、Linux は **PulseAudio または ALSA** を使います。ブラウザ拡張版はタブのステレオ音声を WASM で処理します。Android 版はリアルタイム再生にネイティブ処理、オフライン処理に WASM を使います。

**DSP ライブラリ**は、自分のアプリにエフェクトを組み込みたい開発者向けです。Python ではネイティブエンジン、JavaScript では WASM を使います。音声の入出力や操作画面は組み込み先のアプリが用意します。

ASIO is a registered trademark of Steinberg Media Technologies GmbH.

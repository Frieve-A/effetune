---
layout: platform-comparison
lang: ko
title: EffeTune 버전별 기능 비교
description: EffeTune의 각 버전과 오디오 엔진에서 사용할 수 있는 기능과 개별 이펙트를 비교합니다.
labels:
  ios: iOS (개발판)
  configurations: 비교할 구성
  all: 모든 구성
  empty: 기능과 이펙트를 확인하려면 비교할 구성을 선택하세요.
  features: 기능
  effects: 이펙트
  item: 기능
  effect: 이펙트
  supported: 지원
  limited: 조건부 지원
  unavailable: 미지원
  web: 웹 / PWA
  extension: 브라우저 확장 프로그램
  library: DSP 라이브러리
  native: 네이티브
groups:
  playback: 재생 및 오디오 입력
  effects: 오디오 처리
  tools: 측정, 파일 처리 및 프리셋
  network: 네트워크 재생
features:
  local-files: 음악 플레이어와 로컬 음악 라이브러리
  live-input: 마이크 또는 라인 입력
  desktop-browser: 내장 브라우저에서 웹사이트 오디오 재생
  tab-capture: 브라우저 탭 최대 4개의 오디오를 개별 처리
  url-presets: 웹사이트별 프리셋 전환
  system-audio: Windows 시스템 오디오 캡처
  app-audio: Mac에서 특정 앱의 오디오 캡처
  dpad: 키보드나 리모컨의 방향키로 메뉴와 설정 항목 조작
  pipeline: 여러 이펙트를 연결해 오디오 처리
  multichannel: 다채널 처리 및 출력
  fir-room-eq: Room EQ에서 측정 결과로 응답 보정
  visualizer: 실시간 오디오 시각화(Visualizer)
  vst3: VST 3 이펙트 및 악기 불러오기
  audio-unit: Audio Unit 이펙트 및 악기 불러오기
  resampling-quality: 리샘플링 품질
  exclusive: WASAPI 단독 모드 출력
  asio: ASIO 드라이버를 통한 오디오 입출력
  acoustic: 마이크로 스피커 측정
  room-tuning: 룸 튜닝
  vibration: 휴대전화로 진동 측정
  benchmark-native: 앱에서 네이티브 DSP 성능 측정
  offline: 오디오 파일 일괄 처리
  presets: 앱 프리셋 백업 및 복원
  programming: Python 또는 JavaScript로 오디오 처리
  receive: OpenHome 또는 UPnP AV / DLNA 재생 요청 수신
  airplay: AirPlay 오디오 수신
  network-output: 처리한 오디오를 DLNA 또는 Chromecast 스피커로 전송
  share-folders: 네트워크에서 음악 폴더 공유
  subsonic: Subsonic 서버의 음악 재생
notes:
  multichannel: 출력 채널에서 스테레오 장치를 사용하더라도 최대 16채널을 처리하도록 설정할 수 있습니다. 장치에는 1번부터 번호 순서대로 지원 가능한 채널 수만큼 전달됩니다. 웹 버전 및 데스크톱·iOS의 표준 드라이버에서 실제 출력은 일반적으로 브라우저가 인식하는 채널 수로 제한됩니다. Linux의 표준 드라이버에서는 더 많은 채널을 지원하는 PulseAudio 출력 장치가 확인되면 별도 경로로 최대 8채널을 출력할 수 있습니다. 오디오 요소를 통해서만 출력 장치를 선택할 수 있는 브라우저에서는 선택한 장치로 스테레오 신호를 보냅니다. 확장 프로그램은 스테레오로 작동합니다. DSP 라이브러리는 호스트 앱에서 받은 다채널 버퍼를 처리하고 출력은 해당 앱이 담당합니다.
  local-files: 웹 버전에서 폴더에 접근하는 방식은 브라우저에 따라 다릅니다. 앱을 다시 열 때 폴더를 다시 선택해야 할 수 있습니다. iOS에서는 파일 앱에서 음악 폴더를 선택해 EffeTune에 접근 권한을 주세요.
  system-audio: EffeTune의 출력 장치로 Windows 기본 출력 장치와 다른 장치를 선택하거나 ASIO 드라이버를 사용하세요.
  app-audio: macOS 15 이상에서 Core Audio를 사용하고, 오디오를 가져올 앱과 같은 스테레오 출력 장치를 선택하세요.
  fir-room-eq: 브라우저 확장 프로그램에서는 측정 결과를 가져올 수 있습니다. DSP 라이브러리에서는 미리 준비한 보정용 임펄스 응답을 제공해야 합니다.
  visualizer: 브라우저 확장 프로그램에서는 오디오 시각화를 볼 수 있지만 곡 정보와 앨범 표지는 표시되지 않습니다.
  audio-unit: iOS에서는 사용하려는 AUv3 이펙트나 악기를 제공하는 앱을 설치하세요. 각 플러그인은 모노 또는 스테레오로 사용할 수 있습니다.
  vibration: 기록하려면 동작 센서가 있는 휴대전화가 필요합니다. 휴대전화 브라우저는 Android 앱보다 작은 진동을 감지하기 어렵습니다. 컴퓨터에서는 테스트 신호를 재생하고 가져온 결과를 비교할 수 있습니다.
  offline: Android 앱이나 iOS 개발판에서 파일을 처리하는 동안에는 앱을 화면에 띄워 두세요. DSP 라이브러리는 일괄 처리용 Python 명령줄 도구를 제공합니다.
  receive: iOS에서는 로컬 네트워크 접근을 허용하세요. 컨트롤러가 EffeTune을 자동으로 찾으려면 멀티캐스트 권한으로 서명된 앱이 필요합니다. 수동 등록을 지원하는 컨트롤러에서는 기기 설명 URL을 직접 입력할 수도 있습니다.
  airplay: 네트워크에서 장치를 찾으려면 Bonjour 또는 Avahi가 필요합니다. iOS에서는 시스템의 오디오 출력 선택 메뉴에서 AirPlay 스피커로 소리를 보낼 수 있습니다. iOS 앱은 AirPlay 오디오를 수신할 수 없습니다.
  network-output: iOS에서는 여러 DLNA 스피커와 함께 Cast 기기 한 대 또는 스피커 그룹 하나를 선택할 수 있습니다.
  share-folders: iOS에서는 파일 앱에서 공유할 폴더를 선택하세요. 오디오를 재생하지 않는 동안에도 공유를 계속하려면 EffeTune을 화면에 띄워 두세요. 다른 앱으로 전환하면 iOS가 공유를 일시 중단할 수 있습니다.
  subsonic: 웹 버전이나 PWA에서 직접 연결하려면 HTTPS를 사용하고 서버에서 브라우저의 교차 출처 접근(CORS)을 허용해야 합니다. EffeTune 게이트웨이를 통해서도 연결할 수 있습니다. Android 앱과 iOS 개발판에서는 HTTPS가 필요합니다.
effect_intro: 각 열은 해당 엔진을 선택했을 때 사용할 수 있는 이펙트를 나타냅니다. 웹 버전이나 PWA, 또는 데스크톱의 표준 드라이버에서 WASM을 선택하면, WASM에서 실행할 수 없는 일부 이펙트는 JavaScript로 처리할 수 있습니다. WASM이 필수인 이펙트는 바이패스됩니다. 브라우저 확장 프로그램에서 탭 오디오를 처리하려면 WASM이 필요합니다. iOS 열은 기본 Core Audio 드라이버와 네이티브 DSP에서 사용할 수 있는 이펙트를 보여 줍니다. iOS에서 Web Audio를 사용하려면 오디오 설정에서 표준 드라이버를 선택하세요.
effect_notes:
  js-capacity: 이 이펙트들은 JavaScript에서 사용할 수 있는 처리 용량을 파이프라인 순서대로 나누어 씁니다. 예를 들어 48 kHz 스테레오에서는 Chorus 하나로 용량이 소진되어 뒤에 놓인 Phaser가 바이패스될 수 있습니다.
  divider: Channel Divider와 FIR Crossover에는 4~16개의 짝수 채널이 필요합니다. 앱에서는 채널 라우팅을 All로 설정하세요.
  measurement: 브라우저 확장 프로그램에서는 측정 결과를 가져오세요. DSP 라이브러리에서는 미리 준비한 보정 데이터를 제공하세요.
  distortion: 브라우저 확장 프로그램에서 Distortion Correction을 사용하려면 호환되는 스피커 왜곡 측정 결과를 가져오세요.
  just-intonation: 처리 샘플레이트는 48 kHz 또는 96 kHz로 설정하세요. 앱에서는 기본값인 Stereo(모노 출력에서도 사용 가능) 또는 스테레오 채널 쌍을 선택하세요. All이나 개별 채널을 선택하면 이펙트가 바이패스됩니다. DSP 라이브러리에서는 모노 또는 스테레오 오디오를 사용할 수 있으며, 다채널 오디오에서는 스테레오 채널 쌍을 선택하세요.
  mono-stereo-8-rates: 44.1, 48, 88.2, 96, 176.4, 192, 352.8, 384 kHz에서 모노 또는 스테레오 채널 쌍을 사용하세요.
  swing: 처리 샘플링 주파수를 44.1, 48, 88.2, 96, 176.4, 192 kHz 중 하나로 설정하세요.
  room-tuning-reverb: 스테레오 채널 쌍을 선택하세요. 브라우저 확장 프로그램에서는 저장된 잔향을 재생할 수 있지만 새로 생성할 수는 없습니다. 프리셋과 해당 임펄스 응답(IR)이 모두 포함된 백업을 복원하세요.
  speaker-virtualizer: 44.1, 48, 88.2, 96, 176.4 또는 192 kHz에서 스테레오 채널 쌍을 사용하거나 필요한 채널 수를 확보한 다음 서라운드 Layout을 선택하세요. 브라우저 확장 프로그램에서는 2.0만 지원합니다.
  bass-extender: 처리 샘플레이트는 44.1, 48, 88.2, 96, 176.4, 192 kHz 중 하나로 설정하세요. 앱에서는 기본값인 Stereo(모노 출력에서도 사용 가능) 또는 스테레오 채널 쌍을 선택하세요. DSP 라이브러리에서는 입력 채널을 1개 또는 2개 사용하세요.
  soundfont-note: 브라우저 확장 프로그램에서는 악기 뱅크가 지정된 프리셋을 적용할 수 없으며, 일반적인 SF2/SF3 재생에 필요한 샘플 스트리밍도 지원하지 않습니다.
  hosted-au: iOS 앱에서는 모노 또는 스테레오 AUv3 이펙트와 악기를 불러올 수 있습니다.
---

비교할 버전과 오디오 엔진을 선택하면 지원하는 기능을 나란히 볼 수 있습니다. 먼저 재생과 입출력 등 주요 기능을 살펴보고, 이어지는 표에서 개별 이펙트의 지원 여부를 범주별로 확인하세요.

iPhone이나 iPad에서 Safari로 사용할 때는 **Web / PWA**를 선택하세요. **iOS (개발판)** 열은 [소스에서 직접 빌드하는 네이티브 앱](../../../BUILD.md#ios-builds)의 기능을 보여 줍니다. 이 앱은 iOS 17 또는 iPadOS 17 이상에서 사용할 수 있습니다.

웹 버전과 **표준** 오디오 드라이버를 사용하는 데스크톱 버전에서는 JavaScript와 WebAssembly(WASM) 중 하나를 선택할 수 있습니다. 데스크톱에서 네이티브 처리를 선택하면 Windows는 **WASAPI 또는 ASIO®**, macOS는 **Core Audio**, Linux는 **PulseAudio 또는 ALSA**를 사용합니다. 브라우저 확장 프로그램은 WASM으로 탭의 스테레오 오디오를 처리합니다. Android 버전은 실시간 재생에 네이티브 엔진을, 오프라인 처리에 WASM을 사용합니다.

**DSP 라이브러리**는 자신의 앱에 이펙트를 추가하려는 개발자를 위한 도구입니다. Python에서는 네이티브 엔진을, JavaScript에서는 WASM을 사용합니다. 오디오 장치 연결과 사용자 인터페이스는 라이브러리를 사용하는 앱에서 제공합니다.

ASIO is a registered trademark of Steinberg Media Technologies GmbH.

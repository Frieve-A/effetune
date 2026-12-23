---
layout: platform-comparison
lang: pt
title: Comparação entre as edições do EffeTune
description: Compare os recursos e efeitos disponíveis em cada edição do EffeTune de acordo com o mecanismo de áudio.
labels:
  ios: iOS (em desenvolvimento)
  configurations: Configurações para comparar
  all: Todas as configurações
  empty: Selecione uma configuração para ver os recursos e efeitos disponíveis.
  features: Recursos
  effects: Efeitos
  item: Recurso
  effect: Efeito
  supported: Disponível
  limited: Disponível com condições
  unavailable: Indisponível
  web: Web / PWA
  extension: Extensão do navegador
  library: Biblioteca DSP
  native: Nativo
groups:
  playback: Reprodução e entrada de áudio
  effects: Processamento de áudio
  tools: Medições, arquivos e predefinições
  network: Reprodução em rede
features:
  local-files: Reprodutor e biblioteca de música local
  live-input: Entrada de microfone ou de linha
  desktop-browser: Reproduzir áudio de sites no navegador integrado
  tab-capture: Processar separadamente o áudio de até quatro abas
  url-presets: Trocar de predefinição de acordo com o site
  system-audio: Capturar o áudio do sistema no Windows
  app-audio: Capturar o áudio de um aplicativo no Mac
  dpad: Navegar pelos menus e controles com as setas do teclado ou do controle remoto
  pipeline: Criar cadeias de efeitos
  multichannel: Processamento e saída multicanal
  fir-room-eq: Corrigir o som com o Room EQ a partir de uma medição
  visualizer: Visualizar o áudio em tempo real
  vst3: Usar efeitos e instrumentos VST 3
  audio-unit: Usar efeitos e instrumentos Audio Unit
  resampling-quality: Qualidade da reamostragem
  exclusive: Saída WASAPI em modo exclusivo
  asio: Entrada e saída de áudio com drivers ASIO
  acoustic: Medir a resposta das caixas de som com um microfone
  room-tuning: Ajuste acústico da sala
  vibration: Medir vibrações com um celular
  benchmark-native: Medir o desempenho do DSP nativo no aplicativo
  offline: Processar arquivos de áudio em lote
  presets: Fazer backup e restaurar as predefinições do aplicativo
  programming: Processar áudio com Python ou JavaScript
  receive: Receber música via OpenHome ou UPnP AV / DLNA
  airplay: Receber áudio pelo AirPlay
  network-output: Enviar o áudio processado para caixas de som DLNA ou Chromecast
  share-folders: Compartilhar pastas de música na rede
  subsonic: Reproduzir músicas de um servidor Subsonic
effect_intro: Cada coluna mostra os efeitos disponíveis com o mecanismo escolhido. Ao selecionar WASM na web, no PWA ou com o driver Padrão para desktop, alguns efeitos podem passar para JavaScript quando o WASM não consegue executá-los. Os efeitos que exigem WASM são ignorados. A extensão precisa de WASM para processar o áudio das abas. A coluna do iOS mostra os efeitos disponíveis com o driver Core Audio padrão e o DSP nativo. Para usar Web Audio no iOS, selecione o driver Padrão em Configuração de Áudio.
effect_notes:
  js-capacity: Esses efeitos compartilham a capacidade de processamento do JavaScript, seguindo a ordem da cadeia. Em estéreo a 48 kHz, um único Chorus pode esgotar essa capacidade e fazer com que um Phaser colocado depois seja ignorado.
  divider: O Channel Divider e o FIR Crossover exigem um número par de canais, de 4 a 16. No aplicativo, selecione All no roteamento de canais.
  measurement: Importe a medição na extensão. Se estiver usando a biblioteca DSP, forneça os dados de correção já preparados.
  distortion: Para usar o Distortion Correction na extensão, importe uma medição compatível da distorção da caixa de som.
  just-intonation: Use uma taxa de processamento de 48 ou 96 kHz. No aplicativo, escolha o roteamento padrão Stereo (que também funciona com saída mono) ou um par estéreo. Ao selecionar All ou um canal individual, o efeito é ignorado. Na biblioteca DSP, use áudio mono ou estéreo. Se o áudio tiver mais de dois canais, selecione um par estéreo.
  mono-stereo-8-rates: Use áudio mono ou um par estéreo a 44,1, 48, 88,2, 96, 176,4, 192, 352,8 ou 384 kHz.
  swing: Escolha uma taxa de processamento de 44,1, 48, 88,2, 96, 176,4 ou 192 kHz.
  room-tuning-reverb: Selecione um par estéreo. A extensão pode reproduzir a reverberação salva, mas não pode gerá-la. Restaure um backup que inclua o preset e a resposta ao impulso (IR) correspondente.
  speaker-virtualizer: Use um par estéreo ou selecione uma disposição surround com canais de processamento suficientes a 44,1, 48, 88,2, 96, 176,4 ou 192 kHz. A extensão aceita apenas Layout 2.0.
  bass-extender: Use uma taxa de amostragem de 44,1, 48, 88,2, 96, 176,4 ou 192 kHz no processamento. No aplicativo, escolha o roteamento padrão Stereo (que também funciona com saída mono) ou um par estéreo. Na biblioteca DSP, use um ou dois canais de entrada.
  soundfont-note: A extensão não consegue aplicar um preset que tenha um banco de instrumentos selecionado nem carregar por streaming as amostras necessárias para a reprodução normal de SF2/SF3.
  hosted-au: O aplicativo para iOS aceita efeitos e instrumentos AUv3 em mono ou estéreo.
notes:
  multichannel: É possível selecionar até 16 canais de processamento em Canais de Saída, mesmo com um dispositivo estéreo. O dispositivo recebe os canais que suporta, em ordem a partir do canal 1. Na versão web e com o driver Padrão no desktop ou no iOS, a saída física geralmente segue os canais reconhecidos pelo navegador. No Linux, o driver Padrão pode usar uma saída alternativa de até oito canais quando é confirmado um dispositivo PulseAudio com mais canais. Navegadores que só permitem selecionar a saída por meio de um elemento de áudio enviam um sinal estéreo ao dispositivo escolhido. A extensão funciona em estéreo. A biblioteca DSP processa os buffers multicanal fornecidos pelo aplicativo anfitrião, que cuida da saída de áudio.
  local-files: Na versão web, o acesso às pastas depende do navegador. Talvez seja necessário selecionar a pasta de novo ao reabrir o aplicativo. No iOS, selecione a pasta de músicas no app Arquivos para permitir que o EffeTune a acesse.
  system-audio: No EffeTune, selecione um dispositivo de saída diferente da saída padrão do Windows ou use o driver ASIO.
  app-audio: No macOS 15 ou posterior, use o Core Audio e selecione o mesmo dispositivo de saída estéreo que o aplicativo de origem.
  fir-room-eq: A extensão permite importar uma medição. Para usar a biblioteca DSP, forneça uma resposta ao impulso preparada para a correção.
  visualizer: A extensão exibe a visualização do áudio sem os dados da faixa e a capa do álbum.
  audio-unit: No iOS, instale o aplicativo que oferece o efeito ou instrumento AUv3 desejado. Cada plug-in pode operar em mono ou estéreo.
  vibration: Para registrar a vibração, é preciso ter um celular com sensor de movimento. O navegador do celular é menos sensível que o app para Android. Um computador pode reproduzir os tons de teste e comparar os resultados importados.
  offline: No Android e na versão de iOS em desenvolvimento, mantenha o aplicativo em primeiro plano durante o processamento dos arquivos. A biblioteca DSP inclui uma ferramenta de linha de comando em Python para processamento em lote.
  receive: No iOS, permita o acesso à rede local. Para que o controlador encontre o EffeTune automaticamente, o aplicativo precisa estar assinado com a permissão de multicast. Em um controlador compatível, também é possível inserir manualmente a URL de descrição do dispositivo.
  airplay: A descoberta de dispositivos na rede requer o Bonjour ou o Avahi. No iOS, use o seletor de saída de áudio do sistema para enviar som às caixas de som AirPlay. O aplicativo para iOS não recebe áudio via AirPlay.
  network-output: No iOS, você pode selecionar várias caixas de som DLNA junto com um dispositivo Cast ou um grupo de caixas de som Cast por vez.
  share-folders: No iOS, escolha no app Arquivos as pastas que deseja compartilhar. Se não houver áudio em reprodução, mantenha o EffeTune em primeiro plano. Ao alternar para outro aplicativo, o iOS pode suspender o compartilhamento.
  subsonic: Para se conectar diretamente pela web ou pelo PWA, use HTTPS e configure o servidor para permitir o acesso pelo navegador (CORS). Também é possível usar um gateway do EffeTune. No Android e na versão de iOS em desenvolvimento, é necessário usar HTTPS.
---

Selecione as edições e os mecanismos de áudio que você quer comparar. As primeiras tabelas apresentam os recursos de reprodução, as entradas e saídas de áudio e outras funções. As tabelas seguintes mostram os efeitos por categoria.

No iPhone ou iPad, selecione **Web / PWA** para comparar a versão que você usa no Safari. A coluna **iOS (em desenvolvimento)** descreve o [aplicativo nativo que você pode compilar a partir do código-fonte](../../../BUILD.md#ios-builds) para iOS 17 ou iPadOS 17 e versões posteriores.

Na versão web e no aplicativo de desktop com o driver **Padrão**, é possível escolher entre JavaScript e WebAssembly (WASM). O processamento nativo no desktop usa **WASAPI ou ASIO®** no Windows, **Core Audio** no macOS e **PulseAudio ou ALSA** no Linux. A extensão do navegador usa WASM para processar o áudio estéreo das abas. No Android, a reprodução em tempo real usa o mecanismo nativo, e o processamento offline usa WASM.

A **biblioteca DSP** permite que desenvolvedores integrem efeitos aos seus próprios aplicativos. O Python usa o mecanismo nativo, e o JavaScript usa WASM. O aplicativo que integra a biblioteca gerencia as entradas e saídas de áudio e a interface do usuário.

ASIO is a registered trademark of Steinberg Media Technologies GmbH.

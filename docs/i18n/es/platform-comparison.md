---
layout: platform-comparison
lang: es
title: Comparativa de las ediciones de EffeTune
description: Compara las funciones y los efectos disponibles en cada edición de EffeTune según el motor de audio.
labels:
  ios: iOS (en desarrollo)
  configurations: Configuraciones que quieres comparar
  all: Todas las configuraciones
  empty: Selecciona una configuración para ver sus funciones y efectos.
  features: Funciones
  effects: Efectos
  item: Función
  effect: Efecto
  supported: Disponible
  limited: Disponible con condiciones
  unavailable: No disponible
  web: Web / PWA
  extension: Extensión del navegador
  library: Biblioteca DSP
  native: Nativo
groups:
  playback: Reproducción y entradas de audio
  effects: Procesamiento de audio
  tools: Medición, archivos y preajustes
  network: Reproducción en red
features:
  local-files: Reproductor y biblioteca de música local
  live-input: Entrada de micrófono o de línea
  desktop-browser: Reproducir audio de sitios web en el navegador integrado
  tab-capture: Procesar por separado el audio de hasta cuatro pestañas
  url-presets: Cambiar de preajuste según el sitio web
  system-audio: Capturar el audio del sistema en Windows
  app-audio: Capturar el audio de una aplicación de Mac
  dpad: Navegar por los menús y controles con las flechas del teclado o del mando a distancia
  pipeline: Crear cadenas de efectos
  multichannel: Procesamiento y salida multicanal
  fir-room-eq: Corregir el sonido con Room EQ a partir de una medición
  visualizer: Visualizar el audio en tiempo real
  vst3: Usar efectos e instrumentos VST 3
  audio-unit: Usar efectos e instrumentos Audio Unit
  resampling-quality: Calidad de remuestreo
  exclusive: Salida WASAPI en modo exclusivo
  asio: Entrada y salida de audio con controladores ASIO
  acoustic: Medir los altavoces con un micrófono
  room-tuning: Ajuste acústico de la sala
  vibration: Medir vibraciones con un móvil
  benchmark-native: Medir el rendimiento del DSP nativo en la aplicación
  offline: Procesar archivos de audio por lotes
  presets: Crear y restaurar copias de seguridad de los preajustes
  programming: Procesar audio desde Python o JavaScript
  receive: Recibir música mediante OpenHome o UPnP AV / DLNA
  airplay: Recibir audio por AirPlay
  network-output: Enviar el audio procesado a altavoces DLNA o Chromecast
  share-folders: Compartir carpetas de música en la red
  subsonic: Reproducir música de un servidor Subsonic
effect_intro: Cada columna muestra los efectos disponibles con el motor elegido. Si seleccionas WASM en la web, en la PWA o con el controlador Estándar de escritorio, algunos efectos pueden pasar a JavaScript cuando WASM no puede ejecutarlos. Los efectos que requieren WASM se omiten. La extensión necesita WASM para procesar el audio de las pestañas. La columna de iOS muestra los efectos disponibles con el controlador Core Audio predeterminado y el DSP nativo. Para usar Web Audio en iOS, elige Estándar en Configuración de audio.
effect_notes:
  js-capacity: Estos efectos comparten la capacidad de procesamiento de JavaScript según su orden en la cadena. A 48 kHz en estéreo, un solo Chorus puede agotarla y hacer que se omita un Phaser colocado después.
  divider: Channel Divider y FIR Crossover requieren un número par de canales, entre 4 y 16. En la aplicación, selecciona All en la asignación de canales.
  measurement: Importa la medición en la extensión. Si usas la biblioteca DSP, proporciona los datos de corrección ya preparados.
  distortion: Para usar Distortion Correction en la extensión, importa una medición compatible de la distorsión del altavoz.
  just-intonation: Usa una frecuencia de procesamiento de 48 o 96 kHz. En la aplicación, elige la opción predeterminada Stereo (también funciona con salida mono) o un par estéreo. Si eliges All o un canal individual, se omite el efecto. En la biblioteca DSP, usa audio mono o estéreo, o selecciona un par estéreo si el audio tiene más de dos canales.
  mono-stereo-8-rates: Usa audio mono o un par estéreo a 44,1, 48, 88,2, 96, 176,4, 192, 352,8 o 384 kHz.
  swing: Selecciona una frecuencia de procesamiento de 44,1, 48, 88,2, 96, 176,4 o 192 kHz.
  room-tuning-reverb: Selecciona un par estéreo. La extensión puede reproducir la reverberación guardada, pero no generarla. Restaura una copia de seguridad que incluya el preset y su respuesta al impulso (IR).
  speaker-virtualizer: Usa un par estéreo o una disposición envolvente con suficientes canales de procesamiento a 44,1, 48, 88,2, 96, 176,4 o 192 kHz. La extensión solo admite Layout 2.0.
  bass-extender: Usa una frecuencia de muestreo de 44,1, 48, 88,2, 96, 176,4 o 192 kHz para el procesamiento. En la aplicación, elige la opción predeterminada Stereo (también funciona con salida mono) o un par estéreo. En la biblioteca DSP, usa uno o dos canales de entrada.
  soundfont-note: La extensión no puede aplicar un preset que tenga seleccionado un banco de instrumentos ni cargar por streaming las muestras necesarias para la reproducción habitual de SF2/SF3.
  hosted-au: La aplicación de iOS admite efectos e instrumentos AUv3 en mono o estéreo.
notes:
  multichannel: Puedes configurar hasta 16 canales de procesamiento en Canales de salida, incluso con un dispositivo estéreo. El dispositivo recibe los canales que admite, en orden a partir del canal 1. En la web y con el controlador Estándar de escritorio o iOS, la salida física normalmente se ajusta a los canales que reconoce el navegador. En Linux, el controlador Estándar puede usar una vía de salida alternativa de hasta ocho canales si se confirma un dispositivo PulseAudio con más canales. Los navegadores que solo permiten elegir la salida mediante un elemento de audio envían una señal estéreo al dispositivo seleccionado. La extensión funciona en estéreo. La biblioteca DSP procesa los búferes multicanal de la aplicación anfitriona, que se encarga de la salida.
  local-files: En la aplicación web, el acceso a las carpetas depende del navegador. Puede que tengas que volver a seleccionar tu carpeta cuando abras la aplicación de nuevo. En iOS, selecciona la carpeta de música en Archivos para permitir que EffeTune acceda a ella.
  system-audio: En EffeTune, selecciona un dispositivo de salida distinto del predeterminado de Windows o usa el controlador ASIO.
  app-audio: En macOS 15 o posterior, usa Core Audio y selecciona el mismo dispositivo de salida estéreo que utilice la aplicación de origen.
  fir-room-eq: La extensión permite importar mediciones. Con la biblioteca DSP debes proporcionar una respuesta al impulso preparada para la corrección.
  visualizer: La extensión visualiza el audio sin mostrar información de la pista ni la portada.
  audio-unit: En iOS, instala una aplicación que incluya el efecto o instrumento AUv3 que quieras usar. Cada complemento admite uno o dos canales.
  vibration: Para registrar necesitas un móvil con sensor de movimiento. El navegador del móvil es menos sensible que la app para Android. El ordenador puede reproducir los tonos y comparar los resultados importados.
  offline: En Android y en la versión de iOS en desarrollo, mantén la aplicación en primer plano mientras se procesan los archivos. La biblioteca DSP incluye una herramienta de línea de comandos de Python para procesar archivos por lotes.
  receive: En iOS, permite el acceso a la red local. La detección automática requiere una versión firmada con permiso para usar multidifusión. Si el controlador es compatible, también puedes introducir manualmente la URL de descripción del dispositivo.
  airplay: La detección de dispositivos en la red requiere Bonjour o Avahi. En iOS, selecciona los altavoces AirPlay en el selector de salida del sistema para enviarles audio. La aplicación de iOS no recibe audio por AirPlay.
  network-output: En iOS puedes seleccionar varios altavoces DLNA y, al mismo tiempo, un solo dispositivo Cast o un solo grupo de altavoces.
  share-folders: En iOS, elige en Archivos las carpetas que quieras compartir. Si cambias de aplicación mientras no se reproduce audio, iOS puede interrumpir el acceso a las carpetas compartidas. Para mantenerlo, deja EffeTune en primer plano.
  subsonic: Para conectarte directamente desde la web o la PWA, usa HTTPS y configura el servidor para que permita el acceso desde el navegador (CORS). También puedes conectarte a través de una pasarela de EffeTune. Android y la versión de iOS en desarrollo requieren HTTPS.
---

Selecciona las ediciones y los motores de audio que quieres comparar. Las primeras tablas muestran las funciones de reproducción, las entradas y salidas de audio y otras prestaciones. A continuación puedes consultar los efectos por categoría.

En el iPhone o el iPad, elige **Web / PWA** para usar la aplicación en Safari. La columna **iOS (en desarrollo)** describe la [aplicación nativa que puedes compilar a partir del código fuente](../../../BUILD.md#ios-builds) para dispositivos con iOS 17, iPadOS 17 o versiones posteriores.

En la versión web y en la de escritorio con el controlador **Estándar** puedes elegir entre JavaScript y WebAssembly (WASM). El procesamiento nativo de escritorio usa **WASAPI o ASIO®** en Windows, **Core Audio** en macOS y **PulseAudio o ALSA** en Linux. La extensión procesa con WASM el audio estéreo de las pestañas. Android usa el motor nativo para la reproducción en tiempo real y WASM para el procesamiento sin conexión.

La **biblioteca DSP** está pensada para quienes quieren incorporar efectos a sus propias aplicaciones. Python utiliza el motor nativo y JavaScript utiliza WASM. La aplicación que integra la biblioteca se encarga de la entrada y salida de audio y de la interfaz de usuario.

ASIO is a registered trademark of Steinberg Media Technologies GmbH.

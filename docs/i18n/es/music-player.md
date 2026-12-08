---
title: "Reproductor de música - EffeTune"
description: "Reproduce archivos de música y de vídeo con la cadena de efectos de EffeTune, cambia la velocidad de reproducción, usa el reproductor mini y configura la reproducción sin pausas y ReplayGain."
lang: es
---

# Reproductor de música

Abre un archivo de música en EffeTune para escucharlo con la cadena de efectos actual. Usa los controles del reproductor para pausar, reanudar o ajustar la velocidad de reproducción.

## Abrir archivos de música

- Haz clic en **Abrir archivos de música** (el botón de carpeta de la cabecera) o arrastra archivos de música a la ventana.
- **Aplicación de escritorio:** elige **Archivo > Abrir archivo de música...** o abre un archivo de música con EffeTune desde el sistema operativo.
- **Diseño móvil:** toca **Abrir música**.

Si solo vas a usar el reproductor, ajusta **Dispositivo de entrada:** en **Ninguno (solo reproductor de archivos de música)** en **Configuración de audio** para que EffeTune no use una entrada de audio en directo.

**Versión nativa de iOS en desarrollo.** Inicia la reproducción antes de bloquear la pantalla para usar los controles del sistema. Si una llamada interrumpe la pista, reanúdala desde la pantalla de bloqueo o desde EffeTune.

## Archivos DSD {#dsd-files}

Abre archivos `.dsf` (DSF) o `.dff` (DSDIFF) como cualquier otro archivo de música. Se admiten archivos DFF sin comprimir y comprimidos con DST. EffeTune convierte DSD64, DSD128 y DSD256 de hasta seis canales (5.1) a PCM para reproducirlos con los efectos actuales. El dispositivo de audio recibe PCM, no DSD nativo ni DoP.

El audio DSD multicanal llega a los efectos en el orden de los canales del archivo. Si no coincide con el orden de las salidas de tus altavoces, coloca [**Matrix**](plugins/basics.md#matrix) al principio de la cadena de efectos. Por ejemplo, para reproducir un DSF de cinco canales en una salida 5.1 estándar, conecta las entradas 1 a 3 a las salidas del mismo número, la entrada 4 solo a la salida 5 y la entrada 5 solo a la salida 6. Así, la salida 4 (LFE) queda en silencio.

No se admiten algunas variantes de codificación DST (tramas segmentadas), archivos de más de seis canales, DSD512 ni DSD basado en 48 kHz. Si un archivo no se reproduce, utiliza un DFF sin comprimir o una copia PCM compatible, como FLAC o WAV.

Los archivos DSD de alta frecuencia requieren más capacidad de procesamiento, sobre todo al aumentar la velocidad de reproducción. Si el audio se entrecorta o se detiene, reduce la velocidad.

## Archivos MIDI

Abre archivos `.mid`, `.midi` o `.kar` con el selector de música habitual o arrastrándolos a la ventana. MIDI contiene notas y tiempos, no sonido grabado. Añade [**SoundFont Player**](plugins/others.md#soundfont-player) desde **Others** a Effect Pipeline y elige un instrumento con **SoundFont Library…**. Abrir el archivo no añade un instrumento automáticamente. También puedes incluirlo en Music Library.
Para ver la letra en **Lyrics** de Visualizer, usa la letra integrada en el MIDI o coloca un archivo `.wrd` con el mismo nombre a su lado. En la web, selecciona o arrastra ambos archivos juntos, salvo si la carpeta está accesible desde Music Library. `.wrd` acompaña a la canción, no aparece como otra pista; si no se puede leer, el MIDI sigue sonando.

Para mostrar una carátula con MIDI o MusicXML, coloca `cover.jpg` (preferido) o `folder.jpg` en la misma carpeta. En la web, selecciona o arrastra la imagen junto con el archivo de música, salvo que la carpeta sea accesible desde Music Library.

Usa **Abrir archivos de música** o arrastra y suelta un archivo ZIP, LZH/LHA, tar, gzip o tar comprimido con gzip para reproducir los archivos MIDI, KAR y MusicXML que contiene. Puedes hacerlo con los ajustes de la biblioteca desactivados. Si la selección contiene dos o más archivos reproducibles dentro de los paquetes, elige cuáles quieres abrir. Si ocupan demasiado para abrirlos juntos, selecciona menos archivos. El reproductor usa las letras del archivo `.wrd` correspondiente y la carátula de la carpeta de la pista dentro del paquete.

Si inicias una canción mientras se carga el instrumento seleccionado, la reproducción espera para que puedas oír las primeras notas. Si ya hay otro instrumento disponible o una salida MIDI conectada, la canción empieza de inmediato.

Si falta SoundFont Player o no has seleccionado ningún instrumento, y no hay ningún [dispositivo de salida MIDI externo](#midi-output-device) conectado, el reproductor muestra indicaciones y sigue enviando MIDI a su ritmo, en silencio, sin saltar a la siguiente canción. La canción termina con normalidad. Puedes añadir SoundFont Player o cargar un instrumento durante la reproducción: cuando esté listo, responderá a los eventos MIDI que lleguen a partir de ese momento, con los sonidos y ajustes de control actuales de cada canal. Las notas anteriores no se vuelven a tocar, aunque sigan sostenidas en la canción.

Usa los controles habituales de reproducción, pausa, búsqueda, repetición, orden aleatorio, velocidad, volumen y silencio. La velocidad cambia el ritmo del MIDI sin alterar la altura de las notas. **Mantener el tono** no se puede cambiar durante la reproducción MIDI. Con una colección SF2/SF3, un solo SoundFont Player sigue Bank Select y Program Change de forma independiente en los 16 canales, con el banco de percusión en el canal 10 de forma predeterminada. Usa **MIDI Mixer** para ajustar el **Patch**, el nivel y otros controles de interpretación de cada canal. Los cambios son temporales, siguen los mensajes MIDI posteriores y se restablecen para la siguiente canción. Los instrumentos SFZ mantienen sus propias asignaciones.

Para guardar audio, prepara el instrumento en SoundFont Player y selecciona el MIDI en el procesamiento de archivos sin conexión. Se procesa la canción completa, con el instrumento y los efectos posteriores, a velocidad 1 y ganancia de canción unitaria, y se guarda en WAV o FLAC según los ajustes de salida. Si se alcanza el límite de cola, la aplicación avisa y corta el sonido restante.

Se admiten Standard MIDI File de formato 0 y 1. Convierte los archivos de formato 2 o RMID a un `.mid` estándar de formato 0 o 1 antes de abrirlos.

### Reproducir con un dispositivo MIDI externo {#midi-output-device}

Para reproducir archivos MIDI en un módulo de sonido o sintetizador físico, o en un sintetizador de software mediante un puerto MIDI virtual, selecciónalo en **Dispositivo de salida MIDI**, dentro de **Configuración de audio**. Está debajo de **Dispositivo de entrada MIDI**, y **Actualizar dispositivos MIDI** actualiza ambas listas. El valor predeterminado es **Ninguno**. En la versión web, permite el acceso MIDI cuando el navegador lo solicite, incluidos los mensajes de sistema exclusivo.

Mientras el dispositivo esté conectado, la reproducción de MIDI y MusicXML le envía a su ritmo los mensajes MIDI del archivo, incluidos los de sistema exclusivo, y sigue los cambios de posición, la pausa, la parada y los cambios de velocidad. La letra y demás texto del archivo no se envían. EffeTune funciona entonces como un simple reproductor MIDI y SoundFont Player es opcional; si tiene un instrumento cargado, ambos suenan a la vez. El sonido del dispositivo externo no pasa por los efectos de EffeTune, y el deslizador de volumen y el botón de silencio del reproductor no lo afectan, así que usa el volumen del propio dispositivo. Guardar como audio, descrito arriba, sigue usando solo SoundFont Player.

## Archivos MusicXML {#musicxml-files}

Abre archivos `.musicxml`, `.xml` o `.mxl` comprimidos igual que los MIDI. Para escucharlos, añade **SoundFont Player** y carga un instrumento, o usa un [dispositivo de salida MIDI externo](#midi-output-device). Se usan los controles MIDI descritos arriba, pero no se muestra la partitura. También puedes incluir estos archivos en Music Library.
La letra de MusicXML puede aparecer en **Lyrics** de Visualizer durante la reproducción. Elige **Parte** y **Estrofa** si hay varias, o deja **Automático**.

Se reproducen notas, silencios, acordes, voces, ligaduras, cambios de tempo y repeticiones habituales con finales alternativos. Algunos detalles de la notación, como adornos y notas de adorno, no se reproducen. Si la partitura tiene repeticiones anidadas, símbolos de repetición de compases o notas microtonales, o depende de D.C., D.S., Coda o Fine, o el archivo es una colección opus de varias partituras, expórtala como MIDI estándar desde un programa de partituras y abre ese archivo.

## Controles de reproducción

- Para cambiar el orden de reproducción, expande el reproductor y arrastra la pista hasta la línea que indica dónde quieres colocarla. También puedes hacer clic derecho en la pista (o mantenerla pulsada en una pantalla táctil) y elegir **Subir** o **Bajar** para moverla una posición, o **Mover al principio** o **Mover al final** para colocarla en uno de los extremos de la cola. La pista que estás escuchando sigue sonando.
- Al pausar, reanudar o cerrar el reproductor con **×**, se aplica un breve fundido para evitar chasquidos.
- Haz clic en el botón de velocidad situado junto a **Aleatorio** para elegir uno de los nueve ajustes predefinidos o fijar cualquier velocidad entre `0.25x` y `4x` en pasos de `0.01x`. **Mantener el tono** está activado de forma predeterminada, así que el tono no cambia al variar la velocidad; desactívalo para que el tono suba y baje con la velocidad, como en una cinta o un disco.
  En iOS, con **Core Audio**, los archivos de UPnP o Subsonic se reproducen únicamente a velocidad normal (`1x`), salvo los archivos DSD.
- En la aplicación de escritorio, elige **Ver > Reproductor mini** (`Ctrl/Cmd+Shift+M`) o haz clic en el botón de reproductor mini del reproductor para cambiar a una ventana compacta. Haz clic en el botón de chincheta para mantenerla siempre visible por encima de las demás ventanas.

El reproductor también muestra [música en red](openhome.md) y, en la aplicación de escritorio, AirPlay. Durante AirPlay, los detalles de la pista, la carátula y el tiempo aparecen cuando los envía el emisor; pasa el puntero por el título para ver más información. Controla la reproducción y el volumen en el dispositivo emisor. Cerrar el reproductor con **×**, o usar **Detener**, finaliza esa sesión, pero el receptor sigue habilitado y disponible para otra conexión.

El deslizador de volumen y el botón de silencio permiten ajustar el sonido del reproductor antes de que pase por los efectos. Los cambios realizados a distancia también se reflejan aquí, de modo que puedes comprobar el volumen y desactivar el silencio desde el dispositivo que reproduce la música.

## Continuar donde lo dejaste

Al volver a abrir EffeTune, el reproductor recupera la cola y queda en pausa en la última posición guardada de la pista actual. En las aplicaciones de escritorio y web, la velocidad inicial es de 1x. La posición se guarda aproximadamente cada 10 segundos durante la reproducción, por lo que pueden perderse los últimos cambios antes de salir.

Todas las versiones recuperan las pistas de la biblioteca. La de escritorio también recupera los archivos locales que abriste directamente, y la de Android, los archivos abiertos directamente que aún pueda leer; omite las pistas de Subsonic y los archivos que ya no se pueden abrir, e indica cuántas se han omitido. En la web, es posible que el navegador te pida volver a seleccionar la carpeta de música al pulsar Reproducir. Vuelve a añadir los archivos que abriste directamente en la web y las pistas de red.

Para recuperar las pistas de un archivo comprimido, reprodúcelas desde la biblioteca. Si abriste el archivo comprimido directamente, vuelve a abrirlo.

Para borrar la cola guardada, cierra el reproductor con **×**. Si una función de recepción o de control remoto conserva la cola, desactívala primero y luego cierra el reproductor visible con **×**.

## Reproducción sin pausas

**Reproducción sin pausas**, en **Configuración de audio**, está activada de forma predeterminada y reproduce sin pausa las pistas locales compatibles; su compatibilidad está limitada por el formato del archivo y por el entorno del navegador o de la aplicación. Los formatos no compatibles y algunos entornos móviles usan un modo alternativo seguro que ahorra memoria, por lo que puede quedar una pausa breve. Al desactivarla se da prioridad a un menor uso de memoria y a la estabilidad, a costa de una posible pausa breve; el cambio no interrumpe la pista actual. En las aplicaciones de escritorio y web, la reproducción sin pausas solo funciona a velocidad 1x; si cambias la velocidad durante la reproducción sin pausas, la pista se reanuda desde la misma posición tras una breve interrupción.

En la aplicación de escritorio, si el **Controlador** de **Configuración de audio** es cualquiera distinto de **Estándar**, y en la aplicación de Android, los archivos WAV y FLAC multicanal de hasta seis canales también se reproducen sin pausas. Sus canales llegan a los efectos en el orden del archivo. Si no coincide con el orden de las salidas de tus altavoces, coloca [**Matrix**](plugins/basics.md#matrix) al principio de la cadena de efectos, igual que con el [DSD multicanal](#dsd-files).

## ReplayGain

En **Configuración de audio**, activa **ReplayGain** para reducir las diferencias de volumen entre grabaciones. El reproductor usa las [mediciones de la biblioteca](music-library.md#loudness-analysis) y las etiquetas ReplayGain del archivo, incluidas `R128_TRACK_GAIN` y `R128_ALBUM_GAIN` en Opus. En **Fuente de corrección** eliges cuál tiene prioridad: **Análisis de la biblioteca** (opción predeterminada) o **Etiquetas ReplayGain**. La otra solo se usa si la primera no tiene un valor para la canción. Cambiar la fuente no borra las mediciones. Si no hay ni medición ni etiquetas, se mantiene el volumen original.

- **Desactivado** (valor predeterminado) mantiene el volumen original.
- **Pista**: lleva todas las canciones a un volumen parecido. Es lo adecuado para el modo aleatorio y para listas que mezclan álbumes.
- **Álbum**: ajusta cada álbum como un conjunto y conserva las diferencias de volumen entre sus canciones, como una introducción suave. Es lo adecuado para escuchar álbumes completos de principio a fin.

Si solo hay un valor de pista o de álbum, ambos modos usan ese valor. Cada pista CUE medida tiene su propio valor. Si falta, se usan las etiquetas del archivo de audio al que hace referencia.

Con **Nivel objetivo** en **Manual** (opción predeterminada), el objetivo es −18 LUFS. **Preamplificación de ReplayGain** (de −15 a +15 dB, por defecto 0 dB) permite subirlo o bajarlo. **Automático** muestra el nivel más alto que puede alcanzar el porcentaje de pistas o álbumes medidos indicado en **Cobertura automática (%)** sin superar el **Límite de pico (dB)**. La cobertura inicial es del 95 %. Auméntala para que más pistas alcancen el objetivo, o redúcela para permitir un objetivo más alto. Sin mediciones, el objetivo automático es −18 LUFS.

**Evitar la saturación digital** está activado de forma predeterminada. Reduce la ganancia si el pico verdadero medido o el pico de la etiqueta superaría el límite. Baja el límite desde 0 dB para dejar margen a los efectos que amplifican la señal. El modo automático usa el límite para calcular el objetivo incluso con la protección desactivada. Los cambios se aplican durante la reproducción.

Activa **Analizar antes de reproducir** (no disponible en la aplicación de Android) para que una canción de la biblioteca que aún no se ha medido se mida antes de empezar y nunca suene sin corrección. En el modo **Álbum** también se mide el resto del álbum. Las mediciones se guardan y se reutilizan. La canción no se analiza si **Fuente de corrección** está en **Etiquetas ReplayGain** y sus etiquetas ya tienen un valor. Durante el análisis se muestra el progreso; pulsa **Detener** para cancelar. Si una canción no se puede analizar, no se reproduce. Cuando **Evitar la saturación digital** deja una canción por debajo del objetivo, un mensaje indica cuántos dB le faltan.

El ajuste se aplica al sonido del reproductor antes de entrar en la cadena de efectos; la posición del control de volumen no cambia. ReplayGain no se aplica a la reproducción de MIDI o MusicXML, la música en red, la recepción por AirPlay, la reproducción en reproductores OpenHome o UPnP AV / DLNA ni el procesamiento de archivos sin conexión.
## Vídeo {#video}

El vídeo aparece en la zona de la carátula del reproductor. En el diseño de escritorio, al iniciar un vídeo se expande automáticamente el panel del reproductor. Puedes volver a contraerlo durante la reproducción actual. Mueve el puntero sobre el vídeo o tócalo para mostrar el botón de ampliación; se oculta tras un breve período de inactividad. Selecciona **⛶** para que ocupe toda el área de visualización de la aplicación; mueve el puntero sobre el vídeo o tócalo para mostrar los controles de reproducción en la parte inferior. También puedes añadir un elemento **Video** en Visualizer. Para incluir archivos de vídeo en la Biblioteca musical, consulta la [guía de la Biblioteca musical](music-library.md#availability).

En el diseño móvil, el vídeo ampliado y sus controles giran juntos cuando así el vídeo aprovecha mejor la pantalla. **Girar el vídeo ampliado en móviles**, en **Configuración > Configuración... > Visualización**, está activado de forma predeterminada; desactívalo para que la imagen no gire. Al volver al reproductor pequeño se restaura la vista normal. No se modifican el diseño de escritorio ni los ajustes de orientación del dispositivo.

Fuera de Mini Player, puedes usar estos gestos sobre el vídeo o sus bordes negros:

- **Ratón:** Haz clic para reproducir o pausar. Haz doble clic para ampliar o restaurar el vídeo sin cambiar su estado de reproducción o pausa.
- **Pantalla táctil:** Toca para mostrar los controles. Con el vídeo ampliado, toca dos veces la mitad izquierda para retroceder 10 segundos o la derecha para avanzar 10 segundos. El doble toque en la vista previa pequeña no cambia la posición de reproducción.

Los botones y deslizadores mantienen su funcionamiento habitual.

## Reproducir en otro dispositivo

Usa el selector de dispositivos de la parte superior para elegir **This device**, un reproductor OpenHome o uno UPnP AV / DLNA. La biblioteca y el destino se eligen por separado. Cambiar de reproductor no detiene el anterior ni mueve su cola. Se muestran la pista, la cola, la posición y los controles compatibles, incluidos **Volumen** y **Silenciar** cuando estén disponibles. También se reflejan los cambios de otros controladores.

Se transmite el audio original, sin los efectos del dispositivo de origen. Un destino EffeTune aplica sus propios efectos. El servidor y el reproductor deben poder comunicarse. La cola propia de OpenHome puede continuar al desconectar el controlador; una secuencia gestionada por EffeTune o una conexión a través de un dispositivo EffeTune requiere que ese dispositivo siga encendido.

[música en red y control remoto](openhome.md)

[← Volver al README](README.md)

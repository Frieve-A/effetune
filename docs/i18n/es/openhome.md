---
title: "Música en red y control remoto - EffeTune"
description: "Reproduce música en red con EffeTune, recibe audio OpenHome, UPnP AV / DLNA y AirPlay, envía el audio procesado a altavoces de red, comparte música y controla la reproducción en tu red local."
lang: es
---

# Música en red y control remoto

Las aplicaciones de escritorio y de Android pueden recibir música de otros dispositivos de la red local y procesarla con tus efectos de EffeTune, y también enviar el sonido procesado a altavoces de red. La recepción por OpenHome, UPnP AV / DLNA y AirPlay y la salida de red se configuran por separado y empiezan desactivadas. La recepción por AirPlay solo está disponible en la aplicación de escritorio. Activa solo los métodos que utilices en **Configuración > Configuración... > Red**.

**iPhone y iPad (versión en desarrollo).** Permite el acceso a la red local para usar OpenHome y DLNA. La detección automática requiere una compilación firmada con permiso de multidifusión. También puedes introducir la URL de descripción del dispositivo. Cast permite seleccionar un altavoz o un grupo. Para enviar audio por AirPlay, usa el selector de salida de iOS. La recepción por AirPlay está disponible en la versión de escritorio.

## Recibir música con OpenHome

En las compilaciones de escritorio compatibles (Windows x64, macOS para Intel/Apple silicon y Linux x64) y en la aplicación de Android, EffeTune puede aparecer como reproductor OpenHome para aplicaciones de control en la misma red local. Abre **Configuración > Configuración... > Red**, activa **Permitir controladores OpenHome en esta red** (desactivado de forma predeterminada) y espera hasta que el estado indique que EffeTune está disponible.

**Nombre del dispositivo**, en **Red**, establece el nombre del reproductor de red, el receptor AirPlay y la biblioteca compartida. De forma predeterminada se usa el nombre de este dispositivo. Introduce un nombre personalizado, como `Living Room`, o vacía el campo para volver a usar el nombre del dispositivo. UPnP AV / DLNA aparece como un destino aparte con un sufijo breve; ambos destinos usan el mismo reproductor de EffeTune.

OpenHome no requiere iniciar sesión. Mientras esté activado, otros dispositivos de la red local pueden ver los metadatos de reproducción, editar la cola del reproductor y controlar la reproducción. Si el Firewall de Windows solicita permiso, permite EffeTune solo en **redes privadas**, no en **redes públicas**. Desactiva la opción cuando no necesites el control remoto.

Los controladores pueden añadir flujos de audio HTTP o HTTPS, gestionar la cola de reproducción remota y controlar reproducción, pausa, parada, salto de pista, búsqueda, repetición y modo aleatorio. El audio remoto pasa por el pipeline de efectos activo de EffeTune como de costumbre. El control básico de cola y reproducción por OpenHome se ha verificado con BubbleUPnP en Android; otras aplicaciones OpenHome pueden mostrar los servicios de forma distinta. El destino OpenHome ofrece una fuente OpenHome Playlist y no expone edición de efectos, rutas de archivos locales, volumen maestro, Radio, Songcast ni sincronización multiroom mediante OpenHome. También puedes controlar el volumen del reproductor y silenciarlo. Este volumen es común a la reproducción local y UPnP AV; no cambia el volumen del dispositivo ni los efectos.

La reproducción sin pausas no está garantizada, y los datos técnicos de la pista pueden seguir siendo desconocidos hasta que la fuente los proporcione. Tras una suspensión, una reactivación, una conexión VPN o un cambio de red, el reproductor puede desaparecer brevemente mientras se vuelve a conectar.

## Recibir música con UPnP AV / DLNA

Activa **Permitir reproducción UPnP AV / DLNA en esta red** en **Configuración > Configuración... > Red**. En la aplicación de control, elige el destino UPnP AV / DLNA de EffeTune y una canción de un servidor al que el dispositivo pueda acceder. El permiso de OpenHome es independiente y puede seguir desactivado.

Este destino recibe MP3, FLAC, WAV con PCM y AAC (ADTS o MP4/M4A) por HTTP o HTTPS. También admite Ogg (Vorbis/Opus/FLAC), WebM (Vorbis/Opus) y audio Matroska (PCM/FLAC/MP3/Opus/Vorbis/AAC). Aunque el tipo de archivo sea compatible, el códec que contiene también debe serlo; ALAC no es compatible. EffeTune también recibe archivos MIDI (`.mid`, `.midi`, `.kar`), incluidas las pistas de archivos comprimidos de una biblioteca compartida de EffeTune. Para escuchar MIDI con los efectos de EffeTune, añade **SoundFont Player** y carga un instrumento en el dispositivo receptor, igual que para la reproducción local.

En dispositivos compatibles, EffeTune recibe FLAC y WAV PCM en estéreo hasta 192 kHz y 24 bits. Si la frecuencia de la fuente es distinta, el audio se convierte a la frecuencia de procesamiento.

Los controladores pueden reproducir, pausar, detener, cambiar de pista, desplazarse cuando la fuente lo permita y ajustar el volumen o silenciar el reproductor. Ese volumen también afecta a la música local y OpenHome; no cambia el volumen del dispositivo ni los efectos. Elegir una canción nueva sustituye la cola actual por esa canción. El controlador y EffeTune muestran el mismo estado de reproducción. Cuando el servidor de música los proporciona, las etiquetas y los detalles del audio de origen también están disponibles en **Información de la pista** de Visualizer.

Utiliza una red local de confianza: los controladores habilitados pueden cambiar la reproducción sin iniciar sesión. Permite el acceso a redes privadas si el cortafuegos lo solicita. No se convierte el audio y la compatibilidad depende del controlador y la fuente. Es un receptor de audio; no se garantiza certificación DLNA, reproducción de vídeo ni compatibilidad con todos los formatos DLNA.

## Recibir audio con AirPlay

Activa **Permitir audio AirPlay en esta red** en **Configuración > Configuración... > Red** y elige el **Nombre del dispositivo** en la lista de salidas de audio AirPlay del emisor. El estado indica si el receptor está disponible o está recibiendo audio. Mantén EffeTune abierto y ambos dispositivos en la misma red local de confianza. Cualquier dispositivo que pueda acceder al receptor habilitado puede enviar audio sin iniciar sesión.

AirPlay recibe audio estéreo de un solo emisor a la vez. Inicia y detén la reproducción y ajusta el volumen en el emisor. Los ajustes locales y UPnP AV de volumen y silencio solo se aplican a la reproducción de archivos y URL. Cuando el audio AirPlay está listo, sustituye a la música que estaba sonando. Iniciar música local, OpenHome o UPnP AV termina la recepción AirPlay. Al finalizar AirPlay no se reanuda automáticamente la pista anterior. Cerrar el reproductor de EffeTune con **×**, o usar **Detener**, finaliza la sesión de AirPlay actual; el receptor sigue habilitado y disponible para otra conexión.

Cuando el emisor los proporciona, el reproductor muestra el título, el artista, la carátula y el tiempo de reproducción. Pasa el puntero por el título para consultar más información, como álbum, compositor, género, comentarios, emisor y formato de audio. La información disponible depende de la aplicación emisora y del contenido; el tiempo se actualiza cuando lo comunica el emisor. También puedes mostrarla en [Visualizer](visualizer.md).

**Audio recibido** identifica el códec de AirPlay, como ALAC o AAC-ELD. **PCM del receptor** describe el audio que recibe EffeTune para procesarlo: estéreo de 44.1 kHz y 16 bits. Estos valores no indican la calidad del archivo de música original. Cuando se proporciona, **Volumen del emisor** muestra la posición del control de volumen del dispositivo emisor como un porcentaje de solo lectura; ajústalo en ese dispositivo.

El almacenamiento en búfer de la red y los efectos de EffeTune añaden latencia, por lo que el sonido puede retrasarse respecto al vídeo. No se admiten las funciones de AirPlay 2, la sincronización multiroom, la duplicación de pantalla, el vídeo ni el contenido protegido. La compatibilidad puede variar según el dispositivo y la aplicación emisora.

La detección AirPlay necesita Bonjour en Windows y macOS, o un servicio Avahi / DNS-SD activo en Linux. El instalador estándar de Windows añade el servicio de detección si hace falta; las versiones portátil y de Microsoft Store requieren que ya esté instalado. En Linux, instala el servicio Avahi / DNS-SD de tu distribución y actívalo con sus herramientas habituales de gestión de servicios. Si el receptor no está disponible, comprueba estos requisitos y el permiso del cortafuegos para redes privadas antes de reintentar. El Wi-Fi de invitados, las VPN o el aislamiento de red pueden impedir que los dispositivos se encuentren.

## Enviar audio a altavoces de red

Las aplicaciones de escritorio y de Android pueden reproducir la salida final de tu cadena de efectos, o el sonido en un marcador **Live Audio Send**, en altavoces UPnP AV / DLNA y dispositivos Chromecast al mismo tiempo que en este dispositivo. Abre **Configuración > Configuración... > Red > Salida de red** y activa **Enviar el audio a altavoces de red**. Los altavoces encontrados en la red aparecen en la lista; marca los que quieras usar. Cada fila indica si el altavoz está Buscando, Conectando, Reproduciendo o Sin respuesta, con una breve nota cuando algo requiere tu atención. Son compatibles los renderizadores UPnP AV / DLNA que aceptan un flujo continuo, los altavoces y pantallas Chromecast y los grupos de altavoces Chromecast.

Para DLNA, elige una frecuencia de muestreo y una profundidad de bits que el altavoz admita en streaming FLAC, hasta 192 kHz y 24 bits en estéreo. **Igual que el procesamiento** usa la frecuencia interna si figura en la lista. Si hay cortes, vuelve a los valores predeterminados de 44,1 kHz y 16 bits. Chromecast siempre usa 44,1 kHz y 16 bits. Estos ajustes no afectan a la reproducción local.

Para cambios rápidos, abre **Salida de red** junto a **Player** en la barra de herramientas. Marca los altavoces que quieras escuchar y consulta su estado de conexión en la misma lista. Para escuchar solo en los altavoces de red, desmarca **Este dispositivo**. Vuelve a marcarlo para recuperar el sonido en el dispositivo. Los controles de retardo están en **Configuración... > Red > Salida de red**.

Los altavoces de red empiezan a sonar un poco más tarde que este dispositivo, así que, mientras el envío está activado, EffeTune retrasa el sonido de este dispositivo unos dos segundos, o lo que necesite el dispositivo Chromecast más lento. EffeTune mide cuánto se retrasa cada dispositivo Chromecast y alinea automáticamente con él los demás altavoces y este dispositivo. Usa **Retardo (ms)** para ajustar con precisión cada altavoz y **Este dispositivo** hasta que suenen a la vez. Si los altavoces se desfasan durante una escucha larga, elige **Resincronizar** para volver a medirlos y alinearlos.

Con **Sincronizar elementos visuales con el audio** activado, los gráficos y medidores siguen el tiempo de reproducción común, antes de aplicar el **Retardo (ms)** de cada salida. Esto también funciona cuando **Este dispositivo** está desmarcado.

Elige un grupo de altavoces Chromecast o los altavoces que lo forman, pero no ambos. El grupo mantiene sincronizados a sus propios miembros, y enviar a la vez al grupo y a sus miembros produce ecos. Los altavoces UPnP AV / DLNA que no aparezcan en la lista se pueden añadir con **Añadir un dispositivo de red manualmente**, como se explica más abajo.

Mientras el envío está activado, la **Prueba de doble ciego** silencia los altavoces de red para que la prueba solo se oiga en este dispositivo. La corrección de sincronización visual de los ajustes de audio no se aplica, y los efectos de análisis como Spectrum Analyzer muestran el sonido unos dos segundos antes de que lo oigas en este dispositivo. El Visualizer sigue alineado con el sonido de este dispositivo.

## Elegir una biblioteca y un reproductor

En las versiones de escritorio, Android e iOS (versión nativa en desarrollo), el selector **Library** de Music Library permite elegir **Este dispositivo** o un servidor de música de la red local. Las bibliotecas compartidas de EffeTune ofrecen las categorías habituales, la búsqueda y la ordenación descritas en la [guía de Music Library](music-library.md). Los demás servidores de música muestran las categorías y la estructura de carpetas que publican; la búsqueda y la ordenación solo están disponibles si el servidor las admite.

Usa el selector de dispositivos de la parte superior para elegir **Este dispositivo**, un reproductor OpenHome o uno UPnP AV / DLNA. La biblioteca y el destino se eligen por separado. Cambiar de reproductor no detiene el anterior ni mueve su cola. Se muestran la pista, la cola, la posición y los controles compatibles, incluidos **Volumen** y **Silenciar** cuando estén disponibles. También se reflejan los cambios de otros controladores.

Los reproductores OpenHome conservan su propia cola. Si un reproductor UPnP AV / DLNA no dispone de ella, el dispositivo con EffeTune mantiene el orden elegido y envía la siguiente pista al terminar normalmente la anterior. Mantén encendidos ese dispositivo y la fuente. Cambiar de destino no mueve esta secuencia. Si otro controlador sustituye la música, se desactiva el avance automático; tras una desconexión, vuelve a seleccionar la música. No se garantiza la reproducción sin pausas.

También puedes añadir un [servidor Subsonic / OpenSubsonic](music-library.md#subsonic).

### Reproducción directa y audio en directo

Activa primero la recepción UPnP AV en B. También puedes usar una pista de una biblioteca compartida en ambos ejemplos.

En los equipos de escritorio A y B puedes reproducir el mismo archivo de dos formas sin cambiar **Library**. Cambiar **Player** solo cambia el dispositivo controlado: la cola anterior sigue reproduciéndose.

1. Para reproducir directamente en B, selecciona B en **Player** de A y abre el archivo con **Abrir archivos de música** en A. B procesa desde el inicio de su cadena. Detén B antes de probar el siguiente ejemplo.
2. Para enviar audio desde A, coloca **Live Audio Send** en A y **Live Audio Receive** en B. Elige **Este dispositivo** en **Player** de A y abre el mismo archivo. Activa **Salida de red** en A y marca B. B procesa desde el marcador de recepción; si la ruta no está disponible, procesa desde el inicio. La casilla **Este dispositivo** de A controla la reproducción local independientemente de Player.

La salida de red y sus controles de retardo afectan a A, independientemente de Player. El retardo ayuda a alinear las salidas, con una precisión que depende de los dispositivos y la red. En Web, la selección de archivos reproduce localmente; usa una biblioteca de red para otro Player.

## Compartir carpetas de música

Abre **Configuración > Configuración... > Red**. En **Compartir biblioteca**, selecciona las carpetas, activa **Compartir las carpetas seleccionadas en esta red** y pulsa **Guardar**. Si no aparece ninguna carpeta, añádela primero a Music Library. El uso compartido está desactivado inicialmente y solo publica las carpetas registradas que hayas elegido. Los dispositivos de la misma red pueden explorarlas y reproducirlas sin iniciar sesión. Desactiva el uso compartido o desmarca una carpeta y pulsa **Guardar** para retirar el acceso. Mantén EffeTune abierto en el dispositivo que contiene la música.

Para reproducir archivos locales sueltos sin activar el uso compartido de la biblioteca, elige otro reproductor y usa **Open music files**. EffeTune facilita únicamente los archivos seleccionados a ese reproductor; mantén abierta la aplicación en el equipo de origen.

Se transmite el audio original, sin los efectos del dispositivo de origen. Un destino EffeTune aplica sus propios efectos. El servidor y el reproductor deben poder comunicarse. La cola propia de OpenHome puede continuar al desconectar el controlador; una secuencia gestionada por EffeTune o una conexión a través de un dispositivo EffeTune requiere que ese dispositivo siga encendido.

## Editar los efectos del reproductor (aplicación de escritorio)

Selecciona un reproductor EffeTune y abre **Effect Pipeline**. Antes de conectar por primera vez, activa **Permitir control remoto** en ese reproductor desde **Configuración > Configuración... > Red** o **Configuración > Control remoto...**. Elige **Connect effects** aquí y luego **Permitir** en la solicitud que aparece en el ordenador del reproductor. No necesitas introducir un enlace de emparejamiento. La conexión autorizada se guarda y, al seleccionar ese reproductor más adelante, sus efectos se conectan automáticamente. Detectar un dispositivo o compartir su biblioteca no autoriza la edición de efectos.

El encabezado muestra el reproductor que estás editando. Puedes usar su cadena, bypass, A/B, deshacer/rehacer y presets de cadena guardados según las funciones disponibles. El selector de IR también usa la biblioteca IR de ese reproductor. Guardar o borrar presets de cadena modifica ese destino. Cada efecto ofrece sus presets integrados; los presets de usuario de efectos individuales no están disponibles en remoto. Las operaciones no compatibles no están disponibles. Los reproductores de otros fabricantes pueden reproducir música, pero no usar el editor de efectos de EffeTune.

En la biblioteca de IR Reverb, **Subir archivo…** importa un archivo IR de hasta 64 MiB al reproductor seleccionado, y **Descargar** guarda un IR de un solo archivo en el dispositivo que estás usando. Los pares True Stereo se pueden seleccionar, pero no transferir. Para borrar IR, abre la biblioteca en el propio reproductor. Las transferencias solo se realizan cuando las solicitas; las bibliotecas no se copian automáticamente entre dispositivos.

Si se pierde la conexión, el reproductor sigue seleccionado y la edición se desactiva hasta reconectar. Al reconectar se leen sus ajustes actuales, sin reenviar cambios sin confirmar. Para volver a conectar, elige **Change connection** y luego **Connect effects**. El botón de control remoto sigue gestionando el acceso a este ordenador; los enlaces de emparejamiento, el editor del navegador y las ventanas remotas independientes siguen disponibles.

<a id="pwa"></a>

## Escuchar y controlar desde la PWA

La [PWA de EffeTune](https://effetune.frieve.com/effetune.html) puede reproducir la música compartida por la versión de escritorio, la de Android o la versión nativa de iOS en desarrollo de EffeTune con los efectos de EffeTune en el propio teléfono, o controlar la reproducción y los efectos de EffeTune en dispositivos registrados. A través de un dispositivo registrado también permite usar otros servidores y reproductores accesibles desde él. **Library** y el destino empiezan en **Este dispositivo**. La PWA usa las conexiones que añades; no descubre dispositivos directamente.

1. En el ordenador, abre **Configuración > Control remoto...**; en Android o en la versión de iOS en desarrollo, toca el icono **Remote Control** de la barra de herramientas. Activa **Permitir control remoto** y elige **Copiar enlace**. Para explorar su música, comparte también carpetas mediante **Compartir biblioteca**, como se explica arriba. No es necesario permitir los controladores OpenHome.
2. En el selector de dispositivos de reproducción de la PWA, elige **Add device…**. Pega el enlace copiado en **Pairing link** y pulsa **Connect**. Permite el acceso a la red local cuando se solicite. Puedes usar **Scan QR code** si aparece; de lo contrario, pega el enlace. Abrir el código QR con la cámara habitual del teléfono abre el editor remoto independiente.

Elige el dispositivo registrado en **Library** para usar las mismas nueve vistas de exploración. Mantén **Este dispositivo** como dispositivo de reproducción para escuchar con los efectos de la PWA, o elige un dispositivo registrado y abre **Effect Pipeline** para editar sus efectos. Para reproducir la música del dispositivo A en el B, añade ambos y elige A como biblioteca y B como reproductor. Cambiar la selección no detiene el reproductor anterior ni mueve su cola.

Para usar otros servidores o reproductores a través de un dispositivo registrado, abre en ese dispositivo **Configuración > Configuración... > Red > Dispositivos de red en la PWA**, activa **Permitir explorar otros servidores de música** o **Permitir controlar otros reproductores** y pulsa **Guardar**. Después usa **Actualizar** en la PWA y elige biblioteca y reproductor por separado. Registra solo los dispositivos necesarios para esas conexiones. No hace falta compartir una carpeta local y estos permisos no permiten editar efectos de otros reproductores. Desactiva el permiso y guarda para revocarlo.

Abre de nuevo **Add device…** para gestionar **Saved devices**. Si cambia la dirección o el código de conexión, usa **Update connection** con un enlace nuevo; usa **Remove** para eliminar el registro. **Refresh** actualiza la disponibilidad y los ajustes de uso compartido. Borrar los datos del navegador elimina los dispositivos guardados; si el almacenamiento no está disponible, el registro dura solo la sesión actual. Los dispositivos antiguos pueden ofrecer **Open remote editor** en lugar de reproducción desde la PWA.

Usa un navegador Chromium reciente y permite el acceso a la red local. La compatibilidad varía; consulta la [guía de permisos de red local de Chrome](https://developer.chrome.com/blog/local-network-access) y el [soporte de WebSocket](https://developer.chrome.com/release-notes/147). Los enlaces HTTP no están cifrados: úsalos solo en una red de confianza. Safari/iOS y los navegadores sin soporte de HTTP local necesitan una [configuración HTTPS de confianza](../../remote-v1.md#encrypted-connections), con un certificado que corresponda a la dirección de conexión y que el navegador considere fiable. Las políticas del navegador o del sistema pueden seguir bloqueando el acceso; escanear un código QR no hace que el certificado sea fiable.

La PWA no puede enviar sus archivos locales a otro reproductor: elige una biblioteca de red. Mantén despiertos y conectados la fuente, el reproductor y los dispositivos que intermedian la conexión. Cerrar la PWA no detiene la reproducción en otro dispositivo mientras esas conexiones sigan disponibles. En el teléfono, los formatos dependen del dispositivo y la reproducción puede pausarse en segundo plano. Para conectar directamente a Subsonic, usa **Library > Añadir servidor de música…**; consulta la [guía de Music Library](music-library.md#subsonic).

## HTTPS y dispositivos que no aparecen automáticamente

En la versión de escritorio, la de Android o la versión nativa de iOS en desarrollo, abre **Configuración > Configuración... > Red > Conexión HTTPS**. Usa **Elegir certificado…** y **Elegir clave privada…**, introduce la **Dirección HTTPS**, por ejemplo `https://music.example.com:47300`, y pulsa **Guardar**. Sin puerto explícito se usa el 443; en la aplicación de Android hay que indicar un puerto entre 1024 y 65535. La dirección debe llegar directamente a este dispositivo y coincidir con el certificado; también puede usarse una VPN ya configurada. Actualiza o añade la conexión de la PWA con el nuevo enlace de emparejamiento. **Probar conexión** comprueba la conexión guardada sin reproducir música. Si la controlan variables de entorno, los ajustes son de solo lectura; consulta la [configuración TLS avanzada](../../remote-v1.md#encrypted-connections).

Cada navegador o sistema operativo debe confiar en el certificado. EffeTune no instala autoridades certificadoras ni configura rutas VPN o el reenvío de puertos del router, y tampoco elude las restricciones del navegador. Si no conecta, revisa la dirección, la confianza en el certificado y el permiso de red local. El navegador puede no indicar la causa exacta.

Si un dispositivo UPnP es accesible pero no aparece, usa **Añadir un dispositivo de red manualmente** en los mismos ajustes. Introduce la **URL de descripción del dispositivo** y pulsa **Añadir**. Esto no permite acceder a dispositivos aislados o inaccesibles. Usa **Quitar** para borrar el registro manual.

## Límites de la reproducción en red

Puedes compartir las carpetas de música que elijas desde el escritorio, Android o la versión nativa de iOS en desarrollo. En iOS, permite el acceso a la red local. La detección automática requiere una compilación firmada con permiso de multidifusión. Sin él, introduce la URL de descripción del dispositivo. Los formatos y el desplazamiento dependen del reproductor y de la fuente. EffeTune no convierte el audio de red; un servidor Subsonic puede ofrecer una versión convertida. Las subpistas CUE no pueden enviarse como pistas independientes. No se pueden transmitir archivos MusicXML desde una biblioteca compartida. No se garantizan la reproducción sin pausas ni la sincronización entre habitaciones. Si un dispositivo desaparece, comprueba que esté despierto, accesible y permitido en el cortafuegos de red privada, y actualiza la lista. Compartir se detiene al cerrar la aplicación de origen o suspender su dispositivo. En Android, compartir carpetas y recibir música solo es posible mientras EffeTune está en pantalla o reproduciendo algo; si sales de la aplicación sin reproducir nada, Android puede interrumpir ambas funciones. En iOS, si cambias de aplicación sin que se esté reproduciendo nada, el sistema puede suspender EffeTune. El uso compartido y la recepción pueden detenerse aunque el dispositivo siga activo.

Al enviar audio a altavoces de red, ten en cuenta lo siguiente:

- Los altavoces de distinto tipo, como un altavoz UPnP AV / DLNA y un dispositivo Chromecast, no se alinean automáticamente; ajusta **Retardo (ms)** de oído.
- Los altavoces pueden desfasarse poco a poco durante una escucha larga. Elige **Resincronizar** para volver a alinearlos. Los dispositivos Chromecast siguen sonando mientras EffeTune vuelve a medirlos, y la sincronía cambia una sola vez, cuando termina la medición; los altavoces UPnP AV / DLNA pueden interrumpirse brevemente. Mientras se sincronizan los altavoces, también cuando EffeTune corrige la sincronía automáticamente durante la reproducción, el botón **Salida de red** de la barra de herramientas parpadea y **Configuración... > Red > Salida de red** indica que la sincronización está en curso.
- Los dispositivos Chromecast empiezan a sonar a los pocos segundos de iniciar el envío. EffeTune mide cuánto se retrasa cada dispositivo y retiene este dispositivo y los demás altavoces para igualarlo. Un dispositivo que se retrasa más de seis segundos se reinicia automáticamente.
- Si un dispositivo Chromecast alterna sin parar entre Conectando y Sin respuesta mientras tus otros altavoces suenan, es el propio dispositivo el que rechaza el flujo. En la app Google Home, comprueba que sus filtros de Digital Wellbeing permitan toda la música y reinicia el dispositivo.

[← Volver al README](README.md)

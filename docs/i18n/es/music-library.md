---
title: "Cómo usar la Biblioteca musical - Buscar y reproducir archivos de música locales - EffeTune"
description: "Explica cómo crear una Biblioteca musical en EffeTune, buscar y reproducir música por subcarpetas o metadatos, y gestionar listas de reproducción."
lang: es
---

# Cómo usar la Biblioteca musical

La Biblioteca musical indexa las carpetas de música seleccionadas para que puedas explorar tu colección local por pistas, archivos, álbumes, artistas, géneros, subcarpetas, carpetas, elementos añadidos recientemente o listas de reproducción. La reproducción pasa por el pipeline de efectos actual de EffeTune, igual que durante la reproducción normal de archivos de música.

La Biblioteca musical guarda su catálogo, la caché de carátulas y las listas de reproducción en la aplicación. El escaneo deja intactos tus archivos de audio. La escritura de etiquetas ReplayGain es una operación aparte que requiere confirmación.

## Disponibilidad {#availability}

- **Aplicación de escritorio:** Usa el escáner completo de carpetas y mantiene disponibles las carpetas seleccionadas entre inicios. Las versiones de escritorio también pueden mostrar una pista en su carpeta.
- **Versión nativa de iOS en desarrollo:** elige una carpeta en Archivos para dar acceso. EffeTune la recordará al abrirse de nuevo. Si la mueves o el proveedor retira el permiso, vuelve a seleccionarla.
- **Navegadores Chromium en PC con File System Access:** Pueden conservar el acceso a las carpetas seleccionadas después de recargar, aunque el navegador puede volver a pedir permiso.
- **Navegadores móviles, Safari, Firefox y otros sin File System Access:** Conservan el acceso a los archivos seleccionados solo durante la sesión actual de la página. El catálogo permanece guardado, pero vuelve a seleccionar la carpeta o los archivos después de cada recarga para reconectarlos.

La Biblioteca musical indexa extensiones de audio habituales como MP3, WAV, OGG, FLAC, Opus, M4A y AAC. También puede usar una hoja CUE externa para dividir en pistas individuales un álbum WAV o FLAC situado en la misma carpeta.

La Biblioteca musical también indexa archivos `.dsf` y `.dff`. Vuelve a escanear una carpeta ya añadida para encontrarlos; consulta [Archivos DSD](music-player.md#dsd-files) para conocer los formatos reproducibles.

Para incluir archivos MP4, WebM, M4V, MOV, MKV y 3GP, activa **Incluir formatos de vídeo en la Biblioteca musical** en **Configuración > Configuración... > General** y después añade o vuelve a escanear una carpeta. Esta opción está desactivada de forma predeterminada; cambiarla no modifica de inmediato el catálogo existente. La reproducción efectiva, incluido el códec de audio dentro de un archivo de vídeo, depende del decodificador del navegador o del sistema operativo. Para ver cómo se muestra el vídeo, consulta la [guía del Reproductor de música](music-player.md#video).

Para incluir archivos MIDI/KAR (`.mid`, `.midi`, `.kar`) y MusicXML (`.musicxml`, `.xml`, `.mxl`), activa **Incluir archivos MIDI en la Biblioteca musical** en los mismos ajustes y después añade o vuelve a escanear una carpeta. Esta opción está desactivada de forma predeterminada; cambiarla no modifica de inmediato el catálogo existente. Para escuchar estos archivos, añade SoundFont Player y carga un instrumento, o selecciona un dispositivo externo en **Dispositivo de salida MIDI**; consulta [Archivos MIDI](music-player.md#archivos-midi) y [Archivos MusicXML](music-player.md#musicxml-files).

Con **Incluir archivos MIDI en la Biblioteca musical** activado, activa **Incluir archivos MIDI dentro de archivos comprimidos (ZIP, LZH, etc.)** para incluir archivos MIDI, KAR y MusicXML en formato ZIP, LZH/LHA, tar, gzip o tar comprimido con gzip. La opción está desactivada de forma predeterminada y se aplica al añadir o volver a escanear una carpeta. La biblioteca añade hasta 500 pistas por archivo comprimido y omite los archivos protegidos con contraseña y los paquetes RAR y 7z. Para mostrar la carátula, busca primero en la carpeta de la pista dentro del paquete y después junto al propio paquete.

Estos ajustes solo afectan a la Biblioteca musical. Puedes seguir abriendo los archivos compatibles directamente en el Reproductor de música.

## Abrir la Biblioteca musical

- **Diseño de PC:** Haz clic en el botón **Biblioteca musical** del encabezado.
- **Diseño móvil:** Abre la pestaña **Biblioteca** en la navegación inferior.
- **Aplicación de escritorio:** También puedes usar **Ver > Biblioteca musical** o **Ctrl+L** (**Command+L** en macOS).

Para volver a editar efectos, haz clic en el botón **Effect Pipeline** en el diseño de PC, vuelve a la pestaña **Efectos** en el diseño móvil o usa **Ver > Effect Pipeline** o **Ctrl+E** (**Command+E** en macOS) en la aplicación de escritorio.

Si quieres que la Biblioteca musical sea la primera vista al iniciar, abre **Configuración > Configuración...** y establece **Vista al inicio:** en **Biblioteca musical**. En la lista situada junto a **Biblioteca musical**, elige qué sección aparecerá primero: **Pistas**, **Archivos**, **Álbumes**, **Artistas**, **Géneros**, **Subcarpetas**, **Carpetas** o **Listas de reproducción**.

## Añadir carpetas de música

1. Abre la Biblioteca musical.
2. Selecciona **Añadir carpeta de música**.
3. Elige la carpeta que contiene tu música. En navegadores móviles o con el método alternativo, el selector puede pedirte que elijas los archivos de la carpeta en vez de conceder acceso persistente a la carpeta.
4. Espera a que termine el escaneo. La línea de estado muestra el número de pistas y álbumes, así como el progreso mientras se indexa.

Si intentas añadir una carpeta que ya está dentro de una carpeta existente de la biblioteca, EffeTune te avisa en lugar de indexar contenido duplicado. Si añades una carpeta superior que contiene carpetas ya indexadas, EffeTune puede combinarlas en la nueva carpeta.

## Explorar y buscar

Usa las pestañas de navegación para recorrer tu colección:

- **Pistas:** Todas las pistas indexadas (una tabla ordenable en PC; una lista compacta en móvil).
- **Archivos:** Pistas ordenadas por ruta de archivo para elegir un archivo directamente. Las pistas definidas por una hoja CUE aparecen como entradas individuales.
- **Álbumes:** Álbumes agrupados a partir de los metadatos de las pistas.
- **Artistas:** Artistas y artistas del álbum obtenidos de los metadatos (los valores separados por punto y coma, como `Artist A; Artist B`, se indexan bajo cada artista manteniendo visible el crédito completo).
- **Géneros:** Grupos de género obtenidos de los metadatos.
- **Subcarpetas:** Pistas agrupadas por la subcarpeta superior directa dentro de cada carpeta raíz indexada (por ejemplo, `Artist/Album`).
- **Carpetas:** Carpetas raíz registradas, su estado de escaneo y su jerarquía de carpetas.
- **Añadidas recientemente:** Pistas indexadas recientemente.
- **Listas de reproducción:** Listas de reproducción creadas o importadas dentro de la Biblioteca musical.

En **Carpetas**, abre una raíz registrada para recorrer sus carpetas en **Vista de árbol** o cambia a **Vista plana** para listar de una vez todas las pistas de esa raíz. En **Vista de árbol**, las carpetas con una sola subcarpeta y sin pistas directas se combinan en una sola fila (como `Artist / Album`) para ir directamente a la carpeta del álbum, mientras que la ruta de navegación permite abrir cualquier carpeta intermedia.

Usa **Buscar en la biblioteca** para filtrar la vista actual. Las listas de pistas solo muestran las que coinciden con la búsqueda, y las vistas como **Álbumes** y **Artistas** muestran los elementos que contienen al menos una pista que coincide. Abre un elemento para ver las pistas que coinciden. También puedes buscar una lista de reproducción por su nombre. Si el nombre contiene todos los términos de búsqueda, al abrirla verás todas sus pistas.

En **Carpetas**, si buscas en **Vista de árbol**, verás en una sola lista las pistas de la carpeta actual y sus subcarpetas que coincidan con la búsqueda. La búsqueda se mantiene al cambiar de vista. Borra el texto del campo de búsqueda o pulsa **Esc** para volver a ver la lista completa en la vista actual.

Los términos de tres o más caracteres coinciden en cualquier parte del título, artista, álbum, género, nombre de archivo o ruta; los de uno o dos caracteres coinciden con el inicio de una palabra.

En PC, haz clic en los encabezados de la tabla de pistas (**N.º de pista**, **Título**, **Artista**, **Álbum**, **Género** o **Duración**) o usa la lista **Ordenar** en las demás vistas. En móvil, usa la lista **Ordenar** para cambiar el orden en cualquier vista fuera de las listas de reproducción guardadas.

Cuando un resultado de búsqueda, nivel de carpeta, álbum, artista, género, subcarpeta o lista de reproducción contiene 300 pistas o menos, todas quedan seleccionadas de forma predeterminada para empezar a reproducir de inmediato. Los resultados con 301 pistas o más no se seleccionan automáticamente; usa las casillas de las filas, **Seleccionar todo** o **Deseleccionar todo** para cambiar la selección. En móvil, mantén pulsada cualquier fila de pista para mostrar las casillas y los controles de selección.

Si faltan etiquetas, EffeTune recurre al nombre del archivo y de la carpeta. En **Propiedades de la pista** se muestran la ruta del archivo, el formato, la tasa de muestreo, la profundidad de bits, la tasa de bits, los metadatos y, en las pistas CUE, la ruta de la hoja CUE y el intervalo de la pista.

## Archivos de álbum con CUE

Coloca una hoja `.cue` externa en la misma carpeta que los archivos WAV o FLAC a los que hace referencia y añade o vuelve a escanear la carpeta. Cada entrada `TRACK ... AUDIO` válida aparece como una pista independiente en la Biblioteca musical.

Para la carátula, la Biblioteca musical comprueba primero la imagen incrustada en el audio de origen y, si no existe, busca junto al archivo `.cue` los archivos `cover.jpg`, `cover.png`, `front.jpg`, `front.png` o una imagen que coincida con el nombre del archivo de audio.

También puedes abrir una hoja `.cue` directamente desde el reproductor (**Abrir archivos de música**, **Archivo > Abrir archivo de música...** en escritorio o **Abrir música** en móvil):
- **Aplicación de escritorio:** Selecciona únicamente el archivo `.cue`.
- **Navegador Chromium en PC:** Si la carpeta del álbum ya está registrada en la Biblioteca musical con permiso concedido, selecciona únicamente el archivo `.cue`.
- **Otros navegadores:** Selecciona el archivo `.cue` junto con todos los archivos WAV/FLAC a los que hace referencia, y solo esos, además de una imagen de portada coincidente si quieres usarla.

Si una hoja CUE no es válida o no se pueden asociar sus archivos de audio, EffeTune lo notifica e importa los archivos WAV o FLAC como pistas individuales de archivo completo. Corrige la hoja CUE o los nombres de archivo y vuelve a escanear la carpeta para intentarlo de nuevo.

## Reproducir desde la biblioteca

Selecciona una pista, álbum, artista, género, subcarpeta, carpeta, resultado de búsqueda o lista de reproducción y elige:

- **Reproducir:** Sustituye la cola actual del reproductor e inicia la reproducción.
- **Aleatorio:** Reproduce la selección en orden aleatorio.
- **Reproducir a continuación:** Inserta la selección después de la pista actual.
- **Añadir a la cola:** Añade la selección al final de la cola.
- **Añadir a lista:** Añade la selección a una lista de reproducción de la Biblioteca musical.

En PC, haz doble clic en la fila de una pista para reproducir desde esa pista, o haz clic derecho / abre **Más** para ver las acciones de la pista. En móvil, toca una pista para reproducirla o mantenla pulsada para seleccionar varias pistas.

## Navegar con el teclado o la cruceta (D-pad)

Usa las flechas y la tecla Intro para explorar la Biblioteca musical y controlar la reproducción. La cruceta de un mando que tu dispositivo reconoce como teclado funciona de la misma manera.

| Tecla | Acción |
| --- | --- |
| Flechas | Muévete entre elementos y controles. En la fila de una pista, pulsa la flecha derecha para acceder a sus botones. Pulsa Intro en **Más** para abrir el menú de la pista. |
| Intro (Enter) | Reproduce una pista, abre un elemento o activa un control. Pulsa Intro en el nombre de la pista en el reproductor para abrir su menú. Para cambiar la posición de reproducción o el volumen, pulsa Intro en el control deslizante y ajústalo con las flechas izquierda y derecha. |
| Esc, Atrás (Back) o Retroceso (Backspace) | Cierra un menú o vuelve a la pantalla anterior. Desde una vista de detalles, puedes volver con Atrás o Retroceso sin tener que deshacer antes la selección. |

## Actualizar y reconectar carpetas

Usa **Volver a escanear** después de añadir, eliminar, cambiar de nombre o volver a etiquetar archivos en tus carpetas de música. Al volver a escanear se actualizan las pistas modificadas, se eliminan del catálogo los archivos borrados y se vuelven a enlazar las entradas de listas de reproducción cuando se encuentran archivos coincidentes.

En Android, EffeTune mantiene la pantalla encendida durante el escaneo mientras la aplicación esté en primer plano. El estado muestra cuántos elementos se han revisado y se actualiza a medida que se lee la información de las pistas.

Estado de las carpetas en **Carpetas**:
- **OK:** Lista para explorar y reproducir.
- **Sin escanear:** Añadida, pero aún no indexada.
- **No encontrado:** Ya no se encuentra la ruta de la carpeta.
- **Reconectar:** Se necesita de nuevo permiso del navegador o de la carpeta; haz clic en **Reconectar** y concede acceso a la misma carpeta.

Si no se puede abrir una pista de la biblioteca porque su carpeta no está disponible, vuelve a conectar o a importar la carpeta.

Elegir **Quitar** solo retira la carpeta del catálogo de EffeTune; tus archivos en el disco nunca se borran.

## Análisis de sonoridad {#loudness-analysis}

Pulsa **Analizar sonoridad** en la parte superior de la biblioteca para medir las pistas nuevas o modificadas. Puedes cancelar y volver a iniciar el análisis para continuar. Para usar las mediciones, elige **Pista** o **Álbum** en **Configuración de audio** → **ReplayGain**. En las **Propiedades** de cada pista aparecen la sonoridad global (LUFS), el pico verdadero máximo (dBTP) y el rango de sonoridad (LU). Cuanto mayor sea el rango, mayor será la diferencia entre los pasajes suaves y los fuertes.

EffeTune puede medir MP3, AAC, FLAC, WAV, Vorbis y Opus, así como el audio de vídeos compatibles y las pistas individuales de una hoja CUE. La compatibilidad depende del decodificador. La aplicación para macOS también mide ALAC. Se admite audio mono, estéreo y 5.1. Se excluyen DSD, MIDI, MusicXML y la música en red. Si faltan archivos, vuelve a conectar su carpeta y repite el análisis.

En las versiones de escritorio, Android e iOS (versión nativa en desarrollo), **Escribir etiquetas ReplayGain** guarda las mediciones en archivos FLAC, MP3 y M4A compatibles para que otros reproductores puedan usarlas. En la aplicación de Android, los archivos deben estar en una carpeta en la que EffeTune pueda cambiar el nombre de los archivos y eliminarlos. Al confirmar, se modifican los archivos originales y se sustituyen sus etiquetas ReplayGain. Las etiquetas se escriben para alcanzar el **Objetivo de las etiquetas (LUFS)** de **Configuración de audio** (por defecto −18 LUFS, el estándar de ReplayGain), sea cual sea el nivel objetivo de reproducción. Con otro objetivo y **Evitar la saturación digital** activado, las ganancias escritas mantienen el pico verdadero dentro del **Límite de pico (dB)**. Las pistas CUE se omiten. Mientras no escribas las etiquetas, las mediciones se guardan en la biblioteca. En la versión de iOS en desarrollo, elige en Archivos la carpeta que contiene la música. El proveedor debe permitir crear un archivo temporal y sustituir el original. Si el acceso es de solo lectura, conserva los resultados en la biblioteca. La sustitución de etiquetas en dispositivos iOS sigue pendiente de verificación.

## Listas de reproducción

Las listas de reproducción de la Biblioteca musical se guardan dentro de EffeTune y pueden incluir pistas de cualquier carpeta indexada:

- Crea una lista de reproducción a partir de las pistas seleccionadas en la biblioteca o guarda la cola actual del reproductor como lista de reproducción.
- Usa **Cambiar nombre**, **Duplicar** y **Eliminar** para gestionar las listas de reproducción, y arrastra las pistas (o usa **Subir** / **Bajar**) para reordenarlas.
- Usa **Importar lista** para archivos M3U, M3U8, PLS y XSPF, y **Exportar M3U8** o **Exportar XSPF** dentro de una lista para exportarla.

### Reproducidas recientemente y Favoritos

Dos listas de reproducción automáticas aparecen en la cuadrícula de listas de reproducción una vez utilizadas:

- **Reproducidas recientemente:** Conserva las últimas 100 pistas distintas reproducidas desde la Biblioteca musical, ordenadas de la más reciente a la más antigua.
- **Favoritos:** Reúne las pistas marcadas con la **☆** situada junto a cada pista en PC o con **Añadir a Favoritos** en el menú **Más** de la pista (en PC también se abre con clic derecho). Haz clic en el botón de reproducción de la tarjeta **Favoritos** para iniciarla al instante.

Sus nombres siguen el idioma actual de la interfaz y no se pueden cambiar, aunque puedes duplicarlas, exportarlas o eliminarlas como cualquier otra lista de reproducción.

### Importar y exportar listas de reproducción

Los escaneos de carpetas importan automáticamente los archivos de listas de reproducción compatibles que se encuentran dentro de tus carpetas de música y los actualizan al volver a escanear cuando el archivo cambia en el disco; esta actualización sustituye los cambios que hayas hecho en esa lista dentro de EffeTune. Las entradas sin coincidencia se conservan como elementos no resueltos para enlazarse automáticamente cuando se añada o reconecte la carpeta correspondiente.

Al exportar una lista de reproducción, activa **Rutas relativas** si quieres mover el archivo M3U8 o XSPF exportado junto con tu carpeta de música. Al exportar en M3U8 o XSPF se omiten las pistas CUE y las pistas dentro de archivos comprimidos. EffeTune indica cuántas pistas se han omitido.

## Seguridad y almacenamiento

- La Biblioteca musical lee archivos de audio y metadatos sin modificar tus archivos en el disco.
- Borrar los datos del sitio en el navegador elimina el catálogo y las listas de reproducción de la aplicación web; exporta las listas importantes para conservarlas.
- Las colecciones grandes se cargan progresivamente a medida que te desplazas. Usa la Biblioteca musical en una sola ventana de EffeTune a la vez.

## Música en tu red

Usa **Library** para explorar este dispositivo o un servidor detectado, y el selector de dispositivos de la parte superior de la ventana para elegir dónde sonará la música. Cambiar de biblioteca solo cambia la exploración y la búsqueda. Añadir carpetas, volver a escanear y otras tareas locales están disponibles con **Este dispositivo** seleccionado.

Al explorar la biblioteca de otro EffeTune, puedes usar **Tracks**, **Albums**, **Artists**, **Genres**, **Subfolders**, **Files**, **Folders**, **Recently Added** y **Playlists** igual que en tu dispositivo. Busca en la biblioteca seleccionada, ordena sus listas y abre un álbum, artista o género para ver sus pistas. En **Folders**, usa **Tree** para recorrer la estructura de carpetas o **Flat** para listar todas las pistas de la carpeta seleccionada. Solo aparece la música compartida. Puedes explorar y reproducir las listas remotas; para editarlas, usa el dispositivo de origen.

Los demás servidores de música muestran las categorías y la estructura de carpetas que publican; la búsqueda y la ordenación solo están disponibles si el servidor las admite.

<a id="subsonic"></a>

Si usas este iPhone o iPad para reproducir música de un servidor que solo envía pistas completas, la reproducción comienza una vez descargada la pista.

### Servidores Subsonic / OpenSubsonic

En la versión de escritorio, la de Android o la versión nativa de iOS en desarrollo, abre **Configuración > Configuración... > Red > Subsonic / OpenSubsonic**. Introduce **Nombre**, **URL del servidor**, **Usuario** y **Contraseña**, y pulsa **Añadir**. En Android y en la versión nativa de iOS en desarrollo, la URL del servidor debe empezar por `https://`. Selecciona el servidor en **Library** para explorar álbumes, pistas y listas del servidor, buscar y reproducir o añadir música a la cola del destino elegido. Se conservan el orden y las pistas repetidas; edita las listas en el servidor. **Probar conexión** comprueba la conexión guardada y **Quitar** la desconecta.

En la PWA, elige **Library > Añadir servidor de música…** para conectar directamente por HTTPS. El servidor debe permitir el acceso del navegador (CORS); la conexión y el inicio de sesión solo se mantienen durante la sesión actual. Para reproducir en otro dispositivo, o si el navegador no puede conectar directamente, añade el servidor en una aplicación de EffeTune registrada (escritorio, Android o iOS nativo en desarrollo) y permite allí explorar otros servidores. Elige la biblioteca ofrecida a través de ese dispositivo; consulta la [configuración de la PWA](openhome.md#pwa).

Se prefiere el audio original. Si el destino lo necesita, puede usarse una conversión ofrecida por el servidor, cuyo formato y calidad pueden diferir del archivo guardado. EffeTune no añade códecs ni convierte el audio. Los formatos y el desplazamiento dependen del servidor y el reproductor.

Para reproducir pistas de Music Library en otro reproductor, primero comparte su carpeta en **Configuración > Configuración... > Red > Compartir biblioteca**. Los formatos y efectos disponibles dependen del destino; las pistas parciales CUE no están disponibles como pistas de red independientes. Consulta [música en red y control remoto](openhome.md) para configurar la conexión, emparejar los efectos y resolver problemas de acceso.

Para reproducir archivos locales sueltos sin activar el uso compartido de la biblioteca, elige otro reproductor y usa **Open music files**. EffeTune facilita únicamente los archivos seleccionados a ese reproductor; mantén abierta la aplicación en el dispositivo de origen.

## Música compartida en la PWA

En la PWA puedes explorar la biblioteca que comparte una aplicación registrada de EffeTune para escritorio, Android o iOS (versión nativa en desarrollo) y los demás servidores de música a los que esa aplicación permite acceder, y reproducir la música con los efectos de este dispositivo o en un reproductor de red autorizado. Los archivos locales de la PWA no se pueden enviar a otro reproductor. Consulta [configuración y reproducción desde la PWA](openhome.md#pwa) para añadir dispositivos y conocer los permisos del navegador y los requisitos de conexión.

[← Volver al README](README.md)

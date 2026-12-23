---
title: "Plugins VST 3 - EffeTune"
description: "Usa los efectos e instrumentos VST 3 instalados en la cadena de efectos de la aplicación de escritorio de EffeTune con un controlador de audio nativo."
lang: es
---

# Plugins VST® 3

La aplicación de escritorio de EffeTune puede usar los efectos e instrumentos VST 3 instalados en tu equipo dentro de la cadena de efectos, junto con los efectos propios de EffeTune. Si un plugin falla o deja de responder, la reproducción de música y los demás efectos siguen funcionando.

En macOS, consulta [Plugins Audio Unit](au.md) para usar efectos e instrumentos de este formato.

## Requisitos

- La aplicación de escritorio en Windows, macOS o Linux, incluida la edición de Microsoft Store. Los plugins VST 3 no están disponibles en la aplicación web ni en la aplicación para Android.
- Un controlador de audio nativo. Abre **Configuración > Configuración de audio** y elige en **Controlador** una opción distinta de **Estándar**, como **WASAPI**, **ASIO®**, **Core Audio** o **PulseAudio**. Con **Estándar**, los nodos VST 3 permanecen en la cadena, pero no procesan audio.
- Un plugin compilado para tu sistema operativo y tu procesador. Los plugins VST 2 no son compatibles.

Un plugin VST 3 es un programa creado por su propio desarrollador. Instala solo plugins de fuentes de confianza.

## Encontrar tus plugins

Al iniciar la aplicación de escritorio, EffeTune busca plugins en segundo plano. Revisa las carpetas VST 3 estándar y las carpetas que hayas añadido:

| Sistema | Carpetas estándar |
|---|---|
| Windows | `C:\Program Files\Common Files\VST3` y `%LOCALAPPDATA%\Programs\Common\VST3` |
| macOS | `/Library/Audio/Plug-Ins/VST3` y `~/Library/Audio/Plug-Ins/VST3` |
| Linux | `~/.vst3`, `/usr/lib/vst3` y `/usr/local/lib/vst3` |

Abre **Configuración > Plugins VST 3...** (macOS: **Configuración > Plugins VST 3 / Audio Unit...**) para gestionar la búsqueda:

- **Carpetas estándar** muestra las carpetas anteriores.
- En **Carpetas añadidas**, elige **Añadir** para buscar en otra carpeta o **Quitar** para dejar de buscar en ella.
- **Volver a escanear** busca de nuevo plugins nuevos, modificados o eliminados. Mientras se ejecuta, se muestra **Escaneando plugins...**. Los escaneos posteriores solo leen los plugins que cambiaron, así que suelen ser rápidos.
- **Plugins con errores** muestra los plugins que no se pudieron cargar. EffeTune no vuelve a intentarlo hasta que el archivo cambie o elijas **Reintentar**. Actualiza el plugin o comprueba que corresponde a tu sistema y luego elige **Reintentar**.

## Añadir un plugin

Los plugins encontrados aparecen en la lista de efectos, agrupados según la clasificación que declara cada plugin y ordenados por nombre. Los efectos están en categorías como **VST 3: EQ** o **VST 3: Dynamics**, y los instrumentos en categorías como **VST 3 Instruments: Synth**. Los plugins que no declaran clasificación están en **Other**. Estas categorías aparecen después de Spatial y antes de Others, primero los efectos y luego los instrumentos, y una categoría sin plugins no se muestra. La búsqueda de efectos los encuentra por su nombre. Añade uno a la cadena como cualquier otro efecto; el nodo recibe el nombre del plugin.

Abre el nodo para ver sus controles:

- **Editor** abre la ventana propia del plugin. Ajusta el plugin ahí; EffeTune no muestra una lista de parámetros aparte. **Editor** está disponible cuando el plugin termina de cargarse. En Linux, las ventanas de los plugins necesitan una pantalla X11 (XWayland en una sesión Wayland); sin ella, **Editor** no está disponible.
- **Program** aparece cuando el plugin ofrece su propia lista de programas. Elige uno para cambiar el sonido del plugin.
- **Import** y **Export** leen y escriben archivos `.vstpreset` (consulta más abajo).
- **Retry** solo aparece cuando volver a cargar el plugin puede servir de algo.
- La línea inferior muestra el estado del plugin y su latencia en muestras y milisegundos, seguida de **active** mientras procesa audio o de **bypass** cuando no lo hace.

El botón ON, el cambio de orden, el enrutamiento y la eliminación funcionan igual que con los efectos propios de EffeTune. Cuando un plugin informa de latencia, EffeTune retrasa las demás rutas en la misma medida para que las ramas y los buses sigan alineados.

### Instrumentos

Un instrumento VST 3 suena con la reproducción de archivos MIDI de Music Player y con la entrada MIDI en tiempo real, igual que SoundFont Player. Para tocar con un teclado MIDI, elige un **Dispositivo de entrada MIDI** en **Configuración de audio**. El audio de entrada pasa sin cambios y el sonido del instrumento se suma en esta posición. **Canal MIDI** activa o desactiva cada uno de los 16 canales MIDI (todos activados de forma predeterminada); **All** los activa o desactiva todos a la vez. El volumen y el silencio de Music Player también afectan al instrumento.

### Canales

Usa el botón de enrutamiento para elegir los canales que procesa el plugin. Según lo que admita, un plugin puede manejar mono, estéreo o hasta 16 canales. Los canales envolventes siguen el orden habitual de EffeTune, por ejemplo L, R, C, LFE, Ls, Rs en 5.1.

Si el plugin no acepta los canales seleccionados, el sonido pasa sin cambios y el nodo muestra **Este plugin no admite los canales seleccionados. Elige otra configuración de canales.** Elige otra configuración con el botón de enrutamiento, por ejemplo estéreo.

## Preajustes, guardado y uso compartido

Los ajustes del plugin, incluidos los cambios hechos en su **Editor**, se guardan con el nodo. Se incluyen al guardar la cadena, en **Preajustes de cadena de efectos**, **Preajustes de efecto**, al deshacer y en los enlaces compartidos, igual que con los efectos propios de EffeTune. Cada cambio hecho en la ventana del plugin, o cada selección de **Program**, se puede deshacer como un solo paso. Los **Preajustes de efecto** guardados para un plugin solo se ofrecen para ese plugin. **Restablecer los ajustes del efecto**, en la cabecera del nodo, devuelve el plugin a sus ajustes predeterminados.

Los archivos `.vstpreset` son el formato de preajuste común de los plugins VST 3. Usa **Import** para cargar uno, por ejemplo un archivo creado en otra aplicación, y **Export** para guardar los ajustes actuales y usarlos en otro lugar. Un archivo creado para otro plugin se rechaza y se conservan los ajustes actuales. Los preajustes propios de EffeTune y los enlaces compartidos no necesitan estos archivos.

Un enlace compartido guarda los ajustes del plugin, pero no el plugin en sí, así que el plugin también debe estar instalado en el equipo que lo recibe. Un plugin con ajustes muy grandes no se puede compartir como enlace.

## Procesar archivos, analizar y medir

Con un controlador de audio nativo, **Procesar archivos de audio con efectos...**, **Pipeline Analyzer** y las mediciones de la cadena en **Medición acústica** pasan el sonido por los plugins VST 3 igual que durante la reproducción. Si un plugin deja de funcionar durante este procesamiento, el procesamiento se detiene y no se guarda ningún resultado.

Con **Estándar**, estas funciones se ejecutan sin los plugins VST 3. El procesamiento de archivos pide confirmación antes de empezar, y los resultados de análisis y medición muestran una nota.

## Mensajes de estado

| Mensaje | Qué significa y qué hacer |
|---|---|
| Los plugins VST 3 solo funcionan con un controlador de audio nativo. | Está seleccionado el controlador **Estándar**. Elige un controlador nativo en **Configuración de audio**. Los ajustes del nodo se conservan. |
| Los plugins VST 3 solo están disponibles en la aplicación de escritorio. | La cadena procede de la aplicación de escritorio, por ejemplo a través de un enlace compartido. Los ajustes del nodo se conservan y vuelven a funcionar en la aplicación de escritorio. |
| Este plugin no está instalado en este equipo. | No se encontró el plugin. Instálalo o añade su carpeta en **Configuración > Plugins VST 3...** (macOS: **Configuración > Plugins VST 3 / Audio Unit...**). Cuando **Volver a escanear** lo encuentre, el nodo se cargará automáticamente. |
| Cargando el plugin... | El plugin se está iniciando. Hasta que esté listo, un efecto deja pasar el sonido sin cambios y un instrumento permanece en silencio. |
| No se pudo cargar este plugin. | El plugin no se pudo iniciar o rechazó sus ajustes guardados. Los ajustes se conservan. Elige **Retry** o actualiza el plugin. |
| Este plugin no admite los canales seleccionados. Elige otra configuración de canales. | Consulta **Canales** más arriba. |
| El plugin se detuvo de forma inesperada y se volvió a cargar. | El plugin falló y EffeTune lo reinició con sus ajustes más recientes. El mensaje desaparece a los pocos segundos. |
| El plugin se detuvo repetidamente y se ha desactivado. | El plugin falló una y otra vez. El sonido pasa sin cambios o el instrumento permanece en silencio. Elige **Retry** para volver a intentarlo. |
| Los plugins VST 3 se omiten al procesar archivos con este controlador de audio. | Se muestra antes de procesar archivos con **Estándar**. Continúa para procesar sin los plugins, o cancela y elige un controlador nativo. |
| Los plugins VST 3 no se incluyen con este controlador de audio. | El análisis o la medición se hizo sin los plugins porque está seleccionado **Estándar**. |
| Algunos plugins VST 3 no se pudieron usar y se omitieron. | Faltaba un plugin o no aceptó los canales, así que quedó fuera del resultado. |
| El procesamiento se detuvo porque un plugin VST 3 no funcionó. No se guardó ningún resultado. | Un plugin falló durante el procesamiento de archivos, el análisis o la medición. Vuelve a intentarlo, o desactiva o quita el plugin. |
| No se pudo cargar este archivo de preajuste. | El archivo `.vstpreset` está dañado o se creó para otro plugin. Se conservan los ajustes actuales. |
| No se pudo guardar este archivo de preajuste. | No se pudo escribir el archivo. Elige otra ubicación y vuelve a intentarlo. |
| Los ajustes de un plugin VST 3 son demasiado grandes para compartirlos como URL. | Guarda un preajuste de cadena de efectos y comparte ese archivo. |

## Edición de Microsoft Store

La edición de Microsoft Store encuentra y ejecuta los plugins en las mismas carpetas. Windows guarda por separado los ajustes y las activaciones de licencia que los plugins guardan desde esta edición, por lo que puede que no se compartan con el mismo plugin en otras aplicaciones, y se eliminan al desinstalar EffeTune. Si un plugin te pide que lo actives de nuevo en EffeTune, sigue las instrucciones del propio plugin.

## Marca registrada

VST is a registered trademark of Steinberg Media Technologies GmbH. ASIO is a registered trademark of Steinberg Media Technologies GmbH.

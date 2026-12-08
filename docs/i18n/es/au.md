---
title: "Plugins Audio Unit - EffeTune"
description: "Usa Audio Units en Mac y efectos o instrumentos AUv3 en la versión en desarrollo para iPhone y iPad."
lang: es
---

# Plugins Audio Unit

Añade un efecto Audio Unit para ajustar el sonido de la reproducción o toca un instrumento Audio Unit desde un archivo MIDI o un teclado. Ambos se integran en la cadena junto a los efectos de EffeTune.

**iPhone y iPad (versión en desarrollo).** Instala la app de iOS que ofrece el efecto o instrumento AUv3 y añádelo desde la lista de Audio Units de EffeTune. Cada instancia utiliza uno o dos canales. Core Audio es el controlador predeterminado en iOS. Las instrucciones de procesamiento de archivos según el controlador que aparecen a continuación corresponden a macOS.

En iPhone y iPad, **Editor** abre la interfaz del plug-in si tiene una propia. Con Core Audio, toca **Parámetros** para ajustar sus controles directamente. Si el plug-in carece de interfaz propia, esos controles se abren con **Editor**.

## macOS · Requisitos

- La aplicación de escritorio para Mac con chip de Apple o procesador Intel.
- Selecciona **Core Audio** como **Controlador** en **Configuración > Configuración de audio**.
- Un efecto o instrumento Audio Unit compatible con tu Mac. Instala plugins de fuentes de confianza.

## Encontrar tus plugins

Al iniciarse, EffeTune busca los Audio Unit registrados en macOS. Tras instalar o actualizar un plugin, abre **Configuración > Plugins VST 3 / Audio Unit...** y elige **Volver a escanear**. Si aparece en **Plugins con errores**, comprueba que sea compatible con tu Mac o actualízalo y elige **Reintentar**.

## Añadir un plugin

Busca las categorías **Audio Unit: &lt;fabricante&gt;** y **Audio Unit Instruments: &lt;fabricante&gt;**, entre **Analyzer** y **Basics**. También puedes buscar por nombre y añadir el plugin como cualquier otro efecto.

- **Editor** abre la ventana del plugin. Si este no tiene una vista propia, macOS muestra los controles en una ventana estándar.
- **Program** aparece si el plugin incluye preajustes de fábrica. Elige uno para cargar sus ajustes.
- **Import** y **Export** leen y escriben archivos `.aupreset` (consulta más abajo).
- **Retry** solo aparece cuando volver a cargar el plugin puede servir de algo.
- La línea inferior muestra el estado del plugin y su latencia en muestras y milisegundos, seguida de **active** mientras procesa audio o de **bypass** cuando no lo hace.

El botón ON, el cambio de orden, el enrutamiento y la eliminación funcionan igual que con los efectos propios de EffeTune. Cuando un plugin informa de latencia, EffeTune retrasa las demás rutas en la misma medida para que las ramas y los buses sigan alineados.

### Instrumentos

Un instrumento Audio Unit suena con la reproducción de archivos MIDI de Music Player y con la entrada MIDI en tiempo real, igual que SoundFont Player. Para tocar con un teclado MIDI, elige un **Dispositivo de entrada MIDI** en **Configuración de audio**. El audio de entrada pasa sin cambios y el sonido del instrumento se suma en esta posición. **MIDI Channel** activa o desactiva cada uno de los 16 canales MIDI (todos activados de forma predeterminada). **All** los activa o desactiva todos a la vez. El volumen y el silencio de Music Player también afectan al instrumento.

### Canales

Usa el botón de enrutamiento para elegir los canales que procesa el plugin. Según lo que admita, un plugin puede manejar mono, estéreo o hasta 16 canales. Los canales envolventes siguen el orden habitual de EffeTune, por ejemplo L, R, C, LFE, Ls, Rs en 5.1.

Si el plugin no acepta los canales seleccionados, el sonido pasa sin cambios y el nodo muestra **Este plugin no admite los canales seleccionados. Elige otra configuración de canales.** Elige otra configuración con el botón de enrutamiento, por ejemplo estéreo.

## Preajustes, guardado y uso compartido

Los ajustes del plugin, incluidos los cambios hechos en su **Editor**, se guardan con el nodo. Se incluyen al guardar la cadena, en **Preajustes de cadena de efectos**, **Preajustes de efecto**, al deshacer y en los enlaces compartidos, igual que con los efectos propios de EffeTune. Cada cambio hecho en la ventana del plugin, o cada selección de **Program**, se puede deshacer como un solo paso. Los **Preajustes de efecto** guardados para un plugin solo se ofrecen para ese plugin. **Restablecer los ajustes del efecto**, en la cabecera del nodo, devuelve el plugin a sus ajustes predeterminados.

Los archivos `.aupreset` son el formato de preajuste común de los plugins Audio Unit. Usa **Import** para cargar uno, por ejemplo un archivo creado en otra aplicación, y **Export** para guardar los ajustes actuales y usarlos en otro lugar. Un archivo creado para otro plugin se rechaza y se conservan los ajustes actuales. Los preajustes propios de EffeTune y los enlaces compartidos no necesitan estos archivos.

El Mac de quien reciba el enlace también necesita el mismo Audio Unit instalado. Si los ajustes son demasiado grandes para un enlace, comparte un archivo de preajuste de cadena.

## Procesar archivos, analizar y medir

Con **Core Audio**, **Procesar archivos de audio con efectos...**, **Pipeline Analyzer** y las mediciones de la cadena en **Medición acústica** pasan el sonido por los plugins Audio Unit igual que durante la reproducción. Si un plugin deja de funcionar durante este procesamiento, el procesamiento se detiene y no se guarda ningún resultado. Si falla el procesamiento, vuelve a intentarlo con el plugin desactivado o retirado.

Con **Estándar**, estas funciones se ejecutan sin los plugins Audio Unit. El procesamiento de archivos pide confirmación antes de empezar, y los resultados de análisis y medición muestran una nota.

## Mensajes de estado

| Mensaje | Qué significa y qué hacer |
|---|---|
| Cargando el plugin... | El plugin se está iniciando. Hasta que esté listo, un efecto deja pasar el sonido sin cambios y un instrumento permanece en silencio. |
| Este plugin no está instalado en este equipo. | Instala el mismo Audio Unit en el Mac y elige **Volver a escanear**. |
| No se pudo cargar este plugin. | El plugin no se pudo iniciar o rechazó sus ajustes guardados. Los ajustes se conservan. Elige **Retry** o actualiza el plugin. |
| Este plugin no admite los canales seleccionados. Elige otra configuración de canales. | Consulta **Canales** más arriba. |
| El plugin se detuvo de forma inesperada y se volvió a cargar. | El plugin falló y EffeTune lo reinició con sus ajustes más recientes. El mensaje desaparece a los pocos segundos. |
| El plugin se detuvo repetidamente y se ha desactivado. | El plugin falló una y otra vez. El sonido pasa sin cambios o el instrumento permanece en silencio. Elige **Retry** para volver a intentarlo. |

También puedes usar [plugins VST 3](vst3.md) en la aplicación de escritorio.

## Marca registrada

Audio Units es una tecnología de plugins de audio desarrollada por Apple Inc. macOS es una marca de Apple Inc. registrada en Estados Unidos y en otros países y regiones.

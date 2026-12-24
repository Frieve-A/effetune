---
title: "Plugins de modulación - Chorus, phaser y pitch shifter - EffeTune"
description: "Efectos de modulación como Auto Filter, Auto Pan, Chorus, Doppler Distortion, Frequency Shifter, Phaser, Pitch Correction, Pitch Shifter, Rotary Speaker, Tremolo y Wow Flutter."
lang: es
---

# Plugins de modulación

Una colección de plugins que añaden movimiento y variación a tu música mediante efectos de modulación. Estos efectos pueden hacer que tu música digital se sienta más orgánica y dinámica, mejorando tu experiencia auditiva con variaciones sutiles o dramáticas en el sonido.

## Lista de Plugins

- [Auto Filter](#auto-filter) - Barre un filtro resonante con un LFO o con la envolvente de la señal
- [Auto Pan](#auto-pan) - Mueve suavemente cada par estéreo por el campo sonoro
- [Chorus](#chorus) - Ofrece chorus, ensemble, flanger y vibrato mediante retardos móviles
- [Doppler Distortion](#doppler-distortion) - Simula los cambios naturales y dinámicos en el sonido producidos por el sutil movimiento del cono del altavoz.
- [Frequency Shifter](#frequency-shifter) - Traslada frecuencias, aplica Ring Mod o un barrido Barber-pole
- [Just Intonation](#just-intonation) - Acerca a la afinación justa las grabaciones de práctica y los acompañamientos MIDI
- [Mode Swap](#mode-swap) - Compara escalas y modos sin cambiar la tónica
- [Phaser](#phaser) - Crea picos y muescas móviles mediante barridos de fase
- [Pitch Correction](#pitch-correction) - Corrige la afinación de cada nota, incluso dentro de un acorde
- [Pitch Shifter](#pitch-shifter) - Cambia el tono de tu música sin afectar la velocidad de reproducción
- [Pitch Shifter HQ](#pitch-shifter-hq) - Cambia el tono con menos artefactos de fase cuando la calidad importa más que la latencia o el uso de CPU
- [Rotary Speaker](#rotary-speaker) - Combina el movimiento independiente de bocina y tambor
- [Swing](#swing) - Ajusta la intensidad del swing y el punto del pulso donde se aplica sin cambiar la altura de las notas
- [Tremolo](#tremolo) - Crea variaciones rítmicas de volumen para un sonido pulsante y dinámico
- [Wow Flutter](#wow-flutter) - Recrea las suaves variaciones de tono de los discos de vinilo y los reproductores de cinta

## Auto Filter

Auto Filter mueve automáticamente un filtro resonante. El modo **LFO** repite un barrido; **Envelope** sigue el nivel de la música para sonidos de Envelope Filter o Auto Wah.

### Consejos de ajuste

- Para un cambio tonal suave, empiece con LFO, Low-pass, una Resonance baja y un Mix de aproximadamente 30–50%.
- Para Auto Wah, elija Envelope y Band-pass, y ajuste Sensitivity para que los sonidos fuertes abran el filtro en la medida adecuada.
- Un Attack más largo suaviza la respuesta a los ataques, mientras que un Release más largo hace que el filtro regrese con mayor suavidad.

### Parámetros

- **Presets del sistema**: Elige **Auto Filter Sweep**, **Stereo Filter Sweep**, **Envelope Filter**, **Auto Wah** o **Reverse Auto Wah** para cargar una configuración inicial completa. Después, ajusta los parámetros individualmente para afinarla.
- **Mode**: Alterna entre LFO, que se mueve de forma periódica, y Envelope, que sigue el volumen.
- **Filter Type**: Permite elegir Low-pass, Band-pass o High-pass.
- **Minimum Frequency / Maximum Frequency** (20–20.000 Hz): Definen el intervalo de movimiento. Si están en orden inverso, se reordenan automáticamente; si son iguales, el filtro queda fijo. Durante el procesamiento se limitan a un margen seguro por debajo de la frecuencia de Nyquist.
- **Resonance** (Q 0,5–20): Los valores más altos realzan más la zona cercana a la frecuencia de corte.
- **Mix** (0–100%): Proporción entre la señal original y la señal filtrada. Al 0% solo se oye la señal original.
- **Rate**, **Waveform**, **Stereo Phase**: Velocidad, trayectoria y diferencia de fase dentro de cada par estéreo del LFO. Solo se usan en el modo LFO.
- **Sensitivity**, **Attack**, **Release**, **Direction**: Cantidad de respuesta, tiempo de subida, tiempo de retorno y dirección del movimiento de la envolvente. Solo se usan en el modo Envelope.

## Auto Pan

Auto Pan mueve el nivel de cada par estéreo entre izquierda y derecha. Si queda un canal sin pareja, permanece centrado.

### Consejos de ajuste

- Empiece con una Rate de aproximadamente 0,2–0,5 Hz y una Depth moderada para obtener un movimiento relajado.
- Si el efecto resulta demasiado amplio con auriculares, reduzca Width; ajuste la posición base izquierda/derecha con Center.
- Sine se desplaza más despacio en los extremos, mientras que Triangle mantiene una velocidad más uniforme.

### Parámetros

- **Presets del sistema**: Elige **Gentle Auto Pan**, **Wide Auto Pan** o **Fast Auto Pan** para cargar una configuración inicial completa. Después, ajusta los parámetros individualmente para afinarla.
- **Rate** (0,05–20 Hz): Velocidad del movimiento.
- **Depth** (0–100%): Cantidad de movimiento alrededor de Center. Al 0% no hay cambio.
- **Center** (-100–100%): Desplaza la posición central hacia la izquierda o la derecha.
- **Width** (0–100%): Amplitud estéreo utilizada.
- **Waveform**: Sine o Triangle.
- **Phase** (0–360°): Posición inicial del movimiento periódico.

## Chorus

Chorus añade copias retardadas y móviles de la música. Sus modos incluyen **Stereo Chorus**, **Ensemble**, **Flanger** y **Vibrato**; Delay y Depth pueden hacer que el sonido procesado se perciba ligeramente detrás del original.

### Consejos de ajuste

- Para añadir grosor natural, use Classic Chorus o Stereo Chorus con valores moderados de Rate y Depth.
- Ensemble se vuelve más denso al aumentar Voices. Una Depth excesiva hace más evidente la variación de tono.
- Solo Flanger utiliza Feedback. Los valores positivos y negativos cambian la polaridad del filtro de peine.
- Vibrato siempre usa una señal 100% procesada.

### Parámetros

- **Presets del sistema**: Elige **Classic Chorus**, **Stereo Chorus**, **Ensemble**, **Flanger**, **Jet Flanger** o **Vibrato** para cargar una configuración inicial completa. Después, ajusta los parámetros individualmente para afinarla.
- **Mode**: Permite elegir Chorus, Stereo Chorus, Ensemble, Flanger o Vibrato.
- **Rate** (0,05–10 Hz): Velocidad de la modulación.
- **Delay** (0,5–30 ms): Retardo de referencia de la señal procesada.
- **Depth** (0–20 ms): Cantidad de variación del retardo. Depth se limita automáticamente al valor de Delay.
- **Voices** (1–6): Número de derivaciones variables en Chorus y Ensemble. Se ignora en los demás modos.
- **Stereo Spread** (0–100%): Diferencia de modulación dentro de cada par estéreo. Se ignora en el modo Chorus.
- **Feedback** (-75–75%): Solo se usa en Flanger.
- **Mix** (0–100%): Proporción lineal entre la señal original y la procesada. En Vibrato se ignora y la señal es siempre 100% procesada.

## Doppler Distortion

Experimenta un efecto de audio único que aporta un toque de movimiento natural a tu música. Doppler Distortion simula las suaves distorsiones creadas por el movimiento físico de un cono de altavoz. Este efecto introduce leves cambios en la profundidad y el tono del sonido, al igual que los cambios de tono habituales que escuchas cuando una fuente de sonido se mueve en relación a ti. Añade una cualidad dinámica e inmersiva a tu experiencia auditiva, haciendo que el audio se sienta más vivo y atractivo.

### Parámetros

- **Coil Force (N / V)**
  Controla la fuerza del movimiento simulado de la bobina del altavoz. Los valores más altos producen una distorsión más pronunciada.

- **Speaker Mass (kg)**  
  Simula el peso del cono del altavoz, afectando la naturalidad con la que se reproduce el movimiento.  
  - **Valores más altos:** Aumentan la inercia, resultando en una respuesta más lenta y en distorsiones más suaves y sutiles.  
  - **Valores más bajos:** Reducen la inercia, provocando un efecto de modulación más rápido y marcado.

- **Spring Constant (N/m)**  
  Determina la rigidez de la suspensión del altavoz. Un spring constant mayor produce una respuesta más nítida y definida.

- **Damping Factor (N·s/m)**  
  Ajusta la rapidez con la que se estabiliza el movimiento simulado, equilibrando un movimiento dinámico con transiciones suaves.  
  - **Valores más altos:** Conducen a una estabilización más rápida, reduciendo las oscilaciones y produciendo un efecto más ajustado y controlado.  
  - **Valores más bajos:** Permiten que el movimiento persista por más tiempo, resultando en una fluctuación dinámica más suelta y prolongada.

### Configuración recomendada

Para una mejora equilibrada y natural, comienza con:
- **Coil Force:** 8.0 N / V
- **Speaker Mass:** 0.03 kg  
- **Spring Constant:** 6000 N/m  
- **Damping Factor:** 1.5 N·s/m  

Estos ajustes proporcionan un sutil Doppler Distortion que enriquece la experiencia auditiva sin opacar el sonido original.

## Frequency Shifter

Frequency Shifter desplaza cada componente de frecuencia una cantidad fija de hercios en lugar de un intervalo musical. **Ring Mod** crea bandas laterales metálicas y **Barber-pole** da la impresión de un desplazamiento que continúa subiendo o bajando. El efecto añade un breve retardo de procesamiento que depende de la frecuencia de muestreo, incluso con Mix al 0%.

### Consejos de ajuste

- Para un cambio discreto, elija Shift y empiece con aproximadamente ±5–15 Hz. A diferencia de Pitch Shifter, también cambia el espaciado entre armónicos.
- Para un timbre metálico, use Ring Mod. Una Carrier Frequency más baja ayuda a conservar el ritmo de la señal original.
- Para una sensación de movimiento continuo, use Barber-pole con una Rate baja y mantenga Mix moderado para conservar la claridad.

### Parámetros

- **Presets del sistema**: Elige **Shift Up**, **Shift Down**, **Fine Detune**, **Ring Modulator**, **Barber-pole Up** o **Barber-pole Down** para cargar una configuración inicial completa. Después, ajusta los parámetros individualmente para afinarla.
- **Mode**: Shift, Ring Mod o Barber-pole.
- **Shift** (-5.000–5.000 Hz): Cantidad de desplazamiento en el modo Shift. Los valores positivos desplazan hacia arriba y los negativos hacia abajo.
- **Carrier Frequency** (0,1–10.000 Hz): Frecuencia de la portadora de Ring Mod.
- **Minimum Shift / Maximum Shift** (0–5.000 Hz): Intervalo de Barber-pole. Si están en orden inverso, se reordenan; si son iguales, el desplazamiento queda fijo.
- **Rate** (0,01–2 Hz), **Direction**: Velocidad y dirección de Barber-pole.
- **Stereo Phase** (0–180°): En todos los modos, introduce un desfase de la portadora o del barrido entre los canales izquierdo y derecho de cada par estéreo.
- **Mix** (0–100%): Proporción entre la señal original con retardo compensado y la señal procesada. Incluso al 0% se mantiene la latencia fija indicada.

Si un desplazamiento grande suena áspero o metálico de forma no deseada, reduce Shift o Mix.

## Just Intonation

Just Intonation ajusta la altura de las notas en grabaciones de práctica y acompañamientos generados a partir de MIDI. Al acercar los intervalos a proporciones sencillas entre frecuencias, puede reducir los batimientos audibles de los acordes sostenidos en temperamento igual.

### Guía para mejorar el sonido

- Si no conoces la tonalidad o si cambia a lo largo de la pieza, prueba **Auto** en **Mode**. La detección puede tardar en seguir un cambio de tonalidad. Si la afinación no te convence, ajusta la tonalidad a mano.
- Para un acompañamiento en do mayor, elige **C** y **Major**. Para la menor, elige **A** y **Minor**.
- Para practicar con MIDI, carga un SoundFont en [**SoundFont Player**](others.md#soundfont-player) con **SoundFont Library…** y coloca **Just Intonation** después en **Effect Pipeline**.
- Activa y desactiva el efecto mientras escuchas un acorde sostenido con notas claras y estables, como uno de instrumentos de viento metal. Fíjate en cómo cambian los batimientos entre las notas.

### Parámetros

- En **Mode**, **Auto** (predeterminado) detecta la tónica y si la tonalidad es mayor o menor. Las notas conservan su altura original hasta que se identifica la tonalidad. Al elegir **Major** o **Minor**, fijas el modo y cambia la afinación de la nota situada una séptima menor por encima de la tónica.
- Con **Major** o **Minor**, **Key** permite elegir la tónica entre **C** (predeterminada) y **B**. La tónica determina qué notas suben o bajan. En **Auto**, este control queda desactivado.

La línea de estado bajo los controles muestra en milisegundos el retardo que añade el efecto (**Latency**). En **Auto** también muestra la tonalidad detectada en la grabación original, por ejemplo, **C Major** (do mayor) o **A Minor** (la menor). Hasta que se detecta la tonalidad, aparece una raya (—).

### Compatibilidad y límites

- En **Configuración de audio**, ajusta **Tasa de muestreo** a 48 o 96 kHz y comprueba que la cabecera de **Effect Pipeline** muestre **48000 Hz** o **96000 Hz**. La tasa de procesamiento que aparece ahí puede diferir de la que elegiste o de la del archivo.
- En **Canal**, la opción predeterminada **Stereo** procesa los dos primeros canales, o el único canal si la salida es mono. También puedes elegir un par disponible, como **3+4**. El audio pasa sin el efecto al elegir **All** o un canal individual, como **Left**.
- El efecto añade un retardo de unos 124 a 125 ms. Si se omite, el aviso situado debajo de los controles indica el motivo y el audio pasa sin cambios.
- Detecta notas de E1 a G6. Los armónicos que suelen superar los 4 kHz conservan su altura original. El vibrato y los armónicos irregulares dificultan el seguimiento, por lo que algunas notas pueden quedar sin ajustar. Las notas de piano sí se pueden corregir.
- En los pasajes densos de coro, cuerda u órgano, puede seguir oyéndose la altura original junto con la corregida y dar la impresión de que la nota suena dos veces. En algunas grabaciones de órgano o coro, los batimientos también pueden aumentar.
- Los acordes ajenos a la tonalidad detectada o elegida y las grabaciones que ya usan otra afinación pueden sonar peor. Si los batimientos se acentúan o las notas suenan dobles, compara con el efecto desactivado.

Para usar este efecto con Python, JavaScript o AudioWorklet, consulta la [referencia de la API de la biblioteca DSP (en inglés)](/dsp/effects/just-intonation/#contract).

## Mode Swap

Con Mode Swap puedes escuchar una misma grabación en distintas escalas. El efecto sube o baja ciertas notas un semitono y mantiene la tónica y el ritmo. En **Conversion**, elige **Swap** (opción predeterminada) para pasar de mayor a menor o viceversa, o **Scales** para elegir las dos escalas.

### Guía de escucha

- Prueba con una melodía clara en do mayor. Pon **Input Mode** en **Major** y **Key** en **C**. Cambia **Minor Scale** mientras escuchas el mismo pasaje y fíjate en qué les ocurre a mi, la y si, según la tabla.
- Con **Melodic**, la frase sol–la–si–la–sol debería sonar como sol–la–si–la♭–sol. El primer la se alcanza desde abajo y se mantiene. El segundo se alcanza desde arriba y baja a la♭.
- Para un pasaje en do menor, selecciona **Minor** y pon **Key** en **C**. Si aparecen mi♭, la♭ y si♭, suben a mi, la y si. Los la y si que ya están en la grabación conservan su altura.
- Si no conoces la tonalidad, empieza con **Auto** y un pasaje en el que la tonalidad se mantenga estable. La estimación tarda en estabilizarse y puede seguir con retraso los cambios de tonalidad. Si el efecto modifica las notas equivocadas, indica el modo y la tónica manualmente.
- Para un pasaje en do dórico, elige **Scales**, pon **Key** en **C** y **From** en **Dorian**. Cambia **To** de **Dorian** a **Harmonic Minor**. Fíjate en cómo el la baja a la♭ y el si♭ sube a si, incluso cuando suenan a la vez.

### Parámetros

Con **Key** eliges la tónica de la grabación, de **C** a **B**. Indícala manualmente en **Scales** o al elegir **Major** o **Minor** en **Swap**.

#### Swap

- **Input Mode** indica el modo de la grabación. **Auto** (predeterminado) estima la tónica y el modo y conserva la altura original de las notas hasta determinar la tonalidad. **Major** convierte a la escala menor elegida y **Minor** convierte a mayor.
- **Minor Scale** elige la escala de salida cuando la grabación está en modo mayor, también cuando **Auto** detecta una tonalidad mayor. Cuando **Input Mode** está en **Minor**, el control queda desactivado y conserva la selección.

| **Minor Scale** | Grados que bajan un semitono | Cómo suenan mi, la y si en do mayor |
|---|---|---|
| **Natural** (menor natural, predeterminada) | Tercero, sexto y séptimo | Mi♭, la♭, si♭ |
| **Harmonic** (menor armónica) | Tercero y sexto | Mi♭, la♭, si |
| **Melodic** (menor melódica) | El tercero siempre. El sexto y el séptimo al llegar desde una nota superior. | Mi♭, la, si al ascender. Mi♭, la♭, si♭ al descender. |

#### Scales

- En **From** elige la escala original y en **To** la que quieres escuchar. Usa **Ionian** para la escala mayor y **Aeolian** para la menor natural. Cada nota de la escala pasa al mismo grado de la nueva escala. Las notas ajenas a **From** conservan su altura. Elige la misma escala en ambos campos para escuchar el original con el mismo retardo.
- **Melodic Minor (Ascending)** usa la forma ascendente de la escala menor melódica incluso cuando la melodía desciende. Si quieres que el sexto y el séptimo grado cambien según la dirección de la melodía, elige **Melodic** en **Swap**.
- Abre **Edit degrees** debajo de cada escala para personalizarla. Cuenta a partir de la tónica (1). Con respecto a la escala mayor, **♭** baja la nota un semitono y **♯** la sube un semitono. Ajusta los grados 2, 3, 6 y 7 por separado. Para el 4 y el 5 elige **4 / 5**, **♯4 / 5** o **4 / ♭5**. Cada campo admite 48 escalas. Nueve tienen nombre y las demás aparecen como **Custom** junto con los grados elegidos.

### Estado

La línea de estado bajo los controles muestra en milisegundos el retardo que añade el efecto (**Latency**). En **Auto** también muestra la tonalidad detectada en la grabación original, por ejemplo, **C Major** (do mayor) o **A Minor** (la menor). Hasta que se detecta la tonalidad, aparece una raya (—).

### Compatibilidad y límites

- En grabaciones con muchas notas superpuestas, parte del sonido a la altura original puede seguir oyéndose junto al sonido modificado. Un acompañamiento denso o la repetición de una nota pueden dificultar la detección de la dirección en **Melodic**. Para usar una escala fija, prueba **Natural** o **Harmonic**.
- El efecto admite frecuencias de procesamiento de 44,1, 48, 88,2, 96, 176,4, 192, 352,8 y 384 kHz. En **Channel**, elige **Stereo** para audio mono o el primer par estéreo, o selecciona otro par disponible, como **3+4**. Si el efecto no está disponible, aparece el motivo debajo de los controles y el audio pasa sin cambios.
- El efecto añade aproximadamente un cuarto de segundo de retardo. La exportación de audio termina al alcanzar la duración del archivo de entrada. Para conservar el final, añade al archivo de entrada un silencio de al menos la duración total del retardo de los efectos antes de exportar.

## Phaser

Phaser mezcla el sonido original con copias filtradas para crear picos y muescas móviles. **Classic** barre en ambos sentidos; **Barber-pole** sugiere un movimiento continuo hacia arriba o hacia abajo.

### Consejos de ajuste

- Para obtener muescas claras, empiece con Classic, 4–6 Stages, un Range moderado y un Mix cercano al 50%.
- Al aumentar Stages y Feedback, el efecto se vuelve más profundo y resonante. Redúzcalos si colorea demasiado los ataques.
- Ajuste la amplitud con Stereo Phase y elija Barber-pole Up/Down para un movimiento continuo.

### Parámetros

- **Presets del sistema**: Elige **Classic Phaser**, **Deep Phaser**, **Stereo Phaser**, **Barber-pole Up** o **Barber-pole Down** para cargar una configuración inicial completa. Después, ajusta los parámetros individualmente para afinarla.
- **Mode**: Classic o Barber-pole.
- **Rate** (0,05–10 Hz): Velocidad del barrido.
- **Center Frequency** (80–8.000 Hz): Centro del barrido logarítmico.
- **Range** (0–6 octavas): Amplitud del barrido.
- **Stages** (números pares de 2 a 12): Número de etapas all-pass. Al aumentarlo se añaden más muescas.
- **Feedback** (-90–90%): Cantidad de señal procesada que vuelve a la entrada. El valor absoluto determina la intensidad y el signo cambia la forma del realce.
- **Stereo Phase** (0–180°): Diferencia de movimiento dentro de cada par estéreo.
- **Direction**: Up/Down de Barber-pole. Se ignora en Classic.
- **Mix** (0–100%): Proporción lineal entre la señal original y la procesada. La cancelación es más profunda cerca del punto medio.

## Pitch Correction

Pitch Correction acerca la afinación de las notas de una grabación a las de la escala seleccionada en temperamento igual. Corrige cada nota detectada por separado, incluso en acordes y conjuntos, y conserva en gran medida los sonidos sin altura definida, como la percusión y las consonantes. Sirve para afinar voces e instrumentos desafinados o reducir sus variaciones expresivas de altura para obtener un sonido deliberadamente electrónico.

### Consejos de escucha

- **Natural** (ajuste predeterminado, **Speed** 250 ms, **Chromatic**) corrige la altura central de las notas y conserva la mayor parte del vibrato y los deslizamientos expresivos. Empieza con este preajuste para escuchar música y reduce **Amount** si la corrección resulta excesiva.
- **Fast Tune** (**Speed** 5 ms, **Chromatic**) estabiliza la altura de las notas sostenidas. Pruébalo para acercar una grabación orquestal al sonido de un sintetizador o para reducir las oscilaciones de altura en grabaciones de bajo sin trastes o contrabajo. Aumenta **Speed** para conservar deslizamientos más naturales.
- **Hard Tune** (**Speed** 0 ms, **Auto**) produce los saltos de altura de carácter electrónico propios de una corrección vocal intensa. Si la detección automática de la tonalidad falla, selecciona **Scale** y **Key** de acuerdo con la canción.

### Parámetros

- **Amount** (0–100 %, predeterminado 100 %) regula la intensidad de la corrección. Al 0 % se conserva la afinación original y al 100 % se aplica toda la corrección calculada.
- **Speed** (0–500 ms, predeterminado 250 ms) determina la rapidez con que la corrección sigue los cambios de altura. Los valores bajos aplanan el vibrato y los deslizamientos. Con 0 ms, la corrección sigue los cambios de inmediato y las transiciones entre notas resultan escalonadas. Valores más altos conservan gran parte del movimiento original mientras afinan el centro de las notas sostenidas.
- **Scale** selecciona las notas de destino. **Chromatic** (predeterminado) admite las 12 notas de cada octava. **Auto** utiliza la escala mayor o menor detectada y aplica corrección cromática mientras se desconoce la tonalidad. Para elegir manualmente, usa **Ionian** (mayor), **Dorian**, **Phrygian**, **Lydian**, **Mixolydian**, **Aeolian** (menor natural), **Locrian**, **Harmonic Minor** o **Melodic Minor (Ascending)**.
- **Key** fija la tónica entre C y B, incluidos los sostenidos. Se desactiva con **Chromatic** o **Auto**.
- **Reference** (400–480 Hz, pasos de 0,1 Hz, predeterminado 440 Hz) fija la frecuencia de A4 (la). Si una grabación se afinó a A = 442 Hz, selecciona 442 Hz para conservar su afinación.
- **Max Voices** (1–32, por defecto 8) limita el número de notas que se corrigen a la vez. Para acordes densos, prueba con 12 o 16.
- **Max Warps** (0–7, por defecto 2) limita cuántas de esas notas reciben un seguimiento más preciso de cambios rápidos como el vibrato. Con 0, todas usan la corrección normal. Sube el valor si varias voces oscilan a la vez. Ambos límites pueden aumentar el uso de CPU. Si el sonido se corta, bájalos.

Los tres preajustes del sistema fijan **Amount** al 100 % y conservan los valores elegidos de **Key** y **Reference**.

### Indicadores de estado

**Latency**, debajo de los controles, indica el retardo del efecto en milisegundos. Con **Auto**, **Key** muestra la tonalidad estimada, por ejemplo, **C Major** o **A Minor**. Un guion indica que todavía no se ha determinado. Si la detección falla, selecciona la escala y la tónica manualmente.

### Compatibilidad y límites

- Cuando varios cantantes o instrumentos emiten la misma nota, el efecto corrige su altura conjunta y pueden persistir batimientos entre ellos. Los armónicos muy próximos, en especial si están separados por menos de unos 8 Hz, pueden corregirse juntos según la nota más intensa. Si los armónicos se superponen, la corrección puede ser incompleta o dejar rastros de la altura original.
- Al inicio de una nota, la corrección puede ser incompleta mientras se detecta su altura. Una detección incorrecta puede desplazar la nota a otra altura y las colas de reverberación pueden conservar parte de la afinación original.
- Con **Speed** muy bajo, los deslizamientos se vuelven escalonados a medida que disminuye el vibrato. Si muchas oscilan a la vez, las menos destacadas pueden mantener parte de su variación incluso con **Speed** a 0 ms.
- El rango de alturas fundamentales que admite la corrección va de A0 a C8 (aproximadamente de 27,5 Hz a 4,19 kHz con la afinación estándar). Los armónicos por encima de unos 12,8 kHz conservan su altura original.
- Utiliza una frecuencia de procesamiento de 44,1, 48, 88,2, 96, 176,4, 192, 352,8 o 384 kHz. En **Canal**, elige **Stereo** para la salida mono o el primer par estéreo, o selecciona otro par disponible. Si el efecto no está disponible, el audio pasa sin cambios y aparece el motivo debajo de los controles.
- Pitch Correction añade un retardo fijo de aproximadamente un cuarto de segundo. La exportación de audio termina al alcanzar la duración del archivo de entrada. Para conservar el final, añade silencio al archivo de entrada por un tiempo igual o superior al retardo total de los efectos.

## Pitch Shifter

Un efecto que cambia el tono de tu música sin afectar su velocidad de reproducción. Esto te permite experimentar tus canciones favoritas en diferentes tonalidades, haciendo que suenen más altas o más bajas mientras se mantiene el tempo y ritmo original.

### Parámetros
- **Pitch Shift** - Cambia el tono general en semitonos (-6 a +6)
  - Valores negativos: Baja el tono (sonido más profundo y grave)
  - Cero: Sin cambio (tono original)
  - Valores positivos: Eleva el tono (sonido más agudo y brillante)
- **Fine Tune** - Realiza ajustes sutiles en el tono en centésimas (-50 a +50)
  - Permite una afinación precisa entre semitonos
  - Perfecto para ajustes menores cuando un semitono completo es excesivo
- **Window Size** - Controla el tamaño de la ventana de análisis en milisegundos (80 a 500ms)
  - Valores más pequeños (80-150ms): Mejor para material rico en transitorios como la percusión
  - Valores medios (150-300ms): Buen equilibrio para la mayoría de la música
  - Valores más grandes (300-500ms): Mejor para sonidos suaves y sostenidos
- **XFade Time** - Establece el tiempo de crossfade entre segmentos procesados en milisegundos (20 a 40ms)
  - Afecta la suavidad con la que se mezclan los segmentos con cambio de tono
  - Valores más bajos pueden sonar más inmediatos pero potencialmente menos suaves
  - Valores más altos crean transiciones más suaves entre segmentos, pero pueden aumentar la fluctuación del sonido y generar una sensación de superposición

## Pitch Shifter HQ

Un cambiador de tono de mayor calidad para una escucha atenta cuando reducir el emborronamiento de fase compensa el mayor uso de CPU y unos 107–116 ms de retardo. Cambia el tono sin alterar la velocidad de reproducción y mantiene mejor agrupados los componentes espectrales que Pitch Shifter. Si el efecto no está disponible en tu dispositivo, el audio pasa sin cambios.

Pitch Shifter HQ no conserva los formantes. Por tanto, los cambios grandes modifican tanto el carácter aparente de las voces y los instrumentos como su tono.

### Guía de experiencia auditiva

- Para un cambio sutil, empieza con **Pitch Shift** en -1 o +1 y deja **Fine Tune** en 0.
- Usa **Fine Tune** para ajustar música que esté ligeramente alta o baja sin desplazarla un semitono completo.
- Elige Pitch Shifter HQ en lugar del Pitch Shifter estándar cuando merezca la pena aceptar más uso de CPU y retardo a cambio de menos artefactos de fase. Usa la versión estándar si la latencia es importante o el dispositivo tiene menos potencia.
- Compara con cuidado los cambios grandes: el tono cambia de forma estable, pero la falta de conservación de formantes hace más evidente el cambio de timbre.

### Parámetros

- **Pitch Shift** - Cambia el tono general en semitonos (-6 a +6)
  - Los valores negativos bajan el tono y los positivos lo suben
  - Cero no cambia el tono
- **Fine Tune** - Ajusta el tono en cents (-50 a +50)
  - Permite un ajuste preciso entre semitonos
  - 100 cents equivalen a un semitono

## Rotary Speaker

Rotary Speaker divide el sonido entre una bocina de agudos y un tambor de graves, y les aplica velocidades de rotación diferentes. El movimiento de nivel y un breve retardo Doppler crean el característico movimiento de doble rotor.

### Consejos de ajuste

- Slow produce un movimiento relajado y Fast una rotación más intensa. Una Acceleration más larga hace que los cambios de velocidad suenen más naturales.
- Ajuste el movimiento de tono con Doppler Depth y el movimiento de volumen con Amplitude Depth.
- Use Rotor Balance para equilibrar tambor y bocina, y Stereo Width para ajustar la amplitud.

### Parámetros

- **Presets del sistema**: Elige **Rotary Slow**, **Rotary Fast**, **Gentle Rotary**, **Vintage Rotor Slow** o **Vintage Rotor Fast** para cargar una configuración inicial completa. Después, ajusta los parámetros individualmente para afinarla.
- **Speed State**: Stop, Slow o Fast. Durante el cambio, los rotores aceleran o desaceleran suavemente sin interrumpir el sonido.
- **Speed** (25–200%): Multiplicador de velocidad tanto de la bocina como del tambor.
- **Acceleration** (0,1–10 s): Determina la rapidez con la que los rotores se aproximan a una nueva velocidad.
- **Crossover** (200–2.000 Hz): Frecuencia que separa las bandas del tambor y la bocina.
- **Rotor Balance** (-100–100%): Los valores negativos realzan el tambor y los positivos la bocina.
- **Stereo Width** (0–100%): Amplitud de cada par estéreo.
- **Doppler Depth** (0–100%): Cantidad de variación de tono producida por el retardo variable.
- **Amplitude Depth** (0–100%): Cantidad de variación de volumen producida por la dirección del rotor virtual.
- **Mix** (0–100%): Proporción entre la señal original y la señal rotatoria. Al 0% solo se oye la señal original.

## Swing

Swing detecta el pulso y ajusta cuándo suenan las notas entre un tiempo y el siguiente en toda la mezcla. Conserva la altura de las notas y, por defecto, el inicio de cada tiempo. Puedes dar un toque de swing a un ritmo regular o suavizar el que ya tiene la grabación.

Swing da prioridad a los tiempos y cambios de tempo del archivo MIDI. En los demás casos puede usar el pulso detectado por **Rhythm Analyzer**. Colócalo justo antes de Swing en el mismo bus y los mismos canales, mantén el intervalo de 40 a 240 BPM y desactiva **Metronome Click**. Si ninguna de las dos fuentes está disponible, Swing detecta el pulso por sí mismo.

### Guía para mejorar el sonido

Para dos golpes de charles por tiempo, prueba **Light Swing**. Solo ajusta **1/4** a **+5%** y deja los demás controles a cero. Escucha cómo se alternan un intervalo largo y otro corto. **Compound Swing** combina los tres ritmos. En **Push and Pull**, el valor negativo de **1/8** compensa parte del retraso de **1/4**.

### Parámetros

Cada uno de los tres controles de figuras musicales desplaza el sonido situado a mitad del ciclo entre el −12,5% y el +12,5% de su duración. Los valores positivos lo retrasan y los negativos lo adelantan. Pon los tres controles al **0%** para conservar el ritmo original.

| Control | Ciclos por tiempo | Valor predeterminado | Retraso al +10% y 120 BPM |
|---|---:|---:|---:|
| **1/4** | 1 | +12,5% | 50 ms |
| **1/8** | 2 | 0% | 25 ms |
| **1/16** | 4 | 0% | 12,5 ms |

La tabla muestra el retraso en el punto medio al usar cada control por separado. Al combinarlos, **1/16** desplaza primero las subdivisiones más cortas. Luego **1/8** y finalmente **1/4** desplazan grupos de sonidos cada vez más amplios.

**Phase** (del −50% al +50% de un tiempo, 0% por defecto) desplaza el inicio de los tres ciclos a la vez. Los valores positivos lo retrasan y los negativos lo adelantan. Si Swing toma el contratiempo por el pulso, prueba **+50%** solo con **1/4**. Así se mantiene fijo el punto medio entre pulsos detectados y se desplazan los pulsos detectados.

El medidor muestra el desplazamiento combinado en cada instante como porcentaje de la duración de un pulso. El centro indica que no hay cambio. La barra se extiende hacia la izquierda si el sonido se adelanta y hacia la derecha si se retrasa. Debajo, **Latency** indica el retardo fijo del procesamiento.

### Compatibilidad y límites

- Si el pulso es poco claro o el tempo cambia de golpe, Swing puede perder el compás. Los acordes sostenidos también pueden fluctuar. Si te molesta, acerca los controles al 0%.
- Incluso al **0%** en los tres controles, Swing añade 280 ms de retardo. Desactívalo si el sonido va por detrás de la imagen. EffeTune conserva la duración original al exportar archivos de audio. Para que no se corten las últimas notas, añade un segundo de silencio al final del archivo original antes de procesarlo.
- Swing admite 44,1, 48, 88,2, 96, 176,4 y 192 kHz. Con otras frecuencias de muestreo, la aplicación deja pasar el audio sin cambios. Prueba con 48 kHz.

## Tremolo

Un efecto que añade variaciones rítmicas en el volumen a tu música, similar al sonido pulsante que se encuentra en amplificadores vintage y grabaciones clásicas. Esto crea una cualidad dinámica y expresiva que aporta movimiento e interés a tu experiencia auditiva.

### Guía de Experiencia Auditiva
- Experiencia de Amplificador Clásico:
  - Recrea el icónico sonido pulsante de los amplificadores de válvulas vintage
  - Añade movimiento rítmico a grabaciones estáticas
  - Crea una experiencia auditiva hipnótica y cautivadora
- Carácter de Grabación Vintage:
  - Simula los efectos de tremolo naturales usados en grabaciones clásicas
  - Aporta carácter vintage y calidez
  - Perfecto para escuchar jazz, blues y rock
- Ambiente Creativo:
  - Crea aumentos y disminuciones dramáticas
  - Añade intensidad emocional a la música
  - Perfecto para música ambiental y de atmósfera

### Parámetros
- **Rate** - La velocidad a la que cambia el volumen (0.1 a 50 Hz)
  - Más lento (0.1-2 Hz): Pulsación suave y sutil
  - Medio (2-6 Hz): Efecto de tremolo clásico
  - Más rápido (6-20 Hz): Efectos dramáticos y entrecortados
  - Muy rápido (20-50 Hz): modulación de volumen extremadamente rápida que puede añadir una textura áspera o zumbante; úsala con moderación para una escucha cómoda
- **Depth** - La magnitud del cambio de volumen (0 a 12 dB)
  - Sutil (0-3 dB): Variaciones suaves de volumen
  - Medio (3-6 dB): Efecto de pulsación notable
  - Fuerte (6-12 dB): Incrementos dramáticos de volumen
- **Ch Phase** - Diferencia de fase entre los canales estéreo (-180 a 180 grados)
  - 0°: Ambos canales pulsan juntos (tremolo mono)
  - 90° o -90°: Crea un efecto giratorio y remolinado
  - 180° o -180°: Los canales pulsan en direcciones opuestas (anchura estéreo máxima)
- **Randomness** - Qué tan irregulares se vuelven los cambios de volumen (0 a 96 dB)
  - Bajo: Pulsaciones más predecibles y regulares
  - Medio: Variación vintage natural
  - Alto: Sonido más inestable y orgánico
- **Randomness Cutoff** - Qué tan rápido ocurren los cambios aleatorios (1 a 1000 Hz)
  - Más bajo: Variaciones aleatorias más lentas y suaves
  - Más alto: Cambios más rápidos e impredecibles
- **Randomness Slope** - Controla la intensidad del filtrado de aleatoriedad (-12 a 0 dB)
  - -12 dB: Variaciones aleatorias más suaves y graduales (efecto más sutil)
  - -6 dB: Respuesta equilibrada
  - 0 dB: Variaciones aleatorias más pronunciadas y acentuadas (efecto más fuerte)
- **Ch Sync** - Qué tan sincronizada está la aleatoriedad entre canales (0 a 100%)
  - 0%: Cada canal tiene una aleatoriedad independiente
  - 50%: Sincronización parcial entre canales
  - 100%: Ambos canales comparten el mismo patrón de aleatoriedad

### Configuraciones Recomendadas para Diferentes Estilos

1. Tremolo clásico de amplificador de guitarra
   - Rate: 4-6 Hz (velocidad media)
   - Depth: 6-8 dB
   - Ch Phase: 0° (mono)
   - Randomness: 0-5 dB
   - Perfecto para: Blues, rock, surf

2. Efecto psicodélico estéreo
   - Rate: 2-4 Hz
   - Depth: 4-6 dB
   - Ch Phase: 180° (canales opuestos)
   - Randomness: 10-20 dB
   - Perfecto para: Rock psicodélico, electrónica, experimental

3. Mejora sutil
   - Rate: 1-2 Hz
   - Depth: 2-3 dB
   - Ch Phase: 0-45°
   - Randomness: 5-10 dB
   - Perfecto para: Cualquier música que necesite un movimiento sutil

4. Pulsación dramática
   - Rate: 8-12 Hz
   - Depth: 8-12 dB
   - Ch Phase: 90°
   - Randomness: 20-30 dB
   - Perfecto para: Electrónica, dance, ambient

### Guía Rápida de Inicio

1. Para un sonido clásico de Tremolo:
   - Comienza con un Rate medio (4-5 Hz)
   - Añade un Depth moderado (6 dB)
   - Configura Ch Phase en 0° para mono o 90° para movimiento estéreo
   - Mantén Randomness bajo (0-5 dB)
   - Ajusta según tu preferencia

2. Para mayor carácter:
   - Incrementa Randomness gradualmente
   - Experimenta con diferentes configuraciones de Ch Phase
   - Prueba distintas combinaciones de Rate y Depth
   - Confía en tu oído

## Wow Flutter

Un efecto que añade sutiles variaciones en el tono a tu música, similar al sonido de fluctuación natural que podrías recordar de los discos de vinilo o casetes. Esto crea una sensación cálida y nostálgica que muchas personas encuentran agradable y relajante.

### Preajustes del sistema

Haz clic en **Preajustes de efecto** en la cabecera del efecto para comparar distintos comportamientos del mecanismo de arrastre con todos sus ajustes.

- **Warped Record** - Una oscilación profunda y periódica propia de un disco alabeado.
- **Worn Cassette Motor** - Un flutter más rápido con movimiento irregular.
- **Seasick Tape** - Una oscilación lenta y extrema, con movimiento independiente en cada canal estéreo.

### Guía de Experiencia Auditiva
- Experiencia de Disco de Vinilo:
  - Recrea la suave fluctuación de los tocadiscos
  - Añade un movimiento orgánico al sonido
  - Crea una atmósfera acogedora y nostálgica
- Recuerdo de Casete:
  - Simula el característico flutter de las grabadoras de casetes
  - Aporta el carácter de las grabadoras vintage
  - Perfecto para ambientes lo-fi y retro
- Ambiente Creativo:
  - Crea efectos oníricos, como si estuvieras bajo el agua
  - Añade movimiento y vitalidad a sonidos estáticos
  - Perfecto para escuchar ambient y experimental

### Parámetros
- **Rate** - La velocidad a la que fluctúa el sonido (0.1 a 20 Hz)
  - Más lento (0.1-2 Hz): Movimiento similar al de un disco de vinilo
  - Medio (2-6 Hz): Flutter similar al de un casete
  - Más rápido (6-20 Hz): Efectos creativos
- **Depth** - Qué tan fuerte se modula el tiempo de retardo, lo que hace oscilar el tono (0 a 40 ms)
  - Sutil (0-6 ms): Carácter vintage suave
  - Medio (6-15 ms): Sensación clásica de casete/vinilo
  - Fuerte (15-40 ms): Efectos dramáticos
- **Ch Phase** - Diferencia de fase entre canales estéreo (-180 a 180 grados)
  - 0°: Ambos canales fluctúan juntos
  - 90° o -90°: Crea un efecto giratorio y remolinado
  - 180° o -180°: Los canales fluctúan en direcciones opuestas
- **Randomness** - Qué tan irregular se vuelve la fluctuación (0 a 40 ms)
  - Bajo: Movimiento más predecible y regular
  - Medio: Variación vintage natural
  - Alto: Sonido más inestable, como de equipo desgastado
- **Randomness Cutoff** - La velocidad a la que ocurren los cambios aleatorios (0.1 a 20 Hz)
  - Más bajo: Cambios más lentos y suaves
  - Más alto: Cambios más rápidos y erráticos
- **Randomness Slope** - Controla la intensidad del filtrado de aleatoriedad (-12 a 0 dB)
  - -12 dB: Variaciones aleatorias más suaves y graduales (efecto más sutil)
  - -6 dB: Respuesta equilibrada
  - 0 dB: Variaciones aleatorias más pronunciadas y acentuadas (efecto más fuerte)
- **Ch Sync** - Qué tan sincronizada está la aleatoriedad entre canales (0 a 100%)
  - 0%: Cada canal tiene una aleatoriedad independiente
  - 50%: Sincronización parcial entre los canales
  - 100%: Ambos canales comparten el mismo patrón de aleatoriedad

### Configuraciones Recomendadas para Diferentes Estilos

1. Experiencia clásica de vinilo
   - Rate: 0.3-0.8 Hz (movimiento lento y suave)
   - Depth: 2-6 ms
   - Randomness: 1-4 ms
   - Randomness Cutoff: 0.5-3 Hz
   - Ch Phase: 0°
   - Ch Sync: 100%
   - Perfecto para: Jazz, clásica, rock vintage

2. Sensación de casete retro
   - Rate: 4-6 Hz (flutter más rápido)
   - Depth: 1-3 ms
   - Randomness: 1-5 ms
   - Randomness Cutoff: 3-8 Hz
   - Ch Phase: 0-30°
   - Ch Sync: 80-100%
   - Perfecto para: Lo-fi, pop, rock

3. Atmósfera de ensueño
   - Rate: 1-2 Hz
   - Depth: 25-30 ms
   - Randomness: 20-25 ms
   - Ch Phase: 90-180°
   - Ch Sync: 50-70%
   - Perfecto para: Ambient, electrónica, experimental

4. Mejora sutil
   - Rate: 1-2 Hz
   - Depth: 2-5 ms
   - Randomness: 1-3 ms
   - Ch Phase: 0°
   - Ch Sync: 100%
   - Perfecto para: Cualquier música que necesite un carácter vintage sutil

### Guía Rápida de Inicio

1. Para un sonido vintage natural:
   - Comienza con un Rate lento (0.5-1 Hz)
   - Añade un Depth ligero (2-6 ms)
   - Incluye un poco de Randomness (1-4 ms)
   - Ajusta Randomness Cutoff alrededor de 0.5-3 Hz
   - Mantén Ch Phase en 0° y Ch Sync en 100%
   - Ajusta a tu gusto

2. Para mayor carácter:
   - Incrementa Depth gradualmente
   - Añade más Randomness
   - Experimenta con diferentes configuraciones de Ch Phase
   - Reduce Ch Sync para obtener más variación estéreo
   - Confía en tus oídos

Recuerda: El objetivo es añadir un agradable carácter vintage a tu música. Comienza de manera sutil y ajusta hasta encontrar el punto óptimo que realce tu experiencia auditiva!

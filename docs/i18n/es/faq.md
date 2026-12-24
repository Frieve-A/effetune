---
title: "Preguntas frecuentes y solución de problemas - EffeTune"
description: "Preguntas frecuentes y guía de solución de problemas para el procesador de audio Frieve EffeTune."
lang: es
---

# Preguntas frecuentes sobre EffeTune

EffeTune es una aplicación DSP en tiempo real para entusiastas del audio disponible como aplicación web y de escritorio. Este documento cubre la configuración, solución de problemas, uso multicanal, operación de efectos y corrección de frecuencia.

Para procesar el audio de una pestaña de Chrome o Edge, consulta la [guía de la extensión de navegador](browser-extension.md).

## Contenido
1. Configuración inicial para streaming
   1. System Audio (aplicación de escritorio para Windows)
   2. Dispositivo de audio virtual (VB-CABLE)
2. Solución de problemas
   1. Calidad de reproducción de audio
   2. Uso de CPU
   3. Eco
   4. Problemas de entrada, salida o efectos
   5. Discrepancia de salida multicanal
   6. Solución de problemas de visualización
   7. Cómo informar de un problema ([GitHub Issues](https://github.com/Frieve-A/effetune/issues))
3. Conexiones multicanal y hardware
   1. HDMI + receptor AV
   2. Interfaces sin controladores multicanal
   3. Retardo de canal y alineación temporal
   4. Límite de 16 canales y expansión
4. Preguntas frecuentes
5. Respuesta de frecuencia y corrección de sala
6. Consejos para la operación de efectos
7. Enlaces de referencia

---

## 1. Configuración inicial para streaming

En macOS 15 o posterior, si **Core Audio** ofrece **Audio de una aplicación**, puedes procesar el sonido de una aplicación que esté reproduciendo audio y escucharlo en la misma salida estéreo. En Windows, con la aplicación de escritorio y dos dispositivos de salida, puedes usar **System Audio**; con **ASIO®** basta con uno. Otra opción es un dispositivo de audio virtual como VB-CABLE.

**¿Por qué no aparece o no se oye mi aplicación en el Mac?** Inicia la reproducción en la aplicación. Si vas a elegirla por primera vez, pulsa **Actualizar lista**. Comprueba que la aplicación y EffeTune usen la misma salida estéreo y que **Este dispositivo** esté activado en **Salida de red**. Si EffeTune está esperando a que vuelva el audio de la aplicación, se conecta automáticamente cuando está disponible. Si denegaste el permiso, permite que EffeTune grabe el audio del sistema en **Ajustes del Sistema > Privacidad y seguridad** y vuelve a elegir la aplicación.

### 1.1. System Audio (aplicación de escritorio para Windows)

**System Audio** captura el sonido que las demás aplicaciones reproducen por la salida predeterminada de Windows, así que no necesitas un dispositivo de audio virtual.

Salvo que elijas **ASIO** en **Controlador**, la salida de EffeTune debe ser un dispositivo distinto de la salida predeterminada de Windows. Por ejemplo, deja como salida predeterminada de Windows los altavoces integrados o HDMI y elige tu DAC USB como salida de EffeTune. Con ASIO puedes usar System Audio aunque tu DAC USB sea la salida predeterminada de Windows.

1. Abre **Configuración de audio** en el menú Configuración.
2. **Dispositivo de salida:** elige tu DAC o tus altavoces. Salvo que uses ASIO, no elijas la salida predeterminada de Windows.
3. **Dispositivo de entrada:** elige **System Audio (sonido de otras aplicaciones)**.
4. Reproduce música en tu aplicación de streaming, activa y desactiva el **ON/OFF** principal de EffeTune y confirma que el sonido cambia.

Mientras EffeTune usa System Audio, la salida predeterminada de Windows queda silenciada, de modo que las demás aplicaciones solo se oyen a través de EffeTune. El silencio se quita al elegir otra entrada o al cerrar EffeTune.

Con un controlador distinto de ASIO, si el **Dispositivo de salida** es la salida predeterminada de Windows o el mismo dispositivo, no se puede elegir System Audio y **Configuración de audio** muestra el motivo. EffeTune también cambia la entrada a silencio y muestra un mensaje si durante el uso la salida predeterminada de Windows pasa a ser el mismo dispositivo que la salida de EffeTune. En ese caso, elige un dispositivo de salida distinto de la salida predeterminada de Windows y vuelve a seleccionar System Audio en **Configuración de audio**. Si la captura se detiene, EffeTune también cambia la entrada a silencio y muestra un mensaje; vuelve a seleccionar System Audio.

Si EffeTune no puede verificar los dispositivos de salida, comprueba las conexiones y vuelve a abrir **Configuración de audio**. Si varias salidas tienen el mismo nombre, selecciona manualmente la que quieras usar antes de elegir **System Audio**.

### 1.2. Dispositivo de audio virtual (VB-CABLE)

Usa este método en la aplicación web o cuando la captura directa no esté disponible. Ejemplo en Windows: Spotify → VB-CABLE → EffeTune → DAC/AMP. Los conceptos son similares para otros servicios y sistemas operativos.

#### 1.2.1. Instalación de VB-CABLE y corrección opcional de aliasing a 96 kHz
Descarga el paquete de controladores VB-CABLE, ejecuta `VBCABLE_Setup_x64.exe` como administrador y reinicia el PC. Si la salida predeterminada del sistema cambió a **CABLE Input**, vuelve a seleccionar tus altavoces o DAC.

Si con VB-CABLE aparece ruido de aliasing por encima de 20 kHz, la causa es su funcionamiento interno a 48 kHz. Solo para este problema, configura **CABLE Input** y **CABLE Output** en 24 bits, 96.000 Hz. Después abre `VBCABLE_ControlPanel.exe` como administrador, elige **Menu▸Internal Sample Rate = 96000 Hz** y pulsa **Restart Audio Engine**. Se requieren permisos de administrador para que este ajuste se conserve después de reiniciar el equipo. Este cambio afecta al propio VB-CABLE y no suele ser necesario para usar EffeTune a 96 kHz.

#### 1.2.2. Enrutamiento del servicio de streaming (ejemplo con Spotify)
Abre **Configuración▸Sistema▸Sonido▸Mezclador de volumen** y asigna la salida de `Spotify.exe` a **CABLE Input**. Reproduce una pista para confirmar que no sale sonido por los altavoces.
En macOS, usa **SoundSource** de Rogue Amoeba para asignar del mismo modo la salida de Spotify a **CABLE Input**.

#### 1.2.3. Configuración de audio de EffeTune
Abre EffeTune y elige **Configuración de audio** en el menú Configuración.
- **Dispositivo de entrada:** CABLE Output (VB-Audio Virtual Cable)
- **Dispositivo de salida:** DAC/altavoces físicos
- **Tasa de muestreo:** selecciona 96 kHz. Así se fija la frecuencia de procesamiento interna de EffeTune para reducir el aliasing audible en los efectos no lineales, y funciona con independencia de la frecuencia de muestreo del sistema operativo, del DAC o de VB-CABLE. Comprueba la Tasa de muestreo efectiva que muestra la aplicación; si el sonido se corta, reduce los efectos exigentes o baja la frecuencia de muestreo.

#### 1.2.4. Comprobación de funcionamiento
Con Spotify en reproducción, activa y desactiva el **ON/OFF** principal de EffeTune y confirma que el sonido cambia.

---

## 2. Solución de problemas

### 2.1. Problemas de calidad de reproducción de audio

| Síntoma | Solución |
| ------ | ------ |
| Cortes o fallos | Elige **Reiniciar audio** en el menú **Configuración** o en el menú adicional en móvil. En la aplicación de escritorio también puedes elegir **Recargar** en el menú **Ver**. Si es necesario, reduce el número de efectos activos. |
| Distorsión o recorte | Inserta **Level Meter** al final de la cadena y mantén los niveles por debajo de 0 dBFS. Si es necesario, añade **Brickwall Limiter** antes de Level Meter. |
| Ruido de aliasing por encima de 20 kHz al usar VB-CABLE | Su frecuencia interna puede seguir en 48 kHz. Aplica la configuración opcional de 96 kHz de la sección 1.2.1. |

### 2.2. Alto uso de CPU
Desactiva los efectos que no estés usando o elimínalos del **Effect Pipeline**.

### 2.3. Eco
Es posible que tus dispositivos de entrada y salida formen un bucle. Asegúrate de que la salida de EffeTune no vuelva a su entrada.

### 2.4. Problemas de entrada, salida o efectos

| Síntoma | Solución |
| ------ | ------ |
| No hay entrada de audio | Asegúrate de que el reproductor envía su salida a **CABLE Input**. Concede el permiso de micrófono en el navegador y selecciona **CABLE Output** en **Configuración de audio**. |
| El efecto no funciona | Confirma que el interruptor principal, cada efecto y cualquier **Section** están en **ON**. Restablece los parámetros si es necesario. |
| No hay salida de audio | Revisa **Configuración de audio**. Si tu navegador no permite seleccionar un dispositivo de salida, comprueba que la salida predeterminada del sistema operativo y del navegador apunta a tu DAC/AMP. |
| Otros reproductores indican "CABLE Input en uso" | Asegúrate de que ninguna otra aplicación esté usando **CABLE Input**. |
| Las demás aplicaciones no suenan después de cerrar EffeTune | Tras usar **System Audio**, es posible que la salida predeterminada de Windows siga silenciada. Quita el silencio en la configuración de sonido de Windows. |

Los efectos que requieren WebAssembly muestran un aviso en la parte superior de su panel cuando no pueden funcionar. Activa **Usar el procesamiento de audio WebAssembly** en **Configuración de audio**. Si ya está activado, elige **Reiniciar audio** o vuelve a cargar EffeTune. El aviso desaparece cuando el efecto vuelve a funcionar.

### 2.5. Discrepancia de salida multicanal

EffeTune admite hasta 16 canales de procesamiento. Para escuchar con altavoces multicanal, haz coincidir **Canales de salida** en **Configuración de audio** con la disposición del dispositivo. Por ejemplo, configura ambos en 8 canales para una instalación 7.1 y usa las etiquetas del dispositivo para enrutar los canales traseros. En la web y con el controlador Estándar, la salida física normalmente se ajusta a los canales que reconoce el navegador. En Linux, el controlador Estándar puede usar una vía de salida alternativa de hasta ocho canales si se confirma un dispositivo PulseAudio con más canales. Los navegadores que solo permiten elegir la salida mediante un elemento de audio envían una señal estéreo al dispositivo seleccionado.

Para escuchar audio multicanal con auriculares estéreo, puedes seleccionar más canales de los que admite el dispositivo. EffeTune envía los canales en orden a partir del canal 1 y descarta los que el dispositivo no puede reproducir. [Speaker Virtualizer](plugins/spatial.md#speaker-virtualizer) combina el sonido envolvente en una señal para auriculares antes de la salida.

### 2.6. Solución de problemas de visualización {#display-troubleshooting}

En la aplicación de escritorio, **Usar aceleración por hardware** está activado de forma predeterminada. Si la ventana parpadea o deja de actualizarse, desactívalo en **Configuración > Configuración...** y reinicia EffeTune. Si los problemas de visualización se repiten, EffeTune lo desactiva y se reinicia automáticamente. Para volver a probarlo, activa la opción y reinicia la aplicación.

En un navegador, los gráficos 3D y Drums de Visualizer necesitan aceleración por hardware. Si aparece «La vista 3D no está disponible», abre la configuración del navegador, busca «aceleración» y activa la opción de aceleración por hardware (o de gráficos). Después, reinicia el navegador y vuelve a abrir Visualizer.

### 2.7. Cómo informar de un problema

Si el sonido se corta, guarda la información de diagnóstico mientras ocurre el problema, a ser posible antes de pulsar **Reiniciar audio**. Si ya lo has hecho, guarda los datos que queden. Al recargar la ventana se pierde su historial de actividad, y al reiniciar EffeTune se borra todo el historial. Si usas un controlador de audio nativo, reiniciar el audio también recarga la ventana.

En EffeTune 2.20.0, elige **Información de diagnóstico…** en **Ayuda** en la aplicación de escritorio, en **Configuración** en la web o en el menú **⋮** de la esquina superior derecha en el móvil. En la parte superior de la ventana aparece un resumen fácil de leer: el sistema operativo, el controlador y los dispositivos de audio, si se convierte la tasa de muestreo y la latencia de cada búfer. Debajo, pulsa **Mostrar el contenido del archivo** para revisar el informe detallado antes de guardarlo. Incluye los nombres de los dispositivos de audio seleccionados. EffeTune sustituye los nombres y las rutas que reconoce, pero pueden quedar algunos. Puedes editar el archivo de texto antes de adjuntarlo.

Abre un informe de error y arrastra el archivo al campo de descripción. Indica la hora local aproximada del fallo y qué hiciste cuando volvió el sonido, por ejemplo, traer la ventana al frente o pulsar un botón. Si usas una versión antigua o la extensión del navegador y el menú no está disponible, envía el informe sin archivo. [GitHub Issues](https://github.com/Frieve-A/effetune/issues)

---

## 3. Conexiones multicanal y hardware

### 3.1. HDMI + receptor AV
Configura la salida HDMI del PC según la disposición de altavoces del receptor y conéctala a un receptor AV. EffeTune puede enviar hasta 16 canales por un solo cable cuando el PC, el receptor y la conexión HDMI los admiten. Los receptores más antiguos pueden degradar la calidad del sonido o reasignar canales de manera inesperada.

### 3.2. Interfaces sin controladores multicanal (p.ej., MOTU M4)
Out 1‑2 y Out 3‑4 aparecen como dispositivos separados, impidiendo la salida de 4 canales. Soluciones alternativas:
- En la aplicación de escritorio para Windows, si el fabricante ofrece un controlador ASIO, elige **ASIO** en **Controlador**, dentro de **Configuración de audio**. Las salidas que el controlador ofrezca en conjunto, hasta 16 canales, funcionarán como un solo dispositivo.
- Usa **Voicemeeter** para combinar canales a través de ASIO.
- Usa **ASIO Link Pro** para exponer un dispositivo virtual de 4 canales (avanzado).

### 3.3. Retardo de canal y alineación temporal
Usa **MultiChannel Panel** o **Time Alignment** para retrasar canales en pasos de 10 µs (mínimo 1 muestra). Para alinear los altavoces frontales con altavoces traseros Bluetooth o inalámbricos cuya latencia medida sea mucho mayor, retrasa los canales frontales entre 100-400 ms; no es un valor habitual para corregir la distancia entre altavoces. La sincronización con el vídeo debe ajustarse en el reproductor.

### 3.4. Límite de 16 canales y expansión
Actualmente, EffeTune admite hasta 16 canales de salida.

---

## 4. Preguntas frecuentes

| Pregunta | Respuesta |
| ------ | ------ |
| ¿En qué dispositivos se puede usar la versión PWA? | Se puede usar en los principales entornos móviles y de escritorio, incluidos teléfonos y tablets Android, iPhone/iPad, Windows, macOS, Linux y ChromeOS. Al ser una PWA, no es una aplicación nativa específica de cada dispositivo, sino que funciona en el navegador; el método de instalación, la selección de dispositivos de entrada/salida de audio y los formatos de música compatibles dependen del navegador y del sistema operativo. |
| No puedo instalar la versión PWA | Usa el botón **Instalar versión PWA** del sitio de EffeTune o, en la versión web, abre el menú de engranaje de la esquina superior derecha y elige **Instalar aplicación**. Si la opción no aparece, en Android o PC abre EffeTune con Chrome o Edge. En iPhone/iPad, ábrelo con Safari y usa el menú Compartir para añadirlo a la pantalla de inicio. En navegadores integrados en otras aplicaciones, navegación privada o navegadores antiguos, puede que la opción de instalación no aparezca. |
| ¿Cómo actualizo la aplicación web/PWA? | Abre el menú del engranaje de la esquina superior derecha y elige **Buscar actualizaciones**. Cuando una notificación indique que la actualización está lista, elige **Actualizar ahora** cuando puedas interrumpir la reproducción. EffeTune guarda los ajustes actuales de los efectos, detiene el audio y se vuelve a cargar. Al iniciar la aplicación actualizada, aparece un mensaje de confirmación. |
| ¿Dónde puedo ver el número de versión de EffeTune? | En la vista móvil, abre el menú **…** de la esquina superior derecha y elige **Acerca de**. En la aplicación de escritorio, elige **Ayuda > Acerca de**. |
| ¿Entrada surround (5.1ch, etc.)? | La API Web Audio limita la entrada a 2 canales. La salida y los efectos admiten hasta 16 canales. |
| ¿Longitud recomendada de la cadena de efectos? | Usa tantos efectos como permita tu CPU sin causar cortes o alta latencia. |
| ¿Cómo obtener la mejor calidad de sonido? | Ajusta la **Tasa de muestreo** de EffeTune a 96 kHz, empieza con ajustes de efectos sutiles y vigila el margen con **Level Meter**. Si hay cortes, reduce primero los efectos exigentes o el número de efectos activos y baja la tasa solo si sigue siendo necesario. Añade **Brickwall Limiter** si hace falta. |
| ¿Funciona con cualquier fuente? | Sí. Con **Audio de una aplicación** (si está disponible en el Mac), **System Audio** (aplicación de escritorio para Windows) o un dispositivo de audio virtual puedes procesar el streaming y el sonido de otras aplicaciones, y con una entrada de audio, el de equipos físicos. |
| ¿Puede EffeTune reproducir contenido protegido por DRM? | No de forma directa. EffeTune procesa audio, mientras que el contenido protegido está pensado para reproducirse únicamente en entornos autorizados por su proveedor y puede no estar disponible para aplicaciones de procesamiento de audio de terceros. Usa la aplicación o el sitio web oficial del proveedor y respeta sus condiciones y los métodos de salida de audio admitidos. EffeTune no elimina ni elude la protección del contenido. |
| ¿Puedo usar solo el reproductor de archivos de música, sin entrada de audio? | Sí. Si al iniciar EffeTune el sonido del micrófono se filtra a los auriculares, elige **Ninguno (solo reproductor de archivos de música)** en **Dispositivo de entrada:** dentro de **Configuración de audio**. EffeTune mantiene la cadena de efectos activa con una fuente silenciosa, por lo que el reproductor y los efectos generadores de señal como **Oscillator** siguen funcionando. Si seleccionas una entrada de audio, puedes procesar el sonido de equipos externos conectados mediante una interfaz de audio USB o comprobar la señal de entrada con **Spectrum Analyzer**. |
| ¿La aplicación web móvil puede procesar el audio de otras aplicaciones? | Normalmente no. Los navegadores móviles no ofrecen una entrada de loopback general para el audio de otras aplicaciones, por lo que en móvil EffeTune se usa principalmente con el reproductor integrado. |
| ¿Qué formatos de archivo de música admite? | Depende de la capacidad de decodificación de audio del navegador y del sistema operativo. Como referencia, MP3, WAV y AAC/M4A suelen funcionar en muchos entornos; FLAC, OGG/Vorbis y Opus/WebM varían según el entorno. La aplicación de escritorio para macOS convierte automáticamente los archivos Apple Lossless (ALAC) en formato M4A/MP4 para reproducirlos. EffeTune también puede reproducir el audio de archivos de vídeo MP4, M4V, MOV, MKV, WebM y 3GP, y el elemento **Video** de Visualizer puede mostrar su imagen; la reproducción depende del códec de audio interno, y AAC es la opción compatible más habitual. Si un archivo no se reproduce, prueba con MP3, AAC/M4A o WAV. |
| ¿Puedo reproducir varios archivos de música? | Sí. Usa **Abrir archivos de música** y, en el selector de archivos estándar del dispositivo, elige varios archivos antes de abrirlos; se cargarán como una lista de reproducción. Que sea posible seleccionar varios archivos o todos los archivos de una carpeta depende del dispositivo, el navegador y el selector de archivos. |
| ¿Qué hace la Biblioteca musical? | Indexa las carpetas de música seleccionadas para que puedas explorar y buscar por pista, álbum, artista, género o subcarpeta directa, y reproducir los resultados en EffeTune. Guarda los metadatos de la biblioteca y las listas de reproducción en la aplicación, no en los archivos de audio. |
| ¿Dónde está disponible la Biblioteca musical? | La aplicación de escritorio incluye el escáner completo de carpetas. Los navegadores Chromium usan File System Access cuando está disponible. Safari y Firefox usan una importación alternativa, por lo que puede ser necesario volver a seleccionar carpetas o archivos tras recargar o perder permisos. |
| ¿Cómo actualizo o reconecto carpetas de la Biblioteca musical? | Usa **Volver a escanear la biblioteca musical** después de añadir, eliminar o editar archivos. Si una carpeta indica que falta el acceso, usa su botón **Reconectar** y concede de nuevo acceso a la misma carpeta. |
| ¿Qué formatos de listas de reproducción puede importar o exportar la Biblioteca musical? | La Biblioteca musical puede importar listas M3U, M3U8, PLS y XSPF, y exportar listas M3U8 o XSPF. |
| ¿La Biblioteca musical modifica mis archivos de audio? | No. El escaneo, la lectura de metadatos, la caché de carátulas, la edición de listas y la reproducción se mantienen dentro de la aplicación y nunca modifican los archivos de audio en disco. |
| No puedo seleccionar el dispositivo de salida en la aplicación web | Depende de la compatibilidad del navegador y de los permisos. Usa Chrome/Chromium en una página segura o configura el DAC/AMP que quieras usar como salida predeterminada en el sistema operativo o el navegador. |
| ¿Por qué la Tasa de muestreo cambió a otro valor? | La pantalla de ajustes muestra 96 kHz como valor predeterminado de la Tasa de muestreo, pero antes de que guardes un ajuste la aplicación puede iniciarse con el valor predeterminado del sistema operativo o del navegador. En la versión web, si el navegador o el dispositivo rechazan 96 kHz u otro valor no admitido, EffeTune usa una tasa disponible. Comprueba la tasa efectiva que muestra la aplicación. |
| ¿Por qué se ha puesto rojo el indicador de tasa de muestreo y canales? | EffeTune detectó que el procesamiento de los efectos activados no terminó a tiempo para funcionar en tiempo real. El aviso rojo desaparece unos 10 segundos después de que el procesamiento se recupere. Reduce el número de efectos activados. |
| ¿El reproductor web recuerda la lista de reproducción? | Se guardan los ajustes de repetición y aleatorio, pero la selección normal de archivos no se restaura tras recargar debido a las restricciones del navegador. |
| ¿Se puede reproducir en móvil con la pantalla apagada? | Depende del navegador y no se puede garantizar, especialmente en iOS. En entornos compatibles se usa Wake Lock, pero la reproducción en segundo plano no está garantizada. |
| ¿En qué se diferencian los modos de ahorro de energía de EffeTune? | Abre **Configuración > Ahorro de energía** (aplicaciones Web/PWA y de escritorio). **Prioridad al procesamiento en segundo plano** mantiene activo el procesamiento de la entrada externa durante el silencio. En la aplicación de escritorio, también evita que Windows limite el procesamiento de audio para ahorrar energía y que macOS suspenda la aplicación mientras se reproduce sonido. **Ahorro de energía equilibrado (Predeterminado)** reduce el DSP y las actualizaciones visuales durante el silencio y mantiene conectada la entrada de audio seleccionada. **Máximo ahorro de energía** además libera la entrada de audio cuando permanece en silencio en segundo plano, o sin usar en el modo Reproductor, durante el tiempo configurado. Para reactivar una entrada que se haya desconectado, como la de un micrófono, abre EffeTune y elige **Reanudar el procesamiento de audio** (o **Reanudar la entrada de audio**) en el menú. En macOS, **Audio de una aplicación** se reconecta automáticamente cuando la aplicación elegida inicia una nueva reproducción por la misma salida estéreo que EffeTune. Mientras la entrada **System Audio** está liberada, las demás aplicaciones suenan directamente por la salida predeterminada de Windows hasta que reanudes. |
| ¿Qué hace “Omitir el DSP de visualización cuando esté oculto”? | Está activado de forma predeterminada. Cuando los gráficos del analizador no están visibles (por ejemplo, al explorar la Biblioteca musical, usar el Reproductor mini, durante una prueba de doble ciego o con la ventana minimizada), EffeTune omite los efectos Analyzer para ahorrar CPU sin cambiar el sonido. Desactívalo si el historial del analizador debe seguir actualizándose en segundo plano. |
| ¿Qué hace “Sincronizar elementos visuales con el audio”? | Alinea los gráficos y medidores con el sonido que escuchas. Está desactivado de forma predeterminada porque puede añadir latencia de audio (no disponible en la extensión de navegador). Con dispositivos Bluetooth o similares, los gráficos pueden seguir algo desfasados. |
| ¿Qué cambian “Umbral de silencio” y “Detener la entrada de audio después de”? | **Umbral de silencio** (-90 a -20 dBFS en pasos de 10 dB) establece el nivel por debajo del cual el audio se trata como silencio; con un valor más bajo es menos probable que los pasajes suaves se traten como silencio. En **Máximo ahorro de energía**, **Detener la entrada de audio después de** (1/5/15 minutos o **Nunca**) define cuánto tiempo debe permanecer la entrada en silencio en segundo plano, o sin usar en el modo Reproductor, antes de que EffeTune la libere. |
| ¿“Prioridad al procesamiento en segundo plano” garantiza el procesamiento con la versión Web/PWA oculta? | No. Evita que EffeTune suspenda el procesamiento de la entrada externa durante el silencio, pero el navegador o el sistema operativo aún pueden limitar o suspender pestañas en segundo plano. |
| ¿Costo de receptor AV vs. interfaz? | Reutilizar un receptor AV con HDMI es simple. Para configuraciones centradas en PC, una interfaz multicanal más amplificadores pequeños ofrece buen costo y calidad. |
| No hay sonido de otras aplicaciones justo después de instalar VB-CABLE | La salida predeterminada del sistema operativo se cambió a **CABLE Input**. Vuelve a cambiarla en la configuración de sonido. |
| Solo los canales 3+4 cambian de volumen después de dividir | Coloca un efecto **Volume** después del divisor y ajusta **Channel** en 3+4. Si se coloca antes, todos los canales cambian. |
| ¿Por qué un IR Reverb compartido suena seco o indica que falta la IR? | Las URL y los preajustes guardan solo el ID de contenido de la IR, no el archivo de audio. Importa el archivo original exacto para volver a enlazarlo automáticamente, o elige un sustituto en **Biblioteca de respuestas al impulso**. Comprueba también **Dry** y **Dry Level**: si falta la IR, no se genera señal wet. |
| ¿Cómo puede otra persona reproducir mi resultado de IR Reverb? | Comparte el preajuste o la URL junto con el archivo IR original y su información de fuente/licencia. El destinatario debe importar el archivo sin cambios; bytes idénticos producen el mismo ID. Iguala también la frecuencia de muestreo, la selección de canales de salida y los ajustes de IR Reverb. |

---

## 5. Respuesta de frecuencia y corrección de sala

### 5.1. Importación de ajustes de AutoEQ a 15Band PEQ
Puedes importar ajustes de ecualizador AutoEQ directamente desde el botón en la parte superior derecha. Si prefieres diseñar la corrección a partir de la curva de medición de tus auriculares, busca su modelo en [Headphone EQ](plugins/eq.md#headphone-eq).

### 5.2. Pegado de ajustes de corrección de medición
Copia los ajustes de 5Band PEQ desde la página de medición y pégalos en la vista **Effect Pipeline** usando **Ctrl+V** o el menú.

### 5.3. Uso de una medición multicanal con Room EQ
En la página de medición, selecciona los canales individuales que quieras en **Canal de salida** para medirlos en una sola sesión. Después de guardar, Room EQ muestra una entrada independiente para cada canal, como `Nombre de la medición [Ch 1]`, en las listas **Measurement Ch 1**, **Measurement Ch 2** y las demás listas específicas de canal. En cada lista **Measurement Ch**, selecciona la entrada que corresponda a ese canal de salida. Room EQ no asigna canales automáticamente.

Usa **Copiar ajustes PEQ por canal** cuando quieras pegar una corrección estática de la respuesta de frecuencia en **Effect Pipeline**. Usa Room EQ cuando quieras una corrección de sala por canal basada en respuestas al impulso.

---

## 6. Consejos para la operación de efectos
* El flujo de señal es de arriba a abajo.
* Usa el efecto **Matrix** para conversiones como 2→4ch o 16→2ch (ajusta **Channel = All** en el enrutamiento de bus).
* Gestiona el nivel, el silencio y el retardo para hasta 16 canales con **MultiChannel Panel**.
* Para un envío/retorno de reverberación multicanal, usa **Matrix** para copiar los canales de origen deseados a un bus libre, coloca **IR Reverb** en ese bus con **Dry** desactivado y **Wet Level** en 0 dB, y usa las ganancias de Matrix como niveles de envío. Enruta el bus wet de vuelta solo a los canales de salida deseados para no duplicar la señal dry original.

---

## 7. Enlaces de referencia
* [Cómo informar de un problema (GitHub Issues)](https://github.com/Frieve-A/effetune/issues)
* EffeTune Desktop: <https://github.com/Frieve-A/effetune/releases>
* Versión web de EffeTune: <https://effetune.frieve.com/effetune.html>
* Medición de respuesta en frecuencia: <https://effetune.frieve.com/features/measurement/measurement.html>
* VB-CABLE: <https://vb-audio.com/Cable/>
* Voicemeeter: <https://vb-audio.com/Voicemeeter/>
* ASIO Link Pro (versión fija no oficial): busca "ASIO Link Pro 2.4.1"

ASIO is a registered trademark of Steinberg Media Technologies GmbH.

[← Volver al README](README.md)

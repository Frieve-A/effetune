---
title: "Ajuste acústico de la sala - EffeTune"
description: "Compara posiciones de altavoces, asientos y tratamientos acústicos, y traslada el resultado a tu sala con distancias medibles."
lang: es
---

# Ajuste acústico de la sala

Abre **Ajuste acústico de la sala** en los ajustes para probar una distribución antes de mover los muebles. Si faltan graves en el asiento principal, compara qué ocurre al adelantar el sofá o al desplazar los dos altavoces. Para empezar basta una cinta métrica.

Usa la colocación para suavizar las caídas profundas de graves y Room EQ para reducir los picos que queden. [Room EQ](plugins/eq.md#room-eq)

## Dibuja la sala

Si hay una sala guardada, se abre automáticamente. Pulsa Esc en el asistente para salir sin añadir una sala.

Ponle un nombre a la sala nueva para encontrarla después en el menú **Proyecto**. Si el nombre ya está en uso, EffeTune le añade un número.

Si la sala es irregular o tiene forma de L, empieza por el rectángulo más grande que quepa entre las paredes e incluya los altavoces. Introduce su anchura, profundidad y altura del techo. Después, añade el espacio restante con «**Añadir espacio**» en la pestaña **Sala**.

Elige centímetros o pulgadas e introduce el ancho, el fondo y la altura del techo, medidos por el interior. La pared de los altavoces queda arriba en el plano. Si el techo es inclinado, el dibujo indica dónde medir la altura mínima y máxima. Al cambiar la forma o la orientación, se actualizan la cumbrera o el borde más alto y el sentido de la pendiente. Elige el uso de la sala y el tipo de vivienda. Después puedes ajustar la estructura y los materiales en **Sala**. Si hay un espacio contiguo sin tabique, introduce su ancho y fondo para incorporarlo al plano en L.

Antes de terminar, puedes introducir las distancias de un altavoz y del asiento principal a las paredes. Desactiva **Mantener la simetría de los altavoces** para indicar por separado las distancias de cada altavoz a las paredes. Pulsa **Usar posiciones iniciales** para omitir este paso.

En **Sala**, elige **Planta** para editar el contorno de la sala, las puertas y las ventanas. Arrastra desde el interior de la sala para moverla entera sin cambiar su forma. Arrastra una pared para desplazarla en paralelo. Para añadir un vértice, haz doble clic en la pared o mantenla pulsada y elige **Añadir vértice**. También puedes seleccionar la pared y elegir **Añadir vértice** en **⋯** o **Insertar vértice** en el inspector. Los muebles se ven atenuados como referencia. Para moverlos, cambia a **Colocación de objetos**. Los nombres de las paredes siguen la dirección de escucha desde el asiento principal hacia los altavoces.

El **Plano de techo** muestra los planos que forman el techo y la dirección de sus pendientes. Selecciona un plano para ajustar su altura y pendiente. Si está inclinado, arrastra la línea de referencia para desplazarla o uno de sus extremos para girarla. En sección, en alzado o en 3D puedes seleccionar las superficies visibles para comprobar sus alturas. En el plano de techo o en alzado, arrastra la cumbrera hacia arriba o hacia abajo para modificar las dos vertientes.

Añade volúmenes de aire para huecos o techos elevados, y sólidos para vigas, columnas o plataformas. Elige los materiales de cada superficie, sitúa puertas, ventanas y grandes aberturas, e indica cuánto mobiliario pequeño hay. Estos datos influyen en las reflexiones y la reverberación. En 3D, las ventanas tienen cristal y marco, las puertas tienen manilla y los huecos dejan ver al otro lado de la pared. La opción **Volver a crear desde plantilla…** sustituye la geometría de la sala. Puedes deshacerlo.

## Registra la distribución y prueba cambios

Selecciona **Actual** y abre **Colocación de objetos** para colocar el par estéreo, los subwoofers, los asientos, los muebles y los tratamientos existentes. Ajusta la altura de los oídos, la orientación e inclinación de los altavoces y la frecuencia de cruce con el subwoofer. Fija paneles a paredes o techos, alfombras al suelo y trampas de graves a esquinas. Elige el soporte, la posición sobre la superficie o a lo largo de la arista, las dimensiones, el giro y la cámara de aire. Si modificas la superficie, el objeto la sigue. Comprueba su posición si eliminas el soporte.

Escribe el nombre en **Buscar objetos** o filtra por **Categoría**, elige un objeto y pulsa **Añadir**. Para desviar una reflexión lateral, coloca un **Reflector** cerca del punto de reflexión. Mantén la opción **Colocación libre** y ajusta **Giro** e **Inclinación** mientras observas **Primeras reflexiones**. Si fijas el panel a la pared, seguirá paralelo a ella al girarlo. La predicción tiene en cuenta el espacio bajo las mesas y entre las baldas del estante de audio. La absorción y la dispersión de los paneles se estiman. Los listones y el relieve de los difusores ayudan a identificarlos en 3D.

Selecciona un mueble y ajusta **Giro** para orientarlo en horizontal, **Inclinación** para inclinarlo hacia delante o hacia atrás e **Inclinación lateral** para inclinarlo hacia los lados. También puedes arrastrar los tres aros de la vista 3D. Si el mueble está apoyado en el suelo, su altura se ajusta al girarlo para mantener el contacto. Si lo elevas primero, el centro de la base se mantiene a la altura indicada.

Selecciona un subwoofer para ajustar **Alineación temporal**, **Ganancia (dB)** y **Polaridad**. La alineación **Automática** sincroniza la llegada del sonido con los altavoces principales en el asiento principal. Elige **Manual** para introducir el **Retardo (ms)** de tu equipo. Una ganancia superior a 0 dB aumenta el nivel del subwoofer. Selecciona **Invertida** si has invertido su polaridad. Los ajustes se aplican a las predicciones de ambas distribuciones. Configura el equipo por separado.

Si apuntas los altavoces al asiento principal, seguirán orientados hacia él cuando lo muevas. Usa **Desviación de orientación** para afinar el giro. Ajusta **Radiación del altavoz** según tus altavoces. Elige **Altavoz de caja** para un recinto convencional, **Omnidireccional** si radia en todas direcciones o **Dipolo** si radia en fase opuesta hacia delante y hacia atrás.

Cambia a **Plan** antes de ensayar otro emplazamiento o añadir objetos. La forma de la sala, las dimensiones y los materiales se comparten entre ambas distribuciones. El proyecto se guarda automáticamente en este dispositivo. En **Acciones del proyecto**, elige **Duplicar** para crear una copia. También puedes exportar o importar un archivo.

El selector **Actual** / **Plan** indica qué distribución editas. Cambiar de pestaña conserva esa selección. Desactiva un objeto en la lista para excluirlo de esa distribución sin perder sus ajustes. Los altavoces y el asiento principal deben seguir activos. Puedes mover y girar cada altavoz por separado, incluso en diagonal respecto a la pared. Selecciona ambos y arrástralos juntos para conservar la separación.

En 2D, elige en **Ajuste a cuadrícula** una medida, una fracción de un módulo o **Personalizada**. Los puntos indican la cuadrícula. Mantén Alt para mover libremente.

| Acción | Control |
|---|---|
| Localizar una sala o un objeto | Pasa el cursor por una fila de la lista **Geometría de la sala** u **Objetos** para resaltar la sala o el objeto correspondiente en los planos y en la vista 3D. La selección actual se mantiene. |
| Seleccionar | Haz clic o toca para seleccionar. Para añadir o quitar un objeto de la selección, haz clic con Mayús o activa **Selección múltiple** y tócalo en el dibujo o en la lista. Con el ratón, arrastra desde un espacio vacío para dibujar un marco de selección. En 2D, también puedes hacerlo con un dedo si **Selección múltiple** está activada. Toca un espacio vacío para borrar la selección. Si hay objetos superpuestos, haz clic con Ctrl/Cmd para recorrerlos o elige uno en la lista. Puedes arrastrar el objeto seleccionado aunque haya otro delante. |
| Mover o redimensionar | Arrastra el objeto o sus tiradores con el ratón o con un dedo. Para mover varios objetos a la vez, arrastra uno de los seleccionados. Mayús mantiene las proporciones, Ctrl/Cmd fija el centro y Alt desactiva el ajuste automático. Con la cuadrícula desactivada, arrastra con Alt para duplicar los objetos que lo permitan. En una pantalla táctil, elige **Duplicar** en el menú de edición y arrastra la copia. Las flechas desplazan un paso de cuadrícula, o 1 cm sin cuadrícula. Mayús multiplica el paso por diez. |
| Girar o introducir medidas | Arrastra el tirador de giro con el ratón o con un dedo. Mayús ajusta el giro a intervalos de 15°. Introduce en el inspector las posiciones, dimensiones, ángulos y distancias exactas a las paredes. |
| Cambiar de vista | La planta muestra la posición horizontal y los alzados muestran la altura. Mueve o gira la línea de sección sobre la planta para ver un corte. En 3D, arrastra con el botón derecho para girar la vista. En una pantalla táctil, arrastra con un dedo desde un espacio vacío o activa **Orbitar** (↻) para arrastrar desde cualquier punto. Elige **Desde el asiento** para mirar desde el asiento principal y **Restablecer vista** para volver a la perspectiva estándar seleccionada. |
| Recorrer el dibujo | En 2D, arrastra con el botón derecho o usa la rueda para desplazar la vista. Con Mayús y la rueda te desplazas en horizontal. En 3D, mantén Mayús y arrastra con el botón derecho para desplazar la vista, o usa la rueda para ajustar el zoom. En cualquier vista puedes arrastrar con el botón central, con Espacio pulsado o tras elegir **Desplazar vista**. Si no hay nada seleccionado, usa las flechas y pulsa Mayús para avanzar más. Ctrl/Cmd con la rueda ajusta el zoom alrededor del puntero. En una pantalla táctil, arrastra en 2D desde un espacio vacío con un dedo y **Selección múltiple** desactivada, o arrastra con dos dedos en cualquier vista. Separa o junta los dedos, o usa **+** y **−**, para cambiar el zoom. Pulsa **Ajustar a la vista** para ver el dibujo entero. Los atajos de teclado son +, − y 0. |
| Abrir el menú de edición | Haz clic con el botón derecho en un objeto o parte de la sala, o mantenlo pulsado. Pulsa **⋯** en la barra de herramientas para abrir el menú de la selección actual. |
| Copiar, eliminar o deshacer | En **Colocación de objetos**, usa el menú de edición para copiar, cortar, pegar, duplicar o seleccionar todo. Los atajos son Ctrl/Cmd+C, X, V, D y A, respectivamente. Puedes pegar los objetos copiados después de abrir otro proyecto. Para quitar un objeto o parte de la sala que se pueda eliminar, usa el menú de edición o pulsa Supr. Usa **Deshacer** y **Rehacer** en la barra de herramientas o pulsa Ctrl/Cmd+Z o Ctrl/Cmd+Y. |

## Lee la predicción

Selecciona un objeto móvil. Los colores del mapa indican cuánto cambia la puntuación respecto a la posición actual. La leyenda indica qué extremo de la escala es mejor. El contorno punteado delimita el margen de movimiento y la ★ señala el mejor lugar dentro de él. Las celdas atenuadas quedan fuera de ese margen. Las celdas sin color no cumplen las reglas de colocación y la leyenda indica el motivo más común cuando se conoce. En un par simétrico, el mapa evalúa desplazamientos en espejo. El sofá se evalúa junto con sus asientos. En la barra de herramientas de la vista, elige **Fina** en **Malla** para ganar detalle a cambio de tardar más en calcular. Los muebles macizos usan una cuadrícula más gruesa. Usa un alzado para comparar alturas.

La vista **Primeras reflexiones** muestra la superficie donde rebota el sonido, su retardo y su nivel. En el gráfico **Reflexiones**, pasa el cursor por una línea vertical de la distribución que estás viendo para resaltar el recorrido de esa reflexión en la planta y en la vista 3D.

La vista **Mapa de asientos** compara los graves con el asiento principal. Selecciona un modo en **Decaimiento de graves** para localizar sus máximos de presión y consultar el nivel relativo en el asiento principal. Si la predicción identifica la dirección de una resonancia prolongada, selecciona la explicación para abrir su mapa de presión.

Elige un asiento y una fuente en **Respuesta** para localizar los valles en graves. Compara las posiciones de escucha en **Asientos**. En **Reflexiones** puedes ver de qué superficie viene cada reflexión y cuánto tarda en llegar. Consulta **Reverberación** para comparar los tiempos de decaimiento por bandas y **Decaimiento de graves** para identificar las notas graves que tardan en extinguirse.

En **Respuesta** y **Asientos**, elige **Canales** en **Comparar** y después **Actual** o **Plan** en **Distribución**. Las curvas izquierda y derecha usan la misma escala. Cuanto mayor sea la separación vertical a una frecuencia, mayor será la diferencia de nivel. Elige **Distribuciones** para comparar la misma fuente en ambas distribuciones.

Para oír cómo cambia la duración de las notas graves al mover el sofá, compara **Actual** y **Plan** con la misma música en [Room Tuning Reverb](plugins/reverb.md#room-tuning-reverb).

En el gráfico de predicción, elige una medición guardada en **Superponer medición**. Los gráficos de respuesta muestran la curva guardada en el eje de dB de la derecha para que puedas comparar su forma. Para analizar reflexiones y decaimiento se necesita una respuesta al impulso guardada. Si hay varios puntos, elige el **Punto de medición**. En esos gráficos coinciden las escalas de ambos lados. La predicción de las reflexiones toma como referencia el sonido directo. La curva medida muestra la energía en intervalos de unos 0,1 ms respecto al pico de referencia, que suele corresponder al sonido directo. La reverberación se estima por octavas y el decaimiento de graves por tercios de octava. Si falta un punto, la señal útil era insuficiente para estimar el tiempo de decaimiento.

### Supuestos y límites de la predicción

En graves se calcula cómo se combinan las ondas sonoras en la sala según su geometría. En torno a la frecuencia de transición, el cálculo pasa gradualmente a una estimación basada en las trayectorias de las reflexiones y en un modelo estadístico de la reverberación. Esa estimación suaviza los picos y valles más finos, por lo que la curva de **Respuesta** puede parecer plana, por ejemplo por encima de 200 Hz. Cuando se muestra todo el rango de frecuencias, la franja vertical sombreada señala la transición. La banda que sigue cada curva muestra cuánto cambia la predicción al variar ligeramente las dimensiones, las posiciones y el amortiguamiento en el modelo.

- La **Caída más profunda en graves** es el punto más bajo de la respuesta del asiento principal respecto a las frecuencias cercanas. Cuanto más se acerca a 0 dB, menos pronunciada es la caída.
- La **Variación entre asientos** mide cuánto cambian los graves de una posición de escucha a otra. Cuanto menor es el valor, más parecidos son los graves entre los asientos.
- El indicador **Reflexiones tempranas respecto al sonido directo** compara el nivel combinado de las primeras reflexiones que llegan al asiento principal en los 20 ms posteriores al sonido directo con el nivel de ese sonido. Un valor negativo indica que las reflexiones se oyen a un nivel inferior al del sonido directo. Cuanto menor es el valor, más débiles son las reflexiones.
- El **Tiempo de reverberación** estima cuánto tarda el sonido en bajar 60 dB. En un salón, el objetivo es de 0,30 a 0,60 s. En una sala de escucha dedicada, el objetivo también depende del tamaño.
- La **Diferencia izquierda-derecha** compara las distancias y los ángulos de ambos altavoces respecto al asiento principal. Una diferencia menor indica una disposición más simétrica.
- La **Anchura de la zona de escucha óptima** estima el margen para mover la cabeza hacia los lados en el asiento principal mientras el centro de la imagen estéreo se mantiene casi en el mismo lugar. Una zona más ancha te da más margen para moverte. La zona puede ampliarse al reducir el ángulo que forman los altavoces vistos desde el asiento principal. Para calcular la puntuación, se toma como límite la anchura que daría una disposición de 60° a la misma distancia. A corta distancia, ni siquiera una disposición de 60° alcanza la puntuación máxima. Alejarte de los altavoces puede ampliar la zona.
- La **Puntuación global** pondera cada predicción según la importancia que le asignes en **Optimizar**. Compara solo puntuaciones de la misma sala y con los mismos ajustes de importancia. Las puntuaciones de **Cambios realizados** reflejan los ajustes que había al registrarlas. Comprueba los cambios importantes con una medición en la sala real.

## Lleva el plan a la práctica

En **Optimizar**, elige un ajuste predefinido en **Objetivo** para asignar de una vez la importancia de los seis indicadores. Usa los deslizadores para ajustar cada uno de 0 a 100. Cuanto mayor sea el valor, más influye ese indicador en la puntuación global. Cuando cambies estos ajustes, vuelve a buscar candidatos.

Define cuánto se puede mover cada objeto. Fija lo que deba permanecer en su sitio. El movimiento limitado busca cerca de la posición actual y el libre explora toda la sala. Permite cambios de altura con límites realistas y reserva zonas de paso. **Mantener la simetría de los altavoces** se aplica al mapa de colocación y a las recomendaciones. Los ajustes manuales son independientes.

Elige **Crear plan recomendado** para aplicar la mejor propuesta y pasar a **Plan**. Para comparar opciones, elige **Buscar candidatos** en **Optimizar** y previsualiza uno antes de aplicarlo. Si permites añadir objetos, la aplicación comprueba si los paneles absorbentes, las trampas de graves u otros tratamientos mejoran la puntuación global, incluso cuando el tiempo de reverberación ya está dentro del intervalo objetivo. Puede proponer solo estas mejoras sin mover nada. Elige **Solo mover objetos existentes** si quieres usar solo lo que ya tienes. Si aún falta absorción, la aplicación indica cuántos paneles adicionales se necesitan aproximadamente. La estimación se basa en el tamaño y la capacidad de absorción del panel sugerido. Si no se sugiere ningún panel, se toma como referencia el panel predeterminado.

Con **Permitir añadir y retirar objetos**, la aplicación compara la absorción y la difusión en los puntos de primera reflexión y prueba cortinas a medida para las ventanas. Si el tiempo de reverberación es demasiado corto, también prueba reflectores en paredes absorbentes. Puede sugerir retirar un panel o una alfombra sin fijar si mejora la puntuación global. Al aplicar la propuesta, el objeto se desactiva en **Plan** y se conserva en **Actual**.

Revisa qué mueve cada propuesta y lee la breve explicación del principal problema previsto. Una mejora resulta más fiable si se mantiene con las variaciones evaluadas. Las sugerencias de tratamiento incluyen dimensiones y lugar de instalación. Usa **Aplicar hasta este paso** en una sugerencia posterior para aplicar también las anteriores.

Usa **Mostrar en el plano** en un paso de **Plan** para ver los objetos y dónde van. Sigue las distancias, los ángulos y las indicaciones de montaje. Cada predicción incluye los cambios hasta ese paso y la última coincide con el **Plan**. La ficha indica el cambio de puntuación y los indicadores que empeoran. El gráfico muestra cuánto aporta el siguiente paso. Pulsa **Completar y actualizar Actual** para actualizar **Actual**. Si has llegado a otra posición, usa **Introducir posición real** al completar el paso. Elige **Cancelar este paso** para retirarlo del **Plan**. En **Cambios realizados** se guardan la fecha, el resumen y las puntuaciones del trabajo completado.

En **Acciones del proyecto**, elige **Exportar hoja de trabajo** para guardar un archivo HTML con la planta, los pasos numerados, las distancias y los objetos que hay que añadir. Ábrelo en el navegador y elige **Imprimir** para imprimirlo en papel o guardarlo como PDF. Si las instrucciones son largas, se reparten automáticamente en varias páginas. Usa **Copiar imagen del plano** para copiar la planta por separado.

## Verificar con una medición

Después de los pasos en **Plan**, elige **Verificar con una medición** para asignar un resultado al asiento y a la fuente correspondientes y comparar las curvas. Coloca el micrófono según las distancias a las paredes y la altura de los oídos que se indican. Para medir de nuevo, elige **Abrir Medición acústica** en esos mismos controles. Guarda el resultado y pulsa **Volver a Ajuste acústico de la sala**. Se abrirá el mismo proyecto con la nueva medición seleccionada para asignarla.

Si la medición incluye una respuesta impulsional, usa **Calibrar materiales** para ajustar la absorción estimada. La tabla muestra **Antes de calibrar**, **Medición** y **Después de calibrar** para cada banda de frecuencias. [Medición acústica](measurement.md)

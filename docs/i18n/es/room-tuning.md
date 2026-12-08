---
title: "Ajuste acústico de la sala - EffeTune"
description: "Compara posiciones de altavoces, asientos y tratamientos acústicos, y traslada el resultado a tu sala con distancias medibles."
lang: es
---

# Ajuste acústico de la sala

Abre **Ajuste acústico de la sala** en los ajustes para probar una distribución antes de mover los muebles. Si faltan graves en el asiento principal, compara qué ocurre al adelantar el sofá o al desplazar los dos altavoces. Para empezar basta una cinta métrica.

## Dibuja la sala

Introduce las dimensiones interiores de la zona de escucha. Para un techo inclinado, mide las alturas mínima y máxima. Indica el uso de la sala, si comunica con otra estancia sin pared y cómo están construidas las paredes. Cuando hay una estancia abierta, el modelo inicial tiene forma de L. Ajusta las medidas del tramo que sobresale.

En **Sala**, elige **Planta** para editar el contorno de la sala, las puertas y las ventanas. Arrastra una pared para desplazarla en paralelo o haz doble clic para añadir un vértice. Los muebles se ven atenuados como referencia. Para moverlos, cambia a **Distribución**.

El **Plano de techo** muestra los planos que forman el techo y la dirección de sus pendientes. Selecciona un plano para ajustar su altura y pendiente. Si está inclinado, arrastra la línea de referencia para desplazarla o uno de sus extremos para girarla. En sección, en alzado o en 3D puedes seleccionar las superficies visibles para comprobar sus alturas. En el plano de techo o en alzado, arrastra la cumbrera hacia arriba o hacia abajo para modificar las dos vertientes.

Añade volúmenes de aire para huecos o techos elevados, y sólidos para vigas, columnas o plataformas. Elige los materiales de cada superficie, sitúa puertas, ventanas y grandes aberturas, e indica cuánto mobiliario pequeño hay. Estos datos influyen en las reflexiones y la reverberación. La opción **Volver a crear desde plantilla…** sustituye la geometría de la sala. Puedes deshacerlo.

## Registra la distribución y prueba cambios

Selecciona **Actual** y abre **Distribución** para colocar el par estéreo, los subwoofers, los asientos, los muebles y los tratamientos existentes. Ajusta la altura de los oídos, la orientación e inclinación de los altavoces y la frecuencia de cruce con el subwoofer. Fija paneles a paredes o techos, alfombras al suelo y trampas de graves a esquinas. Elige el soporte, la posición sobre la superficie o a lo largo de la arista, las dimensiones, el giro y la cámara de aire. Si modificas la superficie, el objeto la sigue. Comprueba su posición si eliminas el soporte.

Cambia a **Plan** antes de ensayar otro emplazamiento o añadir objetos. La forma de la sala, las dimensiones y los materiales se comparten entre ambas distribuciones. El proyecto se guarda automáticamente en este dispositivo. En el menú **Proyecto**, elige **Duplicar** para crear una copia. También puedes exportar o importar un archivo.

| Acción | Control |
|---|---|
| Seleccionar | Haz clic. Mayús añade o quita objetos. Arrastra desde un espacio vacío para enmarcarlos. Ctrl/Cmd-clic recorre los objetos superpuestos. |
| Mover o redimensionar | Arrastra el objeto o sus tiradores. Mayús mantiene las proporciones, Ctrl/Cmd fija el centro y Alt desactiva el ajuste automático. Empieza a arrastrar con Alt para duplicar los objetos que lo permitan. Las flechas avanzan un paso de cuadrícula o 1 cm sin cuadrícula. Mayús multiplica el paso por diez. |
| Girar | Arrastra el tirador de giro. Mayús ajusta a intervalos de 15°. El inspector permite introducir posición, tamaño, inclinación y distancia a las paredes. |
| Cambiar de vista | La planta muestra la posición horizontal y los alzados muestran la altura. Mueve o gira la línea de sección sobre la planta. En 3D, arrastra con el botón derecho para orbitar, con el central o con Espacio para desplazar la vista, y usa la rueda para acercarte. |
| Recorrer el dibujo | Mueve la vista con la rueda o con **Desplazar vista**. En una pantalla táctil, arrastra dos dedos para desplazar la vista o cambia la distancia entre ellos para ajustar el zoom. Ctrl/Cmd con la rueda amplía alrededor del puntero. + y − cambian el zoom y 0 encaja toda la sala. |
| Reutilizar o deshacer | Ctrl/Cmd+C, X, V y D copian, cortan, pegan y duplican. Supr elimina. Ctrl/Cmd+Z deshace y Ctrl/Cmd+Y rehace. |

## Lee la predicción

Selecciona una unidad móvil. El mapa indica cuántos puntos ganas o pierdes respecto a la posición actual. Un par simétrico se mueve en conjunto, igual que el sofá y sus asientos. Usa un alzado para comparar alturas. La vista **Primeras reflexiones** muestra la superficie donde rebota el sonido, su retardo y su nivel. La vista **Mapa de asientos** compara los graves con el asiento principal. Selecciona un modo en **Decaimiento de graves** para localizar sus máximos de presión.

Elige asiento y fuente en **Respuesta** para localizar los valles y su profundidad. La banda en graves muestra la sensibilidad a pequeñas variaciones. Compara las posiciones de escucha en **Asientos** y las primeras llegadas en **Reflexiones**. Consulta **Reverberación** para ver cuánto dura la reverberación por bandas y **Decaimiento de graves** para identificar los graves que tardan en extinguirse. Comprueba también la diferencia entre izquierda y derecha. La puntuación ordena cambios previstos en esta sala. El resultado real depende de las dimensiones, los materiales y la colocación final.

## Lleva el plan a la práctica

Pulsa **Buscar recomendaciones** o elige un objetivo en **Optimizar**. Fija los objetos que no puedas mover. El movimiento limitado busca cerca de la posición actual y el libre explora toda la sala. Permite cambios de altura con límites realistas y reserva zonas de paso. Desactiva **Mantener la simetría de los altavoces** para ajustar un altavoz independientemente del otro.

Previsualiza una propuesta y aplícala al plan. Una propuesta marcada como **Robusta** mantiene su ventaja con pequeñas variaciones. Si aparece como **Incierta**, la mejora puede invertirse. Sigue las distancias a las paredes y los ángulos indicados. Marca cada paso como hecho, introduce la posición alcanzada u omítelo. Los pasos pendientes se actualizan y el gráfico de rendimiento muestra lo que aporta el siguiente.

Cuando termines, asigna una medición guardada al asiento y la fuente correspondientes para comparar las curvas. Una respuesta impulsional permite calibrar también la absorción estimada. Vuelve a medir después de mover el equipo y usa Room EQ para corregir las desviaciones restantes. [Medición acústica](measurement.md) · [Room EQ](plugins/eq.md#room-eq)

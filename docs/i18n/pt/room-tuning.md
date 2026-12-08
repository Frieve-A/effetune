---
title: "Ajuste acústico da sala - EffeTune"
description: "Compare posições de caixas acústicas, assentos e tratamentos e leve as medidas do plano para a sala real."
lang: pt
---

# Ajuste acústico da sala

Abra **Ajuste acústico da sala** nas configurações para experimentar outra disposição antes de arrastar os móveis. Se os graves parecem fracos no assento principal, compare o efeito de adiantar o sofá com o de mover as duas caixas. Para começar, basta uma trena.

## Desenhe a sala

Informe as medidas internas da área de escuta. Se o teto for inclinado, meça a parte mais baixa e a mais alta. Escolha o uso da sala, indique se há um ambiente vizinho sem parede de separação e selecione o tipo de construção. Quando os ambientes são integrados, a planta inicial tem formato de L. Ajuste as dimensões da extensão.

Na aba **Sala**, use a **Planta baixa** para editar o contorno da sala, as portas e as janelas. Arraste uma parede para deslocá-la paralelamente ou clique duas vezes nela para acrescentar um vértice. Os móveis aparecem em tons suaves como referência. Para movê-los, abra **Disposição**.

A **Planta de teto** mostra os planos que formam o teto e o sentido da inclinação. Selecione um plano para ajustar sua altura e inclinação. Em um plano inclinado, arraste a linha de referência para deslocá-la ou uma das extremidades para girá-la. No corte, na elevação ou em 3D, selecione uma superfície visível para conferir sua altura. Na planta de teto ou na elevação, arraste a cumeeira para cima ou para baixo para ajustar a inclinação dos dois lados.

Acrescente volumes de ar para nichos ou tetos elevados e volumes sólidos para vigas, pilares e estrados. Escolha o material de cada superfície, posicione portas, janelas e vãos e indique a quantidade de objetos pequenos. Isso influencia a previsão das reflexões e da reverberação. A opção **Recriar a partir de um modelo…** substitui sua geometria. É possível desfazer a mudança.

## Registre a disposição atual e faça experiências

Selecione **Atual** e abra **Disposição** para colocar o par estéreo, os subwoofers, os assentos, os móveis e os tratamentos existentes. Ajuste a altura dos ouvidos, a direção e a inclinação das caixas e a frequência de corte do subwoofer. Fixe os painéis às paredes ou ao teto, os tapetes ao piso e as armadilhas de graves aos cantos. Escolha a superfície ou aresta de apoio, a posição ao longo dela, as dimensões, a rotação e o vão de ar. O objeto acompanha o suporte quando ele muda. Confira a posição se a superfície for excluída.

Passe para **Plano** antes de testar uma posição ou acrescentar um objeto. A geometria da sala, as dimensões dos objetos e os materiais valem para ambas as disposições. O projeto é salvo automaticamente no dispositivo. No menu **Projeto**, escolha **Duplicar** para criar uma cópia. Nesse menu também é possível exportar e importar arquivos.

| Ação | Controle |
|---|---|
| Selecionar | Clique. Shift-clique inclui ou remove um objeto. Arraste a partir de uma área vazia para selecionar com um retângulo. Ctrl/Cmd-clique alterna entre objetos sobrepostos. |
| Mover e redimensionar | Arraste o objeto ou as alças. Shift mantém as proporções, Ctrl/Cmd fixa o centro e Alt suspende o encaixe. Comece a arrastar com Alt para duplicar os objetos permitidos. As setas movem um passo da grade ou 1 cm com a grade desligada. Shift multiplica o passo por dez. |
| Girar | Arraste a alça de rotação. Shift ajusta o ângulo em passos de 15°. No inspetor, digite posições, dimensões, inclinações e distâncias às paredes. |
| Escolher a vista | A planta mostra posições horizontais e as elevações mostram alturas. Mova ou gire a linha de corte na planta. Em 3D, arraste com o botão direito para girar a vista, com o botão central ou Espaço para deslocá-la e use a roda para aproximar. |
| Percorrer o desenho | Desloque com a roda do mouse ou com **Deslocar a vista**. Na tela sensível ao toque, arraste dois dedos para mover a vista ou aproxime e afaste os dedos para ajustar o zoom. Ctrl/Cmd com a roda amplia em torno do ponteiro. + e − mudam a ampliação e 0 enquadra toda a sala. |
| Repetir ou desfazer | Ctrl/Cmd+C, X, V e D copiam, recortam, colam e duplicam. Delete exclui. Ctrl/Cmd+Z desfaz e Ctrl/Cmd+Y refaz. |

## Interprete a previsão

Selecione uma unidade móvel. O mapa mostra a variação da pontuação em relação à posição atual. O par simétrico se move junto, assim como o sofá e seus assentos. Use uma elevação para comparar alturas. A vista **Primeiras reflexões** indica a superfície, o atraso e o nível. A vista **Mapa dos assentos** compara os graves com os do assento principal. Selecione um modo em **Decaimento dos graves** para localizar os pontos de maior pressão.

Escolha o assento e a fonte em **Resposta** para ver a profundidade e a frequência dos vales. A faixa nos graves mostra a sensibilidade a pequenas variações. Compare as posições de escuta em **Assentos** e as primeiras chegadas em **Reflexões**. Consulte **Reverberação** para ver o tempo de reverberação por faixa e **Decaimento dos graves** para identificar as notas graves que demoram a desaparecer. Confira também a diferença entre os lados esquerdo e direito. A pontuação ordena as mudanças previstas para essa sala. O resultado real depende das medidas, dos materiais e das posições finais.

## Execute o plano

Selecione **Buscar recomendações** ou escolha um objetivo em **Otimizar**. Fixe o que precisa ficar no lugar. O movimento limitado busca perto da posição atual e o livre considera toda a sala. Permita mudanças de altura apenas dentro de limites viáveis. Reserve áreas de circulação e desative **Manter a simetria das caixas** para ajustar as caixas separadamente.

Visualize uma proposta antes de aplicá-la ao plano. Uma proposta marcada como **Robusta** mantém seu ganho mesmo com pequenas variações. Se a indicação for **Incerta**, o ganho pode se inverter. Siga as distâncias às paredes e os ângulos indicados. Marque a etapa como concluída, informe a posição de fato alcançada ou pule a etapa. A lista é atualizada e o gráfico de ganho acumulado mostra quanto a próxima mudança acrescenta.

Concluído o ajuste, atribua uma medição salva ao assento e à fonte correspondentes para comparar as curvas. Uma resposta ao impulso também permite calibrar a absorção estimada. Meça novamente após mover o equipamento e use Room EQ para corrigir os desvios restantes. [Medição acústica](measurement.md) · [Room EQ](plugins/eq.md#room-eq)

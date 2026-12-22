---
title: "Ajuste acústico da sala - EffeTune"
description: "Compare posições de caixas acústicas, assentos e tratamentos e leve as medidas do plano para a sala real."
lang: pt
---

# Ajuste acústico da sala

Abra **Ajuste acústico da sala** nas configurações para experimentar outra disposição antes de arrastar os móveis. Se os graves parecem fracos no assento principal, compare o efeito de adiantar o sofá com o de mover as duas caixas. Para começar, basta uma trena.

Mude a disposição para reduzir os vales profundos dos graves. Depois, use o Room EQ para baixar os picos restantes. [Room EQ](plugins/eq.md#room-eq)

## Desenhe a sala

Se houver uma sala salva, ela será aberta automaticamente. Pressione Esc no assistente para sair sem adicionar uma sala.

Dê um nome à nova sala para encontrá-la depois no menu **Projeto**. Se o nome já estiver em uso, o EffeTune acrescenta um número.

Se a sala for em L ou tiver um formato irregular, imagine o maior retângulo que caiba entre as paredes e inclua as caixas de som. Informe a largura, a profundidade e a altura do teto nessa área. Depois, use “**Adicionar espaço**” na aba **Sala** para incluir o restante.

Escolha centímetros ou polegadas e digite a largura, a profundidade e a altura internas. A parede das caixas fica no alto da planta. Se o teto for inclinado, veja no desenho onde medir a altura mais baixa e a mais alta. O desenho acompanha as mudanças na forma e na orientação e indica a cumeeira ou a borda mais alta e o sentido da inclinação. Escolha o uso da sala e o tipo de moradia. Em **Sala**, você pode ajustar a construção e os materiais. Se houver um ambiente contíguo sem divisória, informe sua largura e profundidade para incluí-lo na planta em L.

Antes de concluir, você pode informar as distâncias de uma caixa e do assento principal até as paredes. Desative **Manter a simetria das caixas** para informar separadamente as distâncias de cada caixa às paredes. Escolha **Usar posições iniciais** para pular essa etapa.

Na aba **Sala**, use a **Planta baixa** para editar o contorno da sala, as portas e as janelas. Arraste a partir do interior da sala para movê-la por inteiro sem alterar seu formato. Arraste uma parede para deslocá-la em paralelo. Para adicionar um vértice, clique duas vezes na parede ou mantenha o dedo pressionado sobre ela e escolha **Adicionar vértice**. Você também pode selecionar a parede e escolher **Adicionar vértice** no menu **⋯** ou **Inserir vértice** no inspetor. Os móveis aparecem em tons suaves como referência. Para movê-los, abra **Disposição de objetos**. Os nomes das paredes seguem o sentido em que se olha do assento principal para as caixas.

A **Planta de teto** mostra os planos que formam o teto e o sentido da inclinação. Selecione um plano para ajustar sua altura e inclinação. Em um plano inclinado, arraste a linha de referência para deslocá-la ou uma das extremidades para girá-la. No corte, na elevação ou em 3D, selecione uma superfície visível para conferir sua altura. Na planta de teto ou na elevação, arraste a cumeeira para cima ou para baixo para ajustar a inclinação dos dois lados.

Acrescente volumes de ar para nichos ou tetos elevados e volumes sólidos para vigas, pilares e estrados. Escolha o material de cada superfície, posicione portas, janelas e vãos e indique a quantidade de objetos pequenos. Isso influencia a previsão das reflexões e da reverberação. Na vista 3D, as janelas têm vidro e moldura, as portas têm maçaneta e os vãos permitem ver o outro lado da parede. A opção **Recriar a partir de um modelo…** substitui sua geometria. É possível desfazer a mudança.

## Registre a disposição atual e faça experiências

Selecione **Atual** e abra **Disposição de objetos** para colocar o par estéreo, os subwoofers, os assentos, os móveis e os tratamentos existentes. Ajuste a altura dos ouvidos, a direção e a inclinação das caixas e a frequência de corte do subwoofer. Fixe os painéis às paredes ou ao teto, os tapetes ao piso e as armadilhas de graves aos cantos. Escolha a superfície ou aresta de apoio, a posição ao longo dela, as dimensões, a rotação e o vão de ar. O objeto acompanha o suporte quando ele muda. Confira a posição se a superfície for excluída.

Digite o nome em **Pesquisar objetos** ou filtre por **Categoria**, escolha o objeto e clique em **Adicionar**. Para desviar uma reflexão lateral, coloque um **Refletor** perto do ponto de reflexão. Mantenha a opção **Posicionamento livre** e ajuste **Rotação** e **Inclinação** observando **Primeiras reflexões**. Se o painel estiver preso à parede, continuará paralelo a ela ao girar. A previsão considera o espaço sob as mesas e entre as prateleiras do rack de áudio. A absorção e a dispersão dos painéis são estimadas. As ripas e o relevo dos difusores facilitam a identificação em 3D.

Selecione um móvel e ajuste **Rotação** para girá-lo na horizontal, **Inclinação** para incliná-lo para a frente ou para trás e **Inclinação lateral** para incliná-lo para os lados. Você também pode arrastar os três anéis na vista 3D. Se o móvel estiver apoiado no piso, a altura se ajusta durante a rotação para manter o contato. Se você o elevar antes de girá-lo, o centro da base permanece na altura escolhida.

Selecione um subwoofer para ajustar **Alinhamento temporal**, **Ganho (dB)** e **Polaridade**. O modo **Automático** alinha a chegada do som à das caixas principais no assento principal. Selecione **Manual** para informar o **Atraso (ms)** configurado no equipamento. Um ganho acima de 0 dB aumenta o nível do subwoofer. Escolha **Invertida** se a polaridade estiver invertida. Os ajustes valem para as previsões das duas disposições. Configure o equipamento separadamente.

Se você direcionar as caixas para o assento principal, elas acompanham o assento quando ele muda de lugar. Use **Desvio de orientação** para acertar o direcionamento. Ajuste **Radiação da caixa acústica** de acordo com as caixas. Escolha **Caixa convencional** para uma caixa convencional, **Omnidirecional** se irradiar em todas as direções ou **Dipolo** se irradiar em fases opostas para a frente e para trás.

Passe para **Plano** antes de testar uma posição ou acrescentar um objeto. A geometria da sala, as dimensões dos objetos e os materiais valem para ambas as disposições. O projeto é salvo automaticamente no dispositivo. Em **Ações do projeto**, escolha **Duplicar** para criar uma cópia. Nesse menu também é possível exportar e importar arquivos.

O seletor **Atual** / **Plano** indica qual disposição você está editando. Trocar de aba mantém essa seleção. Desative um objeto na lista para excluí-lo da disposição sem perder seus ajustes. As caixas e o assento principal devem continuar ativos. Você pode mover e girar cada caixa separadamente, inclusive na diagonal em relação à parede. Selecione e arraste as duas para preservar a distância entre elas.

Em 2D, escolha em **Ajuste à grade** um espaçamento, uma fração de um módulo ou **Personalizada**. A grade aparece como pontos. Segure Alt para mover livremente.

| Ação | Controle |
|---|---|
| Localizar uma sala ou um objeto | Passe o ponteiro do mouse sobre uma linha da lista **Geometria da sala** ou **Objetos** para destacar a sala ou o objeto correspondente nas plantas e na vista 3D. A seleção atual é mantida. |
| Selecionar | Clique ou toque para selecionar. Para incluir ou retirar um objeto da seleção, clique com Shift ou ative **Seleção múltipla** e toque no objeto no desenho ou na lista. Com o mouse, arraste a partir de uma área vazia para traçar um retângulo de seleção. Em uma vista 2D, você também pode traçá-lo com um dedo quando **Seleção múltipla** estiver ativada. Toque em uma área vazia para limpar a seleção. Para selecionar objetos sobrepostos, clique com Ctrl/Cmd até chegar ao objeto desejado ou escolha-o na lista. Você pode arrastar o objeto selecionado mesmo que haja outro à frente dele. |
| Mover e redimensionar | Arraste o objeto ou as alças com o mouse ou com um dedo. Para mover um grupo, arraste um dos objetos selecionados. Shift mantém as proporções, Ctrl/Cmd fixa o centro e Alt suspende o encaixe. Com a grade desligada, arraste com Alt para duplicar os objetos que permitem cópia. Em uma tela sensível ao toque, escolha **Duplicar** no menu de edição e arraste a cópia. As setas deslocam um passo da grade ou 1 cm com a grade desligada. Shift multiplica o passo por dez. |
| Girar ou digitar medidas | Arraste a alça de rotação com o mouse ou com um dedo. Shift ajusta o ângulo em passos de 15°. No inspetor, digite posições, dimensões, ângulos e distâncias exatas até as paredes. |
| Escolher a vista | A planta mostra posições horizontais e as elevações mostram alturas. Mova ou gire a linha de corte na planta para conferir uma seção. Em 3D, arraste com o botão direito para girar a vista. Em uma tela sensível ao toque, arraste com um dedo a partir de uma área vazia ou ative **Orbitar** (↻) para arrastar a partir de qualquer ponto. Escolha **Do assento** para conferir a perspectiva do assento principal e **Restaurar vista** para retornar à vista padrão selecionada. |
| Percorrer o desenho | Em 2D, arraste com o botão direito ou use a roda do mouse para deslocar a vista. Shift com a roda desloca a vista na horizontal. Em 3D, segure Shift e arraste com o botão direito para deslocar a vista ou use a roda para ajustar o zoom. Em qualquer vista, arraste com o botão central, com Espaço pressionado ou após selecionar **Deslocar a vista**. Sem nada selecionado, use as setas e segure Shift para deslocamentos maiores. Ctrl/Cmd com a roda ajusta o zoom em torno do ponteiro. Na tela sensível ao toque, arraste com um dedo a partir de uma área vazia em 2D com **Seleção múltipla** desativada, ou arraste dois dedos em qualquer vista. Aproxime ou afaste dois dedos, ou use **+** e **−**, para ajustar o zoom. Escolha **Enquadrar** para ver o desenho inteiro. Os atalhos são +, − e 0. |
| Abrir o menu de edição | Clique com o botão direito ou mantenha o dedo pressionado sobre um objeto ou uma parte da sala. Use **⋯** na barra de ferramentas para abrir o menu da seleção atual. |
| Copiar, excluir ou desfazer | Em **Disposição de objetos**, use o menu de edição para copiar, recortar, colar, duplicar ou selecionar tudo. Os atalhos são Ctrl/Cmd+C, X, V, D e A, respectivamente. Você pode colar os objetos copiados depois de abrir outro projeto. Para excluir um objeto ou uma parte da sala que possa ser removida, use o menu de edição ou pressione Delete. Use **Desfazer** e **Refazer** na barra de ferramentas ou pressione Ctrl/Cmd+Z ou Ctrl/Cmd+Y. |

## Interprete a previsão

Selecione um objeto móvel. As cores mostram quanto a pontuação muda em relação à posição atual. A legenda indica o lado mais favorável. O contorno pontilhado delimita o alcance do movimento e a ★ marca a melhor posição nesse alcance. As células esmaecidas ficam fora dele. As células sem cor não atendem às regras de posicionamento. A legenda indica o motivo mais comum quando ele é conhecido. Para um par simétrico, o mapa avalia movimentos espelhados. O sofá é avaliado junto com seus assentos. Na barra de ferramentas da vista, a opção **Fina** em **Malha** revela mais detalhes e leva mais tempo para calcular. Móveis maciços usam uma malha mais grossa. Use uma elevação para comparar alturas.

A vista **Primeiras reflexões** indica a superfície, o atraso e o nível. No gráfico **Reflexões**, passe o cursor sobre uma linha vertical da disposição exibida para destacar o trajeto dessa reflexão na planta baixa e na vista 3D.

A vista **Mapa dos assentos** compara os graves com os do assento principal. Selecione um modo em **Decaimento dos graves** para localizar os pontos de maior pressão e conferir o nível relativo no assento principal. Se a previsão indicar a direção de uma ressonância persistente, selecione a explicação para abrir o mapa de pressão.

Escolha o assento e a fonte em **Resposta** para localizar as frequências em que há quedas nos graves. Compare as posições de escuta em **Assentos**. Em **Reflexões**, veja de qual superfície vem cada reflexão e quanto tempo leva para chegar. Consulte **Reverberação** para comparar os tempos de decaimento por faixa de frequência e **Decaimento dos graves** para identificar as notas graves que demoram a desaparecer.

Em **Resposta** e **Assentos**, escolha **Canais** em **Comparar** e depois **Atual** ou **Plano** em **Disposição**. As curvas dos canais esquerdo e direito usam a mesma escala. Quanto maior a distância vertical entre elas em determinada frequência, maior a diferença de nível. Escolha **Disposições** para comparar a mesma fonte nas duas disposições.

Para ouvir como a duração das notas graves muda ao mover o sofá, compare **Atual** e **Plano** com a mesma música no [Room Tuning Reverb](plugins/reverb.md#room-tuning-reverb).

No gráfico de previsão, escolha uma medição salva em **Sobrepor medição**. Os gráficos de resposta mostram a curva salva no eixo de dB à direita para que você compare o formato das curvas. A análise de reflexões e decaimento usa uma resposta ao impulso salva. Se houver vários pontos, selecione o **Ponto de medição**. Nesses gráficos, as escalas dos dois lados são iguais. A previsão das reflexões usa o som direto como referência. A curva medida mostra a energia em intervalos de cerca de 0,1 ms em relação ao pico de referência, que geralmente corresponde ao som direto. A reverberação é estimada por oitava e o decaimento dos graves por terços de oitava. Se o sinal for insuficiente para estimar o tempo, o ponto não aparece.

### Premissas e limites da previsão

Nas frequências baixas, o cálculo considera como as ondas sonoras se combinam de acordo com a geometria da sala. Perto da frequência de transição, esse cálculo dá lugar aos poucos a uma estimativa que combina os trajetos das reflexões com um modelo estatístico da reverberação. A estimativa suaviza os picos e as quedas mais estreitos, por isso a curva em **Resposta** pode parecer plana, por exemplo acima de 200 Hz. A faixa vertical sombreada na visualização de toda a faixa de frequências indica onde ocorre a transição. A faixa que acompanha cada curva mostra quanto a previsão varia com pequenas mudanças de dimensões, posições e amortecimento no modelo.

- A **Queda mais profunda nos graves** é o ponto mais baixo da resposta no assento principal em relação às frequências vizinhas. Quanto mais perto de 0 dB, menos acentuada é a queda.
- A **Variação entre assentos** indica quanto os graves mudam de uma posição de escuta para outra. Quanto menor o valor, mais parecidos são os graves nos diferentes assentos.
- O indicador **Reflexões iniciais em relação ao som direto** compara o nível combinado das primeiras reflexões que chegam ao assento principal até 20 ms após o som direto com o nível do som direto. Um valor negativo indica que as reflexões são mais fracas que o som direto. Quanto menor o valor, mais fracas as reflexões.
- O **Tempo de reverberação** estima quanto tempo o som leva para cair 60 dB. Em uma sala de estar, a faixa desejada é de 0,30 a 0,60 s. Em uma sala dedicada à escuta, a meta também depende do tamanho.
- A **Diferença entre esquerda e direita** compara a distância e o ângulo de cada caixa em relação ao assento principal. Diferenças menores indicam uma disposição mais simétrica.
- A **Largura da zona ideal de escuta** estima a faixa lateral em torno do assento principal em que o centro da imagem estéreo permanece quase no mesmo lugar. Uma faixa mais larga dá mais espaço para mover a cabeça. Diminuir o ângulo entre as caixas, visto do assento principal, pode ampliar essa zona. Para calcular a pontuação, a largura considerada vai até a de uma disposição a 60° à mesma distância. Perto das caixas, mesmo uma disposição a 60° fica abaixo da pontuação máxima. Afastar-se das caixas pode ampliar a zona.
- A **Pontuação geral** pondera cada previsão conforme a importância que você atribui em **Otimizar**. Compare pontuações na mesma sala com os mesmos ajustes de importância. As pontuações em **Alterações feitas** refletem os ajustes usados no momento do registro. Confirme as mudanças importantes com uma medição na sala real.

## Execute o plano

Em **Otimizar**, escolha uma predefinição em **Objetivo** para definir de uma vez a importância dos seis indicadores. Use os controles deslizantes para ajustar cada indicador de 0 a 100. Quanto maior o valor, maior a influência do indicador na pontuação geral. Depois de mudar esses ajustes, busque as opções novamente.

Defina quanto cada objeto pode se mover. Fixe o que precisa ficar no lugar. O movimento limitado busca perto da posição atual e o livre considera toda a sala. Permita mudanças de altura dentro de limites viáveis. Reserve áreas de circulação. **Manter a simetria das caixas** se aplica ao mapa de posicionamento e às recomendações. Os ajustes manuais são independentes.

Escolha **Criar plano recomendado** para aplicar a melhor proposta e abrir o **Plano**. Para comparar opções, escolha **Buscar propostas** em **Otimizar** e visualize uma delas antes de aplicá-la. Se você permitir acréscimos, o app verifica se painéis absorventes, armadilhas de graves ou outros tratamentos melhoram a pontuação geral, mesmo quando o tempo de reverberação está dentro da faixa desejada. O app pode sugerir apenas acréscimos, sem mover os objetos existentes. Escolha **Apenas mover objetos existentes** para trabalhar com o que você já tem. Se ainda faltar absorção, o app mostra aproximadamente quantos painéis acrescentar. A estimativa considera o tamanho e a absorção do painel sugerido. Se não houver sugestão de painel, usa o painel padrão.

Com **Permitir adicionar e remover objetos**, o app compara a absorção e a difusão nos pontos de primeira reflexão e avalia cortinas sob medida para as janelas. Se o tempo de reverberação for muito curto, também testa refletores em paredes absorventes. O app pode sugerir a remoção de um painel ou tapete que não esteja fixo se isso melhorar a pontuação geral. Ao aplicar a sugestão, o objeto é desativado apenas em **Plano**, sem alterar a configuração em **Atual**.

Confira quais objetos cada proposta desloca e leia a explicação curta do principal problema previsto. A melhora tem mais chance de se confirmar quando se mantém nas variações testadas. As sugestões de tratamento mostram dimensões e local de instalação. Use **Aplicar até esta etapa** em uma sugestão mais adiante na lista para aplicar também as anteriores.

Escolha **Mostrar na planta** em uma etapa no **Plano** para localizar os objetos e seus destinos. Siga as distâncias, os ângulos e as instruções de montagem. A previsão inclui as mudanças até a etapa selecionada e, na última, chega ao resultado do **Plano**. O cartão indica a mudança de pontuação e os resultados que pioram. O gráfico mostra a contribuição da próxima etapa. Use **Concluir e atualizar Atual** para atualizar **Atual**. Se a posição real for diferente, use **Informar a posição real** antes de concluir. Use **Cancelar esta etapa** para retirá-la do **Plano**. Em **Alterações feitas**, consulte datas, resumos e pontuações das mudanças concluídas.

Em **Ações do projeto**, use **Exportar folha de trabalho** para obter um arquivo HTML com a planta, as etapas numeradas, as distâncias e os objetos a acrescentar. Abra o arquivo no navegador e escolha **Imprimir** para imprimir em papel ou salvar como PDF. Instruções longas são distribuídas automaticamente por várias páginas. Use **Copiar imagem da planta** para copiar só a planta.

## Verificar com uma medição

Depois das etapas no **Plano**, selecione **Verificar com uma medição** para atribuir um resultado ao assento e à fonte correspondentes e comparar as curvas. Posicione o microfone pelas distâncias às paredes e pela altura dos ouvidos indicadas. Para medir de novo, escolha **Abrir Medição acústica** nesses mesmos controles. Salve o resultado e selecione **Voltar ao Ajuste acústico da sala**. O mesmo projeto abre com a nova medição selecionada para atribuição.

Se a medição incluir uma resposta ao impulso, use **Calibrar materiais** para ajustar a absorção estimada. A tabela mostra **Antes da calibração**, **Medição** e **Depois da calibração** para cada faixa de frequência. [Medição acústica](measurement.md)

---
title: "Plug-ins Audio Unit - EffeTune"
description: "Use Audio Units no Mac e efeitos ou instrumentos AUv3 na versão em desenvolvimento para iPhone e iPad."
lang: pt
---

# Plug-ins Audio Unit

Adicione um efeito Audio Unit para ajustar o som da reprodução ou toque um instrumento Audio Unit com um arquivo MIDI ou um teclado. Os dois funcionam na mesma cadeia que os efeitos do EffeTune.

**iPhone e iPad (versão em desenvolvimento).** Instale o aplicativo iOS que fornece o efeito ou instrumento AUv3 e adicione-o pela lista de Audio Units do EffeTune. Cada instância usa um ou dois canais. Core Audio é o driver padrão no iOS. As instruções abaixo para processar arquivos por driver se aplicam ao macOS.

No iPhone e no iPad, **Editor** abre a interface do plug-in quando ele tem uma. Com Core Audio, toque em **Parameters** para ajustar os controles diretamente. Se o plug-in não tiver uma interface própria, esses controles ficam em **Editor**.

## macOS · Requisitos

- O aplicativo para desktop em um Mac com chip Apple ou processador Intel.
- Em **Configurações > Configuração de Áudio**, escolha **Core Audio** como **Driver**.
- Um efeito ou instrumento Audio Unit compatível com seu Mac. Instale plug-ins de fontes confiáveis.

## Encontrar seus plug-ins

Ao iniciar, o EffeTune procura os Audio Units registrados no macOS. Depois de instalar ou atualizar um plug-in, abra **Configurações > Plug-ins VST 3 / Audio Unit...** e escolha **Reescanear**. Se ele aparecer em **Plug-ins com falha**, confira a compatibilidade com o Mac ou atualize o plug-in e escolha **Tentar novamente**.

## Adicionar um plug-in

Entre **Analyzer** e **Basics**, a lista de efeitos mostra **Audio Unit: &lt;fabricante&gt;** e **Audio Unit Instruments: &lt;fabricante&gt;**. Você também pode buscar pelo nome e adicionar o plug-in à cadeia como qualquer efeito integrado.

- **Editor** abre a janela do plug-in. Se ele não tiver uma interface própria, o macOS mostra os controles em uma janela padrão.
- **Program** aparece quando o plug-in oferece predefinições de fábrica. Escolha uma para carregar as configurações.
- **Import** e **Export** leem e gravam arquivos `.aupreset` (veja abaixo).
- **Retry** só aparece quando carregar o plug-in de novo pode ajudar.
- A linha inferior mostra o estado do plug-in e sua latência em amostras e milissegundos, seguida de **active** enquanto ele processa áudio ou **bypass** quando não processa.

O botão ON, a reordenação, o roteamento e a remoção funcionam como nos efeitos do próprio EffeTune. Quando um plug-in informa latência, o EffeTune atrasa os outros caminhos na mesma medida para manter ramificações e barramentos alinhados.

### Instrumentos

Um instrumento Audio Unit toca o MIDI da reprodução de arquivos MIDI do Music Player e da entrada MIDI em tempo real, assim como o SoundFont Player. Para tocar com um teclado MIDI, escolha um **Dispositivo de entrada MIDI** em **Configuração de Áudio**. O áudio de entrada passa sem alteração, e o som do instrumento é somado nesta posição. **MIDI Channel** liga ou desliga cada um dos 16 canais MIDI (todos ligados por padrão). **All** liga ou desliga todos de uma vez. O volume e o mudo do Music Player também controlam o instrumento.

### Canais

Use o botão de roteamento para escolher os canais que o plug-in processa. Conforme o que suporta, um plug-in pode trabalhar com mono, estéreo ou até 16 canais. Os canais surround seguem a ordem habitual do EffeTune, como L, R, C, LFE, Ls, Rs no 5.1.

Se o plug-in não aceitar os canais selecionados, o som passa sem alteração e o nó mostra **Este plug-in não oferece suporte aos canais selecionados. Escolha outra configuração de canais.** Escolha outra configuração com o botão de roteamento, como estéreo.

## Predefinições, salvamento e compartilhamento

As configurações do plug-in, incluindo as alterações feitas no **Editor**, são salvas com o nó. Elas entram no salvamento da cadeia, nas **Predefinições de cadeia de efeitos**, nas **Predefinições de efeito**, no desfazer e nos links compartilhados, assim como nos efeitos do próprio EffeTune. Cada alteração feita na janela do plug-in, ou cada seleção de **Program**, pode ser desfeita como uma única etapa. As **Predefinições de efeito** salvas para um plug-in só são oferecidas para esse plug-in. **Redefinir as configurações do efeito**, no cabeçalho do nó, devolve o plug-in às configurações padrão.

Os arquivos `.aupreset` são o formato de predefinição comum dos plug-ins Audio Unit. Use **Import** para carregar um, por exemplo um arquivo criado em outro aplicativo, e **Export** para salvar as configurações atuais e usá-las em outro lugar. Um arquivo feito para outro plug-in é recusado e as configurações atuais são mantidas. As predefinições do próprio EffeTune e os links compartilhados não precisam desses arquivos.

Quem recebe um link compartilhado precisa ter o mesmo Audio Unit no Mac. Se as configurações forem grandes demais para um link, compartilhe um arquivo de predefinição da cadeia.

## Processar arquivos, analisar e medir

Com **Core Audio**, **Processar Arquivos de Áudio com Efeitos...**, **Pipeline Analyzer** e as medições da cadeia em **Medição acústica** passam o som pelos plug-ins Audio Unit, como durante a reprodução. Se um plug-in parar de funcionar durante esse processamento, o processamento é interrompido e nenhum resultado é salvo. Se o processamento falhar, desative ou remova o plug-in e tente novamente.

Com **Padrão**, esses recursos funcionam sem os plug-ins Audio Unit. O processamento de arquivos pede confirmação antes de começar, e os resultados de análise e medição exibem uma observação.

## Mensagens de estado

| Mensagem | O que significa e o que fazer |
|---|---|
| Carregando o plug-in... | O plug-in está iniciando. Até ficar pronto, um efeito deixa o som passar sem alteração e um instrumento fica em silêncio. |
| Este plug-in não está instalado neste computador. | Instale o mesmo Audio Unit no Mac e escolha **Reescanear**. |
| Não foi possível carregar este plug-in. | O plug-in não iniciou ou recusou as configurações salvas. As configurações são mantidas. Escolha **Retry** ou atualize o plug-in. |
| Este plug-in não oferece suporte aos canais selecionados. Escolha outra configuração de canais. | Veja **Canais** acima. |
| O plug-in parou inesperadamente e foi recarregado. | O plug-in travou e o EffeTune o reiniciou com as configurações mais recentes. A mensagem some após alguns segundos. |
| O plug-in parou repetidamente e foi desativado. | O plug-in travou várias vezes. O som passa sem alteração, ou o instrumento fica em silêncio. Escolha **Retry** para tentar de novo. |

O aplicativo para desktop também aceita [plug-ins VST 3](vst3.md).

## Marca registrada

Audio Units é uma tecnologia de plug-ins de áudio desenvolvida pela Apple Inc. macOS é uma marca da Apple Inc. registrada nos Estados Unidos e em outros países e regiões.

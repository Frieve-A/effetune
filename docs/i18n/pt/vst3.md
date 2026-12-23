---
title: "Plug-ins VST 3 - EffeTune"
description: "Use os efeitos e instrumentos VST 3 instalados na cadeia de efeitos do aplicativo desktop do EffeTune com um driver de áudio nativo."
lang: pt
---

# Plug-ins VST® 3

O aplicativo desktop do EffeTune pode usar os efeitos e instrumentos VST 3 instalados no seu computador dentro da cadeia de efeitos, junto com os efeitos do próprio EffeTune. Se um plug-in travar ou parar de responder, a reprodução de música e os outros efeitos continuam funcionando.

No macOS, consulte [Plug-ins Audio Unit](au.md) para usar efeitos e instrumentos nesse formato.

## Requisitos

- O aplicativo desktop no Windows, macOS ou Linux, incluindo a edição da Microsoft Store. Os plug-ins VST 3 não estão disponíveis no aplicativo web nem no aplicativo Android.
- Um driver de áudio nativo. Abra **Configurações > Configuração de Áudio** e escolha em **Driver** uma opção diferente de **Padrão**, como **WASAPI**, **ASIO®**, **Core Audio** ou **PulseAudio**. Com **Padrão**, os nós VST 3 continuam na cadeia, mas não processam áudio.
- Um plug-in feito para o seu sistema operacional e processador. Plug-ins VST 2 não são compatíveis.

Um plug-in VST 3 é um programa criado pelo próprio desenvolvedor. Instale apenas plug-ins de fontes confiáveis.

## Encontrar seus plug-ins

Quando o aplicativo desktop é iniciado, o EffeTune procura plug-ins em segundo plano. Ele verifica as pastas VST 3 padrão e as pastas que você adicionou:

| Sistema | Pastas padrão |
|---|---|
| Windows | `C:\Program Files\Common Files\VST3` e `%LOCALAPPDATA%\Programs\Common\VST3` |
| macOS | `/Library/Audio/Plug-Ins/VST3` e `~/Library/Audio/Plug-Ins/VST3` |
| Linux | `~/.vst3`, `/usr/lib/vst3` e `/usr/local/lib/vst3` |

Abra **Configurações > Plug-ins VST 3...** (no macOS: **Configurações > Plug-ins VST 3 / Audio Unit...**) para gerenciar a busca:

- **Pastas padrão** mostra as pastas acima.
- Em **Pastas adicionadas**, escolha **Adicionar** para procurar em outra pasta ou **Remover** para deixar de procurar nela.
- **Reescanear** procura novamente plug-ins novos, alterados ou removidos. Enquanto isso, aparece **Verificando plug-ins...**. As verificações seguintes leem apenas os plug-ins que mudaram, por isso costumam ser rápidas.
- **Plug-ins com falha** lista os plug-ins que não puderam ser carregados. O EffeTune não tenta de novo até que o arquivo mude ou você escolha **Tentar novamente**. Atualize o plug-in ou confira se ele corresponde ao seu sistema e depois escolha **Tentar novamente**.

## Adicionar um plug-in

Os plug-ins encontrados aparecem na lista de efeitos, agrupados conforme a classificação que cada plug-in declara e em ordem alfabética. Os efeitos ficam em categorias como **VST 3: EQ** ou **VST 3: Dynamics**, e os instrumentos em categorias como **VST 3 Instruments: Synth**. Plug-ins que não declaram classificação ficam em **Other**. Essas categorias aparecem depois de Spatial e antes de Others, primeiro os efeitos e depois os instrumentos, e uma categoria sem plug-ins não é exibida. A busca de efeitos os encontra pelo nome. Adicione um à cadeia como qualquer outro efeito; o nó recebe o nome do plug-in.

Abra o nó para ver os controles:

- **Editor** abre a janela do próprio plug-in. Ajuste o plug-in ali; o EffeTune não mostra uma lista de parâmetros separada. **Editor** fica disponível quando o plug-in termina de carregar. No Linux, as janelas dos plug-ins precisam de uma tela X11 (XWayland em uma sessão Wayland); sem ela, **Editor** fica indisponível.
- **Program** aparece quando o plug-in oferece sua própria lista de programas. Escolha um para mudar o som do plug-in.
- **Import** e **Export** leem e gravam arquivos `.vstpreset` (veja abaixo).
- **Retry** só aparece quando carregar o plug-in de novo pode ajudar.
- A linha inferior mostra o estado do plug-in e sua latência em amostras e milissegundos, seguida de **active** enquanto ele processa áudio ou **bypass** quando não processa.

O botão ON, a reordenação, o roteamento e a remoção funcionam como nos efeitos do próprio EffeTune. Quando um plug-in informa latência, o EffeTune atrasa os outros caminhos na mesma medida para manter ramificações e barramentos alinhados.

### Instrumentos

Um instrumento VST 3 toca o MIDI da reprodução de arquivos MIDI do Music Player e da entrada MIDI em tempo real, assim como o SoundFont Player. Para tocar com um teclado MIDI, escolha um **Dispositivo de entrada MIDI** em **Configuração de Áudio**. O áudio de entrada passa sem alteração, e o som do instrumento é somado nesta posição. **Canal MIDI** liga ou desliga cada um dos 16 canais MIDI (todos ligados por padrão); **All** liga ou desliga todos de uma vez. O volume e o mudo do Music Player também controlam o instrumento.

### Canais

Use o botão de roteamento para escolher os canais que o plug-in processa. Conforme o que suporta, um plug-in pode trabalhar com mono, estéreo ou até 16 canais. Os canais surround seguem a ordem habitual do EffeTune, como L, R, C, LFE, Ls, Rs no 5.1.

Se o plug-in não aceitar os canais selecionados, o som passa sem alteração e o nó mostra **Este plug-in não oferece suporte aos canais selecionados. Escolha outra configuração de canais.** Escolha outra configuração com o botão de roteamento, como estéreo.

## Predefinições, salvamento e compartilhamento

As configurações do plug-in, incluindo as alterações feitas no **Editor**, são salvas com o nó. Elas entram no salvamento da cadeia, nas **Predefinições de cadeia de efeitos**, nas **Predefinições de efeito**, no desfazer e nos links compartilhados, assim como nos efeitos do próprio EffeTune. Cada alteração feita na janela do plug-in, ou cada seleção de **Program**, pode ser desfeita como uma única etapa. As **Predefinições de efeito** salvas para um plug-in só são oferecidas para esse plug-in. **Redefinir as configurações do efeito**, no cabeçalho do nó, devolve o plug-in às configurações padrão.

Os arquivos `.vstpreset` são o formato de predefinição comum dos plug-ins VST 3. Use **Import** para carregar um, por exemplo um arquivo criado em outro aplicativo, e **Export** para salvar as configurações atuais e usá-las em outro lugar. Um arquivo feito para outro plug-in é recusado e as configurações atuais são mantidas. As predefinições do próprio EffeTune e os links compartilhados não precisam desses arquivos.

Um link compartilhado guarda as configurações do plug-in, mas não o plug-in em si; por isso, o plug-in também precisa estar instalado no computador de quem recebe. Um plug-in com configurações muito grandes não pode ser compartilhado por link.

## Processar arquivos, analisar e medir

Com um driver de áudio nativo, **Processar Arquivos de Áudio com Efeitos...**, **Pipeline Analyzer** e as medições da cadeia em **Medição acústica** passam o som pelos plug-ins VST 3, como durante a reprodução. Se um plug-in parar de funcionar durante esse processamento, o processamento é interrompido e nenhum resultado é salvo.

Com **Padrão**, esses recursos funcionam sem os plug-ins VST 3. O processamento de arquivos pede confirmação antes de começar, e os resultados de análise e medição exibem uma observação.

## Mensagens de estado

| Mensagem | O que significa e o que fazer |
|---|---|
| Os plug-ins VST 3 só funcionam com um driver de áudio nativo. | O driver **Padrão** está selecionado. Escolha um driver nativo em **Configuração de Áudio**. As configurações do nó são mantidas. |
| Os plug-ins VST 3 só estão disponíveis no aplicativo para desktop. | A cadeia veio do aplicativo desktop, por exemplo por um link compartilhado. As configurações do nó são mantidas e voltam a funcionar no aplicativo desktop. |
| Este plug-in não está instalado neste computador. | O plug-in não foi encontrado. Instale-o ou adicione a pasta dele em **Configurações > Plug-ins VST 3...** (no macOS: **Configurações > Plug-ins VST 3 / Audio Unit...**). Quando **Reescanear** encontrá-lo, o nó será carregado automaticamente. |
| Carregando o plug-in... | O plug-in está iniciando. Até ficar pronto, um efeito deixa o som passar sem alteração e um instrumento fica em silêncio. |
| Não foi possível carregar este plug-in. | O plug-in não iniciou ou recusou as configurações salvas. As configurações são mantidas. Escolha **Retry** ou atualize o plug-in. |
| Este plug-in não oferece suporte aos canais selecionados. Escolha outra configuração de canais. | Veja **Canais** acima. |
| O plug-in parou inesperadamente e foi recarregado. | O plug-in travou e o EffeTune o reiniciou com as configurações mais recentes. A mensagem some após alguns segundos. |
| O plug-in parou repetidamente e foi desativado. | O plug-in travou várias vezes. O som passa sem alteração, ou o instrumento fica em silêncio. Escolha **Retry** para tentar de novo. |
| Os plug-ins VST 3 são ignorados ao processar arquivos com este driver de áudio. | Aparece antes do processamento de arquivos com **Padrão**. Continue para processar sem os plug-ins, ou cancele e escolha um driver nativo. |
| Os plug-ins VST 3 não estão incluídos com este driver de áudio. | A análise ou a medição foi feita sem os plug-ins porque **Padrão** está selecionado. |
| Alguns plug-ins VST 3 não puderam ser usados e foram ignorados. | Um plug-in estava ausente ou não aceitou os canais, então ficou fora do resultado. |
| O processamento foi interrompido porque um plug-in VST 3 não funcionou. Nenhum resultado foi salvo. | Um plug-in falhou durante o processamento de arquivos, a análise ou a medição. Tente de novo, ou desative ou remova o plug-in. |
| Não foi possível carregar este arquivo de predefinição. | O arquivo `.vstpreset` está danificado ou foi feito para outro plug-in. As configurações atuais são mantidas. |
| Não foi possível salvar este arquivo de predefinição. | Não foi possível gravar o arquivo. Escolha outro local e tente de novo. |
| As configurações de um plug-in VST 3 são grandes demais para serem compartilhadas como URL. | Salve uma predefinição de cadeia de efeitos e compartilhe esse arquivo. |

## Edição da Microsoft Store

A edição da Microsoft Store encontra e executa plug-ins nas mesmas pastas. O Windows guarda separadamente as configurações e as ativações de licença que os plug-ins salvam a partir desta edição; por isso, elas podem não ser compartilhadas com o mesmo plug-in em outros aplicativos e são removidas quando o EffeTune é desinstalado. Se um plug-in pedir uma nova ativação no EffeTune, siga as instruções do próprio plug-in.

## Marca registrada

VST is a registered trademark of Steinberg Media Technologies GmbH. ASIO is a registered trademark of Steinberg Media Technologies GmbH.

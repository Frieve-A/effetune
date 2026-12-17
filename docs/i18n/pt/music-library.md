---
title: "Guia da Biblioteca de música - Navegação e reprodução de arquivos de música locais - EffeTune"
description: "Aprenda a configurar a Biblioteca de música no EffeTune, encontrar e reproduzir músicas por subpasta ou metadados e gerenciar playlists."
lang: pt
---

# Como Usar a Biblioteca de música

A Biblioteca de música indexa as pastas de música selecionadas para que você possa navegar pela sua coleção local por faixas, arquivos, álbuns, artistas, gêneros, subpastas, pastas, faixas adicionadas recentemente ou playlists. A reprodução continua passando pela cadeia de efeitos atual do EffeTune, então você ouve com os mesmos efeitos usados na reprodução normal de arquivos de música.

A Biblioteca de músicas mantém o catálogo, o cache de capas e as listas de reprodução no aplicativo. A varredura mantém os arquivos de áudio intactos. A gravação de tags ReplayGain é uma operação separada que pede confirmação.

## Ambientes disponíveis {#availability}

- **Aplicativo desktop:** Usa o scanner de pastas completo e pode manter as pastas selecionadas disponíveis entre inicializações. As versões desktop também podem mostrar uma faixa na pasta onde o arquivo está.
- **Versão nativa do iOS em desenvolvimento:** selecione uma pasta em Arquivos para permitir o acesso. O EffeTune mantém a permissão entre sessões. Se a pasta mudar de lugar ou o provedor revogar o acesso, selecione-a novamente.
- **Navegadores Chromium em PC com File System Access:** Podem manter o acesso às pastas selecionadas após recarregar, embora o navegador possa pedir permissão novamente.
- **Navegadores móveis, Safari, Firefox e outros sem File System Access:** Mantêm acesso aos arquivos selecionados apenas durante a sessão atual da página. O catálogo permanece salvo, mas selecione novamente a pasta ou os arquivos após cada recarregamento para que o EffeTune os reconecte.

A Biblioteca de música indexa extensões comuns de arquivos de áudio, como MP3, WAV, OGG, FLAC, Opus, M4A e AAC. Ela também pode usar uma folha CUE externa para dividir em faixas individuais um arquivo de álbum WAV ou FLAC na mesma pasta.

A Biblioteca de música também indexa arquivos `.dsf` e `.dff`. Reescaneie uma pasta já adicionada para encontrá-los; veja [Arquivos DSD](music-player.md#dsd-files) para saber quais podem ser reproduzidos.

Para incluir arquivos MP4, WebM, M4V, MOV, MKV e 3GP, ative **Incluir formatos de vídeo na Biblioteca de música** em **Configurações > Configuração... > Geral** e depois adicione ou reescaneie uma pasta. Essa opção fica desativada por padrão; alterá-la não modifica imediatamente o catálogo existente. A reprodução efetiva, incluindo o codec de áudio dentro de um arquivo de vídeo, depende do decodificador do navegador ou do sistema operacional. Para a exibição de vídeo, consulte o [guia do Player de música](music-player.md#video).

Para incluir arquivos MIDI/KAR (`.mid`, `.midi`, `.kar`) e MusicXML (`.musicxml`, `.xml`, `.mxl`), ative **Incluir arquivos MIDI na Biblioteca de música** nas mesmas configurações e depois adicione ou reescaneie uma pasta. Essa opção fica desativada por padrão; alterá-la não modifica imediatamente o catálogo existente. Para ouvir esses arquivos, adicione SoundFont Player e carregue um instrumento, ou selecione um **Dispositivo de saída MIDI** externo; veja [Arquivos MIDI](music-player.md#arquivos-midi) e [Arquivos MusicXML](music-player.md#musicxml-files).
Depois de ativar **Incluir arquivos MIDI na Biblioteca de música**, ative **Incluir arquivos MIDI dentro de arquivos compactados (ZIP, LZH etc.)** para incluir arquivos MIDI, KAR e MusicXML de pacotes ZIP, LZH/LHA, tar, gzip ou tar comprimido com gzip. A opção fica desativada por padrão e entra em vigor ao adicionar ou reescanear uma pasta. A biblioteca adiciona até 500 faixas por pacote e ignora arquivos protegidos por senha e pacotes RAR ou 7z. Para exibir a capa, procura primeiro na pasta da faixa dentro do pacote e depois na pasta em que o pacote está.

Essas configurações afetam apenas a Biblioteca de música. Você ainda pode abrir arquivos compatíveis diretamente no Player de música.

## Abrir a Biblioteca de música

- **Layout para PC:** Clique no botão **Biblioteca de música** no cabeçalho.
- **Layout móvel:** Abra a aba **Biblioteca** na navegação inferior.
- **Aplicativo desktop:** Você também pode usar **Visualizar > Biblioteca de música** ou **Ctrl+L** (**Command+L** no macOS).

Para voltar à edição de efeitos, clique no botão **Effect Pipeline** no layout para PC, volte para a aba **Efeitos** no layout móvel ou use **Visualizar > Effect Pipeline** ou **Ctrl+E** (**Command+E** no macOS) no aplicativo desktop.

Se quiser que a Biblioteca de música seja a primeira tela exibida ao iniciar, abra **Configurações > Configuração...** e defina **Visualização ao iniciar:** como **Biblioteca de música**. Na lista ao lado de Biblioteca de música, escolha qual seção será exibida primeiro: **Faixas**, **Arquivos**, **Álbuns**, **Artistas**, **Gêneros**, **Subpastas**, **Pastas** ou **Playlists**.

## Adicionar pastas de música

1. Abra a Biblioteca de música.
2. Selecione **Adicionar pasta de música**.
3. Escolha a pasta que contém suas músicas. Em navegadores móveis ou sem acesso persistente a pastas, o seletor pode pedir para escolher os arquivos da pasta em vez de conceder acesso contínuo à pasta.
4. Aguarde o término da varredura. A linha de status mostra o número de faixas e álbuns e o progresso durante a indexação.

Se você tentar adicionar uma pasta que já está dentro de uma pasta existente da biblioteca, o EffeTune avisa em vez de indexar conteúdo duplicado. Se adicionar uma pasta pai que contém pastas já indexadas, o EffeTune pode mesclá-las na nova pasta.

## Navegação e pesquisa

Use as abas de navegação para explorar sua coleção:

- **Faixas:** Todas as faixas indexadas (uma tabela ordenável no PC; uma lista compacta no celular).
- **Arquivos:** Faixas listadas por caminho de arquivo para escolher um arquivo diretamente. As faixas definidas por uma folha CUE aparecem como entradas separadas.
- **Álbuns:** Álbuns agrupados a partir dos metadados das faixas.
- **Artistas:** Artistas e artistas do álbum obtidos dos metadados (valores separados por ponto e vírgula, como `Artist A; Artist B`, são indexados em cada artista mantendo o crédito completo exibido).
- **Gêneros:** Grupos de gênero obtidos dos metadados.
- **Subpastas:** Faixas agrupadas pela subpasta pai direta dentro de cada pasta raiz indexada (por exemplo, `Artist/Album`).
- **Pastas:** Pastas raiz registradas, seu estado de varredura e sua hierarquia de pastas.
- **Adicionadas recentemente:** Faixas indexadas recentemente.
- **Playlists:** Playlists criadas ou importadas dentro da Biblioteca de música.

Em **Pastas**, abra uma raiz registrada para navegar por suas pastas na **Visualização em árvore** ou mude para a **Visualização plana** para listar todas as faixas dessa raiz de uma só vez. Na **Visualização em árvore**, pastas com apenas uma subpasta e sem faixas diretas são combinadas em uma única linha (como `Artist / Album`) para ir direto à pasta do álbum, enquanto o caminho de navegação permite abrir qualquer pasta intermediária.

Use **Pesquisar na biblioteca** para filtrar a visualização atual. As listas de faixas mostram apenas as que correspondem à busca. Visualizações como **Álbuns** e **Artistas** mostram os itens que incluem pelo menos uma faixa correspondente. Abra um item para ver as faixas que correspondem à busca. Você também pode encontrar uma playlist pelo nome. Se o nome contiver todos os termos da busca, a playlist mostra todas as faixas ao ser aberta.

Em **Pastas**, a busca na **Visualização em árvore** reúne em uma só lista as faixas da pasta atual e de suas subpastas que correspondem à busca. O filtro continua ativo ao trocar de visualização. Limpe o campo de busca ou pressione **Esc** para voltar a ver a lista completa na visualização atual.

Termos com três ou mais caracteres correspondem a qualquer parte do título, artista, álbum, gênero, nome do arquivo ou caminho; termos de um ou dois caracteres correspondem ao início de uma palavra.

No PC, clique nos cabeçalhos da tabela de faixas (**N.º da faixa**, **Título**, **Artista**, **Álbum**, **Gênero** ou **Tempo**) ou use a lista **Ordenar** nas outras visualizações. No celular, use a lista **Ordenar** para mudar a ordem em qualquer visualização fora das playlists salvas.

Quando um resultado de pesquisa, nível de pasta, álbum, artista, gênero, subpasta ou playlist contém 300 faixas ou menos, todas as faixas são selecionadas por padrão para que você possa iniciar a reprodução imediatamente. Resultados com 301 faixas ou mais não são selecionados automaticamente; use as caixas de seleção das linhas, **Selecionar tudo** ou **Desmarcar tudo** para alterar a seleção. No celular, toque e segure qualquer linha de faixa para mostrar as caixas e os controles de seleção.

Se faltarem tags, o EffeTune usa o nome do arquivo e da pasta. As propriedades da faixa mostram o caminho do arquivo, formato, taxa de amostragem, profundidade de bits, taxa de bits, metadados e, nas faixas CUE, o caminho da folha CUE e o trecho da faixa.

## Arquivos de álbum com CUE

Coloque uma folha `.cue` externa na mesma pasta dos arquivos WAV ou FLAC que ela referencia e adicione ou reescaneie a pasta. Cada entrada `TRACK ... AUDIO` válida aparece como uma faixa individual na Biblioteca de música.

Para a capa, a Biblioteca de música verifica primeiro a imagem incorporada no áudio de origem e, em seguida, procura ao lado do arquivo `.cue` por `cover.jpg`, `cover.png`, `front.jpg`, `front.png` ou uma imagem com o mesmo nome do arquivo de áudio.

Você também pode abrir uma folha `.cue` diretamente pelo player (**Abrir arquivos de música**, **Arquivo > Abrir arquivo de música...** no desktop ou **Abrir música** no celular):
- **Aplicativo desktop:** Selecione apenas o arquivo `.cue`.
- **Navegador Chromium em PC:** Se a pasta do álbum já estiver registrada na Biblioteca de música com permissão concedida, selecione apenas o arquivo `.cue`.
- **Outros navegadores:** Selecione o arquivo `.cue` junto com todos os arquivos WAV/FLAC que ele referencia, e somente eles, além de uma imagem de capa correspondente, se quiser.

Se uma folha CUE for inválida ou seus arquivos de áudio não puderem ser associados, o EffeTune avisa e importa os arquivos WAV ou FLAC como faixas únicas de arquivo inteiro. Corrija a folha CUE ou os nomes dos arquivos e reescaneie a pasta para tentar de novo.

## Reproduzir a partir da biblioteca

Selecione uma faixa, álbum, artista, gênero, subpasta, pasta, resultado de pesquisa ou playlist e escolha:

- **Reproduzir:** Substitui a fila atual do player e inicia a reprodução.
- **Aleatório:** Reproduz a seleção em ordem aleatória.
- **Reproduzir a seguir:** Insere a seleção após a faixa atual.
- **Adicionar à fila:** Adiciona a seleção ao final da fila.
- **Adicionar à playlist:** Adiciona a seleção a uma playlist da Biblioteca de música.

No PC, clique duas vezes na linha de uma faixa para reproduzir a partir dela, ou clique com o botão direito / abra **Mais** para ver as ações da faixa. No celular, toque em uma faixa para reproduzi-la ou mantenha pressionado para selecionar várias faixas.

## Navegar com o teclado ou o direcional (D-pad)

Use as teclas de seta e Enter para navegar pela Biblioteca de música e controlar a reprodução. O direcional de um controle remoto funciona da mesma forma quando o dispositivo reconhece o controle como um teclado.

| Tecla | Ação |
| --- | --- |
| Setas | Mova-se entre itens e controles. Na linha de uma faixa, pressione a seta para a direita para chegar aos botões da linha. Pressione Enter em **Mais** para abrir o menu da faixa. |
| Enter | Reproduza uma faixa, abra um item ou acione um controle. Pressione Enter no nome da faixa no player para abrir o menu dela. Para mudar a posição da reprodução ou o volume, pressione Enter no controle deslizante e ajuste com as setas para a esquerda ou para a direita. |
| Escape, Voltar (Back) ou Backspace | Feche um menu ou volte à tela anterior. Na tela de detalhes, use Voltar ou Backspace para voltar sem precisar limpar a seleção primeiro. |

## Atualizar e reconectar pastas

Use **Reescanear** após adicionar, remover, renomear ou editar tags de arquivos nas suas pastas de música. A nova varredura atualiza as faixas modificadas, remove do catálogo os arquivos excluídos e reconecta itens de playlists quando arquivos correspondentes são encontrados.

No Android, o EffeTune mantém a tela ligada durante a varredura enquanto o aplicativo está em primeiro plano. O status mostra quantos itens já foram verificados e é atualizado conforme as informações das faixas são lidas.

Estado das pastas em **Pastas**:
- **OK:** Pronta para navegar e reproduzir.
- **Não escaneado:** Adicionada, mas ainda não indexada.
- **Não encontrado:** O caminho da pasta não foi mais encontrado.
- **Reconectar:** A permissão do navegador ou da pasta é necessária novamente; clique em **Reconectar** e conceda acesso à mesma pasta.

Se não for possível abrir uma faixa da biblioteca porque a pasta está offline, reconecte ou importe a pasta novamente.

Escolher **Remover** apenas retira a pasta do catálogo do EffeTune; seus arquivos no disco nunca são excluídos.

## Análise de sonoridade {#loudness-analysis}

Selecione **Analisar sonoridade** na parte superior da biblioteca para medir as faixas novas ou modificadas. Você pode cancelar e retomar o trabalho iniciando a análise novamente. Para usar as medições, escolha **Faixa** ou **Álbum** em **Configuração de Áudio** → **ReplayGain**. As **Propriedades** da faixa mostram a sonoridade geral (LUFS), o maior pico verdadeiro (dBTP) e a faixa de sonoridade (LU). Quanto maior a faixa, maior a diferença entre trechos suaves e fortes.

O EffeTune pode medir MP3, AAC, FLAC, WAV, Vorbis e Opus, além de trilhas de áudio de vídeos compatíveis e faixas individuais de folhas CUE. A compatibilidade depende do decodificador. O aplicativo para macOS também mede ALAC. A análise aceita áudio mono, estéreo e 5.1. DSD, MIDI, MusicXML e músicas da rede ficam de fora. Se algum arquivo estiver indisponível, reconecte a pasta e execute a análise novamente.

Nos aplicativos de desktop, Android e iOS (versão nativa em desenvolvimento), **Gravar tags ReplayGain** salva as medições nos arquivos FLAC, MP3 e M4A compatíveis para uso em outros players. No aplicativo Android, os arquivos precisam estar em uma pasta na qual o EffeTune possa renomear e excluir arquivos. Ao confirmar, você altera os arquivos originais e substitui as tags ReplayGain existentes. As tags são gravadas para atingir o **Alvo das tags (LUFS)** de **Configuração de Áudio** (padrão −18 LUFS, a referência do ReplayGain), independentemente do alvo de reprodução. Com outro alvo e **Evitar clipping** ativado, os ganhos gravados mantêm o pico verdadeiro dentro do **Limite de pico (dB)**. Faixas CUE são ignoradas. Até você gravar as tags, as medições ficam na biblioteca. Na versão de iOS em desenvolvimento, selecione a pasta das faixas em Arquivos. O provedor de armazenamento precisa permitir a criação de um arquivo temporário e a substituição do original. Se o acesso for somente para leitura, use as medições na biblioteca. A substituição das tags em dispositivos iOS ainda precisa ser verificada.

## Playlists

As playlists da Biblioteca de música são salvas dentro do EffeTune e podem conter faixas de qualquer pasta indexada:

- Crie uma playlist a partir de faixas selecionadas na biblioteca ou salve a fila atual do player como uma playlist.
- Use **Renomear**, **Duplicar** e **Excluir** para gerenciar playlists, e arraste faixas (ou use **Mover para cima** / **Mover para baixo**) para mudar a ordem das faixas.
- Use **Importar playlist** para arquivos M3U, M3U8, PLS e XSPF, e **Exportar M3U8** ou **Exportar XSPF** dentro de uma playlist para exportá-la.

### Reproduzidas recentemente e Favoritos

Duas playlists automáticas aparecem na grade de playlists depois de usadas:

- **Reproduzidas recentemente:** Mantém as últimas 100 faixas diferentes reproduzidas pela Biblioteca de música, da mais recente para a mais antiga.
- **Favoritos:** Reúne as faixas marcadas com a **☆** ao lado da faixa no PC ou com **Adicionar aos favoritos** no menu **Mais** da faixa (no PC, também disponível com o botão direito). Clique no botão de reprodução do cartão **Favoritos** para iniciá-la imediatamente.

Os nomes acompanham o idioma atual da interface e não podem ser renomeados, mas você pode duplicar, exportar ou excluir essas playlists como qualquer outra.

### Importar e exportar playlists

As varreduras de pastas importam automaticamente arquivos de playlist compatíveis encontrados nas suas pastas de música e os atualizam ao reescanear quando o arquivo de playlist muda no disco; essa atualização substitui as edições que você fez nessa playlist no EffeTune. Entradas sem correspondência são mantidas como itens não resolvidos para que sejam vinculadas automaticamente quando a pasta correspondente for adicionada ou reconectada.

Ao exportar uma playlist, ative **Caminhos relativos** se quiser mover o arquivo M3U8 ou XSPF exportado junto com a pasta de música. Na exportação para M3U8 ou XSPF, as faixas CUE e as que estão dentro de arquivos compactados são omitidas. O EffeTune informa quantas faixas foram ignoradas.

## Segurança e local de armazenamento

- A Biblioteca de música lê arquivos de áudio e metadados sem modificar seus arquivos no disco.
- Limpar os dados do site no navegador remove o catálogo e as playlists do aplicativo web; exporte as playlists importantes para mantê-las.
- Coleções grandes são carregadas progressivamente conforme você rola a tela. Use a Biblioteca de música em uma única janela do EffeTune por vez.

## Música na sua rede

Use **Library** para explorar este dispositivo ou um servidor detectado. Escolha o dispositivo de reprodução no topo da janela no PC ou em **Mais** no celular. Trocar a biblioteca muda apenas a navegação e a busca. Adicionar pastas, refazer a varredura e outras tarefas locais ficam disponíveis com **Este dispositivo** selecionado.

Ao explorar a biblioteca de outro EffeTune, use **Tracks**, **Albums**, **Artists**, **Genres**, **Subfolders**, **Files**, **Folders**, **Recently Added** e **Playlists** como no seu dispositivo. Busque na biblioteca selecionada, ordene suas listas e abra um álbum, artista ou gênero para ver as faixas. Em **Folders**, use **Tree** para navegar pela estrutura de pastas ou **Flat** para listar todas as faixas da pasta selecionada. Só aparecem músicas compartilhadas. Você pode explorar e reproduzir as playlists remotas; para editá-las, use o dispositivo de origem.

Outros servidores de música mostram as categorias e a estrutura de pastas que disponibilizam; a busca e a ordenação só ficam disponíveis quando o servidor oferece suporte.

<a id="subsonic"></a>

Ao usar este iPhone ou iPad para reproduzir música de um servidor que só envia faixas completas, a reprodução começa depois que a faixa termina de baixar.

### Servidores Subsonic / OpenSubsonic

No aplicativo de desktop, no Android ou na versão nativa do iOS em desenvolvimento, abra **Configurações > Configuração... > Rede > Subsonic / OpenSubsonic**. Preencha **Nome**, **URL do servidor**, **Usuário** e **Senha**, e escolha **Adicionar**. No Android e na versão de iOS em desenvolvimento, a URL do servidor precisa começar com `https://`. Selecione o servidor em **Library** para explorar álbuns, faixas e playlists do servidor, pesquisar e reproduzir ou adicionar músicas à fila do destino escolhido. A ordem e as faixas repetidas são preservadas; edite playlists no servidor. **Testar conexão** verifica uma conexão salva e **Remover** a desconecta.

Na PWA, escolha **Library > Adicionar servidor de música…** para conectar diretamente por HTTPS. O servidor deve permitir acesso pelo navegador (CORS); conexão e login duram apenas durante a sessão. Para reproduzir em outro dispositivo, ou se o acesso direto falhar, adicione o servidor em um aplicativo EffeTune cadastrado (desktop, Android ou versão nativa do iOS em desenvolvimento) e permita acessar outros servidores nele. Escolha a biblioteca oferecida por esse dispositivo; veja a [configuração da PWA](openhome.md#pwa).

O áudio original tem preferência. Quando necessário para o destino, pode ser usado um fluxo convertido pelo servidor, cujo formato e qualidade podem diferir do arquivo armazenado. O EffeTune não adiciona codecs nem converte o áudio. Os formatos e a busca dentro da faixa dependem do servidor e do reprodutor.

Para tocar faixas da Music Library em outro reprodutor, primeiro compartilhe sua pasta em **Configurações > Configuração... > Rede > Compartilhamento da biblioteca**. Os formatos e efeitos disponíveis dependem do destino; trechos CUE não estão disponíveis como faixas de rede separadas. Consulte [música em rede e controle remoto](openhome.md) para configurar, parear os efeitos e solucionar problemas de conexão.

Para reproduzir arquivos locais individuais sem ativar o compartilhamento da biblioteca, escolha outro reprodutor e use **Open music files**. O EffeTune disponibiliza apenas os arquivos selecionados para esse reprodutor; mantenha o aplicativo aberto no dispositivo de origem.

## Música compartilhada na PWA

Na PWA, você pode explorar a biblioteca compartilhada por um aplicativo EffeTune cadastrado, seja ele desktop, Android ou iOS nativo em desenvolvimento, e os outros servidores de música aos quais esse aplicativo permite acesso. Você pode ouvir a música com os efeitos deste dispositivo ou reproduzi-la em um reprodutor de rede autorizado. Arquivos locais da PWA não podem ser enviados a outro reprodutor. Consulte [configuração e reprodução pela PWA](openhome.md#pwa) para adicionar dispositivos e conhecer as permissões do navegador e os requisitos de conexão.

[← Voltar para o README](README.md)

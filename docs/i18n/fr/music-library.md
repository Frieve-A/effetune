---
title: "Utiliser la Bibliothèque musicale - Parcourir et lire vos fichiers musicaux locaux - EffeTune"
description: "Découvrez comment créer une Bibliothèque musicale dans EffeTune, rechercher et lire de la musique à partir de sous-dossiers ou de métadonnées, et gérer les listes de lecture."
lang: fr
---

# Utiliser la Bibliothèque musicale

La Bibliothèque musicale indexe les dossiers de musique que vous sélectionnez afin de parcourir votre collection locale par morceaux, fichiers, albums, artistes, genres, sous-dossiers, dossiers, ajouts récents ou listes de lecture. Comme pour la lecture normale de fichiers musicaux, le son passe par le pipeline d’effets EffeTune actif.

La Bibliothèque musicale conserve son catalogue, le cache des pochettes et les listes de lecture dans l’application. L’indexation laisse vos fichiers audio intacts. L’écriture des balises ReplayGain se fait séparément, après confirmation.

## Environnements disponibles {#availability}

- **Application de bureau :** utilise l’analyse complète des dossiers et conserve les dossiers sélectionnés d’un lancement à l’autre. Elle permet aussi d’afficher un morceau dans son dossier.
- **Version native iOS en développement :** choisissez un dossier dans Fichiers pour en autoriser l’accès. EffeTune le retrouve au prochain lancement. Si vous déplacez le dossier ou si le fournisseur retire l’accès, sélectionnez-le à nouveau.
- **Navigateurs Chromium sur PC avec File System Access :** conservent l’accès aux dossiers sélectionnés après un rechargement. Le navigateur peut redemander l’autorisation.
- **Navigateurs mobiles, Safari, Firefox et autres navigateurs sans File System Access :** ne conservent l’accès aux fichiers sélectionnés que pendant la session en cours. Le catalogue reste enregistré, mais sélectionnez de nouveau le dossier ou les fichiers après chaque rechargement pour qu’EffeTune puisse les rattacher.

La Bibliothèque musicale indexe les extensions de fichiers audio courantes telles que MP3, WAV, OGG, FLAC, Opus, M4A et AAC. Elle peut aussi utiliser une feuille CUE externe pour découper en pistes individuelles un fichier d’album WAV ou FLAC placé dans le même dossier.

La Bibliothèque musicale indexe aussi les fichiers `.dsf` et `.dff`. Relancez l’analyse d’un dossier déjà ajouté pour les trouver ; consultez [Fichiers DSD](music-player.md#dsd-files) pour connaître les formats lisibles.

Pour inclure les fichiers MP4, WebM, M4V, MOV, MKV et 3GP, activez **Inclure les formats vidéo dans la Bibliothèque musicale** dans **Paramètres > Configuration... > Général**, puis ajoutez un dossier ou relancez son analyse. Cette option est désactivée par défaut ; sa modification ne change pas immédiatement le catalogue existant. La prise en charge effective de la lecture, y compris le codec audio d’un fichier vidéo, dépend du décodeur du navigateur ou du système d’exploitation. Pour l’affichage des vidéos, consultez le [guide du lecteur de musique](music-player.md#video).

Pour inclure les fichiers MIDI/KAR (`.mid`, `.midi`, `.kar`) et MusicXML (`.musicxml`, `.xml`, `.mxl`), activez **Inclure les fichiers MIDI dans la Bibliothèque musicale** dans les mêmes paramètres, puis ajoutez un dossier ou relancez son analyse. Cette option est désactivée par défaut ; sa modification ne change pas immédiatement le catalogue existant. Pour écouter ces fichiers, ajoutez SoundFont Player et chargez un instrument, ou sélectionnez un appareil externe dans **Périphérique de sortie MIDI** ; consultez [Fichiers MIDI](music-player.md#fichiers-midi) et [Fichiers MusicXML](music-player.md#musicxml-files).

Une fois **Inclure les fichiers MIDI dans la Bibliothèque musicale** activé, cochez **Inclure les fichiers MIDI contenus dans des archives (ZIP, LZH, etc.)** pour ajouter les fichiers MIDI, KAR et MusicXML contenus dans des archives ZIP, LZH/LHA, tar, gzip ou tar compressées avec gzip. Cette option est désactivée par défaut et s’applique à l’ajout ou à la nouvelle analyse d’un dossier. La bibliothèque ajoute jusqu’à 500 morceaux par archive et ignore les fichiers protégés par mot de passe ainsi que les archives RAR et 7z. Pour la pochette, elle cherche d’abord dans le dossier du morceau à l’intérieur de l’archive, puis dans le dossier où se trouve l’archive.

Ces paramètres concernent uniquement la Bibliothèque musicale. Vous pouvez toujours ouvrir les fichiers compatibles directement dans le lecteur de musique.

## Ouvrir la Bibliothèque musicale

- **Disposition ordinateur :** cliquez sur le bouton **Bibliothèque musicale** dans l’en-tête.
- **Disposition mobile :** ouvrez l’onglet **Bibliothèque** dans la navigation en bas de l’écran.
- **Application de bureau :** utilisez aussi **Affichage > Bibliothèque musicale** ou **Ctrl+L** (**Command+L** sur macOS).

Pour revenir à l’édition des effets, cliquez sur le bouton **Effect Pipeline** en disposition ordinateur, revenez à l’onglet **Effets** en disposition mobile, ou utilisez **Affichage > Effect Pipeline** ou **Ctrl+E** (**Command+E** sur macOS) dans l’application de bureau.

Pour afficher la Bibliothèque musicale dès le démarrage, ouvrez **Paramètres > Configuration...**, puis réglez **Vue au démarrage :** sur **Bibliothèque musicale**. Utilisez la liste située à côté de Bibliothèque musicale pour choisir la vue ouverte en premier : **Morceaux**, **Fichiers**, **Albums**, **Artistes**, **Genres**, **Sous-dossiers**, **Dossiers** ou **Listes de lecture**.

## Ajouter un dossier de musique

1. Ouvrez la Bibliothèque musicale.
2. Sélectionnez **Ajouter un dossier de musique**.
3. Choisissez le dossier contenant votre musique. Sur mobile ou dans les navigateurs utilisant le mode de repli, le sélecteur peut demander de choisir le contenu du dossier au lieu d’accorder un accès persistant au dossier.
4. Attendez la fin de l’analyse. La ligne d’état affiche le nombre de morceaux et d’albums ainsi que la progression de l’indexation.

Si vous ajoutez un dossier déjà inclus dans un dossier existant de la bibliothèque, EffeTune vous avertit au lieu d’indexer des doublons. Si vous ajoutez un dossier parent contenant des dossiers déjà indexés, EffeTune propose de les fusionner dans le nouveau dossier.

## Parcourir et rechercher

Utilisez les onglets de navigation pour parcourir votre collection :

- **Morceaux :** tous les morceaux indexés (tableau triable sur PC, liste compacte sur mobile).
- **Fichiers :** morceaux classés par chemin de fichier pour les choisir directement. Les pistes définies par une feuille CUE apparaissent comme des entrées distinctes.
- **Albums :** albums regroupés à partir des métadonnées des morceaux.
- **Artistes :** artistes et artistes d’album issus des métadonnées (les valeurs séparées par des points-virgules comme `Artist A; Artist B` sont indexées sous chaque artiste tout en conservant l’affichage complet).
- **Genres :** genres regroupés à partir des métadonnées.
- **Sous-dossiers :** morceaux regroupés selon leur sous-dossier parent direct dans chaque dossier racine indexé (par exemple `Artist/Album`).
- **Dossiers :** dossiers racines enregistrés, état d’analyse et hiérarchie de dossiers.
- **Ajouts récents :** morceaux récemment indexés.
- **Listes de lecture :** listes de lecture créées ou importées dans la Bibliothèque musicale.

Dans **Dossiers**, ouvrez une racine enregistrée pour parcourir ses dossiers en **Arborescence** ou passez en **Vue à plat** pour lister d’un coup tous les morceaux de cette racine. En **Arborescence**, les dossiers à sous-dossier unique qui ne contiennent aucun morceau direct sont regroupés sur une seule ligne (par exemple `Artist / Album`) pour accéder directement au dossier de l’album, tandis que le fil d’Ariane permet d’ouvrir tout dossier intermédiaire.

Utilisez **Rechercher dans la bibliothèque** pour filtrer la vue actuelle. Les listes de morceaux se limitent à ceux qui correspondent à la recherche. Les vues comme **Albums** et **Artistes** affichent les éléments qui contiennent au moins un morceau correspondant. Ouvrez un élément pour voir les morceaux qui correspondent. Vous pouvez aussi retrouver une liste de lecture par son nom. Si ce nom contient tous les termes de la recherche, vous verrez tous ses morceaux en l’ouvrant.

Dans **Dossiers**, une recherche en mode **Arborescence** regroupe dans une seule liste les morceaux du dossier actuel et de ses sous-dossiers qui correspondent à la recherche. Le filtre reste actif quand vous changez de vue. Effacez le contenu du champ de recherche ou appuyez sur **Échap** pour retrouver la liste complète dans la vue actuelle.

Les termes d’au moins trois caractères correspondent à n’importe quelle partie du titre, de l’artiste, de l’album, du genre, du nom de fichier ou du chemin ; les termes d’un ou deux caractères correspondent au début des mots.

Sur PC, cliquez sur les en-têtes du tableau des morceaux (**N° de piste**, **Titre**, **Artiste**, **Album**, **Genre** ou **Durée**) ou utilisez la liste **Trier** dans les autres vues. Sur mobile, utilisez la liste **Trier** dans toutes les vues hors listes de lecture enregistrées.

Lorsqu’un résultat de recherche, un niveau de dossier, un album, un artiste, un genre, un sous-dossier ou une liste de lecture contient 300 morceaux ou moins, tous les morceaux sont sélectionnés par défaut pour lancer la lecture immédiatement. À partir de 301 morceaux, rien n’est sélectionné automatiquement ; utilisez les cases à cocher des lignes, **Tout sélectionner** ou **Tout désélectionner** pour modifier la sélection. Sur mobile, maintenez le doigt sur une ligne de morceau pour afficher les cases à cocher et les commandes de sélection.

Si les tags sont absents, EffeTune utilise le nom du fichier et du dossier. Les propriétés d’un morceau affichent le chemin du fichier, le format, la fréquence d’échantillonnage, la profondeur de bits, le débit binaire, les métadonnées et, pour les pistes CUE, le chemin de la feuille CUE et la plage du morceau.

## Fichiers d'album avec CUE

Placez une feuille `.cue` externe dans le même dossier que les fichiers WAV ou FLAC qu’elle référence, puis ajoutez ou analysez de nouveau le dossier. Chaque entrée `TRACK ... AUDIO` valide apparaît comme un morceau distinct dans la Bibliothèque musicale.

Pour la pochette, la Bibliothèque musicale vérifie d’abord l’image intégrée au fichier audio source, puis recherche à côté du fichier `.cue` les fichiers `cover.jpg`, `cover.png`, `front.jpg`, `front.png` ou une image portant le nom du fichier audio.

Vous pouvez aussi ouvrir une feuille `.cue` directement depuis le lecteur (**Ouvrir des fichiers musicaux**, **Fichier > Ouvrir un fichier musical...** sur ordinateur, ou **Ouvrir la musique** sur mobile) :
- **Application de bureau :** sélectionnez uniquement le fichier `.cue`.
- **Navigateur Chromium sur PC :** si le dossier de l’album est déjà enregistré dans la Bibliothèque musicale avec l’autorisation accordée, sélectionnez uniquement le fichier `.cue`.
- **Autres navigateurs :** sélectionnez le fichier `.cue` avec tous les fichiers WAV/FLAC qu’il référence, et uniquement ceux-là, ainsi qu’une image de pochette correspondante si vous le souhaitez.

Si une feuille CUE n’est pas valide ou si ses fichiers audio ne peuvent pas être associés, EffeTune vous en informe et importe chaque fichier WAV ou FLAC comme un seul morceau couvrant tout le fichier. Corrigez la feuille CUE ou les noms de fichiers, puis réanalysez le dossier pour réessayer.

## Lire depuis la bibliothèque

Sélectionnez un morceau, un album, un artiste, un genre, un sous-dossier, un dossier, un résultat de recherche ou une liste de lecture, puis choisissez :

- **Lire** pour remplacer la file d’attente actuelle du lecteur et démarrer la lecture.
- **Aléatoire** pour lire la sélection dans un ordre aléatoire.
- **Lire ensuite** pour insérer la sélection juste après le morceau en cours.
- **Ajouter à la file** pour ajouter la sélection à la fin de la file d’attente.
- **Ajouter à une liste** pour enregistrer la sélection dans une liste de lecture de la Bibliothèque musicale.

Sur PC, double-cliquez sur une ligne de morceau pour lancer la lecture à partir de ce titre, ou faites un clic droit / ouvrez **Plus** pour accéder aux actions du morceau. Sur mobile, touchez un morceau pour le lire ou maintenez le doigt dessus pour sélectionner plusieurs morceaux.

## Naviguer au clavier ou avec une croix directionnelle (D-pad)

Utilisez les flèches et la touche Entrée pour parcourir la Bibliothèque musicale et contrôler la lecture. La croix directionnelle d’une télécommande reconnue comme clavier fonctionne de la même manière.

| Touche | Action |
| --- | --- |
| Flèches | Déplacez-vous entre les éléments et les commandes. Sur la ligne d’un titre, appuyez sur la flèche droite pour atteindre ses boutons, puis sur Entrée sur **Plus** pour ouvrir le menu du titre. |
| Entrée (Enter) | Lancez un titre, ouvrez un élément ou activez une commande. Appuyez sur Entrée sur le nom du titre dans le lecteur pour ouvrir son menu. Pour changer la position de lecture ou le volume, appuyez sur Entrée sur le curseur, puis utilisez les flèches gauche et droite. |
| Échap, Retour (Back) ou Retour arrière (Backspace) | Fermez un menu ou revenez à l’écran précédent. Depuis la vue détaillée, Retour ou Retour arrière vous ramène à l’écran précédent sans avoir à désélectionner d’abord les éléments. |

## Mettre à jour et reconnecter les dossiers

Utilisez **Analyser à nouveau** après avoir ajouté, supprimé, renommé ou modifié les tags de fichiers dans vos dossiers de musique. La nouvelle analyse met à jour les morceaux modifiés, retire les fichiers supprimés du catalogue et rattache automatiquement les entrées de listes de lecture lorsque des fichiers correspondants sont trouvés.

Sur Android, EffeTune maintient l’écran allumé pendant l’analyse tant que l’application est au premier plan. La progression indique le nombre d’éléments vérifiés et se met à jour à mesure que les informations des morceaux sont lues.

État des dossiers dans **Dossiers** :
- **OK :** prêt à être parcouru et lu.
- **Non analysé :** ajouté, mais pas encore indexé.
- **Introuvable :** le chemin du dossier est introuvable.
- **Reconnecter :** l’autorisation du navigateur ou du dossier est de nouveau requise ; cliquez sur **Reconnecter** et accordez l’accès au même dossier.

Si un morceau de la bibliothèque ne peut pas être ouvert parce que son dossier est hors ligne, reconnectez ou réimportez ce dossier.

Choisir **Retirer** enlève uniquement le dossier du catalogue d’EffeTune ; vos fichiers sur le disque ne sont jamais supprimés.

## Analyse de la sonie {#loudness-analysis}

Sélectionnez **Analyser la sonie** en haut de la bibliothèque pour mesurer les morceaux nouveaux ou modifiés. Vous pouvez annuler, puis relancer l’analyse pour la poursuivre. Pour utiliser les mesures, choisissez **Piste** ou **Album** sous **ReplayGain** dans **Configuration audio**. Les **Propriétés** d’un morceau indiquent sa sonie globale (LUFS), sa crête vraie maximale (dBTP) et sa plage de sonie (LU). Une plage plus large indique un écart plus marqué entre passages doux et forts.

EffeTune peut mesurer les fichiers MP3, AAC, FLAC, WAV, Vorbis et Opus, les bandes-son vidéo compatibles et chaque piste d’une feuille CUE. Les formats disponibles dépendent du décodeur. L’application macOS mesure également les fichiers ALAC. L’analyse prend en charge le mono, la stéréo et le 5.1. Les fichiers DSD, MIDI et MusicXML et la musique en réseau en sont exclus. Si des fichiers sont inaccessibles, reconnectez leur dossier et relancez l’analyse.

Dans les applications de bureau, Android et iOS (version native en développement), **Écrire les balises ReplayGain** enregistre les mesures dans les fichiers FLAC, MP3 et M4A compatibles pour les utiliser dans d’autres lecteurs. Dans l’application Android, les fichiers doivent se trouver dans un dossier où EffeTune peut renommer et supprimer des fichiers. La confirmation modifie les fichiers originaux et remplace leurs balises ReplayGain existantes. Les balises visent la **Cible des balises (LUFS)** définie dans **Configuration audio** (−18 LUFS par défaut, la référence ReplayGain), quelle que soit la cible de lecture. Avec une autre cible et **Éviter l’écrêtage** activé, les gains écrits maintiennent la crête vraie sous le **Plafond de crête (dB)**. Les pistes CUE sont ignorées. Les mesures restent dans la bibliothèque tant que vous ne les écrivez pas dans les fichiers. Dans la version iOS en développement, sélectionnez le dossier des morceaux dans Fichiers. Le fournisseur de stockage doit permettre la création d’un fichier temporaire et le remplacement de l’original. Si le dossier est en lecture seule, conservez les résultats dans la bibliothèque. Le remplacement des balises sur appareil iOS reste à vérifier.

## Listes de lecture

Les listes de lecture de la Bibliothèque musicale sont enregistrées dans EffeTune et peuvent regrouper des morceaux issus de n’importe quel dossier indexé :

- Créez une liste de lecture à partir de morceaux sélectionnés dans la bibliothèque ou enregistrez la file d’attente actuelle du lecteur comme liste de lecture.
- Utilisez **Renommer**, **Dupliquer** et **Supprimer** pour gérer vos listes de lecture, et faites glisser les morceaux (ou utilisez **Monter** / **Descendre**) pour modifier leur ordre.
- Utilisez **Importer une liste** pour les fichiers M3U, M3U8, PLS et XSPF, et **Exporter M3U8** ou **Exporter XSPF** depuis une liste de lecture pour l’exporter.

### Titres récemment écoutés et Favoris

Deux listes de lecture automatiques apparaissent dans la grille des listes de lecture dès qu’elles sont utilisées :

- **Titres récemment écoutés :** conserve les 100 derniers morceaux distincts lus depuis la Bibliothèque musicale, du plus récent au plus ancien.
- **Favoris :** regroupe les morceaux marqués avec l’**☆** affichée à côté d’un morceau sur PC, ou avec **Ajouter aux favoris** dans le menu **Plus** du morceau (également accessible par clic droit sur PC). Cliquez sur le bouton de lecture de la carte **Favoris** pour lancer la liste immédiatement.

Leur nom suit la langue de l’interface et ne peut pas être renommé, mais vous pouvez les dupliquer, les exporter ou les supprimer comme n’importe quelle liste de lecture.

### Importer et exporter des listes de lecture

L’analyse d’un dossier importe automatiquement les fichiers de listes de lecture pris en charge trouvés dans vos dossiers de musique et les met à jour lors d’une nouvelle analyse si le fichier a changé sur le disque ; cette mise à jour remplace les modifications apportées à cette liste dans EffeTune. Les entrées sans correspondance sont conservées comme éléments non résolus afin d’être rattachées automatiquement lorsque le dossier correspondant est ajouté ou reconnecté.

Lors de l’exportation d’une liste de lecture, activez **Chemins relatifs** si vous souhaitez déplacer le fichier M3U8 ou XSPF exporté avec votre dossier de musique. L’exportation en M3U8 ou XSPF omet les pistes CUE et les morceaux contenus dans des archives. EffeTune indique le nombre de morceaux ignorés.

## Sécurité et stockage

- La Bibliothèque musicale lit les fichiers audio et les métadonnées sans jamais modifier vos fichiers sur le disque.
- Effacer les données de site du navigateur supprime le catalogue et les listes de lecture de l’application web ; exportez vos listes importantes pour les conserver.
- Les grandes collections sont chargées progressivement au fil du défilement. Utilisez la Bibliothèque musicale dans une seule fenêtre EffeTune à la fois.

## Musique sur votre réseau

Utilisez **Library** pour parcourir cet appareil ou un serveur détecté. Choisissez l’appareil de lecture en haut de la fenêtre sur ordinateur ou dans **Plus** sur mobile. Changer de bibliothèque ne modifie que la navigation et la recherche. L’ajout de dossiers, leur nouvelle analyse et les autres tâches locales sont proposés lorsque **Cet appareil** est sélectionné.

Pour parcourir la bibliothèque d’un autre EffeTune, utilisez **Tracks**, **Albums**, **Artists**, **Genres**, **Subfolders**, **Files**, **Folders**, **Recently Added** et **Playlists** comme sur votre appareil. Recherchez dans la bibliothèque sélectionnée, triez ses listes et ouvrez un album, un artiste ou un genre pour afficher ses pistes. Dans **Folders**, utilisez **Tree** pour parcourir l’arborescence ou **Flat** pour afficher toutes les pistes du dossier sélectionné dans une seule liste. Seule la musique partagée apparaît. Vous pouvez parcourir et lire les playlists distantes ; modifiez-les sur l’appareil source.

Les autres serveurs musicaux affichent les catégories et l’arborescence qu’ils publient ; la recherche et le tri ne sont disponibles que si le serveur les prend en charge.

<a id="subsonic"></a>

Sur cet iPhone ou iPad, la lecture depuis un serveur qui envoie uniquement des pistes entières commence une fois la piste téléchargée.

### Serveurs Subsonic / OpenSubsonic

Sur ordinateur, sur Android ou dans la version native iOS en développement, ouvrez **Paramètres > Configuration... > Réseau > Subsonic / OpenSubsonic**. Renseignez **Nom**, **URL du serveur**, **Identifiant** et **Mot de passe**, puis choisissez **Ajouter**. Sur Android et dans la version iOS en développement, l’URL du serveur doit commencer par `https://`. Sélectionnez le serveur dans **Library** pour parcourir albums, morceaux et playlists du serveur, rechercher, lire ou ajouter à la file du lecteur choisi. L’ordre et les morceaux répétés sont conservés ; modifiez les playlists sur le serveur. **Tester la connexion** vérifie une connexion enregistrée et **Retirer** la déconnecte.

Dans la PWA, choisissez **Library > Ajouter un serveur musical…** pour une connexion HTTPS directe. Le serveur doit autoriser l’accès du navigateur (CORS) ; la connexion et l’identification ne durent que pendant la session. Pour lire sur un autre appareil, ou si l’accès direct échoue, ajoutez le serveur dans une application EffeTune de bureau, sur Android ou dans la version native iOS en développement enregistrée et autorisez-y la consultation des autres serveurs. Choisissez la bibliothèque proposée par cet appareil ; consultez la [configuration PWA](openhome.md#pwa).

L’audio original est privilégié. Un flux converti par le serveur peut être utilisé si le lecteur en a besoin ; son format et sa qualité peuvent différer du fichier stocké. EffeTune n’ajoute pas de codecs et ne convertit pas le son. Les formats et le déplacement dans les morceaux dépendent du serveur et du lecteur.

Pour lire des pistes de Music Library sur un autre lecteur, partagez d’abord son dossier dans **Paramètres > Configuration... > Réseau > Partage de la bibliothèque**. Les formats et effets disponibles dépendent de la destination ; les segments CUE ne sont pas disponibles comme pistes réseau distinctes. Consultez [musique en réseau et télécommande](openhome.md) pour la configuration, l’appairage des effets et le dépannage des connexions.

Pour lire des fichiers locaux individuels sans activer le partage de la bibliothèque, choisissez un autre lecteur et utilisez **Open music files**. EffeTune rend uniquement les fichiers sélectionnés accessibles à ce lecteur ; laissez l’application ouverte sur l’appareil source.

## Musique partagée dans la PWA

Dans la PWA, vous pouvez parcourir la bibliothèque partagée par une application EffeTune de bureau, sur Android ou dans la version native iOS en développement enregistrée ainsi que les autres serveurs de musique auxquels elle autorise l’accès, puis écouter la musique avec les effets de cet appareil ou sur un lecteur réseau autorisé. Les fichiers locaux de la PWA ne peuvent pas être envoyés à un autre lecteur. Consultez la [configuration et la lecture depuis la PWA](openhome.md#pwa) pour ajouter un appareil et connaître les autorisations du navigateur et les conditions de connexion.

[← Retour au README](README.md)

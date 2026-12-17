---
title: "Musique en réseau et télécommande - EffeTune"
description: "Écoutez la musique du réseau avec EffeTune, recevez l’audio OpenHome, UPnP AV / DLNA et AirPlay, envoyez le son traité vers des enceintes réseau, partagez votre musique et commandez la lecture sur votre réseau local."
lang: fr
---

# Musique en réseau et télécommande

Les applications de bureau et Android peuvent recevoir la musique d’autres appareils du réseau local et la faire passer par vos effets EffeTune, puis envoyer le son traité vers des enceintes réseau. Les réglages de réception OpenHome, UPnP AV / DLNA et AirPlay et la sortie réseau sont indépendants et désactivés par défaut. La réception AirPlay n’est disponible que dans l’application de bureau. Activez uniquement ceux dont vous avez besoin dans **Paramètres > Configuration... > Réseau**.

**iPhone et iPad (version de développement).** Autorisez l’accès au réseau local pour OpenHome et DLNA. La détection automatique nécessite une version signée avec l’autorisation de multidiffusion. Vous pouvez également saisir l’URL de description d’un appareil. Cast permet de choisir une enceinte ou un groupe. Pour envoyer le son via AirPlay, utilisez le sélecteur de sortie d’iOS. La réception AirPlay est disponible sur ordinateur.

## Recevoir de la musique avec OpenHome

Dans les versions de bureau compatibles (Windows x64, macOS sur Intel ou Apple silicon et Linux x64) et dans l’application Android, EffeTune peut apparaître comme lecteur OpenHome auprès des applications de contrôle du même réseau local. Ouvrez **Paramètres > Configuration... > Réseau**, activez **Autoriser les contrôleurs OpenHome sur ce réseau** (désactivé par défaut), puis attendez que l’état indique qu’EffeTune est disponible.

Le champ **Nom de l’appareil** dans **Réseau** définit le nom du lecteur réseau, du récepteur AirPlay et de la bibliothèque partagée. Par défaut, le nom de cet appareil est utilisé. Saisissez un nom personnalisé, comme `Living Room`, ou videz le champ pour revenir au nom de l’appareil. UPnP AV / DLNA apparaît comme une destination distincte, avec un court suffixe ; les deux destinations utilisent le même lecteur EffeTune.

OpenHome ne demande aucune connexion. Tant que l’option est active, les autres appareils du réseau local peuvent consulter les métadonnées de lecture, modifier la file d’attente du lecteur et commander la lecture. Si le Pare-feu Windows demande une autorisation, autorisez EffeTune uniquement sur les **réseaux privés**, et non sur les **réseaux publics**. Désactivez l’option lorsque la télécommande n’est pas nécessaire.

Les contrôleurs peuvent ajouter des flux audio HTTP ou HTTPS, gérer la file de lecture distante et commander la lecture, la pause, l’arrêt, le saut, la recherche, la répétition et la lecture aléatoire. L’audio distant passe comme d’habitude par le pipeline d’effets EffeTune actif. Les opérations OpenHome de base sur la file et la lecture ont été vérifiées avec BubbleUPnP sur Android ; d’autres applications OpenHome peuvent afficher les services différemment. La destination OpenHome fournit une source OpenHome Playlist et ne propose via OpenHome ni la modification des effets, ni les chemins de fichiers locaux, ni le volume principal, Radio, Songcast ou la synchronisation multiroom. Vous pouvez aussi régler le volume du lecteur et le mettre en sourdine. Ce volume est commun aux lectures locale et UPnP AV ; il ne modifie ni le volume de l’appareil ni les effets.

La lecture sans interruption n’est pas garantie, et les informations techniques peuvent rester inconnues tant que la source ne les fournit pas. Après une mise en veille, un réveil, une connexion VPN ou un changement de réseau, le lecteur peut disparaître brièvement le temps de se reconnecter.

## Recevoir de la musique avec UPnP AV / DLNA

Activez **Autoriser la lecture UPnP AV / DLNA sur ce réseau** dans **Paramètres > Configuration... > Réseau**. Dans votre application de contrôle, choisissez la destination UPnP AV / DLNA d’EffeTune, puis un morceau sur un serveur accessible depuis l’appareil. L’autorisation OpenHome est indépendante et peut rester désactivée.

Cette destination reçoit du MP3, du FLAC, du WAV en PCM et de l’AAC (ADTS ou MP4/M4A) par HTTP ou HTTPS. Ogg (Vorbis/Opus/FLAC), WebM (Vorbis/Opus) et l’audio Matroska (PCM/FLAC/MP3/Opus/Vorbis/AAC) sont également pris en charge. Un type de fichier compatible doit aussi contenir un codec pris en charge ; ALAC n’est pas pris en charge. EffeTune reçoit aussi les fichiers MIDI (`.mid`, `.midi`, `.kar`), y compris les morceaux contenus dans les archives d’une bibliothèque EffeTune partagée. Pour écouter le MIDI avec les effets d’EffeTune, ajoutez **SoundFont Player** et chargez un instrument sur l’appareil qui reçoit la musique, comme pour une lecture locale.

Sur les appareils compatibles, EffeTune reçoit les flux FLAC et WAV PCM stéréo jusqu’à 192 kHz et 24 bits. Si la fréquence de la source diffère de celle du traitement, EffeTune la convertit à cette dernière.

Les contrôleurs peuvent lancer la lecture, mettre en pause, arrêter, changer de piste, avancer dans le morceau si la source le permet et régler le volume ou couper le son du lecteur. Ce volume s’applique aussi à la musique locale et OpenHome, sans modifier le volume de l’appareil ni les effets. Choisir un nouveau morceau remplace la file par ce seul morceau. Le contrôleur et EffeTune affichent le même état de lecture. Lorsqu’ils sont fournis par le serveur musical, les tags et les détails de l’audio source sont aussi disponibles dans l’élément **Informations sur le morceau** de Visualizer.

Utilisez un réseau local de confiance : les contrôleurs autorisés peuvent modifier la lecture sans connexion. Si le pare-feu le demande, autorisez l’accès au réseau privé. L’audio n’est pas converti ; la compatibilité dépend du contrôleur et de la source. Il s’agit d’un récepteur audio, sans garantie de certification DLNA, de lecture vidéo ni de prise en charge de tous les formats DLNA.

## Recevoir de l’audio avec AirPlay

Activez **Autoriser l’audio AirPlay sur ce réseau** dans **Paramètres > Configuration... > Réseau**, puis choisissez le **Nom de l’appareil** dans la liste des sorties audio AirPlay de l’appareil émetteur. L’état indique si le récepteur est disponible ou reçoit de l’audio. Gardez EffeTune ouvert et les deux appareils sur le même réseau local de confiance. Tout appareil pouvant accéder au récepteur activé peut envoyer de l’audio sans connexion.

AirPlay reçoit le son stéréo d’un seul émetteur à la fois. Lancez ou arrêtez la lecture et réglez le volume sur l’émetteur. Les réglages locaux et UPnP AV de volume et de sourdine s’appliquent uniquement à la lecture de fichiers et d’URL. Dès que l’audio AirPlay est prêt, il remplace la musique en cours. Lancer de la musique locale, OpenHome ou UPnP AV met fin à la réception AirPlay. La piste précédente ne reprend pas automatiquement à la fin d’AirPlay. Fermer le lecteur EffeTune avec **×**, ou utiliser **Arrêter**, met fin à la session AirPlay en cours ; le récepteur reste activé et disponible pour une nouvelle connexion.

Lorsque l’émetteur les fournit, le lecteur affiche le titre, l’artiste, la pochette et le temps de lecture. Survolez le titre pour consulter d’autres informations, comme l’album, le compositeur, le genre, les commentaires, l’émetteur et le format audio. Les informations disponibles dépendent de l’application émettrice et du contenu ; le temps de lecture est actualisé lorsque l’émetteur le communique. Vous pouvez aussi les afficher dans [Visualizer](visualizer.md).

**Audio reçu** indique le codec AirPlay, par exemple ALAC ou AAC-ELD. **PCM du récepteur** décrit le son reçu par EffeTune pour le traitement : stéréo, 44.1 kHz, 16 bits. Ces valeurs ne décrivent pas la qualité du fichier musical d’origine. Lorsqu’il est fourni, **Volume de l’émetteur** indique la position du curseur de volume de l’appareil émetteur sous forme de pourcentage en lecture seule ; réglez le volume sur cet appareil.

La mise en mémoire tampon du réseau et les effets EffeTune ajoutent du retard : le son peut être décalé par rapport à la vidéo. Les fonctions AirPlay 2, la synchronisation multiroom, la recopie d’écran, la vidéo et les contenus protégés ne sont pas pris en charge. La compatibilité varie selon l’appareil et l’application émettrice.

La détection AirPlay nécessite Bonjour sous Windows et macOS, ou un service Avahi / DNS-SD actif sous Linux. L’installateur Windows standard fournit le service de détection si nécessaire ; les versions portable et Microsoft Store exigent qu’il soit déjà installé. Sous Linux, installez le service Avahi / DNS-SD de votre distribution et activez-le avec ses outils habituels de gestion des services. Si le récepteur est indisponible, vérifiez ces conditions et l’accès au réseau privé dans le pare-feu, puis réessayez. Un Wi-Fi invité, un VPN ou l’isolation réseau peut empêcher les appareils de se trouver.

## Envoyer le son vers des enceintes réseau

Les applications de bureau et Android peuvent diffuser la sortie finale de votre chaîne d’effets, ou le son au niveau d’un marqueur **Live Audio Send**, sur des enceintes UPnP AV / DLNA et des appareils Chromecast en même temps que sur cet appareil. Ouvrez **Paramètres > Configuration... > Réseau > Sortie réseau** et activez **Envoyer le son vers des enceintes réseau**. Les enceintes trouvées sur le réseau apparaissent dans la liste ; cochez celles que vous voulez utiliser. Chaque ligne indique l’état de l’enceinte (Recherche, Connexion, Lecture ou Injoignable), avec une courte note lorsqu’un point demande votre attention. Sont pris en charge les renderers UPnP AV / DLNA qui acceptent un flux continu, les enceintes et écrans Chromecast, et les groupes d’enceintes Chromecast.

Pour le DLNA, choisissez une fréquence d’échantillonnage et une profondeur de bits compatibles avec la lecture FLAC en continu sur votre enceinte, jusqu’à 192 kHz et 24 bits en stéréo. **Identique au traitement** reprend la fréquence interne si elle figure dans la liste. En cas de coupures, revenez aux valeurs par défaut de 44,1 kHz et 16 bits. Chromecast reste à 44,1 kHz et 16 bits. Ces réglages ne modifient pas la lecture locale.

Pour un changement rapide, ouvrez **Sortie réseau** à côté de **Player** dans la barre d’outils. Cochez les enceintes que vous voulez entendre et consultez leur état de connexion dans la même liste. Pour n’écouter que sur les enceintes réseau, décochez **Cet appareil**. Cochez-le de nouveau pour rétablir le son sur l’appareil. Les réglages de retard se trouvent dans **Configuration... > Réseau > Sortie réseau**.

Les enceintes réseau démarrent un peu après cet appareil ; pendant l’envoi, EffeTune retarde donc le son de cet appareil d’environ deux secondes, ou autant que l’exige l’appareil Chromecast le plus lent. EffeTune mesure le retard de lecture de chaque appareil Chromecast et y aligne automatiquement les autres enceintes et cet appareil. Utilisez **Retard (ms)** pour affiner le calage de chaque enceinte et de **Cet appareil** jusqu’à ce qu’ils jouent ensemble. Si les enceintes se décalent au cours d’une longue écoute, choisissez **Resynchroniser** pour mesurer à nouveau leur retard et les réaligner.

Lorsque **Synchroniser les affichages avec l’audio** est activé, les graphiques et les indicateurs suivent la synchronisation de lecture commune, avant les réglages individuels de **Retard (ms)**. Cela fonctionne aussi lorsque **Cet appareil** est décoché.

Choisissez soit un groupe d’enceintes Chromecast, soit les enceintes qui le composent, mais pas les deux. Le groupe synchronise lui-même ses membres, et envoyer le son à la fois au groupe et à ses membres crée de l’écho. Les enceintes UPnP AV / DLNA absentes de la liste peuvent être ajoutées avec **Ajouter un appareil réseau manuellement**, décrit plus bas.

Pendant l’envoi, le **Test en double aveugle** coupe le son des enceintes réseau afin que le test ne s’entende que sur cet appareil. La correction de synchronisation des affichages des réglages audio n’est pas appliquée, et les effets d’analyse comme Spectrum Analyzer affichent le son environ deux secondes avant que vous ne l’entendiez sur cet appareil. Le Visualizer reste aligné sur le son de cet appareil.

## Choisir une bibliothèque et un lecteur

Sur ordinateur, sur Android et dans la version iOS native en développement, **Library** dans Music Library permet de choisir **Cet appareil** ou un serveur musical du réseau local. Les bibliothèques partagées d’EffeTune proposent les catégories habituelles, la recherche et le tri décrits dans le [guide Music Library](music-library.md). Les autres serveurs musicaux affichent les catégories et l’arborescence qu’ils publient ; la recherche et le tri ne sont disponibles que si le serveur les prend en charge.

Dans le sélecteur en haut de la fenêtre, choisissez **Cet appareil**, un lecteur OpenHome ou un lecteur UPnP AV / DLNA. La bibliothèque et le lecteur se choisissent séparément. Changer de lecteur n’arrête pas le précédent et ne déplace pas sa file. La piste, la file, la position et les commandes prises en charge sont affichées, dont **Volume** et **Muet** si disponibles. Les modifications des autres contrôleurs sont également reflétées.

Les lecteurs OpenHome gardent leur propre file. Pour un lecteur UPnP AV / DLNA sans file OpenHome, l’appareil EffeTune gère l’ordre choisi et transmet le morceau suivant après la fin normale du précédent. Gardez cet appareil et la source allumés. Changer de lecteur ne déplace pas cette séquence. Si un autre contrôleur remplace la musique, l’enchaînement automatique s’arrête ; après une déconnexion, sélectionnez à nouveau la musique. La lecture sans interruption n’est pas garantie.

Vous pouvez aussi ajouter un [serveur Subsonic / OpenSubsonic](music-library.md#subsonic).

### Lecture directe et audio en direct

Activez d’abord la réception UPnP AV sur B. Dans les deux exemples, une piste de bibliothèque partagée peut remplacer le fichier.

Sur les ordinateurs A et B, vous pouvez lire le même fichier de deux façons sans changer **Library**. Changer **Player** change uniquement l’appareil commandé ; la file précédente continue.

1. Pour lire directement sur B, sélectionnez B dans **Player** sur A, puis ouvrez le fichier avec **Ouvrir des fichiers musicaux** sur A. B traite le son depuis le début de sa chaîne. Arrêtez B avant l’exemple suivant.
2. Pour envoyer le son depuis A, placez **Live Audio Send** sur A et **Live Audio Receive** sur B. Choisissez **Cet appareil** dans **Player** sur A et ouvrez le même fichier. Activez **Sortie réseau** sur A et cochez B. B traite le flux depuis son marqueur de réception, ou depuis le début si cette route est indisponible. La case **Cet appareil** commande indépendamment la lecture locale de A.

La sortie réseau et ses réglages de délai concernent A quel que soit Player. Le délai aide à aligner les sorties ; la précision dépend des appareils et du réseau. Sur le web, la sélection de fichiers lit localement ; utilisez une bibliothèque réseau pour un autre Player.

## Partager des dossiers musicaux

Ouvrez **Paramètres > Configuration... > Réseau**. Sous **Partage de la bibliothèque**, choisissez les dossiers, activez **Partager les dossiers sélectionnés sur ce réseau**, puis cliquez sur **Enregistrer**. Si aucun dossier n’apparaît, ajoutez-en d’abord à Music Library. Désactivé par défaut, le partage ne publie que les dossiers enregistrés que vous avez sélectionnés. Les appareils du même réseau peuvent les parcourir et les lire sans connexion à un compte. Désactivez le partage ou désélectionnez un dossier, puis cliquez sur **Enregistrer** pour retirer l’accès. Laissez EffeTune ouvert sur l’appareil qui contient les fichiers.

Pour lire des fichiers locaux individuels sans activer le partage de la bibliothèque, choisissez un autre lecteur et utilisez **Open music files**. EffeTune rend uniquement les fichiers sélectionnés accessibles à ce lecteur ; laissez l’application ouverte sur l’appareil source.

Le son transmis est celui d’origine, sans les effets de l’appareil source. Un lecteur EffeTune applique ses propres effets. Le serveur et le lecteur doivent pouvoir communiquer. La file propre à OpenHome peut continuer après la déconnexion du contrôleur ; une séquence gérée par EffeTune ou une connexion passant par un appareil EffeTune exige que celui-ci reste allumé.

## Modifier les effets du lecteur choisi (application de bureau)

Choisissez un lecteur EffeTune et ouvrez **Effect Pipeline**. Avant la première connexion, activez **Autoriser la télécommande** sur ce lecteur dans **Paramètres > Configuration... > Réseau** ou **Paramètres > Télécommande...**. Choisissez **Connect effects** ici, puis **Autoriser** dans la demande affichée sur l’ordinateur du lecteur. Aucun lien d’appairage n’est nécessaire. La connexion autorisée est mémorisée : lorsque vous sélectionnerez à nouveau ce lecteur, ses effets se connecteront automatiquement. La découverte d’un appareil ou le partage de sa bibliothèque n’autorise pas la modification des effets.

L’en-tête indique le lecteur en cours de modification. Sa chaîne, son bypass, A/B, annuler/rétablir et ses préréglages de chaîne enregistrés sont accessibles selon ses capacités. Le sélecteur d’IR utilise aussi sa bibliothèque IR. Enregistrer ou supprimer un préréglage de chaîne agit sur ce lecteur. Les préréglages intégrés de chaque effet restent disponibles ; les préréglages utilisateur des effets individuels ne sont pas accessibles à distance. Les opérations non prises en charge sont indisponibles. Un lecteur d’un autre fabricant peut lire la musique, mais ne peut pas utiliser l’éditeur d’effets d’EffeTune.

Dans la bibliothèque d’IR Reverb, **Envoyer un fichier…** importe un fichier IR de 64 MiB maximum sur le lecteur choisi, et **Télécharger** enregistre une IR composée d’un seul fichier sur l’appareil que vous utilisez. Les paires True Stereo peuvent être sélectionnées, mais pas transférées. Pour supprimer des IR, ouvrez la bibliothèque sur le lecteur lui-même. Les transferts ont lieu uniquement à votre demande ; les bibliothèques ne sont pas copiées automatiquement entre appareils.

Si la connexion est perdue, le lecteur reste sélectionné et la modification est désactivée jusqu’à la reconnexion. Celle-ci relit ses réglages actuels sans renvoyer les modifications non confirmées. Pour vous reconnecter, choisissez **Change connection**, puis **Connect effects**. Le bouton de télécommande continue de gérer l’accès à cet ordinateur ; les liens d’appairage, l’éditeur dans le navigateur et les fenêtres distantes séparées restent disponibles.

<a id="pwa"></a>

## Écouter et piloter depuis la PWA

La [PWA EffeTune](https://effetune.frieve.com/effetune.html) permet d’écouter la musique partagée par EffeTune sur ordinateur, sur Android ou dans la version native iOS en développement en appliquant les effets d’EffeTune sur le téléphone lui-même, ou de piloter la lecture et les effets d’EffeTune sur les appareils enregistrés. Un appareil enregistré peut aussi donner accès aux autres serveurs et lecteurs qu’il peut joindre. **Library** et le lecteur commencent sur **Cet appareil**. La PWA utilise les connexions que vous ajoutez ; elle ne découvre pas directement les appareils.

1. Sur l’ordinateur, ouvrez **Paramètres > Télécommande...** ; sur Android ou dans la version iOS en développement, touchez l’icône **Remote Control** dans la barre d’outils. Activez **Autoriser la télécommande**, puis choisissez **Copier le lien**. Pour parcourir sa musique, partagez aussi des dossiers via **Partage de la bibliothèque**, comme indiqué plus haut. Il n’est pas nécessaire d’autoriser les contrôleurs OpenHome.
2. Dans le sélecteur d’appareils de lecture de la PWA, choisissez **Add device…**. Collez le lien dans **Pairing link**, puis choisissez **Connect**. Autorisez l’accès au réseau local lorsque le navigateur le demande. Utilisez **Scan QR code** si cette option apparaît ; sinon, collez le lien. Ouvrir le QR code avec l’appareil photo habituel du téléphone ouvre l’éditeur distant séparé.

Choisissez l’appareil enregistré dans **Library** pour retrouver les neuf vues de navigation. Gardez **Cet appareil** comme appareil de lecture pour écouter avec les effets de la PWA, ou choisissez un appareil enregistré et ouvrez **Effect Pipeline** pour modifier ses effets. Pour lire la musique de l’appareil A sur l’appareil B, ajoutez les deux, puis choisissez A comme bibliothèque et B comme lecteur. Changer la sélection n’arrête pas le lecteur précédent et ne déplace pas sa file.

Pour utiliser d’autres serveurs ou lecteurs via un appareil enregistré, ouvrez sur cet appareil **Paramètres > Configuration... > Réseau > Appareils réseau dans la PWA**, activez **Autoriser la consultation des autres serveurs musicaux** ou **Autoriser le contrôle des autres lecteurs**, puis cliquez sur **Enregistrer**. Utilisez ensuite **Actualiser** dans la PWA et choisissez séparément la bibliothèque et le lecteur. Enregistrez seulement les appareils nécessaires à ces connexions. Aucun partage de dossier local n’est requis et ces autorisations ne permettent pas de modifier les effets d’autres lecteurs. Désactivez une autorisation et enregistrez pour la révoquer.

Rouvrez **Add device…** pour gérer **Saved devices**. Si l’adresse ou le code de connexion change, utilisez **Update connection** avec un nouveau lien ; utilisez **Remove** pour supprimer l’enregistrement. **Refresh** actualise la disponibilité et les paramètres de partage. Effacer les données du navigateur supprime les appareils enregistrés ; si le stockage est indisponible, l’enregistrement ne dure que le temps de la session. Sur les appareils plus anciens, l’option **Open remote editor** peut être proposée à la place de la lecture de musique depuis la PWA.

Utilisez un navigateur Chromium récent et autorisez l’accès au réseau local. La prise en charge varie ; consultez les [permissions réseau local de Chrome](https://developer.chrome.com/blog/local-network-access) et la [prise en charge de WebSocket](https://developer.chrome.com/release-notes/147). Les liens HTTP ne sont pas chiffrés : utilisez-les uniquement sur un réseau de confiance. Safari/iOS et les navigateurs sans prise en charge du HTTP local nécessitent une [configuration HTTPS de confiance](../../remote-v1.md#encrypted-connections), avec un certificat correspondant à l’adresse de connexion et reconnu par le navigateur. Les règles du navigateur ou du système peuvent encore bloquer l’accès ; scanner un QR code ne rend pas le certificat fiable.

La PWA ne peut pas envoyer ses fichiers locaux à un autre lecteur : choisissez une bibliothèque réseau. Gardez la source, le lecteur et les appareils intermédiaires allumés et connectés. Fermer la PWA n’arrête pas la lecture sur un autre appareil tant que ces connexions restent disponibles. Sur le téléphone, les formats dépendent de l’appareil et la lecture peut se mettre en pause en arrière-plan. Pour une connexion Subsonic directe, utilisez **Library > Ajouter un serveur musical…** ; consultez le [guide Music Library](music-library.md#subsonic).

## HTTPS et appareils non détectés automatiquement

Sur ordinateur, sur Android ou dans la version native iOS en développement, ouvrez **Paramètres > Configuration... > Réseau > Connexion HTTPS**. Utilisez **Choisir le certificat…** et **Choisir la clé privée…**, indiquez l’**Adresse HTTPS**, par exemple `https://music.example.com:47300`, puis cliquez sur **Enregistrer**. Sans port explicite, le port 443 est utilisé ; l’application Android exige un port compris entre 1024 et 65535. L’adresse doit joindre directement cet appareil et correspondre au certificat ; un VPN déjà configuré peut fournir cette connexion. Ajoutez ou mettez à jour la connexion PWA avec le nouveau lien d’appairage. **Tester la connexion** vérifie la connexion enregistrée sans lancer la lecture. Lorsque des variables d’environnement la contrôlent, les réglages sont en lecture seule ; consultez la [configuration TLS avancée](../../remote-v1.md#encrypted-connections).

Chaque navigateur ou système doit faire confiance au certificat. EffeTune n’installe pas d’autorité de certification, ne configure ni les routes VPN ni la redirection du routeur, et ne contourne pas les restrictions du navigateur. En cas d’échec, vérifiez l’adresse, la confiance du certificat et l’autorisation réseau local. Le navigateur ne précise pas toujours la cause.

Si un appareil UPnP accessible n’est pas détecté, utilisez **Ajouter un appareil réseau manuellement** dans les mêmes réglages. Saisissez l’**URL de description de l’appareil**, puis cliquez sur **Ajouter**. Cela ne rend pas accessibles les appareils isolés ou injoignables. Utilisez **Retirer** pour retirer un appareil ajouté manuellement.

## Limites de la lecture en réseau

Le partage des dossiers de musique sélectionnés est disponible sur ordinateur, sur Android et dans la version native iOS en développement. Sur iOS, autorisez l’accès au réseau local. La détection automatique nécessite une version signée avec l’autorisation de multidiffusion. À défaut, saisissez l’URL de description de l’appareil. Les formats et le déplacement dans un morceau dépendent du lecteur et de la source. EffeTune ne convertit pas l’audio réseau ; un serveur Subsonic peut fournir un flux converti. Les sous-pistes CUE ne peuvent pas être envoyées séparément. Les fichiers MusicXML ne peuvent pas être diffusés depuis une bibliothèque partagée. La lecture sans interruption et la synchronisation multiroom ne sont pas garanties. Si un appareil disparaît, vérifiez qu’il est allumé, joignable et autorisé par le pare-feu du réseau privé, puis actualisez la liste. Le partage s’arrête à la fermeture de l’application source ou à la mise en veille de son appareil. Sur Android, le partage de dossiers et la réception de musique ne fonctionnent que tant qu’EffeTune est affiché à l’écran ou lit de la musique ; si vous quittez l’application sans rien lire, Android peut les suspendre. Sur iOS, si vous passez à une autre application quand aucun morceau ne joue, le système peut suspendre EffeTune. Le partage et la réception peuvent alors s’arrêter même si l’appareil reste éveillé.

Lorsque vous envoyez le son vers des enceintes réseau, gardez ces points à l’esprit :

- Des enceintes de types différents, comme une enceinte UPnP AV / DLNA et un appareil Chromecast, ne sont pas alignées automatiquement ; ajustez **Retard (ms)** à l’oreille.
- Les enceintes peuvent se décaler lentement au cours d’une longue écoute. Choisissez **Resynchroniser** pour les réaligner. Les appareils Chromecast continuent de jouer pendant qu’EffeTune mesure à nouveau leur retard, et la synchronisation ne change qu’une fois, à la fin de la mesure ; les enceintes UPnP AV / DLNA peuvent s’interrompre brièvement. Pendant la synchronisation, y compris lorsqu’EffeTune corrige automatiquement le calage en cours de lecture, le bouton **Sortie réseau** de la barre d’outils clignote et **Configuration... > Réseau > Sortie réseau** indique que la synchronisation est en cours.
- Les appareils Chromecast commencent à jouer quelques secondes après le début de l’envoi. EffeTune mesure le retard de chaque appareil et retient cet appareil et les autres enceintes en conséquence. Un appareil qui accumule plus de six secondes de retard est relancé automatiquement.
- Si un appareil Chromecast alterne sans cesse entre Connexion et Injoignable alors que vos autres enceintes jouent, c’est l’appareil lui-même qui refuse le flux. Dans l’application Google Home, vérifiez que ses filtres Digital Wellbeing autorisent toute la musique, puis redémarrez l’appareil.

[← Retour au README](README.md)

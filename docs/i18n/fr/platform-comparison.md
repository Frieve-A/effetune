---
layout: platform-comparison
lang: fr
title: Comparer les éditions d’EffeTune
description: Comparez les fonctionnalités et les effets disponibles selon l’édition d’EffeTune et le moteur audio.
labels:
  ios: iOS (en développement)
  configurations: Configurations à comparer
  all: Toutes les configurations
  empty: Sélectionnez une configuration pour afficher ses fonctionnalités et ses effets.
  features: Fonctionnalités
  effects: Effets
  item: Fonctionnalité
  effect: Effet
  supported: Disponible
  limited: Disponible sous conditions
  unavailable: Indisponible
  web: Web / PWA
  extension: Extension de navigateur
  library: Bibliothèque DSP
  native: Natif
groups:
  playback: Lecture et entrées audio
  effects: Traitement audio
  tools: Mesures, fichiers et préréglages
  network: Lecture en réseau
features:
  local-files: Lecteur et bibliothèque musicale locale
  live-input: Entrée micro ou ligne
  desktop-browser: Écouter des sites web dans le navigateur intégré
  tab-capture: Traiter séparément le son de quatre onglets au maximum
  url-presets: Changer de préréglage selon le site web
  system-audio: Capturer le son du système sous Windows
  app-audio: Capturer le son d’une application sur Mac
  dpad: Parcourir les menus et les commandes avec les flèches du clavier ou de la télécommande
  pipeline: Créer des chaînes d’effets
  multichannel: Traitement et sortie multicanal
  fir-room-eq: Corriger le son avec Room EQ à partir d’une mesure
  visualizer: Visualiser le son en temps réel
  vst3: Utiliser des effets et instruments VST 3
  audio-unit: Utiliser des effets et instruments Audio Unit
  resampling-quality: Qualité du rééchantillonnage
  exclusive: Sortie WASAPI en mode exclusif
  asio: Entrée et sortie audio avec les pilotes ASIO
  acoustic: Mesurer la réponse des enceintes avec un microphone
  room-tuning: Réglage acoustique de la pièce
  vibration: Mesurer les vibrations avec un téléphone
  benchmark-native: Mesurer les performances du DSP natif dans l’application
  offline: Traiter des fichiers audio par lots
  presets: Sauvegarder et restaurer les préréglages de l’application
  programming: Traiter le son avec Python ou JavaScript
  receive: Recevoir de la musique via OpenHome ou UPnP AV / DLNA
  airplay: Recevoir du son via AirPlay
  network-output: Envoyer le son traité vers des enceintes DLNA ou Chromecast
  share-folders: Partager des dossiers de musique sur le réseau
  subsonic: Écouter la musique d’un serveur Subsonic
effect_intro: Chaque colonne indique les effets disponibles avec le moteur choisi. Si vous sélectionnez WASM dans la version web, la PWA ou avec le pilote Standard sur ordinateur, certains effets peuvent passer à JavaScript lorsque WASM ne peut pas les exécuter. Les effets qui exigent WASM sont alors contournés. L’extension a besoin de WASM pour traiter le son des onglets. La colonne iOS présente les effets disponibles avec Core Audio, le pilote par défaut, et le traitement DSP natif. Pour utiliser Web Audio sur iOS, choisissez le pilote Standard dans Configuration audio.
effect_notes:
  js-capacity: Ces effets se partagent la capacité de traitement de JavaScript selon leur ordre dans la chaîne. À 48 kHz en stéréo, un seul Chorus peut épuiser cette capacité et entraîner le contournement d’un Phaser placé après lui.
  divider: Channel Divider et FIR Crossover nécessitent un nombre pair de canaux compris entre 4 et 16. Dans l’application, sélectionnez All pour le routage des canaux.
  measurement: Importez la mesure dans l’extension. Avec la bibliothèque DSP, fournissez les données de correction préparées au préalable.
  distortion: Pour utiliser Distortion Correction dans l’extension, importez une mesure compatible de la distorsion de l’enceinte.
  just-intonation: Utilisez une fréquence de traitement de 48 ou 96 kHz. Dans l’application, choisissez le réglage Stereo par défaut (également compatible avec une sortie mono) ou une paire stéréo. Si vous choisissez All ou un seul canal, l’effet est contourné. Dans la bibliothèque DSP, utilisez un signal mono ou stéréo, ou sélectionnez une paire stéréo dans un signal multicanal.
  mono-stereo-8-rates: Utilisez un signal mono ou une paire stéréo à 44,1, 48, 88,2, 96, 176,4, 192, 352,8 ou 384 kHz.
  swing: Choisissez une fréquence de traitement de 44,1, 48, 88,2, 96, 176,4 ou 192 kHz.
  room-tuning-reverb: Sélectionnez une paire stéréo. L’extension peut reproduire une réverbération enregistrée, mais ne peut pas en générer. Restaurez une sauvegarde contenant le préréglage et sa réponse impulsionnelle (IR).
  speaker-virtualizer: Utilisez une paire stéréo ou choisissez une disposition surround avec suffisamment de canaux de traitement à 44,1, 48, 88,2, 96, 176,4 ou 192 kHz. L’extension se limite au Layout 2.0.
  bass-extender: Utilisez une fréquence d’échantillonnage de 44,1, 48, 88,2, 96, 176,4 ou 192 kHz pour le traitement. Dans l’application, choisissez le réglage Stereo par défaut (également compatible avec une sortie mono) ou une paire stéréo. Avec la bibliothèque DSP, utilisez un ou deux canaux d’entrée.
  soundfont-note: L’extension ne peut pas appliquer de preset dans lequel une banque d’instruments est sélectionnée. Elle ne permet pas non plus le chargement en continu des échantillons nécessaire à la lecture habituelle des banques SF2/SF3.
  hosted-au: L’application iOS prend en charge les effets et instruments AUv3 en mono ou en stéréo.
notes:
  multichannel: Vous pouvez choisir jusqu’à 16 canaux de traitement dans Canaux de sortie, même avec un périphérique stéréo. Le périphérique reçoit autant de canaux qu’il accepte, dans l’ordre à partir du canal 1. En ligne et avec le pilote Standard sur ordinateur ou iOS, la sortie physique dépend généralement des canaux reconnus par le navigateur. Sous Linux, Standard peut emprunter une autre voie de sortie avec jusqu’à huit canaux lorsqu’un périphérique PulseAudio comportant plus de canaux est confirmé. Les navigateurs qui permettent de choisir la sortie uniquement via un élément audio envoient un signal stéréo au périphérique sélectionné. L’extension fonctionne en stéréo. La bibliothèque DSP traite les tampons audio multicanaux fournis par l’application hôte, qui gère la sortie audio.
  local-files: Dans l’application web, l’accès aux dossiers dépend du navigateur. Vous devrez parfois sélectionner à nouveau votre dossier à la prochaine ouverture. Sur iOS, sélectionnez le dossier de musique dans Fichiers pour autoriser EffeTune à y accéder.
  system-audio: Dans EffeTune, choisissez une sortie différente du périphérique de sortie par défaut de Windows ou utilisez le pilote ASIO.
  app-audio: Sous macOS 15 ou version ultérieure, utilisez Core Audio et sélectionnez la même sortie stéréo que l’application source.
  fir-room-eq: L’extension peut importer une mesure. Avec la bibliothèque DSP, fournissez une réponse impulsionnelle de correction préparée au préalable.
  visualizer: L’extension visualise le son sans afficher les informations du morceau ni la pochette.
  audio-unit: Sur iOS, installez une application qui fournit l’effet ou l’instrument AUv3 souhaité. Chaque module prend en charge un ou deux canaux.
  vibration: L’enregistrement nécessite un téléphone muni d’un capteur de mouvement. Le navigateur du téléphone est moins sensible que l’application Android. Un ordinateur peut lire les signaux de test et comparer des résultats importés.
  offline: Sur Android et dans la version iOS en développement, gardez l’application au premier plan pendant le traitement. La bibliothèque DSP comprend un outil Python en ligne de commande pour le traitement par lots.
  receive: Sur iOS, autorisez l’accès au réseau local. La détection automatique nécessite une version signée avec l’autorisation de communiquer en multidiffusion. Avec un contrôleur compatible, vous pouvez aussi saisir manuellement l’URL de description de l’appareil.
  airplay: La détection des appareils sur le réseau nécessite Bonjour ou Avahi. Sur iOS, utilisez le sélecteur de sortie du système pour envoyer le son vers des enceintes AirPlay. L’application iOS ne reçoit pas le son par AirPlay.
  network-output: Sur iOS, vous pouvez sélectionner plusieurs enceintes DLNA en même temps qu’un seul appareil Cast ou un seul groupe d’enceintes.
  share-folders: Sur iOS, choisissez les dossiers à partager dans Fichiers. Si vous ouvrez une autre application en l’absence de lecture audio, iOS peut suspendre le partage. Pour le maintenir, gardez EffeTune au premier plan.
  subsonic: Pour une connexion directe depuis le web ou la PWA, utilisez HTTPS et configurez le serveur pour autoriser l’accès depuis le navigateur (CORS). Vous pouvez aussi utiliser une passerelle EffeTune. Sur Android et dans la version iOS en développement, HTTPS est obligatoire.
---

Sélectionnez les éditions et les moteurs audio à comparer. Les premiers tableaux présentent la lecture, les entrées et sorties audio et les autres fonctionnalités. Les tableaux suivants détaillent les effets par catégorie.

Sur iPhone ou iPad, choisissez **Web / PWA** pour utiliser l’application dans Safari. La colonne **iOS (en développement)** présente [l’application native à compiler à partir du code source](../../../BUILD.md#ios-builds) pour les appareils sous iOS 17, iPadOS 17 ou une version ultérieure.

Dans la version web et dans l’application de bureau avec le pilote **Standard**, vous pouvez choisir entre JavaScript et WebAssembly (WASM). Sur ordinateur, le traitement natif utilise **WASAPI ou ASIO®** sous Windows, **Core Audio** sous macOS et **PulseAudio ou ALSA** sous Linux. L’extension de navigateur traite le son stéréo des onglets avec WASM. Sur Android, la lecture en temps réel utilise le moteur natif et le traitement hors ligne utilise WASM.

La **bibliothèque DSP** permet aux développeurs d’intégrer des effets à leurs applications. Python utilise le moteur natif et JavaScript utilise WASM. L’application hôte gère les entrées et sorties audio ainsi que l’interface utilisateur.

ASIO is a registered trademark of Steinberg Media Technologies GmbH.

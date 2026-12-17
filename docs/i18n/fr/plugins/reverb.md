---
title: "Plugins Reverb - Réverbes à convolution, de salle, à plaque et de pièce - EffeTune"
description: "Plugins de réverbération Dattorro Plate Reverb, FDN Reverb, IR Reverb, Room Tuning Reverb et RS Reverb."
lang: fr
---

# Plugins Reverb

Une collection de plugins qui ajoutent de l'espace et de l'atmosphère à votre musique. Ces effets peuvent faire sonner votre musique comme si elle était jouée dans différents environnements, des pièces intimes aux grandes salles de concert, améliorant votre expérience d'écoute avec une ambiance et une profondeur naturelles.

## Liste des Plugins

- [Dattorro Plate Reverb](#dattorro-plate-reverb) - Reverb à plaque classique basé sur l'algorithme Dattorro
- [FDN Reverb](#fdn-reverb) - Reverb à réseau de délais à rétroaction avec matrice de diffusion avancée
- [IR Reverb](#ir-reverb) - Réverbération à convolution avec une réponse impulsionnelle importée
- [Room Tuning Reverb](#room-tuning-reverb) - Écouter la réverbération prévue à la place principale dans une pièce enregistrée
- [RS Reverb](#rs-reverb) - Crée une ambiance et un espace naturels

## Dattorro Plate Reverb

Une reverb à plaque fondée sur le modèle de Jon Dattorro de 1997. Elle ajoute une décroissance dense et douce, idéale pour créer une ambiance spacieuse sans évoquer une pièce précise.

### Guide d'Expérience d'Écoute
- Son de Plaque Luxuriant :
  - Caractère classique de reverb à plaque
  - Queue de reverb douce et dense sans artefacts métalliques
  - Beau scintillement et chaleur caractéristiques des reverbs à plaque
- Ambiance Polyvalente :
  - De l'amélioration subtile de pièce aux grandes salles expansives
  - Fonctionne magnifiquement avec tout genre musical
  - Ajoute un poli doux et de l'espace à la musique
- Mouvement Naturel :
  - La modulation ajoute une vie organique à la reverb
  - Empêche les queues statiques et artificielles
  - Crée un espace vivant et respirant autour de votre musique

### Préréglages système

Cliquez sur **Préréglages d’effet** dans l’en-tête de l’effet pour appliquer un réglage complet de réverbération à plaque.

- **Studio Plate** - Une réverbération à plaque courte et brillante pour l’écoute courante.
- **Vocal Plate** - Un pré-délai plus long sépare l’attaque du son original de la réverbération.
- **Dark Vintage Plate** - Une réverbération à plaque plus sombre, avec un amortissement plus marqué des aigus.
- **Long Wash** - Une longue traîne de réverbération ample et modulée.

### Paramètres
- **Pre Delay** - Silence initial avant le début de la reverb (contrôle 0.0 à 100.0 ms ; utilisez des valeurs sous 100.0 ms pour un pre-delay effectif)
  - 0-10ms : Reverb immédiate, sensation intime
  - 10-30ms : Sensation naturelle d'espace
  - 30-99.9ms : Crée l'impression d'espaces plus grands
  - Évitez exactement 100.0ms si vous voulez le pre-delay maximal ; ce réglage ne produit presque aucun pre-delay audible
- **Bandwidth** - Filtrage du signal d'entrée (0.0 à 1.0)
  - Valeurs plus basses : Ton d'entrée plus sombre et chaud
  - Valeurs plus hautes (près de 1.0) : Entrée plus brillante, pleine fréquence
  - Par défaut 0.9995 : Optimal selon la suggestion de Dattorro
- **Input Diff 1** - Première étape de diffusion d'entrée (0.0 à 1.0)
  - Contrôle l'étalement initial du signal d'entrée
  - Par défaut 0.75 : Valeur recommandée de l'article de Dattorro
  - Valeurs plus hautes : Réflexions précoces plus diffuses et douces
- **Input Diff 2** - Deuxième étape de diffusion d'entrée (0.0 à 1.0)
  - Étale davantage le signal d'entrée
  - Par défaut 0.625 : Valeur recommandée de l'article de Dattorro
  - Travaille avec Input Diff 1 pour créer une diffusion complexe
- **Decay** - Durée de la queue de reverb (0.0 à 1.0)
  - Bas (0.1-0.3) : Décroissance courte et contrôlée
  - Moyen (0.4-0.6) : Décroissance naturelle type pièce
  - Haut (0.7-1.0) : Queues longues et expansives
- **Decay Diff 1** - Diffusion de décroissance dans le réservoir (0.0 à 1.0)
  - Contrôle la densité pendant la phase de décroissance
  - Par défaut 0.70 : Valeur recommandée de l'article de Dattorro
  - Affecte la douceur de la queue de reverb
- **Damping** - Absorption des hautes fréquences dans le temps (0.0 à 1.0)
  - 0.0 : Pas d'amortissement, reverb brillante partout
  - 0.0005 (par défaut) : Amortissement très subtil et naturel
  - Valeurs plus hautes : Décroissance plus sombre et chaude
- **Mod Depth** - Quantité de modulation de délai (0.0 à 16.0 échantillons)
  - 0.0 : Pas de modulation, reverb statique
  - 1.0-4.0 : Mouvement subtil, ajoute de la vie
  - 8.0-16.0 : Effet type chorus plus notable
- **Mod Rate** - Vitesse de modulation (0.0 à 10.0 Hz)
  - 0.5-1.5Hz : Mouvement lent et doux
  - 2.0-4.0Hz : Modulation plus active
  - Valeurs plus hautes : Effet rapide et scintillant
- **Wet Mix** - Quantité de reverb ajoutée (0 à 100%)
  - 10-30% : Amélioration subtile
  - 30-50% : Présence notable
  - 50-100% : Effet de reverb dominant
- **Dry Mix** - Quantité de signal original (0 à 100%)
  - Habituellement maintenu à 100% pour l'écoute normale
  - Réduire pour effets spéciaux ou nappes ambiantes

### Réglages Recommandés pour Différents Styles Musicaux

1. Piano Classique
   - Decay : 0.6-0.7
   - Damping : 0.001
   - Mod Depth : 1.0
   - Wet Mix : 25-35%
   - Parfait pour : Piano solo, musique de chambre

2. Voix et Acoustique
   - Decay : 0.4-0.5
   - Damping : 0.002
   - Pre Delay : 15-25ms
   - Wet Mix : 20-30%
   - Parfait pour : Voix, guitare acoustique

3. Ambient et Atmosphérique
   - Decay : 0.8-0.95
   - Mod Depth : 4.0-8.0
   - Mod Rate : 0.5-1.0Hz
   - Wet Mix : 50-70%
   - Parfait pour : Ambient, électronique, paysages sonores

4. Amélioration Générale
   - Decay : 0.5
   - Damping : 0.0005
   - Mod Depth : 1.0
   - Wet Mix : 20-30%
   - Parfait pour : Utilisation polyvalente, finition subtile

### Guide de Démarrage Rapide

1. Définir le Caractère de Base
   - Commencez avec Decay pour contrôler la longueur de la reverb
   - Ajustez Pre Delay pour la distance perçue
   - Réglez Wet Mix pour la présence de reverb désirée

2. Façonner le Timbre
   - Utilisez Bandwidth pour contrôler la brillance d'entrée
   - Ajustez Damping pour la décroissance des hautes fréquences
   - Affinez les paramètres de diffusion pour la densité

3. Ajouter du Mouvement
   - Réglez Mod Depth pour une variation subtile (essayez 1.0)
   - Ajustez Mod Rate pour la vitesse (essayez 1.0Hz)
   - Ces paramètres ajoutent de la vie à la reverb

4. Équilibre Final
   - Ajustez le mélange Wet/Dry selon vos goûts
   - Faites confiance à vos oreilles pour les réglages finaux
   - Les valeurs par défaut sont un excellent point de départ

Le Dattorro Plate Reverb apporte une reverb à plaque classique à votre expérience d'écoute. Son caractère doux et luxuriant aide à ajouter une ambiance belle et naturelle à vos morceaux.

### Routage multicanal

Dattorro Plate Reverb est un modèle de plaque stéréo. Lorsqu'il est routé avec plus de deux canaux, tous les canaux d'entrée routés alimentent une plaque mono-vers-stéréo partagée, mais le mélange wet/dry est écrit uniquement vers la première paire stéréo routée. Les canaux supplémentaires contribuent à l'entrée de la plaque et passent sinon inchangés, même lorsque Dry Mix est à 0 % ; ils ne reçoivent pas de retour wet et ne sont pas des tanks de plaque indépendants.

## FDN Reverb

FDN Reverb ajoute une décroissance dense et naturelle. Utilisez-la pour donner aux enregistrements secs ou proches une sensation plus nette de taille de pièce et de distance.

### Guide d'Expérience d'Écoute
- Sensation de Pièce Naturelle :
  - Crée la sensation d'écouter dans de vrais espaces acoustiques
  - Ajoute profondeur et dimension à votre musique
  - Rend les enregistrements stéréo plus spacieux et vivants
- Amélioration Atmosphérique :
  - Transforme les enregistrements plats en expériences immersives
  - Ajoute de beaux sustains et queues aux notes musicales
  - Crée une sensation d'être dans l'espace de performance
- Ambiance Personnalisable :
  - Ajustable des pièces intimes aux grandes salles de concert
  - Contrôle fin du caractère et de la couleur de l'espace
  - La modulation douce ajoute mouvement naturel et vie

### Préréglages système

Cliquez sur **Préréglages d’effet** dans l’en-tête de l’effet pour essayer directement ces réglages complets.

- **Tight Room** - Une réponse de petite pièce courte et contenue.
- **Warm Hall** - Une salle plus longue et légèrement assombrie pour la musique acoustique et orchestrale.
- **Bright Plate** - Une réverbération courte, plus claire et plus animée, au caractère de plaque.
- **Vast Cavern** - Le plus grand et le plus long des espaces proposés.

### Paramètres
- **Reverb Time** - Durée de l'effet de reverb (0.20 à 10.00 s)
  - Court (0.2-1.0s) : Décroissance rapide et contrôlée pour la clarté
  - Moyen (1.0-3.0s) : Réverbération naturelle de type pièce
  - Long (3.0-10.0s) : Queues expansives et atmosphériques
- **Density** - Nombre de chemins d'écho pour la complexité (4 à 8 lignes)
  - 4 lignes : Échos individuels plus simples et définis
  - 6 lignes : Bon équilibre entre complexité et clarté
  - 8 lignes : Douceur et densité maximales
- **Pre Delay** - Silence initial avant le début de la reverb (0.0 à 100.0 ms)
  - 0-20ms : Reverb immédiate, sensation intime
  - 20-50ms : Sensation naturelle de distance de pièce
  - 50-100ms : Crée l'impression d'espaces plus grands
- **Base Delay** - Timing fondamental pour le réseau de reverb (10.0 à 60.0 ms)
  - Valeurs plus basses : Caractère de reverb plus serré et focalisé
  - Valeurs plus hautes : Qualité sonore plus spacieuse et ouverte
  - Affecte les relations de timing fondamentales
- **Delay Spread** - Ajoute une variation progressive entre lignes de délai en plus de petits décalages aléatoires par ligne (0.0 à 25.0 ms)
  - 0.0ms : Utilise le delay de base avec de petits décalages aléatoires par ligne, donc les réflexions restent légèrement irrégulières
  - Valeurs plus hautes : Ajoute plus d'écart progressif entre les lignes pour une queue plus large et moins régulière
  - Ajoute une variation réaliste trouvée dans les vrais espaces acoustiques
- **HF Damp** - Comment les hautes fréquences s'estompent dans le temps (0.0 à 12.0 dB/s)
  - 0.0 : Pas d'amortissement, son brillant tout au long de la décroissance
  - 3.0-6.0 : Simulation naturelle d'absorption de l'air
  - 12.0 : Amortissement lourd pour un caractère chaud et doux
- **Low Cut** - Supprime les basses fréquences de la reverb (20 à 500 Hz)
  - 20-50Hz : Réponse de basse complète dans la reverb
  - 100-200Hz : Basses contrôlées pour éviter la confusion
  - 300-500Hz : Graves serrés et clairs
- **Mod Depth** - Quantité de modulation de hauteur pour l'effet chorus (0.0 à 10.0 cents)
  - 0.0 : Pas de modulation, reverb statique pure
  - 2.0-5.0 : Mouvement subtil qui ajoute vie et réalisme
  - 10.0 : Effet chorus-like notable
- **Mod Rate** - Vitesse de la modulation (0.10 à 5.00 Hz)
  - 0.1-0.5Hz : Mouvement très lent et doux
  - 1.0-2.0Hz : Variation naturelle
  - 3.0-5.0Hz : Modulation rapide et plus évidente
- **Diffusion** - Contrôle la quantité de feedback mélangé renvoyée vers le réseau de délais (0 à 100%)
  - 0% : Désactive la diffusion du feedback ; le son devient beaucoup plus clairsemé et la queue de reverb est fortement réduite
  - 50% : Diffusion équilibrée pour un son naturel
  - 100% : Diffusion de feedback maximale pour la densité la plus lisse
- **Wet Mix** - Quantité de reverb ajoutée au son (0 à 100%)
  - 10-30% : Amélioration spatiale subtile
  - 30-60% : Présence notable de reverb
  - 60-100% : Effet de reverb dominant
- **Dry Mix** - Quantité de signal original préservée (0 à 100%)
  - Habituellement maintenu à 100% pour l'écoute normale
  - Peut être réduit pour des effets atmosphériques spéciaux
- **Stereo Width** - Mélange la reverb wet du mono vers des taps wet gauche/droite séparés (0 à 200%)
  - 0% : La reverb wet apparaît au centre (mono)
  - 100% : Largeur stéréo wet modérée par défaut
  - 200% : Séparation complète des taps wet gauche/droite, pas une amplification side supplémentaire

### Réglages Recommandés pour Différentes Expériences d'Écoute

1. Amélioration de Musique Classique
   - Reverb Time : 2.5-3.5s
   - Density : 8 lignes
   - Pre Delay : 30-50ms
   - HF Damp : 4.0-6.0
   - Parfait pour : Enregistrements orchestraux, musique de chambre

2. Atmosphère de Club de Jazz
   - Reverb Time : 1.2-1.8s
   - Density : 6 lignes
   - Pre Delay : 15-25ms
   - HF Damp : 2.0-4.0
   - Parfait pour : Jazz acoustique, performances intimes

3. Amélioration Pop/Rock
   - Reverb Time : 1.0-2.0s
   - Density : 6-7 lignes
   - Pre Delay : 10-30ms
   - Wet Mix : 20-40%
   - Parfait pour : Enregistrements qui ont besoin d'un peu plus d'espace

4. Paysages Sonores Ambiants
   - Reverb Time : 4.0-8.0s
   - Density : 8 lignes
   - Mod Depth : 3.0-6.0
   - Wet Mix : 60-80%
   - Parfait pour : Musique atmosphérique et longues décroissances

### Guide de Démarrage Rapide

1. Définir le Caractère de l'Espace
   - Commencez avec Reverb Time pour correspondre à la taille d'espace désirée
   - Réglez Density à 6-8 pour un son lisse et naturel
   - Ajustez Pre Delay pour contrôler la perception de distance

2. Façonner le Timbre
   - Utilisez HF Damp pour simuler l'absorption naturelle de l'air
   - Réglez Low Cut pour éviter l'accumulation de basses
   - Ajustez Diffusion pour la douceur (essayez 70-100%)

3. Ajouter un Mouvement Naturel
   - Réglez Mod Depth à 2-4 cents pour une vie subtile
   - Utilisez Mod Rate autour de 0.3-1.0 Hz pour une variation douce
   - Ajustez Stereo Width pour l'impression spatiale

4. Équilibrer l'Effet
   - Commencez avec 30% Wet Mix
   - Maintenez Dry Mix à 100% pour l'écoute normale
   - Ajustez finement selon votre musique et vos préférences

Commencez avec une valeur de Wet Mix faible, puis augmentez-la jusqu'à ce que l'espace ajouté soit audible sans masquer les détails de l'enregistrement.

### Routage multicanal

Tous les canaux d’entrée routés sont mélangés dans une seule réverbération commune. Le son réverbéré est réparti entre les canaux de sortie routés ; chaque entrée ne dispose pas d’une réverbération indépendante.

## IR Reverb

IR Reverb convolue le signal avec une réponse impulsionnelle (IR) importée afin de reproduire la décroissance et le caractère spatial mesurés d'une pièce, d'une salle, d'une plaque ou d'un autre système acoustique. Il convient lorsque vous recherchez le caractère reproductible d'une prise précise plutôt qu'un modèle de réverbération synthétisé.

### Guide d'amélioration sonore

- **Soutien discret de la pièce :** importez une IR de pièce courte, laissez **Dry** activé avec **Dry Level** à 0 dB, réglez **Wet Level** entre -18 et -12 dB environ et utilisez un **Pre Delay** court. Vous ajoutez ainsi de l'espace sans masquer l'enregistrement.
- **Ampleur d'une salle de concert :** utilisez une IR de salle stéréo ou True Stereo, baissez d'abord **Wet Level**, puis raccourcissez une traîne trop longue avec **Decay** et **Trim**.
- **Réverbération en départ/retour :** envoyez la source vers un autre bus avec **Matrix**, placez IR Reverb sur ce retour avec **Dry** désactivé et **Wet Level** à 0 dB, puis dosez la réverbération avec le niveau de départ. Le signal sec n'est ainsi pas ajouté deux fois, et cette méthode fonctionne aussi pour des retours multicanaux sélectionnés.
- **Comparaison et reproductibilité :** conservez le fichier IR original ainsi que la trace de sa source et de sa licence. Les mêmes octets d'IR produisent le même identifiant de bibliothèque : une autre installation peut donc rétablir exactement le lien en important ce fichier.

### Paramètres

- **Channel Mode** - Choisit le routage des canaux de l'IR. **Auto** sélectionne Mono pour une IR à un canal, True Stereo pour une IR à quatre canaux avec une sélection stéréo, Independent lorsque le nombre de canaux de l'IR correspond à celui des canaux sélectionnés, et Diagonal Matrix dans les autres cas ; le mode retenu apparaît à droite du menu. **Mono** applique une même IR aux canaux sélectionnés ; **Independent** associe un canal de l'IR à chaque canal sélectionné ; **True Stereo** utilise les trajets LL/LR/RL/RR ; **Diagonal Matrix** relie les canaux d'entrée et de sortie correspondants, sans diaphonie.
- **Latency** - Choisit la latence de bloc de la convolution (Zero, 128, 256, 512 ou 1024 échantillons). Les valeurs élevées réduisent généralement la charge de traitement, mais retardent toute la sortie de l'effet ; le signal direct est retardé d'autant pour rester aligné sur la réverbération, et la chaîne compense ce retard. **Zero** exige **Convolution Rate = Full**.
- **Convolution Rate** - Règle la fréquence utilisée par la convolution du signal wet. **Auto** utilise la demi-fréquence lorsque la fréquence du contexte est élevée et affiche la fréquence retenue à droite du menu, tandis que **Full**, **Half** et **Quarter** fixent explicitement ce choix. Une fréquence réduite diminue la charge de traitement, mais aussi la bande passante du trajet wet ; Quarter exige une fréquence de contexte d'au moins 176,4 kHz.
- **Wet Level** - Règle le niveau de sortie convolué de -96 à +12 dB. La valeur par défaut est de -15 dB pour une utilisation courante en insert ; en départ/retour, réglez-la sur 0 dB et dosez la réverbération avec le niveau de départ.
- **Dry** - Active le signal direct. Cette option est activée par défaut ; désactivez-la pour supprimer complètement le signal sec tout en conservant le réglage de **Dry Level** pour plus tard.
- **Dry Level** - Règle le niveau du signal direct de -96 à +12 dB lorsque **Dry** est activé. La valeur extrême de -96 dB coupe également le signal sec.
- **Pre Delay** - Retarde uniquement le signal wet de 0 à 500 ms, ce qui sépare la transitoire d'origine de la réponse de la pièce.
- **Direct Cut** - Supprime de l'IR l'impulsion directe détectée, afin que la prise n'apporte que sa partie réverbérée. La normalisation conserve l'IR non coupée comme référence : activer Direct Cut n'augmente donc pas le niveau de la traîne réverbérée restante.
- **Cut Offset** - Décale le point de coupe détecté de -20 à +50 ms lorsque **Direct Cut** est activé.
- **Decay** - Remodèle la décroissance de l'IR de 10% à 400% ; 100% conserve la décroissance enregistrée, une valeur plus basse la raccourcit et une valeur plus haute la prolonge.
- **Trim** - Conserve de 1% à 100% de l'IR après la coupe, avec un fondu. Une valeur plus courte réduit la longueur de la traîne, la charge processeur et la mémoire utilisée.

### Lecture du graphique de décroissance

Le temps va de gauche à droite et le niveau de 0 à -90 dB. La courbe continue de décroissance énergétique (EDC) montre comment l'énergie acoustique accumulée diminue ; une pente plus forte indique une traîne plus courte. L'enveloppe pâle donne le contexte des transitoires. Les repères indiquent le début détecté, le point de coupe directe actif, le pré-délai du signal wet et le point de Trim. **RT60** estime le temps nécessaire à une chute de 60 dB ; “unavailable” signifie que l'IR ne contenait pas de plage d'ajustement fiable. Lorsque **Decay** diffère de 100%, comparez la courbe continue remodelée avec la courbe originale en pointillés. Survolez le graphique, ou touchez-le et faites glisser, pour lire les valeurs à cet endroit.

### Routage, bibliothèque et partage

Une IR mono peut alimenter les canaux sélectionnés, les canaux d'une IR en mode Independent restent séparés, et une IR True Stereo à quatre canaux utilise les trajets croisés LL/LR/RL/RR. En Auto, toute IR à quatre canaux avec une sélection stéréo est interprétée dans cet ordre ; pour une disposition Quad ou une autre disposition à quatre canaux, choisissez explicitement Independent ou Diagonal Matrix. Les autres fichiers multicanaux utilisent un routage diagonal limité ; IR Reverb ne crée pas de matrice de diaphonie surround complète. Pour une paire de fichiers True Stereo, sélectionnez ensemble des fichiers assortis dont le nom comporte `L`/`R` ou `Left`/`Right`.

Les fichiers IR importés sont conservés dans la **Bibliothèque de réponses impulsionnelles**, où vous pouvez les rechercher par leur nom d'origine, les charger ou les supprimer. Pour en supprimer plusieurs à la fois, cochez leurs cases ou utilisez **Tout sélectionner** pour sélectionner toutes les entrées actuellement affichées, puis choisissez **Supprimer la sélection**. **Ctrl+A** (**Command+A** sous macOS) sélectionne aussi toutes les entrées affichées ; **Tout désélectionner** efface la sélection. Les fichiers audio WAV portant l'extension `.irs` peuvent être importés sans être renommés. Dans l'application web, ces fichiers sont stockés dans votre navigateur et peuvent être perdus si vous effacez les données du site ou si le navigateur libère de l'espace. L'application de bureau les conserve avec ses données d'application. Gardez une copie séparée de chaque IR dont vous avez besoin.

Les URL partagées et les préréglages identifient l'IR, mais n'incluent pas ses données audio. Si l'IR n'est pas disponible, aucun son wet n'est produit ; importez-la ou sélectionnez-la de nouveau, ou choisissez-en une autre. Le signal direct continue selon les réglages **Dry** et **Dry Level**.

Pour du contenu librement disponible, commencez par la [bibliothèque OpenAIR](https://www.openair.hosted.york.ac.uk/) de l'Université d'York, les [téléchargements EchoThief](https://www.echothief.com/downloads/) ou les IR publiées individuellement sur [Freesound](https://freesound.org/). « Gratuit » ne veut pas dire sans restriction : OpenAIR indique la licence sur la page de chaque contenu, et les fichiers Freesound peuvent être sous CC0, CC BY ou CC BY-NC. Vérifiez la page de téléchargement concernée, conservez l'auteur, la source et la licence avec le fichier, mentionnez l'auteur lorsque c'est requis et assurez-vous que l'usage commercial ou la redistribution que vous prévoyez est autorisé. EffeTune ne stocke ni ne vérifie les informations de licence.

## Room Tuning Reverb

Avant de déplacer le canapé, essayez le nouvel emplacement avec un morceau familier. L’effet ajoute les réflexions et la réverbération prévues à la place principale pour les deux enceintes principales. Les canaux restent séparés. La simulation ne reproduit donc pas le trajet de chaque enceinte vers les deux oreilles. Elle exclut le caisson de graves.

### Comparer deux aménagements

1. Dans les réglages, ouvrez [Réglage acoustique de la pièce](../room-tuning.md), choisissez **Projet d’aménagement** et avancez le canapé. Les changements sont enregistrés automatiquement.
2. Dans l’effet, choisissez la pièce sous **Room**, puis **Current** (état actuel) sous **Layout**. La réverbération de chaque aménagement est générée automatiquement à la première sélection. La mention **Active** au bas de l’effet indique celui que vous écoutez.
3. Écoutez un court passage où les notes graves se détachent bien. Passez à **Plan** (projet) et repérez les notes qui résonnent plus longtemps. Une fois les deux réverbérations prêtes, vous pouvez passer instantanément de l’une à l’autre tant que vous gardez la même pièce sous **Room**.

Après avoir modifié la pièce, vérifiez le champ **Room**. Si aucune pièce n’est sélectionnée, choisissez-la à nouveau pour générer automatiquement la réverbération. Si la même pièce est toujours sélectionnée, choisissez l’aménagement à actualiser et cliquez sur **Update** pour appliquer les changements enregistrés. En cas d’échec, cliquez sur **Update** pour relancer la génération.

- **Wet Level** — Le réglage par défaut de 0 dB conserve le niveau de la réponse impulsionnelle générée. Montez le niveau pour accentuer les réflexions. Baissez-le si elles masquent la musique.
- **Dry / Dry Level** — Activez **Dry** pour garder le son original. Augmentez **Dry Level** pour le faire ressortir ou désactivez **Dry** pour isoler la réverbération.
- **Pre Delay** — Augmentez ce délai pour espacer le son original et les premières réflexions. Commencez à 0 ms pour conserver le délai prévu.

Le préréglage fait référence à une réponse impulsionnelle (IR) générée. Sur un autre appareil ou dans l’extension du navigateur, restaurez une sauvegarde contenant les deux. Si l’IR manque, restaurez-la ou générez-la à nouveau dans l’application. L’extension permet uniquement de lire la réverbération enregistrée.

## RS Reverb

RS Reverb ajoute des réflexions et une décroissance réglables, de sorte qu'un enregistrement sec semble joué dans une pièce ou une salle.

### Guide d'Expérience d'Écoute
- Espace Intime :
  - Commencez avec Room Size à 8-12m, Reverb Time à 1.0-1.5s et Mix à 20-30%
  - Baissez Mix si les voix ou les attaques des instruments perdent en netteté
- Espace de type salle de concert :
  - Commencez avec Room Size à 30-40m, Reverb Time à 2.0-2.5s et Mix à 30-40%
  - Raccourcissez Reverb Time si les notes successives deviennent floues
- Décroissance longue et atmosphérique :
  - Commencez avec Room Size à 25-40m, Reverb Time à 3-6s et Mix à 40-60%
  - Augmentez Damping ou baissez High Damp si la traîne est trop brillante

### Préréglages système

Cliquez sur **Préréglages d’effet** dans l’en-tête de l’effet pour appliquer un réglage complet de pièce ou de salle.

- **Small Room** - Ambiance de pièce courte et proche avec 5 ms de pré-délai et une décroissance des graves plus resserrée.
- **Jazz Club** - Pièce de taille moyenne avec 15 ms de pré-délai, pour les sources acoustiques intimistes.
- **Concert Hall** - Espace plus grand et plus profond avec 25 ms de pré-délai et une décroissance des graves plus pleine.
- **Cathedral** - Espace long et sombre avec 40 ms de pré-délai et la décroissance des graves la plus pleine.

### Paramètres
- **Pre-Delay** (0 à 50 ms) - Retarde les réflexions du signal réverbéré avant leur entrée dans le modèle de pièce. Des valeurs plus élevées préservent plus longtemps la netteté de l’attaque du son d’origine, sans supprimer le délai propre au modèle de pièce.
- **Room Size** - Définit la taille ressentie de l'espace (2.0 à 50.0 m)
  - Petit (2-5m) : Sensation de pièce confortable
  - Moyen (5-15m) : Atmosphère de salle live
  - Grand (15-50m) : Grandeur de salle de concert
- **Reverb Time** - Durée des échos (0.1 à 10.0 s)
  - Court (0.1-1.0s) : Son clair et focalisé
  - Moyen (1.0-3.0s) : Son naturel de pièce
  - Long (3.0-10.0s) : Spacieux, atmosphérique
- **Density** - Richesse de l'espace (4 à 8)
  - Valeurs plus basses : Échos plus définis
  - Valeurs plus hautes : Atmosphère plus lisse
  - Commencez avec 6 pour un son naturel
- **Diffusion** - Propagation du son (0.2 à 0.8)
  - Valeurs plus basses : Échos plus distincts
  - Valeurs plus hautes : Mélange plus doux
  - Essayez 0.5 pour un son équilibré
- **Damping** - Atténuation des échos (0 à 100%)
  - Valeurs plus basses : Son plus brillant et ouvert
  - Valeurs plus hautes : Plus chaleureux et intime
  - Commencez autour de 40% pour une sensation naturelle
- **High Damp** - Contrôle la brillance de l'espace (1000 à 20000 Hz)
  - Valeurs plus basses : Espace plus sombre et chaleureux
  - Valeurs plus hautes : Plus brillant et ouvert
  - Commencez autour de 8000Hz pour un son naturel
- **Low Damp** - Contrôle la plénitude de l'espace (20 à 500 Hz)
  - Valeurs plus basses : Son plus plein et riche
  - Valeurs plus hautes : Plus clair et contrôlé
  - Commencez autour de 100Hz pour des basses équilibrées
- **Mix** - Équilibre l'effet avec le son original (0 à 100%)
  - 10-30% : Amélioration subtile
  - 30-50% : Espace notable
  - 50-100% : Effet dramatique

### Réglages Recommandés pour Différents Styles de Musique

1. Musique Classique en Salle de Concert
   - Room Size : 30-40m
   - Reverb Time : 2.0-2.5s
   - Mix : 30-40%
   - Utile pour : Œuvres orchestrales, concertos pour piano

2. Club de Jazz Intime
   - Room Size : 8-12m
   - Reverb Time : 1.0-1.5s
   - Mix : 20-30%
   - Utile pour : Jazz, performances acoustiques

3. Pop/Rock Moderne
   - Room Size : 15-20m
   - Reverb Time : 1.2-1.8s
   - Mix : 15-25%
   - Utile pour : Musique contemporaine

4. Ambient/Électronique
   - Room Size : 25-40m
   - Reverb Time : 3.0-6.0s
   - Mix : 40-60%
   - Utile pour : Musique électronique atmosphérique

### Guide de Démarrage Rapide

1. Choisissez Votre Espace
   - Commencez avec Room Size pour définir l'espace de base
   - Ajustez Reverb Time pour l'atmosphère désirée
   - Affinez Mix pour un équilibre approprié

2. Façonnez le Son
   - Utilisez Damping pour contrôler la chaleur
   - Ajustez High/Low Damp pour le timbre
   - Réglez Density et Diffusion pour la texture

3. Affinez l'Effet
   - Ajustez Mix pour l'équilibre final
   - Faites confiance à vos oreilles et ajustez selon vos goûts

Commencez avec une valeur de Mix faible, puis augmentez-la jusqu'à ce que l'espace ajouté soit audible sans masquer l'enregistrement d'origine.

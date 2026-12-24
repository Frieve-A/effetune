---
title: "Plugins Modulation - Chorus, phaser et pitch shifter - EffeTune"
description: "Effets de modulation dont Auto Filter, Auto Pan, Chorus, Doppler Distortion, Frequency Shifter, Phaser, Pitch Correction, Pitch Shifter, Rotary Speaker, Tremolo et Wow Flutter."
lang: fr
---

# Plugins Modulation

Une collection de plugins qui ajoutent du mouvement et des variations à votre musique grâce aux effets de modulation. Ces effets peuvent rendre votre musique numérique plus organique et dynamique, améliorant votre expérience d'écoute avec des variations subtiles ou dramatiques du son.

## Liste des plugins

- [Auto Filter](#auto-filter) - Balaye un filtre résonant par LFO ou enveloppe
- [Auto Pan](#auto-pan) - Déplace doucement chaque paire stéréo dans l'espace
- [Chorus](#chorus) - Réunit chorus, ensemble, flanger et vibrato par retards mobiles
- [Doppler Distortion](#doppler-distortion) - Simule les changements naturels et dynamiques du son dus aux mouvements subtils de la membrane du haut-parleur.
- [Frequency Shifter](#frequency-shifter) - Translate les fréquences, module en anneau ou crée un balayage barber-pole
- [Just Intonation](#just-intonation) - Rapproche les enregistrements de travail et les accompagnements MIDI de l’intonation juste
- [Mode Swap](#mode-swap) - Comparer les gammes et les modes en gardant la même tonique
- [Phaser](#phaser) - Crée des pics et creux mobiles par filtres passe-tout
- [Pitch Correction](#pitch-correction) - Corrige la justesse de chaque note, y compris au sein d'un accord
- [Pitch Shifter](#pitch-shifter) - Modifie la hauteur de votre musique sans altérer la vitesse de lecture
- [Pitch Shifter HQ](#pitch-shifter-hq) - Modifie la hauteur avec moins d'artefacts de phase lorsque la qualité prime sur la latence ou la charge CPU
- [Rotary Speaker](#rotary-speaker) - Combine les mouvements indépendants de la trompe et du tambour
- [Swing](#swing) - Règle l’intensité du swing et sa position dans le temps sans modifier la hauteur des notes
- [Tremolo](#tremolo) - Crée des variations rythmiques de volume pour un son pulsé et dynamique
- [Wow Flutter](#wow-flutter) - Recrée les légères variations de hauteur caractéristiques des disques vinyles et des magnétophones

## Auto Filter

Auto Filter anime automatiquement un filtre résonant. Le mode **LFO** répète un balayage, tandis que **Envelope** suit le niveau de la musique pour produire un Envelope Filter ou un Auto Wah.

### Conseils de réglage

- Pour une évolution douce du timbre, commencez avec LFO, Low-pass, une Resonance faible et environ 30 à 50% de Mix.
- Pour un Auto Wah, choisissez Envelope et Band-pass, puis réglez Sensitivity afin que les sons forts ouvrent suffisamment le filtre.
- Un Attack plus long adoucit la réaction aux attaques ; un Release plus long rend le retour plus progressif.

### Paramètres

- **Préréglages système**: Choisissez **Auto Filter Sweep**, **Stereo Filter Sweep**, **Envelope Filter**, **Auto Wah** ou **Reverse Auto Wah** pour charger un réglage de départ complet, puis affinez-le en ajustant les paramètres individuellement.
- **Mode** : Alterne entre le mouvement périodique LFO et le suivi du volume Envelope.
- **Filter Type** : Low-pass, Band-pass ou High-pass.
- **Minimum Frequency / Maximum Frequency** (20–20 000 Hz) : Plage du mouvement. Les valeurs inversées sont automatiquement remises dans l'ordre ; des valeurs identiques fixent le filtre. Pendant le traitement, elles sont limitées à une plage sûre sous la fréquence de Nyquist.
- **Resonance** (Q 0,5–20) : Une valeur élevée accentue davantage la zone autour de la fréquence de coupure.
- **Mix** (0–100%) : Proportion du signal d'origine et du signal filtré. À 0%, seul le signal d'origine est présent.
- **Rate**, **Waveform**, **Stereo Phase** : Vitesse, trajectoire et écart de phase dans chaque paire stéréo du LFO. Utilisés uniquement en mode LFO.
- **Sensitivity**, **Attack**, **Release**, **Direction** : Sensibilité, montée, retour et sens du mouvement de l'enveloppe. Utilisés uniquement en mode Envelope.

## Auto Pan

Auto Pan déplace le niveau de chaque paire stéréo entre la gauche et la droite. Un canal non apparié reste centré.

### Conseils de réglage

- Commencez avec une Rate d'environ 0,2 à 0,5 Hz et une Depth modérée pour un mouvement détendu.
- Si l'effet paraît trop large au casque, réduisez Width ; réglez la position gauche/droite de base avec Center.
- Sine ralentit aux extrémités, tandis que Triangle se déplace à une vitesse plus régulière.

### Paramètres

- **Préréglages système**: Choisissez **Gentle Auto Pan**, **Wide Auto Pan** ou **Fast Auto Pan** pour charger un réglage de départ complet, puis affinez-le en ajustant les paramètres individuellement.
- **Rate** (0,05–20 Hz) : Vitesse du mouvement.
- **Depth** (0–100%) : Amplitude du mouvement autour de Center. À 0%, aucun changement.
- **Center** (-100–100%) : Déplace la position centrale vers la gauche ou la droite.
- **Width** (0–100%) : Largeur stéréo utilisée.
- **Waveform** : Sine ou Triangle.
- **Phase** (0–360°) : Position initiale du mouvement périodique.

## Chorus

Chorus ajoute des copies retardées et mobiles de la musique. Ses modes couvrent **Stereo Chorus**, **Ensemble**, **Flanger** et **Vibrato** ; Delay et Depth peuvent donner l'impression que le signal traité arrive légèrement après l'original.

### Conseils de réglage

- Pour une épaisseur naturelle, utilisez Classic Chorus ou Stereo Chorus avec une Rate et une Depth modérées.
- Ensemble devient plus dense lorsque Voices augmente. Une Depth excessive rend la variation de hauteur plus audible.
- Seul Flanger utilise Feedback ; les valeurs positives et négatives changent la polarité du filtre en peigne.
- Vibrato est toujours traité à 100%.

### Paramètres

- **Préréglages système**: Choisissez **Classic Chorus**, **Stereo Chorus**, **Ensemble**, **Flanger**, **Jet Flanger** ou **Vibrato** pour charger un réglage de départ complet, puis affinez-le en ajustant les paramètres individuellement.
- **Mode** : Chorus, Stereo Chorus, Ensemble, Flanger ou Vibrato.
- **Rate** (0,05–10 Hz) : Vitesse de modulation.
- **Delay** (0,5–30 ms) : Retard de référence du signal traité.
- **Depth** (0–20 ms) : Variation du retard. Depth est automatiquement limité à la valeur de Delay.
- **Voices** (1–6) : Nombre de prises variables en Chorus et Ensemble. Ignoré dans les autres modes.
- **Stereo Spread** (0–100%) : Écart de modulation dans chaque paire stéréo. Ignoré en mode Chorus.
- **Feedback** (-75–75%) : Utilisé uniquement en mode Flanger.
- **Mix** (0–100%) : Proportion linéaire entre le signal d'origine et le signal traité. Ignoré en Vibrato, qui est toujours traité à 100%.

## Doppler Distortion

Découvrez un effet audio unique qui apporte une touche de mouvement naturel à votre musique. Doppler Distortion simule les légères distorsions créées par le déplacement physique de la membrane du haut-parleur. Cet effet introduit de légères modifications de la profondeur et du timbre du son, semblables aux variations de tonalité que vous entendez lorsque la source sonore se déplace par rapport à vous. Il confère une qualité dynamique et immersive à votre expérience d'écoute en rendant le son plus vivant et captivant.

### Paramètres

- **Coil Force (N / V)**
  Contrôle avec quelle force le signal d'entrée entraîne le mouvement simulé de la bobine du haut-parleur. Des valeurs plus élevées produisent une distorsion Doppler plus marquée.

- **Speaker Mass (kg)**  
  Simule le poids de la membrane du haut-parleur, influençant la reproduction naturelle du mouvement.  
  - **Valeurs plus élevées :** Augmentent l'inertie, entraînant une réponse plus lente et des distorsions plus douces et subtiles.
  - **Valeurs plus faibles :** Réduisent l'inertie, provoquant un effet de modulation plus rapide et plus marqué.

- **Spring Constant (N/m)**  
  Détermine la rigidité de la suspension du haut-parleur. Une constante de ressort plus élevée produit une réponse plus nette et définie.

- **Damping Factor (N·s/m)**  
  Ajuste la rapidité avec laquelle le mouvement simulé se stabilise, équilibrant un mouvement vif avec des transitions fluides.  
  - **Valeurs plus élevées :** Conduisent à une stabilisation plus rapide, réduisant les oscillations et produisant un effet plus serré et contrôlé.
  - **Valeurs plus faibles :** Permettent au mouvement de persister plus longtemps, entraînant une fluctuation dynamique plus lâche et prolongée.

### Réglages recommandés

Pour une amélioration équilibrée et naturelle, commencez avec:
- **Coil Force:** 8.0 N / V
- **Speaker Mass:** 0.03 kg  
- **Spring Constant:** 6000 N/m  
- **Damping Factor:** 1.5 N·s/m  

Ces réglages offrent un Doppler Distortion subtil qui enrichit l'expérience d'écoute sans dominer le son original.

## Frequency Shifter

Frequency Shifter déplace chaque composante fréquentielle d'un nombre fixe de hertz plutôt que d'un intervalle musical. **Ring Mod** crée des bandes latérales métalliques, tandis que **Barber-pole** donne l'impression d'un décalage qui monte ou descend sans fin. L'effet ajoute un court retard de traitement variable selon la fréquence d'échantillonnage, même avec Mix à 0%.

### Conseils de réglage

- Pour un changement discret, choisissez Shift et commencez vers ±5 à 15 Hz. Contrairement à Pitch Shifter, l'espacement des harmoniques change aussi.
- Pour un timbre métallique, utilisez Ring Mod. Une Carrier Frequency plus basse préserve mieux le rythme d'origine.
- Pour un mouvement continu, utilisez Barber-pole avec une Rate faible et un Mix modéré afin de préserver la clarté.

### Paramètres

- **Préréglages système**: Choisissez **Shift Up**, **Shift Down**, **Fine Detune**, **Ring Modulator**, **Barber-pole Up** ou **Barber-pole Down** pour charger un réglage de départ complet, puis affinez-le en ajustant les paramètres individuellement.
- **Mode** : Shift, Ring Mod ou Barber-pole.
- **Shift** (-5 000–5 000 Hz) : Décalage en mode Shift. Une valeur positive monte les fréquences ; une valeur négative les descend.
- **Carrier Frequency** (0,1–10 000 Hz) : Fréquence de la porteuse de Ring Mod.
- **Minimum Shift / Maximum Shift** (0–5 000 Hz) : Plage de Barber-pole. Les valeurs inversées sont remises dans l'ordre ; des valeurs identiques fixent le décalage.
- **Rate** (0,01–2 Hz), **Direction** : Vitesse et sens de Barber-pole.
- **Stereo Phase** (0–180°) : Dans tous les modes, décale la porteuse ou le balayage entre la gauche et la droite de chaque paire stéréo.
- **Mix** (0–100%) : Proportion du signal d'origine retardé pour être aligné et du signal traité. Même à 0%, la latence fixe indiquée demeure.

Si un décalage important produit un son rugueux ou métallique indésirable, réduisez Shift ou Mix.

## Just Intonation

Just Intonation ajuste la hauteur des notes dans les enregistrements de travail et les accompagnements générés à partir de fichiers MIDI. En rapprochant les intervalles de rapports de fréquences simples, l’effet peut atténuer les battements audibles des accords tenus joués à tempérament égal.

### Guide d’amélioration du son

- Si vous ne connaissez pas la tonalité ou si elle change au cours du morceau, essayez **Auto** dans **Mode**. La détection peut prendre du retard lors d’une modulation. Si la musique sonne faux, réglez la tonalité manuellement.
- Pour un accompagnement en do majeur, choisissez **C** et **Major**. Pour la mineur, choisissez **A** et **Minor**.
- Pour travailler avec un fichier MIDI, chargez une SoundFont dans [**SoundFont Player**](others.md#soundfont-player) via **SoundFont Library…**, puis placez **Just Intonation** à sa suite dans **Effect Pipeline**.
- Comparez le rendu avec et sans l’effet sur un accord tenu aux notes claires et stables, par exemple un accord de cuivres. Écoutez comment les battements entre les notes évoluent.

### Paramètres

- Dans **Mode**, **Auto** (par défaut) détecte la tonique et le mode majeur ou mineur. Les notes gardent leur hauteur d’origine jusqu’à ce que la tonalité soit identifiée. Le choix de **Major** ou de **Minor** fixe le mode et modifie l’accord de la note située une septième mineure au-dessus de la tonique.
- En **Major** ou en **Minor**, **Key** permet de choisir la tonique de **C** (par défaut) à **B**. La tonique détermine quelles notes sont rehaussées ou abaissées. Ce réglage est désactivé en **Auto**.

Sous les réglages, la ligne d’état indique en millisecondes le retard ajouté par l’effet (**Latency**). En **Auto**, elle affiche aussi la tonalité détectée dans l’enregistrement d’origine, par exemple **C Major** (do majeur) ou **A Minor** (la mineur). Un tiret (—) s’affiche tant que la tonalité reste indéterminée.

### Compatibilité et limites

- Dans **Configuration audio**, réglez **Fréquence d'échantillonnage** sur 48 ou 96 kHz, puis vérifiez que l’en-tête d’**Effect Pipeline** affiche **48000 Hz** ou **96000 Hz**. La fréquence de traitement affichée peut différer du réglage choisi ou de la fréquence du fichier.
- Dans **Canal**, l’option par défaut **Stereo** traite les deux premiers canaux, ou le seul canal d’une sortie mono. Vous pouvez aussi choisir une paire disponible, par exemple **3+4**. Avec **All** ou un canal individuel comme **Left**, le son contourne l’effet.
- L’effet ajoute un retard d’environ 124 à 125 ms. Si l’effet est contourné, un message sous les commandes en indique la raison et le son est transmis sans modification.
- La détection couvre les notes de E1 à G6. Les harmoniques dont la fréquence dépasse généralement 4 kHz restent à leur hauteur d’origine. Le vibrato et les harmoniques irrégulières sont plus difficiles à suivre, de sorte que certaines notes peuvent rester inchangées. Le piano peut aussi être corrigé.
- Dans les passages denses de chœur, de cordes ou d’orgue, on peut entendre la hauteur d’origine en même temps que la note corrigée, ce qui donne l’impression d’un doublage. Dans certains enregistrements d’orgue ou de chœur, les battements peuvent aussi s’accentuer.
- Les accords qui sortent de la tonalité détectée ou choisie et les enregistrements déjà accordés autrement peuvent sonner moins bien. Désactivez l’effet pour comparer si les battements s’accentuent ou si des notes semblent dédoublées.

Pour utiliser cet effet avec Python, JavaScript ou AudioWorklet, consultez la [référence de l’API de la bibliothèque DSP (en anglais)](/dsp/effects/just-intonation/#contract).

## Mode Swap

Mode Swap permet d’écouter un même enregistrement dans différentes gammes. L’effet monte ou baisse certaines notes d’un demi-ton tout en conservant la tonique et le rythme. Dans **Conversion**, choisissez **Swap** (par défaut) pour passer du majeur au mineur ou inversement, ou **Scales** pour choisir les deux gammes.

### Conseils d’écoute

- Essayez une mélodie bien distincte en do majeur. Réglez **Input Mode** sur **Major** et **Key** sur **C**. Changez de réglage dans **Minor Scale** sur le même passage et écoutez comment le mi, le la et le si évoluent selon le tableau.
- Avec **Melodic**, la phrase sol–la–si–la–sol devrait devenir sol–la–si–la♭–sol. Le premier la est abordé par une note plus basse et reste un la. Le second est abordé par une note plus haute et devient un la♭.
- Pour un passage en do mineur, sélectionnez **Minor** et réglez **Key** sur **C**. Les éventuels mi♭, la♭ et si♭ montent au mi, au la et au si. Les la et les si déjà présents gardent leur hauteur.
- Si vous ne connaissez pas la tonalité, commencez par **Auto** sur un passage de tonalité stable. La détection demande un peu de temps et peut suivre les changements de tonalité avec un temps de retard. Si l’effet modifie des notes inattendues, indiquez le mode et la tonique manuellement.
- Sur un passage en do dorien, choisissez **Scales**, réglez **Key** sur **C** et **From** sur **Dorian**. Dans **To**, passez de **Dorian** à **Harmonic Minor**. Écoutez le la descendre au la♭ et le si♭ monter au si, même lorsque les deux notes sonnent ensemble.

### Paramètres

**Key** permet de choisir la tonique de l’enregistrement, de **C** à **B**. Réglez-la manuellement dans **Scales** ou lorsque vous choisissez **Major** ou **Minor** dans **Swap**.

#### Swap

- **Input Mode** indique le mode de l’enregistrement. **Auto** (par défaut) estime la tonique et le mode. Les notes gardent leur hauteur tant que la tonalité reste indéterminée. **Major** convertit dans la gamme mineure choisie, et **Minor** dans la gamme majeure.
- **Minor Scale** sélectionne la gamme de sortie pour un enregistrement en majeur, y compris lorsque **Auto** détecte une tonalité majeure. Lorsque **Input Mode** est réglé sur **Minor**, la commande est désactivée et le choix est conservé.

| **Minor Scale** | Degrés abaissés d’un demi-ton | Résultat pour mi, la et si en do majeur |
|---|---|---|
| **Natural** (mineure naturelle, par défaut) | Troisième, sixième et septième | Mi♭, la♭, si♭ |
| **Harmonic** (mineure harmonique) | Troisième et sixième | Mi♭, la♭, si |
| **Melodic** (mineure mélodique) | Le troisième dans tous les cas. Les sixième et septième s’ils sont abordés par le haut. | Mi♭, la, si en montant. Mi♭, la♭, si♭ en descendant. |

#### Scales

- Dans **From**, choisissez la gamme d’origine et dans **To**, celle que vous souhaitez entendre. Utilisez **Ionian** pour la gamme majeure et **Aeolian** pour la gamme mineure naturelle. Chaque note de la gamme prend la hauteur du degré correspondant de la nouvelle gamme. Les notes étrangères à la gamme **From** gardent leur hauteur. Choisissez la même gamme dans les deux champs pour entendre l’original avec le même retard.
- **Melodic Minor (Ascending)** conserve la forme ascendante de la gamme mineure mélodique même lorsque la mélodie descend. Pour que les sixième et septième degrés varient selon le sens de la mélodie, choisissez **Melodic** dans **Swap**.
- Ouvrez **Edit degrees** sous l’une ou l’autre gamme pour la personnaliser. Comptez à partir de la tonique (1). Par rapport à la gamme majeure, **♭** abaisse la note d’un demi-ton et **♯** la hausse d’un demi-ton. Réglez séparément les degrés 2, 3, 6 et 7. Pour les degrés 4 et 5, choisissez **4 / 5**, **♯4 / 5** ou **4 / ♭5**. Chaque champ permet de définir 48 gammes. Neuf portent un nom. Pour les autres, **Custom** s’affiche avec les degrés choisis.

### Affichage de l’état

Sous les réglages, la ligne d’état indique en millisecondes le retard ajouté par l’effet (**Latency**). En **Auto**, elle affiche aussi la tonalité détectée dans l’enregistrement d’origine, par exemple **C Major** (do majeur) ou **A Minor** (la mineur). Un tiret (—) s’affiche tant que la tonalité reste indéterminée.

### Compatibilité et limites

- Dans un enregistrement où de nombreuses notes se superposent, la hauteur d’origine d’une note peut rester audible en même temps que la nouvelle. Un accompagnement chargé ou des notes répétées peuvent compliquer la détection du sens de la mélodie en **Melodic**. Pour appliquer une gamme fixe, essayez **Natural** ou **Harmonic**.
- L’effet accepte les fréquences de traitement de 44,1, 48, 88,2, 96, 176,4, 192, 352,8 et 384 kHz. Dans **Channel**, choisissez **Stereo** pour le mono ou la première paire stéréo, ou choisissez une autre paire disponible comme **3+4**. Si l’effet est indisponible, le motif s’affiche sous les commandes et le son reste inchangé.
- L’effet ajoute environ un quart de seconde de retard. L’export audio s’arrête à la durée du fichier d’entrée. Pour conserver la fin, ajoutez au fichier d’entrée un silence au moins égal au retard total des effets avant de l’exporter.

## Phaser

Phaser mélange le son d'origine à des copies filtrées pour créer des pics et des creux mobiles. **Classic** effectue un balayage aller-retour, tandis que **Barber-pole** suggère un mouvement continu vers le haut ou le bas.

### Conseils de réglage

- Pour des creux nets, commencez avec Classic, 4 à 6 Stages, une Range modérée et environ 50% de Mix.
- Une augmentation de Stages et Feedback rend l'effet plus profond et résonant. Réduisez-les si les attaques sont trop colorées.
- Réglez l'ampleur avec Stereo Phase et choisissez Barber-pole Up/Down pour un mouvement continu.

### Paramètres

- **Préréglages système**: Choisissez **Classic Phaser**, **Deep Phaser**, **Stereo Phaser**, **Barber-pole Up** ou **Barber-pole Down** pour charger un réglage de départ complet, puis affinez-le en ajustant les paramètres individuellement.
- **Mode** : Classic ou Barber-pole.
- **Rate** (0,05–10 Hz) : Vitesse du balayage.
- **Center Frequency** (80–8 000 Hz) : Centre du balayage logarithmique.
- **Range** (0–6 octaves) : Largeur du balayage.
- **Stages** (nombres pairs de 2 à 12) : Nombre d'étages passe-tout. Davantage d'étages créent davantage de creux.
- **Feedback** (-90–90%) : Quantité de signal traité renvoyée à l'entrée. La valeur absolue détermine la force ; le signe modifie la manière d'accentuer.
- **Stereo Phase** (0–180°) : Décalage du mouvement dans chaque paire stéréo.
- **Direction** : Sens Up/Down de Barber-pole. Ignoré en mode Classic.
- **Mix** (0–100%) : Proportion linéaire du signal d'origine et du signal traité. L'annulation est la plus profonde près du milieu.

## Pitch Correction

Pitch Correction rapproche la hauteur des notes d'un enregistrement de celles de la gamme sélectionnée en tempérament égal. L'effet traite séparément chaque note détectée, jusque dans les accords et les ensembles, et préserve dans une large mesure les sons sans hauteur définie, comme les percussions et les consonnes. Il permet de corriger les écarts de justesse des voix ou des instruments, ou d'atténuer leurs variations expressives pour obtenir un son volontairement électronique.

### Conseils d'écoute

- **Natural** (par défaut, **Speed** 250 ms, **Chromatic**) corrige la hauteur moyenne des notes tout en préservant l'essentiel du vibrato et des glissements expressifs. Pour l'écoute courante, commencez par ce préréglage et réduisez **Amount** si la correction paraît excessive.
- **Fast Tune** (**Speed** 5 ms, **Chromatic**) stabilise la hauteur des notes tenues. Essayez ce préréglage pour rapprocher le son d'un enregistrement orchestral de celui d'un synthétiseur, ou pour réduire les fluctuations de hauteur d'une basse sans frettes ou d'une contrebasse. Augmentez **Speed** pour conserver des glissements plus naturels.
- **Hard Tune** (**Speed** 0 ms, **Auto**) produit les changements de hauteur par paliers au caractère électronique que l'on entend sur des voix fortement corrigées. Si la tonalité est mal détectée, sélectionnez **Scale** et **Key** en fonction du morceau.

### Paramètres

- **Amount** (0–100 %, 100 % par défaut) règle l'intensité de la correction. À 0 %, la hauteur reste inchangée. À 100 %, toute la correction calculée est appliquée.
- **Speed** (0–500 ms, 250 ms par défaut) détermine la rapidité avec laquelle la correction suit les variations de hauteur. Une durée courte atténue le vibrato et les glissements. À 0 ms, la correction suit immédiatement les variations et les transitions entre notes se font par paliers. Une durée élevée conserve davantage de mouvement tout en ajustant la hauteur moyenne des notes tenues.
- **Scale** sélectionne les notes cibles. **Chromatic** (par défaut) autorise les 12 notes de chaque octave. **Auto** utilise la gamme majeure ou mineure détectée, et la gamme chromatique tant que la tonalité est inconnue. Pour un choix manuel, utilisez **Ionian** (majeure), **Dorian**, **Phrygian**, **Lydian**, **Mixolydian**, **Aeolian** (mineure naturelle), **Locrian**, **Harmonic Minor** ou **Melodic Minor (Ascending)**.
- **Key** définit la tonique de C à B, dièses compris. La commande est désactivée avec **Chromatic** ou **Auto**.
- **Reference** (400–480 Hz, par pas de 0,1 Hz, 440 Hz par défaut) fixe la fréquence du la de référence A4. Pour conserver l'accordage d'un enregistrement réalisé avec A = 442 Hz, sélectionnez 442 Hz.
- **Max Voices** (1 à 32, par défaut 8) limite le nombre de notes corrigées simultanément. Pour les accords denses, essayez 12 ou 16.
- **Max Warps** (0 à 7, par défaut 2) limite le nombre de ces notes pour lesquelles la correction suit plus finement les variations rapides comme le vibrato. À 0, toutes les notes reçoivent la correction standard. Augmentez la valeur si plusieurs voix oscillent en même temps. Les deux réglages peuvent accroître la charge du processeur. En cas de coupures, réduisez-les.

Les trois préréglages système règlent **Amount** sur 100 % et conservent les valeurs choisies de **Key** et **Reference**.

### État

**Latency**, sous les réglages, indique le retard ajouté par l'effet en millisecondes. Avec **Auto**, **Key** affiche la tonalité estimée, par exemple **C Major** ou **A Minor**. Un tiret signifie que la tonalité reste inconnue. Si la détection est incorrecte, choisissez manuellement la gamme et la tonique.

### Compatibilité et limites

- Lorsque plusieurs chanteurs ou instruments jouent la même note, l'effet ajuste leur hauteur collective. Des battements peuvent subsister entre eux. Les harmoniques très proches, en particulier à moins d'environ 8 Hz les unes des autres, peuvent être déplacées ensemble selon la note dominante. En cas de recouvrement des harmoniques, la correction peut être imparfaite ou laisser entendre des traces de la hauteur originale.
- La correction peut être incomplète au début d'une note, le temps de détecter sa hauteur. Une mauvaise détection peut déplacer une note vers la mauvaise hauteur. Les fins de réverbération peuvent aussi conserver une partie de la hauteur originale.
- Lorsque **Speed** est très faible, les glissements entre notes deviennent plus saccadés en même temps que le vibrato s'atténue. Lorsque de nombreuses notes fluctuent en même temps, les plus discrètes peuvent conserver des variations même avec **Speed** à 0 ms.
- La plage de fréquences fondamentales pouvant être corrigées s'étend de A0 à C8 (environ 27,5 Hz à 4,19 kHz avec le diapason standard). Les harmoniques au-delà d'environ 12,8 kHz conservent leur hauteur d'origine.
- Utilisez une fréquence de traitement de 44,1, 48, 88,2, 96, 176,4, 192, 352,8 ou 384 kHz. Dans **Canal**, choisissez **Stereo** pour une sortie mono ou la première paire stéréo, ou sélectionnez une autre paire disponible. Si l'effet est indisponible, le son traverse sans modification et la raison apparaît sous les réglages.
- Pitch Correction ajoute un retard fixe d'environ un quart de seconde. L'exportation audio s'arrête à la durée du fichier d'entrée. Pour conserver la fin du morceau, ajoutez à la fin du fichier d'entrée un silence au moins égal au retard total des effets utilisés.

## Pitch Shifter

Un effet qui modifie la hauteur de votre musique sans en altérer la vitesse de lecture. Cela vous permet d'écouter vos morceaux préférés dans différentes tonalités, les rendant plus aigus ou plus graves tout en conservant le tempo et le rythme d'origine.

### Paramètres
- **Pitch Shift** - Modifie la hauteur globale en demi-tons (-6 à +6)
  - Valeurs négatives : Abaisse la hauteur (son plus grave et profond)
  - Zéro : Aucun changement (hauteur originale)
  - Valeurs positives : Augmente la hauteur (son plus aigu et lumineux)
- **Fine Tune** - Effectue des ajustements fins de la hauteur en cents (-50 à +50)
  - Permet un réglage précis entre les demi-tons
  - Idéal pour de légères corrections lorsque l'intervalle d'un demi-ton est trop important
- **Window Size** - Contrôle la taille de la fenêtre d'analyse en millisecondes (80 à 500ms)
  - Valeurs plus petites (80-150ms) : Mieux adaptées aux matériaux riches en transitoires comme les percussions
  - Valeurs moyennes (150-300ms) : Bon compromis pour la plupart des musiques
  - Valeurs plus grandes (300-500ms) : Mieux adaptées aux sons doux et soutenus
- **XFade Time** - Définit le temps de fondu enchaîné entre les segments traités en millisecondes (20 à 40ms)
  - Influence la fluidité de la transition entre les segments modifiés
  - Des valeurs plus faibles peuvent paraître plus immédiates, mais potentiellement moins fluides
  - Des valeurs plus élevées créent des transitions plus douces entre les segments, mais peuvent augmenter les fluctuations sonores et provoquer une sensation de chevauchement

## Pitch Shifter HQ

Un transpositeur de meilleure qualité pour une écoute attentive lorsque la réduction du flou de phase justifie davantage de CPU et environ 107–116 ms de retard. Il modifie la hauteur sans changer la vitesse de lecture et maintient mieux groupées les composantes spectrales que Pitch Shifter. Si cet effet n'est pas disponible sur votre appareil, le son passe sans modification.

Pitch Shifter HQ ne conserve pas les formants. Les transpositions importantes modifient donc le timbre apparent des voix et des instruments en plus de leur hauteur.

### Guide de l'expérience d'écoute

- Pour un changement discret, commencez avec **Pitch Shift** à -1 ou +1 et laissez **Fine Tune** à 0.
- Utilisez **Fine Tune** pour accorder une musique légèrement trop haute ou trop basse sans la déplacer d'un demi-ton complet.
- Préférez Pitch Shifter HQ au Pitch Shifter standard lorsque la réduction des artefacts de phase justifie la charge CPU et le retard supplémentaires. Utilisez la version standard si la latence est importante ou si l'appareil est moins puissant.
- Comparez soigneusement les transpositions importantes : la hauteur évolue de manière stable, mais l'absence de conservation des formants rend le changement de timbre plus évident.

### Paramètres

- **Pitch Shift** - Modifie la hauteur globale en demi-tons (-6 à +6)
  - Les valeurs négatives abaissent la hauteur et les valeurs positives l'augmentent
  - Zéro laisse la hauteur inchangée
- **Fine Tune** - Ajuste la hauteur en cents (-50 à +50)
  - Permet un réglage précis entre les demi-tons
  - 100 cents correspondent à un demi-ton

## Rotary Speaker

Rotary Speaker sépare le son entre une trompe d'aigus et un tambour de graves, puis leur applique des vitesses de rotation différentes. Les variations de niveau et un court retard Doppler créent le mouvement caractéristique des deux rotors.

### Conseils de réglage

- Slow donne un mouvement détendu et Fast une rotation plus marquée. Une Acceleration plus longue rend les changements de vitesse plus naturels.
- Réglez le mouvement de hauteur avec Doppler Depth et celui du volume avec Amplitude Depth.
- Équilibrez le tambour et la trompe avec Rotor Balance, et l'ampleur avec Stereo Width.

### Paramètres

- **Préréglages système**: Choisissez **Rotary Slow**, **Rotary Fast**, **Gentle Rotary**, **Vintage Rotor Slow** ou **Vintage Rotor Fast** pour charger un réglage de départ complet, puis affinez-le en ajustant les paramètres individuellement.
- **Speed State** : Stop, Slow ou Fast. Pendant le changement, les rotors accélèrent ou ralentissent en douceur sans interrompre le son.
- **Speed** (25–200%) : Multiplicateur de vitesse de la trompe et du tambour.
- **Acceleration** (0,1–10 s) : Règle la vitesse à laquelle les rotors se rapprochent d'une nouvelle vitesse.
- **Crossover** (200–2 000 Hz) : Fréquence de séparation des bandes du tambour et de la trompe.
- **Rotor Balance** (-100–100%) : Les valeurs négatives accentuent le tambour ; les positives, la trompe.
- **Stereo Width** (0–100%) : Ampleur de chaque paire stéréo.
- **Doppler Depth** (0–100%) : Variation de hauteur produite par le retard variable.
- **Amplitude Depth** (0–100%) : Variation de volume produite par l'orientation du rotor virtuel.
- **Mix** (0–100%) : Proportion du signal d'origine et du signal rotatif. À 0%, seul le signal d'origine est présent.

## Swing

Swing repère la pulsation et décale les sons entre deux temps pour l’ensemble du morceau. La hauteur des notes reste stable. Par défaut, chaque temps commence au même instant. Vous pouvez ainsi donner du swing à un rythme régulier ou atténuer celui de l’enregistrement.

Swing suit en priorité les temps et les changements de tempo du fichier MIDI. Sinon, il peut utiliser la pulsation détectée par **Rhythm Analyzer**. Placez celui-ci juste avant Swing sur le même bus et les mêmes canaux, gardez la plage de 40 à 240 BPM et désactivez **Metronome Click**. Si aucune de ces sources n’est disponible, Swing détecte lui-même la pulsation.

### Guide d’amélioration du son

Pour deux coups de charleston par temps, essayez **Light Swing**. Seul **1/4** est réglé à **+5%**, les deux autres curseurs restent à zéro. Écoutez l’alternance d’un intervalle long et d’un intervalle court. **Compound Swing** combine les trois rythmes. Avec **Push and Pull**, la valeur négative de **1/8** compense une partie du retard introduit par **1/4**.

### Paramètres

Chacun des trois curseurs de durée de note décale le son situé à mi-cycle de −12,5% à +12,5% de la durée du cycle. Une valeur positive le retarde et une valeur négative l’avance. Réglez les trois curseurs à **0%** pour conserver le rythme d’origine.

| Curseur | Cycles par temps | Par défaut | Retard à +10% et 120 BPM |
|---|---:|---:|---:|
| **1/4** | 1 | +12,5% | 50 ms |
| **1/8** | 2 | 0% | 25 ms |
| **1/16** | 4 | 0% | 12,5 ms |

Le tableau indique le retard à mi-cycle pour chaque curseur utilisé seul. Si vous les combinez, **1/16** décale d’abord les subdivisions les plus courtes. **1/8** puis **1/4** décalent ensuite des groupes de sons de plus en plus larges.

**Phase** (de −50% à +50% d’un temps, 0% par défaut) décale le début des trois cycles à la fois. Une valeur positive le retarde et une valeur négative l’avance. Si Swing prend le contretemps pour le temps, essayez **+50%** avec **1/4** seul. Le point à mi-chemin entre deux pulsations détectées reste alors fixe et les pulsations détectées se décalent.

Le vumètre indique le décalage résultant des trois réglages à chaque instant, en pourcentage de la durée d’un temps. Au centre, le décalage est nul. La barre s’étend vers la gauche si le son est en avance et vers la droite s’il est en retard. En dessous, **Latency** indique le retard fixe dû au traitement.

### Compatibilité et limites

- Si la pulsation est peu marquée ou si le tempo change brusquement, Swing peut se caler sur le mauvais rythme. Les accords tenus peuvent aussi onduler. Si cela vous gêne, rapprochez les curseurs de 0%.
- Même à **0%** sur les trois curseurs, Swing ajoute un retard de 280 ms. Désactivez-le si le son est en retard sur l’image. EffeTune conserve la durée d’origine des fichiers audio à l’exportation. Pour éviter de couper les dernières notes, ajoutez une seconde de silence à la fin du fichier source avant de le traiter.
- Swing accepte les fréquences d’échantillonnage de 44,1, 48, 88,2, 96, 176,4 et 192 kHz. Aux autres fréquences, l’application laisse passer le son sans le modifier. Essayez 48 kHz.

## Tremolo

Un effet qui ajoute des variations rythmiques du volume à votre musique, similaire au son pulsé que l'on retrouve dans les amplificateurs vintage et les enregistrements classiques. Cela crée une qualité dynamique et expressive qui apporte mouvement et intérêt à votre expérience d'écoute.

### Guide de l'expérience d'écoute
- Expérience d'amplificateur classique :
  - Recrée le son pulsé emblématique des amplificateurs à lampes vintage
  - Ajoute du mouvement rythmique aux enregistrements statiques
  - Crée une expérience d'écoute hypnotique et captivante
- Caractère d'enregistrement vintage :
  - Simule les effets naturels de tremolo utilisés dans les enregistrements classiques
  - Ajoute du caractère vintage et de la chaleur
  - Parfait pour l'écoute de jazz, de blues et de rock
- Ambiance créative :
  - Crée des montées et des descentes dramatiques
  - Ajoute une intensité émotionnelle à la musique
  - Parfait pour une écoute ambiante et atmosphérique

### Paramètres
- **Rate** - À quelle vitesse le volume change (0,1 à 50 Hz)
  - Plus lent (0.1-2 Hz) : Pulsation douce et subtile
  - Moyen (2-6 Hz) : Effet tremolo classique
  - Plus rapide (6-20 Hz) : Effets dramatiques et saccadés
  - Très rapide (20-50 Hz) : Modulation de volume extrêmement rapide pouvant ajouter une texture rugueuse ou bourdonnante ; à utiliser avec retenue pour une écoute confortable
- **Depth** - L'amplitude des variations de volume (0 à 12 dB)
  - Subtil (0-3 dB) : Variations de volume légères
  - Moyen (3-6 dB) : Effet de pulsation perceptible
  - Fort (6-12 dB) : Montées de volume dramatiques
- **Ch Phase** - Différence de phase entre les canaux stéréo (-180 à 180 degrés)
  - 0° : Les deux canaux pulsent ensemble (tremolo mono)
  - 90° ou -90° : Crée un effet de rotation tourbillonnant
  - 180° ou -180° : Les canaux pulsent en sens opposé (largeur stéréo maximale)
- **Randomness** - Irrégularité des variations de volume (0 à 96 dB)
  - Faible : Pulsations plus prévisibles et régulières
  - Moyen : Variation vintage naturelle
  - Élevé : Son plus instable et organique
- **Randomness Cutoff** - Vitesse à laquelle les changements aléatoires se produisent (1 à 1000 Hz)
  - Plus bas : Variations aléatoires plus lentes et douces
  - Plus haut : Changements plus rapides et imprévisibles
- **Randomness Slope** - Contrôle l'intensité du filtrage aléatoire (-12 à 0 dB)
  - -12 dB: Variations aléatoires plus douces et progressives (effet plus subtil)
  - -6 dB: Réponse équilibrée
  - 0 dB: Variations aléatoires plus prononcées et accentuées (effet plus fort)
- **Ch Sync** - Niveau de synchronisation de l'aléatoire entre les canaux (0 à 100%)
  - 0% : Chaque canal a une aléatoire indépendante
  - 50% : Synchronisation partielle entre les canaux
  - 100% : Les deux canaux partagent le même schéma d'aléatoire

### Réglages recommandés pour différents styles

1. Tremolo d'ampli guitare classique
   - Rate: 4-6 Hz (vitesse moyenne)
   - Depth: 6-8 dB
   - Ch Phase: 0° (mono)
   - Randomness: 0-5 dB
   - Parfait pour : Blues, Rock, Surf Music

2. Effet psychédélique stéréo
   - Rate: 2-4 Hz
   - Depth: 4-6 dB
   - Ch Phase: 180° (canaux opposés)
   - Randomness: 10-20 dB
   - Parfait pour : Psychedelic Rock, Electronic, Experimental

3. Amélioration subtile
   - Rate: 1-2 Hz
   - Depth: 2-3 dB
   - Ch Phase: 0-45°
   - Randomness: 5-10 dB
   - Parfait pour : Toute musique nécessitant un mouvement subtil

4. Pulsation dramatique
   - Rate: 8-12 Hz
   - Depth: 8-12 dB
   - Ch Phase: 90°
   - Randomness: 20-30 dB
   - Parfait pour : Electronic, Dance, Ambient

### Guide de démarrage rapide

1. Pour un son Tremolo classique :
   - Commencez avec un Rate moyen (4-5 Hz)
   - Ajoutez un Depth modéré (6 dB)
   - Réglez Ch Phase sur 0° pour un effet mono ou 90° pour un mouvement stéréo
   - Gardez Randomness bas (0-5 dB)
   - Ajustez selon vos préférences

2. Pour plus de caractère :
   - Augmentez progressivement Randomness
   - Expérimentez avec différents réglages de Ch Phase
   - Essayez différentes combinaisons de Rate et Depth
   - Fiez-vous à votre oreille

## Wow Flutter

Un effet qui ajoute des variations subtiles de hauteur à votre musique, semblable au son ondulant naturel que vous vous rappelez peut-être des disques vinyles ou des cassettes. Cela crée une sensation chaleureuse et nostalgique que beaucoup trouvent agréable et relaxante.

### Préréglages système

Cliquez sur **Préréglages d’effet** dans l’en-tête de l’effet pour comparer des réglages complets du mécanisme d’entraînement.

- **Warped Record** - Une oscillation profonde et périodique évoquant un disque voilé.
- **Worn Cassette Motor** - Un flutter plus rapide, accompagné de mouvements irréguliers.
- **Seasick Tape** - Une oscillation lente et extrême, indépendante sur les deux canaux stéréo.

### Guide de l'expérience d'écoute
- Expérience de disque vinyle :
  - Recrée l'ondulation douce des platines
  - Ajoute un mouvement organique au son
  - Crée une atmosphère chaleureuse et nostalgique
- Souvenir de cassette :
  - Simule le flutter caractéristique des magnétocassette
  - Ajoute le caractère vintage d'un magnétocassette
  - Parfait pour les ambiances lo-fi et rétro
- Ambiance créative :
  - Crée des effets oniriques et aquatiques
  - Ajoute du mouvement et de la vie aux sons statiques
  - Parfait pour une écoute ambiante et expérimentale

### Paramètres
- **Rate** - À quelle vitesse le son oscille (0,1 à 20 Hz)
  - Plus lent (0.1-2 Hz) : Mouvement semblable à un disque vinyle
  - Moyen (2-6 Hz) : Flutter similaire à celui d'une cassette
  - Plus rapide (6-20 Hz) : Effets créatifs
- **Depth** - Intensité de la modulation du temps de delay, qui fait osciller la hauteur (0 à 40 ms)
  - Subtil (0-6 ms) : Caractère vintage doux
  - Moyen (6-15 ms) : Sensation cassette/vinyle clairement audible
  - Fort (15-40 ms) : Effets spéciaux dramatiques
- **Ch Phase** - Différence de phase entre les canaux stéréo (-180 à 180 degrés)
  - 0° : Les deux canaux oscillent ensemble
  - 90° ou -90° : Crée un effet de rotation tourbillonnant
  - 180° ou -180° : Les canaux oscillent en sens opposé
- **Randomness** - Irrégularité de l'oscillation (0 à 40 ms)
  - Faible : Mouvement plus prévisible et régulier
  - Moyen : Variation vintage naturelle
  - Élevé : Son plus instable, rappelant un équipement usé
- **Randomness Cutoff** - Vitesse d'occurrence des variations aléatoires (0,1 à 20 Hz)
  - Plus bas : Changements plus lents et doux
  - Plus haut : Changements plus rapides et erratiques
- **Randomness Slope** - Contrôle l'intensité du filtrage aléatoire (-12 à 0 dB)
  - -12 dB: Variations aléatoires plus douces et progressives (effet plus subtil)
  - -6 dB: Réponse équilibrée
  - 0 dB: Variations aléatoires plus prononcées et accentuées (effet plus fort)
- **Ch Sync** - Niveau de synchronisation de l'aléatoire entre les canaux (0 à 100%)
  - 0% : Chaque canal a une aléatoire indépendante
  - 50% : Synchronisation partielle entre les canaux
  - 100% : Les deux canaux partagent le même schéma d'aléatoire

### Réglages recommandés pour différents styles

1. Expérience classique du vinyle
   - Rate: 0.3-0.8 Hz (mouvement lent et doux)
   - Depth: 2-6 ms
   - Randomness: 1-4 ms
   - Randomness Cutoff: 0.5-3 Hz
   - Ch Phase: 0°
   - Ch Sync: 100%
   - Parfait pour : Jazz, Classical, Vintage Rock
2. Ambiance cassette rétro
   - Rate: 4-6 Hz (flutter plus rapide)
   - Depth: 1-3 ms
   - Randomness: 1-5 ms
   - Randomness Cutoff: 3-8 Hz
   - Ch Phase: 0-30°
   - Ch Sync: 80-100%
   - Parfait pour : Lo-Fi, Pop, Rock
3. Ambiance onirique
   - Rate: 1-2 Hz
   - Depth: 25-30 ms
   - Randomness: 20-25 ms
   - Ch Phase: 90-180°
   - Ch Sync: 50-70%
   - Parfait pour : Ambient, Electronic, Experimental
4. Amélioration subtile
   - Rate: 1-2 Hz
   - Depth: 2-5 ms
   - Randomness: 1-3 ms
   - Ch Phase: 0°
   - Ch Sync: 100%
   - Parfait pour : Toute musique nécessitant un caractère vintage subtil

### Guide de démarrage rapide

1. Pour un son vintage naturel :
   - Commencez avec un Rate lent (0.5-1 Hz)
   - Ajoutez un Depth léger (2-6 ms)
   - Ajoutez un peu de Randomness (1-4 ms)
   - Utilisez Randomness Cutoff autour de 0.5-3 Hz
   - Maintenez Ch Phase à 0° et Ch Sync à 100%
   - Ajustez selon vos préférences

2. Pour plus de caractère :
   - Augmentez progressivement Depth
   - Ajoutez davantage de Randomness
   - Expérimentez avec différents réglages de Ch Phase
   - Réduisez Ch Sync pour plus de variation stéréo
   - Fiez-vous à votre oreille

Rappelez-vous : Le but est d'ajouter un caractère vintage agréable à votre musique. Commencez subtilement et ajustez jusqu'à trouver le juste équilibre qui améliore votre expérience d'écoute!

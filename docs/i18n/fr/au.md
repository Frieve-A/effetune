---
title: "Plug-ins Audio Unit - EffeTune"
description: "Utilisez les Audio Units sur Mac et les effets ou instruments AUv3 dans la version de développement pour iPhone et iPad."
lang: fr
---

# Plug-ins Audio Unit

Ajoutez un effet Audio Unit pour modifier le son à la lecture, ou jouez d’un instrument Audio Unit à partir d’un fichier MIDI ou d’un clavier. Les deux s’intègrent à la chaîne aux côtés des effets d’EffeTune.

**iPhone et iPad (version de développement).** Installez l’application iOS qui fournit l’effet ou l’instrument AUv3, puis ajoutez-le depuis la liste des Audio Units d’EffeTune. Chaque instance traite un ou deux canaux. Core Audio est le pilote par défaut sur iOS. Les instructions ci-dessous sur le traitement des fichiers selon le pilote concernent macOS.

Sur iPhone et iPad, **Editor** ouvre l’interface du plug-in lorsqu’il en possède une. Avec Core Audio, touchez **Paramètres** pour modifier directement les réglages. Si le plug-in n’a pas d’interface propre, **Editor** affiche ses réglages.

## macOS · Prérequis

- L’application de bureau sur un Mac à puce Apple ou à processeur Intel.
- Choisissez **Core Audio** comme **Pilote** dans **Paramètres > Configuration audio**.
- Un effet ou un instrument Audio Unit compatible avec votre Mac. Installez vos plug-ins à partir de sources fiables.

## Trouver vos plug-ins

Au démarrage, EffeTune recherche les Audio Units enregistrés dans macOS. Après une installation ou une mise à jour, ouvrez **Paramètres > Plug-ins VST 3 / Audio Unit...** et choisissez **Analyser à nouveau**. Si le plug-in figure dans **Plug-ins en échec**, vérifiez sa compatibilité ou mettez-le à jour, puis choisissez **Réessayer**.

## Ajouter un plug-in

Dans la liste des effets, les catégories **Audio Unit: &lt;fabricant&gt;** et **Audio Unit Instruments: &lt;fabricant&gt;** apparaissent entre **Analyzer** et **Basics**. Vous pouvez aussi rechercher un plug-in par son nom. Ajoutez-le à la chaîne comme un effet intégré.

- **Editor** ouvre la fenêtre du plug-in. En l’absence d’interface propre, macOS affiche les commandes dans une fenêtre standard.
- **Program** apparaît si le plug-in propose des préréglages d’usine. Sélectionnez-en un pour charger ses réglages.
- **Import** et **Export** lisent et écrivent des fichiers `.aupreset` (voir plus bas).
- **Retry** n’apparaît que lorsque recharger le plug-in peut aider.
- La ligne du bas indique l’état du plug-in et sa latence en échantillons et en millisecondes, suivie de **active** lorsqu’il traite le son ou de **bypass** lorsqu’il ne le traite pas.

Le bouton ON, le changement d’ordre, le routage et la suppression fonctionnent comme pour les effets propres à EffeTune. Lorsqu’un plug-in annonce une latence, EffeTune retarde d’autant les autres chemins afin que les branches et les bus restent alignés.

### Instruments

Un instrument Audio Unit joue le MIDI de la lecture de fichiers MIDI de Music Player et de l’entrée MIDI en temps réel, comme SoundFont Player. Pour jouer depuis un clavier MIDI, choisissez un **Périphérique d’entrée MIDI** dans **Configuration audio**. Le son entrant passe sans modification, et le son de l’instrument s’y ajoute à cette position. **MIDI Channel** active ou désactive chacun des 16 canaux MIDI (tous activés par défaut). **All** les active ou les désactive tous à la fois. Le volume et la sourdine de Music Player s’appliquent aussi à l’instrument.

### Canaux

Utilisez le bouton de routage pour choisir les canaux traités par le plug-in. Selon ce qu’il prend en charge, un plug-in peut traiter du mono, de la stéréo ou jusqu’à 16 canaux. Les canaux surround suivent l’ordre habituel d’EffeTune, par exemple L, R, C, LFE, Ls, Rs en 5.1.

Si le plug-in n’accepte pas les canaux sélectionnés, le son passe sans modification et le nœud affiche **Ce plug-in ne prend pas en charge les canaux sélectionnés. Choisissez une autre configuration de canaux.** Choisissez une autre configuration avec le bouton de routage, par exemple la stéréo.

## Préréglages, sauvegarde et partage

Les réglages du plug-in, y compris les modifications faites dans son **Editor**, sont enregistrés avec le nœud. Ils sont inclus dans l’enregistrement de la chaîne, les **Préréglages de chaîne d’effets**, les **Préréglages d’effet**, l’annulation et les liens partagés, comme pour les effets propres à EffeTune. Chaque modification faite dans la fenêtre du plug-in, ou chaque choix de **Program**, s’annule en une seule étape. Les **Préréglages d’effet** enregistrés pour un plug-in ne sont proposés que pour ce plug-in. **Réinitialiser les réglages de l’effet**, dans l’en-tête du nœud, rétablit les réglages par défaut du plug-in.

Les fichiers `.aupreset` sont le format de préréglage courant des plug-ins Audio Unit. Utilisez **Import** pour en charger un, par exemple un fichier créé dans une autre application, et **Export** pour enregistrer les réglages actuels et les utiliser ailleurs. Un fichier créé pour un autre plug-in est refusé et les réglages actuels sont conservés. Les préréglages propres à EffeTune et les liens partagés n’ont pas besoin de ces fichiers.

Le destinataire d’un lien partagé doit avoir installé le même Audio Unit sur son Mac. Si les réglages sont trop volumineux pour un lien, partagez un fichier de préréglage de chaîne.

## Traiter des fichiers, analyser et mesurer

Avec **Core Audio**, **Traiter les fichiers audio avec des effets...**, **Pipeline Analyzer** et les mesures de la chaîne dans **Mesure acoustique** font passer le son par les plug-ins Audio Unit, comme pendant la lecture. Si un plug-in cesse de fonctionner pendant ce traitement, le traitement s’arrête et aucun résultat n’est enregistré. En cas d’échec, réessayez après avoir désactivé ou retiré le plug-in.

Avec **Standard**, ces fonctions s’exécutent sans les plug-ins Audio Unit. Le traitement de fichiers demande une confirmation avant de commencer, et les résultats d’analyse et de mesure affichent une remarque.

## Messages d’état

| Message | Signification et marche à suivre |
|---|---|
| Chargement du plug-in... | Le plug-in démarre. Jusqu’à ce qu’il soit prêt, un effet laisse passer le son sans modification et un instrument reste muet. |
| Ce plug-in n’est pas installé sur cet ordinateur. | Installez le même Audio Unit sur le Mac, puis choisissez **Analyser à nouveau**. |
| Impossible de charger ce plug-in. | Le plug-in n’a pas pu démarrer ou a refusé ses réglages enregistrés. Les réglages sont conservés. Choisissez **Retry** ou mettez le plug-in à jour. |
| Ce plug-in ne prend pas en charge les canaux sélectionnés. Choisissez une autre configuration de canaux. | Voir **Canaux** ci-dessus. |
| Le plug-in s’est arrêté de manière inattendue et a été rechargé. | Le plug-in a planté et EffeTune l’a redémarré avec ses derniers réglages. Le message disparaît après quelques secondes. |
| Le plug-in s’est arrêté à plusieurs reprises et a été désactivé. | Le plug-in a planté à répétition. Le son passe sans modification, ou l’instrument reste muet. Choisissez **Retry** pour essayer de nouveau. |

L’application de bureau prend aussi en charge les [plug-ins VST 3](vst3.md).

## Marque déposée

Audio Units est une technologie de plug-ins audio développée par Apple Inc. macOS est une marque d’Apple Inc. déposée aux États-Unis et dans d’autres pays et régions.

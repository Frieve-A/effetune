---
title: "Plug-ins VST 3 - EffeTune"
description: "Utilisez les effets et instruments VST 3 installés dans la chaîne d’effets de l’application de bureau EffeTune avec un pilote audio natif."
lang: fr
---

# Plug-ins VST® 3

L’application de bureau EffeTune peut utiliser les effets et instruments VST 3 installés sur votre ordinateur dans la chaîne d’effets, aux côtés des effets propres à EffeTune. Si un plug-in plante ou ne répond plus, la lecture de la musique et les autres effets continuent de fonctionner.

Sous macOS, consultez [Plug-ins Audio Unit](au.md) pour utiliser les effets et les instruments dans ce format.

## Prérequis

- L’application de bureau sous Windows, macOS ou Linux, y compris la version Microsoft Store. Les plug-ins VST 3 ne sont pas disponibles dans l’application web ni dans l’application Android.
- Un pilote audio natif. Ouvrez **Paramètres > Configuration audio** et choisissez dans **Pilote** une autre option que **Standard**, par exemple **WASAPI**, **ASIO®**, **Core Audio** ou **PulseAudio**. Avec **Standard**, les nœuds VST 3 restent dans la chaîne mais ne traitent pas le son.
- Un plug-in conçu pour votre système d’exploitation et votre processeur. Les plug-ins VST 2 ne sont pas pris en charge.

Un plug-in VST 3 est un programme fourni par son propre développeur. N’installez que des plug-ins provenant de sources de confiance.

## Trouver vos plug-ins

Au démarrage de l’application de bureau, EffeTune recherche les plug-ins en arrière-plan. Il parcourt les dossiers VST 3 standard et les dossiers que vous avez ajoutés :

| Système | Dossiers standard |
|---|---|
| Windows | `C:\Program Files\Common Files\VST3` et `%LOCALAPPDATA%\Programs\Common\VST3` |
| macOS | `/Library/Audio/Plug-Ins/VST3` et `~/Library/Audio/Plug-Ins/VST3` |
| Linux | `~/.vst3`, `/usr/lib/vst3` et `/usr/local/lib/vst3` |

Ouvrez **Paramètres > Plug-ins VST 3...** (sous macOS : **Paramètres > Plug-ins VST 3 / Audio Unit...**) pour gérer la recherche :

- **Dossiers standard** affiche les dossiers ci-dessus.
- Sous **Dossiers ajoutés**, choisissez **Ajouter** pour parcourir un autre dossier, ou **Retirer** pour ne plus le parcourir.
- **Analyser à nouveau** recherche de nouveau les plug-ins ajoutés, modifiés ou supprimés. Pendant l’analyse, **Analyse des plug-ins...** s’affiche. Les analyses suivantes ne lisent que les plug-ins modifiés et sont donc généralement rapides.
- **Plug-ins en échec** liste les plug-ins qui n’ont pas pu être chargés. EffeTune ne réessaie pas tant que le fichier ne change pas ou que vous ne choisissez pas **Réessayer**. Mettez le plug-in à jour ou vérifiez qu’il correspond à votre système, puis choisissez **Réessayer**.

## Ajouter un plug-in

Les plug-ins trouvés apparaissent dans la liste des effets, regroupés selon la classification que chaque plug-in déclare et triés par nom. Les effets se trouvent dans des catégories comme **VST 3: EQ** ou **VST 3: Dynamics**, les instruments dans des catégories comme **VST 3 Instruments: Synth**. Les plug-ins sans classification déclarée sont dans **Other**. Ces catégories apparaissent après Spatial et avant Others, d’abord les effets, puis les instruments ; une catégorie sans plug-in n’est pas affichée. La recherche d’effets les trouve par leur nom. Ajoutez-en un à la chaîne comme n’importe quel autre effet ; le nœud porte le nom du plug-in.

Ouvrez le nœud pour afficher ses commandes :

- **Editor** ouvre la fenêtre propre au plug-in. Réglez le plug-in à cet endroit ; EffeTune n’affiche pas de liste de paramètres séparée. **Editor** devient disponible une fois le plug-in chargé. Sous Linux, les fenêtres des plug-ins nécessitent un affichage X11 (XWayland dans une session Wayland) ; sans lui, **Editor** reste indisponible.
- **Program** apparaît lorsque le plug-in propose sa propre liste de programmes. Choisissez-en un pour changer le son du plug-in.
- **Import** et **Export** lisent et écrivent des fichiers `.vstpreset` (voir plus bas).
- **Retry** n’apparaît que lorsque recharger le plug-in peut aider.
- La ligne du bas indique l’état du plug-in et sa latence en échantillons et en millisecondes, suivie de **active** lorsqu’il traite le son ou de **bypass** lorsqu’il ne le traite pas.

Le bouton ON, le changement d’ordre, le routage et la suppression fonctionnent comme pour les effets propres à EffeTune. Lorsqu’un plug-in annonce une latence, EffeTune retarde d’autant les autres chemins afin que les branches et les bus restent alignés.

### Instruments

Un instrument VST 3 joue le MIDI de la lecture de fichiers MIDI de Music Player et de l’entrée MIDI en temps réel, comme SoundFont Player. Pour jouer depuis un clavier MIDI, choisissez un **Périphérique d’entrée MIDI** dans **Configuration audio**. Le son entrant passe sans modification, et le son de l’instrument s’y ajoute à cette position. **Canal MIDI** active ou désactive chacun des 16 canaux MIDI (tous activés par défaut) ; **All** les active ou les désactive tous à la fois. Le volume et la sourdine de Music Player s’appliquent aussi à l’instrument.

### Canaux

Utilisez le bouton de routage pour choisir les canaux traités par le plug-in. Selon ce qu’il prend en charge, un plug-in peut traiter du mono, de la stéréo ou jusqu’à 16 canaux. Les canaux surround suivent l’ordre habituel d’EffeTune, par exemple L, R, C, LFE, Ls, Rs en 5.1.

Si le plug-in n’accepte pas les canaux sélectionnés, le son passe sans modification et le nœud affiche **Ce plug-in ne prend pas en charge les canaux sélectionnés. Choisissez une autre configuration de canaux.** Choisissez une autre configuration avec le bouton de routage, par exemple la stéréo.

## Préréglages, sauvegarde et partage

Les réglages du plug-in, y compris les modifications faites dans son **Editor**, sont enregistrés avec le nœud. Ils sont inclus dans l’enregistrement de la chaîne, les **Préréglages de chaîne d’effets**, les **Préréglages d’effet**, l’annulation et les liens partagés, comme pour les effets propres à EffeTune. Chaque modification faite dans la fenêtre du plug-in, ou chaque choix de **Program**, s’annule en une seule étape. Les **Préréglages d’effet** enregistrés pour un plug-in ne sont proposés que pour ce plug-in. **Réinitialiser les réglages de l’effet**, dans l’en-tête du nœud, rétablit les réglages par défaut du plug-in.

Les fichiers `.vstpreset` sont le format de préréglage courant des plug-ins VST 3. Utilisez **Import** pour en charger un, par exemple un fichier créé dans une autre application, et **Export** pour enregistrer les réglages actuels et les utiliser ailleurs. Un fichier créé pour un autre plug-in est refusé et les réglages actuels sont conservés. Les préréglages propres à EffeTune et les liens partagés n’ont pas besoin de ces fichiers.

Un lien partagé contient les réglages du plug-in, mais pas le plug-in lui-même : le plug-in doit donc aussi être installé sur l’ordinateur qui reçoit le lien. Un plug-in dont les réglages sont très volumineux ne peut pas être partagé par lien.

## Traiter des fichiers, analyser et mesurer

Avec un pilote audio natif, **Traiter les fichiers audio avec des effets...**, **Pipeline Analyzer** et les mesures de la chaîne dans **Mesure acoustique** font passer le son par les plug-ins VST 3, comme pendant la lecture. Si un plug-in cesse de fonctionner pendant ce traitement, le traitement s’arrête et aucun résultat n’est enregistré.

Avec **Standard**, ces fonctions s’exécutent sans les plug-ins VST 3. Le traitement de fichiers demande une confirmation avant de commencer, et les résultats d’analyse et de mesure affichent une remarque.

## Messages d’état

| Message | Signification et marche à suivre |
|---|---|
| Les plug-ins VST 3 ne fonctionnent qu’avec un pilote audio natif. | Le pilote **Standard** est sélectionné. Choisissez un pilote natif dans **Configuration audio**. Les réglages du nœud sont conservés. |
| Les plug-ins VST 3 ne sont disponibles que dans l’application de bureau. | La chaîne provient de l’application de bureau, par exemple via un lien partagé. Les réglages du nœud sont conservés et fonctionnent de nouveau dans l’application de bureau. |
| Ce plug-in n’est pas installé sur cet ordinateur. | Le plug-in est introuvable. Installez-le ou ajoutez son dossier dans **Paramètres > Plug-ins VST 3...** (sous macOS : **Paramètres > Plug-ins VST 3 / Audio Unit...**). Dès qu’**Analyser à nouveau** le trouve, le nœud se charge automatiquement. |
| Chargement du plug-in... | Le plug-in démarre. Jusqu’à ce qu’il soit prêt, un effet laisse passer le son sans modification et un instrument reste muet. |
| Impossible de charger ce plug-in. | Le plug-in n’a pas pu démarrer ou a refusé ses réglages enregistrés. Les réglages sont conservés. Choisissez **Retry** ou mettez le plug-in à jour. |
| Ce plug-in ne prend pas en charge les canaux sélectionnés. Choisissez une autre configuration de canaux. | Voir **Canaux** ci-dessus. |
| Le plug-in s’est arrêté de manière inattendue et a été rechargé. | Le plug-in a planté et EffeTune l’a redémarré avec ses derniers réglages. Le message disparaît après quelques secondes. |
| Le plug-in s’est arrêté à plusieurs reprises et a été désactivé. | Le plug-in a planté à répétition. Le son passe sans modification, ou l’instrument reste muet. Choisissez **Retry** pour essayer de nouveau. |
| Les plug-ins VST 3 sont ignorés lors du traitement de fichiers avec ce pilote audio. | S’affiche avant le traitement de fichiers avec **Standard**. Continuez pour traiter sans les plug-ins, ou annulez et choisissez un pilote natif. |
| Les plug-ins VST 3 ne sont pas inclus avec ce pilote audio. | L’analyse ou la mesure a été effectuée sans les plug-ins, car **Standard** est sélectionné. |
| Certains plug-ins VST 3 n’ont pas pu être utilisés et ont été ignorés. | Un plug-in était absent ou n’acceptait pas les canaux ; il a donc été laissé de côté dans le résultat. |
| Le traitement s’est arrêté, car un plug-in VST 3 n’a pas fonctionné. Aucun résultat n’a été enregistré. | Un plug-in a échoué pendant le traitement de fichiers, l’analyse ou la mesure. Réessayez, ou désactivez ou supprimez le plug-in. |
| Impossible de charger ce fichier de préréglage. | Le fichier `.vstpreset` est endommagé ou a été créé pour un autre plug-in. Les réglages actuels sont conservés. |
| Impossible d’enregistrer ce fichier de préréglage. | Le fichier n’a pas pu être écrit. Choisissez un autre emplacement et réessayez. |
| Les réglages d’un plug-in VST 3 sont trop volumineux pour être partagés sous forme d’URL. | Enregistrez un préréglage de chaîne d’effets et partagez plutôt ce fichier. |

## Version Microsoft Store

La version Microsoft Store trouve et exécute les plug-ins dans les mêmes dossiers. Windows conserve à part les réglages et les activations de licence que les plug-ins enregistrent depuis cette version : ils peuvent donc ne pas être partagés avec le même plug-in dans d’autres applications, et ils sont supprimés lors de la désinstallation d’EffeTune. Si un plug-in vous demande de l’activer de nouveau dans EffeTune, suivez les instructions du plug-in.

## Marque déposée

VST is a registered trademark of Steinberg Media Technologies GmbH. ASIO is a registered trademark of Steinberg Media Technologies GmbH.

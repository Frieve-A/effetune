---
title: "Réglage acoustique de la pièce - EffeTune"
description: "Comparez les positions des enceintes, des sièges et des traitements acoustiques, puis reportez le plan dans votre pièce."
lang: fr
---

# Réglage acoustique de la pièce

Ouvrez **Réglage acoustique de la pièce** dans les paramètres pour essayer un aménagement avant de déplacer les meubles. Si les graves manquent au fauteuil d’écoute, comparez par exemple un déplacement du canapé à celui des deux enceintes. Un mètre suffit pour commencer.

Modifiez la disposition pour atténuer les creux profonds dans le grave, puis réduisez les bosses restantes avec Room EQ. [Room EQ](plugins/eq.md#room-eq)

## Dessiner la pièce

Si une pièce est enregistrée, elle s’ouvre automatiquement. Appuyez sur Échap dans l’assistant pour quitter sans ajouter de pièce.

Donnez un nom à la nouvelle pièce pour la retrouver ensuite dans le menu **Projet**. Si ce nom est déjà utilisé, EffeTune y ajoute un numéro.

Si la pièce est en L ou de forme irrégulière, imaginez le plus grand rectangle qui tienne entre les murs et englobe les enceintes. Saisissez sa largeur, sa profondeur et la hauteur sous plafond. Ajoutez ensuite le reste avec « **Ajouter un volume** » dans l’onglet **Pièce**.

Choisissez les centimètres ou les pouces, puis saisissez les dimensions intérieures de la zone d’écoute. Le mur des enceintes se trouve en haut du plan. Pour un plafond en pente, repérez sur le croquis où mesurer les hauteurs basse et haute. Le plan indique le faîtage ou l’arête haute et le sens de la pente quand vous modifiez la forme ou l’orientation. Choisissez l’usage de la pièce et le type de logement. Vous pouvez ensuite affiner la construction et les matériaux dans **Pièce**. Si la pièce donne sur un espace sans cloison, renseignez sa largeur et sa profondeur pour l’inclure dans le plan en L.

Avant de terminer, vous pouvez indiquer les distances aux murs d’une enceinte et du siège principal. Décochez **Conserver la symétrie des enceintes** pour saisir séparément les distances de chaque enceinte aux murs. Choisissez **Utiliser les positions initiales** pour passer cette étape.

Dans l’onglet **Pièce**, choisissez **Vue en plan** pour modifier le contour de la pièce, les portes et les fenêtres. Faites glisser un mur pour le déplacer parallèlement à sa position initiale. Pour ajouter un sommet, double-cliquez sur le mur ou appuyez longuement dessus et choisissez **Ajouter un sommet**. Vous pouvez aussi sélectionner le mur, puis choisir **Ajouter un sommet** dans le menu **⋯**, ou **Insérer un sommet** dans l’inspecteur. Les meubles apparaissent en filigrane comme repères. Pour les déplacer, passez à **Placement des objets**. Les noms des murs suivent l’orientation du siège principal vers les enceintes.

Le **Plan de plafond** montre les différents pans et le sens de leur pente. Sélectionnez un pan pour régler sa hauteur et sa pente. Sur un pan incliné, faites glisser la ligne de référence pour la déplacer, ou l’une de ses extrémités pour la faire pivoter. En coupe, en élévation ou en 3D, sélectionnez une surface visible pour en vérifier la hauteur. Sur le plan de plafond ou en élévation, montez ou descendez le faîtage pour ajuster les deux pans qui s’y rejoignent.

Ajoutez un volume d’air pour une niche ou un plafond surélevé, un volume plein pour une poutre, un poteau ou une estrade. Précisez les matériaux, les dimensions et la position des portes, fenêtres et ouvertures, ainsi que la quantité de petits meubles. Ces réglages influent sur les réflexions et la durée de réverbération. La commande **Repartir d’un modèle…** remplace la géométrie de la pièce. Vous pouvez annuler cette opération.

## Relever les positions et préparer une variante

Sélectionnez **État actuel**, puis ouvrez **Placement des objets** pour placer la paire stéréo, les caissons de graves, les sièges, les meubles et les traitements existants. Réglez la hauteur des oreilles, l’orientation et l’inclinaison des enceintes, ainsi que la fréquence de raccordement au caisson. Fixez les panneaux aux murs ou au plafond, les tapis au sol et les pièges à basses dans les angles. Choisissez le support, la position le long de la surface ou de l’arête, les dimensions, la rotation et la lame d’air. Un élément fixé suit son support. Vérifiez sa position si vous supprimez la surface.

Sélectionnez un caisson de graves pour régler son **Alignement temporel**, son **Gain (dB)** et sa **Polarité**. Le mode **Automatique** aligne l’arrivée du son sur celle des enceintes principales à la place d’écoute principale. Passez en mode **Manuel** pour saisir le **Retard (ms)** réglé sur votre appareil. Au-dessus de 0 dB, le gain augmente le niveau du caisson. Choisissez **Inversée** si sa polarité est inversée. Ces réglages s’appliquent aux prévisions des deux configurations. Réglez votre appareil séparément.

Si vous orientez les enceintes vers le siège principal, elles suivent le siège quand vous le déplacez. Utilisez **Écart d’orientation** pour affiner leur pincement. Réglez **Rayonnement de l’enceinte** en fonction des enceintes. Choisissez **Enceinte en coffret** pour un coffret classique, **Omnidirectionnel** si l’enceinte rayonne dans toutes les directions, ou **Dipôle** si elle rayonne en opposition de phase vers l’avant et vers l’arrière.

Passez à **Projet d’aménagement** avant de déplacer ou d’ajouter des objets à titre d’essai. Géométrie, dimensions et matériaux sont communs aux deux configurations. Le travail est enregistré automatiquement sur cet appareil. Choisissez **Dupliquer** dans **Actions du projet** pour créer une copie. Ce menu permet aussi d’exporter ou d’importer une pièce.

Le sélecteur **État actuel** / **Projet d’aménagement** indique la configuration en cours d’édition. Le changement d’onglet conserve cette sélection. Désactivez un objet dans la liste pour le retirer de la configuration sans perdre ses réglages. Les enceintes et le siège principal doivent rester actifs. Vous pouvez déplacer et orienter chaque enceinte séparément, même en biais par rapport au mur. Sélectionnez les deux et faites-les glisser ensemble pour conserver leur écartement.

En 2D, choisissez dans **Grille d’accrochage** un espacement, une fraction de module ou **Personnalisée**. Des points matérialisent la grille. Maintenez Alt pour déplacer librement les objets.

| Opération | Commande |
|---|---|
| Sélectionner | Cliquez ou touchez pour sélectionner. Pour ajouter ou retirer un objet de la sélection, cliquez en maintenant Maj ou activez **Sélection multiple** et touchez-le sur le plan ou dans la liste. Avec la souris, tracez un cadre de sélection depuis une zone vide. En 2D, vous pouvez aussi tracer ce cadre d’un doigt lorsque **Sélection multiple** est activée. Touchez une zone vide pour désélectionner. Si des objets se superposent, cliquez en maintenant Ctrl/Cmd pour passer de l’un à l’autre ou choisissez-en un dans la liste. |
| Déplacer ou redimensionner | Faites glisser l’objet ou ses poignées à la souris ou d’un doigt. Pour déplacer un groupe, faites glisser un objet déjà sélectionné. Maj conserve les proportions, Ctrl/Cmd fixe le centre et Alt suspend le magnétisme. Si la grille est désactivée, faites glisser un objet avec Alt pour le dupliquer lorsque c’est possible. Sur un écran tactile, choisissez **Dupliquer** dans le menu d’édition, puis faites glisser la copie. Les flèches déplacent d’un pas de grille, ou de 1 cm sans grille. Maj multiplie le pas par dix. |
| Orienter ou saisir des mesures | Faites glisser la poignée de rotation à la souris ou d’un doigt. Avec Maj, la rotation se fait par pas de 15°. Utilisez l’inspecteur pour saisir précisément les positions, dimensions, angles et distances aux murs. |
| Choisir une vue | Le plan montre les positions horizontales et les élévations montrent les hauteurs. Déplacez ou tournez la ligne de coupe sur le plan pour voir une section. En 3D, faites glisser avec le bouton droit pour faire pivoter la vue. Sur un écran tactile, faites glisser un doigt depuis une zone vide ou activez **Faire pivoter la vue** (↻) pour commencer le geste n’importe où. Choisissez **Depuis le siège** pour regarder depuis le siège principal, ou **Rétablir la vue** pour revenir à la vue standard sélectionnée. |
| Parcourir le plan | En 2D, utilisez la molette pour déplacer la vue et Ctrl/Cmd-molette pour zoomer autour du pointeur. Vous pouvez aussi choisir **Déplacer la vue** et faire glisser le plan. En 3D, faites glisser avec le bouton central ou Espace pour déplacer la vue et utilisez la molette pour zoomer. Sur un écran tactile, faites glisser un doigt depuis une zone vide en 2D lorsque **Sélection multiple** est désactivée, ou deux doigts dans n’importe quelle vue. Pincez ou écartez deux doigts, ou utilisez **+** et **−**, pour régler le zoom. Choisissez **Ajuster à la vue** pour voir le plan entier. Les raccourcis clavier sont +, − et 0. |
| Ouvrir le menu d’édition | Faites un clic droit ou appuyez longuement sur un objet ou un élément de la pièce. Dans la barre d’outils, utilisez **⋯** pour ouvrir le menu de la sélection actuelle. |
| Copier, supprimer ou annuler | Dans **Placement des objets**, utilisez le menu d’édition pour copier, couper, coller, dupliquer ou tout sélectionner. Les raccourcis correspondants sont Ctrl/Cmd+C, X, V, D et A. Vous pouvez coller les objets copiés après avoir ouvert un autre projet. Pour supprimer un objet ou un élément de la pièce que vous pouvez retirer, utilisez le menu d’édition ou la touche Suppr. Utilisez **Annuler la modification** et **Rétablir** dans la barre d’outils ou les raccourcis Ctrl/Cmd+Z et Ctrl/Cmd+Y. |

## Lire les résultats

Sélectionnez un objet mobile. Les couleurs de la carte indiquent l’écart de score par rapport à sa position actuelle. La légende précise dans quel sens le score s’améliore. Le contour en pointillé délimite la zone de déplacement et la ★ indique le meilleur emplacement dans cette zone. Les cases estompées sont en dehors de la zone. Les cases sans couleur ne respectent pas les règles de placement. La légende en indique la cause la plus fréquente si elle est connue. Pour une paire symétrique, la carte évalue les déplacements en miroir. Un canapé est évalué avec ses places assises. Dans la barre d’outils de la vue, le réglage **Fin** de **Maillage** donne davantage de détails mais prolonge le calcul. Les meubles pleins conservent un maillage plus grossier. Une élévation permet de comparer les hauteurs.

La vue **Premières réflexions** indique la surface, le retard et le niveau. La vue **Carte des places** compare les graves au siège principal. Sélectionnez un mode dans **Décroissance du grave** pour repérer ses maxima de pression et lire son niveau relatif au siège principal. Si la prévision indique l’orientation d’une résonance persistante, sélectionnez cette explication pour ouvrir la carte de pression.

Dans **Réponse**, choisissez une source et un siège pour repérer les fréquences auxquelles les graves présentent un creux. Comparez les positions d’écoute dans **Places**. Dans **Réflexions**, vous voyez de quelle surface provient chaque réflexion et le temps qu’elle met à arriver. Consultez **Réverbération** pour comparer les durées de décroissance selon la bande de fréquences et **Décroissance du grave** pour repérer les notes graves qui persistent.

Dans le graphique de prévision, choisissez une mesure enregistrée avec **Superposer une mesure**. Les graphiques de réponse utilisent l’axe en dB de droite pour afficher la courbe enregistrée et comparer sa forme. Les réflexions et les décroissances nécessitent une réponse impulsionnelle enregistrée. Si plusieurs points sont disponibles, choisissez un **Point de mesure**. Dans ces graphiques, les deux axes ont la même échelle. La prévision des réflexions prend le son direct comme référence. La courbe mesurée indique l’énergie par fenêtres d’environ 0,1 ms par rapport au pic de référence, qui correspond généralement au son direct. La réverbération est estimée par octave et la décroissance des graves par tiers d’octave. Quand le signal est insuffisant pour estimer une durée, aucun point ne s’affiche.

### Hypothèses et limites des prévisions

Dans le grave, le calcul tient compte de la façon dont les ondes se combinent selon la géométrie de la pièce. Autour de la fréquence de transition, il laisse progressivement place à une estimation fondée sur les trajets des réflexions et sur un modèle statistique de la réverbération. Cette estimation lisse les bosses et les creux les plus fins. La courbe de **Réponse** peut donc sembler plate, par exemple au-delà de 200 Hz. En affichage pleine bande, la zone verticale ombrée matérialise la transition. La bande qui suit chaque courbe indique comment la prévision varie quand les dimensions, les positions et l’amortissement changent légèrement dans le modèle.

- Le **Creux le plus profond dans le grave** est le point le plus bas de la réponse au siège principal par rapport aux fréquences voisines. Plus la valeur est proche de 0 dB, moins le creux est marqué.
- L’**Écart entre les places** indique à quel point le grave varie d’une place à l’autre. Plus l’écart est faible, plus le grave est homogène aux différentes positions d’écoute.
- L’indicateur **Réflexions précoces par rapport au son direct** compare le niveau cumulé des premières réflexions reçues au siège principal dans les 20 ms qui suivent le son direct au niveau de ce dernier. Une valeur négative indique que les réflexions sont moins fortes que le son direct. Plus la valeur est basse, plus les réflexions sont faibles.
- Le **Temps de réverbération** estime la durée nécessaire à une baisse du niveau sonore de 60 dB. Dans un salon, la cible va de 0,30 à 0,60 s. Dans une pièce dédiée à l’écoute, elle dépend aussi de la taille de la pièce.
- L’**Écart gauche-droite** compare la distance et l’angle de chaque enceinte par rapport au siège principal. Un écart plus faible indique un aménagement plus symétrique.
- La **Largeur de la zone d’écoute optimale** estime la zone autour du siège principal dans laquelle le centre de l’image stéréo reste presque au même endroit lorsque vous bougez la tête de gauche à droite. Une zone plus large laisse plus de liberté de mouvement. Réduire l’angle entre les enceintes vu du siège principal peut élargir cette zone. Pour calculer le score, la largeur prise en compte est plafonnée à celle d’une disposition à 60° à la même distance. À courte distance, même une disposition à 60° reste en deçà du score maximal. S’éloigner des enceintes peut élargir la zone.
- Le **Score global** pondère chaque prévision selon l’importance que vous lui donnez dans **Optimiser**. Comparez les scores dans une même pièce avec les mêmes réglages d’importance. Les scores des **Modifications effectuées** reflètent les réglages en vigueur au moment de leur enregistrement. Vérifiez les changements importants par une mesure dans la pièce réelle.

## Appliquer le plan

Dans **Optimiser**, choisissez un préréglage dans **Objectif** pour définir d’un coup l’importance des six indicateurs. Ajustez chacun de 0 à 100 à l’aide de son curseur. Plus la valeur est élevée, plus l’indicateur pèse dans le score global. Après avoir modifié ces réglages, relancez la recherche de variantes.

Définissez les déplacements possibles. Bloquez les objets immobiles. Un déplacement limité restreint la recherche aux environs de la position actuelle, un déplacement libre l’étend à la pièce. Autorisez les changements de hauteur avec des limites réalistes. Réservez les passages en les délimitant. **Conserver la symétrie des enceintes** s’applique à la carte de placement et aux recommandations. Les réglages manuels restent indépendants.

Choisissez **Créer un aménagement recommandé** pour appliquer la meilleure proposition et passer au **Projet d’aménagement**. Pour comparer les options, choisissez **Rechercher des variantes** dans **Optimiser**, puis prévisualisez un résultat avant de l’appliquer. Si vous autorisez les ajouts, le programme peut suggérer un traitement lorsque la réverbération prévue dépasse la cible. Le traitement peut être la seule proposition. Choisissez **Déplacer les objets existants** pour travailler avec les objets déjà présents. S’il manque encore de l’absorption, l’application indique le nombre approximatif de panneaux à ajouter. Cette estimation tient compte des dimensions et de l’absorption du panneau proposé. Si aucun panneau n’est proposé, elle se base sur le panneau par défaut.

Vérifiez ce que chaque option déplace et lisez la courte description du principal problème prévu. Un gain qui se maintient malgré les variations testées a plus de chances de se retrouver dans la pièce. Les traitements proposés indiquent leurs dimensions et leur emplacement. Choisissez **Appliquer jusqu’à cette étape** sur un traitement pour appliquer aussi ceux qui le précèdent.

Utilisez **Afficher sur le plan** dans une étape de **Projet d’aménagement** pour repérer les objets concernés et leur destination. Suivez les distances, angles et indications de montage. Chaque prévision intègre les changements jusqu’à cette étape et la dernière correspond au projet. La fiche indique l’évolution du score et les résultats qui se dégradent. Le graphique montre le gain apporté par l’étape suivante. Choisissez **Terminer et mettre à jour l’état actuel** pour mettre à jour l’**État actuel**. Si la position réelle diffère de celle prévue, utilisez **Saisir la position réelle** avant de valider. Choisissez **Annuler cette étape** pour la retirer du projet. La rubrique **Modifications effectuées** conserve les dates, les résumés et les scores.

Dans **Actions du projet**, choisissez **Exporter la feuille de travail** pour obtenir un PNG avec le plan, les numéros d’étape, les distances et les objets à ajouter. Utilisez **Copier l’image du plan** pour copier le plan seul.

## Vérifier par une mesure

Après les étapes du **Projet d’aménagement**, utilisez **Vérifier par une mesure** pour attribuer un résultat au siège et à la source correspondants et comparer les courbes. Placez le microphone selon les distances aux murs et la hauteur d’oreille indiquées. Pour refaire une mesure, choisissez **Ouvrir Mesure acoustique** depuis les mêmes commandes. Enregistrez le résultat, puis choisissez **Revenir au Réglage acoustique de la pièce**. Le même projet s’ouvre avec la nouvelle mesure sélectionnée pour l’attribution.

Si la mesure contient une réponse impulsionnelle, utilisez **Calibrer les matériaux** pour ajuster l’absorption estimée. Le tableau affiche les colonnes **Avant étalonnage**, **Mesure** et **Après étalonnage** pour chaque bande. [Mesure acoustique](measurement.md)

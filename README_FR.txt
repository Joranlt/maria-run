MARIA RUN — VERSION DE DÉPART
=============================

Cette version est une application web installable (PWA), pensée pour iPhone.
Elle permet de :
- créer et enregistrer des programmes de fractionné ;
- configurer échauffement, effort, récupération, répétitions et retour au calme ;
- lancer un chronomètre avec annonces vocales et bips lorsque la page reste active ;
- enregistrer une distance GPS et une allure estimée pendant que la page fonctionne ;
- consulter un historique local des séances.

IMPORTANT — LIMITES DE CETTE VERSION
------------------------------------
Ceci est une première version web installable, pas encore une application iOS native.
Sur iPhone, iOS peut suspendre une PWA lorsqu'elle passe en arrière-plan ou lorsque
l'écran est verrouillé. Les sons, annonces vocales et le GPS ne sont donc PAS garantis
en écran verrouillé. Pour garantir cela, il faudra ensuite porter le chronomètre et
le suivi GPS en Swift natif (AVAudioSession + CoreLocation en arrière-plan).

INSTALLATION SUR IPHONE
-----------------------
1. Héberger le contenu de ce dossier sur une adresse HTTPS (par exemple GitHub Pages).
2. Sur l'iPhone de Maria, ouvrir l'adresse dans Safari.
3. Appuyer sur Partager, puis "Sur l'écran d'accueil".
4. Confirmer "Ajouter". L'icône Maria Run apparaît sur son écran d'accueil.

Les données sont stockées dans le navigateur de cet iPhone. Elles ne sont pas synchronisées
avec un autre appareil. Ne pas effacer les données du site si l'on souhaite conserver
l'historique.

POUR LE DÉVELOPPEMENT NATIF ULTÉRIEUR
------------------------------------
La compilation et la signature d'une app iOS native nécessitent macOS/Xcode, en local
ou via un service de compilation macOS. Pour installer une app native sur l'iPhone d'une
autre personne hors App Store, il faudra choisir une méthode de distribution Apple
et vérifier les exigences de compte, d'appareils et de certificats en vigueur.

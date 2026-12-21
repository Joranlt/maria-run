MARIA RUN — APPLICATION MOBILE
==============================

Maria Run est une application mobile Expo/React Native destinée au suivi des séances
de fractionné et de course.

FONCTIONNALITÉS
---------------
- Création et sauvegarde de programmes personnalisés : échauffement, effort,
  récupération, répétitions et retour au calme.
- Chronomètre de séance avec pause, reprise et navigation entre les phases.
- Annonces audio et notifications locales avec sons personnalisés.
- Suivi GPS de la distance et de l'allure, y compris lorsque l'écran est verrouillé
  après autorisation de localisation en arrière-plan.
- Activité en direct iOS pendant une séance, sur les appareils compatibles.
- Historique local des séances et statistiques détaillées par phase.

DONNÉES ET AUTORISATIONS
------------------------
Les programmes et l'historique agrégé sont stockés localement sur l'appareil.
Les coordonnées GPS brutes sont conservées temporairement pendant une séance puis
supprimées après l'enregistrement de ses statistiques. Si l'application est interrompue
avant la fin, ces données temporaires sont supprimées au démarrage de la séance suivante.
Le GPS est utilisé pendant une séance active ; l'autorisation de localisation en arrière-
plan permet de poursuivre le suivi lorsque l'écran est verrouillé. Les notifications
servent aux rappels de transition et de fin de séance. Le refus de ces autorisations ne
doit pas empêcher l'utilisation du chronomètre et des programmes.

Avant publication, renseigner une politique de confidentialité accessible depuis
l'application et dans les métadonnées App Store Connect, décrivant notamment les
données GPS, leur finalité, leur conservation et les modalités de suppression.

DÉVELOPPEMENT
-------------
- Installer les dépendances : `npm ci`
- Vérifier TypeScript : `npm run typecheck`
- Démarrer Expo : `npm start`
- Générer une version iOS de production : `eas build --platform ios --profile production`

Les fonctions natives (GPS en arrière-plan, audio, notifications et Live Activities)
doivent être vérifiées sur un iPhone avec une build de développement ou TestFlight.
Expo Go ne suffit pas pour valider l'ensemble des modules natifs.

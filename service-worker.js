// ═══════════════════════════════════════════════════════════════════════════
// service-worker.js — rend l'appli installable et utilisable hors ligne (PWA).
//
// Contexte (22/11) : avant l'intégration bibliothèque/capture, le coach ne dépendait que de
// localStorage et fonctionnait sans serveur, même ouvert en file://. L'intégration a ajouté
// IndexedDB (grilles_db.js), dont le support est peu fiable sous Safari/iOS en file:// — d'où
// le besoin d'un serveur pour tester. Ce fichier résout le problème différemment : une fois
// l'appli ouverte UNE FOIS avec une connexion (et idéalement "Ajoutée à l'écran d'accueil"),
// ce service worker garde une copie de tous les fichiers nécessaires et les sert même hors
// ligne, serveur coupé — IndexedDB continue de fonctionner normalement (il n'a jamais eu besoin
// de ce fichier, c'est bien le chargement INITIAL des pages/scripts qui posait souci).
//
// Doit être servi depuis la RACINE du dossier (même niveau que coach.html) : la portée
// (scope) d'un service worker ne peut jamais dépasser le dossier où il est lui-même servi.
// ═══════════════════════════════════════════════════════════════════════════
'use strict';

// Incrémenter ce numéro à CHAQUE livraison qui change un des fichiers ci-dessous — c'est ce
// qui force le service worker à retélécharger une copie fraîche au lieu de servir l'ancienne
// indéfiniment. Oublier de l'incrémenter = l'iPad continue de voir l'ancienne version même
// après une mise à jour des fichiers sur le serveur.
const CACHE_VERSION = 'v20';
const CACHE_NAME = 'sudoku-coach-' + CACHE_VERSION;

// Fix v2 (22/11) : liste exhaustive de l'app shell. Toute nouvelle page/ressource ajoutée au
// projet doit être ajoutée ICI pour être disponible hors ligne.
const FILES_TO_CACHE = [
  './coach.html',
  './capture.html',
  './bibliotheque.html',
  './grilles_db.js',
  './ocr_engine.js',
  './templates.js',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
];

// ─ Installation : précharge tous les fichiers de l'app shell. skipWaiting() fait passer le
// nouveau service worker en activité dès que possible (sans attendre la fermeture de tous les
// onglets), pour qu'une mise à jour prenne effet au rechargement suivant plutôt que de rester
// bloquée indéfiniment derrière un onglet resté ouvert.
//
// Fix v3 (22/11, retour Roland — la vraie cause de "response served by service worker has
// redirection") : cache.addAll() enregistre les réponses TELLES QUELLES, drapeau `redirected`
// compris — le nettoyage dans le gestionnaire 'fetch' ci-dessous ne s'applique qu'aux requêtes
// faites APRÈS l'installation, jamais à ce que addAll() a déjà mis en cache. Si UNE SEULE des
// requêtes de préchargement passe par une redirection (le tunnel localhost.run, notamment, peut
// en introduire), sa copie "sale" reste en cache et est servie à CHAQUE navigation suivante —
// avant même d'atteindre le gestionnaire 'fetch'. On ne peut donc plus utiliser addAll() : on
// récupère chaque fichier un par un, on le nettoie (nettoyerRedirection, définie plus bas),
// puis on stocke uniquement la copie propre.
//
// Fix v8 (22/11, retour Roland — "Can't find variable: ajouterGrille") : le nettoyage ne
// s'applique maintenant QU'AUX PAGES HTML (.html) — voir estNavigable() plus bas. Appliquer
// reponse.blob()+new Response(...) à un fichier .js reconstruit une réponse qui, dans certains
// cas (notamment après une redirection), ne conserve pas correctement son type MIME
// JavaScript : le script "charge" sans erreur réseau visible, mais le navigateur ne l'exécute
// pas — ses fonctions (ajouterGrille, etc.) ne sont alors jamais définies. La restriction de
// Safari sur les réponses redirigées ne concerne QUE les requêtes de navigation (ouverture
// d'une page) ; un script/JSON/image n'y est pas soumis — donc pas besoin (et pas prudent) de
// le nettoyer. ─
// Fix v18 (23/11, publication GitHub Pages) : cache:'reload' contourne le cache HTTP du navigateur
// pour ces requêtes de préchargement. GitHub Pages envoie Cache-Control: max-age=600 — sans
// cela, une nouvelle version installée dans les 10 minutes suivant une publication pourrait
// précacher l'ANCIENNE copie des fichiers (et la figer jusqu'à la version suivante).
function estNavigable(url){ return url.endsWith('.html') || url==='./' ; }
self.addEventListener('install', (evt) => {
  evt.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.all(FILES_TO_CACHE.map((url) =>
        fetch(new Request(url, { cache: 'reload' })).then((reponse) => estNavigable(url) ? nettoyerRedirection(reponse) : reponse).then((propre) => cache.put(url, propre))
      ))
    ).then(() => self.skipWaiting())
  );
});

// ─ Activation : supprime tous les caches d'une version précédente (CACHE_VERSION différent) —
// évite d'accumuler indéfiniment de vieilles copies. claim() prend le contrôle des pages déjà
// ouvertes sans attendre un rechargement. ─
self.addEventListener('activate', (evt) => {
  evt.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

// Fix v2 (voir plus haut pour le détail) : nettoie une Response de son drapeau `redirected` —
// nécessaire aussi bien à l'installation (ci-dessus) qu'au cache-miss ci-dessous.
function nettoyerRedirection(reponse){
  if(!reponse||!reponse.redirected)return Promise.resolve(reponse);
  return reponse.blob().then((corps)=>new Response(corps,{
    status:reponse.status,statusText:reponse.statusText,headers:reponse.headers
  }));
}
// ─ Stratégie (Fix v4, 22/11, retour Roland — "no tunnel" affiché au lancement) : CACHE
// D'ABORD, SANS JAMAIS ÉCRASER UNE ENTRÉE DÉJÀ EN CACHE EN ARRIÈRE-PLAN.
//
// L'ancienne version (stale-while-revalidate) relançait une requête réseau à CHAQUE ouverture,
// même pour un fichier déjà en cache, afin de le "rafraîchir" silencieusement. Problème
// découvert en pratique : une fois le tunnel de test fermé, cette requête tombe sur la page
// "no tunnel" du service de tunnel — qui répond avec un statut 200 (une page d'erreur "propre",
// pas une vraie erreur réseau). Le code la prenait alors pour une mise à jour légitime et
// ÉCRASAIT la bonne copie en cache avec cette page d'erreur, verrouillant l'appli dessus.
//
// Nouvelle règle, plus stricte mais fiable : si une réponse est DÉJÀ en cache, on la sert
// SANS JAMAIS la retoucher ici. La seule façon de la rafraîchir est un vrai cycle de mise à
// jour (CACHE_VERSION incrémenté → nouveau cache → activate() purge l'ancien, voir plus haut)
// — jamais une requête silencieuse en coulisses qui pourrait être trompée par une panne réseau
// déguisée en page normale. On ne va chercher le réseau ici que si RIEN n'est encore en cache
// pour cette requête (premier accès à un fichier non prévu dans FILES_TO_CACHE).
// Fix v8 (22/11, retour Roland — "Can't find variable: ajouterGrille") : même restriction
// qu'à l'installation — on ne nettoie que les requêtes de NAVIGATION (evt.request.mode ===
// 'navigate', c'est-à-dire l'ouverture d'une page, PAS le chargement d'un <script src=...>
// même si son URL se termine en .html — un script reste un script quelle que soit son
// extension). Tout le reste (scripts, JSON, images) passe tel quel, sans reconstruction.
//
// Fix v14 (23/11, retour Roland — "FetchEvent.respondWith received an error: TypeError: Load
// failed" sur coach.html?grille=<id>, systématique) : caches.match() compare l'URL COMPLÈTE par
// défaut, paramètres compris. On ne précharge que "coach.html" (sans paramètre) à l'installation
// — toute ouverture d'une grille précise (coach.html?grille=xxx, posé par bibliotheque.html)
// ne correspondait donc JAMAIS à l'entrée en cache, et retombait sur le réseau, qui échoue si le
// serveur est éteint (usage hors-ligne normal du PWA). Le contenu HTML/JS de coach.html ne
// dépend pourtant pas de ce paramètre (lu dynamiquement par le script, pas par le serveur) —
// {ignoreSearch:true} fait ignorer le paramètre lors de la recherche en cache, UNIQUEMENT pour
// les requêtes de navigation. Note : les anciens paramètres ?v=N sur grilles_db.js/ocr_engine.js/
// templates.js ont depuis été retirés des 3 pages (même correctif, 23/11) — ils souffraient du
// problème INVERSE (caches.match() exact ne les retrouvait JAMAIS, puisque FILES_TO_CACHE les
// précache sans paramètre) ; CACHE_VERSION gère maintenant seule toute invalidation.
self.addEventListener('fetch', (evt) => {
  if (evt.request.method !== 'GET') return;
  const estNavigation = evt.request.mode === 'navigate';
  evt.respondWith(
    caches.match(evt.request, estNavigation ? { ignoreSearch: true } : undefined).then((cached) => {
      if (cached) return cached;
      return fetch(evt.request).then((reponse) => estNavigation ? nettoyerRedirection(reponse) : reponse).then((propre) => {
        if (propre && propre.status === 200) {
          const copie = propre.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(evt.request, copie));
        }
        return propre;
      });
    })
  );
});

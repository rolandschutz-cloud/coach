// ═══════════════════════════════════════════════════════════════════════════
// grilles_db.js — Squelette d'accès à la base IndexedDB des grilles capturées.
//
// Rôle de ce fichier : c'est la SEULE partie du code qui parle directement à
// IndexedDB. Tout le reste de l'app (écran de capture, bibliothèque, bouton
// export/import, ET le moteur de coaching) passe par les fonctions ci-dessous
// sans jamais toucher à IndexedDB lui-même.
//
// ⚠️ POINT D'ARCHITECTURE IMPORTANT : pour que le coach (v47+) puisse lire et
// mettre à jour les grilles via ce fichier, il doit être servi depuis la MÊME
// origine (même adresse + même port) que l'app de capture, et inclure ce même
// script (<script src="grilles_db.js"></script>). IndexedDB isole complètement
// le stockage par origine — deux pages servies sous des adresses différentes
// ne peuvent PAS partager la même base, même sur le même appareil.
//
// À charger dans les deux HTML (capture ET coach) via :
//   <script src="grilles_db.js"></script>
// ═══════════════════════════════════════════════════════════════════════════
'use strict';

const DB_NOM = 'SudokuCaptureDB';
const DB_VERSION = 1;
const MAGASIN_GRILLES = 'grilles';
const MAGASIN_PARAMETRES = 'parametres';
const CLE_PARAMETRES = 'reglages'; // la base ne contient qu'UNE seule ligne de paramètres, sous cette clé fixe

let _dbPromesse = null; // mémoïsation : on n'ouvre la base qu'une seule fois par page

// ─────────────────────────────────────────────────────────────────────────
// Petit outil : IndexedDB fonctionne par événements (onsuccess/onerror), pas
// par Promises nativement. On enveloppe chaque requête pour pouvoir écrire
// tout le reste du fichier en async/await, beaucoup plus lisible. Aucune
// dépendance externe : juste du JavaScript natif.
// ─────────────────────────────────────────────────────────────────────────
function _versPromesse(requete) {
  return new Promise((resolve, reject) => {
    requete.onsuccess = () => resolve(requete.result);
    requete.onerror = () => reject(requete.error);
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// OUVERTURE / CRÉATION DE LA BASE
// ═══════════════════════════════════════════════════════════════════════════
// Appelée automatiquement par toutes les fonctions ci-dessous — pas besoin de
// l'appeler explicitement avant d'utiliser le reste du fichier.
//
// `onupgradeneeded` ne s'exécute qu'une fois, la toute première fois que la
// base est créée sur un appareil (ou lors d'un futur changement de
// DB_VERSION, si on doit un jour faire évoluer la structure). C'est là, et
// seulement là, qu'on déclare les magasins (object stores) et les index.
function _ouvrirBase() {
  if (_dbPromesse) return _dbPromesse; // déjà ouverte sur cette page, on réutilise
  _dbPromesse = new Promise((resolve, reject) => {
    const requete = indexedDB.open(DB_NOM, DB_VERSION);

    requete.onupgradeneeded = (evt) => {
      const db = evt.target.result;

      // ─ Magasin "grilles" : un enregistrement par grille capturée, tel que
      // défini dans schema_grille.jsonc. keyPath "id" = notre UUID sert
      // directement de clé, pas besoin d'auto-incrément.
      if (!db.objectStoreNames.contains(MAGASIN_GRILLES)) {
        const magasin = db.createObjectStore(MAGASIN_GRILLES, { keyPath: 'id' });
        // Index par statut : pour que la bibliothèque puisse demander
        // directement "toutes les grilles en cours" sans lire tout le magasin.
        magasin.createIndex('parStatut', 'statut', { unique: false });
        // Index par date de dernière modification : pour trier "reprises
        // récemment" dans la bibliothèque, et pour comparer les dates lors
        // d'une fusion d'import (voir importerBase plus bas).
        magasin.createIndex('parDerniereModification', 'derniereModification', { unique: false });
        // Index par date de capture : pour un tri chronologique simple.
        magasin.createIndex('parDateCapture', 'dateCapture', { unique: false });
      }

      // ─ Magasin "parametres" : une seule ligne, contenant grilleActiveId.
      // keyPath "cle" — on écrit/lit toujours avec CLE_PARAMETRES ('reglages').
      if (!db.objectStoreNames.contains(MAGASIN_PARAMETRES)) {
        db.createObjectStore(MAGASIN_PARAMETRES, { keyPath: 'cle' });
      }
    };

    requete.onsuccess = () => resolve(requete.result);
    requete.onerror = () => reject(requete.error);
  });
  return _dbPromesse;
}

// ═══════════════════════════════════════════════════════════════════════════
// SCHÉMA v3 (stabilisation de la base, 1/12) — NORMALISATION D'UN ENREGISTREMENT
// ═══════════════════════════════════════════════════════════════════════════
// Appliquée à CHAQUE écriture (ajouterGrille, mettreAJourGrille — donc aussi l'import) pour
// que la base reste toujours dans le même état, quelle que soit la version de l'appli qui a
// écrit l'enregistrement. Idempotente : la rappeler sur un enregistrement déjà normalisé ne
// change rien.
//
// Règles :
//  - versionSchema = 3 sur chaque enregistrement (permettra de migrer proprement un jour,
//    p. ex. vers SQLite, en sachant exactement quelle forme on lit).
//  - impression : texte libre du joueur sur le DÉROULÉ du jeu (distinct de `note`, qui désigne
//    la grille elle-même : source, page, remarque de capture). Chaîne vide par défaut.
//  - Grille RÉSOLUE : on ne garde de etatCoach que ce qui sert à la réafficher (P, S, B, minuteur,
//    compteurs). L'historique d'annulation (hist) et les instantanés d'hypothèses (hyps) sont
//    supprimés — ils représentaient l'essentiel du poids de la base et ne servent plus.
//  - Grille EN COURS : hist plafonné aux HIST_MAX derniers coups (l'annulation sert surtout à
//    rejouer un passage récent ; les hypothèses ramènent exactement à leur point de départ
//    grâce à leurs propres instantanés, conservés eux en entier).
const VERSION_SCHEMA = 3;
const HIST_MAX = 50;

function _normaliserEnregistrement(g) {
  if (!g || typeof g !== 'object') return g;
  g.versionSchema = VERSION_SCHEMA;
  if (typeof g.impression !== 'string') g.impression = '';
  if (g.etatCoach && typeof g.etatCoach === 'object') {
    const e = g.etatCoach;
    if (g.statut === 'resolu') {
      e.hist = [];
      e.hyps = [];
    } else {
      if (Array.isArray(e.hist) && e.hist.length > HIST_MAX) e.hist = e.hist.slice(-HIST_MAX);
      // Les copies d'historique embarquées dans chaque hypothèse sont plafonnées de la même façon.
      if (Array.isArray(e.hyps)) {
        for (const h of e.hyps) {
          if (h && Array.isArray(h.hsnap) && h.hsnap.length > HIST_MAX) h.hsnap = h.hsnap.slice(-HIST_MAX);
        }
      }
    }
  }
  return g;
}

// ═══════════════════════════════════════════════════════════════════════════
// GRILLES — LECTURE / ÉCRITURE
// ═══════════════════════════════════════════════════════════════════════════

// Insère une NOUVELLE grille (utilisé à la validation d'une capture, ou par
// une saisie manuelle réussie). `grille` doit être un enregistrement complet
// conforme à schema_grille.jsonc, id déjà généré (crypto.randomUUID()) côté
// appelant. Refuse silencieusement d'écraser un id déjà existant (`add`,
// pas `put`) — un id dupliqué est un bug appelant, pas un cas normal.
async function ajouterGrille(grille) {
  const db = await _ouvrirBase();
  const tx = db.transaction(MAGASIN_GRILLES, 'readwrite');
  _normaliserEnregistrement(grille);
  tx.objectStore(MAGASIN_GRILLES).add(grille);
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(grille);
    tx.onerror = () => reject(tx.error);
  });
}

// Récupère UNE grille par son id. Renvoie `undefined` si elle n'existe pas.
// Utilisé par la bibliothèque (afficher le détail) et par le coach (charger
// la grille à résoudre/reprendre — voir exemple d'utilisation plus bas).
async function obtenirGrille(id) {
  const db = await _ouvrirBase();
  const tx = db.transaction(MAGASIN_GRILLES, 'readonly');
  return _versPromesse(tx.objectStore(MAGASIN_GRILLES).get(id));
}

// ─────────────────────────────────────────────────────────────────────────
// Met à jour PARTIELLEMENT une grille existante : on ne fournit que les
// champs qui changent (`champsPartiels`), le reste de l'enregistrement est
// conservé tel quel. C'est un "patch", pas un remplacement complet — choix
// délibéré : l'appelant (le coach, par exemple) n'a besoin de connaître QUE
// les champs qui le concernent (valeursJoueur, statut, bilan), jamais le
// mot libre, la confiance OCR ou les valeurs sources qu'il ne gère pas.
//
// `derniereModification` est automatiquement mise à jour à "maintenant",
// sauf si l'appelant la fournit explicitement lui-même dans champsPartiels
// (utile pour l'import, voir importerBase, où on veut conserver la date
// d'origine du fichier plutôt que la date de l'import).
//
// Lecture + écriture dans la MÊME transaction (pas deux transactions
// séparées) pour éviter qu'une autre écriture ne s'intercale entre les deux
// et soit perdue (cas rare en usage normal solo, mais bonne pratique).
// ─────────────────────────────────────────────────────────────────────────
async function mettreAJourGrille(id, champsPartiels) {
  const db = await _ouvrirBase();
  const tx = db.transaction(MAGASIN_GRILLES, 'readwrite');
  const magasin = tx.objectStore(MAGASIN_GRILLES);
  const existante = await _versPromesse(magasin.get(id));
  if (!existante) throw new Error('mettreAJourGrille : id introuvable — ' + id);

  const miseAJour = {
    ...existante,
    ...champsPartiels,
    derniereModification: champsPartiels.derniereModification || new Date().toISOString(),
  };
  _normaliserEnregistrement(miseAJour);
  magasin.put(miseAJour);
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(miseAJour);
    tx.onerror = () => reject(tx.error);
  });
}

// Migration automatique vers le schéma v3 des enregistrements déjà présents en base (écrits par
// une version antérieure) : réécrit uniquement ceux dont versionSchema < VERSION_SCHEMA, en
// conservant leur derniereModification (une migration n'est pas une modification du joueur).
// Appelée au chargement de la bibliothèque. Renvoie le nombre d'enregistrements migrés.
async function compacterBase() {
  const toutes = await listerGrilles();
  let migrees = 0;
  for (const g of toutes) {
    if ((g.versionSchema || 0) >= VERSION_SCHEMA) continue;
    await mettreAJourGrille(g.id, { versionSchema: VERSION_SCHEMA, derniereModification: g.derniereModification });
    migrees++;
  }
  return migrees;
}

// Supprime une grille (pas de "corbeille" — suppression définitive).
async function supprimerGrille(id) {
  const db = await _ouvrirBase();
  const tx = db.transaction(MAGASIN_GRILLES, 'readwrite');
  tx.objectStore(MAGASIN_GRILLES).delete(id);
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// Liste les grilles, avec filtre optionnel par statut et tri optionnel.
// Utilisé par l'écran bibliothèque. Vu la taille de la base (quelques
// centaines de grilles au plus), on lit tout puis on filtre/trie en mémoire
// — plus simple à lire que d'exploiter finement les curseurs d'index, et
// largement assez rapide à cette échelle (voir échange du 18/09 sur la
// taille de la base).
//
// options.statut : "nonResolu" | "enCours" | "resolu" | undefined (= toutes)
// options.tri : "dateCapture" | "derniereModification" (desc, plus récent d'abord)
async function listerGrilles(options = {}) {
  const db = await _ouvrirBase();
  const tx = db.transaction(MAGASIN_GRILLES, 'readonly');
  let toutes = await _versPromesse(tx.objectStore(MAGASIN_GRILLES).getAll());

  if (options.statut) {
    toutes = toutes.filter(g => g.statut === options.statut);
  }
  const champTri = options.tri || 'derniereModification';
  toutes.sort((a, b) => (b[champTri] || '').localeCompare(a[champTri] || ''));
  return toutes;
}

// ═══════════════════════════════════════════════════════════════════════════
// PARAMÈTRES (grilleActiveId — voir échange du 17/09 sur la distinction entre
// "statut" par grille et "quelle grille rouvrir automatiquement")
// ═══════════════════════════════════════════════════════════════════════════
async function obtenirParametres() {
  const db = await _ouvrirBase();
  const tx = db.transaction(MAGASIN_PARAMETRES, 'readonly');
  const p = await _versPromesse(tx.objectStore(MAGASIN_PARAMETRES).get(CLE_PARAMETRES));
  return p || { cle: CLE_PARAMETRES, grilleActiveId: null }; // valeur par défaut si jamais écrit encore
}

async function mettreAJourParametres(champsPartiels) {
  const db = await _ouvrirBase();
  const tx = db.transaction(MAGASIN_PARAMETRES, 'readwrite');
  const magasin = tx.objectStore(MAGASIN_PARAMETRES);
  const existants = (await _versPromesse(magasin.get(CLE_PARAMETRES))) || { cle: CLE_PARAMETRES };
  const misAJour = { ...existants, ...champsPartiels, cle: CLE_PARAMETRES };
  magasin.put(misAJour);
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(misAJour);
    tx.onerror = () => reject(tx.error);
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// CONTRÔLE DE COHÉRENCE — même triple règle que l'écran de saisie manuelle du
// coach v47 (scr-input / iHasConflict / updateInputStatus / solveSudoku) :
// au moins 17 chiffres, aucun doublon ligne/colonne/bloc, au moins une
// solution valide. Utilisé à la fois par l'écran de capture (avant
// ajouterGrille) et par l'import (avant d'accepter chaque grille du fichier).
//
// Note : cette logique est volontairement DUPLIQUÉE ici plutôt que réutilisée
// depuis v47 (qui ne doit plus bouger sur la partie saisie). Si un jour tu
// veux éviter la duplication, on pourra extraire solveSudoku()/ce contrôle
// dans un fichier utilitaire partagé (sudoku_utils.js) inclus par les deux
// apps — pas urgent tant que les deux copies restent identiques.
// ═══════════════════════════════════════════════════════════════════════════
function grilleEstCoherente(valeursSources) {
  const compte = valeursSources.flat().filter(v => v !== 0).length;
  if (compte < 17) return { ok: false, raison: 'Moins de 17 chiffres (' + compte + ') — pas assez pour une grille valide.' };

  for (let r = 0; r < 9; r++) {
    for (let c = 0; c < 9; c++) {
      const v = valeursSources[r][c];
      if (v === 0) continue;
      for (let i = 0; i < 9; i++) {
        if (i !== c && valeursSources[r][i] === v) return { ok: false, raison: `Doublon ${v} ligne ${r + 1}.` };
        if (i !== r && valeursSources[i][c] === v) return { ok: false, raison: `Doublon ${v} colonne ${c + 1}.` };
      }
      const br = Math.floor(r / 3) * 3, bc = Math.floor(c / 3) * 3;
      for (let i = br; i < br + 3; i++) for (let j = bc; j < bc + 3; j++) {
        if ((i !== r || j !== c) && valeursSources[i][j] === v) return { ok: false, raison: `Doublon ${v} dans le bloc.` };
      }
    }
  }

  if (!_grilleEstSolvable(valeursSources)) return { ok: false, raison: 'Aucune solution valide trouvée pour cette grille.' };
  return { ok: true };
}

// Portage direct de solveSudoku() du coach v47 (voir sudoku_coach_v47.html,
// section RÉSOLVEUR) — vérifie juste l'EXISTENCE d'au moins une solution,
// sans garantir l'unicité (même comportement que le coach aujourd'hui).
function _grilleEstSolvable(grille) {
  const g = grille.map(r => [...r]);
  function candidats(r, c) {
    const u = new Set();
    for (let i = 0; i < 9; i++) { u.add(g[r][i]); u.add(g[i][c]); }
    const br = Math.floor(r / 3) * 3, bc = Math.floor(c / 3) * 3;
    for (let i = br; i < br + 3; i++) for (let j = bc; j < bc + 3; j++) u.add(g[i][j]);
    return [1,2,3,4,5,6,7,8,9].filter(v => !u.has(v));
  }
  function prochaineCaseVide() {
    for (let r = 0; r < 9; r++) for (let c = 0; c < 9; c++) if (g[r][c] === 0) return [r, c];
    return null;
  }
  function resoudre() {
    const p = prochaineCaseVide();
    if (!p) return true;
    const [r, c] = p;
    for (const v of candidats(r, c)) {
      g[r][c] = v;
      if (resoudre()) return true;
      g[r][c] = 0;
    }
    return false;
  }
  return resoudre();
}

// ═══════════════════════════════════════════════════════════════════════════
// DIFFICULTÉ — portage direct de rateDifficulty() du coach v47 (voir
// sudoku_coach_v47.html, section RÉSOLVEUR, juste avant l'état de jeu). Ne
// dépend QUE des valeurs sources (aucune progression de résolution
// nécessaire) — voir correctif du 19/09 : on peut donc l'appeler dès la
// validation d'une capture, pas seulement au démarrage d'une partie dans le
// coach. Simule uniquement deux techniques (singleton nu, singleton caché) ;
// tout ce qui résiste à ces deux techniques est classé "Expert", même
// logique que le coach aujourd'hui.
//
// Même duplication volontaire que grilleEstCoherente()/_grilleEstSolvable()
// ci-dessus, et pour la même raison (v47 ne doit pas bouger sur cette
// partie).
// ═══════════════════════════════════════════════════════════════════════════
function evaluerDifficulte(valeursSources) {
  const g = valeursSources.map(r => [...r]);
  let maxLv = 0, progress = true;

  function candidats(r, c) {
    const u = new Set();
    for (let i = 0; i < 9; i++) { u.add(g[r][i]); u.add(g[i][c]); }
    const br = Math.floor(r / 3) * 3, bc = Math.floor(c / 3) * 3;
    for (let i = br; i < br + 3; i++) for (let j = bc; j < bc + 3; j++) u.add(g[i][j]);
    return [1, 2, 3, 4, 5, 6, 7, 8, 9].filter(v => !u.has(v));
  }

  while (progress) {
    progress = false;

    // Singleton nu (naked single) : une seule valeur possible dans la case.
    for (let r = 0; r < 9; r++) for (let c = 0; c < 9; c++) {
      if (g[r][c] !== 0) continue;
      const ca = candidats(r, c);
      if (ca.length === 1) { g[r][c] = ca[0]; maxLv = Math.max(maxLv, 1); progress = true; }
    }
    if (progress) continue;

    // Singleton caché (hidden single) : une valeur qui ne peut aller qu'à
    // une seule place dans une ligne/colonne/bloc, même si la case a
    // d'autres candidats possibles.
    const unites = [];
    for (let i = 0; i < 9; i++) {
      const ligne = []; for (let c = 0; c < 9; c++) ligne.push([i, c]); unites.push(ligne);
      const colonne = []; for (let r = 0; r < 9; r++) colonne.push([r, i]); unites.push(colonne);
      const br = Math.floor(i / 3) * 3, bc = (i % 3) * 3, bloc = [];
      for (let r = br; r < br + 3; r++) for (let c = bc; c < bc + 3; c++) bloc.push([r, c]);
      unites.push(bloc);
    }
    let trouve = false;
    for (const u of unites) {
      for (let d = 1; d <= 9; d++) {
        const pos = u.filter(([r, c]) => g[r][c] === 0 && candidats(r, c).includes(d));
        if (pos.length === 1) {
          g[pos[0][0]][pos[0][1]] = d;
          maxLv = Math.max(maxLv, 2);
          trouve = true;
          break;
        }
      }
    }
    if (trouve) { progress = true; continue; }

    if (g.flat().filter(v => v === 0).length > 0) maxLv = Math.max(maxLv, 3);
    break;
  }

  // Si des cases restent vides après ces deux techniques, la grille exige
  // des techniques plus avancées — classée "Expert" (même seuil que v47).
  if (g.flat().filter(v => v === 0).length > 0) maxLv = Math.max(maxLv, 4);

  if (maxLv <= 1) return 'Facile';
  if (maxLv <= 2) return 'Moyen';
  if (maxLv <= 3) return 'Difficile';
  return 'Expert';
}

// ═══════════════════════════════════════════════════════════════════════════
// EXPORT / IMPORT (voir échange du 19/09)
// ═══════════════════════════════════════════════════════════════════════════

// Construit le fichier de sauvegarde complet et déclenche sa remise au joueur
// — reprend exactement le mécanisme déjà éprouvé de downloadExportText() en
// v47 (partage natif si possible, sinon téléchargement classique).
async function exporterBase() {
  const grilles = await listerGrilles();
  grilles.forEach(_normaliserEnregistrement); // copies lues en base : le fichier exporté est toujours allégé
  const parametres = await obtenirParametres();
  const contenu = {
    // Fix v2 (22/11, reprise fidèle — voir schema_grille.jsonc) : versionExport passe à 2 car
    // la forme d'un enregistrement a changé (etatCoach remplace valeursJoueur). importerBase()
    // reste compatible avec un fichier v1 : une grille sans etatCoach est juste traitée comme
    // une grille neuve par le coach (voir ouvrirDepuisBdd() dans coach.html) — aucune migration
    // de données nécessaire au moment de l'import.
    // Fix v3 (1/12, stabilisation) : versionExport 3 = enregistrements normalisés (versionSchema,
    // champ impression, historique allégé — voir _normaliserEnregistrement). importerBase()
    // accepte toujours les fichiers v1 et v2 : chaque grille est normalisée à l'écriture.
    versionExport: 3,
    dateExport: new Date().toISOString(),
    // Rappel discret (voir échange du 21/09) : la db peut contenir des
    // grilles issues de livrets/journaux achetés — ce fichier est un outil
    // de sauvegarde personnelle et de synchro manuelle entre TES appareils,
    // pas un mécanisme de partage. Simple mention, pas une protection
    // technique — le chiffrement n'aurait pas de sens dans une architecture
    // sans serveur où l'appli qui produit le fichier doit aussi savoir le
    // relire (voir échange du 21/09).
    usage: 'Sauvegarde personnelle — ne pas redistribuer.',
    parametres: { grilleActiveId: parametres.grilleActiveId },
    grilles,
  };
  // Fix v3 (1/12) : export COMPACT (sans indentation) — le JSON indenté de grilles très imbriquées
  // pesait 3 à 4 fois plus pour exactement le même contenu. L'import n'est pas affecté.
  const texte = JSON.stringify(contenu);

  // Nom de fichier horodaté à la minute (voir correctif du 19/09 : la date
  // seule ne suffit pas, deux exports le même jour se seraient écrasés).
  const maintenant = new Date();
  const pad = n => String(n).padStart(2, '0');
  const nomFichier = `sudoku_capture_${maintenant.getFullYear()}-${pad(maintenant.getMonth()+1)}-${pad(maintenant.getDate())}_${pad(maintenant.getHours())}h${pad(maintenant.getMinutes())}.json`;

  try {
    if (navigator.share && navigator.canShare && typeof File !== 'undefined') {
      const fichier = new File([texte], nomFichier, { type: 'application/json' });
      if (navigator.canShare({ files: [fichier] })) {
        await navigator.share({ files: [fichier], title: 'Sauvegarde grilles Sudoku' });
        return;
      }
    }
  } catch (e) { /* partage annulé par le joueur — pas une erreur bloquante */ }

  const blob = new Blob([texte], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = nomFichier;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

// Importe un fichier de sauvegarde. `texteJSON` = contenu texte du fichier
// choisi par le joueur (via <input type="file">, file.text()).
//
// Mode FUSION (voir décision du 19/09) : chaque grille du fichier est
// ajoutée si son id n'existe pas encore, ou remplace la version existante
// SEULEMENT si sa derniereModification est plus récente. Toute grille dont
// les valeursSources échouent au contrôle de cohérence est ignorée et
// listée dans le rapport, sans bloquer l'import des autres.
//
// Renvoie un rapport : { ajoutees, misesAJour, ignoreesInvalides, ignoreesAnciennes }
async function importerBase(texteJSON) {
  const contenu = JSON.parse(texteJSON);
  // Fix v25 (13/12, retour Roland) : le fichier produit par « Exporter l'état (debug) » du coach
  // (sudoku_debug_*.json : P, S, B, coachState…) n'a pas la forme d'une sauvegarde de la base
  // (pas de tableau « grilles »). On le reconnaît et on en fait une grille de la bibliothèque.
  if (contenu && !Array.isArray(contenu.grilles) && Array.isArray(contenu.P) && Array.isArray(contenu.B)) {
    return importerEtatPartie(contenu);
  }
  if (!contenu || !Array.isArray(contenu.grilles)) {
    throw new Error('Fichier invalide : structure inattendue (pas de "grilles").');
  }
  // Migration : les fichiers v1/v2 sont acceptés tels quels — chaque grille passe par
  // ajouterGrille()/mettreAJourGrille(), qui appliquent _normaliserEnregistrement() (schéma v3).

  const rapport = { ajoutees: 0, misesAJour: 0, ignoreesInvalides: [], ignoreesAnciennes: 0 };

  for (const grilleImportee of contenu.grilles) {
    const controle = grilleEstCoherente(grilleImportee.valeursSources);
    if (!controle.ok) {
      rapport.ignoreesInvalides.push({ id: grilleImportee.id, raison: controle.raison });
      continue;
    }

    const existante = await obtenirGrille(grilleImportee.id);
    if (!existante) {
      await ajouterGrille(grilleImportee);
      rapport.ajoutees++;
    } else if ((grilleImportee.derniereModification || '') > (existante.derniereModification || '')) {
      // On repasse par mettreAJourGrille (pas un put brut) pour garder la
      // même logique partout, en forçant la date d'origine du fichier plutôt
      // que "maintenant" (voir commentaire de mettreAJourGrille plus haut).
      await mettreAJourGrille(grilleImportee.id, {
        ...grilleImportee,
        derniereModification: grilleImportee.derniereModification,
      });
      rapport.misesAJour++;
    } else {
      rapport.ignoreesAnciennes++;
    }
  }

  if (contenu.parametres && contenu.parametres.grilleActiveId) {
    const parametresActuels = await obtenirParametres();
    if (!parametresActuels.grilleActiveId) {
      // On n'écrase le pointeur "grille active" local que s'il n'y en a pas
      // déjà un — pas de raison qu'un import décide à la place du joueur
      // quelle grille il est en train de jouer sur CET appareil.
      await mettreAJourParametres({ grilleActiveId: contenu.parametres.grilleActiveId });
    }
  }

  return rapport;
}

// ═══════════════════════════════════════════════════════════════════════════
// IMPORT D'UN ÉTAT DE PARTIE (Fix v25, 13/12) — fichier « Exporter l'état (debug) » du coach.
// Contenu : P (grille de départ), S (solution), B (plateau avec candidats), coachState, tsec,
// hcnt, errCnt, imode, hypEverUsed, maxHypDepth… Il manque ce que l'export ne contient pas :
// l'historique d'annulation (hist), la pile d'hypothèses (hyps) et les techniques employées
// (techsUsed) — la partie reprise démarre donc avec un historique vide.
// Reprise fidèle possible seulement si : la grille est cohérente, le plateau n'est ni terminé
// ni en cours d'hypothèse (la pile hyps ne peut pas être reconstruite — des cases marquées
// « hypothèse » sans pile feraient planter la logique du coach). Sinon : la grille de départ
// est quand même ajoutée, à rejouer depuis zéro. Jamais d'écrasement : un nouvel id à chaque import.
// ═══════════════════════════════════════════════════════════════════════════
function _genererId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const o = crypto.getRandomValues(new Uint8Array(16));
    o[6] = (o[6] & 0x0f) | 0x40; o[8] = (o[8] & 0x3f) | 0x80;
    const h = [...o].map(x => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, ch => {
    const r = Math.random() * 16 | 0; return (ch === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

async function importerEtatPartie(etat) {
  const rapport = { ajoutees: 0, misesAJour: 0, ignoreesInvalides: [], ignoreesAnciennes: 0, etatPartie: null };
  const grille9x9 = (g) => Array.isArray(g) && g.length === 9 && g.every(l => Array.isArray(l) && l.length === 9 && l.every(v => Number.isInteger(v) && v >= 0 && v <= 9));
  if (!grille9x9(etat.P)) throw new Error('État de partie invalide : la grille de départ (P) n\'est pas une grille 9×9.');
  const valeursSources = etat.P.map(l => [...l]);
  const controle = grilleEstCoherente(valeursSources);
  if (!controle.ok) throw new Error('État de partie refusé : ' + controle.raison);

  // Reprise fidèle ?
  let raisonNonReprise = null;
  const plateauValide = (b) => Array.isArray(b) && b.length === 9 && b.every(l => Array.isArray(l) && l.length === 9 && l.every(c => c && typeof c === 'object' && c.cands));
  const enHypothese = (etat.maxHypDepth || 0) > 0 || (Array.isArray(etat.B) && etat.B.some(l => Array.isArray(l) && l.some(c => c && c.hypDepth > 0)));
  // Pile d'hypothèses exploitable (exports récents) : profondeurs 1..n consécutives, chacune avec
  // son plateau de retour (bsnap) et son historique (hsnap).
  const hypsValides = Array.isArray(etat.hyps) && etat.hyps.length > 0 &&
    etat.hyps.every((h, i) => h && h.depth === i + 1 && Number.isInteger(h.r) && Number.isInteger(h.c) && Number.isInteger(h.d) && plateauValide(h.bsnap) && Array.isArray(h.hsnap)) &&
    plateauValide(etat.B) && Math.max(0, ...etat.B.flat().map(c => c.hypDepth || 0)) <= etat.hyps.length;
  const plateauOk = Array.isArray(etat.B) && etat.B.length === 9 && etat.B.every(l => Array.isArray(l) && l.length === 9 && l.every(c => c && typeof c === 'object' && c.cands));
  if (!plateauOk) raisonNonReprise = 'plateau absent ou illisible';
  else if (!grille9x9(etat.S)) raisonNonReprise = 'solution absente';
  else if (!etat.coachState || typeof etat.coachState !== 'object') raisonNonReprise = 'état du coach absent';
  else if (enHypothese && !hypsValides) raisonNonReprise = 'l\'export a été fait pendant une hypothèse, avec un ancien format sans la pile d\'hypothèses (refaites l\'export avec la version actuelle)';
  else if (etat.B.every(l => l.every(c => c.v !== 0))) raisonNonReprise = 'la grille était déjà terminée';

  const maintenant = new Date().toISOString();
  const quand = etat.ts ? new Date(etat.ts) : null;
  const p = n => String(n).padStart(2, '0');
  const quandTexte = quand && !isNaN(quand) ? ` du ${p(quand.getDate())}/${p(quand.getMonth() + 1)}/${quand.getFullYear()}` : '';
  const reprise = raisonNonReprise === null;
  const enregistrement = {
    id: _genererId(),
    dateCapture: maintenant,
    derniereModification: maintenant,
    note: 'État de partie importé' + quandTexte,
    valeursSources,
    confianceOCR: Array.from({ length: 9 }, () => Array(9).fill(null)),
    difficulte: evaluerDifficulte(valeursSources),
    statut: reprise ? 'enCours' : 'nonResolu',
    etatCoach: reprise ? {
      P: valeursSources.map(l => [...l]),
      S: etat.S.map(l => [...l]),
      B: JSON.parse(JSON.stringify(etat.B)),
      hist: Array.isArray(etat.hist) ? JSON.parse(JSON.stringify(etat.hist)) : [],
      hyps: hypsValides ? JSON.parse(JSON.stringify(etat.hyps)) : [],
      coachState: JSON.parse(JSON.stringify(etat.coachState)),
      tsec: etat.tsec || 0, hcnt: etat.hcnt || 0, errCnt: etat.errCnt || 0,
      techsUsed: Array.isArray(etat.techsUsed) ? [...etat.techsUsed] : [], imode: etat.imode === 'note' ? 'note' : 'val',
      hypEverUsed: !!etat.hypEverUsed,
    } : null,
    bilan: null,
  };
  await ajouterGrille(enregistrement);
  rapport.ajoutees = 1;
  rapport.etatPartie = { id: enregistrement.id, reprise, raison: raisonNonReprise };
  return rapport;
}

// ═══════════════════════════════════════════════════════════════════════════
// REMISE À ZÉRO (vidage complet de la base) — voir échange du 21/09.
// ═══════════════════════════════════════════════════════════════════════════
// Efface TOUTES les grilles et réinitialise les paramètres (grilleActiveId
// remis à null). Reste la MÊME base continue (pas de création d'une base
// séparée) — juste vidée de son contenu, pour un joueur qui veut repartir
// propre (ex. laisser derrière lui un niveau de difficulté terminé).
//
// Version simple actuelle : vidage TOTAL uniquement, pas de suppression
// sélective (par statut/difficulté) — à ajouter plus tard si besoin, sans
// changement de structure (il suffirait de filtrer avant de supprimer).
//
// Action IRRÉVERSIBLE. Décision du 21/09 : plutôt que de vérifier après coup
// que le joueur a bien conservé son fichier (impossible à garantir, et pas
// notre rôle — une fois exporté, le fichier lui appartient, y compris pour
// le supprimer ensuite via ses propres outils), on INSISTE en amont en
// forçant systématiquement un exporterBase() avant le vidage, sans possibilité
// pour l'appelant de l'ignorer. exporterBase() aboutit de toute façon à un
// fichier réel dans tous les cas (partage natif abouti, OU téléchargement
// automatique de secours si le partage est annulé ou indisponible).
//
// Il reste à la charge de l'écran appelant (pas de ce fichier, qui ne gère
// que l'accès aux données) d'afficher une confirmation explicite avant
// d'appeler cette fonction, du type : "Cette action est irréversible — une
// sauvegarde va être proposée avant le vidage."
async function viderBase() {
  await exporterBase(); // sauvegarde forcée, systématique, avant toute suppression

  const db = await _ouvrirBase();
  const tx = db.transaction([MAGASIN_GRILLES, MAGASIN_PARAMETRES], 'readwrite');
  tx.objectStore(MAGASIN_GRILLES).clear();
  tx.objectStore(MAGASIN_PARAMETRES).clear();
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// UTILISATION PAR LE COACH (Fix v2, 22/11 — intégration réelle, plus un exemple illustratif).
// Les trois fonctions ci-dessous sont désormais écrites et utilisées pour de vrai dans
// coach.html (voir "INTÉGRATION BIBLIOTHÈQUE" dans ce fichier) — reproduites ici en commentaire
// pour que ce fichier reste la référence de ce que le coach attend de grilles_db.js, sans avoir
// à ouvrir coach.html. Reprise fidèle (etatCoach) plutôt que valeursJoueur (v1, abandonné —
// voir schema_grille.jsonc) : une hypothèse ouverte à la fermeture est retrouvée à l'identique
// à la réouverture, pas seulement les valeurs posées.
// ═══════════════════════════════════════════════════════════════════════════
/*

// 1) Ouvrir une grille depuis la bibliothèque (lien "Ouvrir dans le coach"/"Reprendre" —
//    coach.html?grille=<id>). Deux cas selon la présence de etatCoach : grille neuve
//    (jamais ouverte) → startGameWith() classique après solveSudoku() ; grille déjà commencée
//    → restauration fidèle de P/S/B/hist/hyps/coachState/tsec/hcnt/errCnt/techsUsed/imode/
//    hypEverUsed, exactement comme resumeGame() restaure depuis loadSaved() (localStorage) —
//    seule la source des champs change (etatCoach plutôt que loadSaved()).
async function ouvrirDepuisBdd(id) {
  const grille = await obtenirGrille(id);
  if (grille.etatCoach) {
    // restauration fidèle — voir ouvrirDepuisBdd() dans coach.html pour le détail exact
  } else {
    const sol = solveSudoku(grille.valeursSources.map(r => [...r]));
    startGameWith(grille.valeursSources.map(r => [...r]), sol);
  }
}

// 2) Sauvegarder la progression — appelée par saveGame() du coach (toutes les 30s, et après
//    chaque coup), en plus de la sauvegarde localStorage habituelle, SEULEMENT si la partie en
//    cours est liée à un enregistrement de la bibliothèque (voir _grilleBddId dans coach.html).
async function sauvegarderProgression(id, snap) {
  // snap = buildSaveSnapshot() du coach : {P,S,B,hist,hyps,coachState,tsec,hcnt,errCnt,
  // techsUsed,imode,hypEverUsed} — même structure que la sauvegarde localStorage.
  await mettreAJourGrille(id, { statut: 'enCours', etatCoach: snap });
}

// 3) À la victoire (dans showBilan() du coach) : etatCoach reste renseigné (grille terminée
//    visible si on la rouvre depuis la bibliothèque), bilan rempli une seule fois.
async function enregistrerVictoire(id, snap, bilan) {
  await mettreAJourGrille(id, { statut: 'resolu', etatCoach: snap, bilan });
}

*/

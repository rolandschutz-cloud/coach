// ═══════════════════════════════════════════════════════════════════════
// Moteur de reconnaissance de grille de sudoku — zéro dépendance externe.
// Pipeline : niveaux de gris → seuillage adaptatif (Sauvola) → détection des
// 10 lignes de grille (profils de projection) → découpage en 81 cases →
// détection vide/non-vide → normalisation du chiffre → comparaison à des
// gabarits (10 polices x 9 chiffres, générés hors-ligne, voir templates.js).
// ═══════════════════════════════════════════════════════════════════════

// ─ Étape 0 : correction de perspective à 4 points (homographie), sans dépendance ─
// L'utilisateur pointe les 4 coins de la grille dans la photo (ordre : haut-gauche,
// haut-droit, bas-droit, bas-gauche) ; on redresse vers un carré propre outSize x outSize.
function ocrSolveHomography(src, dst) {
  // Résout H (3x3, H[8]=1) tel que dst_i ≈ H * src_i (coordonnées homogènes).
  // Système linéaire 8x8 classique (voir littérature "4-point homography").
  const A = [];
  const b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [X, Y] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -x * X, -y * X]); b.push(X);
    A.push([0, 0, 0, x, y, 1, -x * Y, -y * Y]); b.push(Y);
  }
  // Élimination de Gauss
  for (let col = 0; col < 8; col++) {
    let piv = col;
    for (let r = col + 1; r < 8; r++) if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
    [A[col], A[piv]] = [A[piv], A[col]]; [b[col], b[piv]] = [b[piv], b[col]];
    const pivVal = A[col][col] || 1e-12;
    for (let r = 0; r < 8; r++) {
      if (r === col) continue;
      const f = A[r][col] / pivVal;
      for (let cc = col; cc < 8; cc++) A[r][cc] -= f * A[col][cc];
      b[r] -= f * b[col];
    }
  }
  const h = A.map((row, i) => b[i] / (row[i] || 1e-12));
  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
}
function ocrInvert3x3(m) {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const D = -(b * i - c * h), E = a * i - c * g, F = -(a * h - b * g);
  const G = b * f - c * e, H = -(a * f - c * d), I = a * e - b * d;
  const det = a * A + b * B + c * C || 1e-12;
  return [A / det, D / det, G / det, B / det, E / det, H / det, C / det, F / det, I / det];
}
function ocrApplyH(m, x, y) {
  const w = m[6] * x + m[7] * y + m[8];
  return [(m[0] * x + m[1] * y + m[2]) / w, (m[3] * x + m[4] * y + m[5]) / w];
}
// Redresse le quadrilatère `corners` (4 points [x,y] dans l'image source, ordre
// TL,TR,BR,BL) en une image carrée outSize x outSize (échantillonnage bilinéaire).
function ocrWarpPerspective(srcImageData, corners, outSize) {
  const dst = [[0, 0], [outSize, 0], [outSize, outSize], [0, outSize]];
  const Hfwd = ocrSolveHomography(corners, dst); // src -> dst
  const Hinv = ocrInvert3x3(Hfwd);               // dst -> src (pour l'échantillonnage inverse)
  const { data: sData, width: sw, height: sh } = srcImageData;
  const out = new ImageData(outSize, outSize);
  const oData = out.data;
  for (let y = 0; y < outSize; y++) {
    for (let x = 0; x < outSize; x++) {
      const [sx, sy] = ocrApplyH(Hinv, x + 0.5, y + 0.5);
      const di = (y * outSize + x) * 4;
      if (sx < 0 || sy < 0 || sx >= sw - 1 || sy >= sh - 1) {
        oData[di] = oData[di + 1] = oData[di + 2] = 255; oData[di + 3] = 255;
        continue;
      }
      const x0 = Math.floor(sx), y0 = Math.floor(sy);
      const fx = sx - x0, fy = sy - y0;
      for (let ch = 0; ch < 3; ch++) {
        const p00 = sData[(y0 * sw + x0) * 4 + ch];
        const p10 = sData[(y0 * sw + x0 + 1) * 4 + ch];
        const p01 = sData[((y0 + 1) * sw + x0) * 4 + ch];
        const p11 = sData[((y0 + 1) * sw + x0 + 1) * 4 + ch];
        const top = p00 * (1 - fx) + p10 * fx;
        const bot = p01 * (1 - fx) + p11 * fx;
        oData[di + ch] = top * (1 - fy) + bot * fy;
      }
      oData[di + 3] = 255;
    }
  }
  return out;
}

// ─ Étape 1 : niveaux de gris ─
function ocrToGrayscale(imageData) {
  const { data, width, height } = imageData;
  const gray = new Uint8ClampedArray(width * height);
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    // Luminance perceptuelle standard
    gray[p] = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) | 0;
  }
  return { gray, width, height };
}

// ─ Étape 2 (historique) : seuillage d'Otsu — un seuil UNIQUE pour toute l'image.
// Conservé pour référence/tests, mais plus utilisé par le pipeline (voir ocrSauvolaMap
// ci-dessous) : un seuil global est fragile dès que l'éclairage n'est pas uniforme sur
// toute la photo (ombre portée par la reliure d'un carnet qui ne s'ouvre pas à plat, par
// exemple) — des cases pourtant vides du côté le plus sombre sont alors classées à tort
// comme contenant de l'encre, le fond y étant plus foncé que le seuil global.
function ocrOtsuThreshold(gray) {
  const hist = new Array(256).fill(0);
  for (let i = 0; i < gray.length; i++) hist[gray[i]]++;
  const total = gray.length;
  let sum = 0;
  for (let t = 0; t < 256; t++) sum += t * hist[t];
  let sumB = 0, wB = 0, wF = 0, maxVar = 0, threshold = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const varBetween = wB * wF * (mB - mF) * (mB - mF);
    if (varBetween > maxVar) { maxVar = varBetween; threshold = t; }
  }
  return threshold;
}

// ─ Étape 2 : seuillage ADAPTATIF de Sauvola — un seuil recalculé localement pour
// chaque pixel à partir de la moyenne et de l'écart-type de son voisinage, plutôt qu'un
// seuil unique pour toute l'image (Otsu, ci-dessus). Corrige le défaut observé sur photo
// réelle : une ombre portée par la reliure d'un carnet (page qui ne s'ouvre jamais
// parfaitement à plat) assombrit tout un côté de l'image ; un seuil global mal calibré y
// classait alors des cases vides comme non-vides. Calcul via deux images intégrales
// (somme et somme des carrés) pour rester en O(1) par pixel malgré la fenêtre glissante —
// donc toujours zéro dépendance et rapide sur mobile.
// Constantes : k=0.34, R=128 sont les valeurs standard de la littérature (Sauvola &
// Pietikäinen, 2000) pour la binarisation de document — pas de réglage spécifique ici.
function ocrSauvolaMap(gray, width, height, windowRadius, k, R) {
  windowRadius = windowRadius || Math.max(8, Math.round(width * 0.03));
  k = k === undefined ? 0.34 : k;
  R = R === undefined ? 128 : R;
  const w = width, h = height;
  const integral = new Float64Array((w + 1) * (h + 1));
  const integralSq = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let rowSum = 0, rowSumSq = 0;
    for (let x = 0; x < w; x++) {
      const v = gray[y * w + x];
      rowSum += v; rowSumSq += v * v;
      integral[(y + 1) * (w + 1) + (x + 1)] = integral[y * (w + 1) + (x + 1)] + rowSum;
      integralSq[(y + 1) * (w + 1) + (x + 1)] = integralSq[y * (w + 1) + (x + 1)] + rowSumSq;
    }
  }
  const thresholds = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - windowRadius), y1 = Math.min(h - 1, y + windowRadius);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - windowRadius), x1 = Math.min(w - 1, x + windowRadius);
      const area = (y1 - y0 + 1) * (x1 - x0 + 1);
      const sum = integral[(y1 + 1) * (w + 1) + (x1 + 1)] - integral[y0 * (w + 1) + (x1 + 1)] - integral[(y1 + 1) * (w + 1) + x0] + integral[y0 * (w + 1) + x0];
      const sumSq = integralSq[(y1 + 1) * (w + 1) + (x1 + 1)] - integralSq[y0 * (w + 1) + (x1 + 1)] - integralSq[(y1 + 1) * (w + 1) + x0] + integralSq[y0 * (w + 1) + x0];
      const mean = sum / area;
      const variance = Math.max(0, sumSq / area - mean * mean);
      const stddev = Math.sqrt(variance);
      thresholds[y * w + x] = mean * (1 + k * (stddev / R - 1));
    }
  }
  return thresholds;
}

// ─ Binarisation : renvoie un Uint8Array (1 = encre/sombre, 0 = fond).
// Accepte soit un seuil unique (number, Otsu), soit une carte de seuils par pixel
// (Float32Array, Sauvola) — même fonction pour les deux, seul le test diffère.
function ocrBinarize(gray, width, height, threshold) {
  const bin = new Uint8Array(width * height);
  if (typeof threshold === 'number') {
    for (let i = 0; i < gray.length; i++) bin[i] = gray[i] < threshold ? 1 : 0;
  } else {
    for (let i = 0; i < gray.length; i++) bin[i] = gray[i] < threshold[i] ? 1 : 0;
  }
  return { bin, width, height };
}

// ─ Étape 3 : détection des 10 lignes de grille par profils de projection ─
// Hypothèse : l'utilisateur a aligné la grille dans le cadre-guide, donc
// l'image fournie ici est déjà (approximativement) recadrée sur la grille.
// On cherche, pour chaque axe, 10 positions (bords + séparateurs) qui
// correspondent à des lignes quasi entièrement sombres.
function ocrFindGridLines(binObj) {
  const { bin, width, height } = binObj;
  function profile(axis) {
    const len = axis === 'row' ? height : width;
    const other = axis === 'row' ? width : height;
    const prof = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      let s = 0;
      for (let j = 0; j < other; j++) {
        s += axis === 'row' ? bin[i * width + j] : bin[j * width + i];
      }
      prof[i] = s / other; // fraction de pixels sombres sur cette ligne/colonne
    }
    return prof;
  }
  function findLines(prof, expectedCount) {
    const len = prof.length;
    // Position uniforme attendue (grille régulière) — sert de référence et de repli.
    const uniform = [];
    for (let k = 0; k <= 9; k++) uniform.push(Math.round((k / 9) * (len - 1)));
    // Recherche du pic le plus sombre dans une fenêtre locale autour de chaque
    // position uniforme (tolère un léger désalignement du cadrage utilisateur).
    const win = Math.max(3, Math.round(len * 0.035));
    const lines = uniform.map((u) => {
      let best = u, bestVal = -1;
      for (let x = Math.max(0, u - win); x <= Math.min(len - 1, u + win); x++) {
        if (prof[x] > bestVal) { bestVal = prof[x]; best = x; }
      }
      // N'accepter le raffinement que si la ligne trouvée est significativement
      // sombre (probable ligne de grille) — sinon garder la position uniforme.
      return bestVal > 0.35 ? best : u;
    });
    return lines;
  }
  const rowProf = profile('row');
  const colProf = profile('col');
  const hLines = findLines(rowProf, 10); // 10 lignes horizontales (y)
  const vLines = findLines(colProf, 10); // 10 lignes verticales (x)
  return { hLines, vLines };
}

// ─ Étape 4 : découpage en 81 cases (avec marge intérieure pour éviter les bordures) ─
// Fix (tests papier des 8-9/09) : insetRatio 0.12 → 0.18. Sur les deux photos réelles
// testées, la colonne adjacente à la bordure EXTÉRIEURE de la grille (plus épaisse que
// les traits internes) contaminait systématiquement la case avec un peu de bordure —
// faussant le cadre de la boîte englobante du chiffre (ocrNormalizeDigit) et, pour les
// cases vides, faisant parfois dépasser le seuil "case non vide". Une marge de 12 % de la
// largeur de case n'excluait pas toujours ce trait plus épais ; 18 % le fait de manière
// fiable sur les deux photos testées, sans rogner les chiffres eux-mêmes (vérifié : aucune
// régression sur les colonnes intérieures, non concernées par ce trait plus épais).
function ocrSegmentCells(hLines, vLines, insetRatio = 0.18) {
  const cells = [];
  for (let r = 0; r < 9; r++) {
    for (let c = 0; c < 9; c++) {
      const y0 = hLines[r], y1 = hLines[r + 1];
      const x0 = vLines[c], x1 = vLines[c + 1];
      const h = y1 - y0, w = x1 - x0;
      cells.push({
        r, c,
        x: Math.round(x0 + w * insetRatio),
        y: Math.round(y0 + h * insetRatio),
        w: Math.round(w * (1 - 2 * insetRatio)),
        h: Math.round(h * (1 - 2 * insetRatio)),
      });
    }
  }
  return cells;
}

// ─ Étape 5 : case vide ou non ? ─
function ocrCellDarkRatio(binObj, cell) {
  const { bin, width, height } = binObj;
  let count = 0, total = 0;
  for (let y = cell.y; y < cell.y + cell.h; y++) {
    if (y < 0 || y >= height) continue;
    for (let x = cell.x; x < cell.x + cell.w; x++) {
      if (x < 0 || x >= width) continue;
      total++;
      if (bin[y * width + x]) count++;
    }
  }
  return total > 0 ? count / total : 0;
}

// ─ Étape 6 : extraction + normalisation du chiffre (même format que les gabarits) ─
function ocrNormalizeDigit(binObj, cell, canvasSize) {
  const { bin, width, height } = binObj;
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
  for (let y = cell.y; y < cell.y + cell.h; y++) {
    if (y < 0 || y >= height) continue;
    for (let x = cell.x; x < cell.x + cell.w; x++) {
      if (x < 0 || x >= width) continue;
      if (bin[y * width + x]) {
        if (x < minx) minx = x; if (x > maxx) maxx = x;
        if (y < miny) miny = y; if (y > maxy) maxy = y;
      }
    }
  }
  if (maxx < 0) return null; // rien trouvé (ne devrait pas arriver si appelé après check "non vide")
  const bw = maxx - minx + 1, bh = maxy - miny + 1;
  const padRatio = 0.88;
  const target = Math.round(canvasSize * padRatio);
  const scale = target / Math.max(bw, bh);
  const nw = Math.max(1, Math.round(bw * scale));
  const nh = Math.max(1, Math.round(bh * scale));
  const ox = Math.round((canvasSize - nw) / 2);
  const oy = Math.round((canvasSize - nh) / 2);
  const out = new Uint8Array(canvasSize * canvasSize); // 0/1
  // Rééchantillonnage par plus-proche-voisin (suffisant à cette résolution)
  for (let yy = 0; yy < nh; yy++) {
    const srcY = miny + Math.floor(yy / scale);
    for (let xx = 0; xx < nw; xx++) {
      const srcX = minx + Math.floor(xx / scale);
      if (srcY >= 0 && srcY < height && srcX >= 0 && srcX < width) {
        out[(oy + yy) * canvasSize + (ox + xx)] = bin[srcY * width + srcX];
      }
    }
  }
  return out;
}

// ─ Décompresse un gabarit (base64 + bits packés) en Uint8Array 0/1 ─
const _ocrTemplateCache = new Map();
function ocrUnpackTemplate(tpl) {
  if (_ocrTemplateCache.has(tpl)) return _ocrTemplateCache.get(tpl);
  const raw = atob(tpl.bits);
  const size = tpl.size;
  const out = new Uint8Array(size * size);
  for (let i = 0; i < size * size; i++) {
    const byteIdx = i >> 3, bitIdx = 7 - (i & 7);
    out[i] = (raw.charCodeAt(byteIdx) >> bitIdx) & 1;
  }
  _ocrTemplateCache.set(tpl, out);
  return out;
}

// ─ Étape 7 : comparaison aux gabarits (score de Jaccard, avec petits décalages) ─
function ocrMatchDigit(normBitmap, canvasSize, templates) {
  const scores = {}; // digit -> meilleur score
  const shifts = [-1, 0, 1];
  for (const tpl of templates) {
    const tBits = ocrUnpackTemplate(tpl);
    let bestForThisTpl = -1;
    for (const dx of shifts) {
      for (const dy of shifts) {
        let inter = 0, union = 0;
        for (let y = 0; y < canvasSize; y++) {
          const sy = y + dy;
          for (let x = 0; x < canvasSize; x++) {
            const sx = x + dx;
            const a = normBitmap[y * canvasSize + x];
            const b = (sy >= 0 && sy < canvasSize && sx >= 0 && sx < canvasSize)
              ? tBits[sy * canvasSize + sx] : 0;
            if (a || b) { union++; if (a && b) inter++; }
          }
        }
        const score = union > 0 ? inter / union : 0;
        if (score > bestForThisTpl) bestForThisTpl = score;
      }
    }
    if (!(tpl.digit in scores) || bestForThisTpl > scores[tpl.digit]) {
      scores[tpl.digit] = bestForThisTpl;
    }
  }
  const ranked = Object.entries(scores).map(([d, s]) => ({ digit: +d, score: s }))
    .sort((a, b) => b.score - a.score);
  const best = ranked[0], second = ranked[1];
  return {
    digit: best ? best.digit : null,
    confidence: best ? best.score : 0,
    margin: best && second ? best.score - second.score : (best ? best.score : 0),
    ranked,
  };
}

// ─ Pipeline complet : image (ImageData déjà recadrée sur le cadre-guide) → grille 9x9 ─
function ocrRecognizeGrid(imageData, templates, canvasSize) {
  const { gray, width, height } = ocrToGrayscale(imageData);
  // Fix (tests papier des 8-9/09) : Sauvola (adaptatif) remplace Otsu (global) — voir
  // le commentaire détaillé sur ocrSauvolaMap(). ocrOtsuThreshold() reste disponible
  // pour comparaison/tests mais n'est plus appelée ici.
  const threshold = ocrSauvolaMap(gray, width, height);
  const binObj = ocrBinarize(gray, width, height, threshold);
  const { hLines, vLines } = ocrFindGridLines(binObj);
  const cells = ocrSegmentCells(hLines, vLines);
  const EMPTY_THRESHOLD = 0.02; // < 2% de pixels sombres → case considérée vide
  const results = [];
  for (const cell of cells) {
    const darkRatio = ocrCellDarkRatio(binObj, cell);
    if (darkRatio < EMPTY_THRESHOLD) {
      results.push({ r: cell.r, c: cell.c, digit: 0, confidence: 1, empty: true });
      continue;
    }
    const norm = ocrNormalizeDigit(binObj, cell, canvasSize);
    if (!norm) {
      results.push({ r: cell.r, c: cell.c, digit: 0, confidence: 1, empty: true });
      continue;
    }
    const match = ocrMatchDigit(norm, canvasSize, templates);
    results.push({
      r: cell.r, c: cell.c, digit: match.digit, confidence: match.confidence,
      margin: match.margin, empty: false, normBitmap: norm, ranked: match.ranked,
    });
  }
  return { results, hLines, vLines, threshold, width, height };
}

'use strict';
// Lab manager — plugin Obsidian de gestion de labo.
// One file, no build step: Obsidian loads main.js as it is.
//
// Ground rule: the lab vault is mounted over SMB through a VPN, and every file opened
// costs a network round trip. So the plugin decides on what Obsidian keeps in memory
// (file list, metadataCache) and opens on disk only the note it changes.
//
// Note convention: each item is a note, stored by
// Storage (unit), Level (shelf), Box and Position (place in the box). A cell stock
// is a note Type: Cell stock, linked to its cell line by Cell line.
// Ideas taken from Xook (https://github.com/HIUWAHWONG/Xook, MIT, (c) 2026 Xiaohua Huang):
// search across all storage, suggested places. The code is rewritten, not copied.

const { Plugin, TFile, ItemView, Modal, FuzzySuggestModal, AbstractInputSuggest, Setting, PluginSettingTab, Notice, normalizePath, stringifyYaml, debounce, setIcon, addIcon, getIcon, Menu, parseYaml } = require('obsidian');

// All property names are here, to change them in one place.
const P = {
  type: 'Type', nom: 'Name', storage: 'Storage', level: 'Level', box: 'Box', position: 'Position',
  stock: 'Stock', owner: 'Owner', ligne: 'Cell line', cree: 'Created',
};
const NIVEAUX = [P.storage, P.level, P.box];
const TYPE_LIGNEE = 'Cell';
const TYPE_LOT = 'Cell stock';

// ---------------------------------------------------------------------------
// Pure logic: nothing from Obsidian here; test.mjs checks it.
// ---------------------------------------------------------------------------

// A property can be a text, a number or a list (GAPDH is in two boxes).
const liste = (v) => (Array.isArray(v) ? v : [v]).filter((x) => x != null && String(x).trim() !== '').map((x) => String(x).trim());
const liste_ = (v) => liste(v).join(', ');
const ordreNaturel = (a, b) => a.localeCompare(b, 'fr', { numeric: true });

// notes: [{ chemin, nom, fm }] → Map Storage → Map Level → Map Box → [note]. A note with
// none of the three levels is not stored; a missing level shows as "—".
function rangement(notes) {
  const arbre = new Map();
  const sous = (m, k) => { if (!m.has(k)) m.set(k, new Map()); return m.get(k); };
  for (const n of notes) {
    const [s, l, b] = NIVEAUX.map((k) => liste(n.fm[k]));
    if (!s.length && !l.length && !b.length) continue;
    for (const vs of s.length ? s : ['—']) for (const vl of l.length ? l : ['—']) for (const vb of b.length ? b : ['—']) {
      const boite = sous(sous(arbre, vs), vl);
      if (!boite.has(vb)) boite.set(vb, []);
      boite.get(vb).push(n);
    }
  }
  return arbre;
}

// Empty containers kept in the settings ({ s, l, b }): drawn before any note is in them.
function ajouterVides(arbre, vides) {
  for (const { s, l, b } of vides || []) {
    if (!arbre.has(s)) arbre.set(s, new Map());
    const m = arbre.get(s); if (!m.has(l)) m.set(l, new Map());
    if (!m.get(l).has(b)) m.get(l).set(b, []);
  }
  return arbre;
}

// Zone order: `nom` is put just before `avant` (zones are drawn in this order, side by side when they fit).
const deplacerZone = (zones, nom, avant) => {
  const z = zones.filter((x) => x !== nom), i = z.indexOf(avant);
  z.splice(i < 0 ? z.length : i, 0, nom); return z;
};

// Tags of a note, without "#" (tags or Tags, list or comma-separated text).
const tagsDe = (fm) => [...liste(fm?.tags), ...liste(fm?.Tags)].flatMap((x) => String(x ?? '').split(',')).map((x) => x.trim().replace(/^#/, '')).filter(Boolean);
// The search looks in the name, tags, box, shelf, storage unit or type.
// Search: every word must match. A word "#Antibody" keeps only notes
// with that tag (or a sub-tag, Antibody/…); a number alone is the item's Number, exactly.
function filtrer(notes, texte, tag) {
  const mots = String(texte ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const tags = [...mots.filter((m) => m.startsWith('#')).map((m) => m.slice(1)), ...(tag ? [tag.toLowerCase()] : [])].filter(Boolean);
  const autres = mots.filter((m) => !m.startsWith('#'));
  if (!tags.length && !autres.length) return notes;
  return notes.filter((n) => {
    const tg = tagsDe(n.fm).map((g) => g.toLowerCase());
    if (!tags.every((x) => tg.some((g) => g === x || g.startsWith(x + '/')))) return false;
    const champs = [n.nom, n.fm[P.type], ...tg, ...NIVEAUX.flatMap((k) => liste(n.fm[k]))].map((v) => String(v ?? '').toLowerCase());
    return autres.every((m) => (/^\d+$/.test(m) ? liste(n.fm.Number).some((x) => String(x) === m) : champs.some((v) => v.includes(m))));
  });
}

// Values already written in the vault for a property: the suggestions of the forms,
// so that everyone writes "Freezer-D" the same way.
function valeursConnues(fms, cle) {
  return [...new Set(fms.flatMap((fm) => liste(fm?.[cle])))].sort(ordreNaturel);
}

// ----- Box grids -----
// Commercial containers, columns × rows (sources in the README). Each box's container is
// chosen in the storage map; the choice is kept in the settings, box by box.
const CONTENANTS = {
  'boite-81': { nom: 'Cryo box, 81 places (9 × 9)', format: '9x9' },
  'boite-100': { nom: 'Cryo box, 100 places (10 × 10)', format: '10x10' },
  'boite-25': { nom: 'Cryo box, 25 places (5 × 5)', format: '5x5' },
  'bloc-12': { nom: 'Cooling block, 12 places (4 × 3)', format: '4x3' },
  'bloc-20': { nom: 'Cooling block, 20 places (5 × 4)', format: '5x4' },
  'bloc-32': { nom: 'Cooling block, 32 places (8 × 4)', format: '8x4' },
  'plaque-96': { nom: '96-well plate (12 × 8)', format: '12x8' },
  'plaque-384': { nom: '384-well plate (24 × 16)', format: '24x16' },
  'boite-simple': { nom: 'Simple box, no places', format: null },
  sachet: { nom: 'Little bag, no places', format: null },
  // Custom sizes: columns × rows are asked and kept as "portoir:5x4" or "boite:7x7".
  portoir: { nom: 'Custom rack (choose its size)…', format: null, perso: 'Custom rack' },
  boite: { nom: 'Custom box (choose its size)…', format: null, perso: 'Custom box' },
  liste: { nom: 'Plain list, no grid', format: null },
};
const CONTENANT_DEFAUT = 'boite-81'; // the most common cryo box
const LETTRES = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
// "12x8" = 12 columns, 8 rows. Unreadable → null.
function lireFormat(texte) {
  const m = /(\d+)\s*[x×]\s*(\d+)/i.exec(String(texte ?? ''));
  return m ? { colonnes: Math.min(+m[1], 26), lignes: Math.min(+m[2], 26) } : null;
}
// Container chosen for the box; with no choice, a box whose name contains "box" is an
// 81-place box, the others stay a list.
function contenantDe(nom, choix) {
  const c = choix?.[nom];
  if (CONTENANTS[c] || (/^(portoir|boite):/.test(c) && lireFormat(c))) return c;
  return /box/i.test(nom) ? CONTENANT_DEFAUT : 'liste';
}
const formatDeBoite = (nom, choix) => { const c = contenantDe(nom, choix); return lireFormat(CONTENANTS[c] ? CONTENANTS[c].format : c); };
// "B3" → row 1, column 2; "12" → counted left to right, row by row. Outside the grid → null.
function caseDe(position, fmt) {
  const p = String(position ?? '').trim().toUpperCase();
  let l, c;
  const m = /^([A-Z])\s*(\d+)$/.exec(p);
  if (m) { l = LETTRES.indexOf(m[1]); c = +m[2] - 1; }
  else if (/^\d+$/.test(p)) { const n = +p - 1; l = Math.floor(n / fmt.colonnes); c = n % fmt.colonnes; }
  else return null;
  return l >= 0 && l < fmt.lignes && c >= 0 && c < fmt.colonnes ? { ligne: l, colonne: c } : null;
}

// Gear icon copied from Plasmidian (path and stroke style), so both plugins look alike.
const ROUE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';

// ----- Meubles -----
// Each Storage is drawn by its type, with its named shelves from top to bottom (settings).
const TYPES_MEUBLE = {
  'freezer-20': { formes: true, nom: 'Freezer −20 °C', parties: [{ titre: 'Freezer', temp: '−20 °C' }] },
  'freezer-80': { formes: true, nom: 'Freezer −80 °C', parties: [{ titre: 'Freezer', temp: '−80 °C' }] },
  fridge: { nom: 'Fridge 4 °C', parties: [{ titre: 'Fridge', temp: '4 °C' }] },
  combi: { nom: 'Fridge (top) and freezer (bottom)', parties: [{ titre: 'Fridge', temp: '4 °C' }, { titre: 'Freezer', temp: '−20 °C' }] },
  azote: { forme: 'horizontal', nom: 'Liquid nitrogen tank', parties: [{ titre: 'Tank', temp: '−196 °C' }] },
  etagere: { nom: 'Shelf (room temperature)', parties: [{ titre: 'Shelf', temp: 'RT' }] },
  hotte: { nom: 'Fume hood or ventilated cabinet', parties: [{ titre: 'Cabinet', temp: 'RT' }] },
};
function typeParDefaut(nom) {
  const n = String(nom).toLowerCase();
  if (/-80|minus.?80/.test(n)) return 'freezer-80';
  if (/nitrogen|azote|\bln2?\b/.test(n)) return 'azote';
  if (/fume|hotte|cabinet/.test(n)) return 'hotte';
  if (/fridge|frigo|réfrig/.test(n)) return 'fridge';
  if (/freezer|congél/.test(n)) return 'freezer-20';
  return 'etagere';
}
// cfg: { type, niveaux: [top → bottom], niveauxBas: [...] (freezer of a combined unit) }; vus: shelves
// found in the notes (Set). A shelf written in a note but missing from the settings is added at the end,
// so nothing disappears from the drawing. "Door…" shelves go in the door.
function planDuMeuble(nom, cfg, vus) {
  const type = TYPES_MEUBLE[cfg?.type] ? cfg.type : typeParDefaut(nom);
  const listes = [cfg?.niveaux, cfg?.niveauxBas].map((l) => liste(l));
  const prevus = new Set(listes.flat());
  const parties = TYPES_MEUBLE[type].parties.map((p, i) => ({ ...p, niveaux: [...(listes[i] || [])], porte: [] }));
  // A door belongs to the fridge (top of a combined unit); another shelf goes to the bottom.
  for (const v of [...vus].sort(ordreNaturel)) if (!prevus.has(v)) parties[/^door/i.test(v) ? 0 : parties.length - 1].niveaux.push(v);
  // A line "-" (or "- title") starts a new column of racks on the right: "A1…A4 / - / B1…B4" puts
  // B1 to the right of A1, like the door of a fridge. Empty columns (doors moved out) are dropped.
  for (const p of parties) {
    p.saisie = [...p.niveaux]; // as typed, separators kept (set-up window)
    p.porte = p.niveaux.filter((x) => /^door/i.test(x));
    p.colonnes = [{ titre: '', niveaux: [] }];
    for (const x of p.niveaux) {
      const sep = /^-+(?:\s+(.*))?$/.exec(x);
      if (sep) p.colonnes.push({ titre: (sep[1] || '').trim(), niveaux: [] });
      else if (!/^door/i.test(x)) p.colonnes.at(-1).niveaux.push(x);
    }
    p.colonnes = p.colonnes.filter((c) => c.niveaux.length);
    p.niveaux = p.colonnes.flatMap((c) => c.niveaux);
  }
  // Shape of a freezer: upright (levels stacked, long horizontal racks) or chest (racks side by side).
  // A nitrogen tank is always drawn like a chest: vertical racks side by side, boxes stacked in each.
  const forme = TYPES_MEUBLE[type].forme || (TYPES_MEUBLE[type].formes && cfg?.forme === 'horizontal' ? 'horizontal' : 'vertical');
  const libelle = TYPES_MEUBLE[type].nom + (TYPES_MEUBLE[type].formes ? (forme === 'horizontal' ? ', chest' : ', upright') : '');
  return { nom, type, forme, libelle, parties };
}

// A tube's card: its non-empty properties, in the note's order (no tags nor creation dates).
const CACHEES = new Set(['tags', 'Tags', 'aliases', 'cssclasses', 'Created', 'authors', 'Stock level']); // Stock level: shown as a gauge
function proprietesAffichees(fm) {
  return Object.entries(fm || {}).filter(([k, v]) => !CACHEES.has(k) && liste(v).some((x) => String(x).trim() !== ''))
    .map(([k, v]) => [k, liste(v).map((x) => String(x).replace(/^\[\[(.*?)(\|.*)?\]\]$/, '$1')).join(', ')]);
}
// Remaining stock in % (property "Stock level", 0-100); null when not filled in.
const NIVEAU = 'Stock level';
const niveauDe = (fm) => { const v = liste(fm?.[NIVEAU])[0]; const x = Number(v); return v == null || v === '' || !Number.isFinite(x) ? null : Math.max(0, Math.min(100, x)); };

// Gauge to drag: the value is written in the note when the slider is released.
function jauge(el, n, ecrire) {
  const ligne = el.createDiv('labm-jauge');
  ligne.createSpan({ text: 'Stock level', cls: 'labm-discret' });
  const r = ligne.createEl('input', { type: 'range', attr: { min: '0', max: '100', step: '5', 'aria-label': `Stock level of ${n.nom}` } });
  const v = niveauDe(n.fm);
  r.value = String(v ?? 100);
  if (v == null) r.addClass?.('labm-vide');
  const lu = ligne.createSpan({ text: v == null ? 'not set' : `${v} %`, cls: 'labm-pos' });
  // The value is written in the colour of its place on the gauge (red ≤ 20, green ≥ 80).
  const teinte = (x) => { for (const c of ['labm-bas', 'labm-moyen', 'labm-haut']) lu.removeClass?.(c); lu.addClass?.(x <= 20 ? 'labm-bas' : x >= 80 ? 'labm-haut' : 'labm-moyen'); };
  if (v != null) teinte(v);
  r.oninput = () => { lu.setText?.(`${r.value} %`); r.removeClass?.('labm-vide'); teinte(Number(r.value)); };
  r.onchange = () => ecrire(Number(r.value));
}

function remplirFiche(el, n, place, ecrire, utiliser) {
  el.empty();
  el.createEl('h5', { text: n.nom });
  el.createDiv({ cls: 'labm-discret', text: `Place ${place}` });
  if (ecrire && NIVEAU in (n.fm || {})) jauge(el, n, ecrire);
  // "Use one": one tube less in Stock, written in the note (and so in the activity log).
  if (utiliser && unDeMoins(n.fm?.[P.stock])) el.createEl('button', { text: `Use one (${liste(n.fm[P.stock]).join(', ')})`, cls: 'labm-utiliser' }).onclick = () => utiliser();
  const t = el.createEl('table', { cls: 'labm-table' });
  for (const [k, v] of proprietesAffichees(n.fm)) { const tr = t.createEl('tr'); tr.createEl('td', { text: k, cls: 'labm-discret' }); tr.createEl('td', { text: v }); }
}

// ----- Moves (drag and drop) -----
// Front matter changes for an item moved from box `de` to `vers` = { s, l, b, position }.
// b null: put on the shelf, outside any box. undefined = property removed. "—" = missing level.
// An item in two boxes (GAPDH) changes only the box it comes from.
function deplacementObjet(fm, de, vers) {
  const boites = liste(fm[P.box]);
  const ch = { [P.storage]: vers.s, [P.level]: vers.l, [P.position]: vers.position == null ? undefined : String(vers.position) };
  if (vers.b == null) ch[P.box] = undefined;
  else if (boites.length > 1 && boites.includes(de?.b)) ch[P.box] = boites.map((x) => (x === de.b ? vers.b : x));
  else ch[P.box] = vers.b;
  for (const k of [P.storage, P.level, P.box]) if (ch[k] === '—') ch[k] = undefined;
  return ch;
}
// A box moved to another shelf: each item keeps its box and its place.
const deplacementBoite = (vers) => ({ [P.storage]: vers.s === '—' ? undefined : vers.s, [P.level]: vers.l === '—' ? undefined : vers.l });
// Storage value after a unit is renamed (a list keeps its other entries).
const renommage = (v, ancien, nouveau) => (Array.isArray(v) ? v.map((x) => (x === ancien ? nouveau : x)) : v === ancien ? nouveau : v);
function appliquer(fm, ch) { for (const [k, v] of Object.entries(ch)) { if (v === undefined) delete fm[k]; else fm[k] = v; } }
// What to write back to undo a change: the old value of every property that changed (undefined = it did not exist).
const pareil = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function differences(avant, apres) {
  const r = {};
  for (const k of new Set([...Object.keys(avant), ...Object.keys(apres)])) if (!pareil(avant[k], apres[k])) r[k] = avant[k];
  return r;
}

// ----- Activity log: one line per action, one note per month (Activity log/2026-12.md) -----
// Who: the name in the configuration folder (.obsidian-Jane → Jane), else the computer's user.
const nomUtilisateur = (configDir, secours) => /^\.obsidian[-_. ]+(.+)$/.exec(configDir || '')?.[1] || secours || 'unknown';
const court = (v) => { const t = v == null ? '' : Array.isArray(v) ? v.join(', ') : typeof v === 'object' ? JSON.stringify(v) : String(v); return t.length > 40 ? `${t.slice(0, 39)}…` : t; };
// What changed in the properties: "Position: I5 → I6", "Box removed", "Lot: 12".
function changementsFm(avant = {}, apres = {}) {
  return [...new Set([...Object.keys(avant), ...Object.keys(apres)])].filter((k) => !pareil(avant[k], apres[k]))
    .map((k) => (!(k in apres) ? `${k} removed` : !(k in avant) || avant[k] == null ? `${k}: ${court(apres[k])}` : `${k}: ${court(avant[k])} → ${court(apres[k])}`));
}
// ----- Shared vault: conflicts -----
// The YAML between the --- lines at the top of a note, or null.
const enteteYaml = (texte) => /^---\r?\n([\s\S]*?)\r?\n---/.exec(texte || '')?.[1] ?? null;
// A date to the second, in local time: 2026-12-20 14:32:07.
function dateSeconde(ms) {
  const d = new Date(ms), p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
// The rows of the conflict window: each property a colleague changed (seen ≠ disk) or that this
// write changes (disk ≠ mine). conflit: both at once.
function lignesConflit(vu, disque, mien) {
  const val = (v) => (v == null || v === '' ? '—' : court(v));
  return [...new Set([...Object.keys(vu), ...Object.keys(disque), ...Object.keys(mien)])]
    .filter((k) => !pareil(vu[k], disque[k]) || !pareil(disque[k], mien[k]))
    .map((k) => ({ cle: k, vu: val(vu[k]), disque: val(disque[k]), mien: val(mien[k]), conflit: !pareil(vu[k], disque[k]) && !pareil(disque[k], mien[k]) }));
}

// Puts one event in the waiting batch. e: { action, chemin, ancien?, avant?, apres?, dossier? }
// The same note written several times in one batch is one line: first "before", last "after".
function fusionner(tampon, e) {
  if (e.action === 'renamed' || e.action === 'moved') {
    const deja = tampon.find((x) => x.chemin === e.ancien && x.action === 'created');
    for (const x of tampon) if (x.chemin === e.ancien) x.chemin = e.chemin; // the link of an earlier line follows the note
    if (deja) return tampon;
  }
  if (e.action === 'modified') {
    const deja = tampon.find((x) => x.chemin === e.chemin && (x.action === 'modified' || x.action === 'created'));
    if (deja?.action === 'created') return tampon;
    if (deja) { deja.apres = e.apres; deja.texte ||= e.texte; return tampon; }
  }
  if (e.action === 'deleted') {
    const cree = tampon.some((x) => x.chemin === e.chemin && x.action === 'created');
    tampon = tampon.filter((x) => x.chemin !== e.chemin);
    if (cree) return tampon;
  }
  tampon.push(e);
  return tampon;
}
const lienJournal = (e) => {
  if (e.action === 'deleted' || e.dossier) return `\`${e.chemin}${e.dossier ? '/' : ''}\``;
  const base = e.chemin.split('/').pop();
  return `[[${e.chemin.replace(/\.md$/, '')}|${base.replace(/\.md$/, '')}]]`;
};
function detailJournal(e) {
  const dossierDe = (c) => c.split('/').slice(0, -1).join('/') || '/';
  if (e.action === 'moved') return `from ${dossierDe(e.ancien)}`;
  if (e.action === 'renamed') return `was "${e.ancien.split('/').pop().replace(/\.md$/, '')}"`;
  if (e.action === 'overwrote') { const c = changementsFm(e.avant, e.apres); return `the version saved on ${e.version}${c.length ? ` (${c.join('; ')})` : ''}`; }
  if (e.action !== 'modified') return '';
  const c = e.avant && e.apres ? changementsFm(e.avant, e.apres) : [];
  return c.length ? c.join('; ') : 'text edited';
}
// The lines added to the month's note. One action on several notes in one batch = one line,
// with the notes listed under it.
function texteJournal(quand, qui, tampon) {
  const p = (x) => String(x).padStart(2, '0');
  const tete = `- ${quand.getFullYear()}-${p(quand.getMonth() + 1)}-${p(quand.getDate())} ${p(quand.getHours())}:${p(quand.getMinutes())} · ${qui} ·`;
  const avec = (e) => { const d = detailJournal(e); return `${lienJournal(e)}${d ? ` — ${d}` : ''}`; };
  const groupes = new Map();
  for (const e of tampon) groupes.set(e.action, [...(groupes.get(e.action) || []), e]);
  return [...groupes].map(([action, es]) => (es.length === 1 ? `${tete} ${action} ${avec(es[0])}\n`
    : `${tete} ${action} ${es.length} items\n${es.map((e) => `\t- ${avec(e)}\n`).join('')}`)).join('');
}
// Merge: an entry is a line "- YYYY-MM-DD HH:MM · …" with the indented lines of its notes.
// clean: the file holds nothing else, so it can be merged and thrown away without loss.
function lireJournal(texte) {
  const m = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(texte);
  const tete = m ? m[0] : '', entrees = []; let propre = true;
  for (const ligne of texte.slice(tete.length).replace(/\r/g, '').split('\n')) {
    if (!ligne.trim()) continue;
    if (/^\s/.test(ligne) && entrees.length) entrees[entrees.length - 1] += `\n${ligne}`;
    else { if (!dateJournal(ligne)) propre = false; entrees.push(ligne); }
  }
  return { tete, entrees, propre };
}
const dateJournal = (e) => /^- (\d{4}-\d\d-\d\d \d\d:\d\d)/.exec(e)?.[1] ?? '';
// Union of two logs, sorted by date: an entry on both sides is kept once, an entry twice on one
// side (same minute, same action) stays twice. Nothing is ever removed.
function fusionnerJournaux(a, b) {
  const A = lireJournal(a), B = lireJournal(b), reste = new Map();
  for (const e of A.entrees) reste.set(e, (reste.get(e) || 0) + 1);
  const ajout = [];
  for (const e of B.entrees) { const n = reste.get(e) || 0; if (n) reste.set(e, n - 1); else ajout.push(e); }
  const toutes = [...A.entrees, ...ajout].map((e, i) => ({ e, i, d: dateJournal(e) }));
  toutes.sort((x, y) => (x.d < y.d ? -1 : x.d > y.d ? 1 : x.i - y.i));
  return (A.tete || B.tete) + toutes.map((x) => `${x.e}\n`).join('');
}
const TETE_JOURNAL = '---\ntags:\n  - lab-memory\n---\n';
const moisJournal = (quand) => `${quand.getFullYear()}-${String(quand.getMonth() + 1).padStart(2, '0')}`;

// ----- Archive: an item that is used up or thrown away is moved, never deleted -----
// <archive folder>/<its old path>, so Restore knows where it goes back. Storage, Level, Box and Position
// stay in the note: we still know where it was. Bases filter by folder, so they leave it out.
// Folders of the vault, changed in the settings (these are the defaults of a new vault).
const DOSSIERS_DEFAUT = { commandes: 'Orders', archives: 'Archives', icones: 'Lab manager/Icons', formats: '' }; // formats: empty = <templates>/Order formats
const D = { ...DOSSIERS_DEFAUT };
const ARCHIVE = 'Archived';
const estArchive = (chemin) => chemin.startsWith(`${D.archives}/`);
const cheminArchive = (chemin) => `${D.archives}/${chemin}`;
const cheminRestaure = (chemin) => chemin.slice(D.archives.length + 1);
// A free name: "note.md", then "note (1).md"… existe(chemin) answers from Obsidian's memory.
function cheminLibre(chemin, existe) {
  if (!existe(chemin)) return chemin;
  const i = chemin.lastIndexOf('.'), base = chemin.slice(0, i), ext = chemin.slice(i);
  for (let k = 1; ; k++) if (!existe(`${base} (${k})${ext}`)) return `${base} (${k})${ext}`;
}

// ----- Opening and expiry dates (properties "Opened" and "Expiry date", YYYY-MM-DD) -----
const OUVERT = 'Opened', PEREMPTION = 'Expiry date', BIENTOT = 30; // days
const jourDe = (v) => { const x = v instanceof Date ? v.toISOString() : liste(v)[0]; return /^\d{4}-\d{2}-\d{2}/.test(x || '') ? x.slice(0, 10) : null; };
// 'expired', 'soon' (within BIENTOT days) or null. Dates are compared as text: YYYY-MM-DD sorts like time.
function peremption(fm, aujourdhui) {
  const j = jourDe(fm?.[PEREMPTION]);
  if (!j) return null;
  if (j < aujourdhui) return 'expired';
  const d = new Date(`${aujourdhui}T12:00:00`); d.setDate(d.getDate() + BIENTOT);
  return j <= d.toISOString().slice(0, 10) ? 'soon' : null;
}

// Search results with their place: one line per place (an item in two boxes gives two lines);
// a match stored nowhere gets one line with an empty place. Sorted by place, then by name.
function lieuxTrouves(notes) {
  const r = [];
  for (const n of notes) {
    const [s, l, b] = NIVEAUX.map((k) => liste(n.fm[k]));
    const pos = liste(n.fm[P.position])[0];
    if (!s.length && !l.length && !b.length) { r.push({ n }); continue; }
    for (const vs of s.length ? s : [null]) for (const vl of l.length ? l : [null]) for (const vb of b.length ? b : [null]) r.push({ n, s: vs, l: vl, b: vb, position: pos == null ? undefined : String(pos) });
  }
  const cle = (x) => [x.s, x.l, x.b].map((v) => v ?? '\uffff').join('\u0000');
  return r.sort((a, c) => ordreNaturel(cle(a), cle(c)) || ordreNaturel(a.n.nom, c.n.nom));
}

// ----- Room layout (plugin settings only, never written in the notes) -----
// Zones (rooms, benches…) in order; each unit has a zone in reglages.meubles[nom].zone and a
// rank in reglages.ordre. A unit without a known zone is "not in a zone" (zone null).
// Inside a zone the units are sorted automatically: grouped by type, in the zone's order of types
// (ordreTypes, by default the order of TYPES_MEUBLE), then by name. Only the order of the types is chosen.
const typeDuMeuble = (r, n) => (TYPES_MEUBLE[r.meubles?.[n]?.type] ? r.meubles[n].type : typeParDefaut(n));
const typesDeZone = (r, zone) => { const t = liste(r.ordreTypes?.[zone ?? '']).filter((x) => TYPES_MEUBLE[x]); return [...t, ...Object.keys(TYPES_MEUBLE).filter((x) => !t.includes(x))]; };
function disposition(noms, r) {
  const zones = liste(r.zones);
  const zoneDe = (n) => (zones.includes(r.meubles?.[n]?.zone) ? r.meubles[n].zone : null);
  return [null, ...zones].map((zone) => {
    const types = typesDeZone(r, zone), rang = (n) => types.indexOf(typeDuMeuble(r, n));
    return { zone, meubles: [...noms].filter((n) => zoneDe(n) === zone).sort((a, b) => rang(a) - rang(b) || ordreNaturel(a, b)) };
  });
}
// Settings after a unit is dropped in a zone, before the unit `avant` (or at the end of the zone).
// A unit dropped in a zone joins it; dropped on a unit of another type, its whole type goes before that type.
function placerMeuble(r, noms, nom, zone, avant) {
  const meubles = { ...r.meubles, [nom]: { ...(r.meubles?.[nom] || {}), zone: zone ?? undefined } };
  const t = typeDuMeuble(r, nom), ta = avant && avant !== nom ? typeDuMeuble(r, avant) : null;
  if (!ta || ta === t) return { ...r, meubles };
  const types = typesDeZone(r, zone).filter((x) => x !== t);
  types.splice(types.indexOf(ta), 0, t);
  return { ...r, meubles, ordreTypes: { ...r.ordreTypes, [zone ?? '']: types } };
}
// The order of types in a zone, with one type swapped with its neighbour among the types present (sens −1 up, +1 down).
function deplacerType(r, zone, presents, type, sens) {
  const j = presents.indexOf(type) + sens;
  if (j < 0 || j >= presents.length) return r;
  const types = typesDeZone(r, zone), a = types.indexOf(type), b = types.indexOf(presents[j]);
  [types[a], types[b]] = [types[b], types[a]];
  return { ...r, ordreTypes: { ...r.ordreTypes, [zone ?? '']: types } };
}
// A zone renamed (nouveau given) or removed (nouveau null: its units are no longer in a zone).
function changerZone(r, ancien, nouveau) {
  const meubles = Object.fromEntries(Object.entries(r.meubles || {}).map(([k, c]) => [k, c.zone === ancien ? { ...c, zone: nouveau ?? undefined } : c]));
  const zones = nouveau == null ? liste(r.zones).filter((z) => z !== ancien) : liste(r.zones).map((z) => (z === ancien ? nouveau : z));
  const { [ancien]: image, ...plans } = r.plans || {};
  if (image && nouveau != null) plans[nouveau] = image; // a removed zone loses its floor plan, not its units
  const { [ancien]: types, ...ordreTypes } = r.ordreTypes || {};
  if (types && nouveau != null) ordreTypes[nouveau] = types;
  return { ...r, zones, meubles, plans, ordreTypes };
}
// A unit's place on its zone's floor plan, in % of the picture (x from the left, y from the top); null removes it.
function placerSurPlan(r, nom, lieu) {
  const { lieu: _, ...cfg } = r.meubles?.[nom] || {};
  return { ...r, meubles: { ...r.meubles, [nom]: lieu ? { ...cfg, lieu: { x: Math.round(Math.min(100, Math.max(0, lieu.x)) * 10) / 10, y: Math.round(Math.min(100, Math.max(0, lieu.y)) * 10) / 10 } } : cfg } };
}

// Name of a place to write in the note: a number if the box is already numbered that way
// (enzymes, plasmids), else letter and number (B3).
// How many places an item takes in a box, read from Stock: "3 tubes" in a box, "7 aliquots" in an
// aliquot box (its name says "aliquot"). Nothing readable: one place.
function tubesDe(fm, boite) {
  const motif = /aliquot/i.test(boite || '') ? /(\d+)\s*aliquot/i : /(\d+)\s*tubes?\b/i;
  for (const v of liste(fm[P.stock])) { const m = motif.exec(v); if (m) return Math.max(1, +m[1]); }
  return 1;
}
function nomDePlace(ligne, colonne, fmt, objets) {
  const numerote = objets.some((n) => /^\d+$/.test(liste(n.fm[P.position])[0] || ''));
  return numerote ? String(ligne * fmt.colonnes + colonne + 1) : `${LETTRES[ligne]}${colonne + 1}`;
}

const nomDeFichier = (s) => String(s ?? '').replace(/[\\/:*?"<>|#^[\]]/g, '-').trim();

// The stock "U2OS WT (ATCC) — Liquid Nitrogen"; if it exists, the date is added, then a number.
function nomDuLot(lignee, storage, date, existe) {
  const base = nomDeFichier(`${lignee} — ${storage || 'lot'}`);
  if (!existe(base)) return base;
  for (let i = 1; ; i++) { const n = `${base} ${date}${i > 1 ? ` (${i})` : ''}`; if (!existe(n)) return n; }
}

// ----- New item from a template -----
// The form shows the template's properties (bookkeeping ones are filled automatically).
const AUTO = new Set(['tags', 'Tags', 'Created', 'authors', 'Type']);
const champsDuModele = (fm) => Object.keys(fm || {}).filter((k) => !AUTO.has(k));
// Front matter of the new note: template order kept, lists split on commas, empty fields kept
// empty (like a note made from the template by hand), Created and authors filled.
function objetDepuisModele(modele, valeurs, { date, auteur }) {
  const fm = {};
  for (const [k, v0] of Object.entries(modele)) {
    const brut = valeurs[k], s = Array.isArray(brut) ? brut.join(',') : String(brut ?? '').trim();
    if (k === 'Created') fm[k] = date;
    else if (k === 'authors') fm[k] = auteur ? [auteur] : null;
    else if (k === 'tags' || k === 'Tags' || k === 'Type') fm[k] = Array.isArray(v0) ? v0.filter((x) => String(x ?? '').trim()) : v0;
    else if (!s) fm[k] = Array.isArray(v0) ? [] : null;
    else if (Array.isArray(v0)) fm[k] = Array.isArray(brut) ? brut.map((x) => String(x).trim()).filter(Boolean) : s.split(',').map((x) => x.trim()).filter(Boolean);
    else if ((k === 'Number' || k === 'Stock level') && /^\d+(\.\d+)?$/.test(s)) fm[k] = Number(s);
    else fm[k] = s;
  }
  return fm;
}
// Next free number among notes of the same Type (max + 1).
const prochainNumero = (fms, type) => 1 + Math.max(0, ...fms.filter((f) => f[P.type] === type).flatMap((f) => liste(f.Number)).map(Number).filter(Number.isFinite));
// Deepest folder holding most notes of this Type (e.g. Material/Antibodies/Content): one stray
// note elsewhere does not pull new notes to the vault root. A Type found nowhere gives ''.
function dossierDuType(notes, type) {
  let dirs = notes.filter((n) => n.fm[P.type] === type).map((n) => n.chemin.split('/').slice(0, -1));
  const total = dirs.length, chemin = [];
  for (let i = 0; ; i++) {
    const c = new Map();
    for (const d of dirs) if (d.length > i) c.set(d[i], (c.get(d[i]) || 0) + 1);
    const [seg, nb] = [...c.entries()].sort((a, b) => b[1] - a[1])[0] || [];
    if (!seg || nb * 2 <= total) return chemin.join('/');
    chemin.push(seg); dirs = dirs.filter((d) => d[i] === seg);
  }
}

// Templater import scripts of the templates folder ("Import Antibody from RRID", "Import Primers
// from CSV") offered for the Type named in their title (plural accepted).
const importsPour = (type, fichiers) => fichiers.filter((f) => /^import\b/i.test(f.basename) && f.basename.toLowerCase().includes(String(type).toLowerCase()));

// ----- Import of a table (CSV or Excel) into notes of one Type -----
// CSV: the separator is the one (; , or tab) found most in the first line; quotes as in Excel.
function lireCsv(texte) {
  texte = texte.replace(/^\uFEFF/, '');
  const premiere = texte.split(/\r?\n/)[0];
  const sep = [';', '\t', ','].sort((a, b) => premiere.split(b).length - premiere.split(a).length)[0];
  const lignes = [[]]; let c = '', guill = false;
  for (let i = 0; i < texte.length; i++) {
    const x = texte[i];
    if (guill) { if (x === '"' && texte[i + 1] === '"') { c += '"'; i++; } else if (x === '"') guill = false; else c += x; }
    else if (x === '"') guill = true;
    else if (x === sep) { lignes.at(-1).push(c); c = ''; }
    else if (x === '\n' || x === '\r') { if (x === '\r' && texte[i + 1] === '\n') i++; lignes.at(-1).push(c); c = ''; lignes.push([]); }
    else c += x;
  }
  lignes.at(-1).push(c);
  return tableau(lignes);
}
// A text file: UTF-8, else Windows-1252 (what Excel writes for "CSV" on Windows and older Macs).
function texteDeFichier(tampon) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(tampon); } catch { return new TextDecoder('windows-1252').decode(tampon); }
}
// Excel keeps computed numbers with binary noise (3.3000000000000003); it shows 15 significant digits.
const nombreExcel = (v) => (v !== '' && Number.isFinite(+v) ? String(+(+v).toPrecision(15)) : v);
// Excel (.xlsx): a zip of XML files. The first sheet is read with the browser's own inflate
// (DecompressionStream), so no library is needed. ponytail: dates stay Excel day numbers.
async function lireXlsx(tampon) {
  const u = new Uint8Array(tampon), dv = new DataView(tampon), dec = new TextDecoder();
  let e = u.length - 22; while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('not an Excel file (.xlsx).');
  const fichiers = {};
  for (let i = 0, p = dv.getUint32(e + 16, true); i < dv.getUint16(e + 10, true); i++) {
    const ln = dv.getUint16(p + 28, true);
    fichiers[dec.decode(u.subarray(p + 46, p + 46 + ln))] = { meth: dv.getUint16(p + 10, true), taille: dv.getUint32(p + 20, true), off: dv.getUint32(p + 42, true) };
    p += 46 + ln + dv.getUint16(p + 30, true) + dv.getUint16(p + 32, true);
  }
  const lire = async (nom) => {
    const f = fichiers[nom]; if (!f) return '';
    const debut = f.off + 30 + dv.getUint16(f.off + 26, true) + dv.getUint16(f.off + 28, true), data = u.subarray(debut, debut + f.taille);
    return f.meth === 0 ? dec.decode(data) : new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text();
  };
  const xml = (t) => t.replace(/&(lt|gt|quot|apos|amp|#x?[0-9a-f]+);/gi, (_, n) => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }[n.toLowerCase()] ?? String.fromCodePoint(n[1].toLowerCase() === 'x' ? parseInt(n.slice(2), 16) : +n.slice(1))));
  const textes = (t) => [...t.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => xml(m[1])).join('');
  const partages = [...(await lire('xl/sharedStrings.xml')).matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => textes(m[1]));
  // First tab of the workbook (its order is in workbook.xml), else the sheet file with the lowest number.
  const id = /<sheet\b[^>]*\br:id="([^"]+)"/.exec(await lire('xl/workbook.xml'))?.[1];
  const cible = id && new RegExp(`<Relationship\\b[^>]*\\bId="${id}"[^>]*\\bTarget="([^"]+)"|<Relationship\\b[^>]*\\bTarget="([^"]+)"[^>]*\\bId="${id}"`).exec(await lire('xl/_rels/workbook.xml.rels'));
  const premier = cible && (cible[1] || cible[2]).replace(/^\/?(xl\/)?/, 'xl/');
  const feuille = fichiers[premier] ? premier : Object.keys(fichiers).filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort(ordreNaturel)[0];
  if (!feuille) throw new Error('no sheet in this Excel file.');
  const lignes = [];
  for (const [, attrs, corps] of (await lire(feuille)).matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
    const ref = /\br="([A-Z]+)(\d+)"/.exec(attrs); if (!ref) continue;
    const col = [...ref[1]].reduce((n, l) => n * 26 + l.charCodeAt(0) - 64, 0) - 1, lig = +ref[2] - 1;
    const t = /\bt="(\w+)"/.exec(attrs)?.[1], v = /<v>([\s\S]*?)<\/v>/.exec(corps || '')?.[1];
    (lignes[lig] ??= [])[col] = t === 's' ? partages[+v] : t === 'inlineStr' ? textes(corps || '') : t === 'b' ? (v === '1' ? 'TRUE' : 'FALSE') : !t || t === 'n' ? nombreExcel(v ?? '') : xml(v ?? '');
  }
  return tableau(Array.from(lignes, (l) => Array.from(l || [], (x) => x ?? '')));
}
// First non-empty row = headers; empty rows are dropped; cells are trimmed.
function tableau(lignes) {
  const pleines = lignes.map((l) => l.map((c) => String(c ?? '').trim())).filter((l) => l.some(Boolean));
  const entetes = (pleines[0] || []).map((h, i) => h || `Column ${i + 1}`);
  return { entetes, lignes: pleines.slice(1).map((l) => entetes.map((_, i) => l[i] ?? '')) };
}
// Column proposed for each property: the one chosen last time for this Type, else the same name
// (case, spaces and signs ignored), else a name that contains the other one.
function correspondanceAuto(entetes, proprietes, memo = {}) {
  const net = (x) => String(x).toLowerCase().replace(/\([^)]*\)|\[[^\]]*\]/g, '').replace(/[^a-z0-9µ]/g, '');
  const r = {}, pris = new Set();
  const prendre = (p, h) => { if (h != null && !pris.has(h)) { r[p] = h; pris.add(h); } };
  for (const p of proprietes) if (entetes.includes(memo[p])) prendre(p, memo[p]);
  for (const p of proprietes) if (!(p in r)) prendre(p, entetes.find((h) => net(h) === net(p)));
  for (const p of proprietes) if (!(p in r) && net(p).length >= 4) prendre(p, entetes.find((h) => !pris.has(h) && net(h).length >= 4 && (net(h).includes(net(p)) || net(p).includes(net(h)))));
  return r;
}

// ----- QR code: byte mode, error correction M, after Nayuki's QR Code generator (MIT) -----
const QR_ECC = [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28];
const QR_BLOCS = [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49];
function qrModules(texte) {
  const data = [...new TextEncoder().encode(texte)];
  const bruts = (v) => { let r = (16 * v + 128) * v + 64; if (v >= 2) { const n = Math.floor(v / 7) + 2; r -= (25 * n - 10) * n - 55; if (v >= 7) r -= 36; } return Math.floor(r / 8); };
  const capacite = (v) => bruts(v) - QR_ECC[v] * QR_BLOCS[v];
  let v = 1;
  while (v <= 40 && 4 + (v < 10 ? 8 : 16) + data.length * 8 > capacite(v) * 8) v++;
  if (v > 40) throw new Error('text too long for a QR code');
  const bits = [], ajout = (x, n) => { for (let i = n - 1; i >= 0; i--) bits.push((x >>> i) & 1); };
  ajout(4, 4); ajout(data.length, v < 10 ? 8 : 16); for (const b of data) ajout(b, 8);
  const cap = capacite(v) * 8;
  ajout(0, Math.min(4, cap - bits.length)); ajout(0, (8 - (bits.length % 8)) % 8);
  for (let p = 0xec; bits.length < cap; p ^= 0xec ^ 0x11) ajout(p, 8);
  const octets = []; for (let i = 0; i < bits.length; i += 8) octets.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  // Reed-Solomon error correction, block by block, then interleaved.
  const mul = (x, y) => { let z = 0; for (let i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11d); z ^= ((y >>> i) & 1) * x; } return z; };
  const degre = QR_ECC[v], div = Array(degre).fill(0); div[degre - 1] = 1;
  for (let i = 0, racine = 1; i < degre; i++, racine = mul(racine, 2)) for (let j = 0; j < degre; j++) { div[j] = mul(div[j], racine); if (j + 1 < degre) div[j] ^= div[j + 1]; }
  const reste = (d) => { const r = Array(degre).fill(0); for (const b of d) { const f = b ^ r.shift(); r.push(0); div.forEach((c, i) => { r[i] ^= mul(c, f); }); } return r; };
  const nb = QR_BLOCS[v], courts = nb - (bruts(v) % nb), lgCourt = Math.floor(bruts(v) / nb), blocs = [];
  for (let i = 0, k = 0; i < nb; i++) { const d = octets.slice(k, k + lgCourt - degre + (i < courts ? 0 : 1)); k += d.length; const e = reste(d); if (i < courts) d.push(0); blocs.push(d.concat(e)); }
  const mots = []; for (let i = 0; i < blocs[0].length; i++) blocs.forEach((b, j) => { if (i !== lgCourt - degre || j >= courts) mots.push(b[i]); });
  // The matrix: finder, timing and alignment patterns, format and version bits, then the data.
  const t = 4 * v + 17, m = Array.from({ length: t }, () => Array(t).fill(false)), fixe = Array.from({ length: t }, () => Array(t).fill(false));
  const pose = (x, y, noir) => { m[y][x] = noir; fixe[y][x] = true; };
  for (let i = 0; i < t; i++) { pose(6, i, i % 2 === 0); pose(i, 6, i % 2 === 0); }
  for (const [x, y] of [[3, 3], [t - 4, 3], [3, t - 4]]) for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
    const d = Math.max(Math.abs(dx), Math.abs(dy)); if (x + dx >= 0 && x + dx < t && y + dy >= 0 && y + dy < t) pose(x + dx, y + dy, d !== 2 && d !== 4);
  }
  if (v > 1) {
    const n = Math.floor(v / 7) + 2, pas = Math.floor((v * 8 + n * 3 + 5) / (n * 4 - 4)) * 2, pos = [6];
    for (let p = t - 7; pos.length < n; p -= pas) pos.splice(1, 0, p);
    pos.forEach((x, i) => pos.forEach((y, j) => { if ((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0)) return; for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) pose(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1); }));
  }
  const bit = (x, i) => ((x >>> i) & 1) !== 0;
  // Format bits: level M (00) and the mask number, written twice.
  const format = (mat, masque) => {
    let r = masque; for (let i = 0; i < 10; i++) r = (r << 1) ^ ((r >>> 9) * 0x537);
    const f = ((masque << 10) | r) ^ 0x5412, mettre = (x, y, b) => { mat[y][x] = b; fixe[y][x] = true; };
    for (let i = 0; i <= 5; i++) mettre(8, i, bit(f, i));
    mettre(8, 7, bit(f, 6)); mettre(8, 8, bit(f, 7)); mettre(7, 8, bit(f, 8));
    for (let i = 9; i < 15; i++) mettre(14 - i, 8, bit(f, i));
    for (let i = 0; i < 8; i++) mettre(t - 1 - i, 8, bit(f, i));
    for (let i = 8; i < 15; i++) mettre(8, t - 15 + i, bit(f, i));
    mettre(8, t - 8, true);
  };
  format(m, 0); // reserves its places before the data
  if (v >= 7) {
    let r = v; for (let i = 0; i < 12; i++) r = (r << 1) ^ ((r >>> 11) * 0x1f25);
    const vb = (v << 12) | r;
    for (let i = 0; i < 18; i++) { const a = t - 11 + (i % 3), b = Math.floor(i / 3); pose(a, b, bit(vb, i)); pose(b, a, bit(vb, i)); }
  }
  let i = 0;
  for (let droite = t - 1; droite >= 1; droite -= 2) {
    if (droite === 6) droite = 5;
    for (let k = 0; k < t; k++) for (let j = 0; j < 2; j++) {
      const x = droite - j, y = ((droite + 1) & 2) === 0 ? t - 1 - k : k;
      if (!fixe[y][x] && i < mots.length * 8) { m[y][x] = bit(mots[i >>> 3], 7 - (i & 7)); i++; }
    }
  }
  // The 8 masks of the standard; the one with the lowest penalty is kept (easier to read for scanners).
  const masques = [(x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0, (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
    (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0, (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0];
  const penalite = (mat) => {
    let p = 0, noirs = 0;
    const lignes = [...mat.map((l) => l.map(Number).join('')), ...mat.map((_, x) => mat.map((l) => Number(l[x])).join(''))];
    for (const l of lignes) {
      for (const run of l.match(/0{5,}|1{5,}/g) || []) p += run.length - 2;
      const bord = `0000${l}0000`; for (let i = 0; i + 11 <= bord.length; i++) { const z = bord.slice(i, i + 11); if (z === '10111010000' || z === '00001011101') p += 40; }
    }
    for (let y = 0; y < t; y++) for (let x = 0; x < t; x++) { if (mat[y][x]) noirs++; if (x < t - 1 && y < t - 1 && mat[y][x] === mat[y][x + 1] && mat[y][x] === mat[y + 1][x] && mat[y][x] === mat[y + 1][x + 1]) p += 3; }
    return p + 10 * Math.floor(Math.abs(noirs * 20 - t * t * 10) / (t * t));
  };
  let meilleur = null, pMin = Infinity;
  masques.forEach((f, k) => {
    const mat = m.map((l, y) => l.map((b, x) => (!fixe[y][x] && f(x, y) ? !b : b)));
    format(mat, k);
    const p = penalite(mat); if (p < pMin) { pMin = p; meilleur = mat; }
  });
  return meilleur;
}
// The QR code as an SVG picture, with its white margin of 4 modules.
function qrSvg(texte) {
  const m = qrModules(texte), t = m.length + 8;
  const d = m.flatMap((ligne, y) => ligne.map((noir, x) => (noir ? `M${x + 4},${y + 4}h1v1h-1z` : ''))).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${t} ${t}" shape-rendering="crispEdges"><rect width="${t}" height="${t}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}

// ----- Lab home: what to reorder, latest events, order notes -----
// Items: notes with a Type, outside the templates and the orders.
const estObjet = (n, modeles) => !!n.fm?.[P.type] && !n.chemin.startsWith(`${modeles}/`) && !n.chemin.startsWith(`${D.commandes}/`);
// To reorder: stock under 20 % or expired; the emptiest first, then the oldest expiry.
function aRacheter(objets, aujourdhui) {
  return objets.map((n) => ({ n, niv: niveauDe(n.fm), per: peremption(n.fm, aujourdhui) }))
    .filter((x) => (x.niv != null && x.niv < 20) || x.per === 'expired')
    .sort((a, b) => (a.niv ?? 101) - (b.niv ?? 101) || ordreNaturel(a.n.nom, b.n.nom));
}
// Checks: two items written at the same place, or the same Reference in two items of one Type.
// An item in several boxes has no single place, so it is left out of the first check.
function incoherences(objets) {
  const groupes = (cles) => {
    const m = new Map();
    for (const n of objets) for (const k of cles(n)) { if (!m.has(k)) m.set(k, []); m.get(k).push(n); }
    return [...m].filter(([, g]) => g.length > 1).map(([cle, notes]) => ({ cle, notes })).sort((a, b) => ordreNaturel(a.cle, b.cle));
  };
  const place = (n) => {
    const s = liste(n.fm[P.storage])[0], b = liste(n.fm[P.box]), p = liste(n.fm[P.position])[0];
    return s && b.length === 1 && p ? [[s, liste(n.fm[P.level])[0] || '—', b[0], p.toUpperCase()].join(' › ')] : [];
  };
  const reference = (n) => { const t = liste(n.fm[P.type])[0]; return t ? [...new Set(liste(n.fm.Reference).map((r) => `${t} · ${r.replace(/\s+/g, '').toUpperCase()}`))] : []; };
  return { memePlace: groupes(place), memeReference: groupes(reference) };
}
// One tube used: "3 tubes" → "2 tubes" (also aliquots, vials, bottles); null when Stock gives no count.
function unDeMoins(stock) {
  const v = liste(stock), i = v.findIndex((x) => /\d+\s*(tube|aliquot|vial|bottle)s?\b/i.test(x));
  if (i < 0) return null;
  const nouveau = v[i].replace(/(\d+)(\s*)(tube|aliquot|vial|bottle)s?\b/i, (_, n, e, mot) => { const k = Math.max(0, n - 1); return `${k}${e}${mot}${k === 1 ? '' : 's'}`; });
  return Array.isArray(stock) ? v.map((x, j) => (j === i ? nouveau : x)) : nouveau;
}
// The k latest by a date (ms or YYYY-MM-DD text), newest first.
const recents = (notes, quand, k = 5) => notes.map((n) => ({ n, t: quand(n) })).filter((x) => x.t).sort((a, b) => (a.t < b.t ? 1 : a.t > b.t ? -1 : 0)).slice(0, k);
// An order note: Product, authors, Created and Status, then the fields of the order template
// (a template of the templates folder whose name contains "order", or the one chosen in the settings).
// Price and Quantity are numbers (they make the Total); another field is a number or a yes/no when
// its value in the template is one.
const DEMANDEE = 'Requested', ENVOYEE = 'Sent', RECUE = 'Received';
// A received order fills a new item: Name, Reference, Origin and Web page from the order, Stock level 100 %.
const depuisCommande = (fm) => ({ [P.nom]: liste_(fm.Product), Reference: liste_(fm.Reference), Origin: liste_(fm[O.vendeur]), 'Web page': liste_(fm.Link), [NIVEAU]: '100' });
const O = { statut: 'Status', vendeur: 'Vendor', qte: 'Quantity' };
const MODELE_COMMANDE = { Vendor: null, Reference: null, Quantity: 1, Price: null, Link: null }; // with no order template
const FIXES_COMMANDE = new Set(['Product', 'authors', 'Created', O.statut, 'tags', 'Tags', 'Type']);
const champsCommande = (modele) => Object.keys(modele).filter((k) => !FIXES_COMMANDE.has(k));
function noteDeCommande(v, { date, auteur, modele = MODELE_COMMANDE }) {
  const fm = { Product: String(v.Product ?? '').trim(), authors: v.authors || auteur || '', Created: date, [O.statut]: DEMANDEE };
  for (const k of champsCommande(modele)) {
    const s = String(v[k] ?? '').trim();
    if (!s) continue;
    fm[k] = typeof modele[k] === 'number' || k === 'Price' || k === O.qte ? Number(s.replace(',', '.')) : typeof modele[k] === 'boolean' ? /^(y|yes|oui|true|1)$/i.test(s) : s;
  }
  return { fm, nom: nomDeFichier([fm.authors, fm.Product, date].filter(Boolean).join('_')) }; // no author: Product_date
}

// ----- Export of orders as tab-separated text that pastes into a spreadsheet -----
const qteDe = (fm) => { const q = Number(liste(fm[O.qte])[0]); return Number.isFinite(q) && q > 0 ? q : 1; };
const totalDe = (fm) => { const p = Number(liste(fm.Price)[0]); return Number.isFinite(p) ? p * qteDe(fm) : null; };
const ligneTsv = (cases) => cases.map((c) => String(c ?? '').replace(/[\t\r\n]+/g, ' ')).join('\t');
const deuxDecimales = (x) => (x == null || x === '' || !Number.isFinite(Number(x)) ? '' : Number(x).toFixed(2));
// Filters of a format: {{order.Price:comma}} 35,15 · :number 35.15 · :date 26/11/2026 · :yesno Yes/No.
const FILTRES = {
  comma: (v) => deuxDecimales(v).replace('.', ','), number: deuxDecimales,
  date: (v) => { const j = jourDe(v); return j ? j.split('-').reverse().join('/') : ''; },
  yesno: (v) => (v === true ? 'Yes' : v === false ? 'No' : ''),
};
// An order format is a note: each line is a row, cells are separated by "|" (a Markdown table
// works, its --- line is skipped). A line with {{order.…}} is repeated for every order; the others
// come once. {{order.X}}: property X of the order (Total = Price × Quantity); {{all.X}}: the values
// of X across the orders; {{today}}, {{name}}, {{email}}, {{phone}}, {{service}}: from the settings.
function exportDepuisFormat(texte, commandes, ctx) {
  const corps = texte.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').replace(/\r/g, '').replace(/^\n+|\n+$/g, '');
  const valeur = (fm, cle) => (cle === 'Total' ? totalDe(fm) : cle === O.qte ? qteDe(fm) : fm[cle]);
  const remplir = (ligne, fm) => ligne.replace(/\{\{\s*([^}:]+?)\s*(?::\s*(\w+))?\s*\}\}/g, (_, nom, filtre) => {
    const [quoi, ...reste] = nom.split('.'), cle = reste.join('.');
    const v = quoi === 'order' ? valeur(fm || {}, cle) : quoi === 'all' ? [...new Set(commandes.flatMap((c) => liste(c[cle])))].join(', ') : ctx[quoi];
    return FILTRES[filtre] ? FILTRES[filtre](v) : Array.isArray(v) ? v.join(', ') : String(v ?? '');
  });
  const cases = (ligne) => ligne.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
  const t = [];
  for (const ligne of corps.split('\n')) {
    if (/^\s*\|?\s*:?-{3,}/.test(ligne)) continue;
    // Cut into cells before filling, so a value with a "|" (a link with an alias) stays in its cell.
    if (/\{\{\s*order\./.test(ligne)) for (const fm of commandes) t.push(ligneTsv(cases(ligne).map((c) => remplir(c, fm))));
    else t.push(ligneTsv(cases(ligne).map((c) => remplir(c, null))));
  }
  return t.join('\n');
}
// With no format note: one column per field of the order template, and the total.
function exportSimple(commandes, modele = MODELE_COMMANDE) {
  const champs = ['Product', ...champsCommande(modele), 'Total'];
  return [ligneTsv(champs), ...commandes.map((fm) => ligneTsv(champs.map((k) => (k === 'Total' ? deuxDecimales(totalDe(fm)) : liste_(fm[k])))))].join('\n');
}
// The icon of a Base tile, from the kind of objects it lists (its name). labm-* icons are drawn here.
const ICONES = [[/antibod/i, 'labm-anticorps'], [/plasmid/i, 'labm-plasmide'], [/primer|oligo/i, 'labm-amorce'], [/enzyme|restriction/i, 'scissors'],
  [/cell ?stock|lot/i, 'snowflake'], [/cell/i, 'labm-cellule'], [/chemical/i, 'flask-conical'], [/reagent/i, 'test-tube'], [/order/i, 'shopping-cart'],
  [/protocol/i, 'clipboard-list'], [/kit/i, 'package'], [/device|equipment/i, 'labm-appareil'], [/dataset/i, 'database'], [/catalog/i, 'book-open']];
const iconeDe = (texte) => ICONES.find(([r]) => r.test(texte))?.[1];
// From the name first; else, when every filter of the Base points to one folder (one section: Material/Plasmids…), from that folder.
const iconeDeBase = (nom, dossiers = []) => iconeDe(nom) || (dossiers.length === 1 && iconeDe(dossiers[0])) || 'table';
// The folders of the Base's file.inFolder("…") filters, from the text of the .base file.
const dossiersDeBase = (texte) => [...new Set([...String(texte).matchAll(/inFolder\(\s*"([^"]+)"\s*\)/g)].map((m) => m[1]))];
// The Bases that have a tile: the chosen ones still in the vault. Never chosen (older settings): all of them.
const basesAffichees = (chemins, choisies) => (Array.isArray(choisies) ? choisies.filter((c) => chemins.includes(c)) : chemins);
// The vault's small icon library (svg or png files), seeded with the plugin's icons the first time it is opened.
const ICONES_DE_DEPART = ['flask-conical', 'test-tube', 'test-tubes', 'beaker', 'pipette', 'syringe', 'microscope', 'dna', 'snowflake', 'thermometer',
  'refrigerator', 'scissors', 'package', 'box', 'archive', 'database', 'book-open', 'clipboard-list', 'shopping-cart', 'table', 'tag', 'droplet', 'atom', 'bug', 'leaf'];
const SVG_ICONES = { // 100 × 100, stroke in currentColor like Obsidian's own icons
  'labm-anticorps': '<g fill="none" stroke="currentColor" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"><path d="M50 92V55M50 55 22 22M50 55l28-33M34 44 12 18M66 44l22-26"/></g>',
  'labm-plasmide': '<g fill="none" stroke="currentColor" stroke-width="8" stroke-linecap="round"><circle cx="50" cy="50" r="36"/><path d="M50 14a36 36 0 0 1 31 18" stroke-width="16"/></g>',
  // A cell: membrane, nucleus with its nucleolus, and two organelles.
  'labm-cellule': '<g fill="none" stroke="currentColor" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"><path d="M30 14C46 4 70 10 82 24s12 36 4 50-26 22-44 18S8 80 8 60s6-36 22-46z"/><ellipse cx="44" cy="48" rx="15" ry="13"/><circle cx="48" cy="45" r="3.5" fill="currentColor" stroke="none"/><ellipse cx="72" cy="66" rx="7" ry="3.5" transform="rotate(-30 72 66)"/><circle cx="68" cy="32" r="2.5" fill="currentColor" stroke="none"/><circle cx="30" cy="74" r="2.5" fill="currentColor" stroke="none"/></g>',
  // A bench device: body, display and a knob.
  'labm-appareil': '<g fill="none" stroke="currentColor" stroke-width="7" stroke-linejoin="round" stroke-linecap="round"><rect x="8" y="22" width="84" height="56" rx="8"/><rect x="20" y="34" width="36" height="20" rx="3"/><circle cx="74" cy="44" r="8"/><path d="M20 66h18M18 78v8M82 78v8"/></g>',
  'labm-amorce': '<g fill="none" stroke="currentColor" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 36h70l-12-12M92 64H22l12 12"/></g>',
};

// Tile order of the Lab home: the keys in `ordre` first, in that order, then the others as they come.
function ordonner(cles, ordre = []) {
  const connues = ordre.filter((k) => cles.includes(k));
  return [...connues, ...cles.filter((k) => !connues.includes(k))];
}
// `cle` dropped on `avant`: it takes its place, the others shift. Returns the new full order.
function placerTuile(cles, cle, avant) {
  const r = cles.filter((k) => k !== cle), i = r.indexOf(avant);
  r.splice(i < 0 ? r.length : i, 0, cle);
  return r;
}
const IMAGES = /^(png|jpe?g|gif|svg|webp)$/i;
const svgDeFichier = (svg) => (/xmlns=/.test(svg) ? svg : svg.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"'));

function aujourdhuiLocal() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Obsidian
// ---------------------------------------------------------------------------
const VUE = 'lab-manager';
const ACCUEIL = 'lab-manager-home';
const REGLAGES_DEFAUT = { journal: 'Lab manager/Activity log', proprietaire: '', contenants: {}, meubles: {}, zones: [], ordre: [] };

// Suggestions under a text field, drawn by Obsidian itself (same popover as file or tag pickers).
// choisir: what to do with the picked value (default: put it in the field).
// Search field: suggests tags while the last word starts with "#".
class TagsRecherche extends AbstractInputSuggest {
  constructor(app, inputEl, tags) { super(app, inputEl); Object.assign(this, { tags, champ: inputEl }); }
  getSuggestions(q) {
    const m = /(?:^|\s)#(\S*)$/.exec(q); if (!m) return [];
    const s = m[1].toLowerCase();
    return this.tags().filter((g) => g.toLowerCase().includes(s)).slice(0, 50);
  }
  renderSuggestion(g, el) { el.setText(`#${g}`); }
  selectSuggestion(g) {
    this.champ.value = this.champ.value.replace(/#\S*$/, `#${g} `);
    this.champ.dispatchEvent(new Event('input')); this.close();
  }
}

class Suggestions extends AbstractInputSuggest {
  constructor(app, inputEl, valeurs, choisir, libre = false) { super(app, inputEl); Object.assign(this, { valeurs, choisir, libre, champ: inputEl }); }
  getSuggestions(q) {
    const s = q.trim().toLowerCase(), v = typeof this.valeurs === 'function' ? this.valeurs() : this.valeurs;
    const r = v.filter((x) => x.toLowerCase().includes(s)).slice(0, 100);
    if (this.libre && s && !v.some((x) => x.toLowerCase() === s)) r.unshift(q.trim()); // typed value first: Enter adds it
    return r;
  }
  renderSuggestion(v, el) { el.setText(v); }
  selectSuggestion(v) {
    if (this.choisir) { this.choisir(v); this.champ.value = ''; } else { this.setValue(v); this.champ.dispatchEvent(new Event('input')); }
    this.close();
  }
}

// ----- One form for every entry window -----
// Same look and same definition as the lab's "Sciences Modal Forms" plugin (modalforms):
//   { title, fields: [{ name, label, description, required, input: { type, options,
//     multi_select_options, allowUnknownValues, suggestions, placeholder } }] }
// Types: text (with suggestions), textarea, number, date, select, multiselect (chips).
// Window frame shared with the storage unit set-up, so all windows look alike.
function cadre(modal, titre) {
  modal.modalEl.addClass('mfl-modal'); modal.modalEl.addClass('labm-form');
  modal.contentEl.empty();
  modal.contentEl.createEl('h1', { text: titre, cls: 'mfl-title' });
}
function boutons(modal, valider, texte = 'Submit') {
  new Setting(modal.contentEl).setClass('mfl-buttons')
    .addButton((b) => b.setButtonText('Cancel').onClick(() => modal.close()))
    .addButton((b) => b.setButtonText(texte).setCta().onClick(valider));
}

class Formulaire extends Modal {
  // fin(data) on Submit: may throw to keep the window open (message shown); fermer(ok) when closed.
  constructor(app, def, valeurs, fin, fermer) {
    super(app);
    Object.assign(this, { def, fin, fermer, rangs: {}, envoye: false, data: {} });
    for (const f of def.fields || []) {
      const ty = f.input?.type, v = valeurs?.[f.name];
      this.data[f.name] = ty === 'multiselect' ? liste(v).filter((x) => String(x ?? '').trim()).map(String) : ty === 'select' && v == null ? f.input.options?.[0]?.value : v;
    }
  }
  onOpen() {
    cadre(this, this.def.title || 'Form');
    for (const f of this.def.fields || []) this.champ(f);
    boutons(this, () => this.envoyer());
    // Enter in a one-line field submits (not in a text area or a chip list).
    this.contentEl.addEventListener('keydown', (e) => {
      const el = e.target;
      if (e.key === 'Enter' && !e.isComposing && el.tagName === 'INPUT' && !el.closest('.mfl-multi') && !document.querySelector('.suggestion-container')) { e.preventDefault(); this.envoyer(); }
    });
    this.contentEl.querySelector('input, select, textarea')?.focus();
  }
  champ(f) {
    const inp = f.input || { type: 'text' }, s = new Setting(this.contentEl).setName(f.label || f.name);
    if (f.description) s.setDesc(f.description);
    this.rangs[f.name] = s;
    const mettre = (v) => { this.data[f.name] = v; s.settingEl.removeClass('mfl-invalid'); };
    if (inp.type === 'select') s.addDropdown((d) => { for (const o of inp.options || []) d.addOption(o.value, o.label ?? o.value); if (this.data[f.name] != null) d.setValue(this.data[f.name]); d.onChange(mettre); });
    else if (inp.type === 'textarea') s.addTextArea((ta) => { ta.setValue(this.data[f.name] ?? '').onChange(mettre); if (inp.placeholder) ta.setPlaceholder(inp.placeholder); });
    else if (inp.type === 'multiselect') this.puces(s, f, inp);
    else if (inp.type === 'slider') {
      if (this.data[f.name] == null || this.data[f.name] === '') this.data[f.name] = 100; // a new item is full
      s.addSlider((sl) => sl.setLimits(0, 100, 5).setValue(Number(this.data[f.name])).setDynamicTooltip().onChange((v) => mettre(v)));
    }
    else s.addText((tx) => {
      if (['number', 'date', 'time'].includes(inp.type)) tx.inputEl.type = inp.type;
      tx.setValue(this.data[f.name] != null ? String(this.data[f.name]) : '');
      if (inp.placeholder) tx.setPlaceholder(inp.placeholder);
      tx.onChange((v) => mettre(inp.type === 'number' && v !== '' ? Number(v) : v));
      if (inp.suggestions?.length) new Suggestions(this.app, tx.inputEl, inp.suggestions);
    });
  }
  // A list property (Stock, Stored at…): typed or picked values become chips, ✕ removes one.
  puces(s, f, inp) {
    const ctrl = s.controlEl; ctrl.addClass('mfl-multi');
    const champ = ctrl.createEl('input', { type: 'text', placeholder: inp.placeholder || 'Type or pick, then Enter' });
    const zone = ctrl.createDiv({ cls: 'mfl-chips' });
    const dessiner = () => {
      zone.empty();
      for (const v of this.data[f.name]) {
        const p = zone.createDiv({ cls: 'mfl-chip' }); p.createSpan({ text: v });
        p.createEl('button', { text: '✕', cls: 'mfl-chip-x', attr: { 'aria-label': 'Remove' } }).onclick = (e) => { e.preventDefault(); this.data[f.name] = this.data[f.name].filter((y) => y !== v); dessiner(); };
      }
    };
    const ajouter = (v) => {
      v = String(v).trim();
      if (!v || this.data[f.name].includes(v)) return;
      if (!inp.allowUnknownValues && !(inp.multi_select_options || []).includes(v)) return;
      this.data[f.name].push(v); s.settingEl.removeClass('mfl-invalid'); dessiner();
    };
    new Suggestions(this.app, champ, () => (inp.multi_select_options || []).filter((o) => !this.data[f.name].includes(o)), ajouter, !!inp.allowUnknownValues);
    champ.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); if (champ.value.trim()) { ajouter(champ.value); champ.value = ''; } } });
    dessiner();
  }
  async envoyer() {
    const vide = (v) => v == null || v === '' || (Array.isArray(v) && !v.length);
    const manque = (this.def.fields || []).filter((f) => f.required && vide(this.data[f.name]));
    if (manque.length) { manque.forEach((f) => this.rangs[f.name].settingEl.addClass('mfl-invalid')); new Notice(`Required: ${manque.map((f) => f.label || f.name).join(', ')}`); return; }
    try { await this.fin?.(this.data); } catch (e) { new Notice(`Lab manager: ${e.message}`); return; }
    this.envoye = true; this.close();
  }
  onClose() { this.contentEl.empty(); this.fermer?.(this.envoye); }
}

// Same API as modalforms, so a Templater script can call either plugin:
//   const r = await app.plugins.plugins['lab-manager'].api.openForm({ title, fields }, { values });
//   if (r.status === 'ok') r.getData();
const ouvrirFormulaire = (app, def, options = {}) => new Promise((resolve) => {
  let data = {};
  new Formulaire(app, def, options.values || {}, (d) => { data = d; }, (ok) => resolve({ status: ok ? 'ok' : 'cancelled', data: ok ? data : {}, getData: () => JSON.parse(JSON.stringify(ok ? data : {})), get: (k) => data[k] })).open();
});

// Lab manager's own fields { cle, libelle, aide, suggestions, liste, requis, type } in that format.
const definition = (titre, champs) => ({ // type 'slider' = 0-100 gauge
  title: titre,
  fields: champs.map((c) => ({ name: c.cle, label: c.libelle, description: c.aide, required: !!c.requis,
    input: c.liste ? { type: 'multiselect', multi_select_options: c.suggestions || [], allowUnknownValues: true } : { type: c.type || 'text', suggestions: c.suggestions } })),
});

class VueLab extends ItemView {
  constructor(feuille, plugin) { super(feuille); this.plugin = plugin; this.recherche = ''; }
  getViewType() { return VUE; }
  getDisplayText() { return 'Storage map'; }
  getIcon() { return 'refrigerator'; }

  async onOpen() {
    // The cache changes when a note is changed, here or by a colleague: redraw.
    // The event comes from Obsidian's memory; it costs no network read.
    const redessiner = debounce(() => this.dessinerArbre(), 500, true);
    this.registerEvent(this.app.metadataCache.on('changed', redessiner));
    this.registerEvent(this.app.vault.on('delete', redessiner));
    this.registerEvent(this.app.vault.on('rename', redessiner));
    const el = this.contentEl;
    el.empty(); el.addClass('labm');
    const barre = el.createDiv('labm-barre');
    const champ = this.champ = barre.createEl('input', { type: 'search', placeholder: 'Search an item, a box, a freezer…' });
    champ.oninput = () => { this.recherche = champ.value; this.dessinerArbre(); };
    // Typing "#" proposes the vault's tags; the chosen one replaces the word being typed.
    new TagsRecherche(this.app, champ, () => [...new Set(this.plugin.notes().flatMap((n) => tagsDe(n.fm)))].sort(ordreNaturel));
    // Clear: empties the search and unselects the open box, back to the whole lab.
    barre.createEl('button', { text: 'Clear', attr: { 'aria-label': 'Clear the search and the selected box' } }).onclick = () => {
      champ.value = ''; this.recherche = ''; this.choix = null; this.dessinerArbre(); champ.focus?.();
    };
    // Expired or expiring within 30 days: one button, shown only when there are some; a click lists them.
    this.boutonDates = barre.createEl('button', { cls: 'labm-bouton-dates' });
    this.boutonDates.onclick = () => { this.dates = !this.dates; champ.value = ''; this.recherche = ''; this.dessinerArbre(); };
    // Undo: the last move, store or edit made by Lab manager (the last 20 are kept until Obsidian closes).
    this.boutonAnnuler = barre.createEl('button', { cls: 'clickable-icon labm-bouton-annuler', attr: { 'aria-label': 'Undo' } }); setIcon?.(this.boutonAnnuler, 'undo-2');
    this.boutonAnnuler.onclick = async () => { await this.plugin.annuler(); this.dessinerArbre(); };
    barre.createEl('button', { text: 'New item…', cls: 'mod-cta' }).onclick = () => this.plugin.nouvelObjet();
    const maison = barre.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': 'Lab manager home' } }); setIcon?.(maison, 'home');
    maison.onclick = () => this.plugin.accueil();
    this.zone = el.createDiv();
    this.dessinerArbre();
  }

  dessinerArbre() {
    const z = this.zone; if (!z) return;
    z.empty(); this.elementsMeubles = new Map();
    const r = this.plugin.reglages;
    const toutes = this.plugin.notes(), jour = aujourdhuiLocal();
    const aDates = toutes.filter((n) => peremption(n.fm, jour)), nbPerimes = aDates.filter((n) => peremption(n.fm, jour) === 'expired').length;
    if (this.recherche.trim()) this.dates = false; // typing a search leaves the expiry list
    if (this.boutonAnnuler) {
      const der = this.plugin.annulations?.at(-1);
      this.boutonAnnuler.disabled = !der;
      this.boutonAnnuler.setAttribute?.('aria-label', der ? `Undo: ${der.texte}` : 'Nothing to undo');
    }
    if (this.boutonDates) {
      this.boutonDates.toggle?.(aDates.length > 0 || !!this.dates);
      this.boutonDates.setText?.(this.dates ? 'Back to the whole lab' : `${nbPerimes} expired · ${aDates.length - nbPerimes} expiring soon`);
      this.boutonDates.toggleClass?.('labm-alerte', nbPerimes > 0 && !this.dates);
    }
    const trouves = this.dates ? aDates : filtrer(toutes, this.recherche);
    const cherche = !!this.recherche.trim() || !!this.dates;
    // Nothing found: the whole map stays, so ticked items can still be dropped somewhere.
    const carte = cherche && trouves.length > 0, arbre = ajouterVides(rangement(cherche && !carte ? toutes : trouves), r.vides); // empty containers stay visible: results can be dragged into them
    // While searching, the matches are outlined in the drawing and listed under it.
    this.trouves = carte ? new Set(trouves.map((n) => n.chemin)) : null;
    // Ticked items stay listed after Clear or another search, to be dragged to a place found on the map.
    this.coches ??= new Set();
    const cochees = toutes.filter((n) => this.coches.has(n.chemin));
    this.coches = new Set(cochees.map((n) => n.chemin)); // a deleted note leaves the selection
    const listees = carte ? [...cochees.filter((n) => !this.trouves.has(n.chemin)), ...trouves] : cochees;
    if (cherche && !carte) z.createDiv({ cls: 'labm-discret', text: 'Nothing matches.' });
    // Storage units: those of the notes, plus those set up with no item yet (except during a search).
    const noms = new Set([...arbre.keys(), ...(carte ? [] : Object.keys(r.meubles || {}))]);
    // The room: one frame per zone, units in their order; units are dragged by their title.
    const avecZones = liste(r.zones).length > 0;
    const plan = z.createDiv('labm-plan');
    for (const { zone, meubles } of disposition(noms, r)) {
      if (zone === null && avecZones && !meubles.length && carte) continue;
      if (zone !== null && carte && !meubles.length) continue;
      const cadreZone = plan.createDiv(zone === null ? 'labm-zone labm-zone-libre' : 'labm-zone');
      if (avecZones) {
        const tz = cadreZone.createDiv('labm-zone-tete');
        tz.createSpan({ text: zone ?? 'Not in a zone', cls: 'labm-zone-nom' });
        // A zone is dragged by its title and dropped on another zone: it goes just before it.
        if (zone !== null) { this.glisser(tz, { genre: 'zone', nom: zone }); tz.title = 'Drag onto another zone to put it before'; }
        this.deposer(cadreZone, async (d) => {
          if (d.nom === zone) return;
          r.zones = deplacerZone(liste(r.zones), d.nom, zone ?? liste(r.zones)[0]); // onto "Not in a zone" (drawn first): goes first
          await this.plugin.saveData(r); this.dessinerArbre();
        }, true, ['zone']);
        // Sort button: the units are sorted by type then name; only the order of the types is chosen.
        const presents = [...new Set(meubles.map((n) => typeDuMeuble(r, n)))];
        if (presents.length > 1) tz.createEl('button', { text: '⇅ Sort', cls: 'labm-bouton-tri', attr: { 'aria-label': 'Order of the types in this zone' } }).onclick = () => new OrdreTypes(this, zone, presents).open();
        if (zone !== null) { const g = tz.createEl('button', { cls: 'labm-reglage', attr: { 'aria-label': `Set up ${zone}` } }); g.innerHTML = ROUE; g.onclick = () => this.configurerZone(zone); }
        // Floor plan of the zone, shown on demand: where each unit really stands in the room.
        if (zone !== null && r.plans?.[zone]) {
          this.plansOuverts ??= new Set();
          const ouvert = this.plansOuverts.has(zone);
          tz.createEl('button', { text: ouvert ? 'Hide floor plan' : 'Floor plan', cls: 'labm-bouton-plan' }).onclick = () => { ouvert ? this.plansOuverts.delete(zone) : this.plansOuverts.add(zone); this.dessinerArbre(); };
          if (ouvert) this.dessinerPlanZone(cadreZone, zone, meubles);
        }
      }
      const rangee = cadreZone.createDiv('labm-meubles');
      this.deposer(rangee, (d) => this.placer(d.nom, zone, null, noms), false, ['meuble']);
      if (carte) cadreZone.addClass('labm-trouve');
      const c = this.choix;
      for (const s of meubles) {
        this.dessinerMeuble(rangee, s, arbre.get(s) || new Map(), zone, noms);
        // The map of the chosen box opens right after its unit, on a full-width line under it.
        if (c && c.s === s) {
          const objets = ajouterVides(rangement(toutes), r.vides).get(c.s)?.get(c.l)?.get(c.b); // the whole box, matches outlined
          if (objets) { const p = rangee.createDiv('labm-panneau labm-sous-meuble'); this.dessinerBoite(p, c, objets); p.scrollIntoView?.({ block: 'nearest' }); }
        }
      }
      if (!carte && zone === null) rangee.createEl('button', { text: '+ Storage unit', cls: 'labm-ajout' }).onclick = () => this.configurerMeuble(null);
    }
    if (!carte) plan.createEl('button', { text: '+ Zone', cls: 'labm-ajout' }).onclick = () => this.configurerZone(null);
    if (listees.length) this.dessinerResultats(z, listees, carte, trouves.length);
    if (!cherche && !this.choix) z.createDiv({ cls: 'labm-discret', text: 'Click a box to see its map.' });
  }

  // List of the matches: where each one is; a click on the place opens its box under its zone.
  // nb: how many of them the search found (the others are ticked items kept from before).
  dessinerResultats(el, trouves, cherche = true, nb = trouves.length) {
    const lignes = lieuxTrouves(trouves);
    this.coches ??= new Set();
    const tete4 = el.createDiv('labm-resultats-tete');
    tete4.createEl('h4', { text: cherche ? `${nb} result${nb > 1 ? 's' : ''}${this.coches.size ? ` · ${this.coches.size} ticked: drag any row to move them together` : ''}`
      : `${this.coches.size} ticked: drag any row onto a box, a free place or a level` });
    if (this.coches.size) tete4.createEl('button', { text: 'Unselect all' }).onclick = () => { this.coches.clear(); this.dessinerArbre(); };
    const t = el.createEl('table', { cls: 'labm-table labm-resultats' });
    const tete = t.createEl('tr');
    // Ticked rows travel together: dragging one of them drags the whole group.
    this.coches ??= new Set();
    const visibles = lignes.slice(0, 300), lot = () => visibles.filter((x) => this.coches.has(x.n.chemin)).map(({ n, s, l, b }) => ({ chemin: n.chemin, de: { s: s ?? '—', l: l ?? '—', b: b ?? '—' } }));
    const tous = tete.createEl('th').createEl('input', { type: 'checkbox', attr: { 'aria-label': 'Select all results' } });
    tous.checked = visibles.length > 0 && visibles.every((x) => this.coches.has(x.n.chemin));
    tous.onchange = () => { for (const x of visibles) tous.checked ? this.coches.add(x.n.chemin) : this.coches.delete(x.n.chemin); this.dessinerArbre(); };
    for (const x of ['No.', 'Name', 'Type', 'Tags', 'Stock', 'Expiry', 'Storage', 'Level', 'Box', 'Position']) tete.createEl('th', { text: x });
    const mots = [...this.recherche.trim().toLowerCase().split(/\s+/).map((m) => m.replace(/^#/, ''))].filter(Boolean);
    for (const { n, s, l, b, position } of visibles) {
      const coche = this.coches.has(n.chemin);
      const tr = t.createEl('tr', { cls: coche ? 'labm-coche' : '' });
      const c = tr.createEl('td').createEl('input', { type: 'checkbox', attr: { 'aria-label': `Select ${n.nom}` } });
      c.checked = coche;
      c.onchange = () => { c.checked ? this.coches.add(n.chemin) : this.coches.delete(n.chemin); this.dessinerArbre(); };
      // A result row can be dragged onto a box, a free place or a level, like a tube; a ticked row takes the other ticked rows along.
      this.glisser(tr, { genre: 'objet', chemin: n.chemin, de: { s: s ?? '—', l: l ?? '—', b: b ?? '—' } }, () => { const g = lot(), ici = { chemin: n.chemin, de: { s: s ?? '—', l: l ?? '—', b: b ?? '—' } };
        if (!g.some((x) => x.chemin === n.chemin)) g.push(ici); // any dragged row takes the ticked ones along
        return g.length > 1 ? { lot: g } : {}; });
      tr.title = 'Drag onto a box, a free place or a level to move it (ticked rows move together)';
      tr.createEl('td', { text: liste(n.fm.Number).join(', '), cls: 'labm-num' }); // the item's Number, if any
      const a = tr.createEl('td').createEl('a', { text: n.nom });
      a.onclick = () => this.app.workspace.getLeaf('tab').openFile(n.fichier);
      tr.createEl('td', { text: String(n.fm[P.type] ?? ''), cls: 'labm-discret' });
      // Tags shown as Obsidian tags; the ones matching the search are outlined.
      const td = tr.createEl('td');
      for (const g of tagsDe(n.fm)) td.createEl('span', { text: `#${g}`, cls: `tag labm-tag${mots.some((m) => g.toLowerCase().includes(m)) ? ' labm-trouve' : ''}` });
      const tdj = tr.createEl('td'), niv = niveauDe(n.fm);
      if (niv != null) { tdj.createEl('progress', { attr: { value: String(niv), max: '100' }, cls: niv < 20 ? 'labm-bas' : '' }); tdj.createSpan({ text: ` ${niv} %`, cls: 'labm-discret' }); }
      const per = peremption(n.fm, aujourdhuiLocal());
      tr.createEl('td', { text: jourDe(n.fm[PEREMPTION]) ?? '', cls: per ? `labm-date-${per}` : 'labm-discret' });
      for (const v of [s, l]) tr.createEl('td', { text: v ?? '' });
      const tb = tr.createEl('td');
      if (b) { const lien = tb.createEl('a', { text: b }); lien.onclick = () => { this.choix = { s: s ?? '—', l: l ?? '—', b }; this.dessinerArbre(); }; }
      tr.createEl('td', { text: position ?? '', cls: 'labm-pos' });
    }
    if (lignes.length > 300) el.createDiv({ cls: 'labm-discret', text: `First 300 shown: refine the search.` });
  }

  dessinerMeuble(el, s, niveaux, zone = null, noms = new Set([s])) {
    const plan = planDuMeuble(s, this.plugin.reglages.meubles?.[s], new Set(niveaux.keys()));
    const m = el.createDiv(`labm-app labm-type-${plan.type} labm-${plan.forme}`);
    (this.elementsMeubles ??= new Map()).set(s, m); // found again by a double click on its marker in the floor plan
    // Dropping a unit on another one puts it just before.
    this.deposer?.(m, (d) => this.placer(d.nom, zone, s, noms), true, ['meuble']);
    const tete = m.createDiv('labm-app-tete');
    this.glisser?.(tete, { genre: 'meuble', nom: s });
    tete.title = 'Drag to move this unit in the room';
    tete.createSpan({ text: s, cls: 'labm-app-nom' });
    const reg = tete.createEl('button', { cls: 'labm-reglage', attr: { 'aria-label': `Set up ${s}` } });
    reg.innerHTML = ROUE; // same gear as Plasmidian's Settings button
    reg.onclick = () => this.configurerMeuble(s);
    m.createDiv({ cls: 'labm-discret', text: plan.libelle });
    for (const p of plan.parties) {
      const part = m.createDiv('labm-partie');
      part.createDiv({ cls: 'labm-partie-titre', text: `${p.titre} · ${p.temp}` });
      const corps = part.createDiv('labm-corps');
      if (!p.niveaux.length) corps.createDiv('labm-etageres').createDiv({ cls: 'labm-etagere labm-discret', text: 'no level' });
      // One stack per column; several columns stand side by side.
      for (const col of p.colonnes) {
        const etageres = corps.createDiv(p.colonnes.length > 1 ? 'labm-etageres labm-colonne' : 'labm-etageres');
        if (col.titre) etageres.createDiv({ cls: 'labm-colonne-titre', text: col.titre });
        for (const lv of col.niveaux) this.dessinerEtage(etageres, s, lv, niveaux.get(lv));
      }
      if (p.porte.length) { const porte = corps.createDiv('labm-porte'); for (const lv of p.porte) this.dessinerEtage(porte, s, lv, niveaux.get(lv)); }
    }
  }

  dessinerEtage(el, s, l, boites) {
    const e = el.createDiv('labm-etagere');
    e.createDiv({ text: l, cls: 'labm-etagere-nom' });
    // Drop on the shelf: a box moves there whole, an item is put there outside any box.
    this.deposer(e, async (d) => { if (d.genre === 'boite') { await this.plugin.deplacerBoite(d, { s, l }); this.dessinerArbre(); } else await this.plugin.deplacerObjet(d.chemin, d.de, { s, l, b: null }); });
    // "+": a new empty container on this level (its kind and size are chosen in its map).
    const plus = e.createEl('button', { text: '+', cls: 'labm-plus', attr: { 'aria-label': `New empty box or rack in ${s} › ${l}` } });
    plus.onclick = (ev) => { ev.stopPropagation?.(); this.nouveauVide(s, l); };
    // Print: every box of this level, one page each (the items outside any box last).
    const imp = e.createEl('button', { cls: 'labm-plus clickable-icon', attr: { 'aria-label': `Print the boxes of ${s} › ${l}` } }); setIcon?.(imp, 'printer');
    imp.onclick = (ev) => {
      ev.stopPropagation?.();
      const r = this.plugin.reglages, jour = aujourdhuiLocal(), noms = [...(boites?.keys() || [])].sort((a, c) => (a === '—') - (c === '—') || ordreNaturel(a, c));
      imprimer(`${s} › ${l}`, noms.map((b) => htmlBoite(b === '—' ? `${s} › ${l} (outside the boxes)` : `${s} › ${l} › ${b}`, b === '—' ? null : formatDeBoite(b, r.contenants), boites.get(b), b, jour)));
    };
    for (const b of [...(boites?.keys() || [])].sort(ordreNaturel)) {
      const choisi = this.choix && this.choix.s === s && this.choix.l === l && this.choix.b === b;
      const puce = e.createEl('button', { text: `${b} · ${boites.get(b).length}`, cls: `labm-puce${choisi ? ' mod-cta' : ''}${this.trouves && boites.get(b).length ? ' labm-trouve' : ''}` });
      if (this.trouves) e.addClass?.('labm-trouve');
      puce.onclick = () => { this.choix = { s, l, b }; this.dessinerArbre(); };
      // An empty container gets a "×" to remove it.
      if (!boites.get(b).length) { const x = e.createEl('button', { text: '×', cls: 'labm-retirer', attr: { 'aria-label': `Remove the empty container ${b}` } }); x.onclick = (ev) => { ev.stopPropagation?.(); this.retirerVide(s, l, b); }; }
      if (b !== '—') this.glisser(puce, { genre: 'boite', s, l, b, chemins: boites.get(b).map((n) => n.chemin) });
      // Drop an item on a box: it goes in, its place is then deduced from its number.
      this.deposer(puce, (d) => this.plugin.deplacerObjet(d.chemin, d.de, { s, l, b: b === '—' ? null : b }), true, ['objet']);
    }
  }

  nouveauVide(s, l) {
    const r = this.plugin.reglages;
    const def = definition(`New container in ${s} › ${l}`, [
      { cle: 'b', libelle: 'Name', requis: true, aide: 'As it will be written in Box.' },
      { cle: 'genre', libelle: 'Kind', type: 'select' },
      { cle: 'colonnes', libelle: 'Columns', type: 'number', aide: 'Custom rack or box only: places in a row' },
      { cle: 'lignes', libelle: 'Rows', type: 'number', aide: 'Custom rack or box only: rows A, B, C… (26 at most)' }]);
    def.fields[1].input.options = Object.entries(CONTENANTS).map(([value, c]) => ({ value, label: c.nom.replace(' (choose its size)…', '') }));
    new Formulaire(this.app, def, { genre: 'boite-81' }, async (v) => {
      const b = String(v.b).trim();
      if (ajouterVides(rangement(this.plugin.notes()), r.vides).get(s)?.get(l)?.has(b)) throw new Error(`${b} is already in ${s} › ${l}.`);
      let genre = v.genre || 'boite-81';
      if (CONTENANTS[genre]?.perso) {
        const c = Math.round(v.colonnes), li = Math.round(v.lignes);
        if (!(c >= 1 && c <= 26 && li >= 1 && li <= 26)) throw new Error('give columns and rows, from 1 to 26.');
        genre = `${genre}:${c}x${li}`;
      }
      r.vides = [...(r.vides || []), { s, l, b }];
      r.contenants = { ...r.contenants, [b]: genre };
      await this.plugin.saveData(r); this.dessinerArbre();
    }).open();
  }

  async retirerVide(s, l, b) {
    const r = this.plugin.reglages;
    r.vides = (r.vides || []).filter((x) => !(x.s === s && x.l === l && x.b === b));
    if (this.choix?.b === b) this.choix = null;
    await this.plugin.saveData(r); this.dessinerArbre();
  }

  dessinerBoite(el, { s, l, b }, objets) {
    const r = this.plugin.reglages;
    el.createEl('h4', { text: `${s} › ${l} › ${b}` });
    // An empty container from the settings can be removed (one with notes in it cannot).
    if (!objets.length && (r.vides || []).some((x) => x.s === s && x.l === l && x.b === b))
      el.createEl('button', { text: 'Remove this empty container', cls: 'mod-warning' }).onclick = () => this.retirerVide(s, l, b);
    const barre = el.createDiv('labm-barre');
    const choix = barre.createEl('select', { cls: 'dropdown' }); // Obsidian's own dropdown style
    barre.createEl('button', { text: 'Print' }).onclick = () => imprimer(b, [htmlBoite(`${s} › ${l} › ${b}`, formatDeBoite(b, r.contenants), objets, b, aujourdhuiLocal())]);
    if (objets.length) barre.createEl('button', { text: 'Labels' }).onclick = () => imprimer(`Labels ${b}`, [htmlEtiquettes(objets, this.app.vault.getName(), aujourdhuiLocal())]);
    const actuel = contenantDe(b, r.contenants), fa = lireFormat(actuel);
    const genreActuel = actuel.split(':')[0];
    if (actuel.includes(':')) choix.createEl('option', { value: actuel, text: `${CONTENANTS[genreActuel].perso}, ${fa.colonnes * fa.lignes} places (${fa.colonnes} × ${fa.lignes})` });
    for (const [id, c] of Object.entries(CONTENANTS)) choix.createEl('option', { value: id, text: c.nom });
    choix.value = actuel;
    const garder = async (v) => { r.contenants = { ...r.contenants, [b]: v }; await this.plugin.saveData(r); this.dessinerArbre(); };
    choix.onchange = () => {
      const genre = choix.value;
      if (!CONTENANTS[genre]?.perso) return garder(genre);
      choix.value = actuel; // until the size is given
      const champs = [{ cle: 'colonnes', libelle: 'Columns', type: 'number', requis: true, aide: 'Places in a row, left to right' },
        { cle: 'lignes', libelle: 'Rows', type: 'number', requis: true, aide: 'Rows, front to back (A, B, C…), 26 at most' }];
      new Formulaire(this.app, definition(`${CONTENANTS[genre].perso} for ${b}`, champs), { colonnes: fa?.colonnes, lignes: fa?.lignes }, async (v) => {
        const c = Math.round(v.colonnes), li = Math.round(v.lignes);
        if (!(c >= 1 && c <= 26 && li >= 1 && li <= 26)) throw new Error('columns and rows go from 1 to 26.');
        await garder(`${genre}:${c}x${li}`);
      }).open();
    };
    const fmt = formatDeBoite(b, r.contenants);
    const horsGrille = fmt ? this.dessinerGrille(el, fmt, objets, { s, l, b }) : objets;
    if (!horsGrille.length) return;
    if (fmt) el.createDiv({ cls: 'labm-discret', text: 'Not placed in the grid:' });
    const tri = (n) => liste(n.fm[P.position])[0] || '';
    const t = el.createEl('table', { cls: 'labm-table' });
    for (const n of [...horsGrille].sort((a, c) => ordreNaturel(tri(a), tri(c)) || ordreNaturel(a.nom, c.nom))) {
      const tr = t.createEl('tr');
      this.glisser(tr, { genre: 'objet', chemin: n.chemin, de: { s, l, b } });
      tr.createEl('td', { text: tri(n), cls: 'labm-pos' });
      const a = tr.createEl('td').createEl('a', { text: n.nom });
      a.onclick = () => this.app.workspace.getLeaf('tab').openFile(n.fichier);
      tr.createEl('td', { text: String(n.fm[P.type] ?? ''), cls: 'labm-discret' });
      tr.createEl('td', { text: liste(n.fm[P.stock]).join(', ') });
    }
  }

  // The browser's native drag and drop: the data travels as JSON in dataTransfer.
  glisser(el, donnee, enPlus = () => ({})) {
    el.draggable = true;
    el.ondragstart = (ev) => {
      ev.dataTransfer.setData('text/plain', JSON.stringify({ ...donnee, ...enPlus() }));
      ev.dataTransfer.setData(`application/x-labm-${donnee.genre}`, '1'); // the kind is readable during dragover, the data only on drop
      ev.dataTransfer.effectAllowed = 'move'; ev.stopPropagation();
    };
  }
  // A target only takes the kinds it knows (objet, boite, meuble); others pass to the element under it.
  // A group (d.lot) is dropped item by item; a single place (unSeul) takes one item only.
  deposer(el, faire, arreter = false, genres = ['objet', 'boite'], unSeul = false) {
    const pour = (ev) => genres.some((g) => [...(ev.dataTransfer?.types || [])].includes(`application/x-labm-${g}`));
    el.ondragover = (ev) => { if (!pour(ev)) return; ev.preventDefault(); if (arreter) ev.stopPropagation(); el.addClass?.('labm-cible'); };
    el.ondragleave = () => el.removeClass?.('labm-cible');
    el.ondrop = async (ev) => {
      if (!pour(ev)) return;
      ev.preventDefault(); ev.stopPropagation(); el.removeClass?.('labm-cible');
      let d; try { d = JSON.parse(ev.dataTransfer.getData('text/plain')); } catch { return; }
      if (d.lot && unSeul) return new Notice('Lab manager: a group goes on a box or a level, not on one place.');
      try { for (const x of d.lot || [d]) await faire({ ...d, ...x }); } catch (e) { new Notice(`Lab manager: ${e.message}`); }
      if (d.lot) { this.coches?.clear(); new Notice(`${d.lot.length} items moved.`); }
    };
  }

  async placer(nom, zone, avant, noms) {
    const r = placerMeuble(this.plugin.reglages, noms, nom, zone, avant);
    Object.assign(this.plugin.reglages, r);
    await this.plugin.saveData(this.plugin.reglages);
    this.dessinerArbre();
  }

  // The zone's picture with one marker per unit; markers are dragged to their real place, or back to "Not placed".
  dessinerPlanZone(el, zone, meubles) {
    const r = this.plugin.reglages, fichier = this.app.vault.getAbstractFileByPath(r.plans[zone]);
    const bloc = el.createDiv('labm-carte-bloc');
    if (!fichier) { bloc.createDiv({ cls: 'labm-discret', text: `Floor plan not found: ${r.plans[zone]}` }); return; }
    const carte = bloc.createDiv('labm-carte');
    const img = carte.createEl('img', { attr: { src: this.app.vault.getResourcePath(fichier), alt: `Floor plan of ${zone}`, draggable: 'false' } });
    const enregistrer = async (nom, lieu) => { Object.assign(r, placerSurPlan(r, nom, lieu)); await this.plugin.saveData(r); this.dessinerArbre(); };
    const repere = (parent, nom) => {
      const type = planDuMeuble(nom, r.meubles?.[nom], new Set()).type;
      const m = parent.createDiv({ text: nom, cls: `labm-repere labm-type-${type}` });
      this.glisser(m, { genre: 'lieu', nom });
      m.title = 'Drag to its place on the plan · double-click to go to the unit';
      m.ondblclick = () => this.allerAuMeuble(nom);
      return m;
    };
    const hors = [];
    for (const nom of meubles) {
      const lieu = r.meubles?.[nom]?.lieu;
      if (!lieu) { hors.push(nom); continue; }
      const m = repere(carte, nom);
      m.style.left = `${lieu.x}%`; m.style.top = `${lieu.y}%`;
    }
    // A drop on the picture: the place is read from the mouse, in % of the picture, so it survives any width.
    const pour = (ev) => [...(ev.dataTransfer?.types || [])].includes('application/x-labm-lieu');
    carte.ondragover = (ev) => { if (pour(ev)) ev.preventDefault(); };
    carte.ondrop = async (ev) => {
      if (!pour(ev)) return;
      ev.preventDefault(); ev.stopPropagation();
      let d; try { d = JSON.parse(ev.dataTransfer.getData('text/plain')); } catch { return; }
      const b = img.getBoundingClientRect();
      if (!b.width || !b.height) return;
      await enregistrer(d.nom, { x: ((ev.clientX - b.left) / b.width) * 100, y: ((ev.clientY - b.top) / b.height) * 100 });
    };
    const reste = bloc.createDiv('labm-carte-reste');
    reste.createSpan({ text: hors.length ? 'Not placed: ' : 'All units are placed. Drag one here to take it off the plan.', cls: 'labm-discret' });
    for (const nom of hors) repere(reste, nom);
    this.deposer(reste, (d) => enregistrer(d.nom, null), true, ['lieu']);
  }

  // Brings a unit into view and makes it flash for a moment, to work in it (open a box, drop a tube…).
  allerAuMeuble(nom) {
    const m = this.elementsMeubles?.get(nom);
    if (!m) return new Notice(`Lab manager: ${nom} is not drawn (hidden by the search?).`);
    m.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    m.addClass('labm-eclair');
    setTimeout(() => m.removeClass('labm-eclair'), 1600);
  }

  configurerZone(nom) {
    const r = this.plugin.reglages;
    const fin = async (v) => {
      const n = String(v.nom ?? '').trim();
      if (!n) throw new Error('a zone needs a name.');
      if (n !== nom && liste(r.zones).includes(n)) throw new Error(`${n} already exists.`);
      const image = String(v.plan ?? '').trim();
      if (image && !this.app.vault.getAbstractFileByPath(image)) throw new Error(`${image} is not in the vault.`);
      Object.assign(r, nom ? changerZone(r, nom, n) : { zones: [...liste(r.zones), n] });
      const { [n]: _, ...plans } = r.plans || {};
      r.plans = image ? { ...plans, [n]: image } : plans;
      await this.plugin.saveData(r); this.dessinerArbre();
    };
    const images = this.app.vault.getFiles().filter((x) => /^(png|jpe?g|gif|svg|webp)$/i.test(x.extension)).map((x) => x.path).sort();
    const champs = [{ cle: 'nom', libelle: 'Name', requis: true, aide: 'A room, a corridor, a bench… Only used in this map, never written in the notes.' },
      { cle: 'plan', libelle: 'Floor plan', aide: 'Optional: a picture of the room in the vault (png, jpg, svg…). Its units are then placed on it by drag and drop.', suggestions: images }];
    const f = new Formulaire(this.app, definition(nom ? `Set up ${nom}` : 'New zone', champs), { nom: nom || '', plan: (nom && r.plans?.[nom]) || '' }, fin);
    if (nom) {
      const ouvrir = f.onOpen.bind(f);
      f.onOpen = () => {
        ouvrir();
        new Setting(f.contentEl).setName('Remove this zone').setDesc('Its storage units stay, outside any zone.')
          .addButton((b) => b.setButtonText('Remove').setWarning().onClick(async () => { Object.assign(r, changerZone(r, nom, null)); await this.plugin.saveData(r); f.close(); this.dessinerArbre(); }));
      };
    }
    f.open();
  }

  configurerMeuble(nom) {
    const r = this.plugin.reglages;
    const vus = new Set(rangement(this.plugin.notes()).get(nom)?.keys() || []);
    const plan = nom ? planDuMeuble(nom, r.meubles?.[nom], vus) : planDuMeuble('', { type: 'freezer-20' }, new Set());
    new ConfigMeuble(this.app, nom, plan, async (v) => {
      const n = String(v.nom || '').trim();
      if (!n) throw new Error('a name is required, as written in Storage (e.g. Freezer-D).');
      if (nom && n !== nom) {
        if (r.meubles?.[n] || rangement(this.plugin.notes()).has(n)) throw new Error(`${n} already exists.`);
        if (!(await this.plugin.renommerMeuble(nom, n))) return false; // cancelled: window stays open
      }
      const lignes = (x) => String(x || '').split('\n').map((s) => s.trim()).filter(Boolean);
      // Notes only say Level: the fridge and the freezer of a combi need different level names.
      const deuxFois = lignes(v.niveaux).filter((x) => !/^-+/.test(x) && lignes(v.niveauxBas).includes(x));
      if (v.type === 'combi' && deuxFois.length) throw new Error(`${deuxFois.join(', ')} is in both the fridge and the freezer: give the freezer levels other names (e.g. Freezer-1).`);
      const { [nom]: _, ...autres } = r.meubles || {};
      r.meubles = { ...autres, [n]: { ...(r.meubles?.[nom] || {}), type: v.type, forme: v.forme, niveaux: lignes(v.niveaux), niveauxBas: lignes(v.niveauxBas) } };
      if (nom && n !== nom) {
        r.ordre = liste(r.ordre).map((x) => (x === nom ? n : x));
        // Its empty containers follow it; left behind, they would draw a ghost unit under the old name.
        r.vides = (r.vides || []).map((x) => (x.s === nom ? { ...x, s: n } : x));
      }
      if (this.choix?.s === nom) this.choix = { ...this.choix, s: n };
      await this.plugin.saveData(r);
      this.dessinerArbre();
    }, nom && (async () => {
      // Removing a unit that still holds items would hide them: they must be moved first.
      const n = rangement(this.plugin.notes()).get(nom);
      const nb = n ? [...n.values()].reduce((s, b) => s + [...b.values()].reduce((x, o) => x + o.length, 0), 0) : 0;
      if (nb) throw new Error(`${nom} still holds ${nb} item${nb > 1 ? 's' : ''}: drag them to another unit first.`);
      const { [nom]: _, ...autres } = r.meubles || {};
      r.meubles = autres;
      r.ordre = liste(r.ordre).filter((x) => x !== nom);
      r.vides = (r.vides || []).filter((x) => x.s !== nom); // its empty containers go with it, or it would come back
      await this.plugin.saveData(r);
      this.dessinerArbre();
    })).open();
  }
}

// Settings of a storage unit: its type, then its shelves from top to bottom, one per line.
class ConfigMeuble extends Modal {
  constructor(app, nom, plan, enregistrer, retirer) {
    super(app);
    const etages = (p) => (p ? p.saisie.join('\n') : '');
    Object.assign(this, { nom, enregistrer, retirer, v: { nom: nom || '', type: plan.type, forme: plan.forme, niveaux: etages(plan.parties[0]), niveauxBas: etages(plan.parties[1]) } });
  }
  onOpen() {
    const { contentEl: el, v } = this;
    cadre(this, this.nom ? `Set up ${this.nom}` : 'New storage unit');
    if (this.nom !== '—') new Setting(el).setName('Name').setDesc(this.nom ? 'Renaming changes Storage in every note stored in this unit.' : 'As written in the Storage property of the notes.')
      .addText((t) => t.setPlaceholder('Freezer-G').setValue(v.nom).onChange((x) => (v.nom = x)));
    new Setting(el).setName('Type').addDropdown((d) => d.addOptions(Object.fromEntries(Object.entries(TYPES_MEUBLE).map(([k, x]) => [k, x.nom]))).setValue(v.type).onChange((x) => { v.type = x; this.contentEl.empty(); this.onOpen(); }));
    if (TYPES_MEUBLE[v.type]?.formes) new Setting(el).setName('Shape')
      .addDropdown((d) => d.addOptions({ vertical: 'Upright: levels stacked, long horizontal racks', horizontal: 'Chest: racks side by side, opened from the top' }).setValue(v.forme || 'vertical').onChange((x) => { v.forme = x; this.contentEl.empty(); this.onOpen(); }));
    const zone = (cle, nom, desc) => new Setting(el).setName(nom).setDesc(desc).addTextArea((t) => { t.setValue(v[cle]).onChange((x) => (v[cle] = x)); t.inputEl.rows = 7; });
    const combi = v.type === 'combi';
    if ((TYPES_MEUBLE[v.type]?.forme || (TYPES_MEUBLE[v.type]?.formes && v.forme)) === 'horizontal') zone('niveaux', 'Racks', 'One per line, left to right, as written in Level (Rack-1, Rack-2B1…). In each rack, boxes are stacked top to bottom in name order (Box-1, Box-2…).');
    else zone('niveaux', combi ? 'Fridge levels (top)' : 'Levels', 'One per line, top to bottom, as written in Level (Level-1, Rack-2B1…). A line "-" starts a new column on the right (A1…A4, -, B1…B4: B1 is right of A1); "- Title" names it. A name starting with "Door" is drawn in the door.');
    if (combi) zone('niveauxBas', 'Freezer levels (bottom)', 'One per line, top to bottom.');
    boutons(this, async () => { try { if ((await this.enregistrer(v)) !== false) this.close(); } catch (e) { new Notice(`Lab manager: ${e.message}`); } }, 'Save');
    if (this.retirer && this.nom !== '—') new Setting(el).setName('Remove this unit').setDesc('Only possible once it is empty.')
      .addButton((b) => b.setButtonText('Remove').setWarning().onClick(async () => { try { await this.retirer(); this.close(); } catch (e) { new Notice(`Lab manager: ${e.message}`); } }));
  }
  onClose() { this.contentEl.empty(); }
}

// The types present in a zone, in their order, each with ↑ and ↓; inside a type the units stay in name order.
class OrdreTypes extends Modal {
  constructor(vue, zone, presents) { super(vue.app); this.vue = vue; this.zone = zone; this.presents = presents; }
  onOpen() { this.contentEl.addClass('labm'); this.dessiner(); } // .labm: the type colours
  async changer(r) {
    Object.assign(this.vue.plugin.reglages, r);
    await this.vue.plugin.saveData(this.vue.plugin.reglages);
    this.presents = typesDeZone(this.vue.plugin.reglages, this.zone).filter((t) => this.presents.includes(t));
    this.vue.dessinerArbre(); this.dessiner();
  }
  dessiner() {
    const el = this.contentEl, r = this.vue.plugin.reglages; el.empty();
    el.createEl('h3', { text: `Sort ${this.zone ?? 'Not in a zone'}` });
    el.createEl('p', { cls: 'labm-discret', text: 'Units are grouped by type, then sorted by name. Choose the order of the types.' });
    const ul = el.createDiv('labm-tri-liste');
    this.presents.forEach((t, i) => {
      const li = ul.createDiv(`labm-tri-ligne labm-type-${t}`);
      li.createSpan({ text: TYPES_MEUBLE[t].nom, cls: 'labm-tri-nom' });
      const haut = li.createEl('button', { text: '↑', attr: { 'aria-label': 'Move up' } }); haut.disabled = i === 0;
      haut.onclick = () => this.changer(deplacerType(r, this.zone, this.presents, t, -1));
      const bas = li.createEl('button', { text: '↓', attr: { 'aria-label': 'Move down' } }); bas.disabled = i === this.presents.length - 1;
      bas.onclick = () => this.changer(deplacerType(r, this.zone, this.presents, t, 1));
    });
    el.createEl('button', { text: 'Default order' }).onclick = () => { const { [this.zone ?? '']: _, ...o } = r.ordreTypes || {}; this.changer({ ordreTypes: o }); };
  }
  onClose() { this.contentEl.empty(); }
}

// VueLab method: the grid of a box. Returns the items with no place in the grid.
// A box plan to print: the grid with each tube's number and name, then the items not in the grid.
const echapper = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function htmlBoite(titre, fmt, objets, boite, jour) {
  const h = [`<h2>${echapper(titre)}</h2><p class="d">${fmt ? `${fmt.colonnes} × ${fmt.lignes} · ` : ''}${objets.length} item${objets.length > 1 ? 's' : ''} · printed ${echapper(jour)}</p>`];
  let reste = objets;
  if (fmt) {
    const g = grilleDeBoite(fmt, objets, boite); reste = g.reste;
    h.push('<table class="g"><tr><th></th>' + Array.from({ length: fmt.colonnes }, (_, c) => `<th>${c + 1}</th>`).join('') + '</tr>');
    for (let l = 0; l < fmt.lignes; l++) {
      h.push(`<tr><th>${LETTRES[l]}</th>`);
      for (let c = 0; c < fmt.colonnes; c++) { const n = g.cases.get(`${l},${c}`); h.push(n ? `<td><b>${echapper(liste(n.fm.Number)[0] ?? '')}</b><br>${echapper(n.nom)}</td>` : '<td></td>'); }
      h.push('</tr>');
    }
    h.push('</table>');
  }
  if (reste.length) h.push(`<p class="d">${fmt ? 'Not placed in the grid' : 'Items'}:</p><ul>` + reste.map((n) => `<li>${echapper([liste(n.fm[P.position])[0], liste(n.fm.Number)[0], n.nom].filter(Boolean).join(' · '))}</li>`).join('') + '</ul>');
  return h.join('');
}
// Labels: a QR code that opens the note (obsidian:// link), then the name, number, place and date.
// ponytail: one size, 38 × 21 mm in 5 columns; another label sheet needs its own sizes here.
const lienObsidian = (coffre, chemin) => `obsidian://open?vault=${encodeURIComponent(coffre)}&file=${encodeURIComponent(chemin)}`;
function htmlEtiquettes(objets, coffre, jour) {
  return '<div class="et">' + objets.map((n) => {
    const place = [liste(n.fm[P.box])[0], liste(n.fm[P.position])[0]].filter(Boolean).join(' ');
    const date = jourDe(n.fm[P.cree]) || jour;
    return `<div>${qrSvg(lienObsidian(coffre, n.chemin))}<p><b>${echapper(n.nom)}</b>${[liste(n.fm.Number)[0] && `No. ${liste(n.fm.Number)[0]}`, place, date].filter(Boolean).map((x) => `<br>${echapper(x)}`).join('')}</p></div>`;
  }).join('') + '</div>';
}
const STYLE_IMPRESSION = '.et{display:grid;grid-template-columns:repeat(5,38mm);grid-auto-rows:21mm;gap:0 2.5mm}.et div{display:flex;gap:1mm;overflow:hidden;align-items:center;break-inside:avoid}'
  + '.et svg{width:18mm;height:18mm;flex:none}.et p{margin:0;font-size:6.5pt;line-height:1.15;overflow:hidden;max-height:20mm;word-break:break-word}'
  + 'body{font:10pt sans-serif;margin:1cm}h2{margin:0 0 .2em}.d{color:#555;margin:.2em 0 .6em}table.g{border-collapse:collapse;table-layout:fixed;width:100%}'
  + '.g td,.g th{border:1px solid #888;padding:2px;vertical-align:top;font-size:7pt;overflow:hidden;word-break:break-word}.g th{background:#eee;width:1.5em}.g td{height:3.2em}section{break-after:page}';
// Printed from a hidden frame: the system print window also saves as PDF.
function imprimer(titre, sections) {
  const f = activeDocument.body.createEl('iframe', { attr: { style: 'position:fixed;width:0;height:0;border:0' } });
  f.contentDocument.write(`<!doctype html><html><head><meta charset="utf-8"><title>${echapper(titre)}</title><style>${STYLE_IMPRESSION}</style></head><body>${sections.map((x) => `<section>${x}</section>`).join('')}</body></html>`);
  f.contentDocument.close();
  setTimeout(() => { f.contentWindow.print(); setTimeout(() => f.remove(), 1000); }, 100);
}
// The places of a box: those written in Position, then the tubes without Position by Number.
function grilleDeBoite(fmt, objets, boite) {
  const cases = new Map(), reste = [];
  for (const n of objets) {
    // Each Position value is one tube (a list gives several places); a taken place sends the item to the list.
    let place = false;
    for (const p of liste(n.fm[P.position])) {
      const c = caseDe(p, fmt), cle = c && `${c.ligne},${c.colonne}`;
      if (c && !cases.has(cle)) { cases.set(cle, n); place = true; }
    }
    if (!place) reste.push(n);
  }
  // Tubes without Position are placed by increasing Number, left to right and top to bottom,
  // in the free places: that is the lab's rule. The place is deduced, not written in the note.
  const deduits = new Set();
  const libres = [];
  for (let l = 0; l < fmt.lignes; l++) for (let c = 0; c < fmt.colonnes; c++) if (!cases.has(`${l},${c}`)) libres.push(`${l},${c}`);
  const num = (n) => String(liste(n.fm.Number)[0] ?? '');
  const sansPlace = reste.filter((n) => !liste(n.fm[P.position]).length).sort((a, b) => ordreNaturel(num(a), num(b)) || ordreNaturel(a.nom, b.nom));
  // An item with several tubes ("3 tubes" in Stock) takes as many places, one after the other.
  for (const n of sansPlace) {
    if (!libres.length) break;
    for (let i = tubesDe(n.fm, boite); i > 0 && libres.length; i--) { const k = libres.shift(); cases.set(k, n); deduits.add(k); }
    reste.splice(reste.indexOf(n), 1);
  }
  return { cases, deduits, reste };
}
VueLab.prototype.dessinerGrille = function (el, fmt, objets, ici = {}) {
  const { cases, deduits, reste } = grilleDeBoite(fmt, objets, ici.b);
  el.createDiv({ cls: 'labm-discret', text: `${fmt.colonnes} × ${fmt.lignes} · ${cases.size} / ${fmt.colonnes * fmt.lignes} places used${deduits.size ? ` · ${deduits.size} placed by number order (dashed outline)` : ''}` });
  // The box on the left, the card of the hovered tube on the right.
  const cote = el.createDiv('labm-cote');
  const g = cote.createDiv('labm-grille');
  const fiche = cote.createDiv('labm-fiche');
  const vide = () => { fiche.empty(); fiche.createDiv({ cls: 'labm-discret', text: 'Hover a tube to see its note.' }); };
  vide();
  g.style.gridTemplateColumns = `1.8em repeat(${fmt.colonnes}, minmax(3.2em, 4.2em))`;
  g.createDiv();
  for (let c = 0; c < fmt.colonnes; c++) g.createDiv({ text: String(c + 1), cls: 'labm-entete' });
  for (let l = 0; l < fmt.lignes; l++) {
    g.createDiv({ text: LETTRES[l], cls: 'labm-entete' });
    for (let c = 0; c < fmt.colonnes; c++) {
      const n = cases.get(`${l},${c}`);
      const per = n && peremption(n.fm, aujourdhuiLocal()); // expired: red corner; soon: orange corner
      const d = g.createDiv({ cls: n ? `labm-case labm-plein${deduits.has(`${l},${c}`) ? ' labm-deduit' : ''}${this.trouves?.has(n.chemin) ? ' labm-trouve' : ''}${per ? ` labm-${per}` : ''}` : 'labm-case' });
      const place = nomDePlace(l, c, fmt, objets);
      if (!n) {
        // Free place: a click offers the box's items, those without a place first.
        d.title = `${place} free: click to put an item of the box here`;
        d.onclick = () => new ChoixObjet(this.app, [...reste, ...cases.values()], place,
          async (o) => this.plugin.retenir(`${o.nom} → ${place}`, [await this.plugin.modifier(o.fichier, (fm) => { fm[P.position] = place; })])).open();
        // Drop a tube here: it takes this place (and this box if it comes from elsewhere).
        this.deposer?.(d, (x) => this.plugin.deplacerObjet(x.chemin, x.de, { ...ici, position: place }), false, ['objet'], true);
        continue;
      }
      // Tube number on top, name below (cut by the style sheet if too long).
      // The cap carries the tube's number, the name is written small below.
      d.createDiv({ cls: 'labm-num', text: String(liste(n.fm.Number)[0] ?? place) });
      d.createDiv({ cls: 'labm-nom', text: n.nom });
      // The card keeps the last tube hovered, so the mouse can reach its gauge.
      d.onmouseenter = () => remplirFiche(fiche, n, place, (v) => this.plugin?.ecrireNiveau(n.fichier, v), () => this.plugin?.utiliserUn(n));
      d.title = `${place}${deduits.has(`${l},${c}`) ? ' (from its number)' : ''} · ${n.nom}${n.fm[P.stock] ? ` · ${liste(n.fm[P.stock]).join(', ')}` : ''}`;
      d.onclick = () => this.app.workspace.getLeaf('tab').openFile(n.fichier);
      this.glisser?.(d, { genre: 'objet', chemin: n.chemin, de: ici });
    }
  }
  return reste;
};

class ChoixObjet extends FuzzySuggestModal {
  constructor(app, objets, place, choisir) { super(app); Object.assign(this, { objets, choisir }); this.setPlaceholder(`Store in ${place}:`); }
  getItems() { return this.objets; }
  getItemText(o) { const p = liste(o.fm[P.position])[0]; return p ? `${o.nom} (moved from ${p})` : o.nom; }
  onChooseItem(o) { this.choisir(o); }
}

class ChoixModele extends FuzzySuggestModal {
  constructor(app, modeles, choisir) { super(app); Object.assign(this, { modeles, choisir }); this.setPlaceholder('New item from template:'); }
  getItems() { return this.modeles; }
  getItemText(m) { return `${m.fm[P.type]} (${m.nom})`; }
  onChooseItem(m) { this.choisir(m); }
}

// Import window: the file as a spreadsheet (headers and first rows, scrolled sideways). A click on a
// header picks the property it fills; only the columns linked to a property are imported.
// A column of sequences put in Forward or Reverse sequence, by the end of each name (_F, .Fw, -R, Rev…).
const SENS = 'Forward or Reverse sequence (from the name)';
function sensDuNom(nom) {
  if (/[._\-\s](R|RV|REV|REVERSE)$/i.test(nom)) return 'Reverse sequence';
  if (/[._\-\s](F|FW|FWD|FOR|FORWARD)$/i.test(nom)) return 'Forward sequence';
  return null;
}
class ImportTableau extends Modal {
  constructor(app, plugin, modele, donnees, nomFichier) {
    super(app); Object.assign(this, { plugin, modele, donnees, nomFichier });
    // Last import of this Type: its links, the columns sent to the body, the properties added then.
    const memo = plugin.reglages.importsMemo?.[modele.fm[P.type]] || {}, liens = memo.liens || memo;
    this.extras = (memo.extras || []).filter((k) => !(k in modele.fm));
    this.proprietes = [...champsDuModele(modele.fm), ...this.extras];
    const deuxSens = 'Forward sequence' in modele.fm && 'Reverse sequence' in modele.fm;
    if (deuxSens) this.proprietes.splice(this.proprietes.indexOf('Reverse sequence') + 1, 0, SENS);
    this.corresp = correspondanceAuto(donnees.entetes, this.proprietes, liens);
    // One "Sequence" column for both directions: proposed as detected from the name, unless Forward was
    // chosen for it last time with this choice on offer (deuxSens in the memo).
    const f = this.corresp['Forward sequence'];
    if (deuxSens && f && !(memo.deuxSens && liens['Forward sequence'] === f) && !this.corresp['Reverse sequence'] && !this.corresp[SENS] && !/forw|fwd/i.test(f)) { delete this.corresp['Forward sequence']; this.corresp[SENS] = f; }
    this.corps = new Set((memo.corps || []).filter((h) => donnees.entetes.includes(h) && !Object.values(this.corresp).includes(h)));
  }
  onOpen() {
    this.titleEl?.setText?.(`Import ${this.modele.fm[P.type]} from ${this.nomFichier}`);
    this.modalEl?.addClass?.('labm-import-modal');
    this.dessiner();
  }
  // propriete: a property, 'corps' (a line in the note body), or null (not imported).
  relier(colonne, propriete) {
    const sens = ['Forward sequence', 'Reverse sequence'], exclus = propriete === SENS ? sens : sens.includes(propriete) ? [SENS] : []; // both ways would fill the same property
    for (const [k, v] of Object.entries(this.corresp)) if (v === colonne || k === propriete || exclus.includes(k)) delete this.corresp[k];
    this.corps.delete(colonne);
    if (propriete === 'corps') this.corps.add(colonne);
    else if (propriete) this.corresp[propriete] = colonne;
    this.dessiner();
  }
  // A property that is not in the template: named in a small form (the header by default).
  nouvellePropriete(colonne) {
    new Formulaire(this.app, definition('New property', [{ cle: 'nom', libelle: 'Property name', requis: true, aide: 'Added to the front matter of the imported notes only' }]), { nom: colonne }, async (v) => {
      const nom = String(v.nom ?? '').trim();
      if (!nom) throw new Error('A name is needed.');
      if (!this.proprietes.includes(nom)) { this.proprietes.push(nom); this.extras.push(nom); }
      this.relier(colonne, nom);
    }).open();
  }
  dessiner() {
    const el = this.contentEl; el.empty();
    const { entetes, lignes } = this.donnees, propDe = (h) => Object.keys(this.corresp).find((k) => this.corresp[k] === h);
    el.createEl('p', { cls: 'labm-discret', text: `${lignes.length} row${lignes.length > 1 ? 's' : ''}, one note each. Click a header to choose the property it fills; only linked columns are imported.` });
    const t = el.createDiv('labm-import-defile').createEl('table', { cls: 'labm-import-table' });
    const tete = t.createEl('tr'), liens = t.createEl('tr', { cls: 'labm-import-liens' });
    for (const h of entetes) {
      const p = propDe(h);
      const th = tete.createEl('th', { cls: p || this.corps.has(h) ? 'is-linked' : '', attr: { tabindex: '0', 'aria-label': `${h}: choose its property` } });
      th.createSpan({ text: h });
      th.onclick = (e) => {
        const menu = new Menu();
        for (const q of this.proprietes) menu.addItem((i) => { i.setTitle(q + (q === P.nom ? ' (required)' : '') + (this.extras.includes(q) ? ' (new)' : '')); i.setChecked?.(q === p); i.onClick(() => this.relier(h, q)); });
        menu.addSeparator?.();
        menu.addItem((i) => { i.setTitle('New property…'); i.setIcon('plus'); i.onClick(() => this.nouvellePropriete(h)); });
        menu.addItem((i) => { i.setTitle('Write in the note body'); i.setIcon('align-left'); i.setChecked?.(this.corps.has(h)); i.onClick(() => this.relier(h, 'corps')); });
        if (p || this.corps.has(h)) menu.addItem((i) => { i.setTitle('Do not import this column'); i.setIcon('x'); i.onClick(() => this.relier(h, null)); });
        menu.showAtMouseEvent(e);
      };
      th.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') th.onclick(e); };
      liens.createEl('td', { text: p ? `→ ${p}` : this.corps.has(h) ? '→ note body' : '' });
    }
    for (const l of lignes.slice(0, 8)) { const tr = t.createEl('tr'); for (const c of l) tr.createEl('td', { text: c }); }
    if (lignes.length > 8) el.createEl('p', { cls: 'labm-discret', text: `… and ${lignes.length - 8} more row${lignes.length - 8 > 1 ? 's' : ''}.` });
    const libres = this.proprietes.filter((q) => !this.corresp[q] && q !== SENS && !(this.corresp[SENS] && / sequence$/.test(q)));
    const total = this.proprietes.filter((q) => q !== SENS).length;
    el.createEl('p', { cls: 'labm-discret', text: `Linked: ${total - libres.length} of ${total} properties${this.corps.size ? `, ${this.corps.size} column${this.corps.size > 1 ? 's' : ''} in the note body` : ''}.${'Number' in this.modele.fm && !this.corresp.Number ? ' Number: the next free numbers.' : ''}${libres.length ? ` Left empty: ${libres.join(', ')}.` : ''}` });
    const boutons = el.createDiv('modal-button-container');
    boutons.createEl('button', { text: 'Cancel' }).onclick = () => this.close();
    const ok = boutons.createEl('button', { text: `Import ${lignes.length}`, cls: 'mod-cta' });
    ok.disabled = !this.corresp[P.nom];
    if (ok.disabled) boutons.createSpan({ cls: 'labm-discret', text: `Link a column to ${P.nom} first.` });
    ok.onclick = async () => {
      ok.disabled = true;
      try { await this.plugin.importerLignes(this.modele, this.donnees, this.corresp, { corps: [...this.corps], extras: this.extras }); this.close(); }
      catch (err) { new Notice(`Import stopped: ${err.message}`); ok.disabled = false; }
    };
  }
}

// Check of the lab: each group lists its items; a click opens the note, the pin shows it on the map.
// The notes a colleague saved after this Obsidian read them: what they changed and what this write
// changes, one box per note. Ticked = write over their version. fin(Set of paths) or fin(null).
class Conflits extends Modal {
  constructor(app, conflits, fin) { super(app); this.conflits = conflits; this.fin = fin; this.choix = null; }
  onOpen() {
    const el = this.contentEl, n = this.conflits.length, coches = new Map();
    el.addClass('labm-conflits');
    el.createEl('h3', { text: n === 1 ? 'This note was changed by someone else' : `${n} notes were changed by someone else` });
    el.createEl('p', { cls: 'labm-discret', text: 'They were saved after this Obsidian last read them. A ticked note gets your change over that version, and your name in authors; the others keep the version on the disk.' });
    for (const k of this.conflits) {
      const bloc = el.createDiv('labm-conflit'), tete = bloc.createEl('label');
      const c = tete.createEl('input', { attr: { type: 'checkbox' } }); c.checked = true; coches.set(k.fichier.path, c);
      tete.createEl('b', { text: ` ${k.fichier.basename}` });
      tete.createSpan({ cls: 'labm-discret', text: ` · saved on ${dateSeconde(k.mtime)}${k.disque.authors ? ` · authors: ${court(k.disque.authors)}` : ''}` });
      const t = bloc.createEl('table'), h = t.createEl('tr');
      for (const x of ['Property', 'You saw', 'On the disk now', 'After your change']) h.createEl('th', { text: x });
      for (const l of lignesConflit(k.vu, k.disque, k.mien)) {
        const tr = t.createEl('tr', l.conflit ? { cls: 'labm-conflit-ligne' } : {});
        for (const v of [l.cle, l.vu, l.disque, l.mien]) tr.createEl('td', { text: v });
      }
    }
    const pied = el.createDiv('modal-button-container');
    if (n > 1) pied.createEl('button', { text: 'Tick all / none' }).onclick = () => { const tout = [...coches.values()].every((c) => c.checked); for (const c of coches.values()) c.checked = !tout; };
    pied.createEl('button', { text: 'Cancel' }).onclick = () => this.close();
    pied.createEl('button', { cls: 'mod-cta', text: 'Write the ticked notes' }).onclick = () => { this.choix = new Set([...coches].filter(([, c]) => c.checked).map(([p]) => p)); this.close(); };
  }
  onClose() { this.contentEl.empty(); this.fin(this.choix); }
}

class Verification extends Modal {
  constructor(app, plugin) { super(app); this.plugin = plugin; }
  onOpen() {
    this.titleEl?.setText?.('Check the lab');
    const pl = this.plugin, el = this.contentEl, { memePlace, memeReference } = incoherences(pl.notes().filter((n) => estObjet(n, pl.dossierModeles())));
    for (const [titre, aide, groupes] of [['Same place', 'Two items written at the same place: one of them has moved, or its note is wrong.', memePlace],
      ['Same Reference', 'The same product in two notes of one Type: entered twice, or a new batch that belongs in the first note.', memeReference]]) {
      el.createEl('h4', { text: `${titre} (${groupes.length})` });
      el.createDiv({ cls: 'labm-discret', text: groupes.length ? aide : 'Nothing found.' });
      for (const { cle, notes } of groupes) {
        const b = el.createDiv('labm-verif');
        b.createDiv({ text: cle, cls: 'labm-pos' });
        for (const n of notes) {
          const li = b.createDiv();
          li.createEl('a', { text: n.nom }).onclick = () => { this.close(); this.app.workspace.getLeaf('tab').openFile(n.fichier); };
          if (liste(n.fm[P.box]).length) { const m = li.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': 'Show on the storage map' } }); setIcon?.(m, 'map-pin'); m.onclick = () => { this.close(); pl.montrerDansLaCarte(n); }; }
        }
      }
    }
  }
}

class ChoixListe extends FuzzySuggestModal {
  constructor(app, choix, titre) { super(app); this.choix = choix; this.setPlaceholder(titre); }
  getItems() { return this.choix; }
  getItemText(c) { return c.texte; }
  onChooseItem(c) { c.faire(); }
}

// The place of an item in words: Freezer-D › Level-2 › Antibody_box_1 › I6 (no Position: placed by number order).
const lieuDe = (fm) => [P.storage, P.level, P.box, P.position].map((k) => liste(fm[k]).join(', ')).filter(Boolean).join(' › ');

// ----- Lab home: tiles on top, Orders in the middle, the latest events below -----
// Everything comes from Obsidian's memory (cache, file list, TFile.stat): no file is opened.
// ----- Primer coverage map: the page made by the genome script, shown here, and the primers it lacks -----
// The script writes a page (Primers_coverage.html) and a file of genome positions per sequence
// (primers_hg38_cache.json). A primer whose sequence is not in that file is not on the map yet.
const CARTE_AMORCES = 'lab-manager-primer-map';
// Primer sequences of the notes, cleaned like the script does: no spaces, U → T, only ACGT, 15 nt or more.
function sequencesAmorces(notes) {
  const r = [];
  for (const n of notes) for (const k of ['Forward sequence', 'Reverse sequence', 'Sequence']) {
    const seq = String(liste(n.fm[k])[0] ?? '').replace(/\s/g, '').toUpperCase().replace(/U/g, 'T');
    if (/^[ACGT]{15,}$/.test(seq)) r.push({ n, seq });
  }
  return r;
}
class VueCarteAmorces extends ItemView {
  constructor(feuille, plugin) { super(feuille); this.plugin = plugin; }
  getViewType() { return CARTE_AMORCES; }
  getDisplayText() { return 'Primer coverage map'; }
  getIcon() { return 'dna'; }
  async onOpen() { await this.dessiner(); }
  async dessiner() {
    const el = this.contentEl, v = this.app.vault; el.empty(); el.addClass('labm-carte-amorces');
    // Both files are found by name in Obsidian's file list; each is read once, when the map opens.
    const page = v.getFiles().find((f) => f.name === 'Primers_coverage.html'), positions = v.getFiles().find((f) => f.name === 'primers_hg38_cache.json');
    const tete = el.createDiv('labm-barre');
    tete.createEl('button', { text: 'Reload' }).onclick = () => this.dessiner();
    if (positions) {
      let connues = {};
      try { connues = JSON.parse(await v.cachedRead(positions)); } catch { /* unreadable: every primer counts as new */ }
      const manquent = sequencesAmorces(this.plugin.notes().filter((n) => /primer/i.test(liste_(n.fm[P.type])))).filter((x) => !(x.seq in connues));
      const noms = [...new Set(manquent.map((x) => x.n.nom))];
      tete.createSpan({ cls: noms.length ? 'labm-alerte' : 'labm-discret', text: noms.length ? `${noms.length} primer note${noms.length > 1 ? 's' : ''} not on the map yet: run the map script, then Reload.` : 'Every primer sequence is on the map.' });
      if (noms.length) { const d = el.createEl('details'); d.createEl('summary', { text: 'Which ones' }); for (const nom of noms.sort(ordreNaturel)) d.createDiv({ text: nom }); }
    }
    if (!page) return el.createDiv({ cls: 'labm-discret', text: 'No Primers_coverage.html in the vault: the map script has not been run yet.' });
    tete.createSpan({ cls: 'labm-discret', text: `Map made on ${new Date(page.stat.mtime).toLocaleDateString()}` });
    // The page keeps its own script (hover, pin, filter) in a sandboxed frame.
    el.createEl('iframe', { cls: 'labm-carte-cadre', attr: { sandbox: 'allow-scripts', srcdoc: await v.cachedRead(page) } });
  }
}

class VueAccueil extends ItemView {
  constructor(feuille, plugin) { super(feuille); this.plugin = plugin; }
  getViewType() { return ACCUEIL; }
  getDisplayText() { return 'Lab manager'; }
  getIcon() { return 'flask-conical'; }
  async onOpen() {
    const redessiner = debounce(() => this.dessiner(), 500, true);
    this.registerEvent(this.app.metadataCache.on('changed', redessiner));
    for (const e of ['create', 'delete', 'rename']) this.registerEvent(this.app.vault.on(e, redessiner));
    this.contentEl.addClass('labm', 'labm-accueil');
    this.dessiner();
  }
  tuile(el, icone, titre, sous, faire, cls = '', image = null) {
    const t = el.createEl('button', { cls: `labm-tuile ${cls}`, attr: { 'aria-label': `${titre} (drag to reorder, right-click for the icon)` } });
    const i = t.createDiv('labm-tuile-icone');
    // A picture of the icon library replaces the built-in icon; an svg follows the dark theme (CSS).
    if (image) i.createEl('img', { cls: `labm-icone-image${image.extension === 'svg' ? ' labm-icone-svg' : ''}`, attr: { src: this.app.vault.getResourcePath(image), alt: '' } });
    else setIcon?.(i, icone);
    t.createDiv({ text: titre, cls: 'labm-tuile-titre' });
    if (sous) t.createDiv({ text: sous, cls: 'labm-tuile-sous' });
    t.onclick = faire;
    return t;
  }
  // Right-click on a tile: change its icon, back to the automatic one, or remove a Base's tile.
  menuTuile(e, cle, titre, affichees) {
    const pl = this.plugin, sauver = async () => { await pl.saveData(pl.reglages); this.dessiner(); };
    const m = new Menu();
    m.addItem((i) => i.setTitle('Change icon…').setIcon('image').onClick(() => this.choisirIcone(cle, titre)));
    if (pl.reglages.iconesTuiles?.[cle]) m.addItem((i) => i.setTitle('Automatic icon').setIcon('rotate-ccw').onClick(async () => { delete pl.reglages.iconesTuiles[cle]; await sauver(); }));
    if (affichees.includes(cle)) m.addItem((i) => i.setTitle('Remove this tile').setIcon('x').onClick(async () => { pl.reglages.basesAccueil = affichees.filter((c) => c !== cle); await sauver(); }));
    m.showAtMouseEvent(e);
  }
  // The icons are the pictures of the icons folder (settings); the folder is filled with the plugin's icons the first time.
  async choisirIcone(cle, titre) {
    const pl = this.plugin, v = this.app.vault;
    if (!v.getAbstractFileByPath(D.icones)) {
      await pl.dossierPour(`${D.icones}/x`);
      const svgs = [...Object.entries(SVG_ICONES).map(([n, g]) => [n.replace(/^labm-/, ''), `<svg viewBox="0 0 100 100" width="24" height="24">${g}</svg>`]),
        ...ICONES_DE_DEPART.map((n) => [n, getIcon?.(n)?.outerHTML]).filter(([, x]) => x)];
      for (const [n, svg] of svgs) await v.create(`${D.icones}/${n}.svg`, svgDeFichier(svg));
      new Notice(`${svgs.length} icons put in ${D.icones}. Add your own svg or png files there.`);
    }
    const images = v.getFiles().filter((f) => f.path.startsWith(`${D.icones}/`) && IMAGES.test(f.extension)).sort((a, b) => ordreNaturel(a.basename, b.basename));
    new ChoixListe(this.app, images.map((f) => ({ texte: f.basename, faire: async () => {
      (pl.reglages.iconesTuiles ??= {})[cle] = f.path; await pl.saveData(pl.reglages); this.dessiner();
    } })), `Icon for "${titre}" (files of ${D.icones}):`).open();
  }
  // One event: the note, then the date and the kind on a second line, and who did it.
  lien(el, n, [date, genre, qui]) {
    const li = el.createEl('li');
    const a = li.createEl('a', { text: n.fm.Product && n.chemin.startsWith(`${D.commandes}/`) ? String(n.fm.Product) : n.nom }); a.onclick = () => this.app.workspace.getLeaf('tab').openFile(n.fichier);
    const d = li.createDiv({ cls: 'labm-recent-detail' });
    d.createSpan({ text: [date, genre].filter(Boolean).join(' · '), cls: 'labm-discret' });
    if (qui) d.createSpan({ text: qui, cls: 'labm-qui' });
  }
  dessiner() {
    const el = this.contentEl; el.empty();
    const pl = this.plugin, jour = aujourdhuiLocal(), modeles = pl.dossierModeles();
    const toutes = pl.notes(), objets = toutes.filter((n) => estObjet(n, modeles));
    // Header: the team logo (chosen in the settings or with "Add a logo"), then the title.
    const entete = el.createDiv('labm-accueil-tete');
    const logo = pl.reglages.logo && this.app.vault.getAbstractFileByPath(pl.reglages.logo);
    if (logo) {
      const img = entete.createEl('img', { cls: 'labm-logo', attr: { src: this.app.vault.getResourcePath(logo), alt: 'Logo', title: 'Click or right-click to change the logo' } });
      img.onclick = () => pl.choisirLogo();
      img.oncontextmenu = (e) => { e.preventDefault?.(); new Menu().addItem((i) => i.setTitle('Change logo…').setIcon('image').onClick(() => pl.choisirLogo()))
        .addItem((i) => i.setTitle('Remove logo').setIcon('trash-2').onClick(() => pl.changerLogo(''))).showAtMouseEvent(e); };
    }
    entete.createEl('h2', { text: 'Lab manager' });
    if (!logo) entete.createEl('button', { text: 'Add a logo', cls: 'labm-discret' }).onclick = () => pl.choisirLogo();

    // Locate a sample: the stored items matching what is typed, with their place; a click opens the map on the box.
    const zoneLoc = el.createDiv('labm-localiser');
    const avaitFocus = this.champLoc && globalThis.activeDocument?.activeElement === this.champLoc;
    const champ = this.champLoc = zoneLoc.createEl('input', { type: 'search', cls: 'labm-recherche', attr: { placeholder: 'Locate a sample: name, number, reference, owner, #tag…' } });
    champ.value = this.rechercheLoc ?? '';
    const res = zoneLoc.createEl('ul', 'labm-localiser-res');
    const ranges = objets.filter((n) => liste(n.fm[P.storage]).length);
    const montrer = () => {
      res.empty(); this.rechercheLoc = champ.value;
      if (!champ.value.trim()) return;
      const trouves = filtrer(ranges, champ.value).sort((a, b) => ordreNaturel(a.nom, b.nom));
      if (!trouves.length) { res.createEl('li', { text: 'Nothing matches.', cls: 'labm-discret' }); return; }
      for (const n of trouves.slice(0, 12)) {
        const li = res.createEl('li');
        li.createEl('a', { text: n.nom }).onclick = () => pl.montrerDansLaCarte(n);
        li.createSpan({ text: lieuDe(n.fm), cls: 'labm-discret' });
      }
      if (trouves.length > 12) res.createEl('li', { text: `${trouves.length - 12} more: refine the search.`, cls: 'labm-discret' });
      this.premierLoc = trouves[0];
    };
    champ.oninput = montrer;
    new TagsRecherche(this.app, champ, () => [...new Set(ranges.flatMap((n) => tagsDe(n.fm)))].sort(ordreNaturel)); // "#" proposes the tags, as in the map
    champ.onkeydown = (e) => { if (e.key === 'Enter' && this.premierLoc && champ.value.trim()) pl.montrerDansLaCarte(this.premierLoc); if (e.key === 'Escape') { champ.value = ''; montrer(); } };
    montrer();
    if (avaitFocus) champ.focus?.(); // a redraw while typing keeps the cursor

    // A vault with no item yet: what the plugin expects, and example templates to start from.
    if (!objets.length) {
      const g = el.createDiv('labm-demarrer');
      g.createEl('h3', { text: 'Get started' });
      g.createEl('p', { text: 'Each item of the lab (antibody, plasmid, reagent, cell stock…) is a note with a Type property. Its place is written in four properties: Storage (freezer, fridge, shelf…), Level (shelf or rack), Box and Position (place in the box, like B3 or 12). The storage map, the search and the Bases read these properties.' });
      g.createEl('p', { text: `New items are made from the templates of ${modeles}/ that have a Type. Orders use a template whose name contains "order", and their export uses the format notes of ${pl.dossierFormats()}/. Folders are set in the settings.` });
      g.createEl('button', { text: 'Create example templates', cls: 'mod-cta' }).onclick = () => pl.creerExemples();
    }

    // Tiles: actions, then one shortcut per Base of the vault. Their order is set by drag and drop.
    const tuiles = el.createDiv('labm-tuiles');
    const toutesBases = this.app.vault.getFiles().filter((f) => f.extension === 'base' && !estArchive(f.path)).sort((a, b) => ordreNaturel(a.basename, b.basename));
    const bases = basesAffichees(toutesBases.map((f) => f.path), pl.reglages.basesAccueil).map((c) => toutesBases.find((f) => f.path === c));
    // A Base whose name says nothing: its folder filters give the icon. Only those .base files are read, once per change.
    this.dossiers ??= new Map();
    const aLire = bases.filter((f) => !iconeDe(f.basename) && this.dossiers.get(f.path)?.mtime !== f.stat?.mtime);
    if (aLire.length) Promise.all(aLire.map(async (f) => this.dossiers.set(f.path, { mtime: f.stat?.mtime, d: dossiersDeBase(await this.app.vault.cachedRead(f)) }))).then(() => this.dessiner()).catch(() => {});
    const defs = new Map([
      ['new', ['plus', 'New item', 'From a template', () => pl.nouvelObjet(), 'labm-tuile-action']],
      ['map', ['refrigerator', 'Storage map', `${objets.filter((n) => n.fm[P.storage]).length} items stored`, () => pl.ouvrir(), 'labm-tuile-action']],
      ...bases.map((f) => [f.path, [iconeDeBase(f.basename, this.dossiers.get(f.path)?.d), f.basename, f.parent?.path && f.parent.path !== '/' ? f.parent.path : '', () => this.app.workspace.getLeaf('tab').openFile(f)]]),
    ]);
    const ordre = ordonner([...defs.keys()], pl.reglages.ordreTuiles);
    for (const cle of ordre) {
      const [icone, titre, sous, faire, cls = ''] = defs.get(cle);
      const image = pl.reglages.iconesTuiles?.[cle] && this.app.vault.getAbstractFileByPath(pl.reglages.iconesTuiles[cle]);
      const t = this.tuile(tuiles, icone, titre, sous, faire, cls, image);
      t.oncontextmenu = (e) => { e.preventDefault?.(); this.menuTuile(e, cle, titre, bases.map((f) => f.path)); };
      t.draggable = true;
      t.ondragstart = (e) => { e.dataTransfer?.setData('application/x-labm-tuile', cle); t.addClass('labm-glisse'); };
      t.ondragend = () => t.removeClass('labm-glisse');
      t.ondragover = (e) => { if ([...(e.dataTransfer?.types || [])].includes('application/x-labm-tuile')) { e.preventDefault(); t.addClass('labm-cible'); } };
      t.ondragleave = () => t.removeClass('labm-cible');
      t.ondrop = async (e) => {
        e.preventDefault(); t.removeClass('labm-cible');
        const de = e.dataTransfer?.getData('application/x-labm-tuile');
        if (!de || de === cle) return;
        pl.reglages.ordreTuiles = placerTuile(ordre, de, cle); await pl.saveData(pl.reglages); this.dessiner();
      };
    }
    // "+": a tile for a Base that has none yet.
    this.tuile(tuiles, 'plus-circle', 'Add a tile', 'For a Base', () => {
      const libres = toutesBases.filter((f) => !bases.includes(f));
      if (!libres.length) return new Notice('Every Base already has a tile. Create a .base file first.');
      new ChoixListe(this.app, libres.map((f) => ({ texte: f.path, faire: async () => {
        pl.reglages.basesAccueil = [...bases.map((b) => b.path), f.path]; await pl.saveData(pl.reglages); this.dessiner();
      } })), 'Base to add to the home page:').open();
    }, 'labm-tuile-plus');

    // Orders. In black: the requests written by a lab member (Status: Requested), to send to the managers.
    // In light grey: suggestions (stock under 20 % or expired) that nobody has requested yet.
    const cmd = el.createDiv('labm-commandes');
    const tete = cmd.createDiv('labm-commandes-tete');
    tete.createEl('h3', { text: 'Orders' });
    tete.createEl('button', { text: 'New reference', cls: 'mod-cta' }).onclick = () => pl.commander(null);
    tete.createEl('button', { text: 'Reorder an item…' }).onclick = () => new ChoixListe(this.app, objets.map((n) => ({ texte: `${n.nom}${n.fm.Reference ? ` (${liste_(n.fm.Reference)})` : ''}`, faire: () => pl.commander(n) })), 'Item to order again:').open();
    // Requests to send (black), then the ones sent in the last 30 days (ticked, faded): the box in front of each
    // product says it has been ordered; unticking it puts the request back.
    const ilYa30 = (() => { const d = new Date(`${jour}T12:00:00`); d.setDate(d.getDate() - 30); return d.toISOString().slice(0, 10); })();
    const deCommande = toutes.filter((n) => n.chemin.startsWith(`${D.commandes}/`));
    const parFournisseur = (x, y) => ordreNaturel(liste_(x.fm[O.vendeur]), liste_(y.fm[O.vendeur])) || ordreNaturel(x.nom, y.nom);
    const demandes = deCommande.filter((n) => n.fm[O.statut] === DEMANDEE).sort(parFournisseur);
    const envoyees = deCommande.filter((n) => n.fm[O.statut] === ENVOYEE && (jourDe(n.fm.Created) || '') >= ilYa30).sort(parFournisseur);
    // Export bar, always visible: format, then copy every request still to send.
    // Formats: the notes of the order formats folder (taken from the file list), else one simple table.
    const formats = this.app.vault.getMarkdownFiles().filter((f) => f.parent?.path === pl.dossierFormats()).sort((a, b) => ordreNaturel(a.basename, b.basename));
    const choisi = formats.find((f) => f.basename === pl.reglages.formatExport) || formats[0];
    const exporter = async (notes) => {
      const fms = notes.map((n) => n.fm), r = pl.reglages;
      const texte = choisi ? exportDepuisFormat(await this.app.vault.cachedRead(choisi), fms, { today: jour, name: r.proprietaire || '', email: r.email || '', phone: r.telephone || '', service: r.service || '' })
        : exportSimple(fms, pl.modeleCommande().fm);
      await navigator.clipboard.writeText(texte);
      new Notice(`${notes.length} order${notes.length > 1 ? 's' : ''} copied${choisi ? ` in the "${choisi.basename}" format` : ''}: paste into a spreadsheet.`);
    };
    const barre = cmd.createDiv('labm-barre labm-export');
    if (formats.length > 1) {
      barre.createSpan({ text: 'Format', cls: 'labm-discret' });
      const format = barre.createEl('select', { cls: 'dropdown' });
      for (const f of formats) format.createEl('option', { value: f.basename, text: f.basename });
      format.value = choisi.basename;
      format.onchange = async () => { pl.reglages.formatExport = format.value; await pl.saveData(pl.reglages); this.dessiner(); };
    }
    const bCopier = barre.createEl('button', { text: `Copy the ${demandes.length} request${demandes.length > 1 ? 's' : ''}${choisi ? ` (${choisi.basename})` : ''}` });
    bCopier.disabled = !demandes.length;
    bCopier.onclick = () => exporter(demandes);
    barre.createSpan({ cls: 'labm-discret', text: demandes.length ? 'One order only: the copy icon at the end of its row.' : 'No request yet: use Request, New reference or Reorder an item.' });
    // An item already requested is no longer suggested: the request links it in its body (links from the cache).
    const lies = new Set(demandes.flatMap((n) => (this.app.metadataCache.getFileCache(n.fichier)?.links || []).map((l) => l.link)));
    const suggestions = aRacheter(objets, jour).filter((x) => !lies.has(x.n.nom));
    const t = cmd.createEl('table', { cls: 'labm-table labm-table-commandes' });
    const h = t.createEl('tr');
    for (const x of ['Ordered', 'Product', 'Vendor', 'Reference', 'Qty', 'Unit price', 'Total', 'Requested by', '']) h.createEl('th', { text: x });
    for (const n of [...demandes, ...envoyees]) {
      const fait = n.fm[O.statut] === ENVOYEE;
      const tr = t.createEl('tr', { cls: fait ? 'labm-envoyee' : 'labm-demande' });
      const c = tr.createEl('td').createEl('input', { type: 'checkbox', attr: { 'aria-label': `${n.fm.Product}: ordered` } });
      c.checked = fait;
      c.onchange = () => pl.changerStatut([n], c.checked ? ENVOYEE : DEMANDEE);
      const a = tr.createEl('td').createEl('a', { text: String(n.fm.Product) }); a.onclick = () => this.app.workspace.getLeaf('tab').openFile(n.fichier);
      for (const v of [liste_(n.fm[O.vendeur]), liste_(n.fm.Reference), qteDe(n.fm), deuxDecimales(liste(n.fm.Price)[0]), deuxDecimales(totalDe(n.fm)), liste_(n.fm.authors) || liste_(n.fm[P.owner]) || '?']) tr.createEl('td', { text: String(v) });
      const fin = tr.createEl('td');
      const bc = fin.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': 'Copy this order' } }); setIcon?.(bc, 'copy');
      bc.onclick = () => exporter([n]);
      // Sent: "Received" refills its item (or makes a new one), then asks where it is stored.
      if (fait) fin.createEl('button', { text: 'Received' }).onclick = () => pl.recevoir(n);
    }
    // Grouped by type: the first of each type stays visible, its arrow shows the others.
    this.groupesOuverts ??= new Set();
    const parType = new Map();
    for (const x of suggestions) { const ty = liste_(x.n.fm[P.type]) || '?'; if (!parType.has(ty)) parType.set(ty, []); parType.get(ty).push(x); }
    for (const [ty, groupe] of [...parType].sort((a, b) => ordreNaturel(a[0], b[0]))) groupe.forEach(({ n, niv, per }, i) => {
      const tr = t.createEl('tr', { cls: 'labm-suggestion' });
      const t0 = tr.createEl('td');
      const ouvert = this.groupesOuverts.has(ty);
      if (i === 0) {
        const fl = t0.createSpan({ cls: 'labm-groupe', text: groupe.length > 1 ? `${ouvert ? '▼' : '▶'} ${ty} (${groupe.length})` : ty });
        if (groupe.length > 1) fl.onclick = () => { ouvert ? this.groupesOuverts.delete(ty) : this.groupesOuverts.add(ty); this.dessiner(); };
      } else if (!ouvert) tr.addClass('labm-cache');
      const td = tr.createEl('td');
      const a = td.createEl('a', { text: n.nom }); a.onclick = () => this.app.workspace.getLeaf('tab').openFile(n.fichier);
      td.createSpan({ cls: 'labm-pourquoi', text: [niv != null && niv < 20 ? `stock ${niv} %` : '', per === 'expired' ? 'expired' : ''].filter(Boolean).join(', ') });
      for (const v of [liste_(n.fm.Origin), liste_(n.fm.Reference), '', '', '', '']) tr.createEl('td', { text: String(v) });
      tr.createEl('td').createEl('button', { text: 'Request' }).onclick = () => pl.commander(n);
    });
    if (!demandes.length && !envoyees.length && !suggestions.length) cmd.createDiv({ cls: 'labm-discret', text: 'No request and nothing to suggest.' });

    // The latest events, five per column, from Obsidian's memory.
    const cols = el.createDiv('labm-recents');
    const colonne = (titre, lignes, detail) => { const c = cols.createDiv('labm-recent'); c.createEl('h4', { text: titre }); const ul = c.createEl('ul'); if (!lignes.length) ul.createEl('li', { text: 'Nothing yet.', cls: 'labm-discret' }); for (const { n, t } of lignes) this.lien(ul, n, detail(n, t)); };
    const jourDeMs = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
    const qui = (n) => liste_(n.fm.authors) || liste_(n.fm[P.owner]);
    colonne('Created', recents(objets, (n) => jourDe(n.fm[P.cree]) || (n.fichier.stat?.ctime ? jourDeMs(n.fichier.stat.ctime) : null)), (n, t) => [t, n.fm[P.type], qui(n)]);
    colonne('Modified', recents(objets, (n) => n.fichier.stat?.mtime || null), (n, t) => [jourDeMs(t), n.fm[P.type], '']); // Obsidian does not know who modified a note
    const commandes = toutes.filter((n) => n.chemin.startsWith(`${D.commandes}/`) && n.fm.Product);
    colonne('Ordered', recents(commandes, (n) => jourDe(n.fm.Created) || (n.fichier.stat?.ctime ? jourDeMs(n.fichier.stat.ctime) : null)), (n, t) => [t, liste_(n.fm[O.statut]), qui(n)]);
  }
}

class LabManager extends Plugin {
  async onload() {
    const lu = (await this.loadData()) || {};
    this.reglages = { ...REGLAGES_DEFAUT, ...lu, contenants: { ...lu.contenants } };
    for (const [k, v] of Object.entries(this.reglages.dossiers || {})) if (v) D[k] = v;
    this.api = { openForm: (def, options) => ouvrirFormulaire(this.app, def, options) };
    this.registerView(VUE, (f) => new VueLab(f, this));
    this.registerView(ACCUEIL, (f) => new VueAccueil(f, this));
    this.registerView(CARTE_AMORCES, (f) => new VueCarteAmorces(f, this));
    this.addCommand({ id: 'carte-amorces', name: 'Open primer coverage map', callback: async () => { const fe = this.app.workspace.getLeaf('tab'); await fe.setViewState({ type: CARTE_AMORCES, active: true }); this.app.workspace.revealLeaf(fe); } });
    for (const [nom, svg] of Object.entries(SVG_ICONES)) addIcon?.(nom, svg);
    this.addCommand({ id: 'accueil', name: 'Open Lab manager (home page)', callback: () => this.accueil() });
    this.addRibbonIcon('flask-conical', 'Open Lab manager', () => this.accueil()); // the home first; its "Storage map" tile opens the map
    this.addCommand({ id: 'ouvrir', name: 'Open storage map', callback: () => this.ouvrir() });
    this.addCommand({ id: 'nouvel-objet', name: 'New item from template', callback: () => this.nouvelObjet() });
    this.addCommand({ id: 'nouveau-lot', name: 'New cell stock', callback: () => this.nouveauLot() });
    this.addCommand({ id: 'import-tableau', name: 'Import items from a CSV or Excel table', callback: () => { const ms = this.modeles(); if (!ms.length) return new Notice('Lab manager: no template with a Type property in the templates folder.'); new ChoixModele(this.app, ms, (m) => this.importerTableau(m)).open(); } });
    this.addCommand({
      id: 'ranger', name: 'Store the active note (Storage, Level, Box, Position)',
      checkCallback: (verif) => { const f = this.app.workspace.getActiveFile(); if (!f || f.extension !== 'md') return false; if (!verif) this.ranger(f); return true; },
    });
    this.addCommand({ id: 'etiquette', name: 'Print a label for the active note', checkCallback: (verif) => {
      const f = this.app.workspace.getActiveFile(), fm = f && this.app.metadataCache.getFileCache(f)?.frontmatter; if (!fm) return false;
      if (!verif) imprimer(`Label ${f.basename}`, [htmlEtiquettes([{ nom: f.basename, chemin: f.path, fm }], this.app.vault.getName(), aujourdhuiLocal())]);
      return true;
    } });
    this.addCommand({ id: 'verifier', name: 'Check the lab (same place, same Reference)', callback: () => new Verification(this.app, this).open() });
    this.addCommand({ id: 'annuler', name: 'Undo the last change made by Lab manager', callback: () => this.annuler() });
    const surNote = (faire, archive) => (verif) => { const f = this.app.workspace.getActiveFile(); if (!f || f.extension !== 'md' || estArchive(f.path) !== archive) return false; if (!verif) faire(f); return true; };
    this.addCommand({ id: 'archiver', name: 'Archive the active note (used up or thrown away)', checkCallback: surNote((f) => this.archiver(f), false) });
    this.addCommand({ id: 'restaurer', name: 'Restore the active note from the archive', checkCallback: surNote((f) => this.restaurer(f), true) });
    // Right-click on a note (file explorer, tab, link): Archive item / Restore from archive.
    this.registerEvent(this.app.workspace.on('file-menu', (menu, f) => {
      if (!(f instanceof TFile) || f.extension !== 'md') return;
      const archive = estArchive(f.path);
      menu.addItem((i) => i.setTitle(archive ? 'Restore from archive' : 'Archive item').setIcon(archive ? 'archive-restore' : 'archive').onClick(() => (archive ? this.restaurer(f) : this.archiver(f))));
    }));
    this.addSettingTab(new Reglages(this.app, this));
    this.installerJournal();
    this.app.workspace.onLayoutReady?.(() => this.fusionnerJournal());
    this.addCommand({ id: 'fusion-journal', name: 'Merge activity log notes from another vault…', callback: () => this.choisirJournalExterne() });
  }
  onunload() { this.ecrireJournal?.run?.(); }

  // ----- Activity log -----
  // Every write made from this Obsidian goes through the vault (editor, properties, file explorer,
  // other plugins). Its methods are wrapped here, so a change made by a colleague's Obsidian, which
  // reaches this one as a file event, is never logged twice nor under the wrong name.
  installerJournal() {
    const v = this.app.vault, j = this;
    this.journalTampon = [];
    this.journalTexte = new Map(); // path → when "text edited" was last logged
    this.ecrireJournal = debounce(() => this.viderJournal(), 5000, true);
    const fmAvant = (f) => { const x = this.app.metadataCache.getFileCache?.(f)?.frontmatter; return x ? structuredClone(x) : {}; };
    const fmApres = (texte) => { const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(texte || ''); try { return m ? parseYaml(m[1]) || {} : {}; } catch { return null; } };
    const garder = (nom, faire, objet = v) => {
      const orig = objet?.[nom]; if (typeof orig !== 'function') return;
      objet[nom] = function (...a) { return faire(orig.bind(objet), ...a); };
      this.register(() => { objet[nom] = orig; });
    };
    const cree = async (o, ...a) => { const f = await o(...a); j.noter({ action: 'created', chemin: f.path }); return f; };
    garder('create', cree); garder('createBinary', cree); garder('copy', cree);
    garder('modify', async (o, f, data, opt) => { const avant = fmAvant(f); await o(f, data, opt); j.noter({ action: 'modified', chemin: f.path, avant, apres: fmApres(data) }); });
    garder('process', async (o, f, fn, opt) => {
      const avant = fmAvant(f); let change = false;
      const r = await o(f, (d) => { const x = fn(d); change = x !== d; return x; }, opt);
      if (change) j.noter({ action: 'modified', chemin: f.path, avant, apres: fmApres(r) });
      return r;
    });
    garder('append', async (o, f, ...a) => { await o(f, ...a); j.noter({ action: 'modified', chemin: f.path }); });
    garder('rename', async (o, f, vers) => {
      const ancien = f.path; await o(f, vers);
      const parent = (c) => c.split('/').slice(0, -1).join('/');
      j.noter({ action: parent(ancien) === parent(f.path) ? 'renamed' : 'moved', chemin: f.path, ancien, dossier: !(f instanceof TFile) });
    });
    const efface = async (o, f, ...a) => { const chemin = f.path, dossier = !(f instanceof TFile); await o(f, ...a); j.noter({ action: 'deleted', chemin, dossier }); };
    garder('trash', efface); garder('delete', efface);
    // Obsidian sends a deleted file to the system trash without the vault; the same path twice in a batch is one line.
    garder('trashFile', async (o, f) => { const chemin = f.path, dossier = !(f instanceof TFile), ok = await o(f); if (ok) j.noter({ action: 'deleted', chemin, dossier }); return ok; }, this.app.fileManager);
  }
  // A log copied into the folder under another name ("2026-12 Jane.md", a copy from the offline
  // vault) is merged into the month notes when Obsidian starts, then sent to the trash.
  // A file with anything else than log entries in it is left alone.
  async fusionnerJournal() {
    const d = this.reglages.journal, a = this.app.vault.adapter;
    if (!d) return;
    const autres = this.app.vault.getFiles().filter((f) => f.parent?.path === d && f.extension === 'md' && !/^\d{4}-\d\d$/.test(f.basename));
    let n = 0;
    for (const f of autres) {
      try {
        const { entrees, propre } = lireJournal(await a.read(f.path));
        if (!propre || !entrees.length) continue;
        await this.verserDansJournal(entrees);
        await this.app.vault.trash(f, true); n++; // system trash: the file can still be taken back
      } catch (err) { console.error(`Lab manager: ${f.path} not merged`, err); }
    }
    if (n) new Notice(`Activity log: ${n} file(s) merged into the month notes.`);
  }
  // Each entry joins the note of the month of its own date (the file's name plays no part);
  // an entry already there is not added twice. Returns how many entries were added.
  async verserDansJournal(entrees) {
    const d = this.reglages.journal, a = this.app.vault.adapter, parMois = new Map();
    for (const e of entrees) { const m = dateJournal(e).slice(0, 7); if (m) parMois.set(m, [...(parMois.get(m) || []), e]); }
    let ajoutees = 0;
    if (!(await a.exists(d))) await a.mkdir(d);
    for (const [mois, es] of parMois) {
      const c = `${d}/${mois}.md`, avant = (await a.exists(c)) ? await a.read(c) : TETE_JOURNAL;
      // ponytail: read then write; a line a colleague appends in that same instant could be lost
      const apres = fusionnerJournaux(avant, es.map((e) => `${e}\n`).join(''));
      if (apres !== avant) { await a.write(c, apres); ajoutees += lireJournal(apres).entrees.length - lireJournal(avant).entrees.length; }
    }
    return ajoutees;
  }
  // Command: pick log notes anywhere on the computer (the offline vault) and merge them, with no
  // copy into the vault and nothing to rename.
  choisirJournalExterne() {
    if (!this.reglages.journal) return new Notice('Set the activity log folder in the settings first.');
    const i = activeDocument.createElement('input');
    Object.assign(i, { type: 'file', multiple: true, accept: '.md' });
    i.onchange = async () => {
      let n = 0, refus = [];
      for (const f of i.files) {
        const { entrees, propre } = lireJournal(await f.text());
        if (!propre || !entrees.length) { refus.push(f.name); continue; }
        n += await this.verserDansJournal(entrees);
      }
      new Notice(`Activity log: ${n} entr${n === 1 ? 'y' : 'ies'} added.${refus.length ? ` Not a log, left out: ${refus.join(', ')}.` : ''}`);
    };
    i.click();
  }
  noter(e) {
    const d = this.reglages.journal;
    if (!d || [e.chemin, e.ancien].some((c) => c && (c === d || c.startsWith(`${d}/`)))) return; // the log does not log itself
    if (e.action === 'modified' && !(e.avant && e.apres && changementsFm(e.avant, e.apres).length)) {
      // ponytail: typing saves every few seconds; one "text edited" line per note per 15 min is enough
      const t = Date.now(), avant = this.journalTexte.get(e.chemin);
      if (avant && t - avant < 15 * 60000 && !this.journalTampon.some((x) => x.chemin === e.chemin)) return;
      this.journalTexte.set(e.chemin, t); e.texte = true;
    }
    this.journalTampon = fusionner(this.journalTampon, e);
    this.ecrireJournal();
  }
  // A batch is written 5 s after the last change: a move of 10 tubes is one entry.
  async viderJournal() {
    const tampon = this.journalTampon; this.journalTampon = [];
    const d = this.reglages.journal;
    if (!tampon.length || !d) return;
    const quand = new Date(), a = this.app.vault.adapter, chemin = normalizePath(`${d}/${moisJournal(quand)}.md`);
    const qui = this.qui();
    try {
      if (!(await a.exists(d))) await a.mkdir(d);
      // ponytail: append adds at the end of the file without reading it, so two colleagues writing
      // in the same second do not erase each other's line (true on the SMB share as on a disk).
      const tete = (await a.exists(chemin)) ? '' : TETE_JOURNAL; // a new month's note gets the tag
      await a.append(chemin, tete + texteJournal(quand, qui, tampon));
    } catch (err) { console.error('Lab manager: activity log not written', err); }
  }

  // ----- Undo -----
  // Every write goes through modifier(): it keeps the old value of each property that changed.
  // retenir() stacks one action (a move, a box, a rename) and shows a notice with an Undo button.
  async modifier(fichier, changer) { return (await this.modifierPlusieurs([[fichier, changer]]))[0]; }
  async ecrireFm(fichier, changer) {
    let retour = {};
    await this.app.fileManager.processFrontMatter(fichier, (fm) => { const avant = structuredClone(fm); changer(fm); retour = differences(avant, fm); });
    return { chemin: fichier.path, retour };
  }
  qui() { return nomUtilisateur(this.app.vault.configDir, (() => { try { return require('os').userInfo().username; } catch { return ''; } })()); }

  // ----- Shared vault: a colleague saved the note after this Obsidian last read it -----
  // On an SMB share Obsidian hears of other people's saves late. Before writing, the file's time on
  // the disk is compared with the one Obsidian knows; only the notes about to be written are read.
  async changeesSurLeDisque(fichiers) {
    const a = this.app.vault.adapter, r = [];
    for (const f of fichiers) {
      let st; try { st = await a.stat(f.path); } catch { continue; }
      if (!st?.mtime || !f.stat?.mtime || st.mtime <= f.stat.mtime + 2000) continue; // ponytail: 2 s, SMB rounds file times
      let disque; try { const y = enteteYaml(await a.read(f.path)); disque = y ? parseYaml(y) || {} : {}; } catch { continue; }
      const vu = this.app.metadataCache.getFileCache(f)?.frontmatter || {};
      if (Object.keys(differences(vu, disque)).length) r.push({ fichier: f, vu, disque, mtime: st.mtime });
    }
    return r;
  }
  // liste: [[fichier, changer], …]. Changed notes are shown in one window: the ticked ones get this
  // change over the colleague's version, with this person in authors and a line in the log.
  async modifierPlusieurs(liste) {
    const conflits = await this.changeesSurLeDisque(liste.map(([f]) => f));
    let gardees = new Set();
    if (conflits.length) {
      for (const k of conflits) { k.mien = structuredClone(k.disque); liste.find(([f]) => f === k.fichier)[1](k.mien); }
      const choix = await new Promise((fin) => new Conflits(this.app, conflits, fin).open());
      gardees = new Set(conflits.map((k) => k.fichier.path).filter((c) => !choix?.has(c)));
      if (gardees.size) new Notice(`Not written, the version on the disk is kept: ${conflits.filter((k) => gardees.has(k.fichier.path)).map((k) => k.fichier.basename).join(', ')}.`, 8000);
    }
    const qui = this.qui(), r = [];
    for (const [f, changer] of liste) {
      if (gardees.has(f.path)) { r.push({ chemin: f.path, retour: {} }); continue; }
      const k = conflits.find((x) => x.fichier === f);
      if (!k) { r.push(await this.ecrireFm(f, changer)); continue; }
      r.push(await this.ecrireFm(f, (fm) => { changer(fm); fm.authors = Array.isArray(fm.authors) || fm.authors == null ? [qui] : qui; }));
      this.noter({ action: 'overwrote', chemin: f.path, version: dateSeconde(k.mtime), avant: k.vu, apres: k.disque });
    }
    return r;
  }
  retenir(texte, ecrits) {
    ecrits = ecrits.filter((e) => Object.keys(e.retour).length);
    this.annulations ??= [];
    if (ecrits.length) { this.annulations.push({ texte, ecrits }); this.annulations.splice(0, this.annulations.length - 20); } // ponytail: last 20 actions, in memory only
    if (ecrits.length) this.app.workspace.getLeavesOfType?.(VUE).forEach((l) => l.view?.dessinerArbre?.()); // the map's Undo button wakes up
    const n = new Notice(texte, ecrits.length ? 8000 : 4000);
    const b = ecrits.length && n.noticeEl?.createEl?.('button', { text: 'Undo', cls: 'labm-annuler' });
    if (b) b.onclick = (e) => { e.stopPropagation?.(); n.hide?.(); this.annuler(); };
  }
  async annuler() {
    const a = (this.annulations ??= []).pop();
    if (!a) return new Notice('Nothing to undo.');
    // Only the properties the action changed are written back; what a colleague changed since stays.
    for (const { chemin, retour } of a.ecrits) {
      const f = this.app.vault.getAbstractFileByPath(chemin);
      if (f) await this.app.fileManager.processFrontMatter(f, (fm) => appliquer(fm, retour));
    }
    new Notice(`Undone: ${a.texte}`);
  }

  // ----- Archive -----
  async dossierPour(chemin) {
    const parties = chemin.split('/').slice(0, -1);
    for (let i = 1; i <= parties.length; i++) { const d = parties.slice(0, i).join('/'); if (!this.app.vault.getAbstractFileByPath(d)) await this.app.vault.createFolder(d); }
  }
  async archiver(f) {
    if (!window.confirm(`Archive "${f.basename}"? The note moves to ${D.archives}/ and leaves the storage map. Nothing is deleted; "Restore from archive" brings it back.`)) return;
    const cible = cheminLibre(cheminArchive(f.path), (c) => !!this.app.vault.getAbstractFileByPath(c));
    await this.dossierPour(cible);
    await this.app.fileManager.processFrontMatter(f, (fm) => { fm[ARCHIVE] = aujourdhuiLocal(); });
    await this.app.fileManager.renameFile(f, cible); // Obsidian's own move: links to the note follow
    new Notice(`${f.basename} archived.`);
  }
  async restaurer(f) {
    const cible = cheminRestaure(f.path);
    if (this.app.vault.getAbstractFileByPath(cible)) return new Notice(`Not restored: ${cible} already exists.`);
    await this.dossierPour(cible);
    await this.app.fileManager.processFrontMatter(f, (fm) => { delete fm[ARCHIVE]; });
    await this.app.fileManager.renameFile(f, cible);
    new Notice(`${f.basename} restored to ${cible}.`);
  }

  async ouvrir() {
    const deja = this.app.workspace.getLeavesOfType(VUE)[0];
    const feuille = deja || this.app.workspace.getLeaf('tab');
    if (!deja) await feuille.setViewState({ type: VUE, active: true });
    this.app.workspace.revealLeaf(feuille);
  }

  async accueil() {
    const deja = this.app.workspace.getLeavesOfType(ACCUEIL)[0];
    const feuille = deja || this.app.workspace.getLeaf('tab');
    if (!deja) await feuille.setViewState({ type: ACCUEIL, active: true });
    this.app.workspace.revealLeaf(feuille);
  }
  // Locate a sample (search field of the Lab home): the map opens on the item's box, the tube outlined.
  async montrerDansLaCarte(n) {
    await this.ouvrir();
    const v = this.app.workspace.getLeavesOfType(VUE)[0]?.view; if (!v) return;
    const b = liste(n.fm[P.box])[0];
    v.recherche = n.nom; if (v.champ) v.champ.value = n.nom; v.dates = false;
    v.choix = b ? { s: liste(n.fm[P.storage])[0] ?? '—', l: liste(n.fm[P.level])[0] ?? '—', b } : null;
    v.dessinerArbre();
  }
  // The logo of the Lab home: any picture of the vault, picked in a searchable list; kept in the settings.
  choisirLogo() {
    const images = this.app.vault.getFiles().filter((f) => IMAGES.test(f.extension)).map((f) => f.path).sort(ordreNaturel);
    new ChoixListe(this.app, images.map((c) => ({ texte: c, faire: () => this.changerLogo(c) })), 'Picture for the logo of the Lab home').open();
  }
  async changerLogo(chemin) {
    this.reglages.logo = chemin; await this.saveData(this.reglages);
    for (const f of this.app.workspace.getLeavesOfType(ACCUEIL)) f.view?.dessiner?.();
  }
  // The box in front of an order: Sent when ticked, Requested again when unticked (with Undo).
  async changerStatut(notes, statut) {
    const ecrits = await this.modifierPlusieurs(notes.map((n) => [n.fichier, (fm) => { fm[O.statut] = statut; }]));
    this.retenir(`${notes.map((n) => n.fm.Product).join(', ')}: ${statut === ENVOYEE ? 'ordered' : 'back to the requests'}.`, ecrits);
  }
  // A received order: its item (linked in its body) goes back to 100 %, else a new item is made from
  // a template with the order's fields. Then the item is placed: on the map if it has a box, else Store.
  async recevoir(commande) {
    const liens = new Set((this.app.metadataCache.getFileCache(commande.fichier)?.links || []).map((l) => l.link));
    const objet = this.notes().find((n) => liens.has(n.nom) && estObjet(n, this.dossierModeles()));
    const recue = async () => this.retenir(`${commande.fm.Product}: received`, [await this.modifier(commande.fichier, (fm) => { fm[O.statut] = RECUE; })]);
    if (objet) {
      if (NIVEAU in objet.fm) this.retenir(`${objet.nom}: stock level 100 %`, [await this.modifier(objet.fichier, (fm) => { fm[NIVEAU] = 100; })]);
      await recue();
      return liste(objet.fm[P.box]).length ? this.montrerDansLaCarte(objet) : this.ranger(objet.fichier);
    }
    const ms = this.modeles();
    if (!ms.length) return new Notice('Lab manager: no template with a Type property in the templates folder.');
    new ChoixModele(this.app, ms, (m) => this.depuisModele(m, depuisCommande(commande.fm), async (f) => { await recue(); this.ranger(f); })).open();
  }
  // A new order note in Orders/, prefilled from an item (n) or empty for a new reference.
  // The order template: chosen in the settings, else a template whose name contains "order";
  // its properties come from Obsidian's memory. No template: Vendor, Reference, Quantity, Price, Link.
  modeleCommande() {
    const m = this.dossierModeles(), f = this.app.vault.getAbstractFileByPath(this.reglages.modeleCommande || '')
      || this.app.vault.getMarkdownFiles().find((x) => x.parent?.path === m && /order/i.test(x.basename));
    const fm = f && this.app.metadataCache.getFileCache(f)?.frontmatter;
    return { fm: fm ? { ...fm } : MODELE_COMMANDE, chemin: fm ? f.path : null };
  }
  commander(n) {
    const commandes = this.notes().filter((x) => x.chemin.startsWith(`${D.commandes}/`)).map((x) => x.fm), modele = this.modeleCommande().fm;
    const champs = [{ cle: 'Product', libelle: 'Product', requis: true },
      ...champsCommande(modele).map((k) => ({ cle: k, libelle: k, type: typeof modele[k] === 'number' || k === 'Price' || k === O.qte ? 'number' : /date/i.test(k) ? 'date' : 'text',
        suggestions: typeof modele[k] === 'boolean' ? ['Yes', 'No'] : valeursConnues(k === O.vendeur ? [...commandes, ...this.notes().map((x) => ({ [k]: x.fm.Origin }))] : commandes, k) })),
      { cle: 'authors', libelle: 'Requested by', suggestions: valeursConnues(commandes, 'authors') }];
    // The item gives its Reference, Link and Vendor (Origin); an earlier order of it gives its other fields
    // (and the vendor it was bought from), except the quantity, dates and quotation.
    const avant = n && this.notes().filter((x) => x.chemin.startsWith(`${D.commandes}/`) && (this.app.metadataCache.getFileCache(x.fichier)?.links || []).some((l) => l.link === n.nom)).sort((x, y) => ordreNaturel(String(y.fm.Created ?? ''), String(x.fm.Created ?? '')))[0]?.fm;
    const valeurs = { Product: n ? n.nom : '', authors: this.reglages.proprietaire };
    for (const k of champsCommande(modele)) {
      const a = avant && k !== O.qte && !/date|quot/i.test(k) ? avant[k] : null;
      const garde = typeof a === 'boolean' ? (a ? 'Yes' : 'No') : liste_(a);
      const deLObjet = n ? liste_(k === 'Reference' ? n.fm.Reference : k === 'Link' ? n.fm['Web page'] : null) : '';
      valeurs[k] = deLObjet || garde || (k === O.vendeur && n ? liste_(n.fm.Origin) : modele[k] == null || typeof modele[k] === 'boolean' ? '' : liste_(modele[k]));
    }
    new Formulaire(this.app, definition(n ? `Order again: ${n.nom}` : 'New order', champs), valeurs, async (v) => {
      const { fm, nom } = noteDeCommande(v, { date: aujourdhuiLocal(), auteur: this.reglages.proprietaire, modele });
      if (!fm.Product) throw new Error('Product is required.');
      const chemin = cheminLibre(normalizePath(`${D.commandes}/${nom}.md`), (c) => !!this.app.vault.getAbstractFileByPath(c));
      await this.dossierPour(chemin);
      // The item is linked in the body (a backlink in its note), not in a new property.
      const f = await this.app.vault.create(chemin, `---\n${stringifyYaml(fm)}---\n${n ? `Order again of [[${n.nom}]].\n` : ''}`);
      new Notice(`Order created: ${f.path}`);
      this.app.workspace.getLeaf('tab').openFile(f);
    }).open();
  }

  // All notes with front matter, taken from Obsidian's memory: no file opened.
  notes() {
    const cache = this.app.metadataCache, r = [];
    for (const f of this.app.vault.getMarkdownFiles()) {
      if (estArchive(f.path)) continue; // archived: out of the storage map, the search and the suggestions
      const fm = cache.getFileCache(f)?.frontmatter;
      if (fm) r.push({ fichier: f, chemin: f.path, fm, nom: f.basename });
    }
    return r;
  }

  async deplacerObjet(chemin, de, vers) {
    const f = this.app.vault.getAbstractFileByPath(chemin);
    if (!f) throw new Error(`note not found: ${chemin}`);
    const e = await this.modifier(f, (fm) => appliquer(fm, deplacementObjet(fm, de, vers)));
    this.retenir(`${f.basename} → ${[vers.s, vers.l, vers.b, vers.position].filter((x) => x && x !== '—').join(' › ')}`, [e]);
  }

  // One tube used. The last one: the item is offered for the archive.
  async utiliserUn(n) {
    let reste = null;
    const e = await this.modifier(n.fichier, (fm) => { const v = unDeMoins(fm[P.stock]); if (v) { fm[P.stock] = v; reste = v; } });
    if (reste == null || !Object.keys(e.retour).length) return; // nothing left to count, or the colleague's version was kept
    this.retenir(`${n.nom}: one used, ${liste(reste).join(', ')} left`, [e]);
    if (liste(reste).some((x) => /^0\s/.test(x))) await this.archiver(n.fichier);
  }
  async ecrireNiveau(fichier, v) {
    this.retenir(`${fichier.basename}: stock level ${v} %`, [await this.modifier(fichier, (fm) => { fm[NIVEAU] = v; })]);
  }

  // A storage unit is renamed: Storage changes in each of its notes, after confirmation.
  async renommerMeuble(ancien, nouveau) {
    const cibles = this.notes().filter((n) => liste(n.fm[P.storage]).includes(ancien));
    if (cibles.length && !window.confirm(`Rename ${ancien} to ${nouveau}? ${cibles.length} note${cibles.length > 1 ? 's' : ''} will be changed.`)) return false;
    const ecrits = await this.modifierPlusieurs(cibles.map((n) => [n.fichier, (fm) => { fm[P.storage] = renommage(fm[P.storage], ancien, nouveau); }]));
    this.retenir(`${ancien} renamed to ${nouveau} (${cibles.length} notes).`, ecrits); // Undo puts the notes back, not the unit's settings
    return true;
  }

  // A whole box changes shelf: one note changed per item, so ask first.
  async deplacerBoite(de, vers) {
    if (de.s === vers.s && de.l === vers.l) return;
    const n = de.chemins.length;
    const r = this.reglages, vide = (r.vides || []).find((x) => x.s === de.s && x.l === de.l && x.b === de.b);
    if (vide) { Object.assign(vide, { s: vers.s, l: vers.l }); await this.saveData(r); }
    if (!n) return;
    if (!window.confirm(`Move ${de.b} (${n} item${n > 1 ? 's' : ''}) from ${de.s} › ${de.l} to ${vers.s} › ${vers.l}? ${n} note${n > 1 ? 's' : ''} will be changed.`)) return;
    const fichiers = de.chemins.map((c) => this.app.vault.getAbstractFileByPath(c)).filter(Boolean);
    const ecrits = await this.modifierPlusieurs(fichiers.map((f) => [f, (fm) => appliquer(fm, deplacementBoite(vers))]));
    this.retenir(`${de.b} moved to ${vers.s} › ${vers.l} (${n} notes).`, ecrits);
  }

  suggestions(cle) { return valeursConnues(this.notes().map((n) => n.fm), cle); }
  champsRangement() {
    return [
      { cle: P.storage, libelle: 'Storage', aide: 'Storage unit: Freezer-D, Fridge-E, Liquid Nitrogen…', suggestions: this.suggestions(P.storage) },
      { cle: P.level, libelle: 'Level', aide: 'Level or rack', suggestions: this.suggestions(P.level) },
      { cle: P.box, libelle: 'Box', suggestions: this.suggestions(P.box) },
      { cle: P.position, libelle: 'Position', aide: 'Place in the box: A1 to I9 for a 9 × 9 box, or a number from 1 to 81' },
    ];
  }

  // Writes the four levels in the note; an emptied field removes the property.
  ranger(fichier) {
    const fm = this.app.metadataCache.getFileCache(fichier)?.frontmatter || {};
    const champs = this.champsRangement();
    const valeurs = Object.fromEntries(champs.map((c) => [c.cle, liste(fm[c.cle]).join(', ')]));
    new Formulaire(this.app, definition(`Store "${fichier.basename}"`, champs), valeurs, async (v) => this.retenir(`${fichier.basename} stored.`, [await this.modifier(fichier, (f) => {
      for (const c of champs) {
        const neuf = String(v[c.cle] ?? '').trim();
        if (neuf === liste(fm[c.cle]).join(', ')) continue; // unchanged: keep the original form (list, number)
        if (neuf) f[c.cle] = neuf; else delete f[c.cle];
      }
    })])).open();
  }

  // Templates with a Type, read from Obsidian's cache (folder of the core Templates plugin).
  dossierFormats() { return D.formats || `${this.dossierModeles()}/Order formats`; }
  dossierModeles() { return normalizePath(this.reglages.dossierModeles || this.app.internalPlugins?.getPluginById?.('templates')?.instance?.options?.folder || 'Template'); }
  modeles() { return this.notes().filter((n) => n.chemin.startsWith(`${this.dossierModeles()}/`) && n.fm[P.type]); }
  imports() { return this.app.vault.getMarkdownFiles().filter((f) => f.path.startsWith(`${this.dossierModeles()}/`)); }

  // Choice of how to fill the new item when an import script exists for its Type.
  choisirRemplissage(m) {
    if (m.fm[P.type] === TYPE_LOT) return this.nouveauLot();
    const scripts = importsPour(m.fm[P.type], this.imports());
    const choix = [{ texte: 'Fill in by hand', faire: () => this.depuisModele(m) }, { texte: 'Import a table (CSV or Excel)…', faire: () => this.importerTableau(m) },
      ...scripts.map((s) => ({ texte: `${/csv/i.test(s.basename) ? "Batch loading" : "Automatic fill"}: ${s.basename}`, faire: () => this.lancerImport(s) }))];
    new ChoixListe(this.app, choix, `New ${m.fm[P.type]}: how to fill it?`).open();
  }

  // Import from a table: pick a CSV or Excel file, then match its columns in ImportTableau.
  importerTableau(m) {
    const i = activeDocument.createElement('input');
    Object.assign(i, { type: 'file', accept: '.csv,.tsv,.txt,.xlsx' });
    i.onchange = async () => {
      const f = i.files[0]; if (!f) return;
      try {
        const donnees = /\.xlsx$/i.test(f.name) ? await lireXlsx(await f.arrayBuffer()) : lireCsv(texteDeFichier(await f.arrayBuffer()));
        if (!donnees.lignes.length) return new Notice(`${f.name}: no row under the headers.`);
        new ImportTableau(this.app, this, m, donnees, f.name).open();
      } catch (err) { new Notice(`${f.name} could not be read: ${err.message}`); }
    };
    i.click();
  }
  // One note per row, from the linked columns only (properties, or lines of the body), like New item: same folder, next numbers, template body. A row whose name is
  // already a note of this Type is left out and reported; nothing is overwritten.
  async importerLignes(m, { entetes, lignes }, corresp, { corps = [], extras = [] } = {}) {
    const type = m.fm[P.type];
    const notes = this.notes().filter((n) => !n.chemin.startsWith(`${m.fichier.parent.path}/`)), duType = notes.filter((n) => n.fm[P.type] === type);
    const dossier = dossierDuType(notes, type) || (this.app.vault.getAbstractFileByPath(`Material/${type}s`) ? `Material/${type}s` : '');
    const deja = new Set(duType.flatMap((n) => [n.nom, ...liste(n.fm[P.nom]).map(String)]));
    const texte = await this.app.vault.cachedRead(m.fichier);
    const fin = this.app.metadataCache.getFileCache(m.fichier)?.frontmatterPosition?.end?.offset ?? 0;
    const modeleCorps = texte.slice(fin).replace(/^---/, '');
    let numero = prochainNumero(notes.map((n) => n.fm), type);
    const crees = [], ecartees = [], sansSens = [], ratees = [], col = (h) => entetes.indexOf(h);
    let sansNom = 0;
    for (const l of lignes) {
      const v = Object.fromEntries(Object.entries(corresp).map(([p, h]) => [p, l[col(h)] ?? '']));
      const nom = nomDeFichier(v[P.nom]);
      if (!nom) { sansNom++; continue; }
      if (SENS in v) { const sens = sensDuNom(String(v[P.nom]).trim()); if (!sens) sansSens.push(v[P.nom]); v[sens || 'Forward sequence'] = v[SENS]; delete v[SENS]; }
      const chemin = normalizePath(`${dossier}/${nom}.md`);
      if (deja.has(nom) || deja.has(String(v[P.nom]).trim()) || this.app.vault.getAbstractFileByPath(chemin)) { ecartees.push(v[P.nom]); continue; }
      deja.add(nom);
      if ('Number' in m.fm && !corresp.Number) v.Number = String(numero++);
      const fm = objetDepuisModele(m.fm, v, { date: aujourdhuiLocal(), auteur: this.reglages.proprietaire });
      for (const k of extras) if (corresp[k] && String(v[k]).trim()) fm[k] = String(v[k]).trim();
      const lignesCorps = corps.filter((h) => l[col(h)]).map((h) => `- ${h}: ${l[col(h)]}`);
      try {
        await this.dossierPour(chemin);
        await this.app.vault.create(chemin, `---\n${stringifyYaml(fm)}---${modeleCorps}${lignesCorps.length ? `\n# Imported data\n\n${lignesCorps.join('\n')}\n` : ''}`);
        crees.push(nom);
      } catch (err) { ratees.push(`${nom} (${err.message})`); } // one row that fails does not stop the others
    }
    ((this.reglages.importsMemo ??= {})[type] = { liens: { ...corresp }, corps, extras: extras.filter((k) => corresp[k]), deuxSens: 'Forward sequence' in m.fm && 'Reverse sequence' in m.fm }); await this.saveData(this.reglages);
    new Notice(`${crees.length} ${type} note${crees.length === 1 ? '' : 's'} created in ${dossier || 'the vault root'}.`
      + (ecartees.length ? `\nAlready there, not imported (${ecartees.length}): ${ecartees.slice(0, 20).join(', ')}${ecartees.length > 20 ? '…' : ''}` : '')
      + (sansSens.length ? `\nDirection not found in the name, put in Forward sequence (${sansSens.length}): ${sansSens.slice(0, 20).join(', ')}${sansSens.length > 20 ? '…' : ''}` : '')
      + (sansNom ? `\n${sansNom} row${sansNom > 1 ? 's' : ''} with no ${P.nom}, left out.` : '')
      + (ratees.length ? `\nCould not be created (${ratees.length}): ${ratees.slice(0, 20).join(', ')}${ratees.length > 20 ? '…' : ''}` : ''), ecartees.length || sansSens.length || sansNom || ratees.length ? 0 : 8000);
    return { crees, ecartees, sansSens, sansNom, ratees };
  }
  // The import scripts are Templater scripts: Templater runs them in a new empty note, which they
  // trash when done. Nothing of them is copied here.
  async lancerImport(script) {
    const tp = this.app.plugins?.plugins?.['templater-obsidian']?.templater;
    if (!tp?.create_new_note_from_template) { new Notice('Lab manager: the Templater plugin is needed for this import.'); return; }
    await tp.create_new_note_from_template(script, undefined, undefined, false);
  }

  // Example templates for a new vault; a file that already exists is left as it is.
  async creerExemples() {
    const m = this.dossierModeles(), lieu = 'Storage:\nLevel:\nBox:\nPosition:\nStock level:\n';
    const fichiers = {
      [`${m}/Antibody template.md`]: `---\nType: Antibody\nName:\nNumber:\nHost:\nTarget:\nReference:\nOrigin:\n${lieu}---\n`,
      [`${m}/Plasmid template.md`]: `---\nType: Plasmid\nName:\nNumber:\nInsert:\nBackbone:\nResistance:\n${lieu}---\n`,
      [`${m}/Reagent template.md`]: `---\nType: Reagent\nName:\nNumber:\nReference:\nOrigin:\nOpened:\nExpiry date:\n${lieu}---\n`,
      [`${m}/Order template.md`]: '---\nProduct:\nVendor:\nReference:\nQuantity: 1\nPrice:\nGrant:\nLink:\nStatus: Requested\nauthors:\nCreated:\n---\n',
      [`${this.dossierFormats()}/Simple table.md`]: '| Product | Vendor | Reference | Quantity | Unit price | Total | Requested by |\n| --- | --- | --- | --- | --- | --- | --- |\n| {{order.Product}} | {{order.Vendor}} | {{order.Reference}} | {{order.Quantity}} | {{order.Price:number}} | {{order.Total:number}} | {{order.authors}} |\n',
    };
    let n = 0;
    for (const [chemin, texte] of Object.entries(fichiers)) {
      if (this.app.vault.getAbstractFileByPath(chemin)) continue;
      await this.dossierPour(chemin); await this.app.vault.create(chemin, texte); n++;
    }
    new Notice(n ? `${n} example file${n > 1 ? 's' : ''} created in ${m}/.` : 'The example templates are already there.');
  }
  nouvelObjet() {
    const modeles = this.modeles();
    if (!modeles.length) { new Notice('Lab manager: no template with a Type property in the templates folder.'); return; }
    new ChoixModele(this.app, modeles, (m) => this.choisirRemplissage(m)).open();
  }

  // prefill: values given in advance (a received order); apres(file): what follows the creation.
  depuisModele(m, prefill = {}, apres = null) {
    const type = m.fm[P.type];
    if (type === TYPE_LOT) return this.nouveauLot();
    // Templates themselves carry the Type: leave them out of folders, numbers and suggestions.
    const notes = this.notes().filter((n) => !n.chemin.startsWith(`${m.fichier.parent.path}/`)), duType = notes.filter((n) => n.fm[P.type] === type);
    const champs = champsDuModele(m.fm).map((k) => ({ cle: k, libelle: k, liste: Array.isArray(m.fm[k]), requis: k === P.nom, type: k === 'Number' ? 'number' : k === NIVEAU ? 'slider' : 'text', suggestions: valeursConnues(duType.map((n) => n.fm), k).slice(0, 200) }));
    const valeurs = { Number: 'Number' in m.fm ? String(prochainNumero(notes.map((n) => n.fm), type)) : '', ...Object.fromEntries(Object.entries(prefill).filter(([k, v]) => k in m.fm && v !== '')) };
    new Formulaire(this.app, definition(`New ${type}`, champs), valeurs, async (v) => {
      const nom = nomDeFichier(v[P.nom]);
      if (!nom) throw new Error('Name is required (it becomes the file name).');
      // No note of this type yet: Material/<Type>s if that folder exists (e.g. Material/Chemicals).
      const dossier = dossierDuType(notes, type) || (this.app.vault.getAbstractFileByPath(`Material/${type}s`) ? `Material/${type}s` : '');
      const chemin = normalizePath(`${dossier}/${nom}.md`);
      if (this.app.vault.getAbstractFileByPath(chemin)) throw new Error(`${chemin} already exists.`);
      const fm = objetDepuisModele(m.fm, v, { date: aujourdhuiLocal(), auteur: this.reglages.proprietaire });
      // The template body (headings, tracking) is the one file read from disk.
      const texte = await this.app.vault.cachedRead(m.fichier);
      const fin = this.app.metadataCache.getFileCache(m.fichier)?.frontmatterPosition?.end?.offset ?? 0;
      const f = await this.app.vault.create(chemin, `---\n${stringifyYaml(fm)}---${texte.slice(fin).replace(/^---/, '')}`);
      new Notice(`Created: ${f.path}`);
      await this.app.workspace.getLeaf('tab').openFile(f);
      await apres?.(f);
    }).open();
  }

  nouveauLot() {
    const lignees = this.notes().filter((n) => n.fm[P.type] === TYPE_LIGNEE);
    const parNom = new Map(lignees.map((n) => [n.nom, n]));
    const champs = [
      { cle: 'ligne', libelle: 'Cell line', requis: true, aide: 'Name of the cell line note', suggestions: [...parNom.keys()].sort(ordreNaturel) },
      ...this.champsRangement(),
      { cle: P.stock, libelle: 'Stock', aide: 'e.g. 2 vials (P+3)' },
      { cle: NIVEAU, libelle: 'Stock level', type: 'slider', aide: 'Remaining stock, in %' },
      { cle: P.owner, libelle: 'Owner', suggestions: this.suggestions(P.owner) },
    ];
    new Formulaire(this.app, definition('New cell stock', champs), { [P.owner]: this.reglages.proprietaire }, async (v) => {
      const lignee = parNom.get(String(v.ligne ?? '').trim());
      if (!lignee) throw new Error('pick an existing cell line (from the list).');
      const dossier = normalizePath(`${lignee.fichier.parent.path}/Lots`);
      const date = aujourdhuiLocal();
      const nom = nomDuLot(lignee.nom, v[P.storage], date, (n) => !!this.app.vault.getAbstractFileByPath(`${dossier}/${n}.md`));
      const fm = { [P.type]: TYPE_LOT, [P.ligne]: `[[${lignee.nom}]]` };
      for (const k of [P.storage, P.level, P.box, P.position, P.stock, P.owner]) if (String(v[k] ?? '').trim()) fm[k] = String(v[k]).trim();
      fm[NIVEAU] = Number.isFinite(Number(v[NIVEAU])) ? Number(v[NIVEAU]) : 100;
      fm[P.cree] = date;
      fm.tags = ['Cell'];
      if (!this.app.vault.getAbstractFileByPath(dossier)) await this.app.vault.createFolder(dossier);
      const f = await this.app.vault.create(`${dossier}/${nom}.md`, `---\n${stringifyYaml(fm)}---\n\nStock of [[${lignee.nom}]].\n`);
      new Notice(`Cell stock created: ${f.path}`);
    }).open();
  }
}

class Reglages extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { containerEl } = this, pl = this.plugin, r = pl.reglages;
    containerEl.empty();
    const garder = async () => { await pl.saveData(r); for (const f of this.app.workspace.getLeavesOfType(ACCUEIL)) f.view?.dessiner?.(); };
    const chemin = (v) => normalizePath(v.trim()).replace(/^\/$/, '');
    const dossiers = () => this.app.vault.getAllLoadedFiles().filter((f) => f.children && f.path !== '/').map((f) => f.path).sort(ordreNaturel);
    const texte = (nom, desc, exemple, lire, ecrire, liste) => new Setting(containerEl).setName(nom).setDesc(desc)
      .addText((t) => { t.setPlaceholder(exemple).setValue(lire() || '').onChange(async (v) => { ecrire(v); await garder(); }); if (liste) new Suggestions(this.app, t.inputEl, liste); });

    new Setting(containerEl).setName('You').setHeading();
    texte('Name', 'Written in authors of new items and orders, and in Owner of new cell stocks.', 'Jane Doe', () => r.proprietaire, (v) => { r.proprietaire = v.trim(); });
    for (const [cle, nom, exemple] of [['email', 'E-mail', 'name@lab.org'], ['telephone', 'Phone', '+33 1 23 45 67 89'], ['service', 'Team or service', 'Cell biology team']])
      texte(nom, `Can be written in an order format as {{${cle === 'telephone' ? 'phone' : cle}}}.`, exemple, () => r[cle], (v) => { r[cle] = v.trim(); });

    new Setting(containerEl).setName('Folders').setHeading();
    r.dossiers ??= {};
    for (const [cle, nom, desc] of [
      ['commandes', 'Orders', 'One note per order, made by New reference and Reorder an item. Changing it does not move the orders already made.'],
      ['archives', 'Archive', 'Archived items go there, with their path kept, so Restore knows where they go back. Changing it does not move the items already archived: they would come back on the map.'],
      ['icones', 'Tile icons', 'Pictures offered for the tiles of the home page (svg or png).'],
      ['formats', 'Order formats', 'One note per format of the order export: see the README. Empty: Order formats in the templates folder. No note: one simple table.'],
    ]) texte(nom, desc, D[cle] || pl.dossierFormats(), () => r.dossiers[cle], (v) => { r.dossiers[cle] = chemin(v) || undefined; D[cle] = r.dossiers[cle] || DOSSIERS_DEFAUT[cle]; }, dossiers);
    texte('Templates', 'Templates with a Type property make the New item list. Empty: the folder of Obsidian\'s Templates plugin.', 'Templates', () => r.dossierModeles, (v) => { r.dossierModeles = chemin(v); }, dossiers);
    texte('Order template', 'Its properties make the order form. Empty: a template whose name contains "order".', pl.modeleCommande().chemin || 'Templates/Order template.md', () => r.modeleCommande, (v) => { r.modeleCommande = chemin(v); },
      () => this.app.vault.getMarkdownFiles().map((f) => f.path).filter((c) => c.startsWith(`${pl.dossierModeles()}/`)).sort(ordreNaturel));
    texte('Activity log', `Each creation, change, move or deletion made from this Obsidian is written there, one note per month, signed "${nomUtilisateur(this.app.vault.configDir, '…')}" (from the configuration folder). Empty: no log.`,
      'Lab manager/Activity log', () => r.journal, (v) => { r.journal = chemin(v); }, dossiers);

    new Setting(containerEl).setName('Home page').setHeading();
    texte('Logo', 'Picture shown at the top of the home page. A right-click on the logo also changes it.', 'Images/logo.png', () => r.logo, (v) => { r.logo = v.trim(); },
      () => this.app.vault.getFiles().filter((f) => IMAGES.test(f.extension)).map((f) => f.path).sort(ordreNaturel));
    new Setting(containerEl).setName('Tile order').setDesc('Tiles of the home page are reordered by drag and drop.')
      .addButton((b) => b.setButtonText('Default order').onClick(async () => { r.ordreTuiles = []; await garder(); new Notice('Tiles back in the default order.'); }));
    containerEl.createEl('p', { cls: 'setting-item-description', text: 'The container of each box (cryo box, cooling block, plate) is chosen in the storage map, above the box grid.' });
  }
}

module.exports = LabManager;
module.exports.VueLab = VueLab;
module.exports.VueAccueil = VueAccueil; // for test.mjs
module.exports.Formulaire = Formulaire;
module.exports.TagsRecherche = TagsRecherche;
module.exports.ImportTableau = ImportTableau;
module.exports.Conflits = Conflits;
module.exports.Verification = Verification;
module.exports.VueCarteAmorces = VueCarteAmorces;
module.exports.definition = definition;
module.exports.logique = { enteteYaml, dateSeconde, lignesConflit, detailJournal, sequencesAmorces, htmlEtiquettes, lienObsidian, qrModules, qrSvg, depuisCommande, htmlBoite, grilleDeBoite, incoherences, unDeMoins, lireCsv, lireXlsx, texteDeFichier, nombreExcel, correspondanceAuto, lireJournal, fusionnerJournaux, nomUtilisateur, changementsFm, fusionner, texteJournal, moisJournal, lieuDe, dossiersDeBase, basesAffichees, svgDeFichier, ordonner, placerTuile, exportDepuisFormat, exportSimple, champsCommande, D, iconeDeBase, O, estObjet, aRacheter, recents, noteDeCommande, differences, estArchive, cheminArchive, cheminRestaure, cheminLibre, jourDe, peremption, deplacerType, placerSurPlan, tubesDe, deplacerZone, P, liste, tagsDe, rangement, ajouterVides, filtrer, valeursConnues, nomDeFichier, nomDuLot, champsDuModele, objetDepuisModele, prochainNumero, dossierDuType, importsPour, proprietesAffichees, niveauDe, deplacementObjet, deplacementBoite, renommage, appliquer, lieuxTrouves, disposition, placerMeuble, changerZone, lireFormat, formatDeBoite, contenantDe, CONTENANTS, caseDe, nomDePlace, TYPES_MEUBLE, typeParDefaut, planDuMeuble };

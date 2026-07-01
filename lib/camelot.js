// ─────────────────────────────────────────────────────────────────────────────
// Camelot Wheel  —  A = minor / B = major
// Compatible keys: same, ±1 same letter, same number opposite letter.
// ─────────────────────────────────────────────────────────────────────────────

export const CAMELOT_MAP = {
  '1A':'A min',  '1B':'C maj',  '2A':'E min',  '2B':'G maj',
  '3A':'B min',  '3B':'D maj',  '4A':'F# min', '4B':'A maj',
  '5A':'C# min', '5B':'E maj',  '6A':'G# min', '6B':'B maj',
  '7A':'D# min', '7B':'F# maj', '8A':'A# min', '8B':'Db maj',
  '9A':'F min',  '9B':'Ab maj', '10A':'C min', '10B':'Eb maj',
  '11A':'G min', '11B':'Bb maj','12A':'D min', '12B':'F maj',
};

const KEY_TO_CAMELOT = {
  'Amin':'1A', 'Cmaj':'1B', 'Emin':'2A', 'Gmaj':'2B',
  'Bmin':'3A', 'Dmaj':'3B', 'F#min':'4A','Amaj':'4B',
  'C#min':'5A','Emaj':'5B', 'G#min':'6A','Bmaj':'6B',
  'D#min':'7A','F#maj':'7B','A#min':'8A','Dbmaj':'8B',
  'Fmin':'9A', 'Abmaj':'9B','Cmin':'10A','Ebmaj':'10B',
  'Gmin':'11A','Bbmaj':'11B','Dmin':'12A','Fmaj':'12B',
  // Flat enharmonic aliases for minor keys (Beatport uses these)
  'Gbmin':'4A', 'Dbmin':'5A', 'Abmin':'6A',
  'Ebmin':'7A', 'Bbmin':'8A',
  // Flat enharmonic aliases for major keys
  'Gbmaj':'7B', 'C#maj':'8B', 'Cbmaj':'6B',
};

/** Normalise any key string to Camelot notation e.g. "12A" */
export function toCamelot(key) {
  if (!key) return null;
  const k = String(key).trim();
  if (/^\d{1,2}[AB]$/i.test(k)) return k.toUpperCase();
  const norm = k.replace(/\s+/g,'').replace(/major/i,'maj').replace(/minor/i,'min');
  return KEY_TO_CAMELOT[norm] || null;
}

/** All harmonically compatible Camelot keys for a given key */
export function getCompatibleKeys(camelot) {
  if (!camelot) return [];
  const m = camelot.match(/^(\d+)([AB])$/i);
  if (!m) return [camelot];
  const num  = parseInt(m[1], 10);
  const mode = m[2].toUpperCase();
  const prev  = num === 1  ? 12 : num - 1;
  const next  = num === 12 ?  1 : num + 1;
  const other = mode === 'A' ? 'B' : 'A';
  return [`${num}${mode}`, `${prev}${mode}`, `${next}${mode}`, `${num}${other}`];
}

/**
 * Harmonic compatibility score between two Camelot keys.
 * 10 = same key | 8 = parallel | 7 = adjacent | 0 = incompatible
 */
export function keyCompatibilityScore(key1, key2) {
  if (!key1 || !key2) return 0;
  if (key1.toUpperCase() === key2.toUpperCase()) return 10;
  const m1 = key1.match(/^(\d+)([AB])$/i);
  const m2 = key2.match(/^(\d+)([AB])$/i);
  if (!m1 || !m2) return 0;
  const n1 = parseInt(m1[1],10), mod1 = m1[2].toUpperCase();
  const n2 = parseInt(m2[1],10), mod2 = m2[2].toUpperCase();
  if (n1 === n2 && mod1 !== mod2) return 8;
  const diff = Math.min(Math.abs(n1-n2), 12-Math.abs(n1-n2));
  if (diff === 1 && mod1 === mod2) return 7;
  return 0;
}

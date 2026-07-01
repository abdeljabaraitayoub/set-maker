import { toCamelot, keyCompatibilityScore } from './camelot.js';

/**
 * Generation presets — each defines per-phase energy/danceability targets,
 * scoring weights, and optional hit/anti-hit bonuses.
 *
 * weights must conceptually sum to 1 per phase (they scale together anyway).
 * hitBonus  — added to score when placing a chart hit in the Peak phase.
 * antiHit   — subtract 2 from any chart hit (underground mode).
 */
export const PRESETS = {
  classic: {
    label: 'Classic DJ Arc',
    phases: [
      { name:'Opening',  start:0.00, end:0.20, bpmWeight:0.0, energyTarget:0.45, danceTarget:0.45, weights:{harmonic:0.45,bpm:0.30,energy:0.15,dance:0.10} },
      { name:'Building', start:0.20, end:0.50, bpmWeight:0.5, energyTarget:0.65, danceTarget:0.65, weights:{harmonic:0.40,bpm:0.28,energy:0.18,dance:0.14} },
      { name:'Peak',     start:0.50, end:0.80, bpmWeight:1.0, energyTarget:0.88, danceTarget:0.88, weights:{harmonic:0.35,bpm:0.25,energy:0.20,dance:0.20}, hitBonus:3 },
      { name:'Outro',    start:0.80, end:1.00, bpmWeight:0.3, energyTarget:0.52, danceTarget:0.50, weights:{harmonic:0.45,bpm:0.30,energy:0.15,dance:0.10}, maxBpmJump:15, descendOnly:true, keepEnergyFilter:true },
    ],
  },
  melodic: {
    label: 'Melodic Journey',
    // Low energy / low danceability openers, soft outro, harmonic mixing prioritised throughout.
    phases: [
      { name:'Opening',  start:0.00, end:0.20, bpmWeight:0.0, energyTarget:0.35, danceTarget:0.28, weights:{harmonic:0.55,bpm:0.20,energy:0.15,dance:0.10} },
      { name:'Building', start:0.20, end:0.50, bpmWeight:0.4, energyTarget:0.55, danceTarget:0.48, weights:{harmonic:0.50,bpm:0.25,energy:0.15,dance:0.10} },
      { name:'Peak',     start:0.50, end:0.80, bpmWeight:0.8, energyTarget:0.72, danceTarget:0.60, weights:{harmonic:0.45,bpm:0.25,energy:0.20,dance:0.10} },
      { name:'Outro',    start:0.80, end:1.00, bpmWeight:0.2, energyTarget:0.30, danceTarget:0.22, weights:{harmonic:0.55,bpm:0.18,energy:0.17,dance:0.10}, maxBpmJump:15, descendOnly:true, keepEnergyFilter:true },
    ],
  },
  'peak-hour': {
    label: 'Peak Hour',
    // Opens already energetic, smashes hard at peak with big hit bonus, stays hot in outro.
    phases: [
      { name:'Opening',  start:0.00, end:0.20, bpmWeight:0.4, energyTarget:0.62, danceTarget:0.68, weights:{harmonic:0.32,bpm:0.28,energy:0.18,dance:0.22} },
      { name:'Building', start:0.20, end:0.50, bpmWeight:0.7, energyTarget:0.80, danceTarget:0.84, weights:{harmonic:0.28,bpm:0.25,energy:0.22,dance:0.25} },
      { name:'Peak',     start:0.50, end:0.80, bpmWeight:1.0, energyTarget:0.95, danceTarget:0.95, weights:{harmonic:0.25,bpm:0.22,energy:0.25,dance:0.28}, hitBonus:5 },
      { name:'Outro',    start:0.80, end:1.00, bpmWeight:0.8, energyTarget:0.72, danceTarget:0.75, weights:{harmonic:0.32,bpm:0.26,energy:0.22,dance:0.20}, maxBpmJump:15, descendOnly:true, keepEnergyFilter:true },
    ],
  },
  underground: {
    label: 'Underground',
    // Harmonic mixing above all else; chart hits are penalised everywhere.
    phases: [
      { name:'Opening',  start:0.00, end:0.20, bpmWeight:0.0, energyTarget:0.48, danceTarget:0.38, weights:{harmonic:0.55,bpm:0.30,energy:0.10,dance:0.05}, antiHit:true },
      { name:'Building', start:0.20, end:0.50, bpmWeight:0.5, energyTarget:0.65, danceTarget:0.52, weights:{harmonic:0.52,bpm:0.28,energy:0.13,dance:0.07}, antiHit:true },
      { name:'Peak',     start:0.50, end:0.80, bpmWeight:1.0, energyTarget:0.82, danceTarget:0.70, weights:{harmonic:0.48,bpm:0.28,energy:0.15,dance:0.09}, antiHit:true },
      { name:'Outro',    start:0.80, end:1.00, bpmWeight:0.3, energyTarget:0.52, danceTarget:0.42, weights:{harmonic:0.55,bpm:0.28,energy:0.12,dance:0.05}, antiHit:true, maxBpmJump:15, descendOnly:true, keepEnergyFilter:true },
    ],
  },
  festival: {
    label: 'Festival / Mainstage',
    // Fast build, maximum energy + danceability at peak, massive hit bonus, hot outro.
    phases: [
      { name:'Opening',  start:0.00, end:0.15, bpmWeight:0.5, energyTarget:0.68, danceTarget:0.74, weights:{harmonic:0.28,bpm:0.26,energy:0.20,dance:0.26} },
      { name:'Building', start:0.15, end:0.45, bpmWeight:0.7, energyTarget:0.83, danceTarget:0.88, weights:{harmonic:0.25,bpm:0.24,energy:0.23,dance:0.28} },
      { name:'Peak',     start:0.45, end:0.80, bpmWeight:1.0, energyTarget:0.97, danceTarget:0.97, weights:{harmonic:0.22,bpm:0.22,energy:0.26,dance:0.30}, hitBonus:6 },
      { name:'Outro',    start:0.80, end:1.00, bpmWeight:0.8, energyTarget:0.78, danceTarget:0.82, weights:{harmonic:0.28,bpm:0.24,energy:0.24,dance:0.24}, maxBpmJump:15, descendOnly:true, keepEnergyFilter:true },
    ],
  },
};

/**
 * Estimate track energy (0–1) purely from BPM.
 * Within a single genre, BPM is the best differentiator of intensity.
 * Linear: 90 BPM → 0.30, 150 BPM → 0.95. Falls back to 0.50 when unknown.
 * If the track already carries a Spotify `energy` field it is used instead.
 */
export function estimateEnergy(bpm) {
  if (!bpm) return 0.5;
  return Math.min(0.95, Math.max(0.30, (bpm - 90) / (150 - 90) * 0.65 + 0.30));
}

/**
 * Estimate danceability (0–1) purely from popularity signals.
 * Completely independent of energy so the two columns show different things.
 * Uses Spotify popularity (0–100) when available (from enrichment step),
 * otherwise falls back to chart rank normalised over the pool.
 */
export function estimateDanceability(bpm, rank, poolSize, spotifyPopularity) {
  // Use Spotify popularity (1–100) when genuinely available.
  // Treat 0 as "not set" — it was previously used as a ?? default fallback.
  if (spotifyPopularity != null && spotifyPopularity > 0) {
    return Math.min(1, Math.max(0, spotifyPopularity / 100));
  }
  // Fallback: invert rank so rank-1 (most popular) → 1.0
  if (poolSize > 1 && rank > 0) {
    return Math.min(1, Math.max(0, 1 - (rank - 1) / (poolSize - 1)));
  }
  return 0.5;
}


function bpmScore(bpm1, bpm2) {
  if (!bpm1 || !bpm2) return 5;
  const d = Math.abs(bpm1 - bpm2);
  if (d <= 1)  return 10;
  if (d <= 3)  return 8;
  if (d <= 6)  return 6;
  if (d <= 10) return 4;
  if (d <= 16) return 2;
  return 0;
}

function energyScore(targetEnergy, trackEnergy) {
  const d = Math.abs(targetEnergy - trackEnergy);
  if (d <= 0.05) return 10;
  if (d <= 0.10) return 8;
  if (d <= 0.15) return 6;
  if (d <= 0.20) return 4;
  if (d <= 0.30) return 2;
  return 0;
}

function danceabilityScore(target, actual) {
  const d = Math.abs(target - actual);
  if (d <= 0.05) return 10;
  if (d <= 0.10) return 8;
  if (d <= 0.15) return 6;
  if (d <= 0.20) return 4;
  if (d <= 0.30) return 2;
  return 0;
}

// Per-phase weights drive how each criterion is prioritised in a given preset.
function trackScore(prev, candidate, targetBpm, phase, hitInPeak) {
  const w = phase.weights;
  let score =
    keyCompatibilityScore(prev.camelot, candidate.camelot)        * w.harmonic +
    bpmScore(targetBpm, candidate.bpm)                            * w.bpm     +
    energyScore(phase.energyTarget, candidate._energy)            * w.energy  +
    danceabilityScore(phase.danceTarget, candidate._danceability) * w.dance;
  if (hitInPeak  && phase.hitBonus && candidate._isHit) score += phase.hitBonus;
  if (phase.antiHit && candidate._isHit)               score -= 2;
  return score;
}

/**
 * Build a DJ set from a pool of tracks.
 *
 * @param {object[]} tracks      - Pool of track objects
 * @param {object}   options
 * @param {number}   [options.targetLength=20]
 * @param {number}   [options.bpmMin]
 * @param {number}   [options.bpmMax]
 * @param {string}   [options.startKey]      - Camelot key e.g. "8A"
 * @param {number}   [options.startBpm]
 * @param {boolean}  [options.harmonicOnly=false]
 * @returns {object[]}  Ordered set with added `phase` and `phaseIndex` fields
 */
export function buildSet(tracks, options = {}) {
  const {
    targetLength = 20,
    bpmMin, bpmMax,
    startKey, startBpm,
    harmonicOnly = false,
    maxBpmJump   = 6,
    hitInPeak    = true,
    preset       = 'classic',
  } = options;

  const phases = (PRESETS[preset] || PRESETS.classic).phases;

  // Normalise keys & BPM
  let pool = tracks.map(t => ({
    ...t,
    camelot: toCamelot(t.camelot || t.key) || t.camelot || t.key || '',
    bpm: parseFloat(t.bpm) || 0,
  }));

  if (bpmMin) pool = pool.filter(t => !t.bpm || t.bpm >= bpmMin);
  if (bpmMax) pool = pool.filter(t => !t.bpm || t.bpm <= bpmMax);
  if (!pool.length) throw new Error('No tracks match the BPM filter.');

  // Deduplicate: keep the first occurrence of each track (by trackId, then title+artist).
  // Duplicates appear when the same track is scraped across multiple Beatport pages
  // or when BeatStats and Beatport pools are merged.
  const seen = new Set();
  pool = pool.filter(t => {
    const key = t.trackId || `${t.title}|||${t.artist}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  pool.sort((a, b) => (a.bpm || 128) - (b.bpm || 128));

  // Pre-compute energy, danceability, and hit flag for every track.
  // Spotify `energy` / `danceability` fields are used when present (future-proof);
  // otherwise they are estimated from BPM and chart rank.
  const hitCutoff = Math.ceil(pool.length * 0.25); // top 25% by rank = chart hits
  pool = pool.map(t => ({
    ...t,
    _energy:       t.energy       ?? estimateEnergy(t.bpm),
    _danceability: t.danceability ?? estimateDanceability(t.bpm, t.rank, pool.length, t.spotifyPopularity),
    _isHit: t.rank > 0 && t.rank <= hitCutoff,
  }));

  const bpms   = pool.filter(t => t.bpm > 0).map(t => t.bpm);
  const minBpm = bpms.length ? Math.min(...bpms) : 120;
  const maxBpm = bpms.length ? Math.max(...bpms) : 140;

  const set  = [];
  const used = new Set();

  // Pick opener — track closest to the first phase's energy+dance targets,
  // restricted to tracks that are energetically appropriate for the opening phase.
  let current, currentIdx;
  if (startKey || startBpm) {
    const result = bestStart(pool, startKey, startBpm);
    current = result.track; currentIdx = result.idx;
  } else {
    const op = phases[0];
    const opEMin = Math.max(0, op.energyTarget - 0.20);
    const opEMax = Math.min(1, op.energyTarget + 0.20);
    const openerPool = pool.filter(t => t._energy >= opEMin && t._energy <= opEMax);
    const searchPool = openerPool.length > 0 ? openerPool : pool;
    current = searchPool.reduce((best, t) => {
      const sB = energyScore(op.energyTarget, best._energy) + danceabilityScore(op.danceTarget, best._danceability);
      const sT = energyScore(op.energyTarget, t._energy)    + danceabilityScore(op.danceTarget, t._danceability);
      return sT > sB ? t : best;
    });
    currentIdx = pool.indexOf(current);
  }

  used.add(currentIdx);
  set.push({ ...current, phase: 'Opening', phaseIndex: 0 });

  for (let i = 1; i < targetLength; i++) {
    const progress  = i / targetLength;
    const phase     = phases.find(p => progress >= p.start && progress < p.end) ?? phases[phases.length - 1];
    const targetBpm  = minBpm + (maxBpm - minBpm) * phase.bpmWeight;
    // Phase may override the global maxBpmJump (e.g. Outro allows larger steps to descend)
    const phaseJump   = phase.maxBpmJump ?? maxBpmJump;

    // Energy gate: tracks must sit within ±0.20 of the phase target.
    // This prevents high-energy tracks bleeding into intro/outro and vice-versa.
    const energyMin = Math.max(0, phase.energyTarget - 0.20);
    const energyMax = Math.min(1, phase.energyTarget + 0.20);
    const energyOk  = t => t._energy >= energyMin && t._energy <= energyMax;
    // Phases with keepEnergyFilter enforce the energy cap even in Pass 3/4.
    const hardEnergyOk = phase.keepEnergyFilter ? energyOk : () => true;

    // BPM check helper — descendOnly phases allow unlimited drops but forbid ANY upward movement.
    const bpmOk = (t) => {
      if (!current.bpm || !t.bpm) return true;
      if (phase.descendOnly) return t.bpm <= current.bpm;
      if (!phaseJump) return true;
      return Math.abs(current.bpm - t.bpm) <= phaseJump;
    };

    // Pass 1: BPM-jump + energy range + harmonic
    let bestTrack = null, bestTrackIdx = -1, bestScore = -1;
    for (let j = 0; j < pool.length; j++) {
      if (used.has(j)) continue;
      const t = pool[j];
      if (!energyOk(t)) continue;
      if (!bpmOk(t)) continue;
      const ks = keyCompatibilityScore(current.camelot, t.camelot);
      if (harmonicOnly && ks === 0) continue;
      const score = trackScore(current, t, targetBpm, phase, hitInPeak);
      if (score > bestScore) { bestScore = score; bestTrack = t; bestTrackIdx = j; }
    }

    // Pass 2: relax harmonic — keep BPM-jump + energy range
    if (!bestTrack) {
      for (let j = 0; j < pool.length; j++) {
        if (used.has(j)) continue;
        const t = pool[j];
        if (!energyOk(t)) continue;
        if (!bpmOk(t)) continue;
        const score = trackScore(current, t, targetBpm, phase, hitInPeak);
        if (score > bestScore) { bestScore = score; bestTrack = t; bestTrackIdx = j; }
      }
    }

    // Pass 3: relax energy range — keep BPM-jump (BPM is more audible than energy)
    // Phases with keepEnergyFilter (Outro) still apply the energy cap here.
    if (!bestTrack) {
      for (let j = 0; j < pool.length; j++) {
        if (used.has(j)) continue;
        const t = pool[j];
        if (!hardEnergyOk(t)) continue;
        if (!bpmOk(t)) continue;
        const ks = keyCompatibilityScore(current.camelot, t.camelot);
        if (harmonicOnly && ks === 0) continue;
        const score = trackScore(current, t, targetBpm, phase, hitInPeak);
        if (score > bestScore) { bestScore = score; bestTrack = t; bestTrackIdx = j; }
      }
    }

    // Pass 4: soft BPM cap — relax energy + harmonic but stay within 3× phase limit.
    // descendOnly phases still forbid upward movement; keepEnergyFilter still applied.
    if (!bestTrack) {
      const softJump = phaseJump > 0 ? phaseJump * 3 : 0;
      for (let j = 0; j < pool.length; j++) {
        if (used.has(j)) continue;
        const t = pool[j];
        if (current.bpm > 0 && t.bpm > 0) {
          if (phase.descendOnly) { if (t.bpm > current.bpm) continue; }
          else if (softJump > 0 && Math.abs(current.bpm - t.bpm) > softJump) continue;
        }
        if (!hardEnergyOk(t)) continue;
        const ks = keyCompatibilityScore(current.camelot, t.camelot);
        if (harmonicOnly && ks === 0) continue;
        const score = trackScore(current, t, targetBpm, phase, hitInPeak);
        if (score > bestScore) { bestScore = score; bestTrack = t; bestTrackIdx = j; }
      }
    }

    // Pass 5: absolute last resort — any remaining track (pool genuinely exhausted).
    // For descendOnly phases, first try tracks that don't raise BPM before giving up entirely.
    if (!bestTrack) {
      const tryDescend = phase.descendOnly && current.bpm > 0;
      for (let j = 0; j < pool.length; j++) {
        if (used.has(j)) continue;
        const t = pool[j];
        if (tryDescend && t.bpm > 0 && t.bpm > current.bpm) continue;
        const ks = keyCompatibilityScore(current.camelot, t.camelot);
        if (harmonicOnly && ks === 0) continue;
        const score = trackScore(current, t, targetBpm, phase, hitInPeak);
        if (score > bestScore) { bestScore = score; bestTrack = t; bestTrackIdx = j; }
      }
      // True last resort: ignore BPM direction if descendOnly sub-pass found nothing
      if (!bestTrack) {
        for (let j = 0; j < pool.length; j++) {
          if (used.has(j)) continue;
          const t = pool[j];
          const ks = keyCompatibilityScore(current.camelot, t.camelot);
          if (harmonicOnly && ks === 0) continue;
          const score = trackScore(current, t, targetBpm, phase, hitInPeak);
          if (score > bestScore) { bestScore = score; bestTrack = t; bestTrackIdx = j; }
        }
      }
    }

    if (!bestTrack) break;
    used.add(bestTrackIdx);
    const bpmJumpActual = current.bpm && bestTrack.bpm ? Math.abs(current.bpm - bestTrack.bpm) : 0;
    set.push({
      ...bestTrack,
      phase:      phase.name,
      phaseIndex: i,
      bpmJump:    bpmJumpActual,
      bpmJumpOk:  bpmJumpActual <= phaseJump || !phaseJump,
    });
    current = bestTrack;
  }

  return set;
}

function bestStart(pool, startKey, startBpm) {
  let best = pool[0], bestIdx = 0, bestScore = -1;
  for (let i = 0; i < pool.length; i++) {
    const t = pool[i];
    let s = 0;
    if (startKey) s += keyCompatibilityScore(toCamelot(startKey) ?? startKey, t.camelot) * 0.6;
    if (startBpm) s += bpmScore(startBpm, t.bpm) * 0.4;
    if (s > bestScore) { bestScore = s; best = t; bestIdx = i; }
  }
  return { track: best, idx: bestIdx };
}

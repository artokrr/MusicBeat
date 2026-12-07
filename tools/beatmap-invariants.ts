import type { BeatAnalysis, Beatmap, BeatNote } from '../client/src/types/beatmap';

export const INVARIANT_THRESHOLDS = {
  PAIR_GAP_SEC: 0.105,
  MIN_GAP_SEC: 0.14,
  MIN_JACK_SEC: 0.2,
  ROLLING_1S_CAP: 6,
  ROLLING_2S_CAP: 10,
  TAIL_MARGIN_SEC: 0.35,
  HOLD_TAIL_MARGIN_SEC: 0.25,
  HOLD_MIN_DURATION_SEC: 0.39,
  HOLD_MIN_RELEASE_SEC: 0.29,
  EPS: 1e-5,
} as const;

export interface BeatmapMetrics {
  bpm: number;
  usedFallback: boolean;
  subdivision: 2 | 3;
  downbeatOffset: number;
  durationSec: number;
  onsetCount: number;
  beatCount: number;
  noteCount: number;
  nps: number;
  firstNoteSec: number | null;
  lastNoteSec: number | null;
  lastGapToEndSec: number | null;
  minGapMs: number | null;
  tightTriples: number;
  maxNotesIn1s: number;
  maxNotesIn2s: number;
  minJackMs: number | null;
  maxSameLaneStreak: number;
  first10sNotes: number;
  last10sNotes: number;
  laneCounts: [number, number, number];
  holds: { total: number; firstHalf: number; secondHalf: number };
  switches: { total: number; firstHalf: number; secondHalf: number };
  echoes: number;
  violations: string[];
}

export function auditBeatmap(
  analysis: BeatAnalysis,
  beatmap: Beatmap,
  options: { leadInSec?: number } = {},
): BeatmapMetrics {
  const leadInSec = options.leadInSec ?? 1.8;
  const notes = beatmap.notes;
  const duration = analysis.duration;
  const halfTime = duration / 2;
  const violations: string[] = [];

  const laneCounts: [number, number, number] = [0, 0, 0];
  const holds = { total: 0, firstHalf: 0, secondHalf: 0 };
  const switches = { total: 0, firstHalf: 0, secondHalf: 0 };
  let echoes = 0;

  let minGapSec = Infinity;
  let tightTriples = 0;
  let minJackSec = Infinity;
  let maxSameLaneStreak = 0;
  let streak = 0;
  let first10sNotes = 0;
  let last10sNotes = 0;

  for (let i = 0; i < notes.length; i++) {
    const n = notes[i]!;
    laneCounts[n.laneIndex]++;
    if (n.time < 10) first10sNotes++;
    if (n.time > duration - 10) last10sNotes++;

    if (n.type === 'hold') {
      holds.total++;
      if (n.time < halfTime) holds.firstHalf++;
      else holds.secondHalf++;
    } else if (n.type === 'switch') {
      switches.total++;
      if (n.time < halfTime) switches.firstHalf++;
      else switches.secondHalf++;
    } else if (n.type === 'echo') {
      echoes++;
    }

    if (!Number.isFinite(n.time)) {
      violations.push(`note[${i}] non-finite time`);
      continue;
    }

    if (n.time < leadInSec - INVARIANT_THRESHOLDS.EPS) {
      violations.push(`note[${i}] at ${n.time.toFixed(3)}s precedes leadInSec ${leadInSec.toFixed(3)}s`);
    }

    if (duration > INVARIANT_THRESHOLDS.TAIL_MARGIN_SEC + leadInSec && n.time > duration - INVARIANT_THRESHOLDS.TAIL_MARGIN_SEC + INVARIANT_THRESHOLDS.EPS) {
      violations.push(`note[${i}] at ${n.time.toFixed(3)}s violates end-of-song margin (duration ${duration.toFixed(3)}s)`);
    }

    if (i > 0) {
      const prev = notes[i - 1]!;
      const gap = n.time - prev.time;
      if (gap <= 0) {
        violations.push(`note[${i}] not strictly ordered (${prev.time.toFixed(4)}s -> ${n.time.toFixed(4)}s)`);
      }
      if (gap < minGapSec) minGapSec = gap;
      if (gap < INVARIANT_THRESHOLDS.PAIR_GAP_SEC - INVARIANT_THRESHOLDS.EPS) {
        violations.push(`gap ${Math.round(gap * 1000)}ms < ${INVARIANT_THRESHOLDS.PAIR_GAP_SEC * 1000}ms at ${prev.time.toFixed(3)}s`);
      }
      if (i > 1) {
        const prevGap = prev.time - notes[i - 2]!.time;
        if (prevGap < INVARIANT_THRESHOLDS.MIN_GAP_SEC - INVARIANT_THRESHOLDS.EPS && gap < INVARIANT_THRESHOLDS.MIN_GAP_SEC - INVARIANT_THRESHOLDS.EPS) {
          tightTriples++;
        }
      }

      if (n.laneIndex === prev.laneIndex) {
        streak++;
        if (gap < minJackSec) minJackSec = gap;
        if (gap < INVARIANT_THRESHOLDS.MIN_JACK_SEC - INVARIANT_THRESHOLDS.EPS) {
          violations.push(`jack ${Math.round(gap * 1000)}ms < 200ms on lane ${n.laneIndex} at ${n.time.toFixed(3)}s`);
        }
        if ((streak >= 4 && gap < 0.4 - INVARIANT_THRESHOLDS.EPS) || streak >= 7) {
          violations.push(`same-lane streak=${streak} at ${n.time.toFixed(3)}s (gap ${Math.round(gap * 1000)}ms)`);
        }
      } else {
        streak = 1;
      }
    } else {
      streak = 1;
    }
    if (streak > maxSameLaneStreak) maxSameLaneStreak = streak;

    if (n.type === 'hold') {
      const end = n.holdEndTime;
      if (end === undefined || end - n.time < INVARIANT_THRESHOLDS.HOLD_MIN_DURATION_SEC) {
        violations.push(`hold[${i}] invalid duration (${n.time.toFixed(3)}s -> ${String(end)})`);
      } else {
        if (end > duration - INVARIANT_THRESHOLDS.HOLD_TAIL_MARGIN_SEC + INVARIANT_THRESHOLDS.EPS) {
          violations.push(`hold[${i}] ends too close to song end (${end.toFixed(3)}s / ${duration.toFixed(3)}s)`);
        }
        const next = notes[i + 1];
        if (next && next.time - end < INVARIANT_THRESHOLDS.HOLD_MIN_RELEASE_SEC) {
          violations.push(`hold[${i}] release gap ${Math.round((next.time - end) * 1000)}ms < 290ms at ${end.toFixed(3)}s`);
        }
      }
    }

    if (n.type === 'switch') {
      if (n.switchFromLaneIndex === undefined || n.switchFromLaneIndex === n.laneIndex) {
        violations.push(`switch[${i}] invalid switchFromLaneIndex=${String(n.switchFromLaneIndex)} for lane=${n.laneIndex}`);
      }
      const prev = notes[i - 1];
      if (prev) {
        const prevEnd = prev.holdEndTime ?? prev.time;
        const gapFromPrevEnd = n.time - prevEnd;
        const beatSec = 60 / Math.max(1, beatmap.timing.bpm);
        const minBefore = Math.max(0.3, 0.9 * beatSec);
        if (gapFromPrevEnd < minBefore - INVARIANT_THRESHOLDS.EPS) {
          violations.push(`switch[${i}] starts ${Math.round(gapFromPrevEnd * 1000)}ms after prev end (need >= ${Math.round(minBefore * 1000)}ms) at ${n.time.toFixed(3)}s`);
        }
      }
    }

    if (n.type === 'echo') {
      const prev = notes[i - 1];
      if (!prev || prev.laneIndex !== n.laneIndex || prev.type === 'hold') {
        violations.push(`echo[${i}] invalid predecessor at ${n.time.toFixed(3)}s`);
      } else if (n.time - prev.time > 0.34 + INVARIANT_THRESHOLDS.EPS) {
        violations.push(`echo[${i}] gap ${Math.round((n.time - prev.time) * 1000)}ms too slow at ${n.time.toFixed(3)}s`);
      }
    }
  }

  if (tightTriples > 0) {
    violations.push(`${tightTriples} three-note chains with consecutive gaps < 140ms`);
  }

  const maxNotesIn1s = maxNotesInWindow(notes, 1.0);
  const maxNotesIn2s = maxNotesInWindow(notes, 2.0);
  if (maxNotesIn1s > INVARIANT_THRESHOLDS.ROLLING_1S_CAP) {
    violations.push(`rolling 1s max ${maxNotesIn1s} > ${INVARIANT_THRESHOLDS.ROLLING_1S_CAP}`);
  }
  if (maxNotesIn2s > INVARIANT_THRESHOLDS.ROLLING_2S_CAP) {
    violations.push(`rolling 2s max ${maxNotesIn2s} > ${INVARIANT_THRESHOLDS.ROLLING_2S_CAP}`);
  }

  const firstNoteSec = notes[0]?.time ?? null;
  const lastNoteSec = notes.length > 0 ? notes[notes.length - 1]!.time : null;
  return {
    bpm: analysis.bpm,
    usedFallback: analysis.usedFallback,
    subdivision: analysis.subdivision,
    downbeatOffset: analysis.downbeatOffset,
    durationSec: duration,
    onsetCount: analysis.onsets.length,
    beatCount: analysis.beatTimes.length,
    noteCount: notes.length,
    nps: duration > 0 ? notes.length / duration : 0,
    firstNoteSec,
    lastNoteSec,
    lastGapToEndSec: lastNoteSec !== null ? duration - lastNoteSec : null,
    minGapMs: Number.isFinite(minGapSec) ? Math.round(minGapSec * 1000) : null,
    tightTriples,
    maxNotesIn1s,
    maxNotesIn2s,
    minJackMs: Number.isFinite(minJackSec) ? Math.round(minJackSec * 1000) : null,
    maxSameLaneStreak,
    first10sNotes,
    last10sNotes,
    laneCounts,
    holds,
    switches,
    echoes,
    violations,
  };
}

function maxNotesInWindow(notes: BeatNote[], windowSec: number): number {
  let lo = 0;
  let best = 0;
  for (let hi = 0; hi < notes.length; hi++) {
    while (notes[hi]!.time - notes[lo]!.time >= windowSec - INVARIANT_THRESHOLDS.EPS) lo++;
    const count = hi - lo + 1;
    if (count > best) best = count;
  }
  return best;
}

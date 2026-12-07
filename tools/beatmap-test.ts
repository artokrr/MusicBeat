import assert from 'node:assert/strict';
import test from 'node:test';

import { analyzeBeatmap } from '../client/src/audio/BeatDetector';
import { generateBeatmap } from '../client/src/beatmap/BeatmapGenerator';
import { auditBeatmap } from './beatmap-invariants';

import type { AudioLike } from '../client/src/audio/BeatDetector';
import type { BeatAnalysis, OnsetEvent } from '../client/src/types/beatmap';

const SR = 44100;

class SynthTrack {
  readonly data: Float32Array;
  private rng = 0x12345678;

  constructor(readonly durationSec: number) {
    this.data = new Float32Array(Math.round(durationSec * SR));
  }

  private rand(): number {
    this.rng = (1664525 * this.rng + 1013904223) >>> 0;
    return (this.rng / 0xffffffff) * 2 - 1;
  }

  addKick(timeSec: number, amp = 0.9) {
    const start = Math.round(timeSec * SR);
    const len = Math.round(0.18 * SR);
    let phase = 0;
    for (let i = 0; i < len && start + i < this.data.length; i++) {
      if (start + i < 0) continue;
      const t = i / SR;
      const freq = 48 + 110 * Math.exp(-t * 36);
      phase += (2 * Math.PI * freq) / SR;
      const env = Math.exp(-t * 18);
      this.data[start + i]! += Math.sin(phase) * env * amp;
    }
  }

  addSnare(timeSec: number, amp = 0.65) {
    const start = Math.round(timeSec * SR);
    const len = Math.round(0.16 * SR);
    for (let i = 0; i < len && start + i < this.data.length; i++) {
      if (start + i < 0) continue;
      const t = i / SR;
      const body = Math.sin(2 * Math.PI * 210 * t) * Math.exp(-t * 28);
      const noise = this.rand() * Math.exp(-t * 20);
      this.data[start + i]! += (0.5 * body + 0.5 * noise) * amp;
    }
  }

  addHat(timeSec: number, amp = 0.32) {
    const start = Math.round(timeSec * SR);
    const len = Math.round(0.05 * SR);
    let prev = 0;
    for (let i = 0; i < len && start + i < this.data.length; i++) {
      if (start + i < 0) continue;
      const t = i / SR;
      const n = this.rand();
      const hp = n - prev;
      prev = n;
      this.data[start + i]! += hp * Math.exp(-t * 70) * amp;
    }
  }

  addTone(timeSec: number, freqHz: number, lengthSec: number, amp = 0.45) {
    const start = Math.round(timeSec * SR);
    const len = Math.round(lengthSec * SR);
    const attack = Math.max(1, Math.round(0.008 * SR));
    const release = Math.max(1, Math.round(0.04 * SR));
    for (let i = 0; i < len && start + i < this.data.length; i++) {
      if (start + i < 0) continue;
      const t = i / SR;
      const a = i < attack ? i / attack : 1;
      const r = i > len - release ? (len - i) / release : 1;
      const sig = Math.sin(2 * Math.PI * freqHz * t) + 0.35 * Math.sin(2 * Math.PI * freqHz * 2 * t);
      this.data[start + i]! += sig * a * r * amp;
    }
  }

  toAudioLike(): AudioLike {
    let peak = 0;
    for (let i = 0; i < this.data.length; i++) {
      const a = Math.abs(this.data[i]!);
      if (a > peak) peak = a;
    }
    if (peak > 0.98) {
      const scale = 0.95 / peak;
      for (let i = 0; i < this.data.length; i++) this.data[i]! *= scale;
    }
    return {
      numberOfChannels: 1,
      sampleRate: SR,
      length: this.data.length,
      duration: this.durationSec,
      getChannelData: () => this.data,
    };
  }
}

function makeOnset(time: number, overrides: Partial<OnsetEvent> = {}): OnsetEvent {
  return {
    time,
    strength: 0.75,
    bands: [0.1, 0.3, 0.5, 0.1],
    pitch: 9.2,
    sustain: 0.1,
    loudness: 0.85,
    ...overrides,
  };
}

test('pure silence produces zero onsets and zero notes', async () => {
  const track = new SynthTrack(10);
  const analysis = await analyzeBeatmap(track.toAudioLike());
  const beatmap = generateBeatmap(analysis);
  const metrics = auditBeatmap(analysis, beatmap);

  assert.equal(analysis.onsets.length, 0);
  assert.equal(beatmap.notes.length, 0);
  assert.deepEqual(metrics.violations, []);
});

test('steady 120 BPM drop stays crisp across silent pre-drop bar', async () => {
  const track = new SynthTrack(32);
  const beat = 0.5;
  for (let bar = 0; bar < 16; bar++) {
    const barStart = bar * 4 * beat;
    if (bar === 4 || bar === 9) continue;
    const isDrop = (bar >= 5 && bar <= 8) || bar >= 10;
    for (let b = 0; b < 4; b++) {
      const t = barStart + b * beat;
      if (isDrop) {
        track.addKick(t, 1.0);
        if (b === 1 || b === 3) track.addSnare(t, 0.8);
        track.addHat(t + 0.25, 0.45);
        track.addTone(t, b % 2 === 0 ? 440 : 660, 0.18, 0.4);
      } else {
        track.addKick(t, 0.4);
        if (b === 2) track.addSnare(t, 0.3);
      }
    }
  }

  const analysis = await analyzeBeatmap(track.toAudioLike());
  const beatmap = generateBeatmap(analysis);
  const metrics = auditBeatmap(analysis, beatmap);

  assert.ok(Math.abs(analysis.bpm - 120) <= 2, `expected ~120 BPM, got ${analysis.bpm}`);
  assert.deepEqual(metrics.violations, []);

  const preDropNotes = beatmap.notes.filter((n) => n.time >= 8.05 && n.time < 9.9);
  const dropBarNotes = beatmap.notes.filter((n) => n.time >= 9.95 && n.time < 11.95);
  assert.equal(preDropNotes.length, 0, `silent pre-drop bar should have 0 notes, got ${preDropNotes.length}`);
  assert.ok(dropBarNotes.length >= 4, `drop bar should be dense, got ${dropBarNotes.length}`);

  const dropHit = beatmap.notes.find((n) => Math.abs(n.time - 10.0) <= 0.08);
  assert.ok(dropHit, 'expected a note right on the drop downbeat (10.0s)');
  assert.equal(dropHit.laneIndex, 1, 'drop downbeat should stay on center lane (1)');
});

test('melodic intro and outro without drums keep playable notes', async () => {
  const track = new SynthTrack(34);
  const beat = 0.5;
  const melody = [330, 392, 440, 523];

  for (let b = 0; b < 20; b++) {
    track.addTone(b * beat, melody[b % melody.length]!, 0.32, 0.45);
  }
  for (let b = 20; b < 52; b++) {
    const t = b * beat;
    track.addKick(t, 0.95);
    if (b % 2 === 1) track.addSnare(t, 0.7);
    track.addHat(t + 0.25, 0.35);
    track.addTone(t, melody[b % melody.length]!, 0.25, 0.45);
  }
  for (let b = 52; b < 68; b++) {
    track.addTone(b * beat, melody[b % melody.length]!, 0.32, 0.45);
  }

  const analysis = await analyzeBeatmap(track.toAudioLike());
  const beatmap = generateBeatmap(analysis);
  const metrics = auditBeatmap(analysis, beatmap);

  assert.deepEqual(metrics.violations, []);
  const introNotes = beatmap.notes.filter((n) => n.time >= 1.8 && n.time < 9.8);
  const outroNotes = beatmap.notes.filter((n) => n.time >= 26.2 && n.time <= 33.65);
  assert.ok(introNotes.length >= 6, `expected notes during melodic intro, got ${introNotes.length}`);
  assert.ok(outroNotes.length >= 5, `expected notes during melodic outro, got ${outroNotes.length}`);
});

test('spacing, rolling caps, lead-in snap, and end margin hold under dense 16th bursts', () => {
  const bpm = 150;
  const beatSec = 60 / bpm;
  const totalBeats = 40;
  const beatTimes = Array.from({ length: totalBeats }, (_, i) => 0.22 + i * beatSec);
  const onsets: OnsetEvent[] = [];

  for (let i = 0; i < beatTimes.length; i++) {
    const bt = beatTimes[i]!;
    for (const pos of [0, 0.25, 0.5, 0.75]) {
      const t = bt + pos * beatSec;
      const offset = Math.abs(t - 1.82) < 0.03 ? -0.035 : 0;
      onsets.push(makeOnset(t + offset, { strength: pos === 0 ? 0.95 : 0.82, pitch: 7 + pos * 4 }));
    }
  }
  const duration = beatTimes[beatTimes.length - 1]! + 0.2;
  onsets.push(makeOnset(duration - 0.05, { strength: 0.98 }));
  onsets.sort((a, b) => a.time - b.time);

  const analysis: BeatAnalysis = {
    bpm,
    beatTimes,
    beatStrength: beatTimes.map(() => 0.9),
    downbeatOffset: 0,
    subdivision: 2,
    onsets,
    intensity: beatTimes.map((_, i) => (i < 16 ? 0.25 : 0.95)),
    lowWeight: beatTimes.map((_, i) => (i < 16 ? 0.15 : 0.95)),
    duration,
    usedFallback: false,
  };

  const beatmap = generateBeatmap(analysis, { leadInSec: 1.8 });
  const metrics = auditBeatmap(analysis, beatmap, { leadInSec: 1.8 });
  assert.deepEqual(metrics.violations, []);
});

test('holds and switches distribute across both halves and respect holdEndTime', () => {
  const bpm = 120;
  const beatSec = 0.5;
  const beatTimes = Array.from({ length: 120 }, (_, i) => 2.0 + i * beatSec);
  const onsets: OnsetEvent[] = [];

  for (let bar = 0; bar < 30; bar++) {
    const barStart = beatTimes[bar * 4]!;
    onsets.push(makeOnset(barStart, { strength: 0.65, sustain: 0.85, pitch: 8.5 }));
    onsets.push(makeOnset(barStart + 2 * beatSec, { strength: 0.98, sustain: 0.05, pitch: 11.2 }));
    onsets.push(makeOnset(barStart + 3 * beatSec, { strength: 0.45, sustain: 0.05, pitch: 7.2 }));
  }

  const analysis: BeatAnalysis = {
    bpm,
    beatTimes,
    beatStrength: beatTimes.map(() => 0.85),
    downbeatOffset: 0,
    subdivision: 2,
    onsets,
    intensity: beatTimes.map(() => 0.55),
    lowWeight: beatTimes.map(() => 0.5),
    duration: 64,
    usedFallback: false,
  };

  const beatmap = generateBeatmap(analysis);
  const metrics = auditBeatmap(analysis, beatmap);

  assert.deepEqual(metrics.violations, []);
  assert.ok(metrics.holds.firstHalf > 0 && metrics.holds.secondHalf > 0, `holds should span both halves, got ${JSON.stringify(metrics.holds)}`);
  assert.ok(metrics.switches.firstHalf > 0 && metrics.switches.secondHalf > 0, `switches should span both halves, got ${JSON.stringify(metrics.switches)}`);
});

test('phrase-end fill preserves unchanged template lanes by slot position', () => {
  const bpm = 120;
  const beatSec = 0.5;
  const beatTimes = Array.from({ length: 16 }, (_, i) => 2.0 + i * beatSec);
  const onsets: OnsetEvent[] = [];

  for (let bar = 0; bar < 4; bar++) {
    const t0 = beatTimes[bar * 4]!;
    onsets.push(makeOnset(t0, { strength: 0.95, pitch: 6.2, bands: [0.8, 0.1, 0.05, 0.05] }));
    onsets.push(makeOnset(t0 + beatSec, { strength: 0.85, pitch: 9.5, bands: [0.05, 0.2, 0.7, 0.05] }));
    onsets.push(makeOnset(t0 + 2 * beatSec, { strength: 0.9, pitch: 12.2, bands: [0.05, 0.05, 0.1, 0.8] }));
    onsets.push(makeOnset(t0 + 3 * beatSec, { strength: 0.38, pitch: 6.2, bands: [0.8, 0.1, 0.05, 0.05] }));
    if (bar === 3) {
      onsets.push(makeOnset(t0 + 0.5 * beatSec, { strength: 0.7, pitch: 11.8, bands: [0.05, 0.05, 0.1, 0.8] }));
    }
  }
  onsets.sort((a, b) => a.time - b.time);

  const analysis: BeatAnalysis = {
    bpm,
    beatTimes,
    beatStrength: beatTimes.map(() => 0.9),
    downbeatOffset: 0,
    subdivision: 2,
    onsets,
    intensity: beatTimes.map(() => 0.55),
    lowWeight: beatTimes.map(() => 0.5),
    duration: 12,
    usedFallback: false,
  };

  const beatmap = generateBeatmap(analysis);
  const bar0Beat2 = beatmap.notes.find((n) => Math.abs(n.time - 2.5) < 0.05);
  const bar3Beat2 = beatmap.notes.find((n) => Math.abs(n.time - 8.5) < 0.05);
  const bar0Beat3 = beatmap.notes.find((n) => Math.abs(n.time - 3.0) < 0.05);
  const bar3Beat3 = beatmap.notes.find((n) => Math.abs(n.time - 9.0) < 0.05);

  assert.ok(bar0Beat2 && bar3Beat2 && bar0Beat3 && bar3Beat3);
  assert.equal(bar3Beat2.laneIndex, bar0Beat2.laneIndex, 'fill at beat 1.5 should not shift beat 2 lane');
  assert.equal(bar3Beat3.laneIndex, bar0Beat3.laneIndex, 'fill at beat 1.5 should not shift beat 3 lane');
});

test('echoes remain reachable on fast 165 BPM doubles and bounded on slow 70 BPM', () => {
  const fastBpm = 165;
  const fastBeat = 60 / fastBpm;
  const fastBeats = Array.from({ length: 24 }, (_, i) => 2.0 + i * fastBeat);
  const fastOnsets: OnsetEvent[] = [];
  for (let bar = 0; bar < 6; bar++) {
    const t0 = fastBeats[bar * 4]!;
    fastOnsets.push(makeOnset(t0, { strength: 0.9, pitch: 6.4, bands: [0.8, 0.1, 0.05, 0.05] }));
    fastOnsets.push(makeOnset(t0 + 0.215, { strength: 0.85, pitch: 6.4, bands: [0.8, 0.1, 0.05, 0.05] }));
    fastOnsets.push(makeOnset(t0 + 2 * fastBeat, { strength: 0.9, pitch: 11.5, bands: [0.05, 0.05, 0.15, 0.75] }));
  }
  const fastMap = generateBeatmap({
    bpm: fastBpm,
    beatTimes: fastBeats,
    beatStrength: fastBeats.map(() => 0.9),
    downbeatOffset: 0,
    subdivision: 2,
    onsets: fastOnsets,
    intensity: fastBeats.map(() => 0.65),
    lowWeight: fastBeats.map(() => 0.5),
    duration: 14,
    usedFallback: false,
  });

  const slowBpm = 70;
  const slowBeat = 60 / slowBpm;
  const slowBeats = Array.from({ length: 16 }, (_, i) => 2.0 + i * slowBeat);
  const slowOnsets: OnsetEvent[] = [];
  for (let bar = 0; bar < 4; bar++) {
    const t0 = slowBeats[bar * 4]!;
    slowOnsets.push(makeOnset(t0, { strength: 0.9, pitch: 6.4, bands: [0.8, 0.1, 0.05, 0.05] }));
    slowOnsets.push(makeOnset(t0 + 0.5 * slowBeat, { strength: 0.85, pitch: 6.4, bands: [0.8, 0.1, 0.05, 0.05] }));
    slowOnsets.push(makeOnset(t0 + 2 * slowBeat, { strength: 0.9, pitch: 11.5, bands: [0.05, 0.05, 0.15, 0.75] }));
  }
  const slowAnalysis: BeatAnalysis = {
    bpm: slowBpm,
    beatTimes: slowBeats,
    beatStrength: slowBeats.map(() => 0.9),
    downbeatOffset: 0,
    subdivision: 2,
    onsets: slowOnsets,
    intensity: slowBeats.map(() => 0.55),
    lowWeight: slowBeats.map(() => 0.5),
    duration: 18,
    usedFallback: false,
  };
  const slowMap = generateBeatmap(slowAnalysis);
  const slowMetrics = auditBeatmap(slowAnalysis, slowMap);

  assert.ok(fastMap.notes.some((n) => n.type === 'echo'), 'expected echo notes on 165 BPM quick doubles');
  assert.equal(slowMap.notes.filter((n) => n.type === 'echo').length, 0, '429ms gaps at 70 BPM should not be echoes');
  assert.deepEqual(slowMetrics.violations, []);
});

test('fallback mode impact bars and bar boundaries never violate spacing or rolling caps', () => {
  const onsets: OnsetEvent[] = [];
  onsets.push(makeOnset(2.2, { strength: 0.5 }));
  onsets.push(makeOnset(4.5, { strength: 0.5 }));
  onsets.push(makeOnset(6.5, { strength: 0.5 }));
  for (const t of [8.08, 8.14, 8.32, 8.5, 8.68, 8.86, 9.1, 9.3, 9.5, 9.7, 9.88, 10.04, 10.2, 10.36, 10.52, 10.68, 10.84]) {
    onsets.push(makeOnset(t, { strength: t === 8.14 ? 0.98 : 0.88 }));
  }

  const beatTimes = Array.from({ length: 24 }, (_, i) => i * 0.5);
  const analysis: BeatAnalysis = {
    bpm: 120,
    beatTimes,
    beatStrength: beatTimes.map(() => 0.2),
    downbeatOffset: 0,
    subdivision: 2,
    onsets,
    intensity: beatTimes.map((t) => (t < 8 ? 0.2 : 0.95)),
    lowWeight: beatTimes.map((t) => (t < 8 ? 0.1 : 0.9)),
    duration: 14,
    usedFallback: true,
  };

  const beatmap = generateBeatmap(analysis, { leadInSec: 0 });
  const metrics = auditBeatmap(analysis, beatmap, { leadInSec: 0 });
  assert.deepEqual(metrics.violations, []);
});

test('switch never lands immediately after a hold release', () => {
  const bpm = 120;
  const beatSec = 0.5;
  const beatTimes = Array.from({ length: 48 }, (_, i) => 2.0 + i * beatSec);
  const onsets: OnsetEvent[] = [];
  for (let bar = 0; bar < 12; bar++) {
    const t0 = beatTimes[bar * 4]!;
    onsets.push(makeOnset(t0, { strength: 0.65, sustain: 0.9, pitch: 8.0 }));
    onsets.push(makeOnset(t0 + 1.35, { strength: 0.99, sustain: 0.05, pitch: 11.5 }));
    onsets.push(makeOnset(t0 + 1.85, { strength: 0.45, sustain: 0.05, pitch: 7.0 }));
  }

  const analysis: BeatAnalysis = {
    bpm,
    beatTimes,
    beatStrength: beatTimes.map(() => 0.9),
    downbeatOffset: 0,
    subdivision: 2,
    onsets,
    intensity: beatTimes.map(() => 0.6),
    lowWeight: beatTimes.map(() => 0.5),
    duration: 28,
    usedFallback: false,
  };

  const beatmap = generateBeatmap(analysis);
  const metrics = auditBeatmap(analysis, beatmap);
  assert.deepEqual(metrics.violations, []);
});

test('fast 170 BPM kick-snare detects full tempo instead of half-time', async () => {
  const bpm = 170;
  const beat = 60 / bpm;
  const track = new SynthTrack(28);
  for (let b = 0; b * beat < 27; b++) {
    const t = 0.25 + b * beat;
    if (b % 2 === 0) track.addKick(t, 0.95);
    else track.addSnare(t, 0.7);
    if (b % 4 === 0) track.addTone(t, 330, 0.15, 0.3);
  }

  const analysis = await analyzeBeatmap(track.toAudioLike());
  const beatmap = generateBeatmap(analysis);
  const metrics = auditBeatmap(analysis, beatmap);

  assert.ok(Math.abs(analysis.bpm - 170) <= 3, `expected ~170 BPM, got ${analysis.bpm}`);
  assert.equal(analysis.usedFallback, false);
  assert.ok(beatmap.timing.offsetMs > 100 && beatmap.timing.offsetMs < 350, `expected phase offset near 250ms, got ${beatmap.timing.offsetMs}`);
  assert.deepEqual(metrics.violations, []);
});

test('swung shuffle groove detects triplet subdivision while straight 16ths stay duple', async () => {
  const bpm = 110;
  const beat = 60 / bpm;
  const swung = new SynthTrack(24);
  const straight = new SynthTrack(24);

  for (let b = 0; b * beat < 23; b++) {
    const t = 0.2 + b * beat;
    swung.addKick(t, 0.85);
    swung.addHat(t + (2 * beat) / 3, 0.65);
    if (b % 2 === 1) swung.addSnare(t, 0.6);

    straight.addKick(t, 0.85);
    straight.addHat(t + beat / 2, 0.65);
    straight.addHat(t + beat / 4, 0.35);
    straight.addHat(t + (3 * beat) / 4, 0.35);
    if (b % 2 === 1) straight.addSnare(t, 0.6);
  }

  const swungAnalysis = await analyzeBeatmap(swung.toAudioLike());
  const straightAnalysis = await analyzeBeatmap(straight.toAudioLike());

  assert.equal(swungAnalysis.subdivision, 3, `expected swung groove subdivision=3, got ${swungAnalysis.subdivision}`);
  assert.equal(straightAnalysis.subdivision, 2, `expected straight 16ths subdivision=2, got ${straightAnalysis.subdivision}`);
});

test('solo melody with faint sub-bass rumble still tracks tempo cleanly', async () => {
  const bpm = 124;
  const beat = 60 / bpm;
  const track = new SynthTrack(24);
  const notes = [440, 523, 659, 587];
  for (let b = 0; b * beat < 23; b++) {
    track.addTone(0.3 + b * beat, notes[b % notes.length]!, 0.28, 0.6);
  }
  for (let i = 0; i < track.data.length; i++) {
    const t = i / SR;
    track.data[i]! += 0.004 * Math.sin(2 * Math.PI * 57 * t) * Math.sin(2 * Math.PI * 0.73 * t);
  }

  const analysis = await analyzeBeatmap(track.toAudioLike());
  const beatmap = generateBeatmap(analysis);
  const metrics = auditBeatmap(analysis, beatmap);

  assert.ok(Math.abs(analysis.bpm - 124) <= 3, `expected ~124 BPM despite rumble, got ${analysis.bpm}`);
  assert.deepEqual(metrics.violations, []);
});

test('four-on-the-floor kick with 4-beat chord changes locks downbeat to chord change', async () => {
  const bpm = 120;
  const beat = 0.5;
  const track = new SynthTrack(26);
  const chords = [
    [261.6, 329.6, 392.0],
    [220.0, 261.6, 329.6],
    [174.6, 220.0, 261.6],
    [196.0, 246.9, 293.7],
  ];
  for (let b = 0; b < 48; b++) {
    const t = 1.0 + b * beat;
    track.addKick(t, 0.9);
    const chord = chords[Math.floor((b + 2) / 4) % chords.length]!;
    for (const freq of chord) track.addTone(t, freq, 0.44, 0.22);
  }

  const analysis = await analyzeBeatmap(track.toAudioLike());
  const firstDownbeat = analysis.beatTimes[analysis.downbeatOffset]!;
  const modBar = ((firstDownbeat % 2.0) + 2.0) % 2.0;
  const distToChange = Math.min(modBar, 2.0 - modBar);
  assert.ok(distToChange <= 0.12, `expected downbeat aligned to 2.0s chord change, got ${firstDownbeat.toFixed(3)}s`);
});

test('arhythmic ambient noise triggers fallback mode', async () => {
  const track = new SynthTrack(18);
  let state = 0xabcdef01;
  for (let i = 0; i < track.data.length; i++) {
    state = (1664525 * state + 1013904223) >>> 0;
    track.data[i] = ((state / 0xffffffff) * 2 - 1) * 0.25;
  }

  const analysis = await analyzeBeatmap(track.toAudioLike());
  assert.equal(analysis.usedFallback, true);
});



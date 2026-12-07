import { execFileSync } from 'node:child_process';
import path from 'node:path';

import { analyzeBeatmap } from '../client/src/audio/BeatDetector';
import { generateBeatmap } from '../client/src/beatmap/BeatmapGenerator';
import { auditBeatmap } from './beatmap-invariants';

const DECODE_RATE = 44100;

function decodeAudio(filePath: string) {
  const buf = execFileSync(
    'ffmpeg',
    ['-v', 'error', '-i', filePath, '-ac', '1', '-ar', String(DECODE_RATE), '-f', 'f32le', 'pipe:1'],
    { maxBuffer: 256 * 1024 * 1024 },
  );
  const samples = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4));
  return {
    numberOfChannels: 1,
    sampleRate: DECODE_RATE,
    length: samples.length,
    duration: samples.length / DECODE_RATE,
    getChannelData: () => samples,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const leadInIdx = args.indexOf('--lead-in');
  let leadInSec: number | undefined;
  if (leadInIdx >= 0) {
    leadInSec = Number(args[leadInIdx + 1]);
    args.splice(leadInIdx, 2);
  }
  if (args.length === 0) {
    console.error('Usage: npx tsx tools/beatmap-bench.ts [--lead-in 0] <audio-file> [...]');
    process.exit(1);
  }

  let totalViolations = 0;
  for (const file of args) {
    const name = path.basename(file);
    const t0 = performance.now();
    const audio = decodeAudio(file);
    const analysis = await analyzeBeatmap(audio);
    const beatmap = generateBeatmap(analysis, { leadInSec });
    const ms = Math.round(performance.now() - t0);
    const m = auditBeatmap(analysis, beatmap, { leadInSec: leadInSec ?? 1.8 });
    totalViolations += m.violations.length;

    const lanes = m.laneCounts.map((c) => `${Math.round((c / Math.max(1, m.noteCount)) * 100)}%`).join('/');
    console.log(
      [
        `\n=== ${name} (${m.durationSec.toFixed(1)}s, ${ms}ms) ===`,
        `  BPM=${m.bpm} sub=${m.subdivision} db=${m.downbeatOffset} fallback=${m.usedFallback} | onsets=${m.onsetCount} beats=${m.beatCount} notes=${m.noteCount} (${m.nps.toFixed(2)} nps)`,
        `  first=${m.firstNoteSec?.toFixed(2) ?? '-'}s lastGap=${m.lastGapToEndSec?.toFixed(2) ?? '-'}s | first10s=${m.first10sNotes} last10s=${m.last10sNotes}`,
        `  minGap=${m.minGapMs ?? '-'}ms triples=${m.tightTriples} cap1s=${m.maxNotesIn1s}/6 cap2s=${m.maxNotesIn2s}/10 | minJack=${m.minJackMs ?? '-'}ms maxStreak=${m.maxSameLaneStreak}`,
        `  lanes=${lanes} | holds=${m.holds.total} (${m.holds.firstHalf}/${m.holds.secondHalf}) switches=${m.switches.total} (${m.switches.firstHalf}/${m.switches.secondHalf}) echoes=${m.echoes}`,
        m.violations.length > 0
          ? `  VIOLATIONS (${m.violations.length}):\n    - ${m.violations.slice(0, 8).join('\n    - ')}${m.violations.length > 8 ? `\n    ... +${m.violations.length - 8} more` : ''}`
          : '  VIOLATIONS: 0',
      ].join('\n'),
    );
  }
  console.log(`\nTotal violations across ${args.length} file(s): ${totalViolations}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

#!/usr/bin/env node
// npm run audio:render [-- --force] [-- --keep-orphans] [-- --no-live-db] [-- --workers N (1–4 synth.py processes, 4 ONNX
// threads in all)]
// Renders every clip the available packs need into audio/ (ANZO_AUDIO_DIR), reusing existing
// files, deleting orphans, and writing audio/manifest.json. Authoring time only; the running app
// never synthesizes. --force re-renders everything (needed only after changing synth.py itself). --keep-orphans leaves
// unused clips on disk (the content job deletes them only once a correction is fully applied, so a rollback has them).
// Before it touches anything, the renderer reads which root clips an open pre-store spelling round or a live bank that
// was never re-imported still needs (live-files.js): from the live database directly, or on /opt/anzo from a consistent
// copy taken as `anzo` (the same sudo rule as check:integrity). If neither is possible it stops without changing
// anything — a render that silently preserved nothing would prune clips an open round still hears. --no-live-db skips
// that read for a first render before any database exists (it also keeps every existing clip).
import fs from 'node:fs';
import path from 'node:path';
import { collectClips, readVoices, ROOT } from './collect.js';
import { INSTALLED_ROOT, readLiveLegacyFiles } from './live-files.js';
import { writeLexicon } from './lexicon.js';
import { runRender } from './render.js';
import { lameEncode, modelPath, piperSynthesizer } from './tools.js';
import { workersFor } from '../lib/machine.js';
import { loadConfig } from '../../server/src/config.js';

const audioDir = path.resolve(process.env.ANZO_AUDIO_DIR || path.join(ROOT, 'audio'));
const force = process.argv.includes('--force');
const noLiveDb = process.argv.includes('--no-live-db');
const keepOrphans = process.argv.includes('--keep-orphans') || noLiveDb;
const wi = process.argv.indexOf('--workers');
// --workers N: at most 2 (standing rule 13) and what the machine's memory holds (≈ 0.7 GB per synth.py); default 1
const workers = wi > 0 ? Math.max(1, Math.min(workersFor({ max: 2, perWorkerGB: 0.7, reserveGB: 2 }), Number(process.argv[wi + 1]) || 1)) : 1;
const started = Date.now();
const config = loadConfig();
let preserveFiles = new Set();
if (noLiveDb) {
  // A first render before any database exists: nothing can be preserved, but nothing may be pruned either. Never infer
  // this from an unreadable database — on an installation, a manifest means the service has run.
  const manifestFile = path.join(audioDir, 'manifest.json');
  if (path.resolve(config.rootDir) === INSTALLED_ROOT && fs.existsSync(manifestFile)) {
    console.error('Audio render stopped; nothing was changed. --no-live-db is only for a first render before any database exists, and '
      + `${manifestFile} already exists: run the render without --no-live-db so the live database can be read.`);
    process.exit(1);
  }
  console.log('--no-live-db: no database is read; every existing clip is kept');
} else {
  try {
    const snapshot = readLiveLegacyFiles({ dataDir: config.dataDir, audioDir }, { rootDir: config.rootDir, log: (m) => console.log(m) });
    preserveFiles = snapshot.files;
    if (snapshot.source === 'absent') console.log(`no database yet at ${config.dataDir}: nothing to preserve`);
  } catch (err) {
    console.error(`Audio render stopped; nothing was changed. ${err.message}`);
    console.error('On /opt/anzo, run ./scripts/install-ops.sh and log in again as the developer account.');
    process.exit(1);
  }
}

// the pronunciation lexicon first (content/src/<track>/pronunciations.yaml → content/pronunciations.json): part of clip names
if (writeLexicon(path.join(ROOT, 'content'))) console.log('content/pronunciations.json compiled from the lexicon YAML');
const voices = readVoices();
const clips = collectClips({ voices });
console.log(`${clips.length} clips needed (${clips.filter((c) => c.speed === 'slow').length} slow) → ${path.relative(process.cwd(), audioDir) || audioDir}`);

const result = await runRender({
  clips,
  voices,
  audioDir,
  synthesizer: piperSynthesizer,
  encode: lameEncode,
  modelPath,
  force,
  keepOrphans,
  preserveFiles,
  workers,
  log: (m) => console.log(m),
});

for (const f of result.failed) console.error(`FAILED ${f.file} "${f.text}": ${f.error}`);
const mb = (result.totalBytes / 1024 / 1024).toFixed(2);
console.log(
  `rendered ${result.rendered} / reused ${result.reused} / deleted ${result.deleted} / failed ${result.failed.length}` +
    ` — ${result.total} clips, ${mb} MB, ${((Date.now() - started) / 1000).toFixed(1)} s`,
);
process.exit(result.failed.length ? 1 : 0);

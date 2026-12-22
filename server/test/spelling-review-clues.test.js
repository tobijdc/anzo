// The clue review: the snapshot's hash formulas (recomputed here independently), its order independence, the strict
// export schema, the release check's violations, and the one self-contained page the operator reviews in. Every fixture
// is written into a temporary directory; the real operator files are only read by the last, skippable test.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { parseSpellingBank } from '../src/spelling/bank.js';
import { parseSpellingClues } from '../src/spelling/clues.js';
import {
  EXPORT_KEYS, FLAG_KEYS, NOTE_MAX_CHARS, REVIEW_PAGE_SIZE, REVIEW_QUESTION, REVIEW_VERSION, buildReviewHtml,
  buildSnapshot, parseReviewExport, reviewDigest, reviewRowHash, sha256Hex, verifyReviewExport,
} from '../../scripts/spelling/clue-review.js';
import { main, parseArgs } from '../../scripts/spelling/review-clues.js';

const HEADER = 'language,word,example_sentence,category\n';
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'anzo-spelling-clue-review-'));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

/** A small bank with one case pair and one empty category-free row per class; categories stay plain except in tests. */
const ROWS = [
  ['Schule', 'Klasse 1', ''],
  ['Straße', 'Klasse 1', ''],
  ['scharf', 'Klasse 4', ''],
  ['arm', 'Klasse 4', ''],
  ['Arm', 'Klasse 4', ''],
];
const CLUES = {
  Schule: 'Ein Haus, in dem Kinder lernen.',
  Straße: 'Sie ist geteert und hat zwei Gehsteige.',
  scharf: 'So schmeckt eine Chili.',
  arm: 'Ohne Geld und ohne Besitz.',
  Arm: 'Zwischen Schulter und Hand.',
};

/** Write one bank CSV and one sidecar; return their paths and texts. */
function writeFixture(dir, { rows = ROWS, clues = CLUES, csv = null, jsonl = null } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const csvText = csv ?? HEADER
    + rows.map(([word, category, sentence = '']) => `de-AT,${word},${sentence},${category}`).join('\n') + '\n';
  const jsonlText = jsonl ?? Object.entries(clues)
    .map(([word, clue]) => JSON.stringify({ word, clue })).join('\n') + '\n';
  const bankFile = path.join(dir, 'bank.csv');
  const clueFile = path.join(dir, 'clues.jsonl');
  fs.writeFileSync(bankFile, csvText);
  fs.writeFileSync(clueFile, jsonlText);
  return { bankFile, clueFile, csvText, jsonlText };
}

/** The snapshot a caller builds from the same two files, through the real parsers. */
function snapshotOf(options = {}) {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'snapshot-'));
  const files = writeFixture(dir, options);
  const bank = parseSpellingBank(files.csvText, ['de-AT']);
  expect(bank.ok).toBe(true);
  const parsed = parseSpellingClues(files.jsonlText, bank.rows);
  expect(parsed.ok).toBe(true);
  return { snapshot: buildSnapshot(bank.rows, parsed.cluesByWord, parsed.warningsByWord), bank, parsed, files, dir };
}

/** An independently written export file. */
function writeExport(name, value) {
  const file = path.join(tmpRoot, `${name}.json`);
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

/** One export of the whole snapshot: every row approved, nothing flagged. */
const approvedExport = (snapshot) => ({ version: 1, digest: snapshot.digest, approved: snapshot.rows.map((row) => row.rowHash), flagged: [] });

/** Run the command with captured sinks. */
function run(args) {
  const log = [];
  const error = [];
  const code = main(args, { log: (line) => log.push(line), error: (line) => error.push(line) });
  return { code, log, error, text: log.join('\n'), errors: error.join('\n') };
}

/** The hash formula from the plan, recomputed without the module under test. */
const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const independentRowHash = (language, word, category, exampleSentence, clue) => sha(
  JSON.stringify([language, word, category, exampleSentence || null, clue]),
);

/** The JSON text of the embedded snapshot, read the way the page reads it (`textContent`). */
function embeddedSnapshot(html) {
  const match = html.match(/<script type="application\/json" id="snapshot">([\s\S]*?)<\/script>/);
  expect(match).not.toBeNull();
  return { text: match[1], value: JSON.parse(match[1]) };
}

describe('the review snapshot', () => {
  it('has the documented shape and hashes every row independently of this module', () => {
    const { snapshot } = snapshotOf();
    expect(Object.keys(snapshot)).toEqual(['version', 'digest', 'rows', 'warnings']);
    expect(snapshot.version).toBe(REVIEW_VERSION);
    expect(snapshot.rows.map((row) => Object.keys(row))).toEqual(snapshot.rows.map(() => [
      'language', 'word', 'category', 'exampleSentence', 'clue', 'rowHash',
    ]));

    const expected = snapshot.rows.map((row) => independentRowHash(
      row.language, row.word, row.category, row.exampleSentence, row.clue,
    ));
    expect(snapshot.rows.map((row) => row.rowHash)).toEqual(expected);
    expect(snapshot.digest).toBe(sha(JSON.stringify([...expected].sort())));
    expect(snapshot.digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(snapshot.rows.map((row) => row.word)).toEqual(ROWS.map(([word]) => word));
    expect(snapshot.rows[0]).toEqual({
      language: 'de-AT',
      word: 'Schule',
      category: 'Klasse 1',
      exampleSentence: '',
      clue: CLUES.Schule,
      rowHash: independentRowHash('de-AT', 'Schule', 'Klasse 1', '', CLUES.Schule),
    });
  });

  it('keeps only canonical fields — no paths, timestamps or line numbers', () => {
    const { snapshot, dir } = snapshotOf();
    const text = JSON.stringify(snapshot);
    expect(text).not.toContain(dir);
    expect(text).not.toContain('"line"');
  });

  it('carries the validator warnings per word, never in a hash', () => {
    const { snapshot, parsed } = snapshotOf();
    expect(parsed.warnings.map((warning) => warning.code).sort()).toEqual(['case_pair']);
    expect(snapshot.warnings).toEqual([
      { word: 'arm', codes: ['case_pair'] },
      { word: 'Arm', codes: ['case_pair'] },
    ]);
    // The same snapshot without warnings has the same digest and the same row hashes.
    const plain = buildSnapshot(snapshot.rows.map(({ rowHash, ...row }) => ({
      language: row.language,
      word: row.word,
      category: row.category,
      example_sentence: row.exampleSentence,
    })), new Map(snapshot.rows.map((row) => [row.word, row.clue])));
    expect(plain.digest).toBe(snapshot.digest);
    expect(plain.rows.map((row) => row.rowHash)).toEqual(snapshot.rows.map((row) => row.rowHash));
  });

  it('sorts the digest, so reordering the rows keeps it', () => {
    const forward = snapshotOf().snapshot;
    const backward = snapshotOf({ rows: [...ROWS].reverse(), clues: CLUES }).snapshot;
    expect(backward.rows.map((row) => row.word)[0]).toBe('Arm');
    expect(backward.digest).toBe(forward.digest);
    expect([...backward.rows].sort((a, b) => a.rowHash.localeCompare(b.rowHash)).map((row) => row.rowHash))
      .toEqual([...forward.rows].sort((a, b) => a.rowHash.localeCompare(b.rowHash)).map((row) => row.rowHash));
    for (const row of forward.rows) {
      expect(backward.rows.find((other) => other.word === row.word).rowHash).toBe(row.rowHash);
    }
  });

  it('gives a new row hash for a changed word, category, sentence or clue, and none for reordering', () => {
    const base = { language: 'de-AT', word: 'Schule', category: 'Klasse 1', exampleSentence: '', clue: CLUES.Schule };
    const hash = reviewRowHash(base);
    expect(hash).toBe(independentRowHash('de-AT', 'Schule', 'Klasse 1', '', CLUES.Schule));
    expect(reviewRowHash({ ...base, word: 'SchulE' })).not.toBe(hash);
    expect(reviewRowHash({ ...base, category: 'Klasse 2' })).not.toBe(hash);
    expect(reviewRowHash({ ...base, exampleSentence: 'Die Schule ist zu.' })).not.toBe(hash);
    expect(reviewRowHash({ ...base, clue: `${CLUES.Schule} ` })).not.toBe(hash);
    // An empty sentence and no sentence are the same card.
    expect(reviewRowHash({ ...base, exampleSentence: null })).toBe(hash);
    expect(reviewRowHash({ ...base, exampleSentence: undefined })).toBe(hash);
  });

  it('rejects a digest over anything but row hashes', () => {
    expect(() => reviewDigest(['not a hash'])).toThrow(TypeError);
    expect(() => reviewRowHash({ language: 'de-AT', word: 'Schule', category: 'Klasse 1', clue: null })).toThrow(TypeError);
    expect(sha256Hex('')).toBe(sha(''));
  });
});

describe('the review page', () => {
  it('is one self-contained static file without network access', () => {
    const { snapshot } = snapshotOf();
    const html = buildReviewHtml(snapshot);
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain('<script type="application/json" id="snapshot">');
    expect(html).not.toMatch(/<script[^>]*\ssrc=/u);
    expect(html).not.toMatch(/https?:\/\//u);
    expect(html).not.toContain('fetch(');
    expect(html).not.toContain('XMLHttpRequest');
    expect(html).toContain('localStorage');
    expect(html).toContain('window.lavish');
    expect(html).toContain(REVIEW_QUESTION);
    expect(html).toContain('prefers-color-scheme');
    expect(html).toContain(`var PAGE_SIZE = ${REVIEW_PAGE_SIZE};`);
    expect(html).toContain(`var NOTE_MAX = ${NOTE_MAX_CHARS};`);
    expect(REVIEW_PAGE_SIZE).toBe(50);
    expect(html).toContain('Nächste offene Zeile');
  });

  it('embeds the snapshot as textContent-readable JSON', () => {
    const { snapshot } = snapshotOf();
    const html = buildReviewHtml(snapshot);
    const { value } = embeddedSnapshot(html);
    expect(value).toEqual(snapshot);
  });

  it('escapes every "<" of the data, so no markup can come out of it', () => {
    const { snapshot } = snapshotOf({
      rows: [['Schule', 'Klasse <1>', ''], ['Straße', 'Klasse 1', '']],
      clues: { Schule: CLUES.Schule, Straße: CLUES.Straße },
    });
    expect(snapshot.rows[0].category).toBe('Klasse <1>');
    const html = buildReviewHtml(snapshot);
    const { text, value } = embeddedSnapshot(html);
    expect(text).not.toContain('<1>');
    expect(text).toContain('\\u003c1>');
    expect(html).not.toContain('Klasse <1>');
    expect(value).toEqual(snapshot);
  });

  it('renders no data through HTML: the row content is built with textContent', () => {
    const { snapshot } = snapshotOf();
    const html = buildReviewHtml(snapshot);
    expect(html).not.toContain('innerHTML');
    expect(html).not.toContain('document.write');
    expect(html).toContain('textContent');
  });

  it('refuses anything but a version 1 snapshot', () => {
    expect(() => buildReviewHtml({ version: 2, rows: [], digest: sha('[]'), warnings: [] })).toThrow(TypeError);
    expect(() => buildReviewHtml(null)).toThrow(TypeError);
  });
});

describe('the command with --out', () => {
  it('writes exactly snapshot.json and review.html into a new directory', () => {
    const dir = path.join(tmpRoot, 'out-new');
    const files = writeFixture(path.join(tmpRoot, 'out-new-src'));
    const result = run([files.bankFile, files.clueFile, '--out', dir]);
    expect(result.code).toBe(0);
    expect(fs.readdirSync(dir).sort()).toEqual(['review.html', 'snapshot.json']);
    const snapshot = JSON.parse(fs.readFileSync(path.join(dir, 'snapshot.json'), 'utf8'));
    expect(snapshot.version).toBe(REVIEW_VERSION);
    expect(snapshot.rows).toHaveLength(ROWS.length);
    expect(snapshot.digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(fs.readFileSync(path.join(dir, 'review.html'), 'utf8')).toBe(buildReviewHtml(snapshot));
    expect(result.text).toContain(`review digest ${snapshot.digest}`);
    expect(result.errors).toBe('');
  });

  it('accepts an existing empty directory and refuses a non-empty one without touching it', () => {
    const files = writeFixture(path.join(tmpRoot, 'out-empty-src'));
    const empty = path.join(tmpRoot, 'out-empty');
    fs.mkdirSync(empty);
    expect(run([files.bankFile, files.clueFile, '--out', empty]).code).toBe(0);

    const full = path.join(tmpRoot, 'out-full');
    fs.mkdirSync(full);
    fs.writeFileSync(path.join(full, 'keep.txt'), 'keep me');
    const refused = run([files.bankFile, files.clueFile, '--out', full]);
    expect(refused.code).toBe(1);
    expect(refused.errors).toContain('not empty');
    expect(fs.readdirSync(full)).toEqual(['keep.txt']);
  });

  it('refuses a path that exists as a file', () => {
    const files = writeFixture(path.join(tmpRoot, 'out-file-src'));
    const file = path.join(tmpRoot, 'out-file');
    fs.writeFileSync(file, 'x');
    const refused = run([files.bankFile, files.clueFile, '--out', file]);
    expect(refused.code).toBe(1);
    expect(refused.errors).toContain('not a directory');
    expect(fs.readFileSync(file, 'utf8')).toBe('x');
  });

  it('writes nothing when the bank or the sidecar is invalid', () => {
    const dir = path.join(tmpRoot, 'out-invalid');
    const badBank = path.join(tmpRoot, 'bad-bank');
    const badBankFiles = writeFixture(path.join(tmpRoot, 'bad-bank-src'), {
      csv: 'language,word,category\nde-AT,Schule,Klasse 1\n',
    });
    expect(run([badBankFiles.bankFile, badBankFiles.clueFile, '--out', badBank]).code).toBe(1);
    expect(fs.existsSync(badBank)).toBe(false);

    const badClues = writeFixture(path.join(tmpRoot, 'bad-clues-src'), {
      clues: { Schule: 'Das ist eine Schule.', Straße: CLUES.Straße, scharf: CLUES.scharf, arm: CLUES.arm, Arm: CLUES.Arm },
    });
    const refused = run([badClues.bankFile, badClues.clueFile, '--out', dir]);
    expect(refused.code).toBe(1);
    expect(refused.errors).toContain('target_leak');
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('reports a broken byte as invalid UTF-8 instead of guessing', () => {
    const src = writeFixture(path.join(tmpRoot, 'out-bytes-src'));
    const broken = path.join(tmpRoot, 'broken.csv');
    fs.writeFileSync(broken, Buffer.concat([Buffer.from(`${HEADER}de-AT,Sch`), Buffer.from([0xff]), Buffer.from(',,Klasse 1\n')]));
    const refused = run([broken, src.clueFile, '--out', path.join(tmpRoot, 'out-bytes')]);
    expect(refused.code).toBe(1);
    expect(refused.errors).toContain('invalid_utf8');
    expect(fs.existsSync(path.join(tmpRoot, 'out-bytes'))).toBe(false);
  });
});

describe('the command with --verify', () => {
  const valid = () => {
    const { snapshot, files } = snapshotOf();
    const exportFile = writeExport('valid', approvedExport(snapshot));
    return { snapshot, files, exportFile };
  };

  it('releases a complete export of the current digest', () => {
    const { snapshot, files, exportFile } = valid();
    const result = run([files.bankFile, files.clueFile, '--verify', exportFile]);
    expect(result.code).toBe(0);
    expect(result.log.join('\n')).toContain(`${snapshot.rows.length} approved, 0 flagged`);
    expect(result.log.join('\n')).toContain('every one of the');
    expect(result.errors).toBe('');
  });

  it('refuses a stale digest', () => {
    const { snapshot, files } = valid();
    const exportFile = writeExport('stale', { ...approvedExport(snapshot), digest: sha('other') });
    const result = run([files.bankFile, files.clueFile, '--verify', exportFile]);
    expect(result.code).toBe(1);
    expect(result.errors).toContain('stale_review');
  });

  it('refuses an incomplete approval', () => {
    const { snapshot, files } = valid();
    const exportFile = writeExport('partial', { ...approvedExport(snapshot), approved: snapshot.rows.slice(1).map((row) => row.rowHash) });
    const result = run([files.bankFile, files.clueFile, '--verify', exportFile]);
    expect(result.code).toBe(1);
    expect(result.errors).toContain('incomplete_review');
    expect(result.errors).toContain('"Schule"');
  });

  it('refuses an unknown and a duplicate row hash', () => {
    const { snapshot, files } = valid();
    const unknown = writeExport('unknown', { ...approvedExport(snapshot), approved: [sha('nope'), ...snapshot.rows.map((row) => row.rowHash)] });
    const unknownResult = run([files.bankFile, files.clueFile, '--verify', unknown]);
    expect(unknownResult.code).toBe(1);
    expect(unknownResult.errors).toContain('unknown_row');

    const duplicate = writeExport('duplicate', { ...approvedExport(snapshot), approved: [...snapshot.rows.map((row) => row.rowHash), snapshot.rows[0].rowHash] });
    const duplicateResult = run([files.bankFile, files.clueFile, '--verify', duplicate]);
    expect(duplicateResult.code).toBe(1);
    expect(duplicateResult.errors).toContain('duplicate_row');
    expect(duplicateResult.errors).toContain('"Schule"');
  });

  it('refuses a non-empty flagged list even when every row is approved', () => {
    const { snapshot, files } = valid();
    const exportFile = writeExport('flagged', {
      ...approvedExport(snapshot),
      flagged: [{
        rowHash: snapshot.rows[0].rowHash,
        language: 'de-AT',
        word: 'Schule',
        category: 'Klasse 1',
        clue: CLUES.Schule,
        note: 'Bitte noch einmal prüfen.',
      }],
    });
    const result = run([files.bankFile, files.clueFile, '--verify', exportFile]);
    expect(result.code).toBe(1);
    expect(result.errors).toContain('flagged_rows');
    expect(result.errors).toContain('"Schule"');
  });

  it('refuses a wrong schema, an unknown member and a too long note', () => {
    const { snapshot, files } = valid();
    const cases = {
      version: writeExport('schema-version', { ...approvedExport(snapshot), version: 2 }),
      extra: writeExport('schema-extra', { ...approvedExport(snapshot), reviewer: 'me' }),
      types: writeExport('schema-types', { ...approvedExport(snapshot), approved: snapshot.rows.map((row) => row.rowHash).concat(['nope']) }),
      note: writeExport('schema-note', {
        ...approvedExport(snapshot),
        flagged: [{
          rowHash: snapshot.rows[0].rowHash,
          language: 'de-AT',
          word: 'Schule',
          category: 'Klasse 1',
          clue: CLUES.Schule,
          note: 'x'.repeat(NOTE_MAX_CHARS + 1),
        }],
      }),
      notJson: writeExport('schema-json', '{ not json'),
      array: writeExport('schema-array', '[]'),
    };
    for (const [name, exportFile] of Object.entries(cases)) {
      const result = run([files.bankFile, files.clueFile, '--verify', exportFile]);
      expect(result.code, name).toBe(1);
      expect(result.errors, name).toContain('invalid_schema');
    }
  });

  it('rejects duplicate members throughout the JSON export', () => {
    const { snapshot } = valid();
    const base = approvedExport(snapshot);
    const flagged = {
      rowHash: snapshot.rows[0].rowHash,
      language: 'de-AT',
      word: 'Schule',
      category: 'Klasse 1',
      clue: CLUES.Schule,
      note: 'prüfen',
    };
    const cases = [
      `{"version":1,"digest":"${snapshot.digest}","approved":[],"approved":[],"flagged":[]}`,
      `{"version":1,"digest":"${sha('wrong')}","digest":"${snapshot.digest}","approved":[],"flagged":[]}`,
      `{"version":1,"digest":"${snapshot.digest}","approved":[],"flagged":[{"rowHash":"${flagged.rowHash}","language":"de-AT","word":"alt","word":"Schule","category":"Klasse 1","clue":"${CLUES.Schule}","note":"prüfen"}]}`,
      JSON.stringify(base),
    ];
    for (const [index, text] of cases.entries()) {
      const parsed = parseReviewExport(text);
      if (index === cases.length - 1) expect(parsed.ok).toBe(true);
      else expect(parsed).toMatchObject({ ok: false, value: null });
    }
  });

  it('reports the schema constants the export must carry', () => {
    const { snapshot } = valid();
    const parsed = parseReviewExport(JSON.stringify(approvedExport(snapshot)));
    expect(parsed.ok).toBe(true);
    expect(EXPORT_KEYS).toEqual(['version', 'digest', 'approved', 'flagged']);
    expect(FLAG_KEYS).toEqual(['rowHash', 'language', 'word', 'category', 'clue', 'note']);
    expect(parsed.violations).toEqual([]);
    expect(verifyReviewExport(snapshot, '{}').violations.map((entry) => entry.code)).toContain('invalid_schema');
  });
});

describe('the usage', () => {
  it('needs two files and exactly one of --out and --verify', () => {
    expect(parseArgs(['a.csv']).errors).toContain('expected two files: <bank.csv> <draft.jsonl>');
    expect(parseArgs(['a.csv', 'a.jsonl']).errors).toContain('give exactly one of --out <new-dir> and --verify <export.json>');
    expect(parseArgs(['a.csv', 'a.jsonl', '--out', 'x', '--verify', 'y']).errors)
      .toContain('give exactly one of --out <new-dir> and --verify <export.json>');
    expect(parseArgs(['a.csv', 'a.jsonl', '--out']).errors).toContain('option --out expects a path');
    expect(parseArgs(['a.csv', 'a.jsonl', '--out', 'x', '--out', 'y']).errors).toContain('option --out given more than once');
    expect(parseArgs(['a.csv', 'a.jsonl', 'b.jsonl', '--out', 'x']).errors).toContain('expected two files, got 3');
    expect(parseArgs(['a.csv', 'a.jsonl', '--bogus', 'x']).errors).toContain('unknown option --bogus');
    expect(parseArgs(['--help']).help).toBe(true);
  });

  it('exits 2 on a usage error and 0 for --help', () => {
    expect(run([]).code).toBe(2);
    expect(run(['--help'])).toMatchObject({ code: 0 });
    expect(run(['--help']).log.join('\n')).toContain('--verify <file>');
  });
});

describe('the operator files', () => {
  const bankFile = path.join(os.homedir(), 'anzo-banks', 'de-at-klasse1-6.csv');
  const clueFile = path.join(os.homedir(), 'anzo-banks', 'clues-de.draft.jsonl');
  const present = fs.existsSync(bankFile) && fs.existsSync(clueFile);

  it.skipIf(!present)('build a consistent snapshot a Lavish review can be started from', () => {
    const bank = parseSpellingBank(fs.readFileSync(bankFile, 'utf8'), ['de-AT']);
    expect(bank.ok).toBe(true);
    const clues = parseSpellingClues(fs.readFileSync(clueFile, 'utf8'), bank.rows);
    expect(clues.ok).toBe(true);
    const snapshot = buildSnapshot(bank.rows, clues.cluesByWord, clues.warningsByWord);
    expect(snapshot.rows).toHaveLength(bank.rows.length);
    for (const row of snapshot.rows) {
      expect(row.rowHash).toMatch(/^[0-9a-f]{64}$/u);
      expect(row.clue.length).toBeGreaterThan(0);
      expect(row).not.toHaveProperty('line');
    }
    expect(snapshot.digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(snapshot.warnings.some((entry) => entry.codes.includes('case_pair'))).toBe(true);
    const html = buildReviewHtml(snapshot);
    expect(embeddedSnapshot(html).value.digest).toBe(snapshot.digest);
  });
});

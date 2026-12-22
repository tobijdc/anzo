// The clue sidecar validator: the strict JSONL parse (BOM, CRLF, escapes, duplicate members, unpaired surrogates), the
// exact join to the bank, the display form of a clue, and the leak blocks and spelling tricks of plan §2.2. Every fixture
// is written here: the real operator files are only read by the last test, and only where they exist.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parseSpellingBank } from '../src/spelling/bank.js';
import {
  CLUE_LOCALE, CLUE_MAX_CODEPOINTS, CLUE_MIN_CODEPOINTS, clueTokenKey, decodeUtf8Strict, findClueLeak, foldClueSpaces,
  formatClueDiagnostic, leakReason, parseSpellingClues, scanClueRow, spellingHint,
} from '../src/spelling/clues.js';
import { main } from '../../scripts/spelling/clues-check.js';

const HEADER = 'language,word,example_sentence,category\n';
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'anzo-spelling-clues-'));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

/** Real bank rows from a CSV the same parser the import uses reads. */
function bankRows(words, { language = CLUE_LOCALE } = {}) {
  const csv = HEADER + words.map((word) => `${language},${word},,Nomen`).join('\n') + '\n';
  const parsed = parseSpellingBank(csv, ['de-AT', 'nl']);
  if (!parsed.ok) throw new Error(`fixture bank is invalid: ${JSON.stringify(parsed.errors)}`);
  return parsed.rows;
}

/** A sidecar as an author writes it: one JSON object per line, one trailing LF. */
const jsonl = (pairs, { eol = '\n', trailing = true } = {}) => pairs
  .map(([word, clue]) => (typeof clue === 'string' && clue.startsWith('{') ? clue : JSON.stringify({ word, clue })))
  .join(eol) + (trailing ? eol : '');

/** The validator run on a bank of these words and these [word, clue] pairs. */
const check = (pairs, words = pairs.map(([word]) => word)) => parseSpellingClues(jsonl(pairs), bankRows(words));

const codes = (result) => result.errors.map((error) => error.code);
const reasons = (result) => result.errors.map((error) => error.reason);
const firstError = (result) => result.errors[0];

/** The one leak a word/clue pair carries, as the reason it is reported with. */
function leakOf(word, clue) {
  const leak = findClueLeak(word, clue);
  return leak === null ? null : { kind: leak.kind, reason: leakReason(word, leak) };
}

describe('a valid sidecar', () => {
  it('parses, joins and returns the displayed form of every clue', () => {
    const result = check([
      ['Schule', 'Ein Haus, in dem Kinder lernen.'],
      ['Straße', 'Sie ist geteert und hat zwei Gehsteige.'],
    ]);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect([...result.cluesByWord]).toEqual([
      ['Schule', 'Ein Haus, in dem Kinder lernen.'],
      ['Straße', 'Sie ist geteert und hat zwei Gehsteige.'],
    ]);
  });

  it('accepts a BOM, CRLF, either member order and a missing final line terminator', () => {
    const text = '\uFEFF' + [
      '{"word": "Schule", "clue": "Ein Haus, in dem Kinder lernen."}',
      '{"clue": "Sie ist geteert und hat zwei Gehsteige.", "word": "Straße"}',
    ].join('\r\n');
    const result = parseSpellingClues(text, bankRows(['Schule', 'Straße']));
    expect(result.ok).toBe(true);
    expect(result.cluesByWord.get('Straße')).toBe('Sie ist geteert und hat zwei Gehsteige.');
  });

  it('trims ASCII spaces outside and collapses inner runs to the displayed form', () => {
    const result = check([['Schule', '   Ein   Haus,  in dem Kinder lernen.  ']]);
    expect(result.ok).toBe(true);
    expect(result.cluesByWord.get('Schule')).toBe('Ein Haus, in dem Kinder lernen.');
    expect(foldClueSpaces(' a  b ')).toBe('a b');
  });

  it('joins the trimmed NFC word, case-sensitively', () => {
    const rows = bankRows(['Bär', 'Arm', 'arm']);
    // a decomposed word in the sidecar is the same card after NFC
    const decomposed = jsonl([['Bär', 'Im Wald lebt er und frisst Beeren.']])
      .replace('Bär', 'Bär'.normalize('NFD'));
    expect(decomposed).not.toContain('Bär');
    const result = parseSpellingClues(decomposed, rows);
    expect([...result.cluesByWord.keys()]).toEqual(['Bär']);
    expect(result.errors.map((error) => error.reason)).toEqual(['no clue for "Arm"', 'no clue for "arm"']);

    // case is significant: "arm" and "Arm" are two cards of their own
    const mixed = check([['Arm', 'Zwischen Schulter und Hand.']], ['Arm', 'arm']);
    expect(mixed.ok).toBe(false);
    expect(mixed.errors).toEqual([{
      source: 'bank', line: 3, field: 'word', code: 'missing_clue', reason: 'no clue for "arm"',
    }]);
  });
});

describe('the strict JSONL shape', () => {
  it('reports a duplicate member before JSON.parse could keep the last value', () => {
    const line = '{"word": "Rad", "clue": "Ein Fahrzeug mit zwei Reifen.", "word": "Auto"}';
    const result = parseSpellingClues(`${line}\n`, bankRows(['Rad']));
    expect(result.ok).toBe(false);
    expect(firstError(result)).toEqual({
      source: 'clues', line: 1, field: 'word', code: 'invalid_row', reason: 'duplicate member "word"',
    });
    expect(result.cluesByWord.size).toBe(0);
  });

  it('rejects a foreign member, null, an array, a non-string value and __proto__', () => {
    const rows = bankRows(['Rad']);
    expect(scanClueRow('{"word": "Rad", "clue": "Ein Fahrzeug mit zwei Reifen.", "card_id": "x"}')).toMatchObject({
      ok: false, field: 'card_id', code: 'invalid_row',
    });
    expect(scanClueRow('{"word": "Rad", "clue": null}')).toMatchObject({ ok: false, field: 'clue', code: 'invalid_row' });
    expect(scanClueRow('[{"word": "Rad", "clue": "Ein Fahrzeug mit zwei Reifen."}]')).toMatchObject({
      ok: false, field: 'row', code: 'invalid_row',
    });
    expect(scanClueRow('{"word": "Rad", "clue": 42}')).toMatchObject({ ok: false, field: 'clue', code: 'invalid_row' });
    expect(scanClueRow('{"word": "Rad", "clue": "Ein Fahrzeug mit zwei Reifen.", "__proto__": {"x": 1}}')).toMatchObject({
      ok: false, field: '__proto__', code: 'invalid_row',
    });
    const foreign = parseSpellingClues('{"word": "Rad", "clue": "Ein Fahrzeug mit zwei Reifen.", "card_id": "x"}\n', rows);
    expect(foreign.errors[0].reason).toBe('unknown member "card_id"; a clue row has exactly "word" and "clue"');
  });

  it('rejects an unpaired surrogate instead of storing it', () => {
    const text = '{"word": "Rad", "clue": "Ein Fahrzeug \\ud800 mit zwei Reifen."}\n';
    const result = parseSpellingClues(text, bankRows(['Rad']));
    expect(firstError(result)).toMatchObject({ field: 'clue', code: 'invalid_row' });
    expect(firstError(result).reason).toContain('unpaired surrogate');
  });

  it('rejects a blank line, a bare CR and a non-object line', () => {
    const rows = bankRows(['Rad', 'Auto']);
    const blank = parseSpellingClues('{"word": "Rad", "clue": "Ein Fahrzeug mit zwei Reifen."}\n\n'
      + '{"word": "Auto", "clue": "Es fährt auf vier Rädern durch die Stadt."}\n', rows);
    expect(codes(blank)).toEqual(['invalid_row']);
    expect(firstError(blank).reason).toBe('blank lines are not allowed');

    const bareCr = parseSpellingClues('{"word": "Rad", "clue": "Ein Fahrzeug\r mit zwei Reifen."}\n', rows);
    expect(codes(bareCr)).toEqual(['invalid_row', 'missing_clue', 'missing_clue']);
    expect(firstError(bareCr).reason).toContain('lone carriage return');

    // A final CR without a following LF is a bare CR too, not a CRLF terminator; a real final CRLF is accepted.
    const finalCr = parseSpellingClues('{"word": "Rad", "clue": "Ein Fahrzeug mit zwei Reifen."}\r', bankRows(['Rad']));
    expect(codes(finalCr)).toEqual(['invalid_row', 'missing_clue']);
    expect(firstError(finalCr)).toMatchObject({
      source: 'clues', line: 1, field: 'row', code: 'invalid_row',
    });
    expect(firstError(finalCr).reason).toContain('lone carriage return');
    const finalCrlf = parseSpellingClues(
      '{"word": "Rad", "clue": "Ein Fahrzeug mit zwei Reifen."}\r\n',
      bankRows(['Rad']),
    );
    expect(finalCrlf.ok).toBe(true);
    expect(finalCrlf.cluesByWord.get('Rad')).toBe('Ein Fahrzeug mit zwei Reifen.');

    const notObject = parseSpellingClues('"nur ein String"\n', rows);
    expect(firstError(notObject)).toMatchObject({ field: 'row', code: 'invalid_row' });
  });

  it('reports a header-less or truncated row and keeps the readable word off the missing list', () => {
    const rows = bankRows(['Rad']);
    const truncated = parseSpellingClues('{"word": "Rad", "clue": "Ein Fahrzeug mit zwei Reifen."\n', rows);
    expect(codes(truncated)).toEqual(['invalid_row']);
    expect(truncated.errors[0].reason).toBe('expected "," or "}" after the member "clue"');
    expect(truncated.errors.some((error) => error.code === 'missing_clue')).toBe(false);
  });

  it('decodes bytes strictly: a broken sequence is an error, never U+FFFD', () => {
    expect(decodeUtf8Strict(Buffer.from('{"word": "Rad"}', 'utf8'))).toEqual({ ok: true, reason: null, text: '{"word": "Rad"}' });
    const keepBom = decodeUtf8Strict(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('x', 'utf8')]));
    expect(keepBom).toEqual({ ok: true, reason: null, text: '\uFEFFx' });
    const broken = decodeUtf8Strict(Buffer.from([0x7b, 0xff, 0x7d]));
    expect(broken.ok).toBe(false);
    expect(broken.text).toBeNull();
    const surrogate = decodeUtf8Strict(Buffer.from([0xed, 0xa0, 0x80])); // CESU-8 encoded U+D800
    expect(surrogate.ok).toBe(false);
  });
});

describe('the join to the bank', () => {
  it('names an unknown word, a duplicate word and a card without a clue', () => {
    const rows = bankRows(['Rad', 'Auto', 'Schule']);
    const result = parseSpellingClues(jsonl([
      ['Rad', 'Ein Fahrzeug mit zwei Reifen.'],
      ['Rad', 'Noch ein Fahrzeug mit zwei Reifen.'],
      ['Zug', 'Er fährt auf Schienen durch das Land.'],
    ]), rows);
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([
      {
        source: 'clues', line: 2, field: 'word', code: 'duplicate_word', reason: 'duplicate word "Rad" in the clue file (first seen on line 1)',
      },
      { source: 'clues', line: 3, field: 'word', code: 'unknown_word', reason: 'unknown word "Zug": the bank has no such card' },
      { source: 'bank', line: 3, field: 'word', code: 'missing_clue', reason: 'no clue for "Auto"' },
      { source: 'bank', line: 4, field: 'word', code: 'missing_clue', reason: 'no clue for "Schule"' },
    ]);
    expect([...result.cluesByWord.keys()]).toEqual(['Rad']);
  });

  it('does not count a present but invalid clue as missing', () => {
    const result = check([['Euro', 'Geldstück mit dem Zeichen €.']]);
    expect(codes(result)).toEqual(['invalid_chars']);
    expect(result.errors.some((error) => error.code === 'missing_clue')).toBe(false);
  });

  it('refuses a bank outside the one spelling locale, an unsupported word and an empty bank', () => {
    const mixed = parseSpellingClues(jsonl([['Rad', 'Ein Fahrzeug mit zwei Reifen.']]), bankRows(['Rad'], { language: 'nl' }));
    expect(firstError(mixed)).toMatchObject({ source: 'bank', field: 'language', code: 'unsupported_locale' });

    const unsupported = parseSpellingClues(jsonl([['3D', 'Ein Bild mit Tiefe.']]), bankRows(['3D']));
    expect(firstError(unsupported)).toMatchObject({ source: 'bank', field: 'word', code: 'unsupported_word' });

    const empty = parseSpellingClues('', []);
    expect(firstError(empty)).toMatchObject({ source: 'bank', code: 'invalid_row' });
    expect(empty.ok).toBe(false);
  });
});

describe('the display form of a clue', () => {
  it('blocks the euro sign, a digit, a tab, a line break and invisible characters', () => {
    expect(check([['Euro', 'Geldstück mit dem Zeichen €.']]).errors).toEqual([{
      source: 'clues', line: 1, field: 'clue', code: 'invalid_chars', reason: 'the euro sign "€"',
    }]);
    expect(check([['Euro', 'Es kostet 3 Euro und mehr.']]).errors[0]).toMatchObject({
      code: 'invalid_chars', reason: 'the digit "3"',
    });
    expect(check([['Euro', 'Es kostet 130 Euro und mehr.']]).errors).toHaveLength(1);
    expect(check([['Euro', 'Ein\tGeldstück aus Metall.']]).errors[0]).toMatchObject({ code: 'invalid_chars', reason: 'a tab' });
    expect(check([['Euro', 'Ein\nGeldstück aus Metall.']]).errors[0]).toMatchObject({ code: 'invalid_chars', reason: 'a line break' });
    expect(check([['Euro', 'Ein\u200bGeldstück aus Metall.']]).errors[0].reason).toContain('control or invisible');
    // a combining mark that has no precomposed form survives NFC and is not displayable
    expect(check([['Euro', 'Ein Geldstück aus Metallx\u0301.']]).errors[0].reason).toContain('combining mark');
    expect(check([['Euro', 'Ein <b>Geldstück</b> aus Metall.']]).errors[0].reason).toBe('HTML markup');
    expect(check([['Euro', 'Ein Geldstück\u00a0aus Metall.']]).errors[0].reason).toContain('space character');
    expect(check([['Euro', 'Ein Geldstück aus Metall.']]).ok).toBe(true);
  });

  it('holds exactly 8 to 160 code points', () => {
    expect(CLUE_MIN_CODEPOINTS).toBe(8);
    expect(CLUE_MAX_CODEPOINTS).toBe(160);
    const at = (length) => 'A'.repeat(length);
    expect(check([['Rad', at(7)]]).errors[0]).toMatchObject({
      code: 'invalid_length', reason: '7 code points; a clue has 8 to 160',
    });
    expect(check([['Rad', at(8)]]).ok).toBe(true);
    expect(check([['Rad', at(160)]]).ok).toBe(true);
    expect(check([['Rad', at(161)]]).errors[0]).toMatchObject({
      code: 'invalid_length', reason: '161 code points; a clue has 8 to 160',
    });
    // a surrogate pair counts once, so 160 code points of text still fit
    expect(check([['Rad', '😀'.repeat(160).replace(/😀/gu, 'A')]]).ok).toBe(true);
  });

  it('requires at least one letter', () => {
    expect(check([['Rad', '...?!..., ...!']]).errors[0]).toMatchObject({
      code: 'invalid_chars', reason: 'at least one letter is required',
    });
  });
});

describe('the leak blocks of plan §2.2', () => {
  const blocked = [
    // rule 4: the whole target as a unit, from four characters inside a unit, and a unit inside the target
    ['Schüler', 'Kind, das in die Schule geht.', 'target_leak', '"Schüler" matches "schul" in "Schule"'],
    ['Straße', 'Die Straßenbahn hält an der Haltestelle.', 'target_leak', '"Straße" appears inside "Straßenbahn"'],
    ['Straße', 'Viele Straßen führen durch die Stadt.', 'target_leak', '"Straße" appears inside "Straßen"'],
    ['Straßenbahn', 'Die Bahn fährt auf Schienen.', 'target_leak', '"Bahn" from the clue appears inside "Straßenbahn"'],
    ['T-Shirt', 'Ein Shirt für den Oberkörper.', 'target_leak', '"Shirt" from the clue appears inside "T-Shirt"'],
    ['T-Shirt', 'Das T Shirt liegt auf dem Bett.', 'target_leak', '"T-Shirt" is assembled from 2 consecutive words of the clue ("T Shirt")'],
    ['T-Shirt', 'Ich habe ein T-Shirt an.', 'target_leak', '"T-Shirt" appears in the clue as "T-Shirt"'],
    ['Straße', 'STRASSE ist groß geschrieben.', 'target_leak', '"Straße" appears in the clue as "STRASSE"'],
    ['Ei', 'Ein Kind läuft über die Wiese.', 'ok', null],
    // rule 5: the stem, and the short forms in both directions
    ['Fahrt', 'Eine Reise mit dem Auto oder Zug, wir wollen losfahren.', 'target_leak', '"Fahrt" matches "fahr" in "losfahren"'],
    ['Haus', 'Dort wohnen viele Häuser mit Gärten.', 'target_leak', '"Haus" appears inside "Häuser"'],
    ['scharf', 'So schmeckt eine Chili, schärfer als alles.', 'target_leak', '"scharf" appears inside "schärfer"'],
    ['Rad', 'Ein Fahrzeug mit zwei Reifen, gerade aus.', 'ok', null],
    ['Rad', 'Ein Fahrrad hat zwei Reifen und Pedale.', 'target_leak', '"Rad" and "Fahrrad" share the part "rad"'],
    ['Rad', 'Die Fahrräder stehen im Hof.', 'target_leak', '"Rad" and "Fahrräder" share the part "rad"'],
    ['Rad', 'Die Fahrrader stehen im Hof.', 'target_leak', '"Rad" and "Fahrrader" share the part "rad"'],
    ['Fahrräder', 'Ein Rad steht im Hof.', 'target_leak', '"Fahrräder" and "Rad" share the part "rad"'],
    ['Fahrrad', 'Zwei Räder, ein Lenker und Pedale.', 'ok', null],
    ['war', 'Gestern ... ich noch krank.', 'ok', null],
    ['war', 'Gestern war ich noch krank.', 'target_leak', '"war" appears in the clue as "war"'],
    ['waren', 'Gestern waren wir noch krank.', 'target_leak', '"waren" appears in the clue as "waren"'],
    ['fad', 'So schmeckt eine Suppe ohne Salz und Gewürze.', 'ok', null],
    ['fad', 'Die Suppe ist fade und langweilig.', 'target_leak', '"fad" is the short form of "fade"'],
    ['fad', 'Ein Pfad führt durch den Wald.', 'ok', null],
    ['Bär', 'Im Wald lebt eine Bärin mit Bären.', 'target_leak', '"Bär" is the short form of "Bären"'],
    // the "Ei" family: exactly eier/eiern/eies/eis and the two compounds, never "ein", "bei" or "Zeit"
    ['Ei', 'Fünf Eier liegen im Korb.', 'target_leak', '"Ei" and "Eier" are inflections of each other'],
    ['Ei', 'Zwei Eis und ein Löffel dazu.', 'target_leak', '"Ei" and "Eis" are inflections of each other'],
    ['Ei', 'Das Rührei ist schon fertig.', 'target_leak', '"Ei" and "Rührei" are inflections of each other'],
    ['Ei', 'Ein Hühnerei liegt im Korb.', 'target_leak', '"Ei" and "Hühnerei" are inflections of each other'],
    ['Ei', 'Ein Kind läuft los.', 'ok', null],
    ['Ei', 'Die Zeit vergeht schnell.', 'ok', null],
    ['Ei', 'Der Bei ist kein Wort.', 'ok', null],
  ];

  for (const [word, clue, expected, reason] of blocked) {
    it(`${expected === 'ok' ? 'accepts' : 'blocks'} "${word}" against "${clue}"`, () => {
      const leak = leakOf(word, clue);
      if (expected === 'ok') {
        expect(leak).toBeNull();
        return;
      }
      expect(leak).not.toBeNull();
      expect(leak.reason).toBe(reason);
    });
  }

  it('reports the leak as a target_leak error on the clue line', () => {
    const result = check([
      ['Schüler', 'Kind, das in die Schule geht.'],
      ['Rad', 'Ein Fahrzeug mit zwei Reifen.'],
    ]);
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([{
      source: 'clues',
      line: 1,
      field: 'clue',
      code: 'target_leak',
      reason: '"Schüler" matches "schul" in "Schule"',
    }]);
    expect([...result.cluesByWord.keys()]).toEqual(['Rad']);
  });

  it('blocks the consecutive-token spellings and "S-C-H" style single letters', () => {
    expect(leakOf('scharf', 'Scha rf ist kein Wort.')).toEqual({
      kind: 'joined', reason: '"scharf" is assembled from 2 consecutive words of the clue ("Scha rf")',
    });
    expect(leakOf('scharf', 'S C H A F ist kein Wort.')).toBeNull();
    expect(spellingHint('S C H A F ist kein Wort.')).toBe('the clue writes "S" and "C" as single letters');
    expect(spellingHint('Scha rf ist kein Wort.')).toBeNull();
    // three tokens joined: "F.a.d"
    expect(leakOf('fad', 'Der F.a.d liegt dort.')).toEqual({
      kind: 'joined', reason: '"fad" is assembled from 3 consecutive words of the clue ("F.a.d")',
    });
    expect(spellingHint('Der F.a.d liegt dort.')).toBe('the clue writes "F" and "a" as single letters');
    // four or more whole tokens joined are checked too, not only runs of two or three
    const split = 'Die Son nen blu me stehen auf der Wiese.';
    expect(leakOf('Sonnenblume', split)).toEqual({
      kind: 'joined', reason: '"Sonnenblume" is assembled from 4 consecutive words of the clue ("Son nen blu me")',
    });
    const result = check([['Sonnenblume', split]]);
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([{
      source: 'clues',
      line: 1,
      field: 'clue',
      code: 'target_leak',
      reason: '"Sonnenblume" is assembled from 4 consecutive words of the clue ("Son nen blu me")',
    }]);
  });

  it('runs the same tests with ä/ö/ü → a/o/u and with ä/ö/ü → ae/oe/ue', () => {
    expect(leakOf('Häuser', 'Das Haus steht am Waldrand.')).toMatchObject({ kind: 'stem' });
    expect(leakOf('schärfer', 'So schmeckt eine scharfe Chili.')).toMatchObject({ kind: 'stem' });
    expect(leakOf('Höhle', 'Die Hoehle im Berg ist tief.')).toEqual({
      kind: 'target', reason: '"Höhle" appears in the clue as "Hoehle"',
    });
    expect(leakOf('Höhle', 'Die Höhle im Berg ist tief.')).toEqual({
      kind: 'target', reason: '"Höhle" appears in the clue as "Höhle"',
    });
    // the length threshold uses the ß-folded length before the umlaut replacement: "Öl" is two letters, so the
    // four-character rule never looks inside a unit, even though its digraph fold has three
    expect(leakOf('Öl', 'Ein Oelfass steht im Hof.')).toBeNull();
    expect(leakOf('Öl', 'Ein Ölfass steht im Hof.')).toBeNull();
    // a whole token is still the word itself, at any length
    expect(leakOf('Öl', 'Das Öl ist teuer geworden.')).toEqual({
      kind: 'target', reason: '"Öl" appears in the clue as "Öl"',
    });
  });
});

describe('the spelling tricks', () => {
  const tricks = [
    'Buchstabiere das Wort bitte einmal.',
    'Die Schreibweise ist ungewöhnlich.',
    'Die Rechtschreibung hilft dir dabei.',
    'Die Großschreibung ist hier wichtig.',
    'Die Kleinschreibung wäre falsch.',
    'Klatsche die Silben mit.',
    'Das Wort beginnt mit einem S.',
    'Es endet mit einem E.',
    'Es reimt sich auf Pule.',
  ];
  for (const clue of tricks) {
    it(`blocks "${clue}"`, () => {
      const result = check([['Schule', clue]]);
      expect(result.ok).toBe(false);
      expect(codes(result)).toEqual(['spelling_hint']);
    });
  }

  it('does not block "Schreiben" on its own', () => {
    expect(spellingHint('Dort lernen Kinder lesen und schreiben.')).toBeNull();
    expect(check([['Schule', 'Dort lernen Kinder lesen und schreiben.']]).ok).toBe(true);
  });
});

describe('repeated texts', () => {
  it('blocks the same ordered token list behind different punctuation, naming the first line', () => {
    const result = check([
      ['aber', 'Leitet einen Gegensatz ein.'],
      ['Straße', 'Sie ist geteert und hat zwei Gehsteige.'],
      ['doch', 'Leitet einen Gegensatz ein!'],
    ]);
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([{
      source: 'clues', line: 3, field: 'clue', code: 'duplicate_clue', reason: '"doch" repeats line 1 ("aber")',
    }]);
    expect(clueTokenKey('Leitet einen Gegensatz ein.')).toBe(clueTokenKey('leitet  einen Gegensatz ein'));
  });

  it('does not call two different sentences a repetition', () => {
    expect(check([
      ['aber', 'Leitet einen Gegensatz ein.'],
      ['doch', 'Betont einen Satz besonders.'],
    ]).ok).toBe(true);
  });
});

describe('warnings never block', () => {
  it('warns about a three-letter word inside a longer one', () => {
    const result = check([['war', 'Heute ist es warm draußen.']]);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([{
      source: 'clues', line: 1, field: 'clue', code: 'partial_match', reason: '"war" is part of "warm"',
    }]);
  });

  it('warns about "Rad" inside "gerade" and "fad" inside "Pfad"', () => {
    expect(check([['Rad', 'Das ist gerade nicht da.']]).warnings[0]).toMatchObject({ code: 'partial_match' });
    expect(check([['fad', 'Ein Pfad führt durch den Wald.']]).warnings[0]).toMatchObject({ code: 'partial_match' });
  });

  it('warns about a case pair once, on the first bank line', () => {
    const result = parseSpellingClues(jsonl([
      ['Arm', 'Zwischen Schulter und Hand.'],
      ['arm', 'Ohne Geld und ohne Besitz.'],
    ]), bankRows(['Arm', 'arm']));
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([{
      source: 'bank', line: 2, field: 'word', code: 'case_pair', reason: '"Arm" and "arm" differ only in case',
    }]);
  });

  it('does not warn about a two-letter part inside a word', () => {
    const result = check([['Kind', 'Es spielt im Garten und lacht.']]);
    expect(result.ok).toBe(true);
    expect(result.warnings.filter((warning) => warning.code === 'notable_subword')).toEqual([]);
  });
});

describe('the diagnostic line', () => {
  it('reads as source, line, member, code and reason', () => {
    expect(formatClueDiagnostic({
      source: 'clues', line: 226, field: 'clue', code: 'target_leak', reason: '"Schüler" matches "schul" in "Schule"',
    })).toBe('clues line 226: clue: target_leak: "Schüler" matches "schul" in "Schule"');
    expect(formatClueDiagnostic({ source: 'review', line: null, field: 'file', code: 'stale_review', reason: 'alt' }))
      .toBe('review: stale_review: alt');
  });
});

describe('determinism', () => {
  const pairs = [
    ['Schüler', 'Kind, das in die Schule geht.'],
    ['Euro', 'Geldstück mit dem Zeichen €.'],
    ['Rad', 'Ein Fahrzeug mit zwei Reifen.'],
    ['Auto', 'Es fährt auf vier Rädern.'],
  ];
  const words = ['Schüler', 'Euro', 'Rad', 'Auto', 'Schule'];

  it('reports the same list twice, in file order', () => {
    const first = parseSpellingClues(jsonl(pairs), bankRows(words));
    const second = parseSpellingClues(jsonl(pairs), bankRows(words));
    expect(second).toEqual(first);
    expect(first.errors.map((error) => error.line)).toEqual([1, 2, 6]);
  });

  it('depends on the bank order only through the line numbers it names', () => {
    const straight = parseSpellingClues(jsonl(pairs), bankRows(words));
    const reversed = parseSpellingClues(jsonl(pairs), bankRows([...words].reverse()));
    const shape = (result) => result.errors.filter((error) => error.source === 'clues')
      .map(({ field, code, reason }) => ({ field, code, reason }));
    expect(shape(reversed)).toEqual(shape(straight));
    expect(reversed.warnings).toEqual(straight.warnings);
  });
});

describe('the offline command', () => {
  const write = (name, text) => {
    const file = path.join(tmpRoot, name);
    fs.writeFileSync(file, text);
    return file;
  };
  const run = (argv) => {
    const log = [];
    const error = [];
    const code = main(argv, { log: (line) => log.push(line), error: (line) => error.push(line) });
    return { code, log, error };
  };

  it('exits 0 for a valid sidecar and prints a summary and its warnings', () => {
    const bank = write('ok.csv', HEADER + 'de-AT,Rad,,Nomen\nde-AT,war,,Nomen\n');
    const clues = write('ok.jsonl', jsonl([
      ['Rad', 'Ein Fahrzeug mit zwei Reifen.'],
      ['war', 'Heute ist es warm draußen.'],
    ]));
    const { code, log } = run([bank, clues]);
    expect(code).toBe(0);
    expect(log).toContain(`${bank}: 2 card(s)`);
    expect(log).toContain(`${clues}: 2 usable clue(s)`);
    expect(log).toContain('0 error(s), 1 warning(s)');
    expect(log.some((line) => line.includes('clues line 2: clue: partial_match: "war" is part of "warm"'))).toBe(true);
  });

  it('exits 1 and prints one line per error', () => {
    const bank = write('bad.csv', HEADER + 'de-AT,Schüler,,Nomen\nde-AT,Straße,,Nomen\n');
    const clues = write('bad.jsonl', jsonl([['Schüler', 'Kind, das in die Schule geht.']]));
    const { code, log } = run([bank, clues]);
    expect(code).toBe(1);
    expect(log).toContain('clues line 1: clue: target_leak: "Schüler" matches "schul" in "Schule"');
    expect(log).toContain('bank line 3: word: missing_clue: no clue for "Straße"');
    expect(log).toContain('2 error(s), 0 warning(s)');
  });

  it('reports the CSV first and leaves the clue file alone', () => {
    const bank = write('header.csv', 'word,language\nRad,de-AT\n');
    const clues = write('unread.jsonl', 'kein JSON\n');
    const { code, error } = run([bank, clues]);
    expect(code).toBe(1);
    expect(error[0]).toContain('is invalid');
    expect(error[1]).toBe('  line 1: language: column 1 must be "language", found "word"; header must be exactly "language,word,example_sentence,category"');
    expect(error).toContain('The clue file was not checked.');
  });

  it('refuses a broken byte sequence and a missing file with exit 1', () => {
    const bank = write('utf8.csv', HEADER + 'de-AT,Rad,,Nomen\n');
    const broken = path.join(tmpRoot, 'broken.jsonl');
    fs.writeFileSync(broken, Buffer.from([0x7b, 0xff, 0x7d]));
    expect(run([bank, broken])).toMatchObject({ code: 1 });
    expect(run([bank, broken]).error[0]).toContain('invalid_utf8');
    const missing = run([bank, path.join(tmpRoot, 'fehlt.jsonl')]);
    expect(missing.code).toBe(1);
    expect(missing.error[0]).toContain(': unreadable: cannot be read:');
  });

  it('exits 2 on a usage error and prints the usage', () => {
    expect(run([])).toMatchObject({ code: 2 });
    expect(run(['eins.csv'])).toMatchObject({ code: 2 });
    expect(run(['a', 'b', 'c'])).toMatchObject({ code: 2 });
    const unknown = run(['--nope', 'a', 'b']);
    expect(unknown.code).toBe(2);
    expect(unknown.error[0]).toBe('unknown option --nope');
    expect(run(['--help'])).toMatchObject({ code: 0 });
  });
});

// The real operator files, wherever the operator keeps them: never a CI dependency, and read-only. States the shape of a
// real run (a strict parse, a complete join, deterministic diagnostics) without pinning the drafts' current content.
const operatorBank = path.join(os.homedir(), 'anzo-banks', 'de-at-klasse1-6.csv');
const operatorClues = path.join(os.homedir(), 'anzo-banks', 'clues-de.draft.jsonl');
const operatorFilesPresent = fs.existsSync(operatorBank) && fs.existsSync(operatorClues);

describe.skipIf(!operatorFilesPresent)('the operator draft', () => {
  const read = (file) => {
    const decoded = decodeUtf8Strict(fs.readFileSync(file));
    expect(decoded.ok).toBe(true);
    return decoded.text;
  };

  it('parses strictly, joins completely and reports deterministically', () => {
    const bank = parseSpellingBank(read(operatorBank), [CLUE_LOCALE]);
    expect(bank.ok).toBe(true);
    expect(bank.rows.length).toBeGreaterThan(1000);

    const first = parseSpellingClues(read(operatorClues), bank.rows);
    const second = parseSpellingClues(read(operatorClues), bank.rows);
    expect(second.errors).toEqual(first.errors);
    expect(second.warnings).toEqual(first.warnings);

    const known = new Set(['invalid_row', 'unsupported_locale', 'unsupported_word', 'unknown_word', 'duplicate_word',
      'missing_clue', 'invalid_chars', 'invalid_length', 'target_leak', 'spelling_hint', 'duplicate_clue']);
    for (const problem of first.errors) {
      expect(known.has(problem.code)).toBe(true);
      expect(problem.source === 'clues' || problem.source === 'bank').toBe(true);
      expect(Number.isInteger(problem.line)).toBe(true);
      expect(problem.reason.length).toBeGreaterThan(0);
    }
    // every usable clue belongs to a card and no error line carries one
    for (const word of first.cluesByWord.keys()) expect(bank.rows.some((row) => row.word === word)).toBe(true);
    if (first.ok) expect(first.cluesByWord.size).toBe(bank.rows.length);
  });
});

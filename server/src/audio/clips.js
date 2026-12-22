// Shared, pure audio-clip logic used by the render pipeline (scripts/render-audio) and the server.
// Audio is derived from text: a clip's file name is a hash of (voice, speaker, lengthScale, text — plus, when they apply, the
// override, the pronunciation lexicon's phoneme blocks and the carrier sentence), so changing the voice or speed produces
// different files and unchanged content re-renders nothing. The name is a public content key, not a secret: every input but
// the text is public, so anyone can hash candidate texts. A spelling bank's store therefore seals its clip names with an
// installation secret (server/src/audio/store.js).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const SPEEDS = ['normal', 'slow'];

/** Canonical form of text that is spoken: NFC, straight apostrophes, single spaces. Case and punctuation kept (they shape prosody). */
export function normalizeText(text) {
  return String(text ?? '')
    .normalize('NFC')
    .replace(/[‘’ʼ]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

const EDGE_PUNCT = /^[\s.,!?;:"«»()…¿¡-]+|[\s.,!?;:"«»()…¿¡-]+$/gu;

/** One displayed word → its tap-to-hear key: lower-case, edge punctuation removed, elisions kept ("J'ai" → "j'ai"). */
export function tokenKey(word) {
  return normalizeText(word).toLowerCase().replace(EDGE_PUNCT, '');
}

/** Spoken words of a text: space-separated pieces with a letter or digit (an apostrophe or hyphen keeps a word whole). */
export function spokenWords(text) {
  return normalizeText(text).split(' ').filter((w) => /[\p{L}\p{N}]/u.test(w));
}

/** What a clip says: 'word' (one word: "eight", "I've", "s'il"), 'short' (2–3 words) or 'sentence'. */
export function clipKind(text) {
  const n = spokenWords(text).length;
  return n <= 1 ? 'word' : n <= 3 ? 'short' : 'sentence';
}

/**
 * The pronunciation lexicon (content/pronunciations.json, compiled from content/src/<track>/pronunciations.yaml): per track
 * `words` (form → espeak phonemes, whole words anywhere), `alone` (only when the clip is that one word: English *a* as
 * /ə/), `beforeVowel` (only before a word that starts with a vowel letter) and `hiatus` (the same, said as before a short
 * break: the block ends in a comma, so the voice ends the vowel without linking it to the next one — English *sofa is*
 * without an intrusive r — and synth.py shortens that silence; a real mark after the word is used as it is),
 * `initial` (only as the first word of a clip of several words: French *Entre, …* said stressed at the start of a sentence
 * hissed between the nasal vowel and the t). Forms match without regard to case. Returns the text with each matching word replaced by a Piper phoneme block
 * `[[ … ]]` (piper-tts passes it to the voice unchanged), punctuation kept around it.
 */
export function applyLexicon(text, lex) {
  return lexiconParts(text, lex).said;
}

/** The phonemes of each `hiatus` word that got the comma (no real mark after it), in order: synth.py shortens their breaks. */
export function hiatusIn(text, lex) {
  return lexiconParts(text, lex).hiatus;
}

const VOWEL_START = /^[aeiouAEIOU]/;

function lexiconParts(text, lex) {
  const t = normalizeText(text);
  const hiatus = [];
  if (!lex) return { said: t, hiatus };
  const parts = t.split(' ');
  const words = spokenWords(t);
  const core = (w) => w.replace(EDGE_PUNCT, '');
  const out = parts.map((part, i) => {
    const c = core(part);
    if (!c) return part;
    const key = c.toLowerCase();
    let ph = lex.words?.[key];
    if (lex.alone?.[key] && words.length === 1) ph = lex.alone[key];
    if (lex.initial?.[key] && words.length > 1 && i === parts.findIndex((x) => core(x))) ph = lex.initial[key];
    const next = () => parts.slice(i + 1).map(core).find(Boolean);
    let brk = false;
    if (!ph && (lex.beforeVowel?.[key] || lex.hiatus?.[key]) && VOWEL_START.test(next() ?? '')) {
      ph = lex.beforeVowel?.[key] ?? lex.hiatus[key];
      brk = !lex.beforeVowel?.[key];
    }
    if (!ph) return part;
    const at = part.indexOf(c);
    // punctuation right after the word goes inside the block: Piper phonemizes the text after a block on its own, and
    // espeak drops a leading comma — "[[ ʌmbɹˈɛlə ]], it's" lost its pause and ran into "its"
    const rest = part.slice(at + c.length);
    const mark = rest.match(/^[,.;:!?]+/)?.[0] ?? '';
    if (brk && !mark) hiatus.push(ph);
    return `${part.slice(0, at)}[[ ${ph}${mark || (brk ? ',' : '')} ]]${rest.slice(mark.length)}`;
  });
  const said = out.join(' ');
  return { said: lex.colon === 'sentence' ? colonAsSentence(said) : said, hiatus };
}

/**
 * The lexicon's `colon: sentence`: the English and Dutch voices make almost no pause at a colon (measured on
 * 48 seeded renders each: median 0 ms of silence in English, 88 ms in Dutch), and a comma or semicolon does not help the Dutch
 * voice; a full stop does — when the next word starts with a capital (espeak ignores a full stop before a lower-case word):
 * median 182 ms (English), 200 ms (Dutch). So a colon followed by a word is said as ". " and that word capitalised, in what the
 * voice is given only (learners read the colon). Inside a lexicon block nothing changes (a colon there may be a length
 * mark). A clock time (10:30) has no space after its colon and is left alone. Part of `said`, so of
 * the clip's name.
 */
export function colonAsSentence(said) {
  const cap = (s) => s.replace(/^(["“«'(¿¡]*)(\p{Ll})/u, (m, open, ch) => `${open}${ch.toUpperCase()}`);
  // a phoneme block is left exactly as it is: a colon there may be part of its phonemes (a length mark)
  return said.split(/(\[\[[^\]]*\]\])/).map((part, i, parts) => {
    if (i % 2) return part;
    const next = part.replace(/\s*:\s+(\S+)/gu, (m, w) => `. ${cap(w)}`);
    // a colon right before a lexicon block ("Kies: [[ dʒˈɔp ]]"): the full stop alone (a block has no case)
    return i + 1 < parts.length ? next.replace(/\s*:\s+$/u, '. ') : next;
  }).join('');
}

/** content/pronunciations.json, or null. */
export function readPronunciations(contentDir) {
  const file = path.join(contentDir, 'pronunciations.json');
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8')).tracks ?? null;
}

/** Distinct word keys in a text. The fill-in blank "___" is not a word. */
export function tokenize(text) {
  return normalizeText(text)
    .split(' ')
    .filter((w) => !w.includes('___'))
    .map(tokenKey)
    .filter((k) => /\p{L}/u.test(k));
}

/** Synthesis settings an override may change (content/audio-overrides.json); anything else there is documentation. */
// take: a new render of the same settings (Piper samples noise, so a second take can be clean where the first babbled);
// it only changes the file name.
// carrier: another carrier sentence for this clip (audio:fix: a longer pause, another carrier word).
// end: "cut" — a carrier clip cut 40 ms after its last phoneme (a breath after a final vowel: "plu" → "pluf").
// hiatus: with `say` — the phonemes of the say text's blocks that end in a hiatus comma (synth.py's 160/240 ms break), in place
// of the lexicon's (one clip said with another hiatus spelling: "Grandma on Sunday" slow).
export const OVERRIDE_FIELDS = ['say', 'carrier', 'lengthFactor', 'noiseScale', 'noiseW', 'trim', 'take', 'end', 'hiatus'];

/** The synthesis part of an override, keys sorted (stable in the hash), or null when it changes nothing. */
export function synthOverride(entry) {
  if (!entry) return null;
  const out = {};
  for (const k of OVERRIDE_FIELDS) if (entry[k] !== undefined) out[k] = entry[k];
  return Object.keys(out).length ? out : null;
}

/**
 * Content-addressed file name, relative to the audio dir: "<track>/<sha1[0:16]>.mp3". A voice's own noise settings
 * (`noiseScale`/`noiseW` in content/voices.json) and a per-clip synthesis override are part of the key (so changing them
 * renders anew); a voice without noise settings and a clip without an override keep the name they always had. This is a
 * dedupe and cache key for content the learner may hear or read anyway, not an opaque URL: the text and every other input can
 * be guessed, so a spelling bank's hidden answers are named with a secret instead (server/src/audio/store.js).
 */
export function clipFile(track, { voice, speaker, lengthScale, noiseScale, noiseW }, text, override = null, { said = null, carrier = null } = {}) {
  const o = synthOverride(override);
  const t = normalizeText(text);
  // a voice that names no noise keeps the key it always had; otherwise both values are part of it, in a fixed order
  const noise = noiseScale === undefined && noiseW === undefined ? '' : `|noise:${noiseScale ?? ''},${noiseW ?? ''}`;
  const key = `${voice}|${speaker ?? ''}|${lengthScale}${noise}|${t}${o ? `|override:${JSON.stringify(o)}` : ''}`
    + `${said && said !== t ? `|said:${said}` : ''}${carrier ? `|carrier:${carrier}` : ''}`;
  return `${track}/${crypto.createHash('sha1').update(key).digest('hex').slice(0, 16)}.mp3`;
}

/** content/audio-overrides.json, or null when there is none. A malformed file throws (it would silently rename clips). */
export function readAudioOverrides(contentDir) {
  const file = path.join(contentDir, 'audio-overrides.json');
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * The override of one clip: content/audio-overrides.json `clips[track][text]` — either one entry for both speeds, or
 * `{ normal: {…}, slow: {…} }` with an entry per speed. Returns the entry or null.
 */
/** The speeds an override entry may name one by one ({ normal: {…}, 'dialogue-normal': {…} }); otherwise it is for all. */
export const OVERRIDE_SPEEDS = ['normal', 'slow', 'dialogue-normal', 'dialogue-slow'];
export const perSpeedEntry = (entry) => Boolean(entry) && OVERRIDE_SPEEDS.some((k) => k in entry);

/**
 * A pinned clip (`pins[track][text][speed] = { file, why }` in content/audio-overrides.json): listeners preferred the clip
 * as it is to a new rendering (Audio lab: *Worse*), so it keeps its file — no lexicon, no carrier, never rendered again.
 */
export function pinFor(overrides, track, speed, text) {
  return overrides?.pins?.[track]?.[normalizeText(text)]?.[speed] ?? null;
}

/** The carrier sentence of a clip ({ text, kinds } in content/voices.json per track; the main voice only), or null. */
export function carrierFor(voices, track, speed, text, override = null) {
  if (speed !== 'normal' && speed !== 'slow') return null;
  const c = voices?.[track]?.carrier;
  if (!c?.text || !(c.kinds ?? ['word', 'short']).includes(clipKind(text))) return null;
  return override?.carrier ?? c.text;
}

export function overrideFor(overrides, track, speed, text) {
  const entry = overrides?.clips?.[track]?.[normalizeText(text)];
  if (!entry) return null;
  // An entry with only a dialogue speed is per speed too (it was read as one entry for every speed)
  const e = perSpeedEntry(entry) ? entry[speed] : entry;
  return e && synthOverride(e) ? e : null;
}

export function lengthScaleFor(voiceConfig, speed) {
  return speed === 'slow' || speed === 'dialogue-slow' ? voiceConfig.slowLengthScale : voiceConfig.lengthScale;
}

/** The voice of a clip: the track's main voice, or its dialogue voice (speeds dialogue-normal / dialogue-slow). */
export function voiceFor(voices, track, speed) {
  const cfg = voices[track];
  if (!cfg) throw new Error(`content/voices.json has no voice for track "${track}"`);
  if (!speed.startsWith('dialogue-')) return cfg;
  if (!cfg.dialogue) throw new Error(`content/voices.json: track "${track}" has a dialogue but no dialogue voice ("dialogue": { voice, … })`);
  return cfg.dialogue;
}

/**
 * Which side of a multiple_choice exercise is in the target language: target text is a plain string,
 * native text a localized object ({ nl: … }). The validator guarantees question and options are opposite.
 */
export function mcQuestionIsTarget(exercise) {
  return typeof exercise.question === 'string';
}

/**
 * Everything in a pack the child can see or hear in the target language.
 * Returns { phrases: Set (vocabulary + sentence targets: normal + slow clips), words: Set (tokens: normal clip) }.
 */
export function collectPackTexts(pack) {
  const phrases = new Set();
  const dialoguePhrases = new Set(); // turns of speaker B: the course's dialogue voice (voices.json `dialogue`)
  const visible = [];
  const byId = new Map();
  for (const unit of pack.units) {
    for (const v of unit.vocabulary) {
      phrases.add(normalizeText(v.target));
      byId.set(v.id, v);
      visible.push(v.target);
    }
    for (const s of unit.sentences || []) {
      phrases.add(normalizeText(s.target));
      byId.set(s.id, s);
      visible.push(s.target);
    }
    // texts: one clip per sentence or turn (normal + slow); the player plays them in sequence
    for (const t of unit.texts || []) {
      const segs = t.kind === 'dialogue' ? t.turns ?? [] : (t.paragraphs ?? []).flat();
      for (const x of segs) {
        (x.speaker === 'B' ? dialoguePhrases : phrases).add(normalizeText(x.target));
        visible.push(x.target);
      }
      for (const q of [...(t.questions || []), ...(t.listeningQuestions || [])]) visible.push(q.question ?? '', q.statement ?? '', ...(q.options || []));
    }
  }
  for (const unit of pack.units) {
    for (const lesson of unit.lessons) {
      for (const ex of lesson.exercises) {
        switch (ex.type) {
          case 'multiple_choice':
            if (mcQuestionIsTarget(ex)) visible.push(ex.question);
            else visible.push(...ex.options.map((o) => o.text));
            break;
          case 'match_pairs':
            visible.push(...ex.pairs.map((p) => p.left));
            break;
          case 'build_sentence':
            visible.push(...ex.tokens, ...(ex.distractors || []));
            break;
          case 'fill_blank':
            visible.push(ex.sentence, ...(ex.options || []));
            break;
          case 'listen_choose':
            if (ex.answerSide === 'target') visible.push(...ex.options.map((o) => o.text));
            break;
          case 'cloze':
            visible.push(...(ex.options || []));
            break;
          default:
            break;
        }
      }
    }
  }
  const words = new Set(visible.flatMap(tokenize));
  return { phrases, dialoguePhrases, words, byId };
}

/**
 * Clip list for already-loaded packs, plus each voice's `sample` sentence (normal speed; played on Admin → Voices).
 * Deduplicated by file (a word that is also a vocabulary target shares its normal clip).
 */
/**
 * Packs as clipsForPacks takes them, from validated { pack, track } entries (validateContent): each with its course's target
 * language (a variant course — fr-en, French for English speakers — plays the clips of its target, fr).
 */
export const clipPacks = (entries) => entries.map(({ pack, track }) => ({ ...pack, target: track.target ?? track.id }));

/**
 * The Map and `add()` body the pack and spelling-card collectors share. A clip is stored once per content-addressed
 * file, because a file is rendered once; every (track, speed, text) lookup that names it is kept on the clip's
 * `lookups`, so a text whose normal and slow takes come out as one file keeps both lookups in the manifest. The
 * separate `lookups` map is the whole set (deduplicated by lookup key, not by file): what a bank's coverage is proved
 * from, independent of physical rendering.
 */
function clipCollector(voices, overrides, lexicon) {
  const clips = new Map();
  const lookups = new Map();
  const add = (track, speed, text, meta = {}) => {
    const cfg = voiceFor(voices, track, speed);
    const lengthScale = lengthScaleFor(cfg, speed);
    const override = overrideFor(overrides, track, speed, text);
    const t = normalizeText(text);
    const pinned = pinFor(overrides, track, speed, t);
    // a pinned clip keeps exactly what it was rendered from; every other clip gets the lexicon and, when short, the carrier
    const said = pinned ? t : applyLexicon(t, lexicon?.[track]);
    // breaks synth.py shortens (part of `said`, so of the name; an override's own `hiatus` goes with its `say`)
    const hiatus = pinned ? [] : override?.hiatus ?? hiatusIn(t, lexicon?.[track]);
    const carrier = pinned ? null : carrierFor(voices, track, speed, t, override);
    // the voice's noise settings, an override's own values first; a pin keeps what it was rendered from (never rendered again)
    const noiseScale = pinned ? undefined : override?.noiseScale ?? cfg.noiseScale;
    const noiseW = pinned ? undefined : override?.noiseW ?? cfg.noiseW;
    // a pin names its file: the clip as listeners heard it, whatever settings made it (never rendered again)
    const file = pinned ? pinned.file
      : clipFile(track, { voice: cfg.voice, speaker: cfg.speaker, lengthScale, noiseScale: cfg.noiseScale, noiseW: cfg.noiseW }, t, override, { said, carrier });
    const lookup = { track, speed, text: t };
    if (!clips.has(file)) {
      clips.set(file, {
        file, track, speed, text: t, voice: cfg.voice, speaker: cfg.speaker ?? null, lengthScale, kind: clipKind(t), lookups: [lookup],
        ...(said !== t ? { said } : {}),
        ...(hiatus.length ? { hiatus } : {}),
        ...(carrier ? { carrier } : {}),
        ...(noiseScale !== undefined ? { noiseScale } : {}),
        ...(noiseW !== undefined ? { noiseW } : {}),
        ...(pinned ? { pinned: true } : {}),
        ...(override ? { override: synthOverride(override) } : {}),
      });
    } else {
      const clip = clips.get(file);
      if (!clip.lookups.some((l) => l.track === track && l.speed === speed && l.text === t)) clip.lookups.push(lookup);
    }
    const id = `${track}\u0000${speed}\u0000${t}`;
    if (!lookups.has(id)) lookups.set(id, { ...lookup, file, ...meta });
  };
  return { clips, lookups, add };
}

const clipList = (clips) => [...clips.values()].sort((a, b) => a.file.localeCompare(b.file));

/** The audio track of a spelling card's locale tag: its two-letter primary language subtag (de-AT → de). */
export function spellingTrack(language) {
  const track = String(language ?? '').split('-')[0].toLowerCase();
  if (!/^[a-z]{2}$/.test(track)) throw new Error(`spelling card language "${language}" has no two-letter audio track`);
  return track;
}

export function clipsForPacks(packs, voices, overrides = null, lexicon = null) {
  const { clips, add } = clipCollector(voices, overrides, lexicon);
  for (const pack of packs) {
    const { phrases, words, dialoguePhrases } = collectPackTexts(pack);
    const lang = pack.target ?? pack.track; // the clips of the course's target language (clipPacks)
    for (const p of phrases) {
      add(lang, 'normal', p);
      add(lang, 'slow', p);
    }
    for (const w of words) add(lang, 'normal', w);
    for (const p of dialoguePhrases) {
      add(lang, 'dialogue-normal', p);
      add(lang, 'dialogue-slow', p);
    }
  }
  for (const [track, cfg] of Object.entries(voices)) {
    if (cfg.sample) add(track, 'normal', cfg.sample);
    if (cfg.dialogue?.sample) add(track, 'dialogue-normal', cfg.dialogue.sample); // Admin → Voices plays it
  }
  return clipList(clips);
}

/** Add every spelling-card lookup (word and optional example sentence, normal and slow) to a collector. */
function addCardClips(add, cards) {
  for (const card of cards) {
    const track = spellingTrack(card.language);
    const texts = [[card.word, 'word']];
    if (normalizeText(card.example_sentence)) texts.push([card.example_sentence, 'example']);
    for (const [text, kind] of texts) {
      for (const speed of SPEEDS) add(track, speed, text, { card_id: card.card_id, word: card.word, kind });
    }
  }
}

/**
 * Clip list for spelling cards (content/spelling/*.csv rows: { language, word, example_sentence }). A card's word gets a
 * normal and a slow clip — short clips are said inside the carrier sentence and cut out, exactly as pack words are — and
 * an optional example sentence is another text in the same track/speed map (normal and slow). The bank's locale tag names
 * the language; its audio lives under the two-letter track the server serves (de-AT → de). Deduplicated by file; each
 * clip keeps every lookup that names it.
 */
export function clipsForCards(cards, voices, overrides = null, lexicon = null) {
  const { clips, add } = clipCollector(voices, overrides, lexicon);
  addCardClips(add, cards);
  return clipList(clips);
}

/**
 * Every lookup a spelling bank must resolve: each card's word and, when present, its example sentence, each at normal
 * and slow speed, with the file it names (plus the card's word and whether this is the word or its example). Built from
 * the cards, never from clipsForCards' deduplicated physical list, so two lookups that share one file keep both keys.
 */
export function spellingLookups(cards, voices, overrides = null, lexicon = null) {
  const { lookups, add } = clipCollector(voices, overrides, lexicon);
  addCardClips(add, cards);
  return [...lookups.values()];
}

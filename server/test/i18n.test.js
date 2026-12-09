// Every UI string exists in every locale (client/src/i18n/*.json), is non-empty and has the same {placeholders}.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEFAULT_INSTRUCTION_KEYS, localesMissing, readLocales } from '../src/content/instructions.js';
import { getLang, loc, setLang } from '../../client/src/i18n/index.js';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../client/src/i18n');
const locales = readLocales(dir);

function flatten(node, prefix = '', out = {}) {
  for (const [k, v] of Object.entries(node)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object') flatten(v, key, out);
    else out[key] = v;
  }
  return out;
}
const flat = Object.fromEntries(Object.entries(locales).map(([lang, cat]) => [lang, flatten(cat)]));
const placeholders = (s) => [...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('locale files', () => {
  it('Dutch, English and German exist', () => {
    expect(Object.keys(locales).sort()).toEqual(['de', 'en', 'nl']);
  });

  it('have exactly the same keys', () => {
    const keys = Object.values(flat).map((f) => Object.keys(f).sort());
    for (const k of keys) expect(k).toEqual(keys[0]);
    expect(keys[0].length).toBeGreaterThan(150);
  });

  it('have no empty values and only strings as leaves', () => {
    for (const [lang, f] of Object.entries(flat)) {
      for (const [key, value] of Object.entries(f)) {
        expect(typeof value, `${lang}:${key}`).toBe('string');
        expect(value.trim(), `${lang}:${key}`).not.toBe('');
      }
    }
  });

  it('use the same {placeholders} for each key', () => {
    for (const lang of Object.keys(flat).filter((l) => l !== 'nl')) {
      for (const key of Object.keys(flat.nl)) expect(placeholders(flat[lang][key]), `${lang}:${key}`).toEqual(placeholders(flat.nl[key]));
    }
  });

  it('contain every default exercise instruction', () => {
    for (const key of DEFAULT_INSTRUCTION_KEYS) expect(localesMissing(locales, key), key).toEqual([]);
  });

  it('name the reset confirmation word per language', () => {
    expect(flat.nl['settings.resetWord']).toBe('WISSEN');
    expect(flat.en['settings.resetWord']).toBe('RESET');
    expect(flat.de['settings.resetWord']).toBe('LÖSCHEN');
  });
});

describe('language names (Admin → Levels never shows a raw key such as "languages.nl")', () => {
  const manifest = JSON.parse(fs.readFileSync(path.resolve(dir, '../../../content/packs/manifest.json'), 'utf8'));
  const voices = JSON.parse(fs.readFileSync(path.resolve(dir, '../../../content/voices.json'), 'utf8'));
  it('every manifest track has languages.<track> and its native language nativeLanguages.<native> in every locale', () => {
    for (const [lang, f] of Object.entries(flat)) {
      for (const track of manifest.tracks) {
        expect(f[`languages.${track.id}`], `${lang}: languages.${track.id}`).toBeTruthy();
        expect(f[`nativeLanguages.${track.native}`], `${lang}: nativeLanguages.${track.native}`).toBeTruthy();
      }
    }
  });

  it('every manifest track and pack has a label in every interface language', () => {
    for (const track of manifest.tracks) {
      for (const lang of Object.keys(flat)) {
        expect(track.name?.[lang]?.trim(), `track ${track.id}: name.${lang}`).toBeTruthy();
        for (const pack of track.packs) expect(pack.title?.[lang]?.trim(), `pack ${pack.id}: title.${lang}`).toBeTruthy();
      }
    }
  });

  it('every voice track has languages.<track> in every locale', () => {
    for (const [lang, f] of Object.entries(flat)) {
      for (const track of Object.keys(voices)) expect(f[`languages.${track}`], `${lang}: languages.${track}`).toBeTruthy();
    }
  });
});

describe('loc(): manifest labels follow the interface language', () => {
  it('resolves de, then en, then nl, and passes authored strings through', () => {
    const before = getLang();
    try {
      setLang('de');
      expect(loc({ nl: 'Nederlands', en: 'Dutch', de: 'Niederländisch' })).toBe('Niederländisch');
      expect(loc({ nl: 'Starters', en: 'Starters' })).toBe('Starters'); // no de: English before Dutch
      expect(loc({ nl: 'Starters' })).toBe('Starters');
      setLang('nl');
      expect(loc({ en: 'Starters' })).toBe('Starters'); // no nl: English before the empty string
      expect(loc({})).toBe('');
      expect(loc(undefined)).toBe('');
      expect(loc('B2 Werk')).toBe('B2 Werk'); // authored, already selected course text
    } finally {
      setLang(before);
    }
  });
});

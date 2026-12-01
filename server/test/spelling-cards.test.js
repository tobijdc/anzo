import { describe, expect, it } from 'vitest';
import { spellingCardId } from '../src/spelling/cards.js';

const bank = [
  { locale: 'de-AT', word: 'Apfel', category: 'Nomen', example_sentence: 'Der Apfel ist rot.' },
  { locale: 'de-AT', word: 'Straße', category: 'Nomen', example_sentence: 'Die Straße ist lang.' },
  { locale: 'de-AT', word: 'grüßen', category: 'Verb', example_sentence: 'Wir grüßen die Nachbarn.' },
  { locale: 'fr-FR', word: 'café', category: 'Nomen', example_sentence: 'Le café est chaud.' },
];

const ids = (rows) => rows.map(spellingCardId);

describe('stable spelling card ids', () => {
  it('pins the lowercase 16-hex-digit id of a fixture row', () => {
    expect(spellingCardId({ locale: 'de-AT', word: 'Apfel' })).toBe('d8b6bb1a672170ab');
    expect(spellingCardId({ locale: 'de-AT', word: 'Apfel' })).toMatch(/^[0-9a-f]{16}$/);
  });

  it('reordering the bank leaves every id unchanged', () => {
    expect(ids([...bank].reverse())).toEqual(ids(bank).reverse());
  });

  it('changing a category or example sentence leaves the id unchanged', () => {
    const edited = bank.map((row, i) => (i === 0
      ? { ...row, category: 'Dinge', example_sentence: 'Ein anderer Beispielsatz.' }
      : row));
    expect(ids(edited)).toEqual(ids(bank));
  });

  it('correcting the spelling of a word makes a new card', () => {
    const corrected = bank.map((row) => (row.word === 'Straße' ? { ...row, word: 'Strasse' } : row));
    expect(ids(corrected)).not.toEqual(ids(bank));
    expect(ids(corrected)[1]).not.toBe(ids(bank)[1]);
  });

  it('a decomposed (NFD) word has the same id as its NFC form', () => {
    expect(spellingCardId({ locale: 'de-AT', word: 'Cafe\u0301' }))
      .toBe(spellingCardId({ locale: 'de-AT', word: 'Café' }));
    expect(spellingCardId({ locale: 'de-AT', word: 'Cafe\u0301' })).toBe('08c386bdcd8c4465');
  });
});

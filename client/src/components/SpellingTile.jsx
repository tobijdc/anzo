import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { getSpellingSummary } from '../api/spelling.js';
import { unlock } from '../audio/player.js';
import { t } from '../i18n/index.js';
import { IconHeadphones } from '../icons/index.jsx';

/**
 * The effective word count of this account: the own package choice after all three filters (`practice`), else the admin
 * scope's effective count, else the whole bank. Always `??`, never `||`: an explicit 0 stays 0 and null (a defective
 * catalog with an own choice) is never read as "no restriction".
 */
export function spellingEffectiveWords(summary) {
  if (summary.practice) return summary.practice.words;
  return summary.scope?.words ?? summary.bank?.words;
}

/**
 * Home's way into spelling: what is waiting (words to learn or review), an unfinished round, or why nothing can start.
 * Spelling needs no course, so this tile belongs to every signed-in learner's Home, with or without one.
 */
export function spellingStateLine(summary) {
  if (summary.openRun) return t('spelling.tileResume');
  if (summary.reason === 'no_bank') return t('spelling.tileNoBank');
  // A defective package catalog with an own choice: no invented numbers, a readable unavailable line instead.
  if (summary.practice?.unavailable || summary.reason === 'packs_unavailable') return t('spelling.reason.packs_unavailable');
  // A configured selection that matches no live word is a state of its own: no fallback to the whole bank. An explicit
  // count of 0 counts as empty too; `??` keeps zero distinct from "no block" (never `||`).
  const words = spellingEffectiveWords(summary);
  if (summary.reason === 'no_scope_words' || words === 0) return t('spelling.reason.no_scope_words');
  if (summary.reason === 'nothing_due') return t('spelling.tileCaughtUp');
  if (summary.reason === 'no_cards') return t('spelling.tileNoCards');
  const waiting = (summary.due ?? 0) + (summary.fresh ?? 0);
  if (waiting === 1) return t('spelling.tileWordsOne');
  if (waiting > 1) return t('spelling.tileWords', { n: waiting });
  return t('spelling.tileCaughtUp');
}

/**
 * The own package choice as one count-only line (never titles, labels or words): "{n} classes · {words} words in your
 * choice". Only when an own choice is stored (`practice`), no round is open and the catalog answered; a defective
 * catalog is named by the state line instead of a number.
 */
export function spellingPracticeLines(summary) {
  if (!summary.practice || summary.openRun || summary.practice.unavailable) return [];
  const { packCount, words } = summary.practice;
  if (typeof words !== 'number' || typeof packCount !== 'number') return [];
  const classes = t(packCount === 1 ? 'spelling.packs.previewClassesOne' : 'spelling.packs.previewClasses', { n: packCount });
  const wordPart = t(words === 1 ? 'spelling.practice.wordsOne' : 'spelling.practice.words', { n: words });
  return [`${classes} · ${wordPart}`];
}

/**
 * The configured dimensions of a restricted account, as counts (never labels or words, which can be target words): one line
 * per set dimension, under the state. Empty for an unrestricted account and while a round is open. The focus count is the
 * stored list length, so it can name words that are archived or outside the selected classes; it promises nothing.
 */
export function spellingScopeLines(summary) {
  if (!summary.scope || summary.openRun) return [];
  const lines = [];
  if (summary.scope.categoryCount !== null && summary.scope.categoryCount !== undefined) {
    const n = summary.scope.categoryCount;
    lines.push(t(n === 1 ? 'spelling.scopeClassesOne' : 'spelling.scopeClasses', { n }));
  }
  if (summary.scope.focusCount !== null && summary.scope.focusCount !== undefined) {
    const n = summary.scope.focusCount;
    lines.push(t(n === 1 ? 'spelling.scopeFocusOne' : 'spelling.scopeFocus', { n }));
  }
  return lines;
}

/**
 * The tile, with its own summary request — caught, so a spelling problem can never break Home. Without an answer it
 * stays away: a tile that leads to a broken screen helps nobody.
 */
export default function SpellingTile() {
  const [summary, setSummary] = useState(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    getSpellingSummary()
      .then((s) => { if (alive) setSummary(s); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, []);

  if (failed) return null;
  const state = summary ? (summary.openRun ? 'open' : summary.reason ?? 'ready') : 'loading';
  // The own choice replaces the admin scope lines with the effective selection; never both, and no numbers for an
  // unavailable catalog or an open round.
  const practiceLines = summary ? spellingPracticeLines(summary) : [];
  const scopeLines = summary && practiceLines.length === 0 ? spellingScopeLines(summary) : [];
  const effectiveWords = summary ? spellingEffectiveWords(summary) : null;
  return (
    <Link to="/spelling" className="card spelling-tile" data-testid="spelling-tile" data-state={state}
      data-waiting={summary ? (summary.due ?? 0) + (summary.fresh ?? 0) : undefined}
      data-words={summary && typeof effectiveWords === 'number' ? effectiveWords : undefined}
      onClick={() => unlock()}>
      <span className="spelling-tile-icon" aria-hidden="true"><IconHeadphones /></span>
      <span className="spelling-tile-text">
        <strong>{t('spelling.title')}</strong>
        {summary && <span className="muted small" data-testid="spelling-tile-state">{spellingStateLine(summary)}</span>}
        {practiceLines.length > 0 && (
          <span className="spelling-tile-scope" data-testid="spelling-tile-practice">
            {practiceLines.map((line) => <span key={line} className="muted small scope-line">{line}</span>)}
          </span>
        )}
        {scopeLines.length > 0 && (
          <span className="spelling-tile-scope" data-testid="spelling-tile-scope">
            {scopeLines.map((line) => <span key={line} className="muted small scope-line">{line}</span>)}
          </span>
        )}
      </span>
    </Link>
  );
}

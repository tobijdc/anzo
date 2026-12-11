import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { getSpellingSummary } from '../api/spelling.js';
import { unlock } from '../audio/player.js';
import { t } from '../i18n/index.js';
import { IconHeadphones } from '../icons/index.jsx';

/**
 * Home's way into spelling: what is waiting (words to learn or review), an unfinished round, or why nothing can start.
 * Spelling needs no course, so this tile belongs to every signed-in learner's Home, with or without one.
 */
export function spellingStateLine(summary) {
  if (summary.openRun) return t('spelling.tileResume');
  if (summary.reason === 'no_bank') return t('spelling.tileNoBank');
  // A configured selection that matches no live word is a state of its own: no fallback to the whole bank.
  if (summary.reason === 'no_scope_words') return t('spelling.reason.no_scope_words');
  const waiting = (summary.due ?? 0) + (summary.fresh ?? 0);
  if (waiting === 1) return t('spelling.tileWordsOne');
  if (waiting > 1) return t('spelling.tileWords', { n: waiting });
  return t('spelling.tileCaughtUp');
}

/**
 * The configured dimensions of a restricted account, as counts (never labels or words, which can be target words): one line
 * per set dimension, under the state. Empty for an unrestricted account and while a round is open. The focus count is the
 * stored list length, so it can name words that are archived or outside the selected levels; it promises nothing.
 */
export function spellingScopeLines(summary) {
  if (!summary.scope || summary.openRun) return [];
  const lines = [];
  if (summary.scope.categoryCount !== null && summary.scope.categoryCount !== undefined) {
    lines.push(t('spelling.scopeLevels', { n: summary.scope.categoryCount }));
  }
  if (summary.scope.focusCount !== null && summary.scope.focusCount !== undefined) {
    lines.push(t('spelling.scopeFocus', { n: summary.scope.focusCount }));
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
  const scopeLines = summary ? spellingScopeLines(summary) : [];
  return (
    <Link to="/spelling" className="card spelling-tile" data-testid="spelling-tile" data-state={state}
      data-waiting={summary ? (summary.due ?? 0) + (summary.fresh ?? 0) : undefined}
      onClick={() => unlock()}>
      <span className="spelling-tile-icon" aria-hidden="true"><IconHeadphones /></span>
      <span className="spelling-tile-text">
        <strong>{t('spelling.title')}</strong>
        {summary && <span className="muted small" data-testid="spelling-tile-state">{spellingStateLine(summary)}</span>}
        {scopeLines.length > 0 && (
          <span className="spelling-tile-scope" data-testid="spelling-tile-scope">
            {scopeLines.map((line) => <span key={line} className="muted small scope-line">{line}</span>)}
          </span>
        )}
      </span>
    </Link>
  );
}

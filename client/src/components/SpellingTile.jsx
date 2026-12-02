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
  const waiting = (summary.due ?? 0) + (summary.fresh ?? 0);
  if (waiting === 1) return t('spelling.tileWordsOne');
  if (waiting > 1) return t('spelling.tileWords', { n: waiting });
  return t('spelling.tileCaughtUp');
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
  return (
    <Link to="/spelling" className="card spelling-tile" data-testid="spelling-tile" data-state={state}
      data-waiting={summary ? (summary.due ?? 0) + (summary.fresh ?? 0) : undefined}
      onClick={() => unlock()}>
      <span className="spelling-tile-icon" aria-hidden="true"><IconHeadphones /></span>
      <span className="spelling-tile-text">
        <strong>{t('spelling.title')}</strong>
        {summary && <span className="muted small" data-testid="spelling-tile-state">{spellingStateLine(summary)}</span>}
      </span>
    </Link>
  );
}

import { useEffect, useRef, useState } from 'react';
import { t } from '../i18n/index.js';
import Button from './Button.jsx';
import FieldError from './FieldError.jsx';

/**
 * The spelling choice of one account (Admin → Users → Spelling): which classes and which focus words it may practise.
 *
 * Classes: "All classes" stores null, which is no restriction; "Selected classes only" with nothing ticked stores an
 * explicit empty selection, which can start no new round. A saved label the live catalog no longer holds stays listed and
 * selected, marked as having no words left, so a rename never clears a learner's choice by itself: saving the selection
 * again keeps it, and only the admin removes it. The hints are operator text: they name the bank's own labels, not UI
 * strings. A preview under the classes sums the live word counts of the selected live labels (or the whole live catalog
 * for "All classes"), leaving stale labels to their own warning.
 *
 * Focus words: a second, independent list of stable card ids. It intersects the classes and never widens them, so a focused
 * word outside the chosen classes is marked and still not offered. Clearing focus stores null and keeps the classes;
 * ticking nothing stores an explicit []. The search is a literal case-sensitive substring over live words, with its own
 * failure state: a search that fails leaves the saved selection and its list untouched. A word that left the bank stays in
 * the list, marked, and removable; it returns to practice by itself if the same word is published again (same id). A
 * preview splits the chosen focus words into matching, outside and gone (never from the capped search results), and warns
 * when two non-empty lists have an empty intersection; stored selections are never repaired automatically.
 *
 * Refreshing the catalog (a refused save, or Retry) keeps this component mounted: the search, its results and the words
 * cached from earlier searches stay, and the last search is re-issued so its results describe the bank as it is now.
 * `catalogLoading` disables the catalog-dependent controls instead of unmounting them.
 */
export default function SpellingScopeFields({
  categories, catalog, catalogLoading, catalogFailed, shapeError, categoryError, focusError, onRetry, onChange,
  focusCardIds, focusCards, onFocusChange, searchCards, refreshKey = 0,
}) {
  const selected = categories !== null;
  const live = catalog ?? [];
  const known = new Set(live.map((entry) => entry.category));
  const stale = (categories ?? []).filter((category) => !known.has(category));
  const toggle = (category, on) => onChange(on
    ? [...categories, category] // the catalog order is the display order; a new choice is stored as ticked
    : categories.filter((choice) => choice !== category));

  const focused = focusCardIds !== null;
  const chosen = focusCardIds ?? [];
  const saved = new Map((focusCards ?? []).map((entry) => [entry.cardId, entry]));
  // Words found in this session, so a ticked result keeps its word when a later search no longer returns it.
  const [found, setFound] = useState({});
  const [query, setQuery] = useState('');
  const [results, setResults] = useState(null); // null until a search answered; [] is a search with no match
  const [hasMore, setHasMore] = useState(false);
  const [searchError, setSearchError] = useState(null); // 'invalid_query' | 'failed'
  const [searching, setSearching] = useState(false);
  const lastQuery = useRef(null); // the last submitted query, so a catalog refresh can re-issue it
  const searchVersion = useRef(0);
  const cards = (cardId) => found[cardId] ?? saved.get(cardId) ?? null;
  const toggleWord = (cardId, on) => onFocusChange(on ? [...chosen, cardId] : chosen.filter((id) => id !== cardId));

  // A fresh readback (the account detail, or a saved response) is authoritative for the ids it names: an older cached entry
  // must not keep showing a marker the server just changed (a retained word that was archived or moved). Ids that no
  // readback names keep the word an earlier search found for them.
  useEffect(() => {
    const named = (focusCards ?? []).map((entry) => entry.cardId);
    setFound((current) => {
      if (!named.some((cardId) => Object.hasOwn(current, cardId))) return current;
      const next = { ...current };
      for (const cardId of named) delete next[cardId];
      return next;
    });
  }, [focusCards]);

  const search = async (text) => {
    const version = ++searchVersion.current;
    // The server's rule: trim and NFC-normalise first, then 1..100 well-formed UTF-16 units. A blank, ill-formed or
    // oversized query never leaves the browser; the server refuses it identically when it does. No DOM maxLength: that
    // would cut a paste whose normalised length is exactly 100.
    const q = text.trim().normalize('NFC');
    if (!q || q.length > 100 || !q.isWellFormed()) {
      setSearching(false);
      setSearchError('invalid_query');
      setResults(null);
      setHasMore(false);
      return;
    }
    lastQuery.current = text;
    setSearching(true);
    setSearchError(null);
    try {
      const data = await searchCards(q);
      if (version !== searchVersion.current) return;
      setResults(data.cards ?? []);
      setHasMore(Boolean(data.hasMore));
      // Every search result is a live row, so a chosen word from this session is marked as live until it is saved.
      setFound((current) => ({ ...current, ...Object.fromEntries((data.cards ?? []).map((entry) => [entry.cardId, { ...entry, live: true }])) }));
    } catch (err) {
      if (version !== searchVersion.current) return;
      // Independent of the saved selection: the search says so and the list of chosen words stays as it was.
      setSearchError(err?.body?.error === 'invalid_query' ? 'invalid_query' : 'failed');
      setResults(null);
      setHasMore(false);
    } finally {
      if (version === searchVersion.current) setSearching(false);
    }
  };

  // A refused save re-read the catalog and the account; the last focus search is re-issued too, so its results describe
  // the bank as it is now without the admin searching again. The draft and the cached words are untouched.
  useEffect(() => {
    if (refreshKey > 0 && lastQuery.current !== null) search(lastQuery.current);
  }, [refreshKey]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Why a chosen word may be inactive, or null when it is live and inside the selected classes. */
  const marker = (entry) => {
    if (!entry || !entry.live) return 'spelling-focus-archived';
    if (categories !== null && !categories.includes(entry.category)) return 'spelling-focus-outside';
    return null;
  };

  // Preview under the class choice, from the live catalog only: an unknown/stale label is not counted here (it has its
  // own warning), and "all classes" sums the whole live catalog.
  const scopeSummary = (() => {
    if (catalogLoading || catalogFailed) return null;
    if (!selected) {
      const words = live.reduce((sum, entry) => sum + entry.words, 0);
      return t(words === 1 ? 'admin.spellingScope.summaryAllOne' : 'admin.spellingScope.summaryAll', { words });
    }
    const picked = (categories ?? []).filter((category) => known.has(category));
    const pickedSet = new Set(picked);
    const words = live.filter((entry) => pickedSet.has(entry.category)).reduce((sum, entry) => sum + entry.words, 0);
    const classPart = t(picked.length === 1 ? 'admin.spellingScope.summaryClassesOne' : 'admin.spellingScope.summaryClasses', { n: picked.length });
    const wordPart = t(words === 1 ? 'admin.spellingScope.summaryWordsOne' : 'admin.spellingScope.summaryWords', { n: words });
    return `${classPart} · ${wordPart}`;
  })();

  // Preview split of the chosen focus list only (never the current search results, which are capped at 50): each chosen id
  // is resolved through the saved detail readback or a word cached from an earlier search; missing detail is named as
  // unavailable instead of being counted as zero.
  const focusSummary = (() => {
    if (!focused || chosen.length === 0) return null;
    const entries = chosen.map((cardId) => cards(cardId));
    if (entries.some((entry) => !entry || typeof entry.live !== 'boolean')) return { available: false };
    let matching = 0;
    let outside = 0;
    let gone = 0;
    for (const entry of entries) {
      if (!entry.live) gone += 1;
      else if (categories === null || categories.includes(entry.category)) matching += 1;
      else outside += 1;
    }
    return { available: true, matching, outside, gone };
  })();
  const focusSummaryText = focusSummary
    ? (focusSummary.available
      ? [
        t(focusSummary.matching === 1 ? 'admin.spellingScope.focusSummaryMatchOne' : 'admin.spellingScope.focusSummaryMatch', { n: focusSummary.matching }),
        t('admin.spellingScope.focusSummaryOutside', { n: focusSummary.outside }),
        t('admin.spellingScope.focusSummaryGone', { n: focusSummary.gone }),
      ].join(' · ')
      : t('admin.spellingScope.focusCountUnavailable'))
    : null;
  // Both lists non-empty but their intersection empty: the account cannot start a new round. A warning only — an
  // already stored empty or disjoint selection is never changed, widened or repaired automatically.
  const emptyIntersection = Boolean(!catalogLoading && !catalogFailed && focusSummary?.available && chosen.length > 0
    && (categories === null ? live.length > 0 : categories.length > 0) && focusSummary.matching === 0);

  // Only the ids of help texts that are really rendered: the failure branch carries its own text.
  const describedBy = (...ids) => ids.filter(Boolean).join(' ') || undefined;

  return (
    <fieldset className="choice-list" data-testid="user-spelling-scope"
      aria-describedby={describedBy(shapeError && 'err-spellingScope', !catalogFailed && 'spelling-scope-next')}
      aria-invalid={shapeError ? true : undefined}>
      <legend>{t('admin.spellingScope.title')}</legend>
      {catalogFailed ? (
        <div className="stack" data-testid="spelling-scope-failed">
          <p className="form-error" role="alert">{t('app.error')}</p>
          <Button variant="secondary" size="small" className="self-start" onClick={onRetry} data-testid="spelling-scope-retry">
            {t('app.retry')}
          </Button>
        </div>
      ) : (
        <>
          <div className="stack-tight" role="group" aria-label={t('admin.spellingScope.classes')}
            data-testid="spelling-scope-levels-group"
            aria-describedby={describedBy(categoryError && 'err-spellingScope-categories')}
            aria-invalid={categoryError ? true : undefined}>
            <label className="choice">
              <input type="radio" name="spelling-scope-mode" checked={!selected} data-testid="spelling-scope-all"
                disabled={catalogLoading} onChange={() => onChange(null)} />
              <span>{t('admin.spellingScope.allClasses')}</span>
            </label>
            <label className="choice">
              <input type="radio" name="spelling-scope-mode" checked={selected} data-testid="spelling-scope-selected"
                disabled={catalogLoading} onChange={() => onChange([])} />
              <span>{t('admin.spellingScope.selectedClasses')}</span>
            </label>
            {selected && catalogLoading && <p className="muted">{t('app.loading')}</p>}
            {selected && !catalogLoading && (
              <div className="checks" data-testid="spelling-scope-levels" role="group" aria-label={t('admin.spellingScope.classes')}>
                {live.map((entry) => (
                  <label key={entry.category} className="check">
                    <input type="checkbox" checked={categories.includes(entry.category)} data-testid="spelling-scope-level"
                      data-category={entry.category} data-words={entry.words}
                      onChange={(event) => toggle(entry.category, event.target.checked)} />
                    <span>{`${entry.category} (${entry.words})`}</span>
                  </label>
                ))}
                {stale.map((category) => (
                  <label key={category} className="check check--missing">
                    <input type="checkbox" checked data-testid="spelling-scope-level" data-category={category} data-words={0}
                      data-missing="true" onChange={(event) => toggle(category, event.target.checked)} />
                    <span>{t('admin.spellingScope.missingClass', { label: category })}</span>
                  </label>
                ))}
              </div>
            )}
            {scopeSummary && (
              <p className="field-help" role="status" aria-live="polite" data-testid="spelling-scope-summary">{scopeSummary}</p>
            )}
            {selected && !catalogLoading && categories.length === 0 && (
              <p className="field-help" role="status" data-testid="spelling-scope-empty">{t('admin.spellingScope.empty')}</p>
            )}
          </div>
          <FieldError text={categoryError} id="err-spellingScope-categories" />

          <div className="stack-tight" role="group" aria-label={t('admin.spellingScope.focus')} data-testid="spelling-focus"
            aria-describedby={describedBy(focusError && 'err-spellingScope-focusCardIds')}
            aria-invalid={focusError ? true : undefined}>
            <p className="field-label">{t('admin.spellingScope.focus')}</p>
            <label className="choice">
              <input type="radio" name="spelling-focus-mode" checked={!focused} data-testid="spelling-focus-none"
                disabled={catalogLoading} onChange={() => onFocusChange(null)} />
              <span>{t('admin.spellingScope.noFocus')}</span>
            </label>
            <label className="choice">
              <input type="radio" name="spelling-focus-mode" checked={focused} data-testid="spelling-focus-selected"
                disabled={catalogLoading} onChange={() => onFocusChange([])} />
              <span>{t('admin.spellingScope.selectedWords')}</span>
            </label>

            {focused && (
              <>
                <p className="field-help">{t('admin.spellingScope.focusHelp')}</p>
                {/* No nested form: a search is a plain button inside the account form, and Enter searches too. */}
                <div className="stack-tight">
                  <label htmlFor="spelling-focus-query">{t('admin.spellingScope.query')}</label>
                  <div className="admin-actions">
                    <input id="spelling-focus-query" className="input" type="search" autoComplete="off" spellCheck={false}
                      value={query} data-testid="spelling-focus-query" disabled={catalogLoading}
                      aria-invalid={searchError ? true : undefined}
                      aria-describedby={describedBy(searchError && 'spelling-focus-search-error')}
                      onChange={(event) => { setQuery(event.target.value); setSearchError(null); }}
                      onKeyDown={(event) => {
                        if (event.key !== 'Enter') return;
                        event.preventDefault(); // the surrounding account form must not submit
                        search(query);
                      }} />
                    <Button type="button" variant="secondary" size="small" disabled={searching || catalogLoading}
                      onClick={() => search(query)} data-testid="spelling-focus-search">
                      {t('admin.spellingScope.search')}
                    </Button>
                  </div>
                </div>
                {searchError && (
                  <p className="field-error" id="spelling-focus-search-error" role="alert" data-testid="spelling-focus-search-error">
                    {t(searchError === 'invalid_query' ? 'admin.spellingScope.invalidQuery' : 'app.error')}
                  </p>
                )}
                {results && results.length === 0 && !searchError && (
                  <p className="field-help" role="status" data-testid="spelling-focus-no-results">{t('admin.spellingScope.noResults')}</p>
                )}
                {results && results.length > 0 && (
                  <div className="checks" role="group" aria-label={t('admin.spellingScope.search')} data-testid="spelling-focus-results">
                    {results.map((entry) => (
                      <label key={entry.cardId} className="check" data-testid="spelling-focus-result-row" data-card-id={entry.cardId}>
                        <input type="checkbox" checked={chosen.includes(entry.cardId)} data-testid="spelling-focus-result"
                          data-card-id={entry.cardId} data-category={entry.category} data-locale={entry.locale}
                          onChange={(event) => toggleWord(entry.cardId, event.target.checked)} />
                        <span>{`${entry.word} · ${entry.category} · ${entry.locale}`}</span>
                      </label>
                    ))}
                  </div>
                )}
                {hasMore && <p className="field-help" data-testid="spelling-focus-more">{t('admin.spellingScope.moreResults')}</p>}

                {/* All chosen words across searches, each removable on its own; the markers are warnings, not stored state. */}
                <p className="field-label" data-testid="spelling-focus-chosen-count">{`${t('admin.spellingScope.selectedWords')} (${chosen.length})`}</p>
                {chosen.length === 0
                  ? <p className="field-help" role="status" data-testid="spelling-focus-empty">{t('admin.spellingScope.empty')}</p>
                  : (
                    <ul className="checks" data-testid="spelling-focus-chosen">
                      {chosen.map((cardId) => {
                        const entry = cards(cardId);
                        const why = marker(entry);
                        const label = entry?.word ?? cardId;
                        return (
                          <li key={cardId} className={why ? 'check check--missing' : 'check'} data-testid="spelling-focus-chosen-word"
                            data-card-id={cardId} data-live={entry ? String(entry.live) : undefined}>
                            <label className="check">
                              <input type="checkbox" checked aria-label={t('admin.spellingScope.removeWord', { label })}
                                data-testid="spelling-focus-remove" onChange={() => toggleWord(cardId, false)} />
                              <span>{label}</span>
                              {entry && <span className="muted small">{` · ${entry.category ?? '—'} · ${entry.locale ?? '—'}`}</span>}
                            </label>
                            {why === 'spelling-focus-archived' && (
                              <span className="muted small" data-testid="spelling-focus-archived">{t('admin.spellingScope.archivedWord')}</span>
                            )}
                            {why === 'spelling-focus-outside' && (
                              <span className="muted small" data-testid="spelling-focus-outside">{t('admin.spellingScope.outsideClasses')}</span>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                {focusSummaryText && (
                  <p className="field-help" role="status" aria-live="polite" data-testid="spelling-focus-summary">{focusSummaryText}</p>
                )}
                {emptyIntersection && (
                  <p className="field-help" role="status" data-testid="spelling-scope-empty-intersection">{t('admin.spellingScope.emptyIntersection')}</p>
                )}
              </>
            )}
          </div>
          <FieldError text={focusError} id="err-spellingScope-focusCardIds" />
          <p className="field-help" id="spelling-scope-next" data-testid="spelling-scope-next">{t('admin.spellingScope.nextRound')}</p>
        </>
      )}
      <FieldError text={shapeError} id="err-spellingScope" />
    </fieldset>
  );
}

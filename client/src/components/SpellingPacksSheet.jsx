import { useCallback, useEffect, useRef, useState } from 'react';
import { getSpellingPacks, putSpellingPacksSelection } from '../api/spelling.js';
import { t } from '../i18n/index.js';
import { IconClose } from '../icons/index.jsx';
import Button from './Button.jsx';
import { useSheetFocus } from '../lib/useSheetFocus.js';

const wordsText = (n) => t(n === 1 ? 'spelling.packs.wordsOne' : 'spelling.packs.words', { n });
const classesText = (n) => t(n === 1 ? 'spelling.packs.previewClassesOne' : 'spelling.packs.previewClasses', { n });

const selectable = (pack) => pack.words > 0;
/** The stored choice that can still be saved: a selected package that has run out of words is refused by the server. */
const storedKeysOf = (packs) => packs.filter((pack) => pack.selected && selectable(pack)).map((pack) => pack.key);

/** The draft the server view starts from: its mode and, for a fixed choice, the selected packages that have words. */
function draftOf(view) {
  return {
    mode: view.mode === 'selected' ? 'selected' : 'all',
    keys: storedKeysOf(view.packs),
  };
}

/** One package as a real checkbox in a label: title from the code-owned titleKey, word count, and practised when > 0. */
function PackRow({ pack, checked, disabled, onChange }) {
  const meta = pack.words === 0
    ? t('spelling.packs.noWords')
    : (pack.practised > 0
      ? `${wordsText(pack.words)} · ${t('spelling.packs.practised', { practised: pack.practised, words: pack.words })}`
      : wordsText(pack.words));
  return (
    <label className="check" data-testid={`spelling-pack-${pack.key}`} data-key={pack.key}>
      <input type="checkbox" checked={checked} disabled={disabled} data-testid={`spelling-pack-check-${pack.key}`} data-key={pack.key}
        onChange={(event) => onChange(pack.key, event.target.checked)} />
      <span className="stack-tight">
        <span>{t(pack.titleKey)}</span>
        <span className="muted small">{meta}</span>
      </span>
    </label>
  );
}

/**
 * Bottom sheet on /spelling's start screen: the learner's own package choice as a draft with [Cancel] [Apply].
 *   data: GET /api/spelling/packs { mode, canChoose, version, allowedWords, packs: [{key, titleKey, words, practised,
 *   selected}] }; PUT /api/spelling/packs/selection { mode, keys?, version } answers with the fresh view.
 * Unlike CourseSheet there are no immediate writes: every change stays in the draft until Apply. A 409 selection_stale
 * reads the fresh view and discards the draft (no automatic save); a 400/network failure keeps the draft; a 503 offers a
 * retry. Closing without Apply quietly discards the draft. The sheet never lists raw labels or words, and a 0-word
 * package stays visible but cannot be ticked, even when it is part of the stored choice: the draft leaves it out, and when
 * nothing else is left the other packages are listed right away. The last active tick stays set (the server refuses an
 * empty choice too).
 */
export default function SpellingPacksSheet({ onClose, onSaved, forNextRound = false }) {
  const closeRef = useRef(null);
  const dialogRef = useRef(null);
  const [view, setView] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null); // null | 'failed' | 'unavailable'
  const [mode, setMode] = useState('all');
  const [keys, setKeys] = useState([]);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState(null); // null | 'stale' | 'unavailable' | 'invalid' | 'failed'
  // While a save is on its way nothing may close the sheet or start a second action: no double click, no lost state.
  const close = () => { if (!busy) onClose(); };
  useSheetFocus(dialogRef, { initialRef: closeRef, onClose: close });

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const data = await getSpellingPacks();
      setView(data);
      const draft = draftOf(data);
      setMode(draft.mode);
      setKeys(draft.keys);
      setAdding(draft.mode === 'selected' && draft.keys.length === 0);
    } catch (err) {
      if (err?.status === 503 || err?.body?.error === 'packs_unavailable') setLoadError('unavailable');
      else setLoadError('failed');
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const packs = view?.packs ?? [];
  const order = new Map(packs.map((pack, index) => [pack.key, index]));
  const sortKeys = (list) => [...list].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
  const chosen = new Set(keys);
  const unassigned = Boolean(view) && view.allowedWords > packs.reduce((sum, pack) => sum + pack.words, 0);
  const remaining = packs.filter((pack) => !chosen.has(pack.key) && selectable(pack));
  const zeroWord = packs.filter((pack) => !chosen.has(pack.key) && !selectable(pack));
  // The last active tick stays set: the checkbox is disabled and a hint explains why (server 400 on empty too).
  const lastActiveKey = mode === 'selected' && keys.length === 1 ? keys[0] : null;

  const toggleKey = (key, on) => {
    setKeys((current) => {
      if (on) return current.includes(key) ? current : sortKeys([...current, key]);
      if (current.length <= 1) return current; // never leave an empty fixed choice
      return current.filter((entry) => entry !== key);
    });
  };

  const changeMode = (next) => {
    if (next === mode) return;
    if (next === 'selected') {
      // Keep the draft when one exists; otherwise take the stored selected keys. From mode 'all' the server marks no
      // package selected, so there is nothing stored to carry over: preselect every package that currently has words
      // (never empty, never a 0-word package) — nothing is invented as a saved choice, Apply still has to confirm it.
      const stored = storedKeysOf(packs);
      const fallback = packs.filter(selectable).map((pack) => pack.key);
      setKeys((current) => {
        if (current.length > 0) return sortKeys(current);
        return stored.length > 0 ? stored : fallback;
      });
    } else {
      setAdding(false);
    }
    setMode(next);
  };

  const apply = async () => {
    if (!view || busy) return;
    if (mode === 'selected' && keys.length === 0) return;
    setBusy(true);
    setSaveError(null);
    try {
      const body = mode === 'all'
        ? { mode: 'all', version: view.version }
        : { mode: 'selected', keys: sortKeys(keys), version: view.version };
      await putSpellingPacksSelection(body);
      onSaved?.();
    } catch (err) {
      const status = err?.status;
      const code = err?.body?.error;
      if (status === 409 || code === 'selection_stale') {
        // Someone changed the release, focus, catalog or choice elsewhere: show the fresh view, drop the draft, stay
        // open and never apply the draft again by itself.
        setSaveError('stale');
        await load();
      } else if (status === 503 || code === 'packs_unavailable') {
        setSaveError('unavailable');
      } else if (status === 400 || code === 'invalid_selection') {
        setSaveError('invalid');
      } else {
        setSaveError('failed');
      }
    } finally {
      setBusy(false);
    }
  };

  const preview = !view ? '' : (mode === 'selected'
    ? `${classesText(packs.filter((pack) => chosen.has(pack.key)).length)} · ${wordsText(packs.filter((pack) => chosen.has(pack.key)).reduce((sum, pack) => sum + pack.words, 0))}`
    : `${classesText(packs.filter(selectable).length)} · ${wordsText(view.allowedWords)}`);
  const saveErrorText = saveError === 'stale' ? t('spelling.packs.stale')
    : saveError === 'unavailable' ? t('spelling.reason.packs_unavailable')
      : t('spelling.packs.saveFailed');

  return (
    <div className="bottom-sheet-backdrop" onClick={close} data-testid="spelling-packs-backdrop">
      <div ref={dialogRef} className="bottom-sheet" role="dialog" aria-modal="true" aria-labelledby="spelling-packs-title"
        data-testid="spelling-packs-sheet" onClick={(event) => event.stopPropagation()}>
        <header className="topbar">
          <h1 id="spelling-packs-title">{t('spelling.packs.title')}</h1>
          <button type="button" className="icon-btn" ref={closeRef} onClick={close} disabled={busy} aria-label={t('courses.close')}
            data-testid="spelling-packs-close">
            <IconClose />
          </button>
        </header>

        {loading && !view ? (
          <p className="muted" role="status">{t('app.loading')}</p>
        ) : loadError ? (
          <div className="stack" data-testid="spelling-packs-load-error">
            <p className="form-error" role="alert" data-testid="spelling-packs-error">
              {loadError === 'unavailable' ? t('spelling.reason.packs_unavailable') : t('spelling.packs.loadFailed')}
            </p>
            <Button variant="secondary" onClick={() => load()} data-testid="spelling-packs-retry">{t('spelling.retry')}</Button>
          </div>
        ) : view ? (
          <>
            {saveError && <p className="form-error" role="alert" data-testid="spelling-packs-error">{saveErrorText}</p>}
            {forNextRound && <p className="notice" data-testid="spelling-packs-next-round">{t('spelling.packs.nextRound')}</p>}

            <fieldset className="choice-list">
              <legend className="sr-only">{t('spelling.packs.modeGroup')}</legend>
              <label className="choice">
                <input type="radio" name="spelling-packs-mode" checked={mode === 'all'} disabled={busy}
                  data-testid="spelling-packs-mode-all" onChange={() => changeMode('all')} />
                <span>{t('spelling.packs.modeAll')}</span>
              </label>
              <label className="choice">
                <input type="radio" name="spelling-packs-mode" checked={mode === 'selected'} disabled={busy}
                  data-testid="spelling-packs-mode-selected" onChange={() => changeMode('selected')} />
                <span>{t('spelling.packs.modeSelected')}</span>
              </label>
            </fieldset>
            <p className="field-help" data-testid="spelling-packs-help">{t('spelling.packs.modeHelp')}</p>

            {mode === 'all' ? (
              <div className="stack" data-testid="spelling-packs-all">
                <p className="muted small" data-testid="spelling-packs-all-words">
                  {t(view.allowedWords === 1 ? 'spelling.packs.allWordsOne' : 'spelling.packs.allWords', { n: view.allowedWords })}
                </p>
              </div>
            ) : (
              <div className="stack" data-testid="spelling-packs-selected">
                {unassigned && (
                  <p className="field-help" data-testid="spelling-packs-unassigned">{t('spelling.packs.unassigned')}</p>
                )}
                <div role="group" aria-labelledby="spelling-packs-title" className="choice-list" data-testid="spelling-packs-list">
                  {packs.filter((pack) => chosen.has(pack.key)).map((pack) => (
                    <PackRow key={pack.key} pack={pack} checked disabled={busy || lastActiveKey === pack.key}
                      onChange={toggleKey} />
                  ))}
                  {zeroWord.map((pack) => (
                    <PackRow key={pack.key} pack={pack} checked={false} disabled onChange={toggleKey} />
                  ))}
                  {adding && remaining.map((pack) => (
                    <PackRow key={pack.key} pack={pack} checked={false} disabled={busy} onChange={toggleKey} />
                  ))}
                </div>
                {keys.length <= 1 && (
                  <p className="field-help" role="status" data-testid="spelling-packs-last-hint">{t('spelling.packs.lastChoice')}</p>
                )}
                {remaining.length > 0 && (
                  <Button variant="secondary" block aria-expanded={adding} disabled={busy}
                    onClick={() => setAdding((open) => !open)} data-testid="spelling-packs-add">
                    {t('spelling.packs.add')}
                  </Button>
                )}
              </div>
            )}

            <p className="field-help" aria-live="polite" data-testid="spelling-packs-preview">{preview}</p>
            {saveError === 'unavailable' && (
              <Button variant="secondary" onClick={apply} disabled={busy} data-testid="spelling-packs-save-retry">
                {t('spelling.retry')}
              </Button>
            )}
            <div className="row row--end">
              <Button variant="secondary" onClick={close} disabled={busy} data-testid="spelling-packs-cancel">
                {t('app.cancel')}
              </Button>
              <Button onClick={apply} disabled={busy || (mode === 'selected' && keys.length === 0)}
                data-testid="spelling-packs-apply">
                {t('spelling.packs.apply')}
              </Button>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}

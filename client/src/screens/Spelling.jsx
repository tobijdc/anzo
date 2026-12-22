import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext.jsx';
import { updateMe } from '../api/auth.js';
import {
  completeSpellingRun, endSpellingRun, getSpellingRun, getSpellingSummary, postSpellingAttempt, startSpellingRun,
} from '../api/spelling.js';
import { t } from '../i18n/index.js';
import { IconCheck, IconClose, IconCross } from '../icons/index.jsx';
import { LessonAudioContext } from '../audio/LessonAudioContext.jsx';
import { isUnlocked, stop, unlock } from '../audio/player.js';
import { playSfx } from '../audio/sfx.js';
import Button from '../components/Button.jsx';
import ProgressBar from '../components/ProgressBar.jsx';
import SpeakerButton from '../components/SpeakerButton.jsx';
import SpellingPacksSheet from '../components/SpellingPacksSheet.jsx';
import { spellingPracticeLines, spellingScopeLines, spellingStateLine } from '../components/SpellingTile.jsx';
import { markedSides, missComesBack, singleWordRight } from '../lib/spellingFeedback.js';
import ListenType from '../exercises/ListenType.jsx';

// /spelling: the side door to spelling. No course, no lesson programme: a round starts, the child hears a word and
// types it, sees the correction letter by letter, and finishes. /spelling/:runId is the round itself, so a reload
// continues where the round stood (the server owns the state; the URL only names the run).

const REASONS = [
  'no_bank', 'no_scope_words', 'nothing_due', 'no_cards', 'packs_unavailable', 'run_finished', 'run_not_found', 'audio_missing',
  'card_missing', 'card_not_found',
];

/** A short line for a server refusal (the documented error codes) or for a failure that is not one. */
const reasonText = (reason) => (REASONS.includes(reason) ? t(`spelling.reason.${reason}`) : t('spelling.loadFailed'));

/** A failed request: the server's own reason, or no connection at all (err.status is absent). */
const failure = (err) => ({ offline: !err?.status, reason: err?.body?.error ?? null });
const failureText = (error) => (error.offline ? t('app.offline') : reasonText(error.reason));

/** An open sheet or dialog keeps the keyboard and the focus to itself (useSheetFocus moves the focus in and holds Tab). */
const dialogOpen = () => Boolean(document.querySelector('[aria-modal="true"]'));

/** Whether the round may move the focus at all: the window is awake and visible and no sheet is over the round. */
const mayTakeFocus = (page) => page.current.awake && document.visibilityState === 'visible' && !dialogOpen();

/** Nothing on the page has the focus (the control that had it is gone): a panel may name itself. */
const focusNowhere = () => {
  const el = document.activeElement;
  return !el || el === document.body || el === document.documentElement;
};

/**
 * The round's focus intentions — the one step an action promises, never a chase:
 *   'field'     the answer box, after a start that asked for it or after a Continue the keyboard started
 *   'continue'  the Continue button, after a check the keyboard started (that button is gone from under the focus)
 *   'check'     the Check button again, when only its own disabling took the focus (a check that failed its request)
 * An intention remembers the prompt it belongs to (`null`: the first prompt of the round) and the control that had the
 * focus when the action began. A focus landing anywhere else, an open sheet, a hidden window or a window that lost the
 * focus drop it before it can move anything; consuming it focuses once, with `preventScroll`, and never again.
 * `page` also carries what the panels need: whether the window is awake, and whether the last real gesture was a touch
 * (a touch tap must never be followed by a programmatic focus that opens a keyboard over the word).
 */
function useFocusIntent() {
  const intent = useRef(null);
  const page = useRef({ awake: true, touch: false });

  useEffect(() => {
    const onPointerDown = (event) => { page.current.touch = event.pointerType === 'touch' || event.pointerType === 'pen'; };
    const onKeyDown = () => { page.current.touch = false; };
    const onBlur = () => { page.current.awake = false; intent.current = null; };
    const onFocus = () => { page.current.awake = true; };
    const onVisibility = () => {
      page.current.awake = document.visibilityState === 'visible';
      if (!page.current.awake) intent.current = null;
    };
    // a focus that is not the action's own origin means somebody else took over: the intention is dropped, not chased
    const onFocusIn = (event) => {
      if (intent.current && event.target !== intent.current.origin) intent.current = null;
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('focusin', onFocusIn);
    };
  }, []);

  /** Bind an intention to the action that promises it: called inside the gesture, before that action's state changes. */
  const ask = useCallback((target, promptId, origin = null) => {
    intent.current = { target, promptId, origin };
  }, []);

  /** Forget whatever was promised (a panel, a finished round, the way out). */
  const drop = useCallback(() => { intent.current = null; }, []);

  /** Take an intention once and focus `element` with it — unless something else has taken the focus in the meantime. */
  const consume = useCallback((target, promptId, element) => {
    const want = intent.current;
    if (!want || want.target !== target) return false;
    if (want.promptId !== null && want.promptId !== promptId) return false;
    intent.current = null; // once: whether it works or not, it is not tried again
    if (!element?.isConnected || !mayTakeFocus(page)) return false;
    const now = document.activeElement;
    if (now !== want.origin && now !== document.body && now !== null) return false;
    element.focus({ preventScroll: true });
    return document.activeElement === element;
  }, []);

  return { ask, drop, consume, page };
}

/**
 * A finished round may name its result once, with its heading as the target (`tabIndex={-1}`): only when the round left
 * no focus behind at all, the window is awake and no sheet is open, and the last gesture was not a touch.
 */
function useOrientationFocus(headingRef, orient) {
  useEffect(() => {
    if (orient?.()) headingRef.current?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

/**
 * The voluntary explanation of the current card: a plain toggle over one paragraph, nothing else. It belongs to the
 * prompt and to nothing around it — no clip, no verdict, no schedule — so a child who never opens it is graded exactly
 * like one who does, and it is never a second way in. Its open state lives in the round (started from the account's
 * showClue preference), so it survives the next card, a retry and a stale change, and a toggle writes the same
 * preference the Settings switch does; the caller keys it by the prompt id only so the card's own text changes.
 *
 * The button carries the round's own pointer rule (a real primary mouse press must not take the typing focus out of the
 * answer box) and nothing else: a Tab to it is deliberate and keeps its focus, Enter and Space toggle natively exactly
 * once, and neither submits anything.
 */
function SpellingClue({ text, open, onToggle, onPointerDown, onKeyDown }) {
  const textId = 'spelling-clue-text';
  return (
    <div className="spelling-clue" data-open={open ? 'true' : 'false'} data-testid="spelling-clue">
      <Button variant="secondary" className="spelling-clue-toggle" data-testid="spelling-clue-toggle"
        aria-expanded={open} aria-controls={textId}
        onPointerDown={onPointerDown} onKeyDown={onKeyDown} onClick={onToggle}>
        {open ? t('spelling.hideClue') : t('spelling.showClue')}
      </Button>
      {/* Present while the card has a text, because the live region has to exist before it fills; shut, it holds nothing
          at all — and it is not hidden with display, which would take it out of the accessibility tree. */}
      <p id={textId} className="spelling-clue-text" data-testid="spelling-clue-text" lang="de-AT"
        aria-live="polite" aria-atomic="true">
        {open ? text : ''}
      </p>
    </div>
  );
}

/**
 * One line of the correction strip, read from the server's two-axis spans (markedSides): on the answer line what was typed
 * too much, wrong or swapped sits on a solid bar; on the expected line the missing character sits in a dashed box and a
 * replacement in a solid corrected box. The shape carries the mark, so it reads without colour, and the unchanged text
 * stays plain React text. A `segments: null` answer is the two forms side by side, unmarked; an older server without the
 * field keeps the old position-by-position marks from `differences`.
 *   marks        the output of markedSides for this pair
 *   side         'a' (what the child typed) or 'b' (the expected spelling)
 *   text, other  the two forms, for the legacy fallback (this line and the other one)
 *   differences  the old position-by-position marks, used only when the server sent no spans
 */
function MarkedWord({ marks, side, text, other, differences = [], lang }) {
  if (marks.mode === 'legacy') {
    const chars = [...String(text ?? '')];
    const otherLength = [...String(other ?? '')].length;
    return (
      <span className="marked-sentence" lang={lang}>
        {chars.map((ch, i) => {
          if (!differences.includes(i)) return ch;
          // Nothing at this position on the other side: this side is missing it (expected) or has one extra (answer).
          const missing = i >= otherLength;
          return (
            <span key={i} className={`mark mark--${missing ? 'missing' : 'wrong'}`} data-testid="spelling-mark"
              data-side={side} data-kind={missing ? 'missing' : 'wrong'}>
              {ch === ' ' ? '\u00b7' : ch}
            </span>
          );
        })}
      </span>
    );
  }
  const pieces = side === 'b' ? marks.b : marks.a;
  return (
    <span className="marked-sentence" lang={lang}>
      {pieces.map((piece, i) => (piece.kind === 'same' ? (
        <Fragment key={i}>{piece.text}</Fragment>
      ) : (
        <span key={i} className={`mark ${side === 'b' ? (piece.kind === 'missing' ? 'mark--missing' : 'mark--fix') : 'mark--wrong'}`}
          data-testid="spelling-mark" data-side={side} data-kind={piece.kind}>
          {piece.text.replace(/ /g, '\u00b7')}
        </span>
      )))}
    </span>
  );
}

/** A plain way out: the short message, a retry when retrying can help, always a way Home. */
function Problem({ text, errorText, onRetry, onEnd, endBusy = false, testId, notice = false }) {
  return (
    <main className="page" data-testid={testId}>
      <div className="center stack">
        <p className={notice ? 'notice' : 'form-error'} role={notice ? 'status' : 'alert'} data-testid={`${testId}-text`}>{text}</p>
        {errorText && <p className="form-error" role="alert" data-testid={`${testId}-error`}>{errorText}</p>}
        {onRetry && <Button onClick={onRetry} data-testid={`${testId}-retry`}>{t('app.retry')}</Button>}
        {onEnd && (
          <Button variant="secondary" disabled={endBusy} onClick={onEnd} data-testid={`${testId}-end`}>
            {t('spelling.endRound')}
          </Button>
        )}
        <Link to="/" className="btn btn--secondary" data-testid={`${testId}-home`}>{t('lesson.backHome')}</Link>
      </div>
    </main>
  );
}

/**
 * The end of a round: its result, and the family board the captain asked for (nothing is awarded, this is practice).
 * A round ended early settles nothing, so it carries a neutral note, the score it did earn as practice, and Home as its
 * only way on: no board, no another-round, nothing to celebrate.
 */
function Finish({ result, orient = null }) {
  const ended = result.outcome === 'ended_early';
  const scored = !ended || result.answered > 0;
  const heading = useRef(null);
  useOrientationFocus(heading, orient);
  return (
    <main className="page done-page" data-testid="spelling-done" data-run-id={result.runId} data-outcome={result.outcome}>
      <div className="done-hero">
        <h1 ref={heading} tabIndex={-1}>{ended ? t('spelling.endedTitle') : t('spelling.doneTitle')}</h1>
        {ended && <p className="done-line" data-testid="spelling-done-note">{t('spelling.endedNote')}</p>}
        {scored && (
          <p className="done-line" data-testid="spelling-done-score" data-correct={result.correct} data-answered={result.answered}>
            {singleWordRight(result)
              ? t('spelling.doneScoreOne')
              : t('spelling.doneScore', { correct: result.correct, answered: result.answered })}
          </p>
        )}
      </div>
      <div className="stack">
        {!ended && <Link to="/family?view=spelling" className="btn btn--big btn--block" data-testid="spelling-family-link">{t('spelling.doneFamily')}</Link>}
        {!ended && <Link to="/spelling" className="btn btn--secondary btn--big btn--block" data-testid="spelling-again">{t('spelling.doneAgain')}</Link>}
        <Link to="/" className="btn btn--secondary btn--big btn--block" data-testid="spelling-done-home">{t('lesson.backHome')}</Link>
      </div>
    </main>
  );
}

/** /spelling without a run: what is waiting, then the start (or resume) tap — the gesture that unlocks audio. */
function Start() {
  const navigate = useNavigate();
  const [summary, setSummary] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [packsOpen, setPacksOpen] = useState(false);
  const [typeFocus, setTypeFocus] = useState(false); // „Beim Start direkt ins Antwortfeld tippen“ — unchecked by choice
  const gesture = useRef('keyboard'); // the last real gesture here: a touch start asks for no focus afterwards
  const alive = useRef(true);
  // The offer is for a real keyboard: a phone gets no checkbox whose only effect would be a keyboard over the word.
  const keyboardScreen = window.matchMedia?.('(hover: hover) and (pointer: fine)').matches ?? false;

  useEffect(() => {
    alive.current = true; // StrictMode runs the effect twice: the second run must re-arm the guard
    return () => { alive.current = false; };
  }, []);

  const load = useCallback(() => {
    setSummary(null);
    setError(null);
    getSpellingSummary().then(setSummary).catch((err) => setError(failure(err)));
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  // After the package sheet saved a choice: reload the summary without clearing the old one, so the trigger that
  // opened the sheet stays on the page and keeps its focus while the new numbers arrive.
  const reload = useCallback(() => {
    setError(null);
    getSpellingSummary()
      .then((s) => { if (alive.current) setSummary(s); })
      .catch((err) => { if (alive.current) setError(failure(err)); });
  }, []);
  const onPacksSaved = useCallback(() => {
    setPacksOpen(false);
    reload();
  }, [reload]);

  const start = async () => {
    unlock(); // inside the tap: iOS may not play the first clip otherwise
    setBusy(true);
    setError(null);
    // The wish to type at once counts for a desktop start only: a tap, or a touch with an extra keyboard, never opens
    // the keyboard by itself. It travels as navigation state and nowhere else (a reload or a link carries none).
    const typingFocus = typeFocus && gesture.current !== 'touch' && gesture.current !== 'pen';
    try {
      const { state } = await startSpellingRun();
      if (!alive.current) return; // left the screen while the round was starting: no focus is placed afterwards
      navigate(`/spelling/${state.run.id}`, { replace: true, state: typingFocus ? { typingFocus: true } : null });
    } catch (err) {
      const seen = failure(err);
      // A refusal names a reason the summary on screen no longer matches (a scope changed, the bank moved): the count
      // goes, so nothing stale stays beside the reason.
      if (!alive.current) return;
      if (seen.reason) setSummary(null);
      setError(seen);
      setBusy(false);
    }
  };

  if (!summary && !error) {
    return <main className="page"><div className="center muted" role="status">{t('app.loading')}</div></main>;
  }

  return (
    <main className="page" data-testid="spelling-start">
      <header className="topbar">
        <Link to="/" className="icon-btn" aria-label={t('app.back')} data-testid="spelling-back"><IconClose /></Link>
        <h1>{t('spelling.title')}</h1>
      </header>
      <section className="card stack">
        <p>{t('spelling.intro')}</p>
        {summary && <p className="muted" data-testid="spelling-start-state">{spellingStateLine(summary)}</p>}
        {summary && spellingPracticeLines(summary).length > 0 && (
          <p className="spelling-tile-scope" data-testid="spelling-start-practice">
            {spellingPracticeLines(summary).map((line) => <span key={line} className="muted small scope-line">{line}</span>)}
          </p>
        )}
        {summary && spellingPracticeLines(summary).length === 0 && spellingScopeLines(summary).length > 0 && (
          <p className="spelling-tile-scope" data-testid="spelling-start-scope">
            {spellingScopeLines(summary).map((line) => <span key={line} className="muted small scope-line">{line}</span>)}
          </p>
        )}
        {error && <p className="form-error" role="alert" data-testid="spelling-start-error">{failureText(error)}</p>}
        {summary?.canStart && !error ? (
          <>
            {keyboardScreen && (
              <label className="check" data-testid="spelling-start-typing-focus-label">
                <input type="checkbox" checked={typeFocus} data-testid="spelling-start-typing-focus"
                  onChange={(e) => setTypeFocus(e.target.checked)}
                  onPointerDown={(e) => { gesture.current = e.pointerType; }} />
                {t('spelling.startTypingFocus')}
              </label>
            )}
            <Button size="big" block disabled={busy} onClick={start} data-testid="spelling-start-button"
              onPointerDown={(e) => { gesture.current = e.pointerType; }}>
              {summary.openRun ? t('spelling.resume') : t('spelling.start')}
            </Button>
          </>
        ) : (
          <Button variant="secondary" block onClick={load} data-testid="spelling-start-retry">{t('spelling.retry')}</Button>
        )}
        {summary && (
          <Button variant="secondary" block disabled={busy} onClick={() => setPacksOpen(true)} data-testid="spelling-packs-open"
            onPointerDown={(e) => { gesture.current = e.pointerType; }}>
            {t('spelling.packs.open')}
          </Button>
        )}
        <Link to="/" className="btn btn--secondary btn--block" data-testid="spelling-start-home">{t('lesson.backHome')}</Link>
      </section>
      {packsOpen && summary && (
        <SpellingPacksSheet onClose={() => setPacksOpen(false)} onSaved={onPacksSaved} forNextRound={Boolean(summary.openRun)} />
      )}
    </main>
  );
}

/** /spelling/:runId: one prompt at a time, its correction, then the next; ends with the round's result. */
function Round({ runId }) {
  const { user, setUser } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [state, setState] = useState(null); // the round as the server names it
  const [error, setError] = useState(null); // { offline, reason } of the last request that failed
  const [verdict, setVerdict] = useState(null); // the graded attempt, on screen until Continue
  const [next, setNext] = useState(null); // the round as it stands after that verdict
  const [result, setResult] = useState(null); // a finished round
  const [answer, setAnswer] = useState(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null); // a short line above the prompt (a stale answer, a quiet clip)
  const [audioFailed, setAudioFailed] = useState(false);
  const [inField, setInField] = useState(false); // the verdict arrived while the answer box kept the focus
  const [ending, setEnding] = useState(false); // an end request is on its way
  const [endError, setEndError] = useState(null); // { offline } of the end request that failed
  // The hint's open state belongs to the account (users.show_clue): the round starts from it and a toggle saves it at
  // once. The click applies optimistically; if the save fails, the local state rolls back to the last persisted value
  // (only the latest request may decide, so a late failure never overwrites a newer click). The PATCHes are serialized
  // in click order: two concurrent requests could finish out of order and leave the server, the persisted ref and the
  // UI apart, so the next PATCH starts only after the previous one has settled.
  const [clueOpen, setClueOpen] = useState(user.showClue === true);
  const cluePersisted = useRef(user.showClue === true);
  const clueSave = useRef(0);
  const clueQueue = useRef(Promise.resolve());
  const toggleClue = () => {
    const nextOpen = !clueOpen;
    setClueOpen(nextOpen);
    const seq = (clueSave.current += 1);
    clueQueue.current = clueQueue.current
      .then(() => updateMe({ showClue: nextOpen }))
      .then(({ user: saved }) => {
        cluePersisted.current = saved.showClue === true;
        setUser(saved);
        if (seq === clueSave.current) setClueOpen(saved.showClue === true);
      })
      .catch(() => {
        if (seq !== clueSave.current) return;
        console.warn('Spelling clue preference was not saved; rolling back.');
        setClueOpen(cluePersisted.current);
      });
  };
  const fieldRef = useRef(null); // the answer box itself: the same node for every prompt of the round
  const roundRef = useRef(null); // the round's page; the shared Button forwards no ref, so its controls are found in here
  const { ask, drop, consume, page } = useFocusIntent();

  // The start screen's wish („Beim Start direkt ins Antwortfeld tippen“) arrives as navigation state and only as that:
  // a reload, a bookmark or a shared link carries none, so nothing is focused there. It is read once and wiped from the
  // history entry at once, so a later reload cannot bring it back.
  useEffect(() => {
    if (!location.state?.typingFocus) return;
    ask('field', null);
    navigate(location.pathname, { replace: true, state: null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Show a round: a finished one ends the screen, anything else is the next prompt (or the prompt error panel). */
  const apply = useCallback((round) => {
    if (round.finished) {
      setResult(round.result);
      setState(null);
      return;
    }
    setState(round);
  }, []);

  const load = useCallback(async () => {
    setError(null);
    try {
      apply(await getSpellingRun(runId));
    } catch (err) {
      setError(failure(err));
    }
  }, [apply, runId]);

  useEffect(() => {
    load();
  }, [load]);

  // The tap that opens a round unlocks audio already; after a reload the first tap or key press inside does it.
  // Leaving stops any clip (the player is shared with the rest of the app).
  useEffect(() => {
    const events = ['click', 'pointerup', 'keydown'];
    const onGesture = () => {
      unlock();
      if (isUnlocked()) events.forEach((e) => document.removeEventListener(e, onGesture, { capture: true }));
    };
    events.forEach((e) => document.addEventListener(e, onGesture, { capture: true }));
    return () => {
      events.forEach((e) => document.removeEventListener(e, onGesture, { capture: true }));
      stop();
    };
  }, []);

  // A clip that cannot load: the shared player skips an unplayable clip silently, so its element's error is read here
  // and the screen offers the speakers again.
  useEffect(() => {
    const onError = (event) => {
      if (event.target?.id === 'anzo-audio') setAudioFailed(true);
    };
    document.addEventListener('error', onError, true);
    return () => document.removeEventListener('error', onError, true);
  }, []);

  // Nothing left to answer: the round closes itself (also right after a reload between the last answer and finishing).
  useEffect(() => {
    if (!state || state.finished || state.current || state.promptError || result) return undefined;
    let alive = true;
    setBusy(true);
    completeSpellingRun(runId)
      .then(({ result: finished }) => {
        if (alive) {
          setResult(finished);
          setState(null);
        }
      })
      .catch((err) => {
        if (alive) setError(failure(err));
      })
      .finally(() => {
        if (alive) setBusy(false);
      });
    return () => {
      alive = false;
    };
  }, [state, result, runId]);

  const promptId = state?.current?.promptId;
  // A new prompt resets the „the clip did not load“ note; the focus is not moved with it (see below).
  useEffect(() => {
    if (promptId) setAudioFailed(false);
  }, [promptId]);

  // The focus follows the work, not every server answer: only an action that promised a step moves the focus, and only
  // when the child did not go elsewhere meanwhile. After a check it stays where it was — in the answer box (then Enter
  // goes on), on the Continue button a keyboard check led to, or back on a Check that only its own disabling took.
  useEffect(() => {
    if (verdict) {
      consume('continue', promptId, roundRef.current?.querySelector('[data-testid="spelling-continue"]'));
      return;
    }
    if (!promptId) return;
    consume('field', promptId, fieldRef.current);
    if (!busy) consume('check', promptId, roundRef.current?.querySelector('[data-testid="spelling-check"]'));
  }, [verdict, promptId, busy, consume]);

  // A verdict that arrived with the focus still in the box keeps it there: the strip then says in words that Enter goes
  // on (the same words the status line carries), and the check is over for this word.
  useEffect(() => {
    setInField(Boolean(verdict) && document.activeElement === fieldRef.current);
  }, [verdict]);

  // A panel or a finished round promises nothing: whatever focus an action still had in mind is dropped, not replayed.
  useEffect(() => {
    if (result || state?.promptError || (state && !state.current && !state.finished)) drop();
  }, [result, state, drop]);

  // The four round controls that belong to the task and not to the field: the two word clips, the two sentence clips,
  // Check and Continue. A real primary mouse press on one of them must not take the typing focus out of the answer box —
  // but only while that box has it (a deliberate Tab to a button keeps its own focus behaviour) and never for touch or
  // pen (their synthetic mouse events would match as well). The native click still fires and still plays or submits
  // exactly once: nothing here re-dispatches anything.
  const keepFieldFocus = useCallback((event) => {
    if (!event.isPrimary || event.pointerType !== 'mouse' || event.button !== 0) return;
    if (document.activeElement !== fieldRef.current) return;
    event.preventDefault();
  }, []);

  // A held Enter must not fire the next action a second time (neither the field nor the buttons): one press, one step.
  const ignoreRepeatedEnter = (event) => {
    if (event.key === 'Enter' && event.repeat) event.preventDefault();
  };

  const submit = async ({ keyboardCheck = false } = {}) => {
    if (!answer || busy || verdict || !state?.current) return;
    // the origin of this action, remembered before its state changes: a keyboard check is replaced by the Continue button
    const origin = keyboardCheck ? document.activeElement : null;
    const prompt = state.current.promptId;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const response = await postSpellingAttempt(runId, prompt, answer);
      if (keyboardCheck) ask('continue', prompt, origin); // the check is gone from under the focus: its successor goes there
      setVerdict(response.attempt);
      setNext(response.state);
      playSfx(response.attempt.correct ? 'correct' : 'wrong');
    } catch (err) {
      const problem = failure(err);
      if (problem.reason === 'card_not_found') {
        // The pinned card is gone: read the round, which names this same dead end as its prompt error.
        setAnswer(null);
        await load();
      } else if (problem.reason === 'prompt_stale' || problem.reason === 'run_finished') {
        // The round moved on (another tab, an answer that did arrive): read it and answer what it names now.
        setAnswer(null);
        setNotice(t('spelling.stale'));
        await load();
      } else {
        // An inline error keeps the answer and the focus; a check the keyboard started comes back enabled, and its focus
        // went with the disabling, so it takes it back (the alternative would be leaving the child on a body).
        if (keyboardCheck) ask('check', prompt, origin);
        setError(problem);
      }
    } finally {
      setBusy(false);
    }
  };

  // The way out of a prompt that cannot be served: end the round. Nothing is awarded; a repeat answers with the stored
  // outcome, so a double tap cannot settle anything twice.
  const endRound = async () => {
    if (ending) return;
    setEnding(true);
    setEndError(null);
    try {
      const { result: ended } = await endSpellingRun(runId);
      setResult(ended);
      setState(null);
    } catch (err) {
      setEndError({ offline: !err?.status });
    } finally {
      setEnding(false);
    }
  };

  // On to the next word. The field path needs no focus call at all: undoing readOnly on the same node and emptying it
  // leaves the focus and the caret where the child left them. A Continue the keyboard started is an explicit step to the
  // next task, so the box takes the focus there — once, and only when a fresh answerable prompt really is next.
  const advance = ({ keyboardContinue = false } = {}) => {
    const round = next;
    const target = round && !round.finished ? round.current?.promptId ?? null : null;
    if (keyboardContinue && target) ask('field', target, document.activeElement);
    setVerdict(null);
    setNext(null);
    setAnswer(null);
    setNotice(null);
    setError(null);
    if (round) apply(round);
  };

  if (result) return <Finish result={result} orient={() => mayTakeFocus(page) && !page.current.touch && focusNowhere()} />;
  if (!state && !error) {
    return <main className="page"><div className="center muted" role="status">{t('app.loading')}</div></main>;
  }
  if (!state) {
    return <Problem text={failureText(error)} onRetry={load} testId="spelling-problem" />;
  }
  if (state.promptError) {
    return (
      <Problem text={reasonText(state.promptError)}
        errorText={endError && (endError.offline ? t('app.offline') : t('spelling.endFailed'))}
        onRetry={load} onEnd={endRound} endBusy={ending} testId="spelling-prompt-problem" notice />
    );
  }
  if (!state.current) {
    // The round is being completed; a failure keeps a way forward here.
    return error
      ? <Problem text={failureText(error)} onRetry={load} testId="spelling-problem" />
      : <main className="page"><div className="center muted" role="status">{t('app.loading')}</div></main>;
  }

  const current = state.current;
  // After a check the server's state already counts this answer (and a retry it queued), so the bar moves while the
  // correction is on screen; `state` keeps the card being corrected until Continue applies `next` as the new state.
  const progress = next ?? state;
  const wordNumber = state.answered + 1;
  const autoplay = user.autoplay !== false;
  // The shared listening-and-typing input (ListenType) over this prompt: the word's two clips are its audio, and F2 /
  // Shift+F2 in the answer box replay them (the opt-in of this screen; lessons keep the field without the shortcut).
  const exercise = { id: current.promptId, audio: current.word.audio, audioSlow: current.word.audioSlow };
  // The three phases are named here, not derived from one locked flag: a check on its way freezes the value and stops
  // submit and Enter, the correction lets Enter go on (and nothing else), and everything else is editable.
  const phase = verdict ? 'continue' : busy ? 'busy' : 'editable';
  // The correction strip is cut once, from the spans the server sent (never realigned here): both lines and the one-line
  // hints (a single missing letter, two swapped neighbours, no precise diagnosis at all) come from this one object.
  const marks = verdict && markedSides(verdict.answer ?? '', verdict.expected ?? verdict.answer ?? '', verdict.segments);

  return (
    <LessonAudioContext.Provider value={{ track: current.lang, wordAudio: {}, autoplay, texts: {} }}>
      <main ref={roundRef} className="page" data-testid="spelling" data-run-id={state.run.id} data-answered={progress.answered} data-total={progress.total}>
        <header className="topbar">
          <Link to="/" className="icon-btn" aria-label={t('spelling.quit')} data-testid="spelling-quit" onClick={() => stop()}>
            <IconClose />
          </Link>
          <h1>{t('spelling.title')}</h1>
        </header>

        <ProgressBar value={progress.answered} max={progress.total}
          label={t('spelling.progressLabel', { n: wordNumber, total: progress.total })} />
        <p className="question-step-label" data-testid="spelling-progress">
          {t('spelling.progress', { n: wordNumber, total: progress.total })}
        </p>

        <section className="card stack">
          <p className="ex-prompt">{t('spelling.hearPrompt')}</p>
          <ListenType exercise={exercise} answer={answer} onAnswer={setAnswer} onSubmit={submit}
            onContinue={() => advance()} phase={phase} inputRef={fieldRef} onControlPointerDown={keepFieldFocus}
            track={current.lang} audioShortcuts />
          {current.sentence && (
            <div className="row" data-testid="spelling-sentence">
              <span className="muted small">{t('spelling.sentence')}</span>
              <SpeakerButton url={current.sentence.audio} label={t('spelling.sentencePlay')} testId="spelling-sentence-play"
                onPointerDown={keepFieldFocus} />
              <SpeakerButton url={current.sentence.audioSlow} slow label={t('audio.playSlow')} testId="spelling-sentence-slow"
                onPointerDown={keepFieldFocus} />
            </div>
          )}
          {current.clue && (
            <SpellingClue key={current.promptId} text={current.clue} open={clueOpen} onToggle={toggleClue}
              onPointerDown={keepFieldFocus} onKeyDown={ignoreRepeatedEnter} />
          )}
          {audioFailed && <p className="result-note" data-testid="spelling-audio-failed">{t('spelling.audioFailed')}</p>}
          {notice && <p className="notice" data-testid="spelling-notice">{notice}</p>}
          {error && <p className="form-error" role="alert" data-testid="spelling-error">{failureText(error)}</p>}
          {!verdict && (
            <Button size="big" block data-testid="spelling-check" disabled={!answer || busy}
              onPointerDown={keepFieldFocus} onKeyDown={ignoreRepeatedEnter}
              onClick={(event) => submit({ keyboardCheck: event.detail === 0 })}>
              {t('lesson.check')}
            </Button>
          )}
        </section>

        {verdict && (
          <section className="card stack" data-testid="spelling-feedback" data-result={verdict.correct ? 'correct' : 'wrong'}
            aria-live="polite">
            <p className="result-title" data-testid="spelling-verdict">
              {verdict.correct ? <IconCheck /> : <IconCross />}
              {verdict.correct ? t('lesson.correct') : t('lesson.wrong')}
            </p>
            <p className="result-detail" data-testid="spelling-answer">
              {t('spelling.youWrote')}{' '}
              <MarkedWord marks={marks} side="a" lang={current.lang} text={verdict.answer}
                other={verdict.expected ?? verdict.answer} differences={verdict.differences} />
            </p>
            {!verdict.correct && (
              <p className="result-detail" data-testid="spelling-expected">
                {t('spelling.correctSpelling')}{' '}
                <MarkedWord marks={marks} side="b" lang={current.lang} text={verdict.expected}
                  other={verdict.answer} differences={verdict.differences} />
              </p>
            )}
            {!verdict.correct && marks.oneMissing && (
              <p className="result-note" data-testid="spelling-missing-letter"
                data-letter-kind={marks.oneMissing.isLetter ? 'letter' : 'character'}>
                {marks.oneMissing.isLetter
                  ? t('spelling.oneLetterMissing', { letter: marks.oneMissing.char })
                  : t('spelling.oneCharacterMissing', { letter: marks.oneMissing.char })}
              </p>
            )}
            {!verdict.correct && marks.swapped && (
              <p className="result-note" data-testid="spelling-swapped">{t('spelling.swappedNeighbours')}</p>
            )}
            {!verdict.correct && marks.mode === 'plain' && (
              <p className="result-note" data-testid="spelling-no-exact">{t('spelling.noExactSpot')}</p>
            )}
            {!verdict.correct && (
              <p className="result-note" data-testid="spelling-returns">
                {missComesBack(verdict, state, next) ? t('lesson.comesBack') : t('spelling.notBack')}
              </p>
            )}
            {marks.mode !== 'plain' && <p className="visually-hidden">{t('spelling.marked')}</p>}
            <Button variant={verdict.correct ? 'success' : 'error'} size="big" block data-testid="spelling-continue"
              disabled={busy} onPointerDown={keepFieldFocus} onKeyDown={ignoreRepeatedEnter}
              onClick={(event) => advance({ keyboardContinue: event.detail === 0 })}>
              {t('lesson.continue')}
            </Button>
            {inField && <p className="field-help" data-testid="spelling-continue-hint">{t('spelling.feedbackEnter')}</p>}
          </section>
        )}
      </main>
    </LessonAudioContext.Provider>
  );
}

export default function Spelling() {
  const { runId } = useParams();
  return runId ? <Round key={runId} runId={runId} /> : <Start />;
}

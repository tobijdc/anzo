import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext.jsx';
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
import { spellingScopeLines, spellingStateLine } from '../components/SpellingTile.jsx';
import { missComesBack, singleWordRight } from '../lib/spellingFeedback.js';
import ListenType from '../exercises/ListenType.jsx';

// /spelling: the side door to spelling. No course, no lesson programme: a round starts, the child hears a word and
// types it, sees the correction letter by letter, and finishes. /spelling/:runId is the round itself, so a reload
// continues where the round stood (the server owns the state; the URL only names the run).

const REASONS = [
  'no_bank', 'no_scope_words', 'nothing_due', 'no_cards', 'run_finished', 'run_not_found', 'audio_missing', 'card_missing', 'card_not_found',
];

/** A short line for a server refusal (the documented error codes) or for a failure that is not one. */
const reasonText = (reason) => (REASONS.includes(reason) ? t(`spelling.reason.${reason}`) : t('spelling.loadFailed'));

/** A failed request: the server's own reason, or no connection at all (err.status is absent). */
const failure = (err) => ({ offline: !err?.status, reason: err?.body?.error ?? null });
const failureText = (error) => (error.offline ? t('app.offline') : reasonText(error.reason));

/**
 * A word with the characters that differ marked: a wrong or extra one sits on a solid bar, a missing one in a dashed
 * box. The shape carries the mark, so it reads without colour; the caller says in words that letters differ.
 *   text, other  the two forms being compared (either side of the answer)
 *   differences  zero-based code-point positions that differ, as the server sends them
 */
function MarkedWord({ text, other, differences = [] }) {
  const chars = [...String(text ?? '')];
  const otherLength = [...String(other ?? '')].length;
  return (
    <span className="marked-sentence">
      {chars.map((ch, i) => {
        if (!differences.includes(i)) return ch;
        // Nothing at this position on the other side: this side is missing it (expected) or has one extra (answer).
        const missing = i >= otherLength;
        return (
          <span key={i} className={`mark mark--${missing ? 'missing' : 'wrong'}`} data-testid="spelling-mark"
            data-kind={missing ? 'missing' : 'wrong'}>
            {ch === ' ' ? '\u00b7' : ch}
          </span>
        );
      })}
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
function Finish({ result }) {
  const ended = result.outcome === 'ended_early';
  const scored = !ended || result.answered > 0;
  return (
    <main className="page done-page" data-testid="spelling-done" data-run-id={result.runId} data-outcome={result.outcome}>
      <div className="done-hero">
        <h1>{ended ? t('spelling.endedTitle') : t('spelling.doneTitle')}</h1>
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

  const load = useCallback(() => {
    setSummary(null);
    setError(null);
    getSpellingSummary().then(setSummary).catch((err) => setError(failure(err)));
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const start = async () => {
    unlock(); // inside the tap: iOS may not play the first clip otherwise
    setBusy(true);
    setError(null);
    try {
      const { state } = await startSpellingRun();
      navigate(`/spelling/${state.run.id}`, { replace: true });
    } catch (err) {
      const seen = failure(err);
      // A refusal names a reason the summary on screen no longer matches (a scope changed, the bank moved): the count
      // goes, so nothing stale stays beside the reason.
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
        {summary && spellingScopeLines(summary).length > 0 && (
          <p className="spelling-tile-scope" data-testid="spelling-start-scope">
            {spellingScopeLines(summary).map((line) => <span key={line} className="muted small scope-line">{line}</span>)}
          </p>
        )}
        {error && <p className="form-error" role="alert" data-testid="spelling-start-error">{failureText(error)}</p>}
        {summary?.canStart && !error ? (
          <Button size="big" block disabled={busy} onClick={start} data-testid="spelling-start-button">
            {summary.openRun ? t('spelling.resume') : t('spelling.start')}
          </Button>
        ) : (
          <Button variant="secondary" block onClick={load} data-testid="spelling-start-retry">{t('app.retry')}</Button>
        )}
        <Link to="/" className="btn btn--secondary btn--block" data-testid="spelling-start-home">{t('lesson.backHome')}</Link>
      </section>
    </main>
  );
}

/** /spelling/:runId: one prompt at a time, its correction, then the next; ends with the round's result. */
function Round({ runId }) {
  const { user } = useAuth();
  const [state, setState] = useState(null); // the round as the server names it
  const [error, setError] = useState(null); // { offline, reason } of the last request that failed
  const [verdict, setVerdict] = useState(null); // the graded attempt, on screen until Continue
  const [next, setNext] = useState(null); // the round as it stands after that verdict
  const [result, setResult] = useState(null); // a finished round
  const [answer, setAnswer] = useState(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null); // a short line above the prompt (a stale answer, a quiet clip)
  const [audioFailed, setAudioFailed] = useState(false);
  const [ending, setEnding] = useState(false); // an end request is on its way
  const [endError, setEndError] = useState(null); // { offline } of the end request that failed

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
  // After the correction, the Continue button takes the focus (it is where the eye and the thumb go); on the next
  // prompt the input does, so the keyboard is up again.
  useEffect(() => {
    if (verdict) {
      document.querySelector('[data-testid="spelling-continue"]')?.focus();
      return;
    }
    if (promptId) {
      setAudioFailed(false);
      document.querySelector('#listen-input')?.focus();
    }
  }, [verdict, promptId]);

  const submit = async () => {
    if (!answer || busy || verdict || !state?.current) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const response = await postSpellingAttempt(runId, state.current.promptId, answer);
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

  const advance = () => {
    const round = next;
    setVerdict(null);
    setNext(null);
    setAnswer(null);
    setNotice(null);
    setError(null);
    if (round) apply(round);
  };

  if (result) return <Finish result={result} />;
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
  const autoplay = user.autoplay !== false;
  // The shared listening-and-typing input (ListenType) over this prompt: the word's two clips are its audio.
  const exercise = { id: current.promptId, audio: current.word.audio, audioSlow: current.word.audioSlow };

  return (
    <LessonAudioContext.Provider value={{ track: current.lang, wordAudio: {}, autoplay, texts: {} }}>
      <main className="page" data-testid="spelling" data-run-id={state.run.id} data-answered={state.answered} data-total={state.total}>
        <header className="topbar">
          <Link to="/" className="icon-btn" aria-label={t('spelling.quit')} data-testid="spelling-quit" onClick={() => stop()}>
            <IconClose />
          </Link>
          <h1>{t('spelling.title')}</h1>
        </header>

        <ProgressBar value={state.answered} max={state.total}
          label={t('spelling.progressLabel', { n: state.answered + 1, total: state.total })} />
        <p className="question-step-label" data-testid="spelling-progress">
          {t('spelling.progress', { n: state.answered + 1, total: state.total })}
        </p>

        <section className="card stack">
          <p className="ex-prompt">{t('spelling.hearPrompt')}</p>
          <ListenType exercise={exercise} answer={answer} onAnswer={setAnswer} onSubmit={submit}
            locked={Boolean(verdict) || busy} track={current.lang} />
          {current.sentence && (
            <div className="row" data-testid="spelling-sentence">
              <span className="muted small">{t('spelling.sentence')}</span>
              <SpeakerButton url={current.sentence.audio} label={t('spelling.sentencePlay')} testId="spelling-sentence-play" />
              <SpeakerButton url={current.sentence.audioSlow} slow label={t('audio.playSlow')} testId="spelling-sentence-slow" />
            </div>
          )}
          {audioFailed && <p className="result-note" data-testid="spelling-audio-failed">{t('spelling.audioFailed')}</p>}
          {notice && <p className="notice" data-testid="spelling-notice">{notice}</p>}
          {error && <p className="form-error" role="alert" data-testid="spelling-error">{failureText(error)}</p>}
          {!verdict && (
            <Button size="big" block data-testid="spelling-check" disabled={!answer || busy} onClick={submit}>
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
              <MarkedWord text={verdict.answer} other={verdict.expected ?? verdict.answer} differences={verdict.differences} />
            </p>
            {!verdict.correct && (
              <p className="result-detail" data-testid="spelling-expected">
                {t('spelling.correctSpelling')}{' '}
                <MarkedWord text={verdict.expected} other={verdict.answer} differences={verdict.differences} />
              </p>
            )}
            {!verdict.correct && (
              <p className="result-note" data-testid="spelling-returns">
                {missComesBack(verdict, state, next) ? t('lesson.comesBack') : t('spelling.notBack')}
              </p>
            )}
            <p className="visually-hidden">{t('spelling.marked')}</p>
            <Button variant={verdict.correct ? 'success' : 'error'} size="big" block data-testid="spelling-continue"
              disabled={busy} onClick={advance}>
              {t('lesson.continue')}
            </Button>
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

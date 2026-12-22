import { t } from '../i18n/index.js';
import { play } from '../audio/player.js';
import ListenPlayer from './ListenPlayer.jsx';

/** An open sheet or dialog keeps the keyboard to itself (useSheetFocus moves the focus into it and holds Tab there). */
const dialogOpen = () => Boolean(document.querySelector('[aria-modal="true"]'));

/** IME composition: the candidate window is open or this is the Enter that commits it — never a command. */
const composing = (e) => Boolean(e.nativeEvent?.isComposing) || e.keyCode === 229 || e.key === 'Process';

/**
 * The clip an F2 press in the answer box claims, or null. F2 replays the word, Shift+F2 plays it slowly, and only the
 * two clips the server already sent are used (the speaker's and the turtle's, never a derived URL and no falling back from
 * slow to normal). Any Alt/Ctrl/Meta/AltGraph combination, an already handled event and IME composition stay with the
 * browser. `repeat` marks a held key: the press is still claimed, but the clip is not restarted.
 */
function audioKey(e, exercise, editable) {
  if (!editable || e.key !== 'F2') return null;
  if (e.altKey || e.ctrlKey || e.metaKey || e.getModifierState?.('AltGraph')) return null;
  if (e.defaultPrevented || composing(e) || dialogOpen()) return null;
  const url = e.shiftKey ? exercise.audioSlow : exercise.audio;
  return url ? { url, repeat: e.repeat } : null;
}

// Hear a word or sentence and type it. Graded with a small spelling tolerance for long words.
// `audioShortcuts` is the spelling round's opt-in: F2 / Shift+F2 replay the word without leaving the field. Lessons leave it out.
// `phase` is the same screen's other opt-in, the spelling round's three phases: 'editable' (the way it always is),
// 'busy' (a check is on its way: the value is frozen and neither Enter nor the check does anything) and 'continue'
// (the correction is on screen: the answer stays as it was submitted and Enter goes on to the next word). Outside the
// spelling round the field is disabled while it is locked; there it is only readOnly, so the focus stays in it.
export default function ListenType({
  exercise, answer, onAnswer, onSubmit, locked = false, track, audioShortcuts = false,
  phase = null, inputRef = null, onContinue = null, onControlPointerDown = null,
}) {
  const spelling = phase !== null;
  const isLocked = spelling ? phase !== 'editable' : Boolean(locked);
  const frozen = spelling && isLocked;
  const editable = Boolean(audioShortcuts) && !isLocked;
  // the shortcut is announced only on a card that really has both clips (the speaker and turtle buttons)
  const shortcut = editable && Boolean(exercise.audio) && Boolean(exercise.audioSlow);
  return (
    <>
      <ListenPlayer exercise={exercise} onControlPointerDown={onControlPointerDown} />
      <div className="field">
        <label htmlFor="listen-input" className="visually-hidden">{t('lesson.typeLabel')}</label>
        <input
          ref={inputRef}
          id="listen-input"
          className="input"
          data-testid="listen-input"
          lang={track}
          value={answer || ''}
          placeholder={t('lesson.typeWhatYouHear')}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          enterKeyHint="done"
          readOnly={frozen}
          disabled={!spelling && isLocked}
          aria-keyshortcuts={shortcut ? 'F2 Shift+F2' : undefined}
          onChange={(e) => {
            if (frozen) return; // readOnly already stops the browser; this keeps a programmatic change out too
            onAnswer(e.target.value.trim() ? e.target.value : null);
          }}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return;
            const hit = audioKey(e, exercise, editable);
            if (hit) {
              e.preventDefault();
              if (!hit.repeat) play(hit.url); // synchronously inside the gesture; the player stops the previous clip
              return;
            }
            // a held Enter and the Enter that closes an IME candidate are not a command; busy has no Enter at all
            if (e.key !== 'Enter' || composing(e) || e.repeat) return;
            if (phase === 'continue') onContinue?.();
            else if (!isLocked) onSubmit?.();
          }}
        />
      </div>
    </>
  );
}

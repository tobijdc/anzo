// Inbox → "Copy question": a ready-made question with everything someone needs to judge the exercise the learners
// flagged (to ask a teacher, a native speaker or an assistant for a second opinion). Built from an inbox group
// (server/src/ops/reports.js inboxGroups).
import { getLang, tIn } from '../i18n/index.js';

/** What the child saw, as plain text lines. */
export function shownText(ex, text) {
  if (!ex) return '';
  switch (ex.type) {
    case 'multiple_choice':
      return `${ex.question} — ${text('ops.ask.options')} ${ex.options.join(' / ')}`;
    case 'match_pairs':
      return ex.pairs.map((p) => `${p.left} = ${p.right}`).join('; ');
    case 'build_sentence':
      return `${ex.native} — ${text('ops.ask.tiles')} ${ex.bank.join(' / ')}`;
    case 'fill_blank':
      return `${ex.sentence}${ex.hint ? ` (${text('ops.ask.hint')} ${ex.hint})` : ''}${ex.options ? ` — ${text('ops.ask.options')} ${ex.options.join(' / ')}` : ''}`;
    case 'listen_choose':
      return `${text('ops.ask.audioOnly')}${ex.options ? ` — ${text('ops.ask.options')} ${ex.options.join(' / ')}` : ''}`;
    case 'listen_type':
      return text('ops.ask.audioOnly');
    default:
      return ex.type;
  }
}

const answerOf = (a, text) => (a == null ? text('ops.ask.noAnswer') : typeof a === 'string' ? a : Array.isArray(a) ? a.join(' ') : JSON.stringify(a));

export function questionText(group) {
  const language = getLang() === 'de' ? 'de' : 'en';
  const text = (key, params) => tIn(language, key, params);
  const targetLanguage = text(`languages.${group.track}`);
  const native = text(`nativeLanguages.${group.native ?? 'nl'}`);
  const who = text(`ops.ask.who.${group.reports.every((r) => r.audience === 'adult') ? 'adult' : 'child'}`);
  const ex = group.seen;
  const lines = [
    text('ops.ask.intro', { language: targetLanguage, native, who, n: group.count }),
    '',
    `${text('ops.ask.type')} ${text(`exerciseTypes.${ex?.type}`)} (${group.exerciseId})`,
    `${text('ops.ask.instruction')} ${ex?.instruction ? text(ex.instruction, { language: targetLanguage }) : '-'}`,
    `${text('ops.ask.shown')} ${shownText(ex, text)}`,
    `${text('ops.ask.correct')} ${group.correctAnswer ?? '-'}`,
  ];
  if (group.current?.heard) lines.push(`${text('ops.ask.heard')} ${group.current.heard}`);
  for (const it of group.items) lines.push(`${text('ops.ask.meaning', { text: it.target, native })} ${it.native}`);
  for (const r of group.reports) {
    lines.push('');
    lines.push(`${text('ops.ask.childAnswer')} ${answerOf(r.childAnswer, text)}${r.childCorrect === false ? ` (${text('ops.ask.markedWrong')})` : r.childCorrect ? ` (${text('ops.ask.markedRight')})` : ''}`);
    lines.push(`${text('ops.ask.reason')} ${text(`ops.inbox.reason.${r.reason}`, { language: targetLanguage, native })}`);
    if (r.note) lines.push(`${text('ops.ask.note')} ${r.note}`);
  }
  lines.push('', text('ops.ask.question', { language: targetLanguage, native, who }));
  return lines.join('\n');
}

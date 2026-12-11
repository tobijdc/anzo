/** One field-level error under (or beside) the control it belongs to; the id lets that control name it in aria-describedby. */
export default function FieldError({ text, id }) {
  return text ? <p className="field-error" id={id} role="alert">{text}</p> : null;
}

// Request limits shared by the app, the routes and the spelling bank.
//
// express.json counts the request body in UTF-8 bytes. The worst case for one UTF-16 code unit inside a JSON string is
// six bytes (`\u0000` for a control character); a BMP character takes at most three and a surrogate pair two per unit.
// The spelling answer is capped below that worst case, leaving room for the rest of the request, so any bank word the
// parser accepts can actually be submitted and graded.
export const REQUEST_BODY_LIMIT_BYTES = 32 * 1024;
export const REQUEST_BODY_LIMIT = `${REQUEST_BODY_LIMIT_BYTES / 1024}kb`;
export const SPELLING_ANSWER_MAX_CHARS = 5000;

/** true when `answer` is a well-formed string whose trimmed text is short enough to fit the request body as a spelling answer. */
export function spellingAnswerFits(answer) {
  return typeof answer === 'string' && answer.isWellFormed() && answer.trim().length <= SPELLING_ANSWER_MAX_CHARS;
}

// The family screen's two board views (course and spelling): each view owns its own data and its own error, so a
// response always lands in the view that asked for it. A goal save answers with the course board; while the spelling
// view is selected that answer is kept for the course view instead of painting (or clearing) the visible one. Selecting
// a view asks for it again, so a return never shows a spinner nobody will fill. A read is tagged with the save epoch it
// started in, so a GET that captured an older course goal (before or during a PUT) cannot replace the saved board.
// Pure (unit-tested from server/test/family-board-view.test.js).

/** No view has asked yet. __meta is the save epoch; view entries stay { board, failed, request }. */
export const noBoards = () => ({ __meta: { save: 0, saving: false } });

const metaOf = (views) => views.__meta ?? { save: 0, saving: false };

/** A request is current only while no newer request for that view and no newer save started. */
const isCurrent = (views, view, token) => {
  if (!token) return true; // untagged calls (older tests) apply unconditionally
  const meta = metaOf(views);
  return views[view]?.request?.id === token.id
    && (view !== 'course' || (token.save === meta.save && !meta.saving));
};

/** One view's request starts: that view shows its own loading state (its previous board is not this request's answer). */
export const boardRequested = (views, view, token) => ({
  ...views,
  [view]: token ? { board: null, failed: false, request: token } : { board: null, failed: false },
});

/** The board a view's own request answered with, when that request is still current. */
export const boardLoaded = (views, view, board, token) => {
  if (!isCurrent(views, view, token)) return views;
  return { ...views, [view]: token ? { board, failed: false, request: token } : { board, failed: false } };
};

/** A failure of a view's own request: the error belongs to that view alone. */
export const boardFailed = (views, view, token) => {
  if (!isCurrent(views, view, token)) return views;
  return { ...views, [view]: token ? { board: null, failed: true, request: token } : { board: null, failed: true } };
};

/** A goal save starts: bump the epoch so reads that already started cannot land after it, and mark the save pending. */
export const boardSaving = (views) => {
  const meta = metaOf(views);
  return { ...views, __meta: { save: meta.save + 1, saving: true } };
};

/** The goal PUT was accepted: its course board wins, and a read that started during the save stays stale. */
export const boardSaved = (views, view, board) => {
  const meta = metaOf(views);
  return {
    ...views,
    __meta: { save: meta.save + 1, saving: false },
    [view]: { board, failed: false, request: null },
  };
};

/** The goal PUT failed: reads may land again; the caller refetches the view it is showing. */
export const boardSaveFailed = (views) => {
  const meta = metaOf(views);
  return { ...views, __meta: { ...meta, saving: false } };
};

/** The selected view's own state: { board, failed } or undefined while nothing asked yet. */
export const boardView = (views, view) => views[view];

/** The goal field after a board read: the server target unless the admin has an unsaved edit. */
export const goalAfterBoard = (draft, target) => (
  draft.edits === draft.synced ? { ...draft, value: String(target), synced: draft.edits } : draft
);

/** The goal field after an accepted save: the saved target unless the admin typed a newer edit while it was out. */
export const goalAfterSave = (draft, submittedEdits, target) => (
  draft.edits === submittedEdits ? { ...draft, value: String(target), synced: draft.edits } : draft
);

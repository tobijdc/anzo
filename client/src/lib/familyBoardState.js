// The family screen's two board views (course and spelling): each view owns its own data and its own error, so a
// response always lands in the view that asked for it. A goal save answers with the course board; while the spelling
// view is selected that answer is kept for the course view instead of painting (or clearing) the visible one. Selecting
// a view asks for it again, so a return never shows a spinner nobody will fill. Pure (unit-tested from
// server/test/family-board-view.test.js).

/** No view has asked yet. */
export const noBoards = () => ({});

/** One view's request starts: that view shows its own loading state (its previous board is not this request's answer). */
export const boardRequested = (views, view) => ({ ...views, [view]: { board: null, failed: false } });

/** The board a view's own request answered with. */
export const boardLoaded = (views, view, board) => ({ ...views, [view]: { board, failed: false } });

/** A failure of a view's own request: the error belongs to that view alone. */
export const boardFailed = (views, view) => ({ ...views, [view]: { board: null, failed: true } });

/** The selected view's own state: { board, failed } or undefined while nothing asked yet. */
export const boardView = (views, view) => views[view];

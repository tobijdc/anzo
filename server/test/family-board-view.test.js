// The family screen's two board views (client/src/lib/familyBoardState.js): a board response or error belongs to the view
// that asked, so a late goal save can never paint or clear the spelling view, and selecting a view asks for it again.
import { describe, expect, it } from 'vitest';
import {
  boardFailed, boardLoaded, boardRequested, boardView, noBoards,
} from '../../client/src/lib/familyBoardState.js';

const courseBoard = { view: 'course', goal: { target: 500, xp: 120, reached: false }, members: [{ id: 1 }] };
const spellingBoard = { view: 'spelling', goal: null, members: [{ id: 1, xp: 15 }] };

describe('family board views', () => {
  it('a response for the inactive view never overwrites the selected one', () => {
    let views = noBoards();
    views = boardLoaded(boardRequested(views, 'course'), 'course', courseBoard);
    // Save the goal, then switch to spelling: its own GET has answered while the goal PUT is still out.
    views = boardLoaded(boardRequested(views, 'spelling'), 'spelling', spellingBoard);
    // The goal PUT answers with a course board. Tagged as course, it cannot reach the spelling view.
    const saved = { ...courseBoard, goal: { target: 300, xp: 120, reached: false } };
    views = boardLoaded(views, 'course', saved);

    expect(boardView(views, 'spelling')).toEqual({ board: spellingBoard, failed: false });
    expect(boardView(views, 'course')).toEqual({ board: saved, failed: false });
  });

  it('a late course response leaves the spelling view waiting for its own answer, not on a spinner nobody fills', () => {
    let views = boardLoaded(boardRequested(noBoards(), 'course'), 'course', courseBoard);
    views = boardRequested(views, 'spelling'); // the spelling GET is still out
    views = boardLoaded(views, 'course', courseBoard); // the goal PUT answers meanwhile
    expect(boardView(views, 'spelling')).toEqual({ board: null, failed: false });

    // Its own request still lands, and the screen shows that.
    views = boardLoaded(views, 'spelling', spellingBoard);
    expect(boardView(views, 'spelling')).toEqual({ board: spellingBoard, failed: false });
  });

  it('an error belongs to the view that asked, and is cleared by asking again', () => {
    let views = boardFailed(boardRequested(noBoards(), 'spelling'), 'spelling');
    expect(boardView(views, 'spelling')).toEqual({ board: null, failed: true });
    expect(boardView(views, 'course')).toBeUndefined(); // the course view's own state is untouched by spelling's failure

    views = boardRequested(views, 'spelling');
    expect(boardView(views, 'spelling')).toEqual({ board: null, failed: false });
  });

  it('returning to a view asks for that view again instead of showing the previous answer', () => {
    let views = boardLoaded(boardRequested(noBoards(), 'spelling'), 'spelling', spellingBoard);
    views = boardLoaded(boardRequested(views, 'course'), 'course', courseBoard);
    // Switching back starts a fresh request: nothing of the old answer is shown while it is out.
    views = boardRequested(views, 'course');
    expect(boardView(views, 'course')).toEqual({ board: null, failed: false });
    // The course view keeps the spelling view's own answer, so no request is repeated on the wrong view.
    expect(boardView(views, 'spelling')).toEqual({ board: spellingBoard, failed: false });
  });

  it('every view is independent: one failure never removes the other view\u2019s board', () => {
    let views = boardLoaded(boardLoaded(noBoards(), 'course', courseBoard), 'spelling', spellingBoard);
    views = boardFailed(views, 'spelling');
    expect(boardView(views, 'course')).toEqual({ board: courseBoard, failed: false });
    expect(boardView(views, 'spelling')).toEqual({ board: null, failed: true });
  });
});

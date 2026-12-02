// The family screen's two board views (client/src/lib/familyBoardState.js): a board response or error belongs to the view
// that asked, so a late goal save can never paint or clear the spelling view, and selecting a view asks for it again.
import { describe, expect, it } from 'vitest';
import {
  boardFailed, boardLoaded, boardRequested, boardSaveFailed, boardSaved, boardSaving, boardView, goalAfterBoard,
  goalAfterSave, noBoards,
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

describe('a goal save and a same-view read', () => {
  const token = (id, save) => ({ id, save });
  const loadedCourse = () => {
    const mine = token(1, 0);
    return boardLoaded(boardRequested(noBoards(), 'course', mine), 'course', courseBoard, mine);
  };
  const saved = { ...courseBoard, goal: { target: 600, xp: 120, reached: false } };

  it('a GET that read the old goal before the PUT cannot replace the saved board', () => {
    const before = token(1, 0);
    let views = boardRequested(loadedCourse(), 'course', before); // returning to Course starts this read
    views = boardSaving(views); // the PUT is now outstanding
    views = boardSaved(views, 'course', saved); // the PUT succeeds first
    views = boardLoaded(views, 'course', courseBoard, before); // the old GET lands last
    expect(boardView(views, 'course')).toEqual({ board: saved, failed: false, request: null });
  });

  it('a GET that started during the PUT cannot replace the saved board either', () => {
    let views = boardSaving(loadedCourse());
    const during = token(2, 1);
    views = boardRequested(views, 'course', during); // leave and return while the PUT is out
    views = boardLoaded(views, 'course', courseBoard, during); // it answers before the PUT: ignored
    expect(boardView(views, 'course')).toEqual({ board: null, failed: false, request: during });
    views = boardSaved(views, 'course', saved);
    views = boardLoaded(views, 'course', courseBoard, during); // and its late twin cannot land after it
    expect(boardView(views, 'course')).toEqual({ board: saved, failed: false, request: null });
  });

  it('a spelling GET remains valid while a course goal save is outstanding', () => {
    const spelling = token(1, 0);
    let views = boardRequested(loadedCourse(), 'spelling', spelling);
    views = boardSaving(views);
    views = boardLoaded(views, 'spelling', spellingBoard, spelling);
    expect(boardView(views, 'spelling')).toEqual({ board: spellingBoard, failed: false, request: spelling });
  });

  it('a GET started after the save lands normally', () => {
    let views = boardSaved(boardSaving(loadedCourse()), 'course', saved);
    const fresh = token(3, 2);
    views = boardLoaded(boardRequested(views, 'course', fresh), 'course', { ...saved, members: [] }, fresh);
    expect(boardView(views, 'course')).toEqual({ board: { ...saved, members: [] }, failed: false, request: fresh });
  });

  it('a failed save lets a read land again', () => {
    let views = boardSaving(loadedCourse());
    const during = token(2, 1);
    views = boardRequested(views, 'course', during);
    views = boardSaveFailed(views);
    views = boardLoaded(views, 'course', courseBoard, during);
    expect(boardView(views, 'course')).toEqual({ board: courseBoard, failed: false, request: during });
  });

  it('reconciles the goal field from the saved or read target without overwriting a newer edit', () => {
    const clean = { value: '600', edits: 1, synced: 0 };
    expect(goalAfterSave(clean, 1, 600)).toEqual({ value: '600', edits: 1, synced: 1 });

    const edited = { value: '650', edits: 2, synced: 0 };
    expect(goalAfterSave(edited, 1, 600)).toBe(edited);

    expect(goalAfterBoard({ value: '', edits: 0, synced: 0 }, 500)).toEqual({ value: '500', edits: 0, synced: 0 });
    expect(goalAfterBoard(edited, 500)).toBe(edited);
  });
});

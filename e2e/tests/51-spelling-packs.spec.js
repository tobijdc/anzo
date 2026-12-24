// Spelling packages (B2 client): the grade-choice sheet on /spelling's start screen, its draft/apply flow, the stale and
// unavailable paths, focus return, an open round, and the admin readback/reset. The live test server has no spelling
// bank, so every spelling request is mocked through page.route with the documented shapes; no test writes to the test
// database except through the mocked admin PATCH (which never reaches the server).
import { test, expect } from '@playwright/test';
import { ADMIN_LANG, adminUsers, loginAdmin, loginChild, t } from './helpers.js';

const ALLOWED = 1204;
const RUN_ID = 4242;
const STARTED = '2026-09-01T08:00:00.000Z';
const PACK_DEFS = [
  { key: 'p7m', words: 109, practised: 20 },
  { key: 'p2v', words: 221, practised: 0 },
  { key: 'k4q', words: 299, practised: 5 },
  { key: 'r9x', words: 419, practised: 0 },
  { key: 'm3t', words: 156, practised: 0 },
  { key: 'v8n', words: 0, practised: 0 }, // a package with no words stays listed but cannot be ticked
];

function packView(mode = 'all', keys = [], version = 'v1') {
  const selected = new Set(mode === 'selected' ? keys : []);
  return {
    mode,
    canChoose: true,
    version,
    allowedWords: ALLOWED,
    packs: PACK_DEFS.map((pack) => ({
      key: pack.key,
      titleKey: `spelling.pack.${pack.key}`,
      words: pack.words,
      practised: pack.practised,
      selected: selected.has(pack.key),
    })),
  };
}

const allSummary = () => ({
  bank: { published: true, words: ALLOWED }, due: 2, fresh: 3, openRun: null, canStart: true, reason: null,
});

/** One stand-in for the whole /api/spelling/** surface this spec touches, recording GETs and PUT bodies. */
async function serveSpelling(page, state) {
  await page.route('**/api/spelling/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const json = (status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (path === '/api/spelling/summary') return json(200, state.summary);
    if (path === '/api/spelling/packs' && req.method() === 'GET') {
      state.gets += 1;
      if (state.getError) return json(503, { error: 'packs_unavailable' });
      return json(200, state.view);
    }
    if (path === '/api/spelling/packs/selection' && req.method() === 'PUT') {
      const body = req.postDataJSON();
      state.puts.push(body);
      if (state.putError) return json(state.putError.status, state.putError.body);
      const version = `v${state.puts.length + 1}`;
      if (body.mode === 'selected') {
        const chosen = PACK_DEFS.filter((pack) => body.keys.includes(pack.key));
        state.view = packView('selected', body.keys, version);
        state.summary = {
          ...state.summary,
          practice: {
            words: chosen.reduce((sum, pack) => sum + pack.words, 0),
            practised: chosen.reduce((sum, pack) => sum + pack.practised, 0),
            canChoose: true,
            packCount: body.keys.length,
          },
        };
      } else {
        state.view = packView('all', [], version);
        const { practice, ...rest } = state.summary; // eslint-disable-line no-unused-vars
        state.summary = rest;
      }
      return json(200, state.view);
    }
    return json(404, { error: 'not_found' });
  });
  return state;
}

const newState = (overrides = {}) => ({
  summary: allSummary(), view: packView(), gets: 0, puts: [], getError: false, putError: null, ...overrides,
});

const previewOf = (classes, words) => `${t(classes === 1 ? 'spelling.packs.previewClassesOne' : 'spelling.packs.previewClasses', 'nl', { n: classes })} · ${t(words === 1 ? 'spelling.packs.wordsOne' : 'spelling.packs.words', 'nl', { n: words })}`;
const practiceLine = (classes, words) => `${t(classes === 1 ? 'spelling.packs.previewClassesOne' : 'spelling.packs.previewClasses', 'nl', { n: classes })} · ${t(words === 1 ? 'spelling.practice.wordsOne' : 'spelling.practice.words', 'nl', { n: words })}`;

test.describe.serial('spelling grade choice', () => {
  test('opens from the start screen, edits a draft and applies the fixed choice', async ({ page }) => {
    await loginChild(page, 'kid1');
    const state = newState();
    await serveSpelling(page, state);
    await page.goto('/spelling');
    const trigger = page.getByTestId('spelling-packs-open');
    await expect(trigger).toHaveText(t('spelling.packs.open', 'nl'));
    await trigger.click();

    const sheet = page.getByTestId('spelling-packs-sheet');
    await expect(sheet).toBeVisible();
    await expect(sheet).toHaveAttribute('role', 'dialog');
    await expect(sheet).toHaveAttribute('aria-modal', 'true');
    await expect(page.locator('#spelling-packs-title')).toHaveText(t('spelling.packs.title', 'nl'));
    await expect(page.getByTestId('spelling-packs-mode-all')).toBeChecked();
    await expect(page.getByTestId('spelling-packs-all-words'))
      .toHaveText(t('spelling.packs.allWords', 'nl', { n: ALLOWED }));
    await expect(page.getByTestId('spelling-packs-help')).toHaveText(t('spelling.packs.modeHelp', 'nl'));

    // Switching to the fixed choice preselects every package that has words, never the 0-word package and never empty.
    await page.getByTestId('spelling-packs-mode-selected').click();
    await expect(page.getByTestId('spelling-pack-check-p7m')).toBeChecked();
    await expect(page.getByTestId('spelling-pack-check-m3t')).toBeChecked();
    const emptyPack = page.getByTestId('spelling-pack-check-v8n');
    await expect(emptyPack).not.toBeChecked();
    await expect(emptyPack).toBeDisabled();
    await expect(page.getByTestId('spelling-pack-v8n')).toContainText(t('spelling.packs.noWords', 'nl'));
    // Practised is shown only when > 0.
    await expect(page.getByTestId('spelling-pack-p7m'))
      .toContainText(t('spelling.packs.practised', 'nl', { practised: 20, words: 109 }));
    await expect(page.getByTestId('spelling-pack-p2v')).not.toContainText(t('spelling.packs.practised', 'nl', { practised: 0, words: 221 }));
    await expect(page.getByTestId('spelling-pack-p7m')).toContainText(t('spelling.pack.p7m', 'nl'));

    // Keep classes 1..3 only: the live preview sums 109 + 221 + 299.
    await page.getByTestId('spelling-pack-check-r9x').click();
    await page.getByTestId('spelling-pack-check-m3t').click();
    await expect(page.getByTestId('spelling-packs-preview')).toHaveText(previewOf(3, 629));

    await page.getByTestId('spelling-packs-apply').click();
    await expect(sheet).toHaveCount(0);
    expect(state.puts).toEqual([{ mode: 'selected', keys: ['p7m', 'p2v', 'k4q'], version: 'v1' }]);
    // The summary is reloaded without emptying the start screen: the new effective numbers appear.
    await expect(page.getByTestId('spelling-start-practice')).toContainText(practiceLine(3, 629));
    await expect(trigger).toBeVisible();
  });

  test('keeps the last active tick set, explains why, and expands the remaining packages', async ({ page }) => {
    await loginChild(page, 'kid1');
    const state = newState({
      view: packView('selected', ['p7m', 'p2v'], 'v1'),
      summary: { ...allSummary(), practice: { words: 330, practised: 20, canChoose: true, packCount: 2 } },
    });
    await serveSpelling(page, state);
    await page.goto('/spelling');
    await page.getByTestId('spelling-packs-open').click();
    await expect(page.getByTestId('spelling-packs-mode-selected')).toBeChecked();
    const p7m = page.getByTestId('spelling-pack-check-p7m');
    const p2v = page.getByTestId('spelling-pack-check-p2v');
    await expect(p7m).toBeChecked();
    await expect(p7m).not.toBeDisabled();

    await p2v.click();
    await expect(p7m).toBeChecked();
    await expect(p7m).toBeDisabled();
    await expect(page.getByTestId('spelling-packs-last-hint')).toHaveText(t('spelling.packs.lastChoice', 'nl'));

    // Adding another class frees the last tick again; the add button reports its expanded state.
    const add = page.getByTestId('spelling-packs-add');
    await expect(add).toHaveText(t('spelling.packs.add', 'nl'));
    await expect(add).toHaveAttribute('aria-expanded', 'false');
    await add.click();
    await expect(add).toHaveAttribute('aria-expanded', 'true');
    await page.getByTestId('spelling-pack-check-k4q').check();
    await expect(p7m).not.toBeDisabled();
    expect(state.puts).toEqual([]);
  });

  test('a stored package that ran out of words is left out of the draft and never blocks saving', async ({ page }) => {
    await loginChild(page, 'kid1');
    const state = newState({ view: packView('selected', ['p7m', 'v8n'], 'v1') });
    await serveSpelling(page, state);
    await page.goto('/spelling');
    await page.getByTestId('spelling-packs-open').click();
    const emptyPack = page.getByTestId('spelling-pack-check-v8n');
    await expect(page.getByTestId('spelling-pack-check-p7m')).toBeChecked();
    await expect(emptyPack).not.toBeChecked();
    await expect(emptyPack).toBeDisabled();
    await expect(page.getByTestId('spelling-packs-preview')).toHaveText(previewOf(1, 109));
    await page.getByTestId('spelling-packs-apply').click();
    await expect(page.getByTestId('spelling-packs-sheet')).toHaveCount(0);
    expect(state.puts).toEqual([{ mode: 'selected', keys: ['p7m'], version: 'v1' }]);

    // The only stored package ran out of words: the others are offered at once and Apply waits for one of them.
    state.view = packView('selected', ['v8n'], 'v2');
    await page.getByTestId('spelling-packs-open').click();
    await expect(emptyPack).not.toBeChecked();
    await expect(emptyPack).toBeDisabled();
    await expect(page.getByTestId('spelling-packs-last-hint')).toHaveText(t('spelling.packs.lastChoice', 'nl'));
    await expect(page.getByTestId('spelling-packs-apply')).toBeDisabled();
    await page.getByTestId('spelling-pack-check-k4q').check();
    await page.getByTestId('spelling-packs-apply').click();
    await expect(page.getByTestId('spelling-packs-sheet')).toHaveCount(0);
    expect(state.puts[1]).toEqual({ mode: 'selected', keys: ['k4q'], version: 'v2' });
  });

  test('a 409 selection_stale shows the message, reloads the fresh view, drops the draft and never saves again', async ({ page }) => {
    await loginChild(page, 'kid1');
    const state = newState();
    await serveSpelling(page, state);
    await page.goto('/spelling');
    await page.getByTestId('spelling-packs-open').click();
    await page.getByTestId('spelling-packs-mode-selected').click();
    await page.getByTestId('spelling-pack-check-r9x').click();
    await page.getByTestId('spelling-pack-check-m3t').click();
    await expect(page.getByTestId('spelling-packs-preview')).toHaveText(previewOf(3, 629));

    // Elsewhere the choice/release changed: the server refuses with 409 and a fresh read would name classes 1 and 2.
    state.putError = { status: 409, body: { error: 'selection_stale' } };
    state.view = packView('selected', ['p7m', 'p2v'], 'v2');
    await page.getByTestId('spelling-packs-apply').click();

    await expect(page.getByTestId('spelling-packs-error')).toHaveText(t('spelling.packs.stale', 'nl'));
    await expect.poll(() => state.gets).toBeGreaterThanOrEqual(2);
    await expect(page.getByTestId('spelling-packs-sheet')).toBeVisible();
    // The fresh view replaces the 3-class draft with its own 2-class selection; nothing is applied automatically.
    await expect(page.getByTestId('spelling-packs-preview')).toHaveText(previewOf(2, 330));
    await expect(page.getByTestId('spelling-pack-check-p7m')).toBeChecked();
    await expect(page.getByTestId('spelling-pack-check-p2v')).toBeChecked();
    await expect(page.getByTestId('spelling-pack-k4q')).toHaveCount(0);
    expect(state.puts).toHaveLength(1);
  });

  test('a 503 packs_unavailable on opening shows the message and Retry loads the view', async ({ page }) => {
    await loginChild(page, 'kid1');
    const state = newState({ getError: true });
    await serveSpelling(page, state);
    await page.goto('/spelling');
    await page.getByTestId('spelling-packs-open').click();
    await expect(page.getByTestId('spelling-packs-error')).toHaveText(t('spelling.reason.packs_unavailable', 'nl'));
    const retry = page.getByTestId('spelling-packs-retry');
    await expect(retry).toHaveText(t('spelling.retry', 'nl'));

    state.getError = false;
    await retry.click();
    await expect(page.getByTestId('spelling-packs-mode-all')).toBeChecked();
    await expect(page.getByTestId('spelling-packs-all-words')).toHaveText(t('spelling.packs.allWords', 'nl', { n: ALLOWED }));
    expect(state.puts).toEqual([]);
  });

  test('Cancel discards the draft without sending a PUT', async ({ page }) => {
    await loginChild(page, 'kid1');
    const state = newState();
    await serveSpelling(page, state);
    await page.goto('/spelling');
    await page.getByTestId('spelling-packs-open').click();
    await page.getByTestId('spelling-packs-mode-selected').click();
    await page.getByTestId('spelling-pack-check-r9x').click();
    await page.getByTestId('spelling-packs-cancel').click();
    await expect(page.getByTestId('spelling-packs-sheet')).toHaveCount(0);
    expect(state.puts).toEqual([]);
    await expect(page.getByTestId('spelling-packs-open')).toBeVisible();
  });

  test('focus moves into the sheet, stays there with Tab and returns to the trigger on Escape', async ({ page }) => {
    await loginChild(page, 'kid1');
    await serveSpelling(page, newState());
    await page.goto('/spelling');
    const trigger = page.getByTestId('spelling-packs-open');
    await trigger.focus();
    await expect(trigger).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('spelling-packs-sheet')).toBeVisible();
    const close = page.getByTestId('spelling-packs-close');
    await expect(close).toBeFocused();
    await expect(page.getByTestId('spelling-packs-mode-all')).toBeVisible();
    // Shift+Tab from the first control wraps to the last one inside the dialog instead of leaving it.
    await page.keyboard.press('Shift+Tab');
    await expect(page.getByTestId('spelling-packs-apply')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('spelling-packs-sheet')).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });

  test('an open round still leads with Continue, while the sheet chooses for the next round', async ({ page }) => {
    await loginChild(page, 'kid1');
    const state = newState({
      summary: {
        bank: { published: true, words: ALLOWED }, due: 0, fresh: 0,
        openRun: { id: RUN_ID, startedAt: STARTED }, canStart: true, reason: null,
      },
    });
    await serveSpelling(page, state);
    await page.goto('/spelling');
    await expect(page.getByTestId('spelling-start-state')).toHaveText(t('spelling.tileResume', 'nl'));
    await expect(page.getByTestId('spelling-start-button')).toHaveText(t('spelling.resume', 'nl'));
    await page.getByTestId('spelling-packs-open').click();
    await expect(page.getByTestId('spelling-packs-next-round')).toHaveText(t('spelling.packs.nextRound', 'nl'));
    await expect(page.getByTestId('spelling-packs-apply')).toBeEnabled();
    await page.getByTestId('spelling-packs-apply').click();
    await expect(page.getByTestId('spelling-packs-sheet')).toHaveCount(0);
    expect(state.puts).toEqual([{ mode: 'all', version: 'v1' }]);
    await expect(page.getByTestId('spelling-start-button')).toHaveText(t('spelling.resume', 'nl'));
    await expect(page.getByTestId('spelling-start-state')).toHaveText(t('spelling.tileResume', 'nl'));
  });

  test('admin sees the stored package choice and resets only it', async ({ page }) => {
    await loginAdmin(page);
    const users = await adminUsers(page);
    const scoped = users.find((u) => u.username === 'kid2');
    expect(scoped).toBeTruthy();
    const baseUser = (await (await page.request.get(`/api/admin/users/${scoped.id}`)).json()).user;
    const scope = { categories: null, focusCardIds: null };
    let practice = { mode: 'selected', packCount: 2, words: 408 };
    const patches = [];
    await page.route('**/api/admin/spelling/categories', (route) => route.fulfill({ status: 200, json: { categories: [] } }));
    await page.route(`**/api/admin/users/${scoped.id}`, async (route) => {
      const request = route.request();
      if (request.method() === 'PATCH') {
        const body = request.postDataJSON();
        patches.push(body);
        if (body?.resetSpellingChoice === true) practice = { mode: 'all', packCount: 0, words: 629 };
        return route.fulfill({
          status: 200,
          json: { user: { ...baseUser, spellingScope: scope }, spellingFocusCards: [], spellingPractice: practice },
        });
      }
      const response = await route.fetch();
      const body = await response.json();
      return route.fulfill({
        response,
        json: { ...body, user: { ...body.user, spellingScope: scope }, spellingFocusCards: [], spellingPractice: practice },
      });
    });

    await page.goto(`/admin/users/${scoped.id}`);
    const line = page.getByTestId('spelling-practice-line');
    await expect(line).toContainText(t('admin.spellingScope.practiceSelected', ADMIN_LANG, { name: baseUser.displayName, n: 2 }));
    await expect(line).toContainText(t('spelling.packs.words', ADMIN_LANG, { n: 408 }));
    const reset = page.getByTestId('reset-spelling-choice');
    await expect(reset).toHaveText(t('admin.spellingScope.resetChoice', ADMIN_LANG));
    await reset.click();
    await expect(page.getByTestId('user-message')).toHaveText(t('admin.spellingScope.resetChoiceDone', ADMIN_LANG));
    expect(patches).toEqual([{ resetSpellingChoice: true }]);
    await expect(page.getByTestId('spelling-practice')).toHaveCount(0);
    await expect(page.getByTestId('reset-spelling-choice')).toHaveCount(0);
  });
});

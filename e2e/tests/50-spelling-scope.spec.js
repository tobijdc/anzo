// The admin sets which spelling categories and focus words one account may practise (Admin → Users → Spelling), for a new
// account as well as an existing one.
//
// The live test server has no spelling bank, so a real scoped write could only name a category or a word that does not
// exist. The spec therefore signs in as the admin for real and mocks only the admin reads/writes it needs — the category
// catalog, the focus-word search and one account's detail/PATCH/POST — while everything else (tracks, the user list, the
// other learner) is the server's. No request in this file writes to the database.
import { test, expect } from '@playwright/test';
import { ADMIN_LANG, adminUsers, loginAdmin, t } from './helpers.js';

const CATALOG = {
  categories: [{ category: 'Klasse 1', words: 3 }, { category: 'Klasse 2', words: 1 }, { category: 'Klasse 4', words: 2 }],
};
const MODES = { all: 'spelling-scope-all', selected: 'spelling-scope-selected' };
const level = (page, category) => page.locator(`input[data-testid="spelling-scope-level"][data-category="${category}"]`);

test('saves spelling grades for one learner without changing the other', async ({ page }) => {
  await loginAdmin(page);
  const users = await adminUsers(page);
  const scoped = users.find((u) => u.username === 'kid2');
  const other = users.find((u) => u.username === 'kid1');
  expect(scoped && other).toBeTruthy();
  const baseUser = (await (await page.request.get(`/api/admin/users/${scoped.id}`)).json()).user;
  expect(baseUser.spellingScope).toEqual({ categories: null, focusCardIds: null });

  const patches = []; // every account PATCH this page sends, with its body
  const writes = []; // every account write no specific mock below expected (registered guard: there must be none)
  let saved = null; // the selection the mocked detail returns from now on
  const pathId = (route) => new URL(route.request().url()).pathname.split('/').pop();
  await page.route('**/api/admin/spelling/categories', (route) => route.fulfill({ status: 200, json: CATALOG }));
  // The guard goes in first, so it has the lowest precedence: the specific mock below still handles its own method and
  // account, while every other write is recorded and aborted instead of reaching the test server with a null scope.
  const guard = (route) => {
    if (route.request().method() === 'GET') return route.fallback();
    writes.push({ method: route.request().method(), url: route.request().url() });
    return route.abort();
  };
  await page.route('**/api/admin/users', guard);
  await page.route('**/api/admin/users/*', guard);
  await page.route(`**/api/admin/users/${scoped.id}`, async (route) => {
    const request = route.request();
    if (request.method() === 'PATCH') {
      const body = request.postDataJSON();
      patches.push({ id: pathId(route), body });
      saved = patches.length === 1 ? ['Klasse 1', 'Klasse 4'] : null;
      return route.fulfill({
        status: 200,
        json: { user: { ...baseUser, displayName: baseUser.displayName, spellingScope: { categories: saved, focusCardIds: null } } },
      });
    }
    const response = await route.fetch();
    const body = await response.json();
    return route.fulfill({ response, json: { ...body, user: { ...body.user, spellingScope: { categories: saved, focusCardIds: null } } } });
  });

  await page.goto(`/admin/users/${scoped.id}`);
  const scope = page.getByTestId('user-spelling-scope');
  await expect(scope).toBeVisible();
  await expect(scope.getByText(t('admin.spellingScope.title', ADMIN_LANG))).toBeVisible();
  // Nothing stored yet: everything is offered, and the catalog's live counts are shown beside each label.
  await expect(page.getByTestId(MODES.all)).toBeChecked();
  await expect(page.getByTestId(MODES.selected)).not.toBeChecked();

  // Selected levels only: the catalog's labels become checkboxes with their live word counts.
  await page.getByTestId(MODES.selected).click();
  await expect(page.getByTestId('spelling-scope-empty')).toHaveText(t('admin.spellingScope.empty', ADMIN_LANG));
  await expect(level(page, 'Klasse 1')).toBeVisible();
  await expect(scope.getByText('Klasse 1 (3)')).toBeVisible();
  await expect(scope.getByText('Klasse 4 (2)')).toBeVisible();
  await expect(page.getByTestId('spelling-scope-next')).toHaveText(t('admin.spellingScope.nextRound', ADMIN_LANG));

  await level(page, 'Klasse 1').check();
  await level(page, 'Klasse 4').check();
  await expect(page.getByTestId('spelling-scope-empty')).toHaveCount(0);
  await page.getByTestId('user-save').click();
  await expect(page.getByTestId('user-message')).toHaveText(t('admin.userSaved', ADMIN_LANG));

  // The patch really carries the selection (and only that change to the scope), the way the API documents it.
  expect(patches).toHaveLength(1);
  expect(patches[0].body.spellingScope).toEqual({ categories: ['Klasse 1', 'Klasse 4'] });
  expect(patches[0].body).toMatchObject({ displayName: baseUser.displayName, role: baseUser.role });
  await expect(level(page, 'Klasse 1')).toBeChecked();
  await expect(level(page, 'Klasse 4')).toBeChecked();

  // A reload reads the saved selection back: the fixture now answers the account detail with it.
  await page.reload();
  await expect(page.getByTestId(MODES.selected)).toBeChecked();
  await expect(level(page, 'Klasse 1')).toBeChecked();
  await expect(level(page, 'Klasse 4')).toBeChecked();
  await expect(level(page, 'Klasse 2')).not.toBeChecked();

  // The other learner is untouched: no PATCH named them, and their detail still offers every level.
  await page.goto(`/admin/users/${other.id}`);
  await expect(page.getByTestId('user-spelling-scope')).toBeVisible();
  await expect(page.getByTestId(MODES.all)).toBeChecked();
  // The account comes from the URL the request was really sent to, not from a stamped field, so a write for a different
  // learner would show up here.
  expect(patches.map((patch) => String(patch.id))).toEqual([String(scoped.id)]);
  expect(writes).toEqual([]); // no unexpected write left this page, for any account

  // Clearing the restriction is its own choice, and stores "all levels" again.
  await page.goto(`/admin/users/${scoped.id}`);
  await page.getByTestId(MODES.all).click();
  await page.getByTestId('user-save').click();
  await expect(page.getByTestId('user-message')).toHaveText(t('admin.userSaved', ADMIN_LANG));
  expect(patches[1].body.spellingScope).toEqual({ categories: null });
  await expect(page.getByTestId(MODES.all)).toBeChecked();
});

test('a vanished spelling category is marked and can be replaced', async ({ page }) => {
  await loginAdmin(page);
  const users = await adminUsers(page);
  const scoped = users.find((u) => u.username === 'kid2');
  expect(scoped).toBeTruthy();
  const baseUser = (await (await page.request.get(`/api/admin/users/${scoped.id}`)).json()).user;

  // Saved before the bank changed: one label the live catalog still holds and one it no longer has.
  let saved = ['Klasse 1', 'Klasse 3'];
  const patches = []; // every account PATCH this page sends, with its body
  let catalogReads = 0;
  await page.route('**/api/admin/spelling/categories', (route) => {
    catalogReads += 1;
    return route.fulfill({ status: 200, json: CATALOG });
  });
  await page.route(`**/api/admin/users/${scoped.id}`, async (route) => {
    const request = route.request();
    if (request.method() === 'PATCH') {
      const body = request.postDataJSON();
      patches.push({ id: scoped.id, body });
      if (body?.spellingScope) saved = patches.length === 2 ? ['Klasse 3', 'Klasse 1'] : ['Klasse 1', 'Klasse 4'];
      return route.fulfill({
        status: 200,
        json: { user: { ...baseUser, displayName: body?.displayName ?? baseUser.displayName, spellingScope: { categories: saved, focusCardIds: null } } },
      });
    }
    const response = await route.fetch();
    const body = await response.json();
    return route.fulfill({ response, json: { ...body, user: { ...body.user, spellingScope: { categories: saved, focusCardIds: null } } } });
  });

  await page.goto(`/admin/users/${scoped.id}`);
  const scope = page.getByTestId('user-spelling-scope');
  await expect(scope).toBeVisible();
  await expect(page.getByTestId(MODES.selected)).toBeChecked();

  // The vanished label comes from the saved selection, not from the live catalog: it stays ticked, marked and counted as 0.
  const vanished = level(page, 'Klasse 3');
  await expect(vanished).toBeChecked();
  await expect(vanished).toHaveAttribute('data-missing', 'true');
  await expect(vanished).toHaveAttribute('data-words', '0');
  await expect(scope.getByText(t('admin.spellingScope.missingClass', ADMIN_LANG, { label: 'Klasse 3' }))).toBeVisible();
  // The live labels still carry their live counts, and nothing is ticked by guessing a replacement for the vanished one.
  await expect(scope.getByText('Klasse 2 (1)')).toBeVisible();
  await expect(level(page, 'Klasse 1')).toBeChecked();
  await expect(level(page, 'Klasse 2')).not.toBeChecked();
  await expect(level(page, 'Klasse 4')).not.toBeChecked();

  // An edit that does not touch the selection sends no scope at all, so nothing can widen or clear a learner's practice.
  await page.locator('#user-displayName').fill('Alexa');
  await page.getByTestId('user-save').click();
  await expect(page.getByTestId('user-message')).toHaveText(t('admin.userSaved', ADMIN_LANG));
  expect(patches[0].body).not.toHaveProperty('spellingScope');
  await expect(vanished).toBeChecked();

  // A selection that still names the vanished label is saveable: a retained value stays valid after it went stale.
  await level(page, 'Klasse 1').uncheck();
  await level(page, 'Klasse 1').check();
  await page.getByTestId('user-save').click();
  await expect(page.getByTestId('user-message')).toHaveText(t('admin.userSaved', ADMIN_LANG));
  expect(patches[1].body.spellingScope).toEqual({ categories: ['Klasse 3', 'Klasse 1'] });
  await expect(vanished).toBeChecked();
  await expect(scope.getByText(t('admin.spellingScope.missingClass', ADMIN_LANG, { label: 'Klasse 3' }))).toBeVisible();

  // The repair: tick the label the bank publishes now and remove the vanished one, which only the admin may do.
  const repair = level(page, 'Klasse 4');
  await repair.check();
  // A stale entry leaves the list as soon as it is unticked, so this is a click, not uncheck (which waits for the survivor).
  await vanished.click();
  await page.getByTestId('user-save').click();
  await expect(page.getByTestId('user-message')).toHaveText(t('admin.userSaved', ADMIN_LANG));
  expect(patches[2].body.spellingScope).toEqual({ categories: ['Klasse 1', 'Klasse 4'] });
  await expect(level(page, 'Klasse 3')).toHaveCount(0);
  await expect(level(page, 'Klasse 4')).toBeChecked();

  // Reopening the form re-reads the live catalog (no watcher, no polling): the marker was a warning, not a stored state.
  const readsBefore = catalogReads;
  await page.reload();
  await expect(page.getByTestId(MODES.selected)).toBeChecked();
  await expect(level(page, 'Klasse 1')).toBeChecked();
  await expect(level(page, 'Klasse 4')).toBeChecked();
  await expect(level(page, 'Klasse 3')).toHaveCount(0);
  expect(catalogReads).toBeGreaterThan(readsBefore);
});

test('creates a learner with spelling grades and no course', async ({ page }) => {
  await loginAdmin(page);
  const creates = []; // every account POST this page sends, with its body
  let saved = null; // the fixed account-detail fixture returned after each create
  let createCount = 0;
  const created = {
    id: 'created-1', username: 'kind-nieuw', displayName: 'Nieuw Kind', role: 'child', nativeLang: 'nl', audience: 'child',
    uiLang: 'nl', avatar: 'fox', avatarBg: 'sky', mustChangePassword: false, showOnLogin: true, canSelfReset: false,
    canSelfEnroll: true, boardHidden: false, activeTrack: null, stats: { xp: 0, streak: 0 },
  };
  await page.route('**/api/admin/spelling/categories', (route) => route.fulfill({ status: 200, json: CATALOG }));
  await page.route('**/api/admin/users', (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const body = route.request().postDataJSON();
    creates.push(body);
    saved = createCount++ === 0 ? ['Klasse 1', 'Klasse 4'] : null;
    return route.fulfill({
      status: 201,
      json: { user: { ...created, username: body.username, displayName: body.displayName, spellingScope: { categories: saved, focusCardIds: null } } },
    });
  });
  // The account has no course at all: only its own reads need answering, and spelling must not depend on a course.
  await page.route('**/api/admin/users/created-1/courses', (route) => route.fulfill({ status: 200, json: { courses: [], active: null, offered: [] } }));
  await page.route('**/api/admin/users/created-1', (route) => route.fulfill({
    status: 200,
    json: { user: { ...created, spellingScope: { categories: saved, focusCardIds: null } } },
  }));

  const fill = async (username, displayName) => {
    await page.locator('#user-username').fill(username);
    await page.locator('#user-displayName').fill(displayName);
    await page.locator('#user-password').fill('kind');
    await page.locator('#user-course').selectOption(''); // no first course
  };

  await page.goto('/admin/users/new');
  const scope = page.getByTestId('user-spelling-scope');
  await expect(scope).toBeVisible();
  // The create form offers the same fieldset as the edit form, and a new account starts unrestricted.
  await expect(page.getByTestId(MODES.all)).toBeChecked();
  await expect(page.getByTestId(MODES.selected)).not.toBeChecked();
  await expect(page.getByTestId('spelling-scope-next')).toHaveText(t('admin.spellingScope.nextRound', ADMIN_LANG));

  await page.getByTestId(MODES.selected).click();
  await level(page, 'Klasse 1').check();
  await level(page, 'Klasse 4').check();
  await expect(page.getByTestId('spelling-scope-empty')).toHaveCount(0);
  await fill('kind-nieuw', 'Nieuw Kind');
  await page.getByTestId('user-save').click();
  await expect(page).toHaveURL(/\/admin\/users\/created-1$/);

  // The account fields, its (absent) first course and the selection travel in one create: no follow-up edit needed.
  expect(creates).toHaveLength(1);
  expect(creates[0]).toMatchObject({
    username: 'kind-nieuw', displayName: 'Nieuw Kind', role: 'child', password: 'kind',
  });
  // Exact equality: an extra dimension would silently narrow the account further than the admin chose.
  expect(creates[0].spellingScope).toEqual({ categories: ['Klasse 1', 'Klasse 4'] });
  expect(creates[0]).not.toHaveProperty('course');

  // The saved state comes back with the account: hydrated on arrival and after a reload.
  await expect(page.getByTestId('user-spelling-scope')).toBeVisible();
  await expect(page.getByTestId(MODES.selected)).toBeChecked();
  await expect(level(page, 'Klasse 1')).toBeChecked();
  await expect(level(page, 'Klasse 4')).toBeChecked();
  await page.reload();
  await expect(page.getByTestId(MODES.selected)).toBeChecked();
  await expect(level(page, 'Klasse 1')).toBeChecked();
  await expect(level(page, 'Klasse 4')).toBeChecked();
  await expect(level(page, 'Klasse 2')).not.toBeChecked();

  // An untouched fieldset sends no scope at all: such an account stays unrestricted, as before migration 030.
  await page.goto('/admin/users/new');
  await expect(page.getByTestId(MODES.all)).toBeChecked();
  await fill('kind-open', 'Open Kind');
  await page.getByTestId('user-save').click();
  await expect(page).toHaveURL(/\/admin\/users\/created-1$/);
  expect(creates).toHaveLength(2);
  expect(creates[1]).not.toHaveProperty('spellingScope');

  // A catalog the form could not read never writes a scope: the rest of the account stays editable and Retry re-reads it.
  await page.unroute('**/api/admin/spelling/categories');
  let catalogFails = true;
  await page.route('**/api/admin/spelling/categories', (route) => (catalogFails
    ? route.fulfill({ status: 500, json: { error: 'error' } })
    : route.fulfill({ status: 200, json: CATALOG })));
  await page.goto('/admin/users/new');
  await expect(page.getByTestId('spelling-scope-failed')).toBeVisible();
  await expect(page.getByTestId('spelling-scope-retry')).toBeVisible();
  await expect(page.locator('#user-username')).toBeEditable();
  await fill('kind-zonder', 'Zonder Bank');
  await page.getByTestId('user-save').click();
  await expect(page).toHaveURL(/\/admin\/users\/created-1$/);
  expect(creates).toHaveLength(3);
  expect(creates[2]).not.toHaveProperty('spellingScope');

  // The retry is offered on the create form too and brings the unchanged fieldset back.
  await page.goto('/admin/users/new');
  await expect(page.getByTestId('spelling-scope-failed')).toBeVisible();
  catalogFails = false;
  await page.getByTestId('spelling-scope-retry').click();
  await expect(page.getByTestId('spelling-scope-failed')).toHaveCount(0);
  await expect(page.getByTestId(MODES.all)).toBeChecked();
  await expect(page.getByTestId(MODES.selected)).not.toBeChecked();
  await page.getByTestId(MODES.selected).click();
  await expect(level(page, 'Klasse 1')).toBeVisible();
});

// The focus-word search is a live-only, literal, case-sensitive substring over the bank; this fixture mirrors that, so a
// word that leaves a later search's result stays in the chosen list because it was ticked before.
const FOCUS_CARDS = [
  { cardId: 'a100000000000001', locale: 'de-AT', word: 'Haus', category: 'Klasse 1' },
  { cardId: 'a100000000000002', locale: 'de-AT', word: 'Tisch', category: 'Klasse 1' },
  { cardId: 'a100000000000003', locale: 'de-AT', word: 'Berg', category: 'Klasse 4' },
  { cardId: 'a100000000000004', locale: 'de-AT', word: 'Fluss', category: 'Klasse 4' },
  { cardId: 'a100000000000005', locale: 'de-AT', word: 'Wolke', category: 'Klasse 1' },
];
const WOLKE = FOCUS_CARDS.find((entry) => entry.word === 'Wolke');
const HAUS = FOCUS_CARDS.find((entry) => entry.word === 'Haus');
const BERG = FOCUS_CARDS.find((entry) => entry.word === 'Berg');
const focusResult = (page, cardId) => page.locator(`[data-testid="spelling-focus-result"][data-card-id="${cardId}"]`);
const chosenWord = (page, cardId) => page.locator(`[data-testid="spelling-focus-chosen-word"][data-card-id="${cardId}"]`);
const readback = (entry, live) => ({ cardId: entry.cardId, locale: entry.locale, word: entry.word, category: entry.category, live });

test('checks a focus word, retains it across searches and clears only focus', async ({ page }) => {
  await loginAdmin(page);
  const users = await adminUsers(page);
  const scoped = users.find((u) => u.username === 'kid2');
  expect(scoped).toBeTruthy();
  const baseUser = (await (await page.request.get(`/api/admin/users/${scoped.id}`)).json()).user;

  // Saved before this visit: two levels and one focus word the bank no longer has. Nothing is written by this page until
  // Save, and the mock never touches the test server's database.
  let saved = {
    categories: ['Klasse 1', 'Klasse 2'],
    focusCardIds: [WOLKE.cardId],
    focusCards: [readback(WOLKE, false)],
  };
  const patches = []; // every account PATCH this page sends, with its body
  const searches = []; // every focus search the page sends, by query
  let searchStatus = 200;
  await page.route('**/api/admin/spelling/categories', (route) => route.fulfill({ status: 200, json: CATALOG }));
  await page.route(/\/api\/admin\/spelling\/cards\?/, (route) => {
    const q = new URL(route.request().url()).searchParams.get('q') ?? '';
    searches.push(q);
    if (searchStatus !== 200) return route.fulfill({ status: searchStatus, json: { error: 'error' } });
    const cards = FOCUS_CARDS.filter((entry) => entry.word.includes(q) && entry.cardId !== WOLKE.cardId).slice(0, 50);
    return route.fulfill({ status: 200, json: { cards, hasMore: false } });
  });
  await page.route(`**/api/admin/users/${scoped.id}`, async (route) => {
    const request = route.request();
    const scopeOf = () => ({ categories: saved.categories, focusCardIds: saved.focusCardIds });
    if (request.method() === 'PATCH') {
      const body = request.postDataJSON();
      patches.push({ id: scoped.id, body });
      saved = patches.length === 1
        ? {
          categories: ['Klasse 1', 'Klasse 2'],
          focusCardIds: [WOLKE.cardId, HAUS.cardId, BERG.cardId],
          focusCards: [readback(WOLKE, false), readback(HAUS, true), readback(BERG, true)],
        }
        : { categories: ['Klasse 1', 'Klasse 2'], focusCardIds: null, focusCards: [] };
      return route.fulfill({
        status: 200,
        json: { user: { ...baseUser, displayName: body?.displayName ?? baseUser.displayName, spellingScope: scopeOf() }, spellingFocusCards: saved.focusCards },
      });
    }
    const response = await route.fetch();
    const body = await response.json();
    return route.fulfill({
      response,
      json: { ...body, user: { ...body.user, spellingScope: scopeOf() }, spellingFocusCards: saved.focusCards },
    });
  });

  await page.goto(`/admin/users/${scoped.id}`);
  const scope = page.getByTestId('user-spelling-scope');
  await expect(scope).toBeVisible();
  // The fieldset offers focus beside the levels; the stored list is hydrated, and a word that left the bank is marked but
  // stays selected and removable.
  await expect(page.getByTestId('spelling-focus-selected')).toBeChecked();
  await expect(page.getByTestId('spelling-focus-none')).not.toBeChecked();
  const archived = chosenWord(page, WOLKE.cardId);
  await expect(archived).toBeVisible();
  await expect(archived).toContainText('Wolke');
  await expect(archived.getByTestId('spelling-focus-archived')).toHaveText(t('admin.spellingScope.archivedWord', ADMIN_LANG));
  // A word outside the chosen levels is marked as such; nothing is re-pinned or guessed by the form.
  await expect(level(page, 'Klasse 1')).toBeChecked();
  await expect(level(page, 'Klasse 2')).toBeChecked();

  // The search is a plain button inside the account form: it never submits it, so no PATCH leaves on a search.
  await page.getByTestId('spelling-focus-query').fill('au');
  await page.getByTestId('spelling-focus-search').click();
  await expect(focusResult(page, HAUS.cardId)).toBeVisible();
  await expect(page.locator(`[data-testid="spelling-focus-result-row"][data-card-id="${HAUS.cardId}"]`)).toContainText('Haus · Klasse 1 · de-AT');
  expect(patches).toHaveLength(0);
  await focusResult(page, HAUS.cardId).check();
  await expect(chosenWord(page, HAUS.cardId)).toBeVisible();
  expect(patches).toHaveLength(0);

  // A second search replaces the results but keeps the ticked word in the chosen list (word, category and locale intact).
  await page.getByTestId('spelling-focus-query').fill('erg');
  await page.getByTestId('spelling-focus-search').click();
  await expect(focusResult(page, BERG.cardId)).toBeVisible();
  await expect(focusResult(page, HAUS.cardId)).toHaveCount(0);
  await expect(chosenWord(page, HAUS.cardId)).toContainText('Haus');
  await focusResult(page, BERG.cardId).check();
  // Berg is live but outside the selected grades: marked, so the intersection is visible before saving.
  await expect(chosenWord(page, BERG.cardId).getByTestId('spelling-focus-outside')).toHaveText(t('admin.spellingScope.outsideClasses', ADMIN_LANG));
  await expect(chosenWord(page, WOLKE.cardId).getByTestId('spelling-focus-archived')).toBeVisible();
  await expect(chosenWord(page, HAUS.cardId).getByTestId('spelling-focus-outside')).toHaveCount(0);

  // A search with no match and a failed search say so on their own; the chosen list is untouched either way.
  await page.getByTestId('spelling-focus-query').fill('zzz');
  await page.getByTestId('spelling-focus-search').click();
  await expect(page.getByTestId('spelling-focus-no-results')).toHaveText(t('admin.spellingScope.noResults', ADMIN_LANG));
  searchStatus = 500;
  await page.getByTestId('spelling-focus-query').fill('au');
  await page.getByTestId('spelling-focus-search').click();
  await expect(page.getByTestId('spelling-focus-search-error')).toHaveText(t('app.error', ADMIN_LANG));
  await expect(page.getByTestId('spelling-focus-chosen-word')).toHaveCount(3);
  searchStatus = 200;

  // Save sends focus only (the levels were not touched) in the order the words were ticked.
  await page.getByTestId('user-save').click();
  await expect(page.getByTestId('user-message')).toHaveText(t('admin.userSaved', ADMIN_LANG));
  expect(patches).toHaveLength(1);
  expect(patches[0].body.spellingScope).toEqual({ focusCardIds: [WOLKE.cardId, HAUS.cardId, BERG.cardId] });
  expect(patches[0].body.spellingScope).not.toHaveProperty('categories');
  expect(searches).toEqual(['au', 'erg', 'zzz', 'au']);

  // A reload reads the saved list back: all three words with their markers, and the levels still as they were.
  await page.reload();
  await expect(page.getByTestId('spelling-focus-selected')).toBeChecked();
  await expect(level(page, 'Klasse 1')).toBeChecked();
  await expect(chosenWord(page, HAUS.cardId)).toContainText('Haus');
  await expect(chosenWord(page, BERG.cardId).getByTestId('spelling-focus-outside')).toBeVisible();
  await expect(chosenWord(page, WOLKE.cardId).getByTestId('spelling-focus-archived')).toBeVisible();

  // Clearing focus stores null and names only that dimension: the levels stay saved exactly as they are.
  await page.getByTestId('spelling-focus-none').click();
  await expect(page.getByTestId('spelling-focus-chosen')).toHaveCount(0);
  await expect(level(page, 'Klasse 1')).toBeChecked();
  await page.getByTestId('user-save').click();
  await expect(page.getByTestId('user-message')).toHaveText(t('admin.userSaved', ADMIN_LANG));
  expect(patches[1].body.spellingScope).toEqual({ focusCardIds: null });
  expect(patches[1].body).not.toHaveProperty('categories');
  expect(level(page, 'Klasse 1')).toBeChecked();
  await expect(page.getByTestId('spelling-focus-none')).toBeChecked();
  await page.reload();
  await expect(page.getByTestId('spelling-focus-none')).toBeChecked();
  await expect(level(page, 'Klasse 1')).toBeChecked();
});

// A save that the server refuses as `unavailable` (the bank changed under the selection) must never be repeated without
// the admin's draft: the omission would leave the account unrestricted, or report success while dropping the edit.
test('a refused create is never re-saved without its scope until the admin discards it', async ({ page }) => {
  await loginAdmin(page);
  const creates = []; // every account POST this page sends, with its body
  let catalogFails = false;
  const created = {
    id: 'created-1', username: 'kind-refused', displayName: 'Geweigerd Kind', role: 'child', nativeLang: 'nl', audience: 'child',
    uiLang: 'nl', avatar: 'fox', avatarBg: 'sky', mustChangePassword: false, showOnLogin: true, canSelfReset: false,
    canSelfEnroll: true, boardHidden: false, activeTrack: null, stats: { xp: 0, streak: 0 },
  };
  await page.route('**/api/admin/spelling/categories', (route) => (catalogFails
    ? route.fulfill({ status: 500, json: { error: 'error' } })
    : route.fulfill({ status: 200, json: CATALOG })));
  await page.route('**/api/admin/users', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const body = route.request().postDataJSON();
    creates.push(body);
    // The bank no longer publishes 'Klasse 4', so the newly ticked label is refused — and the catalog read the form then
    // repeats fails too, so the draft cannot be confirmed against the live list either.
    if ((body?.spellingScope?.categories ?? []).includes('Klasse 4')) {
      catalogFails = true;
      return route.fulfill({ status: 400, json: { error: 'invalid_user', fields: { 'spellingScope.categories': 'unavailable' } } });
    }
    return route.fulfill({
      status: 201,
      json: { user: { ...created, username: body.username, displayName: body.displayName, spellingScope: { categories: null, focusCardIds: null } } },
    });
  });
  await page.route('**/api/admin/users/created-1/courses', (route) => route.fulfill({ status: 200, json: { courses: [], active: null, offered: [] } }));
  await page.route('**/api/admin/users/created-1', (route) => route.fulfill({
    status: 200,
    json: { user: { ...created, spellingScope: { categories: null, focusCardIds: null } } },
  }));

  await page.goto('/admin/users/new');
  await page.locator('#user-username').fill('kind-refused');
  await page.locator('#user-displayName').fill('Geweigerd Kind');
  await page.locator('#user-password').fill('kind');
  await page.locator('#user-course').selectOption(''); // no first course
  await page.getByTestId(MODES.selected).click();
  await level(page, 'Klasse 1').check();
  await level(page, 'Klasse 4').check();
  await page.getByTestId('user-save').click();

  // The refusal is reported and the failed refresh leaves the draft unsaveable: the ordinary save is blocked, not silently
  // repurposed into an unscoped create.
  await expect(page.getByTestId('spelling-draft-blocked')).toBeVisible();
  await expect(page.getByTestId('spelling-scope-failed')).toBeVisible();
  await expect(page.getByTestId('user-save')).toBeDisabled();
  expect(creates).toHaveLength(1);
  expect(creates[0].spellingScope).toEqual({ categories: ['Klasse 1', 'Klasse 4'] });

  // A second save attempt — by submitting the form, since the button is disabled — posts nothing at all.
  await page.locator('[data-testid="user-form"]').evaluate((form) => form.requestSubmit());
  await expect(page.getByTestId('spelling-draft-blocked')).toBeVisible();
  expect(creates).toHaveLength(1);
  // The rest of the account stays editable, and both ways out are offered.
  await expect(page.locator('#user-displayName')).toBeEditable();
  await expect(page.getByTestId('spelling-draft-retry')).toBeVisible();

  // Only the explicit discard frees the save again, and that save names no scope: the account stays unrestricted, as the
  // admin chose by throwing the draft away.
  await page.getByTestId('spelling-draft-discard').click();
  await expect(page.getByTestId('spelling-draft-blocked')).toHaveCount(0);
  await expect(page.getByTestId('user-save')).toBeEnabled();
  await page.getByTestId('user-save').click();
  await expect(page).toHaveURL(/\/admin\/users\/created-1$/);
  expect(creates).toHaveLength(2);
  expect(creates[1]).not.toHaveProperty('spellingScope');
});

// A refused focus save refreshes the catalog, the saved detail and the last search — without unmounting the picker, which
// would lose the search box, its results and the words cached from earlier searches.
test('a refused focus save keeps the draft words and re-issues the last search', async ({ page }) => {
  await loginAdmin(page);
  const users = await adminUsers(page);
  const scoped = users.find((u) => u.username === 'kid2');
  expect(scoped).toBeTruthy();
  const baseUser = (await (await page.request.get(`/api/admin/users/${scoped.id}`)).json()).user;

  let saved = { categories: null, focusCardIds: null, focusCards: [] };
  const patches = []; // every account PATCH this page sends, with its body
  const searches = []; // every focus search the page sends, by query
  let refuse = true;
  await page.route('**/api/admin/spelling/categories', (route) => route.fulfill({ status: 200, json: CATALOG }));
  await page.route(/\/api\/admin\/spelling\/cards\?/, (route) => {
    const q = new URL(route.request().url()).searchParams.get('q') ?? '';
    searches.push(q);
    return route.fulfill({ status: 200, json: { cards: FOCUS_CARDS.filter((entry) => entry.word.includes(q)), hasMore: false } });
  });
  await page.route(`**/api/admin/users/${scoped.id}`, async (route) => {
    const request = route.request();
    const scopeOf = () => ({ categories: saved.categories, focusCardIds: saved.focusCardIds });
    if (request.method() === 'PATCH') {
      const body = request.postDataJSON();
      patches.push({ id: scoped.id, body });
      // The first save meets a bank that no longer publishes one of the words.
      if (refuse) {
        return route.fulfill({ status: 400, json: { error: 'invalid_user', fields: { 'spellingScope.focusCardIds': 'unavailable' } } });
      }
      saved = {
        ...saved,
        focusCardIds: [HAUS.cardId, BERG.cardId],
        focusCards: [readback(HAUS, true), readback(BERG, true)],
      };
      return route.fulfill({
        status: 200,
        json: { user: { ...baseUser, spellingScope: scopeOf() }, spellingFocusCards: saved.focusCards },
      });
    }
    const response = await route.fetch();
    const body = await response.json();
    return route.fulfill({
      response,
      json: { ...body, user: { ...body.user, spellingScope: scopeOf() }, spellingFocusCards: saved.focusCards },
    });
  });

  await page.goto(`/admin/users/${scoped.id}`);
  await page.getByTestId('spelling-focus-selected').click();
  // Two searches, one word ticked from each: the second search has already replaced the first one's result rows.
  await page.getByTestId('spelling-focus-query').fill('au');
  await page.getByTestId('spelling-focus-search').click();
  await focusResult(page, HAUS.cardId).check();
  await page.getByTestId('spelling-focus-query').fill('erg');
  await page.getByTestId('spelling-focus-search').click();
  await focusResult(page, BERG.cardId).check();
  await expect(chosenWord(page, HAUS.cardId)).toContainText('Haus'); // kept, with its word, from the earlier search

  await page.getByTestId('user-save').click();
  // The focus dimension's own message, not one shared with the levels.
  await expect(page.locator('#err-spellingScope-focusCardIds')).toHaveText(t('admin.spellingScope.unavailable', ADMIN_LANG));
  await expect(page.locator('#err-spellingScope-categories')).toHaveCount(0);
  await expect(page.getByTestId('spelling-draft-blocked')).toHaveCount(0); // the catalog read succeeded

  // The last search was re-issued against the refreshed bank, and the picker was never unmounted: its query, its results
  // and both draft words are still there.
  await expect.poll(() => searches).toEqual(['au', 'erg', 'erg']);
  await expect(page.getByTestId('spelling-focus-query')).toHaveValue('erg');
  await expect(focusResult(page, BERG.cardId)).toBeVisible();
  await expect(page.getByTestId('spelling-focus-chosen-word')).toHaveCount(2);
  await expect(chosenWord(page, HAUS.cardId)).toContainText('Haus');
  await expect(chosenWord(page, BERG.cardId)).toContainText('Berg');

  // The draft is still the admin's: the next save sends both words, and the saved response describes them.
  refuse = false;
  await page.getByTestId('user-save').click();
  await expect(page.getByTestId('user-message')).toHaveText(t('admin.userSaved', ADMIN_LANG));
  expect(patches).toHaveLength(2);
  expect(patches[0].body.spellingScope).toEqual({ focusCardIds: [HAUS.cardId, BERG.cardId] });
  expect(patches[1].body.spellingScope).toEqual({ focusCardIds: [HAUS.cardId, BERG.cardId] });
});

// A word the picker cached from a search must not keep its old marker when the save's own readback says it changed.
test('a saved response overrides a word cached from an earlier search', async ({ page }) => {
  await loginAdmin(page);
  const users = await adminUsers(page);
  const scoped = users.find((u) => u.username === 'kid2');
  expect(scoped).toBeTruthy();
  const baseUser = (await (await page.request.get(`/api/admin/users/${scoped.id}`)).json()).user;

  // Stored and read back as live on arrival: the form shows Wolke without a marker.
  let saved = { categories: ['Klasse 1', 'Klasse 2'], focusCardIds: [WOLKE.cardId], focusCards: [readback(WOLKE, true)] };
  const patches = []; // every account PATCH this page sends, with its body
  await page.route('**/api/admin/spelling/categories', (route) => route.fulfill({ status: 200, json: CATALOG }));
  await page.route(/\/api\/admin\/spelling\/cards\?/, (route) => {
    const q = new URL(route.request().url()).searchParams.get('q') ?? '';
    return route.fulfill({ status: 200, json: { cards: FOCUS_CARDS.filter((entry) => entry.word.includes(q)), hasMore: false } });
  });
  await page.route(`**/api/admin/users/${scoped.id}`, async (route) => {
    const request = route.request();
    const scopeOf = () => ({ categories: saved.categories, focusCardIds: saved.focusCardIds });
    if (request.method() === 'PATCH') {
      const body = request.postDataJSON();
      patches.push({ id: scoped.id, body });
      saved = {
        ...saved,
        focusCardIds: [WOLKE.cardId, HAUS.cardId],
        focusCards: [
          { cardId: WOLKE.cardId, locale: 'de-AT', word: 'Wolke', category: 'Klasse 3', live: false },
          readback(HAUS, true),
        ],
      };
      return route.fulfill({
        status: 200,
        json: { user: { ...baseUser, spellingScope: scopeOf() }, spellingFocusCards: saved.focusCards },
      });
    }
    const response = await route.fetch();
    const body = await response.json();
    return route.fulfill({
      response,
      json: { ...body, user: { ...body.user, spellingScope: scopeOf() }, spellingFocusCards: saved.focusCards },
    });
  });

  await page.goto(`/admin/users/${scoped.id}`);
  await expect(page.getByTestId('spelling-focus-selected')).toBeChecked();
  await expect(chosenWord(page, WOLKE.cardId)).toHaveAttribute('data-live', 'true');
  await expect(chosenWord(page, WOLKE.cardId).getByTestId('spelling-focus-archived')).toHaveCount(0);

  // The search finds the stored word while the bank still lists it live, so the picker caches it as live; a second word
  // makes the draft dirty.
  await page.getByTestId('spelling-focus-query').fill('olke');
  await page.getByTestId('spelling-focus-search').click();
  await expect(focusResult(page, WOLKE.cardId)).toBeVisible();
  await page.getByTestId('spelling-focus-query').fill('us');
  await page.getByTestId('spelling-focus-search').click();
  await focusResult(page, HAUS.cardId).check();

  await page.getByTestId('user-save').click();
  await expect(page.getByTestId('user-message')).toHaveText(t('admin.userSaved', ADMIN_LANG));
  expect(patches).toHaveLength(1);
  expect(patches[0].body.spellingScope).toEqual({ focusCardIds: [WOLKE.cardId, HAUS.cardId] });

  // The saved readback wins over the older cached entry: the marker, the live flag and the label are the server's.
  await expect(chosenWord(page, WOLKE.cardId)).toHaveAttribute('data-live', 'false');
  await expect(chosenWord(page, WOLKE.cardId).getByTestId('spelling-focus-archived')).toHaveText(t('admin.spellingScope.archivedWord', ADMIN_LANG));
  await expect(chosenWord(page, WOLKE.cardId)).toContainText('Klasse 3');
  // The word that came from the search keeps its own label from the readback too.
  await expect(chosenWord(page, HAUS.cardId)).toHaveAttribute('data-live', 'true');
  await expect(chosenWord(page, HAUS.cardId)).toContainText('Haus');
});

// A preview from data the admin already has: class totals come from the live catalog, focus counts only from the chosen
// list (never the capped search results), and an empty intersection warns without repairing the stored selection.
test('previews class sums, focus split and warns when focus and classes do not intersect', async ({ page }) => {
  await loginAdmin(page);
  const users = await adminUsers(page);
  const scoped = users.find((u) => u.username === 'kid2');
  expect(scoped).toBeTruthy();

  const PREVIEW_CATALOG = {
    categories: [
      { category: 'Klasse 1', words: 109 },
      { category: 'Klasse 2', words: 221 },
      { category: 'Klasse 3', words: 299 },
      { category: 'Klasse 4', words: 419 },
    ],
  };
  let saved = { categories: null, focusCardIds: null, focusCards: [] };
  await page.route('**/api/admin/spelling/categories', (route) => route.fulfill({ status: 200, json: PREVIEW_CATALOG }));
  await page.route(`**/api/admin/users/${scoped.id}`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    return route.fulfill({
      response,
      json: {
        ...body,
        user: { ...body.user, spellingScope: { categories: saved.categories, focusCardIds: saved.focusCardIds } },
        spellingFocusCards: saved.focusCards,
      },
    });
  });

  await page.goto(`/admin/users/${scoped.id}`);
  const scope = page.getByTestId('user-spelling-scope');
  await expect(scope).toBeVisible();
  const summary = page.getByTestId('spelling-scope-summary');
  // All classes: the whole live catalog (109 + 221 + 299 + 419 = 1048).
  await expect(summary).toHaveText(t('admin.spellingScope.summaryAll', ADMIN_LANG, { words: 1048 }));

  // Selected classes: an empty selection is previewed as zero, then three classes sum to 629 words.
  await page.getByTestId(MODES.selected).click();
  await expect(summary).toHaveText(
    `${t('admin.spellingScope.summaryClasses', ADMIN_LANG, { n: 0 })} · ${t('admin.spellingScope.summaryWords', ADMIN_LANG, { n: 0 })}`,
  );
  await level(page, 'Klasse 1').check();
  await level(page, 'Klasse 2').check();
  await level(page, 'Klasse 3').check();
  await expect(summary).toHaveText(
    `${t('admin.spellingScope.summaryClasses', ADMIN_LANG, { n: 3 })} · ${t('admin.spellingScope.summaryWords', ADMIN_LANG, { n: 629 })}`,
  );

  // A stored focus list is split by what the saved detail says: one matching, one outside, one gone.
  saved = {
    categories: ['Klasse 1', 'Klasse 2', 'Klasse 3'],
    focusCardIds: [WOLKE.cardId, HAUS.cardId, BERG.cardId],
    focusCards: [readback(WOLKE, false), readback(HAUS, true), readback(BERG, true)],
  };
  await page.reload();
  await expect(page.getByTestId('spelling-focus-summary')).toHaveText([
    t('admin.spellingScope.focusSummaryMatchOne', ADMIN_LANG, { n: 1 }),
    t('admin.spellingScope.focusSummaryOutside', ADMIN_LANG, { n: 1 }),
    t('admin.spellingScope.focusSummaryGone', ADMIN_LANG, { n: 1 }),
  ].join(' · '));
  await expect(page.getByTestId('spelling-scope-empty-intersection')).toHaveCount(0);

  // Both lists non-empty, but no focus word fits the selected classes: the warning names the consequence and nothing
  // in the stored selection is changed or widened automatically.
  saved = {
    categories: ['Klasse 1', 'Klasse 2', 'Klasse 3'],
    focusCardIds: [BERG.cardId],
    focusCards: [readback(BERG, true)],
  };
  await page.reload();
  await expect(page.getByTestId('spelling-scope-empty-intersection'))
    .toHaveText(t('admin.spellingScope.emptyIntersection', ADMIN_LANG));
  await expect(page.getByTestId('spelling-focus-summary')).toContainText(
    t('admin.spellingScope.focusSummaryOutside', ADMIN_LANG, { n: 1 }),
  );
  await expect(level(page, 'Klasse 1')).toBeChecked();
  await expect(level(page, 'Klasse 2')).toBeChecked();
  await expect(level(page, 'Klasse 3')).toBeChecked();
  await expect(chosenWord(page, BERG.cardId)).toBeVisible();

  // Missing detail for a chosen word is admitted instead of shown as a confident zero.
  saved = {
    categories: ['Klasse 1', 'Klasse 2', 'Klasse 3'],
    focusCardIds: [BERG.cardId],
    focusCards: [],
  };
  await page.reload();
  await expect(page.getByTestId('spelling-focus-summary'))
    .toHaveText(t('admin.spellingScope.focusCountUnavailable', ADMIN_LANG));
  await expect(page.getByTestId('spelling-scope-empty-intersection')).toHaveCount(0);
});

// The account detail now carries the learner's own package choice as numbers only; when it is a fixed choice the admin
// sees a line and can reset just that choice. Resetting never touches the admin's grade/focus release and never sends an
// unrelated account field.
test('shows the stored package choice and resets it without touching the grades', async ({ page }) => {
  await loginAdmin(page);
  const users = await adminUsers(page);
  const scoped = users.find((u) => u.username === 'kid2');
  expect(scoped).toBeTruthy();
  const baseUser = (await (await page.request.get(`/api/admin/users/${scoped.id}`)).json()).user;
  const scope = { categories: ['Klasse 1', 'Klasse 2'], focusCardIds: null };
  let practice = { mode: 'selected', packCount: 2, words: 408 };
  const patches = []; // every account PATCH this page sends, with its body
  const writes = []; // every unexpected write (registered guard: there must be none)
  await page.route('**/api/admin/spelling/categories', (route) => route.fulfill({ status: 200, json: CATALOG }));
  const guard = (route) => {
    if (route.request().method() === 'GET') return route.fallback();
    writes.push({ method: route.request().method(), url: route.request().url() });
    return route.abort();
  };
  await page.route('**/api/admin/users', guard);
  await page.route('**/api/admin/users/*', guard);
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
  expect(patches).toHaveLength(1);
  expect(patches[0]).toEqual({ resetSpellingChoice: true });
  await expect(page.getByTestId('spelling-practice')).toHaveCount(0);
  // The face of the form (its grades) stays exactly what it was.
  await expect(level(page, 'Klasse 1')).toBeChecked();
  await expect(level(page, 'Klasse 2')).toBeChecked();
  expect(writes).toEqual([]);
});

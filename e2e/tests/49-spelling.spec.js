// Spelling: Home's side door and the round behind it.
//
// The round's API (server/src/routes/spelling.js) is fully covered by server/test/spelling-api.test.js; a fresh clone
// has no published German word bank and its audio directory holds no German clips, so a round cannot be played against
// the real test server here (the real tile and the no-bank states below do run against it). The client's round —
// prompt, correction, continue step, reload, finish, and the states that must not become a blank screen — is driven
// through page.route with the documented answer shapes, like spec 29's error screen and spec 40's crown.
import { test, expect } from '@playwright/test';
import { deleteUserIfExists, hookPlaying, loginAdmin, loginChild, played, t } from './helpers.js';

const NO_COURSE = { username: 'e2e-spelling', password: 'e2e-spelling' };
const RUN_ID = 4242;
const STARTED = '2026-09-01T08:00:00.000Z';
const FINISHED = '2026-09-01T08:10:00.000Z';
const DUE_DAY = '2026-09-02';

/** A real clip of the test server, so the round's audio really plays (the German bank's clips are not in a clone). */
async function clipPair(page) {
  const pack = await (await page.request.get('/api/content/packs/en-pre-a1')).json();
  for (const unit of pack.units) {
    const v = unit.vocabulary?.[0];
    if (v?.audio && v?.audioSlow) return { audio: v.audio, audioSlow: v.audioSlow };
  }
  const [url] = Object.values(pack.wordAudio ?? {});
  return { audio: url, audioSlow: url };
}

/** Zero-based code-point positions that differ, including extra characters on either side (as the server grades). */
function differencesOf(given, want) {
  const a = [...given];
  const b = [...want];
  const out = [];
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) if (a[i] !== b[i]) out.push(i);
  return out;
}

/**
 * A tiny stand-in for /api/spelling/summary, /runs, /runs/:id and /attempt and /complete, with the documented shapes:
 * prompts answered in order, one delayed unscored retry of a missed word (at most once per card), strict grading, and
 * a `total` that grows by the retry. Knobs for the failure states: `failAttempts` drops the connection, `staleAttempts`
 * answers prompt_stale, `promptError`/`finished` set the stored state.
 */
async function fakeSpelling(page, {
  words = ['Haus', 'Schule', 'Berg'], clips, summary = null, failAttempts = 0, staleAttempts = 0,
  promptError = null, finishedBefore = false, finishedScore = { answered: 0, correct: 0 },
} = {}) {
  const fake = { starts: 0, gets: 0, failAttempts, staleAttempts };
  const attempts = [];
  let nextId = 1;
  const promptId = () => `p${(nextId += 1)}`;
  let pending = words.map((word) => ({ word, id: promptId(), retry: false }));
  const run = {
    id: RUN_ID,
    startedAt: STARTED,
    finishedAt: finishedBefore ? FINISHED : null,
    outcome: finishedBefore ? 'completed' : null,
  };
  const resultOf = () => ({
    runId: RUN_ID, outcome: run.outcome ?? 'completed', startedAt: run.startedAt,
    finishedAt: run.finishedAt ?? FINISHED,
    answered: attempts.length || finishedScore.answered,
    correct: attempts.length ? attempts.filter((a) => a.correct).length : finishedScore.correct,
  });
  const promptOf = (entry) => ({ promptId: entry.id, lang: 'de', word: clips, sentence: clips });
  const stateOf = () => ({
    run: { ...run, finished: Boolean(run.finishedAt) },
    answered: attempts.length,
    total: attempts.length + pending.length,
    finished: Boolean(run.finishedAt),
    current: run.finishedAt || promptError || !pending.length ? null : promptOf(pending[0]),
    promptError,
    result: run.finishedAt ? resultOf() : null,
  });

  await page.route('**/api/spelling/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const json = (status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (path === '/api/spelling/summary') {
      return json(200, summary ?? {
        bank: { published: true, words: words.length }, due: 0, fresh: words.length, openRun: null, canStart: true, reason: null,
      });
    }
    if (path === '/api/spelling/runs' && req.method() === 'POST') {
      fake.starts += 1;
      if (summary?.canStart === false) return json(409, { error: summary.reason });
      if (finishedBefore) return json(409, { error: 'nothing_due' });
      return json(fake.starts > 1 ? 200 : 201, { created: fake.starts === 1, state: stateOf() });
    }
    if (path === `/api/spelling/runs/${RUN_ID}` && req.method() === 'GET') {
      fake.gets += 1;
      return json(200, stateOf());
    }
    if (path === `/api/spelling/runs/${RUN_ID}/attempt`) {
      if (fake.failAttempts > 0) {
        fake.failAttempts -= 1;
        return route.abort('failed');
      }
      if (fake.staleAttempts > 0) {
        fake.staleAttempts -= 1;
        return json(409, { error: 'prompt_stale' });
      }
      const body = req.postDataJSON() ?? {};
      const head = pending[0];
      if (!head || head.id !== body.promptId) return json(409, { error: 'prompt_stale' });
      const answer = String(body.answer ?? '').trim();
      const correct = answer !== '' && answer === head.word;
      pending.shift();
      // a miss comes back after five more cards (the engine's RETRY_GAP), unscored, under a new prompt id; with fewer
      // cards left the retry is dropped, as the engine drops it
      if (!correct && !head.retry && pending.length >= 5) pending.splice(5, 0, { word: head.word, id: promptId(), retry: true });
      const attempt = {
        attemptId: attempts.length + 1, promptId: head.id, firstAttempt: !head.retry, correct, answer,
        expected: correct ? null : head.word,
        firstDifference: correct ? null : differencesOf(answer, head.word)[0] ?? null,
        differences: correct ? [] : differencesOf(answer, head.word),
        strength: 1, dueDay: DUE_DAY, replayed: false,
      };
      attempts.push(attempt);
      return json(200, { attempt, state: stateOf() });
    }
    if (path === `/api/spelling/runs/${RUN_ID}/complete`) {
      if (!run.finishedAt && pending.length) return json(409, { error: 'run_incomplete' });
      run.finishedAt = run.finishedAt ?? FINISHED;
      run.outcome = run.outcome ?? 'completed';
      return json(200, { result: resultOf(), replayed: false });
    }
    return json(404, { error: 'run_not_found' });
  });
  return fake;
}

const progress = (n, total) => t('spelling.progress', 'nl', { n, total });

test.describe.serial('spelling', () => {
  test.beforeAll(async ({ browser }) => {
    // The no-course learner is made through the same admin API the other specs use (and removed again below).
    const page = await browser.newPage();
    await loginAdmin(page);
    await deleteUserIfExists(page, NO_COURSE.username);
    const res = await page.request.post('/api/admin/users', {
      data: { username: NO_COURSE.username, displayName: 'Spelling', role: 'child', uiLang: 'nl', avatar: 'frog', avatarBg: 'mint', password: NO_COURSE.password },
    });
    expect(res.status()).toBe(201);
    await page.close();
  });

  test.afterAll(async ({ browser }) => {
    const page = await browser.newPage();
    await loginAdmin(page);
    await deleteUserIfExists(page, NO_COURSE.username);
    await page.close();
    // The autoplay test switches the preference off; every other spec plays lessons with it on.
    const child = await browser.newPage();
    await loginChild(child, 'kid1');
    await child.request.patch('/api/auth/me', { data: { autoplay: true } });
    await child.close();
  });

  test('the tile appears with and without a course; without a bank it says so and the round screen explains it', async ({ page }) => {
    // kid1 has a course (en).
    await loginChild(page, 'kid1');
    const tile = page.getByTestId('spelling-tile');
    await expect(tile).toBeVisible();
    await expect(page.getByTestId('spelling-tile-state')).toHaveText(t('spelling.tileNoBank'));
    await tile.click();
    await expect(page).toHaveURL(/\/spelling$/);
    await expect(page.getByTestId('spelling-start-state')).toHaveText(t('spelling.tileNoBank'));
    await expect(page.getByTestId('spelling-start-button')).toHaveCount(0);
    await expect(page.getByTestId('spelling-start-home')).toBeVisible();
    await page.getByTestId('spelling-start-home').click();
    await expect(page.getByTestId('home')).toBeVisible();

    // and a learner with no course at all.
    await loginChild(page, NO_COURSE.username);
    await expect(page.getByTestId('no-course')).toBeVisible();
    await expect(page.getByTestId('spelling-tile')).toBeVisible();
    await expect(page.getByTestId('spelling-tile-state')).toHaveText(t('spelling.tileNoBank'));
  });

  test('a round starts at the tile, corrects a wrong answer letter by letter and ends with its result', async ({ page }) => {
    await loginChild(page, 'kid1');
    const clips = await clipPair(page);
    await fakeSpelling(page, { words: ['Haus', 'Schule', 'Berg'], clips, summary: {
      bank: { published: true, words: 6 }, due: 4, fresh: 2, openRun: null, canStart: true, reason: null,
    } });
    await page.reload();
    await expect(page.getByTestId('spelling-tile-state')).toHaveText(t('spelling.tileWords', 'nl', { n: 6 }));

    await page.getByTestId('spelling-tile').click();
    await expect(page.getByTestId('spelling-start-state')).toHaveText(t('spelling.tileWords', 'nl', { n: 6 }));
    await page.getByTestId('spelling-start-button').click();
    await expect(page).toHaveURL(new RegExp(`/spelling/${RUN_ID}$`));
    await expect(page.getByTestId('spelling')).toHaveAttribute('data-run-id', String(RUN_ID));

    // one prompt at a time: the word (two speeds) and the same in a sentence, the keyboard language, the progress line
    await expect(page.getByTestId('spelling-progress')).toHaveText(progress(1, 3));
    await expect(page.getByTestId('listen-play')).toBeVisible();
    await expect(page.getByTestId('listen-slow')).toBeVisible();
    await expect(page.getByTestId('spelling-sentence-play')).toBeVisible();
    await expect(page.getByTestId('listen-input')).toHaveAttribute('lang', 'de');

    // right: the answer is shown, no correction
    await page.getByTestId('listen-input').fill('Haus');
    await page.getByTestId('spelling-check').click();
    await expect(page.getByTestId('spelling-feedback')).toHaveAttribute('data-result', 'correct');
    await expect(page.getByTestId('spelling-answer')).toContainText('Haus');
    await expect(page.getByTestId('spelling-expected')).toHaveCount(0);
    await expect(page.getByTestId('spelling-mark')).toHaveCount(0);
    await page.getByTestId('spelling-continue').click();
    await expect(page.getByTestId('spelling-progress')).toHaveText(progress(2, 3));

    // wrong: the child's answer and the correct spelling together, the differing letters marked by shape
    await page.getByTestId('listen-input').fill('Schul');
    await page.getByTestId('spelling-check').click();
    await expect(page.getByTestId('spelling-feedback')).toHaveAttribute('data-result', 'wrong');
    await expect(page.getByTestId('spelling-answer')).toContainText('Schul');
    await expect(page.getByTestId('spelling-expected')).toContainText('Schule');
    await expect(page.getByTestId('spelling-expected').getByTestId('spelling-mark')).toHaveCount(1);
    await expect(page.getByTestId('spelling-expected').getByTestId('spelling-mark')).toHaveAttribute('data-kind', 'missing');
    await page.getByTestId('spelling-continue').click();

    await page.getByTestId('listen-input').fill('Berg');
    await page.getByTestId('spelling-check').click();
    await page.getByTestId('spelling-continue').click();
    await expect(page.getByTestId('spelling-done')).toBeVisible();
    await expect(page.getByTestId('spelling-done-score')).toHaveText(t('spelling.doneScore', 'nl', { correct: 2, answered: 3 }));
    await expect(page.getByTestId('spelling-family-link')).toHaveAttribute('href', '/family?view=spelling');
  });

  test('a missed word comes back as a retry prompt before the round ends', async ({ page }) => {
    await loginChild(page, 'kid1');
    const clips = await clipPair(page);
    const fake = await fakeSpelling(page, { words: ['Haus', 'Schule', 'Berg', 'Nacht', 'Anker', 'Balken'], clips });
    await page.goto(`/spelling/${RUN_ID}`);
    await expect(page.getByTestId('spelling-progress')).toHaveText(progress(1, 6));

    await page.getByTestId('listen-input').fill('Hausx');
    await page.getByTestId('spelling-check').click();
    await expect(page.getByTestId('spelling-feedback')).toHaveAttribute('data-result', 'wrong');
    await page.getByTestId('spelling-continue').click();
    // the round grows by the delayed retry: one answered, six left
    await expect(page.getByTestId('spelling')).toHaveAttribute('data-total', '7');
    await expect(page.getByTestId('spelling-progress')).toHaveText(progress(2, 7));

    for (const word of ['Schule', 'Berg', 'Nacht', 'Anker', 'Balken']) {
      await page.getByTestId('listen-input').fill(word);
      await page.getByTestId('spelling-check').click();
      await expect(page.getByTestId('spelling-feedback')).toHaveAttribute('data-result', 'correct');
      await page.getByTestId('spelling-continue').click();
    }
    // the same word again, under a new prompt id, after the rest of the round: answered like any other, unscored
    await expect(page.getByTestId('spelling-progress')).toHaveText(progress(7, 7));
    await expect(page.getByTestId('listen-play')).toBeVisible();
    await page.getByTestId('listen-input').fill('Haus');
    await page.getByTestId('spelling-check').click();
    await expect(page.getByTestId('spelling-feedback')).toHaveAttribute('data-result', 'correct');
    await page.getByTestId('spelling-continue').click();
    await expect(page.getByTestId('spelling-done-score')).toHaveText(t('spelling.doneScore', 'nl', { correct: 6, answered: 7 }));
    expect(fake.starts).toBe(0);
    expect(fake.gets).toBe(1);
  });

  test('a reload continues the same round at the same prompt', async ({ page }) => {
    await loginChild(page, 'kid1');
    const clips = await clipPair(page);
    const fake = await fakeSpelling(page, { clips });
    await page.goto(`/spelling/${RUN_ID}`);
    await page.getByTestId('listen-input').fill('Haus');
    await page.getByTestId('spelling-check').click();
    await page.getByTestId('spelling-continue').click();
    await expect(page.getByTestId('spelling-progress')).toHaveText(progress(2, 3));

    await page.reload();
    // the run id is in the URL, so the reload reads that round instead of starting one
    await expect(page).toHaveURL(new RegExp(`/spelling/${RUN_ID}$`));
    await expect(page.getByTestId('spelling-progress')).toHaveText(progress(2, 3));
    await expect(page.getByTestId('spelling')).toHaveAttribute('data-run-id', String(RUN_ID));
    expect(fake.starts).toBe(0);
    expect(fake.gets).toBe(2);
  });

  test('a round that is already finished shows its result instead of a blank screen', async ({ page }) => {
    await loginChild(page, 'kid1');
    const clips = await clipPair(page);
    await fakeSpelling(page, { words: ['Haus', 'Schule'], clips, finishedBefore: true, finishedScore: { answered: 2, correct: 1 } });
    await page.goto(`/spelling/${RUN_ID}`);
    await expect(page.getByTestId('spelling-done')).toBeVisible();
    await expect(page.getByTestId('spelling-done-score')).toHaveText(t('spelling.doneScore', 'nl', { correct: 1, answered: 2 }));
    await expect(page.getByTestId('spelling-family-link')).toBeVisible();
  });

  test('nothing due, a lost connection and a stale prompt each say what happened and keep a way forward', async ({ page }) => {
    await loginChild(page, 'kid1');
    const clips = await clipPair(page);
    // nothing due: the tile says so and the round screen offers no start
    await fakeSpelling(page, { summary: {
      bank: { published: true, words: 2 }, due: 0, fresh: 0, openRun: null, canStart: false, reason: 'nothing_due',
    } });
    await page.reload();
    await expect(page.getByTestId('spelling-tile-state')).toHaveText(t('spelling.tileCaughtUp'));
    await page.getByTestId('spelling-tile').click();
    await expect(page.getByTestId('spelling-start-state')).toHaveText(t('spelling.tileCaughtUp'));
    await expect(page.getByTestId('spelling-start-button')).toHaveCount(0);
    await expect(page.getByTestId('spelling-start-retry')).toBeVisible();
    await page.getByTestId('spelling-start-home').click();
    await expect(page.getByTestId('home')).toBeVisible();

    // a lost connection mid-round: the answer is kept and checking again works
    await page.unrouteAll();
    await fakeSpelling(page, { words: ['Haus', 'Schule'], clips, failAttempts: 1 });
    await page.goto(`/spelling/${RUN_ID}`);
    await page.getByTestId('listen-input').fill('Haus');
    await page.getByTestId('spelling-check').click();
    await expect(page.getByTestId('spelling-error')).toHaveText(t('app.offline'));
    await expect(page.getByTestId('listen-input')).toHaveValue('Haus');
    await page.getByTestId('spelling-check').click();
    await expect(page.getByTestId('spelling-feedback')).toHaveAttribute('data-result', 'correct');

    // a stale prompt: the screen re-reads the round and answers the prompt it names
    await page.unrouteAll();
    await fakeSpelling(page, { words: ['Haus', 'Schule'], clips, staleAttempts: 1 });
    await page.goto(`/spelling/${RUN_ID}`);
    await page.getByTestId('listen-input').fill('Haus');
    await page.getByTestId('spelling-check').click();
    await expect(page.getByTestId('spelling-notice')).toHaveText(t('spelling.stale'));
    await expect(page.getByTestId('spelling-progress')).toHaveText(progress(1, 2));
    await page.getByTestId('listen-input').fill('Haus');
    await page.getByTestId('spelling-check').click();
    await expect(page.getByTestId('spelling-feedback')).toHaveAttribute('data-result', 'correct');
  });

  test('shows focus counts without revealing any word', async ({ page }) => {
    await loginChild(page, 'kid1');
    // A restricted account with both dimensions set: the counts are shown, the words behind them never are.
    const scoped = {
      bank: { published: true, words: 5 }, scope: { words: 2, categoryCount: 2, focusCount: 1 },
      due: 1, fresh: 1, openRun: null, canStart: true, reason: null,
    };
    await fakeSpelling(page, { summary: scoped });
    await page.reload();
    await expect(page.getByTestId('spelling-tile-state')).toHaveText(t('spelling.tileWords', 'nl', { n: 2 }));
    const scopeLine = page.getByTestId('spelling-tile-scope');
    await expect(scopeLine).toContainText(t('spelling.scopeLevels', 'nl', { n: 2 }));
    await expect(scopeLine).toContainText(t('spelling.scopeFocus', 'nl', { n: 1 }));

    // Home echoes no word and no category label, whatever the summary's counts are.
    const tile = page.getByTestId('spelling-tile');
    for (const text of ['Haus', 'Schule', 'Berg', 'Klasse']) await expect(tile).not.toContainText(text);

    // The start screen shows the same count-only scope line.
    await page.getByTestId('spelling-tile').click();
    await expect(page.getByTestId('spelling-start-scope')).toContainText(t('spelling.scopeFocus', 'nl', { n: 1 }));
    for (const text of ['Haus', 'Klasse']) await expect(page.getByTestId('spelling-start')).not.toContainText(text);
  });

  test('an empty spelling selection shows no Start button', async ({ page }) => {
    await loginChild(page, 'kid1');
    // The account's selection matches no live word: its own reason, its own (count-only) scope line, and no fallback.
    const scoped = { bank: { published: true, words: 3 }, scope: { words: 0, categoryCount: 0, focusCount: null },
      due: 0, fresh: 0, openRun: null, canStart: false, reason: 'no_scope_words' };
    await fakeSpelling(page, { summary: scoped });
    await page.reload();
    await expect(page.getByTestId('spelling-tile-state')).toHaveText(t('spelling.reason.no_scope_words'));
    await expect(page.getByTestId('spelling-tile-scope')).toHaveText(t('spelling.scopeLevels', 'nl', { n: 0 }));
    await page.getByTestId('spelling-tile').click();
    await expect(page.getByTestId('spelling-start-state')).toHaveText(t('spelling.reason.no_scope_words'));
    await expect(page.getByTestId('spelling-start-scope')).toHaveText(t('spelling.scopeLevels', 'nl', { n: 0 }));
    await expect(page.getByTestId('spelling-start-button')).toHaveCount(0);
    await expect(page.getByTestId('spelling-start-retry')).toBeVisible();
    await expect(page.getByTestId('spelling-start-home')).toBeVisible();

    // A selection changed elsewhere after this summary was read: the start is refused, the stale count goes, and the
    // reason the server names is the one on screen, with Retry and Home still there.
    await page.unrouteAll();
    await fakeSpelling(page, { summary: { bank: { published: true, words: 3 }, due: 1, fresh: 2, openRun: null, canStart: true, reason: null } });
    await page.route('**/api/spelling/runs', (route) => route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'no_scope_words' }) }));
    await page.goto('/');
    await expect(page.getByTestId('spelling-tile-state')).toHaveText(t('spelling.tileWords', 'nl', { n: 3 }));
    await page.getByTestId('spelling-tile').click();
    await page.getByTestId('spelling-start-button').click();
    await expect(page.getByTestId('spelling-start-error')).toHaveText(t('spelling.reason.no_scope_words'));
    await expect(page.getByTestId('spelling-start-state')).toHaveCount(0);
    await expect(page.getByTestId('spelling-start-retry')).toBeVisible();
    await expect(page.getByTestId('spelling-start-home')).toBeVisible();
  });

  test('a prompt whose sound is missing says so and offers retry and Home', async ({ page }) => {
    await loginChild(page, 'kid1');
    const clips = await clipPair(page);
    await fakeSpelling(page, { clips, promptError: 'audio_missing' });
    await page.goto(`/spelling/${RUN_ID}`);
    await expect(page.getByTestId('spelling-prompt-problem')).toBeVisible();
    await expect(page.getByTestId('spelling-prompt-problem-text')).toHaveText(t('spelling.reason.audio_missing'));
    await expect(page.getByTestId('spelling-prompt-problem-retry')).toBeVisible();
    await expect(page.getByTestId('spelling-prompt-problem-home')).toBeVisible();
  });

  test('the start tap unlocks audio; with autoplay off the word waits for a tap', async ({ page }) => {
    // autoplay on (the default): starting the round plays the word
    await loginChild(page, 'kid1');
    const clips = await clipPair(page);
    await fakeSpelling(page, { words: ['Haus', 'Schule'], clips });
    await page.getByTestId('spelling-tile').click();
    await hookPlaying(page);
    await page.getByTestId('spelling-start-button').click();
    await expect(page.getByTestId('spelling')).toBeVisible();
    await expect.poll(() => played(page)).toContain(new URL(clips.audio, 'http://localhost').pathname);
  });

  test('with the saved autoplay preference off, the word waits for the speaker', async ({ page }) => {
    // log in first, then switch the saved preference, then boot the app so it loads that preference
    const login = await page.request.post('/api/auth/login', { data: { username: 'kid1', password: 'kid1' } });
    expect(login.ok()).toBe(true);
    await page.request.patch('/api/auth/me', { data: { autoplay: false } });
    const clips = await clipPair(page);
    await fakeSpelling(page, { words: ['Haus', 'Schule'], clips });
    await page.goto('/');
    await expect(page.getByTestId('home')).toBeVisible();
    await hookPlaying(page);
    await page.getByTestId('spelling-tile').click();
    await page.getByTestId('spelling-start-button').click();
    await expect(page.getByTestId('spelling')).toBeVisible();
    await page.waitForTimeout(600);
    expect(await played(page)).toEqual([]);
    // the speakers stay available, and a tap plays
    await page.getByTestId('listen-play').click();
    await expect.poll(() => played(page)).toContain(new URL(clips.audio, 'http://localhost').pathname);
  });
});

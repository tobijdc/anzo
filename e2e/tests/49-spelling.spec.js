// Spelling: Home's side door and the round behind it.
//
// The round's API (server/src/routes/spelling.js) is fully covered by server/test/spelling-api.test.js; a fresh clone
// has no published German word bank and its audio directory holds no German clips, so a round cannot be played against
// the real test server here (the real tile and the no-bank states below do run against it). The client's round —
// prompt, correction, continue step, reload, finish, and the states that must not become a blank screen — is driven
// through page.route with the documented answer shapes, like spec 29's error screen and spec 40's crown.
import { test, expect } from '@playwright/test';
import { deleteUserIfExists, exercisesById, hookPlaying, loginAdmin, loginChild, played, playUntil, readPack, t } from './helpers.js';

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
 * answers prompt_stale, `promptError`/`finished` set the stored state. `segmentsByAnswer` holds the correction spans the
 * real server would have computed for a typed answer, written out by hand (the mock never aligns anything itself); a
 * missing entry sends no `segments` field at all, exactly like an older server. `clues` maps a word to its explanation:
 * the default null sends no `clue` field at all (an older server), an entry of null sends `clue: null`, and a word the map
 * does not name sends `clue: null` too — a word and its own explicit null are told apart, a missing field is not.
 */
async function fakeSpelling(page, {
  words = ['Haus', 'Schule', 'Berg'], clips, sentenceClips = null, summary = null, failAttempts = 0, staleAttempts = 0,
  promptError = null, finishedBefore = false, finishedScore = { answered: 0, correct: 0 }, attemptDelay = 0,
  segmentsByAnswer = {}, clues = null,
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
  const clueOf = (word) => (clues === null ? {} : { clue: Object.hasOwn(clues, word) ? clues[word] ?? null : null });
  const promptOf = (entry) => ({
    promptId: entry.id, lang: 'de', word: clips, sentence: sentenceClips ?? clips, ...clueOf(entry.word),
  });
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
      if (attemptDelay) await new Promise((resolve) => setTimeout(resolve, attemptDelay));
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
      // The two-axis spans are a fixture, never recomputed here: absent entry = an older server without the field.
      if (Object.hasOwn(segmentsByAnswer, answer)) attempt.segments = segmentsByAnswer[answer];
      attempts.push(attempt);
      return json(200, { attempt, state: stateOf() });
    }
    if (path === `/api/spelling/runs/${RUN_ID}/complete`) {
      if (!run.finishedAt && pending.length) return json(409, { error: 'run_incomplete' });
      run.finishedAt = run.finishedAt ?? FINISHED;
      run.outcome = run.outcome ?? 'completed';
      return json(200, { result: resultOf(), replayed: false });
    }
    // The package routes are part of the same spelling API; the start screen and tile stay readable without opening
    // the grade sheet, so a catch-all 404 would let them look broken.
    if (path === '/api/spelling/packs' && req.method() === 'GET') {
      return json(200, { mode: 'all', canChoose: true, version: 'v1', allowedWords: words.length, packs: [] });
    }
    if (path === '/api/spelling/packs/selection' && req.method() === 'PUT') {
      return json(200, { mode: 'all', canChoose: true, version: 'v2', allowedWords: words.length, packs: [] });
    }
    return json(404, { error: 'run_not_found' });
  });
  return fake;
}

const progress = (n, total) => t('spelling.progress', 'nl', { n, total });

/** Two animation frames: lets React flush an effect after a commit without a fixed sleep. */
const nextPaint = (page) => page.evaluate(() => new Promise((resolve) => {
  requestAnimationFrame(() => requestAnimationFrame(resolve));
}));

/** Wait until the shared player's clip has really stopped (paused/ended) — a condition, not a timer. */
const audioSettled = (page) => page.waitForFunction(() => {
  const audio = document.querySelector('#anzo-audio');
  return !audio || audio.paused;
});

const audioState = (page) => page.evaluate(() => {
  const audio = document.querySelector('#anzo-audio');
  return audio ? { src: audio.currentSrc, paused: audio.paused } : null;
});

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
    // migration 033: the hint ("Tipp immer anzeigen") is on by default for a new account
    expect((await res.json()).user.showClue).toBe(true);
    await page.close();
  });

  test.afterAll(async ({ browser }) => {
    const page = await browser.newPage();
    await loginAdmin(page);
    await deleteUserIfExists(page, NO_COURSE.username);
    await page.close();
    // The autoplay test switches the preference off; every other spec plays lessons with it on. The correction-strip test
    // works in German; both are put back here too, in case it stopped before restoring them itself. showClue goes back
    // to its default on (migration 033), so the next spec starts with the hint open.
    const child = await browser.newPage();
    await loginChild(child, 'kid1');
    await child.request.patch('/api/auth/me', { data: { autoplay: true, uiLang: 'nl', showClue: true } });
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

  test('an unavailable own package choice does not expose a fallback word count on the tile', async ({ page }) => {
    await loginChild(page, 'kid1');
    await fakeSpelling(page, { summary: {
      bank: { published: true, words: 2 },
      practice: { words: null, practised: null, canChoose: true, packCount: 1, unavailable: true },
      due: 0, fresh: 0, openRun: null, canStart: false, reason: 'packs_unavailable',
    } });
    await page.goto('/');

    const tile = page.getByTestId('spelling-tile');
    await expect(tile).toBeVisible();
    await expect(page.getByTestId('spelling-tile-state')).toHaveText(t('spelling.reason.packs_unavailable'));
    await expect(tile).not.toHaveAttribute('data-words', /.+/u);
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
    const bar = page.locator('.progress');
    await expect(bar).toHaveAttribute('aria-valuenow', '0');
    await expect(bar).toHaveAttribute('aria-valuemax', '3');
    expect((await bar.boundingBox()).height).toBeLessThanOrEqual(22);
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
    // the bar counts the answered card at once (not only after Continue) and stays flat (never an oval)
    await expect(bar).toHaveAttribute('aria-valuenow', '1');
    expect((await bar.boundingBox()).height).toBeLessThanOrEqual(22);
    await page.getByTestId('spelling-continue').click();
    await expect(page.getByTestId('spelling-progress')).toHaveText(progress(2, 3));
    await expect(bar).toHaveAttribute('aria-valuenow', '1');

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

  test('the correction strip marks the spot on both axes, and names a single missing letter', async ({ page }) => {
    // The wording of the one-line hint is German here (the design's «Ein Buchstabe fehlt: H.»); kid1 works in Dutch.
    await loginChild(page, 'kid1');
    await page.request.patch('/api/auth/me', { data: { uiLang: 'de' } });
    const clips = await clipPair(page);
    // The spans are fixed fixtures of the documented shape, as the server sends them; the mock never aligns anything.
    await fakeSpelling(page, {
      words: ['Haus', 'Straße', 'Schule'],
      clips,
      segmentsByAnswer: {
        aus: [{ kind: 'missing', a: [0, 0], b: [0, 1] }], // aus → Haus: only the H of the expected form is marked
        Strasse: [{ kind: 'replace', a: [4, 6], b: [4, 5] }], // ss → ß, both final e stay free
        Schul: null, // the resource fallback: side by side, no precise spot
      },
    });
    await page.goto(`/spelling/${RUN_ID}`);

    // aus → Haus: nothing is marked on the answer line, one dashed box around the H of the expected line.
    await page.getByTestId('listen-input').fill('aus');
    await page.getByTestId('spelling-check').click();
    await expect(page.getByTestId('spelling-feedback')).toHaveAttribute('data-result', 'wrong');
    await expect(page.getByTestId('spelling-answer')).toContainText('aus');
    await expect(page.getByTestId('spelling-answer').getByTestId('spelling-mark')).toHaveCount(0);
    await expect(page.getByTestId('spelling-expected')).toContainText('Haus');
    const missing = page.getByTestId('spelling-expected').getByTestId('spelling-mark');
    await expect(missing).toHaveCount(1);
    await expect(missing).toHaveText('H');
    await expect(missing).toHaveAttribute('data-side', 'b');
    await expect(missing).toHaveAttribute('data-kind', 'missing');
    // one mark in the whole strip, and the hint says what it means
    await expect(page.getByTestId('spelling-feedback').getByTestId('spelling-mark')).toHaveCount(1);
    await expect(page.getByTestId('spelling-missing-letter')).toHaveText(t('spelling.oneLetterMissing', 'de', { letter: 'H' }));
    await expect(page.getByTestId('spelling-no-exact')).toHaveCount(0);
    await page.getByTestId('spelling-continue').click();

    // Strasse → Straße: one block on each axis — the ss typed, the ß expected — and both words keep their final e.
    await page.getByTestId('listen-input').fill('Strasse');
    await page.getByTestId('spelling-check').click();
    const typed = page.getByTestId('spelling-answer').getByTestId('spelling-mark');
    const wanted = page.getByTestId('spelling-expected').getByTestId('spelling-mark');
    await expect(typed).toHaveCount(1);
    await expect(typed).toHaveText('ss');
    await expect(typed).toHaveAttribute('data-side', 'a');
    await expect(wanted).toHaveCount(1);
    await expect(wanted).toHaveText('ß');
    await expect(wanted).toHaveAttribute('data-side', 'b');
    await expect(page.getByTestId('spelling-answer')).toContainText('Strasse');
    await expect(page.getByTestId('spelling-expected')).toContainText('Straße');
    await expect(page.getByTestId('spelling-missing-letter')).toHaveCount(0);
    await page.getByTestId('spelling-continue').click();

    // segments: null — the two forms stand side by side, unmarked, and the strip says there is no precise spot.
    await page.getByTestId('listen-input').fill('Schul');
    await page.getByTestId('spelling-check').click();
    await expect(page.getByTestId('spelling-answer')).toContainText('Schul');
    await expect(page.getByTestId('spelling-expected')).toContainText('Schule');
    await expect(page.getByTestId('spelling-feedback').getByTestId('spelling-mark')).toHaveCount(0);
    await expect(page.getByTestId('spelling-no-exact')).toHaveText(t('spelling.noExactSpot', 'de'));
    await expect(page.getByTestId('spelling-missing-letter')).toHaveCount(0);
    await page.request.patch('/api/auth/me', { data: { uiLang: 'nl' } });
  });

  test('a server without segments keeps the old position-by-position marks', async ({ page }) => {
    await loginChild(page, 'kid1');
    // Dutch again, whatever the test above left behind: the announcement asserted below is the Dutch one.
    await page.request.patch('/api/auth/me', { data: { uiLang: 'nl' } });
    const clips = await clipPair(page);
    // No segments field at all: the attempt answers like the server did before the two-axis diagnosis, so the strip marks
    // by position from `differences` and says nothing about a single letter or a missing precise spot.
    await fakeSpelling(page, { words: ['Haus', 'Schule', 'Berg'], clips });
    await page.goto(`/spelling/${RUN_ID}`);
    await page.getByTestId('listen-input').fill('Schul');
    await page.getByTestId('spelling-check').click();
    await expect(page.getByTestId('spelling-answer')).toContainText('Schul');
    await expect(page.getByTestId('spelling-answer').getByTestId('spelling-mark')).toHaveCount(0);
    const marks = page.getByTestId('spelling-expected').getByTestId('spelling-mark');
    await expect(marks).toHaveCount(1);
    await expect(marks).toHaveText('e');
    await expect(marks).toHaveAttribute('data-kind', 'missing');
    await expect(page.getByTestId('spelling-missing-letter')).toHaveCount(0);
    await expect(page.getByTestId('spelling-no-exact')).toHaveCount(0);
    // the announced line of the old strip is still there, unchanged
    await expect(page.getByTestId('spelling-feedback')).toContainText(t('spelling.marked'));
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
    await expect(scopeLine).toContainText(t('spelling.scopeClasses', 'nl', { n: 2 }));
    await expect(scopeLine).toContainText(t('spelling.scopeFocusOne', 'nl', { n: 1 }));

    // Home echoes no word and no category label, whatever the summary's counts are.
    const tile = page.getByTestId('spelling-tile');
    for (const text of ['Haus', 'Schule', 'Berg', 'Klasse']) await expect(tile).not.toContainText(text);

    // The start screen shows the same count-only scope line.
    await page.getByTestId('spelling-tile').click();
    await expect(page.getByTestId('spelling-start-scope')).toContainText(t('spelling.scopeFocusOne', 'nl', { n: 1 }));
    for (const text of ['Haus', 'Klasse']) await expect(page.getByTestId('spelling-start')).not.toContainText(text);
  });

  test('an open round wins over counts and no_cards has its own state', async ({ page }) => {
    await loginChild(page, 'kid1');
    // An open round leads with Resume and hides both the waiting numbers and the scope lines.
    await fakeSpelling(page, { summary: {
      bank: { published: true, words: 10 }, scope: { words: 8, categoryCount: 2, focusCount: null },
      due: 4, fresh: 3, openRun: { id: RUN_ID, startedAt: STARTED }, canStart: true, reason: null,
    } });
    await page.reload();
    await expect(page.getByTestId('spelling-tile-state')).toHaveText(t('spelling.tileResume'));
    await expect(page.getByTestId('spelling-tile-scope')).toHaveCount(0);
    await page.getByTestId('spelling-tile').click();
    await expect(page.getByTestId('spelling-start-state')).toHaveText(t('spelling.tileResume'));
    await expect(page.getByTestId('spelling-start-scope')).toHaveCount(0);
    await expect(page.getByTestId('spelling-start-button')).toHaveText(t('spelling.resume'));

    // Defensive no_cards: its own line instead of a misleading waiting number, with Retry on the start screen.
    await page.unrouteAll();
    await fakeSpelling(page, { summary: {
      bank: { published: true, words: 10 }, due: 4, fresh: 3, openRun: null, canStart: false, reason: 'no_cards',
    } });
    await page.goto('/');
    await expect(page.getByTestId('spelling-tile-state')).toHaveText(t('spelling.tileNoCards'));
    await page.getByTestId('spelling-tile').click();
    await expect(page.getByTestId('spelling-start-state')).toHaveText(t('spelling.tileNoCards'));
    await expect(page.getByTestId('spelling-start-button')).toHaveCount(0);
    await expect(page.getByTestId('spelling-start-retry')).toHaveText(t('spelling.retry'));
    await expect(page.getByTestId('spelling-start-retry')).toBeVisible();
  });

  test('an empty spelling selection shows no Start button', async ({ page }) => {
    await loginChild(page, 'kid1');
    // The account's selection matches no live word: its own reason, its own (count-only) scope line, and no fallback.
    const scoped = { bank: { published: true, words: 3 }, scope: { words: 0, categoryCount: 0, focusCount: null },
      due: 0, fresh: 0, openRun: null, canStart: false, reason: 'no_scope_words' };
    await fakeSpelling(page, { summary: scoped });
    await page.reload();
    await expect(page.getByTestId('spelling-tile-state')).toHaveText(t('spelling.reason.no_scope_words'));
    await expect(page.getByTestId('spelling-tile-scope')).toHaveText(t('spelling.scopeClasses', 'nl', { n: 0 }));
    await page.getByTestId('spelling-tile').click();
    await expect(page.getByTestId('spelling-start-state')).toHaveText(t('spelling.reason.no_scope_words'));
    await expect(page.getByTestId('spelling-start-scope')).toHaveText(t('spelling.scopeClasses', 'nl', { n: 0 }));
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

  test('F2 and Shift+F2 replay the word; the typing, the selection and the focus stay and only F2 is claimed', async ({ page }) => {
    // autoplay off, so every start counted below is one the keys caused
    const login = await page.request.post('/api/auth/login', { data: { username: 'kid1', password: 'kid1' } });
    expect(login.ok()).toBe(true);
    await page.request.patch('/api/auth/me', { data: { autoplay: false } });

    // Two distinguishable clip URLs (the fixture's own pair may name the same file), each answering with a real recording
    // of the test server so the audio element really plays and its `playing` event can be counted.
    const real = await clipPair(page);
    const [normalRes, slowRes] = await Promise.all([page.request.get(real.audio), page.request.get(real.audioSlow)]);
    expect(normalRes.ok()).toBe(true);
    expect(slowRes.ok()).toBe(true);
    const [normalBody, slowBody] = [await normalRes.body(), await slowRes.body()];
    const NORMAL = '/audio/spelling/mock/f2-normal.mp3';
    const SLOW = '/audio/spelling/mock/f2-slow.mp3';
    await page.route('**/audio/spelling/mock/**', (route) => route.fulfill({
      status: 200, contentType: 'audio/mpeg', body: route.request().url().endsWith('f2-slow.mp3') ? slowBody : normalBody,
    }));

    await fakeSpelling(page, { words: ['Haus', 'Schule'], clips: { audio: NORMAL, audioSlow: SLOW } });
    let attempts = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/attempt')) attempts += 1;
    });
    await page.goto(`/spelling/${RUN_ID}`);
    const input = page.getByTestId('listen-input');
    await expect(input).toBeVisible();

    // the shortcut is announced on the field itself; no hint line sits under the field
    await expect(input).toHaveAttribute('aria-keyshortcuts', 'F2 Shift+F2');
    await expect(input).not.toHaveAttribute('aria-describedby');

    // the round unlocks audio on the first click or key press (its capture listeners): do it here, so every start counted
    // below is one the keys caused
    await page.getByTestId('spelling-progress').click();

    // in the middle of „Hus“, with a selection: what the keys must not touch
    await input.fill('Hus');
    await input.evaluate((el) => {
      el.focus();
      el.setSelectionRange(1, 2);
    });
    const state = () => page.evaluate(() => {
      const el = document.querySelector('[data-testid="listen-input"]');
      return { value: el.value, start: el.selectionStart, end: el.selectionEnd, focused: document.activeElement === el };
    });
    const before = await state();
    expect(before).toEqual({ value: 'Hus', start: 1, end: 2, focused: true });

    await hookPlaying(page);
    // bubble phase on document: it sees the event after the field's own handler, so `defaultPrevented` is the result
    await page.evaluate(() => {
      window.__keys = [];
      document.addEventListener('keydown', (e) => window.__keys.push({
        key: e.key, shift: e.shiftKey, alt: e.altKey, ctrl: e.ctrlKey, prevented: e.defaultPrevented,
      }));
    });
    const keys = () => page.evaluate(() => window.__keys);
    const starts = () => played(page);
    // exactly these clips, in this order, and nothing after them (one start per press)
    const expectStarts = async (urls) => {
      await expect.poll(starts).toEqual(urls);
      await audioSettled(page);
      expect(await starts()).toEqual(urls);
    };

    await input.press('F2');
    await expectStarts([NORMAL]);
    await input.press('Shift+F2');
    await expectStarts([NORMAL, SLOW]);
    await input.press('F2');
    await expectStarts([NORMAL, SLOW, NORMAL]);

    // the field is untouched: no character typed, the selection where it was, the focus still in it, nothing submitted
    expect(await state()).toEqual(before);
    expect(attempts).toBe(0);
    await expect(page.getByTestId('spelling-check')).toBeVisible();
    await expect(page.getByTestId('spelling-feedback')).toHaveCount(0);

    // keys that are not ours: no start; only F2 (with or without Shift) is prevented
    for (const chord of ['ArrowLeft', 'ArrowRight', 'Alt+F2', 'Control+F2']) await input.press(chord);
    await nextPaint(page);
    expect(await page.evaluate(() => document.querySelector('#anzo-audio')?.paused ?? true)).toBe(true);
    expect(await starts()).toEqual([NORMAL, SLOW, NORMAL]);
    const log = await keys();
    const withKey = (key, extra = () => true) => log.filter((k) => k.key === key && extra(k));
    expect(withKey('F2', (k) => !k.shift && !k.alt && !k.ctrl).length).toBe(2);
    for (const k of withKey('F2', (k) => !k.alt && !k.ctrl)) expect(k.prevented, JSON.stringify(k)).toBe(true); // F2 and Shift+F2
    for (const k of log.filter((k) => k.alt || k.ctrl)) expect(k.prevented, JSON.stringify(k)).toBe(false);
    for (const k of log.filter((k) => k.key.startsWith('Arrow'))) expect(k.prevented).toBe(false);

    // unmodified Enter still checks — once, and it is not prevented
    await input.fill('Haus');
    await input.press('Enter');
    await expect(page.getByTestId('spelling-feedback')).toHaveAttribute('data-result', 'correct');
    expect(attempts).toBe(1);
    expect((await keys()).filter((k) => k.key === 'Enter')).toEqual([{ key: 'Enter', shift: false, alt: false, ctrl: false, prevented: false }]);
  });

  test('a lesson\'s listening exercise keeps F2 to the browser: no hint, no shortcut, no start', async ({ page }) => {
    await loginAdmin(page); // the lesson preview plays a lesson without storing anything
    const pack = readPack('en/pre-a1.json');
    const byId = exercisesById(pack);
    const found = (() => {
      for (const unit of pack.units) for (const lesson of unit.lessons) {
        const ex = lesson.exercises.find((e) => e.type === 'listen_type');
        if (ex) return { lesson: lesson.id, ex };
      }
      return null;
    })();
    expect(found).toBeTruthy();
    const publicPack = await (await page.request.get('/api/content/packs/en-pre-a1')).json();
    const publicEx = publicPack.units.flatMap((unit) => unit.lessons)
      .flatMap((lesson) => lesson.exercises).find((ex) => ex.id === found.ex.id);
    expect(publicEx?.audio).toBeTruthy();
    const autoPlayPath = new URL(publicEx.audio, 'http://localhost').pathname;
    const adminUser = (await (await page.request.get('/api/auth/me')).json()).user;
    await page.goto(`/admin/preview/en-pre-a1/${found.lesson}`);
    await hookPlaying(page);
    await playUntil(page, byId, found.ex.id);
    const input = page.getByTestId('listen-input');
    await expect(input).toBeVisible();
    // the spelling round's opt-in is off here: no announced shortcut
    await expect(input).not.toHaveAttribute('aria-keyshortcuts');
    await expect(input).not.toHaveAttribute('aria-describedby');

    // the exercise's own auto-play settles first: its clip started and has ended (the player is paused)
    if (adminUser.autoplay !== false) {
      await page.waitForFunction((expected) => {
        const audio = document.querySelector('#anzo-audio');
        return Boolean(audio) && Boolean(audio.currentSrc) && new URL(audio.currentSrc).pathname === expected && audio.paused;
      }, autoPlayPath);
    } else {
      await nextPaint(page);
    }
    const started = await played(page);
    await page.evaluate(() => {
      window.__keys = [];
      document.addEventListener('keydown', (e) => window.__keys.push({ key: e.key, prevented: e.defaultPrevented }));
    });
    const beforeF2 = await audioState(page);
    await input.press('F2');
    await nextPaint(page);
    expect(await played(page)).toEqual(started); // nothing replayed
    expect(await audioState(page)).toEqual(beforeF2);
    expect(await page.evaluate(() => window.__keys)).toContainEqual({ key: 'F2', prevented: false });

    // A lesson's field is disabled while the exercise is graded; readOnly is the spelling round's own lock and must not
    // leak into lessons (the two locks look alike in a DOM test, so both are checked here).
    await expect(input).not.toHaveAttribute('readonly');
    await expect(input).not.toHaveAttribute('disabled');
    await input.fill(found.ex.answer);
    await page.getByTestId('check-button').click();
    await expect(page.getByTestId('result-strip')).toHaveAttribute('data-result', 'correct');
    await expect(input).toHaveAttribute('disabled');
    await expect(input).not.toHaveAttribute('readonly');
  });

  test('a mouse on the clips, on Check and on Continue leaves the typing focus in the answer box', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'a real mouse pointer: the touch projects tap');
    // autoplay off, so every start counted below is one a click caused
    const login = await page.request.post('/api/auth/login', { data: { username: 'kid1', password: 'kid1' } });
    expect(login.ok()).toBe(true);
    await page.request.patch('/api/auth/me', { data: { autoplay: false } });

    // Four distinguishable clips, each answering with a real recording of the test server so the element really plays.
    const real = await clipPair(page);
    const [normalBody, slowBody] = await Promise.all([
      (await page.request.get(real.audio)).body(),
      (await page.request.get(real.audioSlow)).body(),
    ]);
    const WORD = '/audio/spelling/mock/word.mp3';
    const WORD_SLOW = '/audio/spelling/mock/word-slow.mp3';
    const SENTENCE = '/audio/spelling/mock/sentence.mp3';
    const SENTENCE_SLOW = '/audio/spelling/mock/sentence-slow.mp3';
    await page.route('**/audio/spelling/mock/**', (route) => route.fulfill({
      status: 200, contentType: 'audio/mpeg', body: route.request().url().endsWith('-slow.mp3') ? slowBody : normalBody,
    }));
    await fakeSpelling(page, {
      words: ['Haus', 'Schule'],
      clips: { audio: WORD, audioSlow: WORD_SLOW },
      sentenceClips: { audio: SENTENCE, audioSlow: SENTENCE_SLOW },
    });
    let posts = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/attempt')) posts += 1;
    });
    await page.goto(`/spelling/${RUN_ID}`);
    await hookPlaying(page);

    const field = () => page.evaluate(() => {
      const el = document.querySelector('[data-testid="listen-input"]');
      return {
        value: el.value, start: el.selectionStart, end: el.selectionEnd,
        focused: document.activeElement === el, readOnly: el.readOnly, disabled: el.disabled,
      };
    });
    const input = page.getByTestId('listen-input');
    await input.click();
    await input.fill('Hus');
    await input.evaluate((el) => el.setSelectionRange(1, 2));
    const before = await field();
    expect(before).toEqual({ value: 'Hus', start: 1, end: 2, focused: true, readOnly: false, disabled: false });

    // Every clip plays exactly once per press and leaves the field — its text, its selection and its focus — alone.
    for (const [testId, url] of [
      ['listen-play', WORD], ['listen-slow', WORD_SLOW],
      ['spelling-sentence-play', SENTENCE], ['spelling-sentence-slow', SENTENCE_SLOW],
    ]) {
      const count = (await played(page)).length;
      await page.getByTestId(testId).click();
      await expect.poll(() => played(page)).toHaveLength(count + 1);
      expect((await played(page)).at(-1)).toBe(url);
      await audioSettled(page);
      expect(await played(page)).toHaveLength(count + 1);
      expect(await field()).toEqual(before);
    }

    // Check: one POST, the focus and the text stay, and only the value is frozen (readOnly, never disabled).
    await page.getByTestId('spelling-check').click();
    await expect(page.getByTestId('spelling-feedback')).toHaveAttribute('data-result', 'wrong');
    expect(posts).toBe(1);
    expect(await field()).toMatchObject({ value: 'Hus', focused: true, readOnly: true, disabled: false });
    await expect(page.getByTestId('spelling-continue-hint')).toHaveText(t('spelling.feedbackEnter'));

    // Continue: the next card, the field emptied and editable again, still focused, and no second POST.
    await page.getByTestId('spelling-continue').click();
    await expect(page.getByTestId('spelling-progress')).toHaveText(progress(2, 2));
    expect(posts).toBe(1);
    await expect.poll(field).toEqual({ value: '', start: 0, end: 0, focused: true, readOnly: false, disabled: false });
  });

  test('the hint folds out under the prompt and leaves audio, POSTs and the typing focus alone', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'a real mouse pointer: the touch projects tap');
    // autoplay off, so every start counted below is one a control caused
    const login = await page.request.post('/api/auth/login', { data: { username: 'kid1', password: 'kid1' } });
    expect(login.ok()).toBe(true);
    await page.request.patch('/api/auth/me', { data: { autoplay: false, showClue: false } });

    const clips = await clipPair(page);
    const CLUES = { Haus: 'Ein Gebäude, in dem Menschen wohnen.' };
    await fakeSpelling(page, { words: ['Haus', 'Schule'], clips, sentenceClips: false, clues: CLUES });
    let posts = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/attempt')) posts += 1;
    });
    await page.goto(`/spelling/${RUN_ID}`);
    await hookPlaying(page);

    const toggle = page.getByTestId('spelling-clue-toggle');
    const text = page.getByTestId('spelling-clue-text');
    const input = page.getByTestId('listen-input');
    const field = () => page.evaluate(() => {
      const el = document.querySelector('[data-testid="listen-input"]');
      return { value: el.value, start: el.selectionStart, end: el.selectionEnd, focused: document.activeElement === el };
    });

    // folded away: the button names the action, controls the paragraph, and the text is not in the DOM at all
    await expect(toggle).toHaveText(t('spelling.showClue', 'nl'));
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle).toHaveAttribute('aria-controls', 'spelling-clue-text');
    await expect(text).toHaveAttribute('id', 'spelling-clue-text');
    await expect(text).toHaveText('');
    await expect(page.getByTestId('spelling')).not.toContainText(CLUES.Haus);
    // the paragraph is German whatever the interface language is, and it is the live region the button fills
    await expect(text).toHaveAttribute('lang', 'de-AT');
    await expect(text).toHaveAttribute('aria-live', 'polite');

    // a real mouse press on the button leaves the answer, the caret, the selection and the focus in the box
    await input.click();
    await input.fill('Hus');
    await input.evaluate((el) => el.setSelectionRange(1, 2));
    const before = await field();
    expect(before).toEqual({ value: 'Hus', start: 1, end: 2, focused: true });
    const starts = (await played(page)).length;

    await toggle.click();
    await expect(toggle).toHaveText(t('spelling.hideClue', 'nl'));
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(text).toHaveText(CLUES.Haus);
    expect(await field()).toEqual(before);
    // nothing was played and nothing was submitted: the help is text only
    await nextPaint(page);
    expect(await page.evaluate(() => document.querySelector('#anzo-audio')?.paused ?? true)).toBe(true);
    expect((await played(page)).length).toBe(starts);
    expect(posts).toBe(0);

    // and it folds away again, still without touching the field
    await toggle.click();
    await expect(toggle).toHaveText(t('spelling.showClue', 'nl'));
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(text).toHaveText('');
    await expect(page.getByTestId('spelling')).not.toContainText(CLUES.Haus);
    expect(await field()).toEqual(before);
    expect(posts).toBe(0);
  });

  test('the hint is a keyboard toggle, stays open through the correction and on the next card with a text', async ({ page }) => {
    await loginChild(page, 'kid1');
    await page.request.patch('/api/auth/me', { data: { showClue: false } });
    const clips = await clipPair(page);
    // a text on the first and the third card, none on the second: a missing text is no button at all
    const CLUES = { Haus: 'Ein Gebäude, in dem Menschen wohnen.', Berg: 'Eine hohe Erhebung im Gelände.' };
    await fakeSpelling(page, { words: ['Haus', 'Schule', 'Berg'], clips, sentenceClips: false, clues: CLUES });
    let posts = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/attempt')) posts += 1;
    });
    await page.goto(`/spelling/${RUN_ID}`);

    const toggle = page.getByTestId('spelling-clue-toggle');
    const text = page.getByTestId('spelling-clue-text');
    const input = page.getByTestId('listen-input');
    await input.focus();
    await page.keyboard.press('Tab');
    await expect(toggle).toBeFocused();

    // Enter and Space toggle it once each — and never submit the empty answer
    await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(text).toHaveText(CLUES.Haus);
    await page.keyboard.press('Space');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(text).toHaveText('');
    await page.keyboard.press('Enter');
    await expect(text).toHaveText(CLUES.Haus);
    expect(posts).toBe(0);

    // the correction of its own card keeps the text open
    await input.fill('Haus');
    await input.press('Enter');
    await expect(page.getByTestId('spelling-feedback')).toHaveAttribute('data-result', 'correct');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(text).toHaveText(CLUES.Haus);
    expect(posts).toBe(1);

    // the next card has no text: no button, no paragraph, and no leftover of the previous one
    await input.press('Enter');
    await expect(page.getByTestId('spelling-progress')).toHaveText(progress(2, 3));
    await expect(page.getByTestId('spelling-clue')).toHaveCount(0);
    await expect(page.getByTestId('spelling')).not.toContainText(CLUES.Haus);

    // the card after it has one, and it is open at once: the child left the hint open on the previous card
    await input.fill('Schule');
    await input.press('Enter');
    await expect(page.getByTestId('spelling-feedback')).toHaveAttribute('data-result', 'correct');
    await input.press('Enter');
    await expect(page.getByTestId('spelling-progress')).toHaveText(progress(3, 3));
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(text).toHaveText(CLUES.Berg);
    expect(posts).toBe(2);
  });

  test('folding the hint keeps the next card folded and is stored with the account', async ({ page }) => {
    await loginChild(page, 'kid1');
    await page.request.patch('/api/auth/me', { data: { showClue: true } });
    const clips = await clipPair(page);
    const CLUES = { Haus: 'Ein Gebäude, in dem Menschen wohnen.', Schule: 'Ein Ort, an dem Kinder lernen.' };
    await fakeSpelling(page, { words: ['Haus', 'Schule'], clips, sentenceClips: false, clues: CLUES });
    await page.goto(`/spelling/${RUN_ID}`);

    const toggle = page.getByTestId('spelling-clue-toggle');
    const text = page.getByTestId('spelling-clue-text');
    const input = page.getByTestId('listen-input');
    // the account setting starts the card open; folding it writes the account setting back to false
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(text).toHaveText(CLUES.Haus);
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(text).toHaveText('');
    await expect.poll(async () => (await (await page.request.get('/api/auth/me')).json()).user.showClue).toBe(false);

    // the next card with a text stays folded as well
    await input.fill('Haus');
    await input.press('Enter');
    await expect(page.getByTestId('spelling-feedback')).toHaveAttribute('data-result', 'correct');
    await input.press('Enter');
    await expect(page.getByTestId('spelling-progress')).toHaveText(progress(2, 2));
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(text).toHaveText('');
  });

  test('Settings → Always show the hint is on by default and starts the next round open; showClue false starts it folded', async ({ page }) => {
    await loginChild(page, 'kid1');
    // migration 033: the default is on, so the setting is checked and the round starts with the hint open
    await page.goto('/settings');
    const setting = page.getByTestId('show-clue-setting');
    await expect(page.getByTestId('settings-show-clue')).toContainText(t('settings.showClue'));
    await expect(page.getByTestId('settings-show-clue')).toContainText(t('settings.showClueHelp'));
    await expect(setting).toBeChecked();
    await page.reload();
    await expect(page.getByTestId('show-clue-setting')).toBeChecked(); // stored with the account

    const clips = await clipPair(page);
    const CLUES = { Haus: 'Ein Gebäude, in dem Menschen wohnen.' };
    await fakeSpelling(page, { words: ['Haus', 'Schule'], clips, sentenceClips: false, clues: CLUES });
    await page.goto(`/spelling/${RUN_ID}`);
    const toggle = page.getByTestId('spelling-clue-toggle');
    const text = page.getByTestId('spelling-clue-text');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(text).toHaveText(CLUES.Haus);

    // switching the account setting off (showClue: false) starts the card folded, and turning it back on in
    // Settings opens it again
    await page.request.patch('/api/auth/me', { data: { showClue: false } });
    await page.reload();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(text).toHaveText('');
    await expect(page.getByTestId('spelling')).not.toContainText(CLUES.Haus);

    await page.goto('/settings');
    await expect(setting).not.toBeChecked();
    await setting.check();
    await expect(setting).toBeChecked();
    await expect.poll(async () => (await (await page.request.get('/api/auth/me')).json()).user.showClue).toBe(true);
    await page.goto(`/spelling/${RUN_ID}`);
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(text).toHaveText(CLUES.Haus);
  });

  test('a course-less admin can manage the spelling hint preference in Settings', async ({ page }) => {
    await loginAdmin(page);
    const me = await (await page.request.get('/api/auth/me')).json();
    expect(me.user.role).toBe('admin');
    expect(me.user.activeTrack ?? null).toBeNull();
    const initial = me.user.showClue === true;

    await page.goto('/settings');
    const setting = page.getByTestId('show-clue-setting');
    await expect(setting).toBeVisible();
    await setting.setChecked(!initial);
    await expect.poll(async () => (await (await page.request.get('/api/auth/me')).json()).user.showClue).toBe(!initial);
    await setting.setChecked(initial);
    await expect.poll(async () => (await (await page.request.get('/api/auth/me')).json()).user.showClue).toBe(initial);
  });

  test('after the check Enter goes on to the next word instead of checking a second time', async ({ page }) => {
    await loginChild(page, 'kid1');
    const clips = await clipPair(page);
    await fakeSpelling(page, { words: ['Haus', 'Schule'], clips });
    let posts = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/attempt')) posts += 1;
    });
    await page.goto(`/spelling/${RUN_ID}`);
    const input = page.getByTestId('listen-input');
    const field = () => page.evaluate(() => {
      const el = document.querySelector('[data-testid="listen-input"]');
      return { value: el.value, focused: document.activeElement === el, readOnly: el.readOnly };
    });

    await input.fill('Haus');
    await input.press('Enter'); // the check, once
    await expect(page.getByTestId('spelling-feedback')).toHaveAttribute('data-result', 'correct');
    expect(posts).toBe(1);
    // the accepted answer stays on screen, read-only, with the focus still in it — and the strip says how to go on
    expect(await field()).toEqual({ value: 'Haus', focused: true, readOnly: true });
    await expect(page.getByTestId('spelling-continue-hint')).toHaveText(t('spelling.feedbackEnter'));

    await input.press('Enter'); // the same key now leads on
    await expect(page.getByTestId('spelling-progress')).toHaveText(progress(2, 2));
    await expect(page.getByTestId('spelling-feedback')).toHaveCount(0);
    expect(posts).toBe(1);
    await expect.poll(field).toEqual({ value: '', focused: true, readOnly: false });

    // a wrong answer is treated the same way: Enter after the correction goes on, never re-checks
    await input.fill('Schulee');
    await input.press('Enter');
    await expect(page.getByTestId('spelling-feedback')).toHaveAttribute('data-result', 'wrong');
    expect(posts).toBe(2);
    await input.press('Enter');
    await expect(page.getByTestId('spelling-done')).toBeVisible();
    expect(posts).toBe(2);
  });

  test('a delayed check does not pull the focus back once the child has tabbed on', async ({ page }) => {
    await loginChild(page, 'kid1');
    const clips = await clipPair(page);
    await fakeSpelling(page, { words: ['Haus', 'Schule'], clips, attemptDelay: 600 });
    await page.goto(`/spelling/${RUN_ID}`);
    const input = page.getByTestId('listen-input');
    await input.fill('Haus');
    await input.press('Enter'); // the check is on its way…
    await page.keyboard.press('Tab'); // …and the child reads on, over to the buttons
    const afterTab = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'));

    await expect(page.getByTestId('spelling-feedback')).toHaveAttribute('data-result', 'correct');
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe(afterTab);
    expect(afterTab).not.toBe('listen-input');
    expect(afterTab).not.toBe('spelling-continue');
    // not the field path either: no Enter hint, because the box no longer has the focus
    await expect(page.getByTestId('spelling-continue-hint')).toHaveCount(0);
  });

  test('a check started from the keyboard hands the focus to Continue and keeps it there', async ({ page }) => {
    await loginChild(page, 'kid1');
    await page.request.patch('/api/auth/me', { data: { autoplay: false } });
    const clips = await clipPair(page);
    await fakeSpelling(page, { words: ['Haus', 'Schule'], clips, sentenceClips: false });
    let posts = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/attempt')) posts += 1;
    });
    await page.goto(`/spelling/${RUN_ID}`);
    const input = page.getByTestId('listen-input');
    const check = page.getByTestId('spelling-check');
    const cont = page.getByTestId('spelling-continue');
    const activeTestId = () => page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null);

    // Tab from the field reaches Check; Enter submits from the keyboard
    await input.fill('Haus');
    await page.keyboard.press('Tab');
    await expect(check).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('spelling-feedback')).toHaveAttribute('data-result', 'correct');
    await expect(cont).toBeFocused();
    await nextPaint(page);
    await expect(cont).toBeFocused();
    expect(posts).toBe(1);

    // Enter on Continue leads to the next card and puts the focus back into the field
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('spelling-progress')).toHaveText(progress(2, 2));
    await expect(input).toBeFocused();

    // the same with Space on the Tab-reached Check: Continue takes the focus again and keeps it
    await input.fill('Schule');
    await page.keyboard.press('Tab');
    await expect(check).toBeFocused();
    await page.keyboard.press('Space');
    await expect(page.getByTestId('spelling-feedback')).toHaveAttribute('data-result', 'correct');
    await expect(cont).toBeFocused();
    await nextPaint(page);
    expect(await activeTestId()).toBe('spelling-continue');
    expect(posts).toBe(2);
  });

  test('a delayed failed check keeps the field editable and focused, and a Tab-started one takes its Check back', async ({ page }) => {
    await loginChild(page, 'kid1');
    await page.request.patch('/api/auth/me', { data: { autoplay: false } });
    const clips = await clipPair(page);
    await fakeSpelling(page, { words: ['Haus', 'Schule'], clips, sentenceClips: false, failAttempts: 1, attemptDelay: 800 });
    let posts = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/attempt')) posts += 1;
    });
    await page.goto(`/spelling/${RUN_ID}`);
    const input = page.getByTestId('listen-input');
    const field = () => page.evaluate(() => {
      const el = document.querySelector('[data-testid="listen-input"]');
      return { value: el.value, focused: document.activeElement === el, readOnly: el.readOnly, disabled: el.disabled };
    });
    await input.fill('Haus');
    await input.press('Enter');
    // while the request is on its way the field is only read-only and keeps the focus
    await expect.poll(field).toEqual({ value: 'Haus', focused: true, readOnly: true, disabled: false });
    await expect(page.getByTestId('spelling-error')).toHaveText(t('app.offline'));
    // after the failure it is editable and focused again, the answer stays, and a retry works
    expect(await field()).toEqual({ value: 'Haus', focused: true, readOnly: false, disabled: false });
    expect(posts).toBe(1);
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('spelling-feedback')).toHaveAttribute('data-result', 'correct');
    expect(posts).toBe(2);

    // a Check reached with Tab loses its focus when disabled; after the failed request it takes it back
    await page.unrouteAll();
    await fakeSpelling(page, { words: ['Haus'], clips, sentenceClips: false, failAttempts: 1, attemptDelay: 800 });
    await page.goto(`/spelling/${RUN_ID}`);
    await input.fill('Haus');
    await page.keyboard.press('Tab');
    const check = page.getByTestId('spelling-check');
    await expect(check).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(check).toBeDisabled();
    await expect(page.getByTestId('spelling-error')).toHaveText(t('app.offline'));
    await expect(check).toBeEnabled();
    await expect(check).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('spelling-feedback')).toHaveAttribute('data-result', 'correct');
  });

  test('a failed hint toggle rolls back and leaves the field and the toggle usable', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'a real mouse pointer: the touch projects tap');
    await loginChild(page, 'kid1');
    await page.request.patch('/api/auth/me', { data: { autoplay: false, showClue: false } });
    const clips = await clipPair(page);
    const CLUES = { Haus: 'Ein Gebäude, in dem Menschen wohnen.' };
    await fakeSpelling(page, { words: ['Haus', 'Schule'], clips, sentenceClips: false, clues: CLUES });

    let patchCount = 0;
    let releasePatch;
    const patchGate = new Promise((resolve) => { releasePatch = resolve; });
    await page.route('**/api/auth/me', async (route) => {
      if (route.request().method() !== 'PATCH') return route.continue();
      patchCount += 1;
      await patchGate;
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'server_error' }) });
    });

    await page.goto(`/spelling/${RUN_ID}`);
    const toggle = page.getByTestId('spelling-clue-toggle');
    const text = page.getByTestId('spelling-clue-text');
    const input = page.getByTestId('listen-input');
    const field = () => page.evaluate(() => {
      const el = document.querySelector('[data-testid="listen-input"]');
      return { value: el.value, focused: document.activeElement === el, readOnly: el.readOnly, disabled: el.disabled };
    });
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(text).toHaveText('');
    await input.click();
    await input.fill('Hus');
    const before = await field();

    // the click applies at once (optimistic), while the PATCH is still held open
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(text).toHaveText(CLUES.Haus);
    await expect.poll(() => patchCount).toBe(1);
    expect(await field()).toEqual(before);

    // the 500 cancels the optimistic state: the hint folds again, the field keeps the focus and stays editable
    releasePatch();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(text).toHaveText('');
    await expect(page.getByTestId('spelling')).not.toContainText(CLUES.Haus);
    expect(await field()).toEqual(before);
    expect(before).toMatchObject({ focused: true, readOnly: false, disabled: false });
    await expect(toggle).toBeEnabled();

    // with the route gone a second click saves again — no busy state was left behind (afterAll resets showClue true)
    await page.unroute('**/api/auth/me');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(text).toHaveText(CLUES.Haus);
    await expect.poll(async () => (await (await page.request.get('/api/auth/me')).json()).user.showClue).toBe(true);
  });

  test('starting with the typing wish focuses the answer box; starting without it (or by link) does not', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'the offer is a keyboard one and is not shown on a touch screen');
    await loginChild(page, 'kid1');
    const clips = await clipPair(page);
    await fakeSpelling(page, { words: ['Haus', 'Schule'], clips });
    const focusedInField = () => page.evaluate(() =>
      document.activeElement === document.querySelector('[data-testid="listen-input"]'));

    // a direct link asks for nothing
    await page.goto(`/spelling/${RUN_ID}`);
    await expect(page.getByTestId('listen-input')).toBeVisible();
    await nextPaint(page);
    expect(await focusedInField()).toBe(false);

    // the offer sits on the start screen, unchecked until it is chosen
    await page.goto('/spelling');
    const wish = page.getByTestId('spelling-start-typing-focus');
    await expect(wish).toBeVisible();
    await expect(wish).not.toBeChecked();
    await page.getByTestId('spelling-start-button').click();
    await expect(page.getByTestId('listen-input')).toBeVisible();
    await nextPaint(page);
    expect(await focusedInField()).toBe(false);

    // chosen: the round opens with the caret in the box
    await page.goto('/spelling');
    await page.getByTestId('spelling-start-typing-focus').check();
    await page.getByTestId('spelling-start-button').click();
    await expect(page.getByTestId('listen-input')).toBeVisible();
    await expect.poll(focusedInField).toBe(true);

    // and the wish is not carried into a reload: the round is the same one, the box is not grabbed again
    await page.reload();
    await expect(page.getByTestId('listen-input')).toBeVisible();
    await nextPaint(page);
    expect(await focusedInField()).toBe(false);
  });
});

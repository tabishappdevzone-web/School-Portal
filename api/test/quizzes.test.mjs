// Online quizzes (Release 2): teacher builds and publishes for own sections and subject; students attempt with a
// server-side deadline; auto marking plus teacher marking of long answers; results released after submit or after close;
// answer keys never reach students early; parents see their child's results; Principal oversees.
// Run after a fresh seed: npm run test:fresh
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { api, signIn } from './helpers.mjs';
import { env } from '../scripts/lib.mjs';

let faisal, usman, principal, parent, student, sec3a, opts, tenantId, myQuiz;
const tok = u => ({ token: u.accessToken });
const hrs = h => new Date(Date.now() + h * 3600_000).toISOString();

async function sql(text, params = []) {
  const c = new pg.Client({ connectionString: env.DATABASE_URL });
  await c.connect();
  try {
    if (tenantId) await c.query(`SELECT set_config('app.tenant_id', $1, false)`, [tenantId]);
    return (await c.query(text, params)).rows;
  } finally { await c.end(); }
}
const mineFor = async (u, title) => (await api('GET', '/quizzes/mine', tok(u))).data.flatMap(g => g.quizzes).find(z => z.title === title);
const quizByTitle = async (u, title) => (await api('GET', '/quizzes', tok(u))).data.find(z => z.title === title);

before(async () => {
  faisal = await signIn('bfschool', 'faisal@brightfuture.edu.pk');
  usman = await signIn('bfschool', 'usman@brightfuture.edu.pk');
  principal = await signIn('bfschool', 'principal@brightfuture.edu.pk');
  parent = await signIn('bfschool', 'parent@example.pk');
  student = await signIn('bfschool', 'hamza@students.brightfuture.edu.pk');
  opts = (await api('GET', '/quizzes/options', tok(faisal))).data;
  sec3a = opts.find(o => o.label === 'Class 3-A').sectionId;
  tenantId = (await sql(`SELECT id FROM portal.tenant WHERE code = 'bfschool'`))[0].id;
});

test('teacher builds a quiz: scope, validation, publish locks the paper, family is told', async () => {
  const sci = opts.find(o => o.sectionId === sec3a && o.subjectName === 'Science');
  assert.ok(sci, 'class teacher can set quizzes for every subject of the section');
  const base = { subjectId: sci.subjectId, sectionIds: [sec3a], title: 'Light and shadow', opensAt: hrs(-1), closesAt: hrs(48), timeLimitMin: 10 };

  const bad = await api('POST', '/quizzes', { ...tok(faisal), body: { ...base, closesAt: hrs(-2) } });
  assert.equal(bad.status, 422);
  assert.equal(bad.data.errors[0].field, 'closesAt');
  const usmanOpts = (await api('GET', '/quizzes/options', tok(usman))).data;
  const notHis = opts.find(o => o.sectionId === sec3a && !usmanOpts.some(u => u.sectionId === o.sectionId && u.subjectId === o.subjectId));
  const foreign = await api('POST', '/quizzes', { ...tok(usman), body: { ...base, subjectId: notHis.subjectId } });
  assert.equal(foreign.status, 422, 'only the teacher of that subject in the section');
  assert.equal((await api('POST', '/quizzes', { ...tok(principal), body: base })).status, 403);

  const created = await api('POST', '/quizzes', { ...tok(faisal), body: base });
  assert.equal(created.status, 201);
  myQuiz = created.data.id;
  assert.equal((await api('POST', `/quizzes/${myQuiz}/publish`, tok(faisal))).data.code, 'QUIZ_EMPTY');

  const twoRight = await api('POST', `/quizzes/${myQuiz}/questions`, { ...tok(faisal), body: { kind: 'single', prompt: 'Light travels in…', marks: 2, options: ['straight lines', 'circles'], correct: [0, 1] } });
  assert.equal(twoRight.status, 422);
  const add = (body) => api('POST', `/quizzes/${myQuiz}/questions`, { ...tok(faisal), body });
  assert.equal((await add({ kind: 'single', prompt: 'Light travels in…', marks: 2, options: ['straight lines', 'circles', 'zig-zags'], correct: [0] })).status, 201);
  assert.equal((await add({ kind: 'true_false', prompt: 'A shadow forms when light is blocked.', marks: 1, answer: true })).status, 201);
  assert.equal((await add({ kind: 'short', prompt: 'Name our main source of natural light.', marks: 1, accepted: ['Sun', 'the sun'] })).status, 201);
  assert.equal((await add({ kind: 'short', prompt: 'No accepted answers', marks: 1, accepted: [] })).status, 422);

  const full = (await api('GET', `/quizzes/${myQuiz}`, tok(faisal))).data;
  assert.equal(full.questions.length, 3);
  assert.equal(full.totalMarks, 4);
  assert.deepEqual(full.questions[0].answerKey, ['a']);

  const pub = await api('POST', `/quizzes/${myQuiz}/publish`, tok(faisal));
  assert.equal(pub.status, 200);
  assert.equal((await add({ kind: 'true_false', prompt: 'Late question', marks: 1, answer: false })).data.code, 'QUIZ_LOCKED');
  assert.equal((await api('PATCH', `/quizzes/${myQuiz}`, { ...tok(faisal), body: { timeLimitMin: 30 } })).data.code, 'QUIZ_LOCKED');
  assert.equal((await api('PATCH', `/quizzes/${myQuiz}`, { ...tok(faisal), body: { title: 'Light and shadows' } })).status, 200);
  const jobs = await sql(`SELECT count(*)::int AS n FROM portal.notification_job WHERE tenant_id = $1 AND event_code = 'QUIZ_PUBLISHED'`, [tenantId]);
  assert.notEqual(jobs[0].n, 0, 'students and guardians are notified');

  // Visible to the student and parent; staff view (with answer keys) is not
  const seen = await mineFor(student, 'Light and shadows');
  assert.equal(seen.state, 'open');
  assert.equal(seen.canStart, true);
  assert.equal((await api('GET', `/quizzes/${myQuiz}`, tok(student))).status, 404);
  assert.equal((await api('GET', '/quizzes', tok(parent))).status, 403);
  assert.ok(await mineFor(parent, 'Light and shadows'));
});

test('student attempt: no answer keys, resume, autosave, auto + teacher marking, one attempt only', async () => {
  const z = await mineFor(student, 'Parts of a plant');
  assert.equal(z.canStart, true);
  const paper = await api('POST', `/quizzes/${z.id}/attempts`, tok(student));
  assert.equal(paper.status, 200);
  assert.equal(paper.data.questions.length, 6);
  const text = JSON.stringify(paper.data);
  assert.ok(!text.includes('answerKey') && !text.includes('answer_key') && !text.includes('explanation'), 'nothing that gives answers away');
  const again = await api('POST', `/quizzes/${z.id}/attempts`, tok(student));
  assert.equal(again.data.attempt.id, paper.data.attempt.id, 'starting again resumes the open attempt');
  assert.ok(new Date(paper.data.attempt.deadlineAt) - new Date(paper.data.attempt.startedAt) <= 20 * 60000 + 1000);

  const qs = paper.data.questions;
  const optId = (qq, text) => qq.options.find(o => o.text === text).id;
  const byPrompt = p => qs.find(q => q.prompt.startsWith(p));
  const answers = [
    { questionId: byPrompt('Which part').id, response: [optId(byPrompt('Which part'), 'Root')] },
    { questionId: byPrompt('Where does').id, response: [optId(byPrompt('Where does'), 'Roots')] },   // wrong
    { questionId: byPrompt('The stem').id, response: ['true'] },
    { questionId: byPrompt('Which of these').id, response: ['Sunlight', 'Water', 'Air'].map(t => optId(byPrompt('Which of these'), t)) },
    { questionId: byPrompt('What do we call').id, response: '  The   Flower ' },
  ];
  const saved = await api('PUT', `/quizzes/attempts/${paper.data.attempt.id}/answers`, { ...tok(student), body: { answers } });
  assert.equal(saved.status, 200);
  const two = await api('PUT', `/quizzes/attempts/${paper.data.attempt.id}/answers`, { ...tok(student), body: { answers: [{ questionId: byPrompt('Which part').id, response: ['a', 'b'] }] } });
  assert.equal(two.status, 422, 'single choice takes one option');
  const resumed = (await api('GET', `/quizzes/attempts/${paper.data.attempt.id}`, tok(student))).data;
  assert.equal(resumed.inProgress, true);
  assert.equal(resumed.questions.find(q => q.prompt.startsWith('What do we call')).response, 'The   Flower');

  const long = { questionId: byPrompt('Explain').id, response: 'Leaves have chlorophyll which makes them green. They make food for the plant.' };
  const sub = await api('POST', `/quizzes/attempts/${paper.data.attempt.id}/submit`, { ...tok(student), body: { answers: [long] } });
  assert.equal(sub.status, 200);
  assert.equal(sub.data.attempt.status, 'submitted', 'the long answer waits for the teacher');
  assert.equal(sub.data.attempt.score, 6, '2 + 0 + 1 + 2 + 1 auto-marked so far');
  assert.equal(sub.data.released, true);
  assert.equal(sub.data.answersShown, true, 'one attempt used and answers are shown after results');
  assert.deepEqual(sub.data.questions.find(q => q.prompt.startsWith('Which part')).answerKey.length, 1);
  assert.equal((await api('POST', `/quizzes/${z.id}/attempts`, tok(student))).data.code, 'NO_ATTEMPTS_LEFT');
  assert.equal((await api('PUT', `/quizzes/attempts/${paper.data.attempt.id}/answers`, { ...tok(student), body: { answers } })).data.code, 'ATTEMPT_SUBMITTED');

  // Teacher marks the long answer; the attempt becomes final and the family is told
  const results = (await api('GET', `/quizzes/${z.id}/results`, tok(faisal))).data;
  const row = results.students.find(s => s.studentName === 'Hamza Sheikh' && s.bestAttemptId === paper.data.attempt.id);
  assert.ok(row?.toMark);
  assert.equal(results.summary.toMark, 2, 'Hamza and one classmate wait for marking');
  const tooMany = await api('POST', `/quizzes/attempts/${row.bestAttemptId}/mark`, { ...tok(faisal), body: { marks: [{ questionId: long.questionId, marks: 5 }] } });
  assert.equal(tooMany.status, 422);
  assert.equal((await api('POST', `/quizzes/attempts/${row.bestAttemptId}/mark`, { ...tok(usman), body: { marks: [{ questionId: long.questionId, marks: 3 }] } })).status === 200, false);
  const marked = await api('POST', `/quizzes/attempts/${row.bestAttemptId}/mark`, { ...tok(faisal), body: { marks: [{ questionId: long.questionId, marks: 3, feedback: 'Good. Mention sunlight too.' }] } });
  assert.equal(marked.status, 200);
  assert.equal(marked.data.status, 'graded');
  assert.equal(marked.data.score, 9);

  // Parent sees the result and the feedback
  const pz = await mineFor(parent, 'Parts of a plant');
  assert.equal(pz.best.score, 9);
  assert.equal(pz.canStart, false);
  const review = (await api('GET', `/quizzes/attempts/${pz.best.attemptId}`, tok(parent))).data;
  assert.equal(review.questions.find(q => q.kind === 'long').feedback, 'Good. Mention sunlight too.');
  const sent = await sql(`SELECT count(*)::int AS n FROM portal.notification_job WHERE tenant_id = $1 AND event_code = 'QUIZ_RESULT'`, [tenantId]);
  assert.notEqual(sent[0].n, 0);
});

test('deadline is enforced on the server: late saves submit what was saved', async () => {
  const paper = (await api('POST', `/quizzes/${myQuiz}/attempts`, tok(student))).data;
  const tf = paper.questions.find(q => q.kind === 'true_false');
  await api('PUT', `/quizzes/attempts/${paper.attempt.id}/answers`, { ...tok(student), body: { answers: [{ questionId: tf.id, response: ['true'] }] } });
  await sql(`UPDATE portal.quiz_attempt SET deadline_at = now() - interval '2 minutes', started_at = now() - interval '12 minutes' WHERE id = $1`, [paper.attempt.id]);
  const late = await api('PUT', `/quizzes/attempts/${paper.attempt.id}/answers`, { ...tok(student), body: { answers: [{ questionId: paper.questions[0].id, response: [paper.questions[0].options[0].id] }] } });
  assert.equal(late.status, 409);
  assert.equal(late.data.code, 'TIME_UP');
  const r = (await api('GET', `/quizzes/attempts/${paper.attempt.id}`, tok(student))).data;
  assert.equal(r.attempt.autoSubmitted, true);
  assert.equal(r.attempt.score, 1, 'only the answer saved before time ran out counts');
  assert.equal((await api('POST', `/quizzes/${myQuiz}/unpublish`, tok(faisal))).data.code, 'QUIZ_STARTED');
});

test('results after close: hidden until the teacher closes the quiz; second attempt allowed', async () => {
  const z = await mineFor(student, 'Fractions (revision)');
  assert.equal(z.state, 'scheduled');
  assert.equal((await api('POST', `/quizzes/${z.id}/attempts`, tok(student))).data.code, 'QUIZ_NOT_OPEN');
  await sql(`UPDATE portal.quiz SET opens_at = now() - interval '1 hour' WHERE id = $1`, [z.id]);

  const p1 = (await api('POST', `/quizzes/${z.id}/attempts`, tok(student))).data;
  const half = p1.questions.find(q => q.kind === 'single');
  const s1 = (await api('POST', `/quizzes/attempts/${p1.attempt.id}/submit`, { ...tok(student), body: { answers: [
    { questionId: half.id, response: [half.options.find(o => o.text === '2/4').id] },
    { questionId: p1.questions.find(q => q.kind === 'short').id, response: '2/4' },
  ] } })).data;
  assert.equal(s1.released, false);
  assert.equal(s1.attempt.score, null);
  assert.ok(!JSON.stringify(s1).includes('answerKey'));
  assert.equal((await mineFor(student, 'Fractions (revision)')).attemptsLeft, 1);
  const p2 = (await api('POST', `/quizzes/${z.id}/attempts`, tok(student))).data;
  assert.equal(p2.attempt.attemptNo, 2);

  // Closing submits the open second attempt and releases results
  const staffQuiz = await quizByTitle(faisal, 'Fractions (revision)');
  assert.equal((await api('POST', `/quizzes/${staffQuiz.id}/close`, tok(faisal))).status, 200);
  const after = await mineFor(student, 'Fractions (revision)');
  assert.equal(after.state, 'closed');
  assert.equal(after.best.score, 4);
  assert.equal(after.attempts[1].autoSubmitted, true);
  const review = (await api('GET', `/quizzes/attempts/${after.best.attemptId}`, tok(student))).data;
  assert.equal(review.answersShown, true);
});

test('oversight and reports: Principal sees every quiz and results; dashboards', async () => {
  const list = (await api('GET', '/quizzes', tok(principal))).data;
  assert.ok(list.some(z => z.title === 'Urdu haroof aur alfaaz' && z.state === 'draft'));
  const eng = list.find(z => z.title === 'Nouns and verbs');
  assert.equal(eng.state, 'closed');
  const r = (await api('GET', `/quizzes/${eng.id}/results`, tok(principal))).data;
  assert.equal(r.quiz.canManage, false);
  assert.ok(r.summary.submitted >= 10 && r.summary.notStarted >= 1);
  assert.ok(r.summary.averagePct > 0 && r.summary.averagePct <= 100);
  const q4 = r.questions.find(q => q.prompt.startsWith('Write the plural'));
  assert.ok(q4.correct < q4.seen, 'per-question correct counts');
  assert.equal((await api('POST', `/quizzes/${eng.id}/duplicate`, tok(principal))).status, 403);

  const copy = await api('POST', `/quizzes/${eng.id}/duplicate`, tok(faisal));
  assert.equal(copy.status, 200);
  const dup = (await api('GET', `/quizzes/${copy.data.id}`, tok(faisal))).data;
  assert.equal(dup.status, 'draft');
  assert.equal(dup.questions.length, 5);
  assert.ok(new Date(dup.opensAt) > new Date());

  const sd = (await api('GET', '/dashboards/me', tok(student))).data;
  assert.ok(sd.tiles.some(t => t.key === 'quizOpen'));
  const td = (await api('GET', '/dashboards/me', tok(faisal))).data;
  assert.equal(td.tiles.find(t => t.key === 'quizMark').value, 1, 'the classmate still waits for marking');
});

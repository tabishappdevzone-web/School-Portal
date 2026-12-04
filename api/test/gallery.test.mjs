// Event photo gallery (SRS FR-NOT-08, Release 2): albums with consent and access controls; publication only after
// approval by someone other than the submitter; photos of students without photo consent never reach families;
// reported photos are hidden until reviewed; consent history with text version.
// Run after a fresh seed: npm run test:fresh
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { api, signIn, PNG } from './helpers.mjs';

let admin, principal, faisal, usman, parent, student, sec3a, otherSec, hamzaId;
const tok = u => ({ token: u.accessToken });
const albums = async u => (await api('GET', '/gallery/albums', tok(u))).data;
const byTitle = async (u, title) => (await albums(u)).find(x => x.title === title);

async function upload(u, name = 'photo.png') {
  const up = await api('POST', '/files', { ...tok(u), body: { fileName: name, mimeType: 'image/png', sizeBytes: PNG.length } });
  const put = await fetch('http://localhost:3000' + up.data.uploadUrl, { method: 'PUT', body: PNG, headers: { 'Content-Type': 'image/png' } });
  assert.equal(put.status, 200);
  return up.data.fileId;
}

before(async () => {
  admin = await signIn('bfschool', 'admin@brightfuture.edu.pk');
  principal = await signIn('bfschool', 'principal@brightfuture.edu.pk');
  faisal = await signIn('bfschool', 'faisal@brightfuture.edu.pk');
  usman = await signIn('bfschool', 'usman@brightfuture.edu.pk');
  parent = await signIn('bfschool', 'parent@example.pk');
  student = await signIn('bfschool', 'hamza@students.brightfuture.edu.pk');
  const opts = (await api('GET', '/gallery/options', tok(faisal))).data;
  sec3a = opts.sections.find(s => s.label === 'Class 3-A').id;
  const all = (await api('GET', '/gallery/options', tok(admin))).data.sections;
  otherSec = all.find(s => !opts.sections.some(o => o.id === s.id)).id;
  hamzaId = (await api('GET', '/students', tok(parent))).data.data.find(s => s.fullName === 'Hamza Sheikh').id;
});

test('families see only published albums meant for them, and never photos without consent', async () => {
  const list = await albums(parent);
  assert.deepEqual(list.map(a => a.title), ['Annual Sports Day 2026'], 'drafts and albums waiting for approval are not shown');
  const sports = list[0];
  const view = (await api('GET', `/gallery/albums/${sports.id}`, tok(parent))).data;
  const captions = view.photos.map(p => p.caption);
  assert.ok(captions.includes('Class 3 sack race'));
  assert.ok(!captions.includes('Tug of war: Red house vs Blue house'), 'a tagged child whose guardian said no');
  assert.ok(!captions.includes('Relay race finish'), 'a tagged child never asked');
  assert.ok(!captions.includes('Behind the stage'), 'reported photo stays hidden');
  assert.equal(view.photos.length, 5);
  assert.deepEqual(view.photos.find(p => p.caption === 'Class 3 sack race').myChildren, ['Hamza Sheikh'], 'only own children are named');
  assert.equal(view.photos[0].students, undefined, 'no other children’s names or consent for families');
  assert.equal(sports.photos, 5);

  // The image itself is served with a short-lived signed link
  const img = await fetch('http://localhost:3000' + view.photos[0].url);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');

  // Staff with oversight see everything, with why a photo is withheld
  const staff = (await api('GET', `/gallery/albums/${sports.id}`, tok(principal))).data;
  assert.equal(staff.counts.photos, 8);
  assert.equal(staff.counts.withheld, 2);
  assert.equal(staff.counts.hidden, 1);
  assert.equal(staff.photos.find(p => p.caption === 'Relay race finish').withheldFor.length, 1);

  const fair = await byTitle(principal, 'Class 3-A Science Fair');
  assert.equal((await api('GET', `/gallery/albums/${fair.id}`, tok(parent))).status, 404);
  assert.equal((await api('GET', `/gallery/albums/${fair.id}`, tok(usman))).status === 200, false, 'other teachers do not see a colleague’s unpublished album');
});

test('teacher builds an album for own sections; approval by someone else publishes it', async () => {
  const bad = await api('POST', '/gallery/albums', { ...tok(faisal), body: { title: 'Somebody else’s class', eventDate: '2026-11-20', sectionIds: [otherSec] } });
  assert.equal(bad.status, 422);
  const wide = await api('POST', '/gallery/albums', { ...tok(faisal), body: { title: 'Whole school', eventDate: '2026-11-20', schoolWide: true } });
  assert.equal(wide.status, 422, 'only the office makes whole-school albums');

  const created = await api('POST', '/gallery/albums', { ...tok(faisal), body: { title: 'Class 3-A Art Day', eventDate: '2026-11-28', sectionIds: [sec3a] } });
  assert.equal(created.status, 201);
  const id = created.data.id;
  assert.equal((await api('POST', `/gallery/albums/${id}/submit`, tok(faisal))).data.code, 'ALBUM_EMPTY');

  const taggable = (await api('GET', `/gallery/albums/${id}/students`, tok(faisal))).data;
  assert.ok(taggable.some(s => s.id === hamzaId));
  const foreignFile = await upload(usman);
  assert.equal((await api('POST', `/gallery/albums/${id}/photos`, { ...tok(faisal), body: { fileId: foreignFile } })).status, 422, 'only your own uploads');
  const f1 = await upload(faisal, 'art-1.png');
  const p1 = await api('POST', `/gallery/albums/${id}/photos`, { ...tok(faisal), body: { fileId: f1, caption: 'Hamza painting', studentIds: [hamzaId] } });
  assert.equal(p1.status, 201);
  const f2 = await upload(faisal, 'art-2.png');
  assert.equal((await api('POST', `/gallery/albums/${id}/photos`, { ...tok(faisal), body: { fileId: f2, caption: 'Wall display' } })).status, 201);
  const f3 = await upload(faisal, 'art-3.png');
  assert.equal((await api('POST', `/gallery/albums/${id}/photos`, { ...tok(faisal), body: { fileId: f3, studentIds: ['00000000-0000-0000-0000-000000000001'] } })).status, 422);

  assert.equal((await api('POST', `/gallery/albums/${id}/submit`, tok(faisal))).status, 200);
  assert.equal((await api('POST', `/gallery/albums/${id}/photos`, { ...tok(faisal), body: { fileId: f3 } })).data.code, 'ALBUM_LOCKED');
  assert.ok(!(await albums(parent)).some(a => a.id === id), 'not visible before approval');

  // Rejection sends it back with a note; resubmit; approval publishes it
  assert.equal((await api('POST', `/gallery/albums/${id}/review`, { ...tok(principal), body: { decision: 'reject' } })).status, 422, 'a reason is needed');
  const rej = await api('POST', `/gallery/albums/${id}/review`, { ...tok(principal), body: { decision: 'reject', note: 'Please add a caption to every photo.' } });
  assert.equal(rej.data.status, 'draft');
  assert.equal((await api('GET', `/gallery/albums/${id}`, tok(faisal))).data.reviewNote, 'Please add a caption to every photo.');
  assert.equal((await api('POST', `/gallery/albums/${id}/submit`, tok(faisal))).status, 200);
  const ok = await api('POST', `/gallery/albums/${id}/review`, { ...tok(admin), body: { decision: 'approve' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.status, 'published');
  assert.equal(ok.data.shown, 2);
  assert.ok((await albums(parent)).some(a => a.id === id));
  assert.ok((await albums(student)).some(a => a.id === id));

  // Self-approval is refused
  const own = await api('POST', '/gallery/albums', { ...tok(admin), body: { title: 'Office album', eventDate: '2026-11-30', schoolWide: true } });
  const of = await upload(admin, 'office.png');
  await api('POST', `/gallery/albums/${own.data.id}/photos`, { ...tok(admin), body: { fileId: of, caption: 'Front gate' } });
  await api('POST', `/gallery/albums/${own.data.id}/submit`, tok(admin));
  assert.equal((await api('POST', `/gallery/albums/${own.data.id}/review`, { ...tok(admin), body: { decision: 'approve' } })).status, 403);
  assert.equal((await api('POST', `/gallery/albums/${own.data.id}/review`, { ...tok(principal), body: { decision: 'approve' } })).status, 200);
  assert.equal((await api('POST', `/gallery/albums/${id}/review`, { ...tok(faisal), body: { decision: 'approve' } })).status, 403, 'teachers cannot approve');
});

test('photo consent: guardian decides, the change applies at once, history keeps the text version', async () => {
  const mine = (await api('GET', '/gallery/consent', tok(parent))).data;
  assert.equal(mine.consentVersion, 'GAL-1');
  assert.equal(mine.students.find(s => s.studentId === hamzaId).decision, 'yes');

  const sports = await byTitle(parent, 'Annual Sports Day 2026');
  const before = (await api('GET', `/gallery/albums/${sports.id}`, tok(parent))).data.photos.length;
  assert.equal((await api('PUT', `/gallery/consent/${hamzaId}`, { ...tok(parent), body: { decision: 'no' } })).status, 200);
  const after = (await api('GET', `/gallery/albums/${sports.id}`, tok(parent))).data.photos;
  assert.equal(after.length, before - 1, 'the sack race photo with Hamza disappears');
  assert.ok(!after.some(p => p.caption === 'Class 3 sack race'));
  await api('PUT', `/gallery/consent/${hamzaId}`, { ...tok(parent), body: { decision: 'yes' } });

  // Another family's child cannot be changed by this parent; the office needs evidence
  const relay = (await api('GET', `/gallery/albums/${sports.id}`, tok(principal))).data.photos.find(p => p.caption === 'Relay race finish');
  const other = relay.students[0];
  assert.equal(other.consent, null, 'the relay runner was never asked');
  assert.equal((await api('PUT', `/gallery/consent/${other.studentId}`, { ...tok(parent), body: { decision: 'yes' } })).status, 404);
  assert.equal((await api('PUT', `/gallery/consent/${other.studentId}`, { ...tok(principal), body: { decision: 'yes' } })).status, 422);
  assert.equal((await api('PUT', `/gallery/consent/${other.studentId}`, { ...tok(principal), body: { decision: 'yes', evidence: 'Signed paper form, 3 Dec' } })).status, 200);
  assert.ok((await api('GET', `/gallery/albums/${sports.id}`, tok(parent))).data.photos.some(p => p.caption === 'Relay race finish'), 'now shown');

  // New consent wording starts a new version; old answers stay on record with theirs
  const s = await api('PUT', '/gallery/settings', { ...tok(principal), body: { consentText: 'I allow the school to show photos of my child from school events and trips in the portal gallery. I can change this at any time.' } });
  assert.equal(s.data.consentVersion, 2);
  await api('PUT', `/gallery/consent/${hamzaId}`, { ...tok(parent), body: { decision: 'yes' } });
  const hist = (await api('GET', `/gallery/consent/${hamzaId}/history`, tok(parent))).data;
  assert.equal(hist[0].textVersion, 'GAL-2');
  assert.ok(hist.some(h => h.textVersion === 'GAL-1' && h.decision === 'no'));
  const sec = (await api('GET', `/gallery/consent?sectionId=${sec3a}`, tok(principal))).data;
  assert.equal(sec.students.find(s => s.studentId === other.studentId).source, 'office');
  assert.equal((await api('PUT', '/gallery/settings', { ...tok(faisal), body: { consentText: 'x'.repeat(30) } })).status, 403);
});

test('reports hide a photo at once; the school keeps or removes it', async () => {
  const sports = await byTitle(parent, 'Annual Sports Day 2026');
  const photo = (await api('GET', `/gallery/albums/${sports.id}`, tok(student))).data.photos.find(p => p.caption === 'Parents cheering from the stands');
  const r = await api('POST', `/gallery/photos/${photo.id}/report`, { ...tok(student), body: { reason: 'My friend does not want this photo here.' } });
  assert.equal(r.status, 200);
  assert.equal((await api('POST', `/gallery/photos/${photo.id}/report`, { ...tok(student), body: { reason: 'Again please remove it.' } })).status, 409);
  assert.ok(!(await api('GET', `/gallery/albums/${sports.id}`, tok(parent))).data.photos.some(p => p.id === photo.id), 'hidden for everyone');

  const open = (await api('GET', '/gallery/reports', tok(principal))).data;
  assert.equal(open.length, 2, 'the seeded report and this one');
  assert.equal((await api('GET', '/gallery/reports', tok(faisal))).status, 403);
  const mine = open.find(x => x.photoId === photo.id);
  assert.equal((await api('POST', `/gallery/reports/${mine.id}/resolve`, { ...tok(principal), body: { decision: 'keep', note: 'Spoke to the family; photo shows the crowd only.' } })).data.status, 'kept');
  assert.ok((await api('GET', `/gallery/albums/${sports.id}`, tok(parent))).data.photos.some(p => p.id === photo.id), 'back after review');

  const seeded = open.find(x => x.photoId !== photo.id);
  assert.equal((await api('POST', `/gallery/reports/${seeded.id}/resolve`, { ...tok(principal), body: { decision: 'remove', note: 'Removed at the parent’s request.' } })).data.status, 'removed');
  const staff = (await api('GET', `/gallery/albums/${sports.id}`, tok(principal))).data;
  assert.ok(!staff.photos.some(p => p.id === seeded.photoId), 'removed photos are gone even for staff');

  const dash = (await api('GET', '/dashboards/me', tok(principal))).data;
  assert.ok(dash.tiles.some(t => t.key === 'galleryApprove'));
});

// Books & notes (digital library teachers share) acceptance tests. Run after a fresh seed: npm run test:fresh
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { api, signIn } from './helpers.mjs';

const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');
const ZIP = Buffer.from('504b0304140000000800000000000000000000000000000000000000', 'hex'); // PowerPoint files are ZIP containers
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

let admin, usman, amna, parent;
const tok = u => ({ token: u.accessToken });

async function upload(u, { name = 'notes.pdf', mime = 'application/pdf', buf = PDF, purpose = 'resource' } = {}) {
  const up = await api('POST', '/files', { ...tok(u), body: { fileName: name, mimeType: mime, sizeBytes: buf.length, purpose } });
  assert.equal(up.status, 201, JSON.stringify(up.data));
  const put = await fetch('http://localhost:3000' + up.data.uploadUrl, { method: 'PUT', body: buf, headers: { 'Content-Type': mime } });
  assert.equal(put.status, 200, await put.text());
  return up.data.fileId;
}

before(async () => {
  admin = await signIn('bfschool', 'admin@brightfuture.edu.pk');
  usman = await signIn('bfschool', 'usman@brightfuture.edu.pk');
  amna = await signIn('bfschool', 'amna@brightfuture.edu.pk');
  parent = await signIn('bfschool', 'parent@example.pk');
});

test('teachers browse the shared books and notes; filters and search; families have no access', async () => {
  const all = await api('GET', '/resources?page=1', tok(amna));
  assert.equal(all.status, 200);
  assert.ok(all.data.page.total >= 6, 'seeded books and notes');
  const fractions = all.data.data.find(r => r.title.startsWith('Fractions'));
  assert.equal(fractions.uploaderName, 'Usman Tariq');
  assert.equal(fractions.subjectName, 'Mathematics');
  assert.equal(fractions.className, 'Class 3');
  assert.equal(fractions.canEdit, false, 'not your own');
  assert.equal(fractions.canRemove, false);
  const papers = await api('GET', '/resources?kind=past_paper', tok(amna));
  assert.ok(papers.data.data.length >= 1 && papers.data.data.every(r => r.kind === 'past_paper'));
  const found = await api('GET', '/resources?q=grammar', tok(amna));
  assert.ok(found.data.data.some(r => r.title.includes('Grammar')));
  const opts = await api('GET', '/resources/options', tok(amna));
  assert.ok(opts.data.classes.includes('Class 3') && opts.data.subjects.length > 0);
  assert.equal(new Set(opts.data.classes).size, opts.data.classes.length, 'one entry per class name across campuses');
  assert.equal((await api('GET', '/resources', tok(parent))).status, 403);
});

test('a teacher adds notes; others open and download them; only the owner edits; the office can remove', async () => {
  const fileId = await upload(usman, { name: 'decimals.pdf' });
  const bad = await api('POST', '/resources', { ...tok(usman), body: { kind: 'notes', title: 'x', fileId } });
  assert.equal(bad.status, 422, 'title needs two letters');
  const subjects = (await api('GET', '/resources/options', tok(usman))).data.subjects;
  const math = subjects.find(s => s.name === 'Mathematics');
  const add = await api('POST', '/resources', { ...tok(usman), body: { kind: 'notes', title: 'Decimals made easy', subjectId: math.id, className: 'Class 4', description: 'Place value and adding decimals.', fileId } });
  assert.equal(add.status, 201, JSON.stringify(add.data));
  assert.equal(add.data.canEdit, true);
  assert.equal((await api('POST', '/resources', { ...tok(usman), body: { kind: 'notes', title: 'Again', fileId } })).status, 409, 'one entry per file');
  const someoneElses = await upload(amna, { name: 'mine.pdf' });
  assert.equal((await api('POST', '/resources', { ...tok(usman), body: { kind: 'notes', title: 'Not mine', fileId: someoneElses } })).status, 422, 'only your own upload');
  assert.equal((await api('POST', '/resources', { ...tok(usman), body: { kind: 'notes', title: 'No class', fileId: someoneElses, className: 'Class 99' } })).status, 422);

  // Another teacher sees it, opens it and downloads it (counted); the file comes back as an attachment.
  const seen = (await api('GET', '/resources?q=decimals', tok(amna))).data.data.find(r => r.id === add.data.id);
  assert.ok(seen, 'other teachers see new uploads');
  assert.equal(seen.mine, false);
  const view = await api('GET', `/resources/${add.data.id}/link`, tok(amna));
  assert.equal(view.status, 200);
  assert.ok(!view.data.url.includes('dl=1'));
  const dl = await api('GET', `/resources/${add.data.id}/link?download=1`, tok(amna));
  const file = await fetch('http://localhost:3000' + dl.data.url);
  assert.equal(file.status, 200);
  assert.match(file.headers.get('content-disposition'), /^attachment; filename="decimals\.pdf"/);
  assert.equal(Buffer.from(await file.arrayBuffer()).subarray(0, 4).toString(), '%PDF');
  const after = (await api('GET', '/resources?q=decimals', tok(amna))).data.data.find(r => r.id === add.data.id);
  assert.equal(after.downloadCount, 1, 'opening is not counted; downloading is');

  // Only the owner edits; another teacher cannot remove; the School Admin can.
  assert.equal((await api('PUT', `/resources/${add.data.id}`, { ...tok(amna), body: { kind: 'notes', title: 'Changed' } })).status, 403);
  const edit = await api('PUT', `/resources/${add.data.id}`, { ...tok(usman), body: { kind: 'worksheet', title: 'Decimals — worksheet', subjectId: math.id, className: 'Class 4' } });
  assert.equal(edit.status, 200);
  assert.equal(edit.data.kind, 'worksheet');
  assert.equal((await api('DELETE', `/resources/${add.data.id}`, tok(amna))).status, 403);
  assert.equal((await api('DELETE', `/resources/${add.data.id}`, tok(admin))).status, 204);
  assert.ok(!(await api('GET', '/resources?q=decimals', tok(usman))).data.data.some(r => r.id === add.data.id), 'removed items are hidden');
  assert.equal((await api('GET', `/resources/${add.data.id}/link`, tok(usman))).status, 404);
});

test('uploads for the library: PowerPoint and files up to 25 MB; other uploads keep the 10 MB, no-PowerPoint rule', async () => {
  const slides = await upload(amna, { name: 'plants.pptx', mime: PPTX, buf: ZIP });
  const add = await api('POST', '/resources', { ...tok(amna), body: { kind: 'notes', title: 'Plants — slides', fileId: slides } });
  assert.equal(add.status, 201, JSON.stringify(add.data));
  assert.equal((await api('POST', '/files', { ...tok(amna), body: { fileName: 'x.pptx', mimeType: PPTX, sizeBytes: 100 } })).status, 422, 'no PowerPoint outside the library');
  const big = 20 * 1024 * 1024;
  assert.equal((await api('POST', '/files', { ...tok(amna), body: { fileName: 'book.pdf', mimeType: 'application/pdf', sizeBytes: big, purpose: 'resource' } })).status, 201);
  assert.equal((await api('POST', '/files', { ...tok(amna), body: { fileName: 'book.pdf', mimeType: 'application/pdf', sizeBytes: big } })).status, 422);
  assert.equal((await api('POST', '/files', { ...tok(amna), body: { fileName: 'huge.pdf', mimeType: 'application/pdf', sizeBytes: 26 * 1024 * 1024, purpose: 'resource' } })).status, 422);
  // Families cannot use the library's upload allowance.
  assert.equal((await api('POST', '/files', { ...tok(parent), body: { fileName: 'book.pdf', mimeType: 'application/pdf', sizeBytes: big, purpose: 'resource' } })).status, 422);
  assert.equal((await api('DELETE', `/resources/${add.data.id}`, tok(amna))).status, 204, 'the owner can remove their own');
});

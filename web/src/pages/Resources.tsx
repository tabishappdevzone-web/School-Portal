import { useEffect, useState } from 'react';
import { api, qs, uploadFile } from '../api';
import { useAuth } from '../auth';
import { useT } from '../i18n';
import { Confirm, Empty, ErrorBox, errorText, Field, fmtDate, Icon, Loading, Modal, PageHead, Pagination, useAsync, usePaged, useToast } from '../ui';

export const KIND_LABEL: Record<string, string> = { book: 'E-book', notes: 'Notes', worksheet: 'Worksheet', past_paper: 'Past paper', other: 'Other' };
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const ACCEPT = `.pdf,.docx,.pptx,.jpg,.jpeg,.png,application/pdf,${DOCX},${PPTX},image/jpeg,image/png`;
const MAX_MB = 25;

const fileType = (mime: string) => mime === 'application/pdf' ? 'PDF' : mime === DOCX ? 'Word' : mime === PPTX ? 'PowerPoint' : mime?.startsWith('image/') ? 'Picture' : 'File';
export const fmtSize = (b: number) => b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`;

/** Opens the file in a new tab, or saves it (download=true, counted). */
async function getFile(id: string, download: boolean) {
  const l = await api.get<{ url: string; fileName: string }>(`/resources/${id}/link${download ? '?download=1' : ''}`);
  if (!download) { window.open(l.url, '_blank', 'noopener'); return; }
  const a = document.createElement('a');
  a.href = l.url; a.download = l.fileName; document.body.appendChild(a); a.click(); a.remove();
}

/** Books & notes: teachers share books, notes, worksheets and past papers; every teacher can open and download them. */
export function ResourcesPage() {
  const { can } = useAuth();
  const t = useT();
  const toast = useToast();
  const [q, setQ] = useState('');
  const [kind, setKind] = useState('');
  const [subjectId, setSubjectId] = useState('');
  const [className, setClassName] = useState('');
  const [mine, setMine] = useState(false);
  const [form, setForm] = useState<{ existing?: any } | null>(null);
  const [removing, setRemoving] = useState<any>(null);
  const opts = useAsync(() => api.get('/resources/options'), []);
  const list = usePaged(p => api.get(`/resources${qs({ q, kind, subjectId, className, mine: mine || undefined, page: p })}`), [q, kind, subjectId, className, mine]);
  const open = async (r: any, download: boolean) => {
    try { await getFile(r.id, download); if (download) setTimeout(list.reload, 800); } catch (e) { toast(errorText(e), 'bad'); }
  };
  return (
    <>
      <PageHead title={t('Books & notes')} sub="Books, notes, worksheets and past papers shared by teachers. Open them here or download them."
        actions={can('resources.share') && <button className="btn primary" onClick={() => setForm({})}><Icon name="i-upload" size="sm" /> Add book or notes</button>} />
      <div className="toolbar">
        <input className="input search-in" placeholder="Search title, author or file name…" value={q} onChange={e => setQ(e.target.value)} aria-label="Search books and notes" />
        <select className="input" value={kind} onChange={e => setKind(e.target.value)} aria-label="Type"><option value="">All types</option>
          {Object.entries(KIND_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
        <select className="input" value={subjectId} onChange={e => setSubjectId(e.target.value)} aria-label="Subject"><option value="">All subjects</option>
          {opts.data?.subjects.map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}</select>
        <select className="input" value={className} onChange={e => setClassName(e.target.value)} aria-label="Class"><option value="">All classes</option>
          {opts.data?.classes.map((c: string) => <option key={c} value={c}>{c}</option>)}</select>
        {can('resources.share') && <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={mine} onChange={e => setMine(e.target.checked)} /> Added by me</label>}
      </div>
      {list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : <div className="card"><div className="tbl-wrap" tabIndex={0}>
        <table className="tbl cardify">
          <thead><tr><th>Title</th><th>Subject / class</th><th>Added by</th><th>Downloads</th><th aria-label="Actions" /></tr></thead>
          <tbody>{list.rows.map((r: any) => (
            <tr key={r.id}>
              <td data-l="Title"><div className="res-title"><span className={`res-kind k-${r.kind}`}>{KIND_LABEL[r.kind]}</span>
                <div><b>{r.title}</b>{r.author && <span className="muted"> — {r.author}</span>}
                  <div className="muted small">{fileType(r.mimeType)} · {fmtSize(r.sizeBytes)}</div>
                  {r.description && <div className="small res-desc">{r.description}</div>}</div></div></td>
              <td data-l="Subject / class">{r.subjectName ?? <span className="muted">—</span>}{r.className && <div className="muted small">{r.className}</div>}</td>
              <td data-l="Added by">{r.uploaderName}{r.mine && <span className="muted small"> · {t('You')}</span>}<div className="muted small">{fmtDate(r.createdAt)}</div></td>
              <td data-l="Downloads">{r.downloadCount}</td>
              <td><div className="row" style={{ gap: 6, justifyContent: 'flex-end', flexWrap: 'nowrap' }}>
                <button className="btn sm" onClick={() => open(r, false)}><Icon name="i-eye" size="sm" /> Open</button>
                <button className="btn sm primary" onClick={() => open(r, true)}><Icon name="i-download" size="sm" /> Download</button>
                {r.canEdit && <button className="icon-btn" aria-label={`Edit ${r.title}`} title="Edit" onClick={() => setForm({ existing: r })}><Icon name="i-pen" size="sm" /></button>}
                {r.canRemove && <button className="icon-btn" aria-label={`Remove ${r.title}`} title="Remove" onClick={() => setRemoving(r)}><Icon name="i-x" size="sm" /></button>}
              </div></td>
            </tr>))}</tbody>
        </table>
        {list.loading && !list.rows.length && <Loading />}
        {!list.loading && !list.rows.length && <Empty text={q || kind || subjectId || className || mine ? 'Nothing matches these filters.' : 'No books or notes yet.'} icon="i-book">
          {can('resources.share') && !q && !kind && !subjectId && !className && !mine && <button className="btn primary" onClick={() => setForm({})}><Icon name="i-upload" size="sm" /> Add the first one</button>}
        </Empty>}
        <Pagination list={list} />
      </div></div>}
      {form && <ResourceForm existing={form.existing} opts={opts.data} onClose={() => setForm(null)}
        onDone={() => { setForm(null); list.reload(); }} />}
      {removing && <Confirm title="Remove from the library?" danger confirmLabel="Remove" onClose={() => setRemoving(null)}
        text={<><b>{removing.title}</b><br />It will no longer show in Books &amp; notes for anyone.</>}
        onConfirm={async () => { await api.del(`/resources/${removing.id}`); toast('Removed from the library'); list.reload(); }} />}
    </>
  );
}

function ResourceForm({ existing, opts, onClose, onDone }: { existing?: any; opts?: any; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [file, setFile] = useState<File | null>(null);
  const [v, setV] = useState({
    kind: existing?.kind ?? 'notes', title: existing?.title ?? '', author: existing?.author ?? '', description: existing?.description ?? '',
    subjectId: existing?.subjectId ?? '', className: existing?.className ?? '',
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) => setV(x => ({ ...x, [k]: e.target.value }));
  const fileErr = file && file.size > MAX_MB * 1048576 ? `The file is ${fmtSize(file.size)}. Files must be ${MAX_MB} MB or smaller.` : null;
  // A new file suggests a title from its name when none is written yet.
  useEffect(() => { if (file && !v.title.trim()) setV(x => ({ ...x, title: file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim().slice(0, 200) })); }, [file]);
  const save = async () => {
    setErr(null); setBusy(true);
    try {
      const body = { ...v, author: v.author || null, description: v.description || null, subjectId: v.subjectId || null, className: v.className || null };
      if (existing) await api.put(`/resources/${existing.id}`, body);
      else {
        const fileId = await uploadFile(file!, {}, { purpose: 'resource' });
        await api.post('/resources', { ...body, fileId });
      }
      toast(existing ? 'Changes saved' : 'Added to Books & notes. Every teacher can see it now.');
      onDone();
    } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <Modal title={existing ? 'Edit book or notes' : 'Add book or notes'} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={busy || (!existing && (!file || !!fileErr)) || v.title.trim().length < 2} onClick={save}>{busy ? (existing ? 'Saving…' : 'Uploading…') : existing ? 'Save' : 'Add'}</button>
    </>}>
      <div className="form-grid">
        {!existing && <Field label="File" required full hint={`PDF, Word, PowerPoint, JPG or PNG — up to ${MAX_MB} MB`} error={fileErr ?? undefined}>
          <input className="input" type="file" accept={ACCEPT} onChange={e => setFile(e.target.files?.[0] ?? null)} />
        </Field>}
        {existing && <div className="info full" style={{ gridColumn: '1 / -1' }}><Icon name="i-paperclip" /><span>{existing.fileName} · {fmtSize(existing.sizeBytes)}</span></div>}
        <Field label="What is it" required><select className="input" value={v.kind} onChange={set('kind')}>
          {Object.entries(KIND_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
        <Field label="Title" required><input className="input" value={v.title} maxLength={200} onChange={set('title')} placeholder="e.g. Chapter 3 notes — Fractions" /></Field>
        <Field label="Author"><input className="input" value={v.author} maxLength={150} onChange={set('author')} placeholder={v.kind === 'book' ? 'Writer of the book' : 'Optional'} /></Field>
        <Field label="Subject"><select className="input" value={v.subjectId} onChange={set('subjectId')}><option value="">Any subject</option>
          {opts?.subjects.map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></Field>
        <Field label="Class"><select className="input" value={v.className} onChange={set('className')}><option value="">Any class</option>
          {opts?.classes.map((c: string) => <option key={c} value={c}>{c}</option>)}</select></Field>
        <Field label="Description" full><textarea className="input" rows={3} maxLength={1000} value={v.description} onChange={set('description')} placeholder="What is inside, which chapters, how to use it…" /></Field>
      </div>
      {err && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{err}</span></div>}
    </Modal>
  );
}

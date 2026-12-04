// Event photo gallery (SRS FR-NOT-08, Release 2). Teachers make albums for their sections (the office for the whole
// school); the Principal or School Admin approves before families see them. Photos of a student whose guardian has not
// given photo consent are never shown to families; anyone can report a photo, which hides it until the school decides.
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, uploadFile } from '../api';
import { useAuth } from '../auth';
import { useT } from '../i18n';
import {
  Card, Confirm, Empty, ErrorBox, Field, fmtDate, fmtDateTime, Icon, Loading, Modal, PageHead, StatusChip, Tabs,
  errorText, useAsync, useForm, useToast,
} from '../ui';

const isoToday = () => new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10);

// =================================================================== entry
export function GalleryPage() {
  const t = useT();
  const { can, me } = useAuth();
  const [params, setParams] = useSearchParams();
  const approver = can('gallery.approve');
  const manage = can('gallery.manage');
  const [add, setAdd] = useState(false);
  const nav = useNavigate();
  type Tab = 'albums' | 'submitted' | 'reports' | 'consent' | 'settings';
  const tabs: [Tab, string][] = approver
    ? [['albums', t('Albums')], ['submitted', t('Waiting for approval')], ['reports', t('Reported photos')], ['consent', t('Photo consent')], ['settings', t('Settings')]]
    : [];
  const tab = (tabs.find(x => x[0] === params.get('tab'))?.[0] ?? 'albums') as Tab;
  const family = me?.activeRole === 'parent' || me?.activeRole === 'student';
  return (
    <div className="page">
      <PageHead title={t('Photo gallery')} sub={family ? t('Photos from school events') : t('Event albums for your sections; families see them after approval')}
        actions={manage ? <button className="btn primary" onClick={() => setAdd(true)}><Icon name="i-plus" size="sm" /> {t('New album')}</button> : undefined} />
      {me?.activeRole === 'parent' && <ConsentCard />}
      {tabs.length > 0 && <Tabs tabs={tabs} value={tab} onChange={k => setParams(k === 'albums' ? {} : { tab: k })} />}
      <div style={{ marginTop: tabs.length ? 14 : 0 }}>
        {tab === 'albums' && <AlbumGrid />}
        {tab === 'submitted' && <AlbumGrid status="submitted" />}
        {tab === 'reports' && <ReportsTab />}
        {tab === 'consent' && <ConsentTab />}
        {tab === 'settings' && <SettingsTab />}
      </div>
      {add && <AlbumModal onClose={() => setAdd(false)} onSaved={id => nav(`/gallery/${id}`)} />}
    </div>
  );
}

function AlbumGrid({ status }: { status?: string }) {
  const t = useT();
  const list = useAsync<any[]>(() => api.get(`/gallery/albums${status ? `?status=${status}` : ''}`), [status]);
  if (list.loading && !list.data) return <Loading />;
  if (list.error) return <ErrorBox error={list.error} onRetry={list.reload} />;
  if (!list.data!.length) return <Empty text={status ? t('No albums are waiting for approval.') : t('No photo albums yet.')} icon="i-image" />;
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))', gap: 16 }}>
      {list.data!.map(a => (
        <Link key={a.id} to={`/gallery/${a.id}`} className="card" style={{ overflow: 'hidden', textDecoration: 'none', color: 'inherit', display: 'block' }}>
          <div style={{ aspectRatio: '3 / 2', background: 'var(--muted)', display: 'grid', placeItems: 'center' }}>
            {a.coverUrl ? <img src={a.coverUrl} alt="" loading="lazy" style={{ width: '100%', height: '100%', objectFit: 'cover' }} /> : <Icon name="i-image" />}
          </div>
          <div style={{ padding: '10px 12px' }}>
            <div className="row" style={{ gap: 6, justifyContent: 'space-between', alignItems: 'flex-start' }}>
              <b style={{ lineHeight: 1.3 }}>{a.title}</b>{a.status !== 'published' && <StatusChip status={a.status} />}
            </div>
            <div className="muted small" style={{ marginTop: 4 }}>{fmtDate(a.eventDate)} · {a.photos} {t('photos')}</div>
            <div className="muted small">{a.schoolWide ? t('Whole school') : a.sections}</div>
            {a.status === 'draft' && a.reviewNote && <div className="small" style={{ color: 'var(--warning)', marginTop: 4 }}>{t('Sent back')}: {a.reviewNote}</div>}
          </div>
        </Link>))}
    </div>
  );
}

// =================================================================== album settings
function AlbumModal({ album, onClose, onSaved }: { album?: any; onClose: () => void; onSaved: (id: string) => void }) {
  const t = useT();
  const toast = useToast();
  const opts = useAsync<any>(() => api.get('/gallery/options'), []);
  const f = useForm({
    title: album?.title ?? '', description: album?.description ?? '', eventDate: album?.eventDate ?? isoToday(),
    schoolWide: album?.schoolWide ?? false, sectionIds: (album?.sections ?? []).map((s: any) => s.id) as string[],
  });
  const toggle = (id: string) => f.set('sectionIds', f.values.sectionIds.includes(id) ? f.values.sectionIds.filter(x => x !== id) : [...f.values.sectionIds, id]);
  return (
    <Modal title={album ? t('Album details') : t('New album')} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
        const body = { ...f.values, description: f.values.description || null, sectionIds: f.values.schoolWide ? [] : f.values.sectionIds };
        const r = album ? await api.patch(`/gallery/albums/${album.id}`, body) : await api.post('/gallery/albums', body);
        toast(t('Album saved')); onSaved(album?.id ?? r.id);
      })}>{album ? t('Save') : t('Create and add photos')}</button></>}>
      <div className="form-grid">
        <Field label={t('Event or album title')} required full error={f.errors.title}><input {...f.bind('title')} maxLength={120} placeholder={t('For example: Annual Sports Day 2026')} /></Field>
        <Field label={t('Event date')} required error={f.errors.eventDate}><input type="date" {...f.bind('eventDate')} max={isoToday()} /></Field>
        <Field label={t('Who can see it')} error={f.errors.schoolWide}>
          <select className="input" value={f.values.schoolWide ? 'school' : 'sections'} onChange={e => f.set('schoolWide', e.target.value === 'school')}>
            <option value="sections">{t('Chosen sections')}</option>{opts.data?.schoolWide && <option value="school">{t('Whole school')}</option>}</select></Field>
        {!f.values.schoolWide && <Field label={t('Sections')} required full error={f.errors.sectionIds}>
          <div className="row" style={{ gap: 14, flexWrap: 'wrap' }}>
            {opts.data?.sections.map((s: any) => <label key={s.id} className="row" style={{ gap: 6 }}>
              <input type="checkbox" checked={f.values.sectionIds.includes(s.id)} onChange={() => toggle(s.id)} /> {s.label}</label>)}
          </div></Field>}
        <Field label={t('Description')} full error={f.errors.description}><textarea {...f.bind('description')} rows={2} maxLength={1000} /></Field>
      </div>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

// =================================================================== one album
export function AlbumPage() {
  const t = useT();
  const { id } = useParams();
  const toast = useToast();
  const nav = useNavigate();
  const al = useAsync<any>(() => api.get(`/gallery/albums/${id}`), [id]);
  const [edit, setEdit] = useState(false);
  const [view, setView] = useState<number | null>(null);
  const [tagging, setTagging] = useState<any | null>(null);
  const [confirm, setConfirm] = useState<null | 'submit' | 'reopen' | 'archive' | 'approve' | 'reject'>(null);
  const [note, setNote] = useState('');
  const [uploading, setUploading] = useState<{ done: number; total: number } | null>(null);
  if (al.loading && !al.data) return <div className="page"><Loading /></div>;
  if (al.error) return <div className="page"><ErrorBox error={al.error} onRetry={al.reload} /></div>;
  const a = al.data!;
  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    const list = [...files].filter(f => ['image/jpeg', 'image/png'].includes(f.type));
    if (list.length < files.length) toast(t('Only JPG or PNG photos are added.'));
    setUploading({ done: 0, total: list.length });
    let failed = 0;
    for (const [i, file] of list.entries()) {
      try {
        const fileId = await uploadFile(file);
        await api.post(`/gallery/albums/${a.id}/photos`, { fileId, caption: null, studentIds: [] });
      } catch (e) { failed++; toast(`${file.name}: ${errorText(e)}`); }
      setUploading({ done: i + 1, total: list.length });
    }
    setUploading(null);
    if (list.length - failed) toast(`${list.length - failed} ${t('photos added. Tag the students who can be recognised in each photo.')}`);
    al.reload();
  };
  const act = async (what: string) => {
    if (what === 'approve' || what === 'reject') {
      const r = await api.post(`/gallery/albums/${a.id}/review`, { decision: what, note: note || null });
      toast(what === 'approve' ? `${t('Published')}: ${r.shown} ${t('photos shown')}${r.withheld ? `, ${r.withheld} ${t('withheld (no photo consent)')}` : ''}` : t('Sent back to the teacher'));
    } else {
      await api.post(`/gallery/albums/${a.id}/${what}`);
      toast(what === 'submit' ? t('Sent for approval') : t('Saved'));
    }
    setNote('');
    al.reload();
  };
  const CONFIRM: Record<string, [string, string]> = {
    submit: [t('Send for approval'), t('The Principal or School Admin will check the photos before parents and students can see them. Make sure every student who can be recognised is tagged.')],
    reopen: [t('Reopen album'), t('The album goes back to draft and families stop seeing it until it is approved again.')],
    archive: [t('Archive album'), t('Families will no longer see this album.')],
    approve: [t('Approve and publish'), t('Parents, students and teachers of the album’s sections will see it. Photos of students without photo consent stay hidden automatically.')],
    reject: [t('Send back'), t('Tell the teacher what to change.')],
  };
  const photos = a.photos as any[];
  return (
    <div className="page">
      <PageHead title={a.title} crumbs={<><Link to="/gallery">{t('Photo gallery')}</Link></>}
        sub={<>{a.status !== 'published' && <><StatusChip status={a.status} /> </>}{fmtDate(a.eventDate)} · {a.schoolWide ? t('Whole school') : a.sections.map((s: any) => s.label).join(', ')}</>}
        actions={a.staffView ? <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          {a.canEdit && <button className="btn" onClick={() => setEdit(true)}><Icon name="i-settings" size="sm" /> {t('Details')}</button>}
          {a.canEdit && <label className="btn" style={{ cursor: 'pointer' }}><Icon name="i-upload" size="sm" /> {t('Add photos')}
            <input type="file" accept="image/jpeg,image/png" multiple hidden onChange={e => { upload(e.target.files); e.target.value = ''; }} /></label>}
          {a.canSubmit && <button className="btn primary" onClick={() => setConfirm('submit')}><Icon name="i-send" size="sm" /> {t('Send for approval')}</button>}
          {a.canReview && <><button className="btn" onClick={() => setConfirm('reject')}>{t('Send back')}</button>
            <button className="btn primary" onClick={() => setConfirm('approve')}><Icon name="i-check" size="sm" /> {t('Approve and publish')}</button></>}
          {a.canReopen && <button className="btn" onClick={() => setConfirm('reopen')}>{t('Reopen')}</button>}
          {a.canArchive && a.status !== 'draft' && <button className="btn ghost" onClick={() => setConfirm('archive')}>{t('Archive')}</button>}
        </div> : undefined} />
      {a.description && <p className="muted" style={{ marginTop: -6 }}>{a.description}</p>}
      {a.staffView && a.reviewNote && a.status === 'draft' && <div className="info warn" style={{ marginBottom: 12 }}><Icon name="i-alert" /><span>{t('Sent back')}: {a.reviewNote}</span></div>}
      {a.status === 'submitted' && a.ownSubmission && <div className="info" style={{ marginBottom: 12 }}><Icon name="i-info" /><span>{t('Waiting for approval by the Principal or School Admin.')}</span></div>}
      {a.staffView && a.counts && <div className="row muted small" style={{ gap: 16, marginBottom: 12, flexWrap: 'wrap' }}>
        <span>{a.counts.photos} {t('photos')}</span><span style={{ color: 'var(--success)' }}>{a.counts.shown} {t('shown to families')}</span>
        {a.counts.withheld > 0 && <span style={{ color: 'var(--warning)' }}>{a.counts.withheld} {t('withheld (no photo consent)')}</span>}
        {a.counts.hidden > 0 && <span style={{ color: 'var(--danger)' }}>{a.counts.hidden} {t('hidden after a report')}</span>}
      </div>}
      {uploading && <div className="info" style={{ marginBottom: 12 }}><Icon name="i-upload" /><span>{t('Uploading')} {uploading.done}/{uploading.total}…</span></div>}
      {!photos.length ? <Empty text={a.canEdit ? t('No photos yet. Use Add photos.') : t('No photos to show.')} icon="i-image" /> :
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: 12 }}>
          {photos.map((p, i) => (
            <div key={p.id} className="card" style={{ overflow: 'hidden', padding: 0 }}>
              <button onClick={() => setView(i)} style={{ display: 'block', width: '100%', padding: 0, border: 0, background: 'var(--muted)', cursor: 'zoom-in', aspectRatio: '3 / 2', position: 'relative' }} aria-label={p.caption ?? t('Open photo')}>
                <img src={p.url} alt={p.caption ?? ''} loading="lazy" style={{ width: '100%', height: '100%', objectFit: 'cover', opacity: a.staffView && !p.shown ? 0.45 : 1 }} />
                {a.staffView && p.status === 'hidden' && <span className="chip bad" style={{ position: 'absolute', top: 8, insetInlineStart: 8 }}>{t('Reported')}</span>}
                {a.staffView && p.status === 'active' && !p.shown && <span className="chip" style={{ position: 'absolute', top: 8, insetInlineStart: 8, background: 'var(--warning-50)', color: 'var(--warning)' }}>{t('No consent')}</span>}
                {a.coverPhotoId === p.id && <span className="chip neutral" style={{ position: 'absolute', top: 8, insetInlineEnd: 8 }}>{t('Cover')}</span>}
              </button>
              <div style={{ padding: '8px 10px' }}>
                <div className="small">{p.caption ?? <span className="muted">{t('No caption')}</span>}</div>
                {a.staffView ? (
                  <div className="muted small" style={{ marginTop: 2 }}>
                    {p.students.length ? p.students.map((s: any) => <span key={s.studentId} style={{ color: s.consent === 'yes' ? undefined : 'var(--warning)' }}>{s.name}{s.consent !== 'yes' ? ` (${s.consent === 'no' ? t('said no') : t('not asked')})` : ''}</span>)
                      .reduce((acc: any[], el: any, k: number) => (k ? [...acc, ', ', el] : [el]), []) : t('No students tagged')}
                  </div>) : p.myChildren?.length ? <div className="muted small">{p.myChildren.join(', ')}</div> : null}
                {(a.canEdit || a.canArchive) && <div className="row" style={{ gap: 6, marginTop: 6 }}>
                  <button className="btn sm" onClick={() => setTagging(p)}>{t('Caption and tags')}</button>
                </div>}
              </div>
            </div>))}
        </div>}
      {view !== null && <Viewer photos={photos} index={view} onIndex={setView} onClose={() => setView(null)} staff={a.staffView} onChanged={() => { setView(null); al.reload(); }} />}
      {edit && <AlbumModal album={a} onClose={() => setEdit(false)} onSaved={() => { setEdit(false); al.reload(); }} />}
      {tagging && <TagModal album={a} photo={tagging} onClose={() => setTagging(null)} onSaved={() => { setTagging(null); al.reload(); }} />}
      {confirm && <Confirm title={CONFIRM[confirm][0]} text={CONFIRM[confirm][1]} confirmLabel={CONFIRM[confirm][0]} onClose={() => setConfirm(null)}
        onConfirm={async () => { await act(confirm); if (confirm === 'archive') nav('/gallery'); }}>
        {(confirm === 'reject' || confirm === 'approve') && <Field label={confirm === 'reject' ? t('What should change?') : t('Note (optional)')}>
          <textarea className="input" rows={2} value={note} onChange={e => setNote(e.target.value)} maxLength={500} /></Field>}
      </Confirm>}
    </div>
  );
}

/** Full-size photo with previous/next; families can report it. */
function Viewer({ photos, index, onIndex, onClose, staff, onChanged }: { photos: any[]; index: number; onIndex: (i: number) => void; onClose: () => void; staff: boolean; onChanged: () => void }) {
  const t = useT();
  const toast = useToast();
  const p = photos[index];
  const [report, setReport] = useState(false);
  const [reason, setReason] = useState('');
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        const rtl = document.documentElement.dir === 'rtl';
        const next = (e.key === 'ArrowRight') !== rtl ? 1 : -1;
        onIndex((index + next + photos.length) % photos.length);
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [index, photos.length, onIndex]);
  return (
    <Modal wide title={p.caption ?? `${t('Photo')} ${index + 1}/${photos.length}`} onClose={onClose} footer={<>
      {!staff && <button className="btn ghost" style={{ marginInlineEnd: 'auto' }} onClick={() => setReport(true)}><Icon name="i-alert" size="sm" /> {t('Report this photo')}</button>}
      <span className="muted small">{index + 1}/{photos.length}</span>
      <button className="btn" onClick={() => onIndex((index - 1 + photos.length) % photos.length)} aria-label={t('Previous')}><Icon name="i-chev-l" /></button>
      <button className="btn" onClick={() => onIndex((index + 1) % photos.length)} aria-label={t('Next')}><Icon name="i-chev-r" /></button></>}>
      <img src={p.url} alt={p.caption ?? ''} style={{ width: '100%', maxHeight: '70vh', objectFit: 'contain', background: '#000', borderRadius: 8 }} onContextMenu={e => e.preventDefault()} />
      {report && <Confirm title={t('Report this photo')} confirmLabel={t('Report')} danger onClose={() => setReport(false)} onConfirm={async () => {
        try { await api.post(`/gallery/photos/${p.id}/report`, { reason }); toast(t('Thank you. The photo is hidden until the school reviews it.')); onChanged(); }
        catch (e) { toast(errorText(e)); throw e; }
      }}>
        <p className="small">{t('The photo will be hidden for everyone straight away. The school will look at it and tell you what was decided.')}</p>
        <Field label={t('Why should it be taken down?')} required><textarea className="input" rows={3} value={reason} onChange={e => setReason(e.target.value)} maxLength={500} /></Field>
      </Confirm>}
    </Modal>
  );
}

function TagModal({ album, photo, onClose, onSaved }: { album: any; photo: any; onClose: () => void; onSaved: () => void }) {
  const t = useT();
  const toast = useToast();
  const [search, setSearch] = useState('');
  const students = useAsync<any[]>(() => api.get(`/gallery/albums/${album.id}/students`), [album.id]);
  const [picked, setPicked] = useState<string[]>(photo.students.map((s: any) => s.studentId));
  const [caption, setCaption] = useState(photo.caption ?? '');
  const [busy, setBusy] = useState(false);
  const [remove, setRemove] = useState(false);
  const list = (students.data ?? []).filter(s => !search || s.name.toLowerCase().includes(search.toLowerCase()));
  const save = async () => {
    setBusy(true);
    try { await api.patch(`/gallery/photos/${photo.id}`, { caption: caption || null, studentIds: picked }); toast(t('Photo saved')); onSaved(); }
    catch (e) { toast(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <Modal wide title={t('Caption and tags')} onClose={onClose} footer={<>
      <button className="btn ghost danger" style={{ marginInlineEnd: 'auto' }} onClick={() => setRemove(true)}>{t('Remove photo')}</button>
      {album.canEdit && album.coverPhotoId !== photo.id && <button className="btn" onClick={async () => {
        await api.patch(`/gallery/albums/${album.id}`, { title: album.title, description: album.description, eventDate: album.eventDate, schoolWide: album.schoolWide, sectionIds: album.sections.map((s: any) => s.id), coverPhotoId: photo.id });
        toast(t('Cover photo set')); onSaved();
      }}>{t('Use as cover')}</button>}
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={busy} onClick={save}>{t('Save')}</button></>}>
      <div className="row" style={{ gap: 14, alignItems: 'flex-start', flexWrap: 'wrap' }}>
        <img src={photo.url} alt="" style={{ width: 220, borderRadius: 8 }} />
        <div style={{ flex: 1, minWidth: 260 }} className="stack">
          <Field label={t('Caption')}><input className="input" value={caption} onChange={e => setCaption(e.target.value)} maxLength={300} /></Field>
          <div className="info"><Icon name="i-info" /><span>{t('Tag every student who can be recognised. A photo with a student whose guardian has not given photo consent is not shown to families.')}</span></div>
          <input className="input" placeholder={t('Search students')} value={search} onChange={e => setSearch(e.target.value)} />
          <div style={{ maxHeight: 260, overflow: 'auto', border: '1px solid var(--border)', borderRadius: 8, padding: 6 }}>
            {students.loading ? <Loading /> : list.map(s => (
              <label key={s.id} className="row" style={{ gap: 8, padding: '4px 6px' }}>
                <input type="checkbox" checked={picked.includes(s.id)} onChange={() => setPicked(picked.includes(s.id) ? picked.filter(x => x !== s.id) : [...picked, s.id])} />
                <span style={{ flex: 1 }}>{s.name} <span className="muted small">{s.section}</span></span>
                <ConsentChip decision={s.consent} />
              </label>))}
          </div>
          <span className="muted small">{picked.length} {t('tagged')}</span>
        </div>
      </div>
      {remove && <Confirm title={t('Remove photo')} text={t('Remove this photo from the album?')} danger confirmLabel={t('Remove')} onClose={() => setRemove(false)}
        onConfirm={async () => { await api.post(`/gallery/photos/${photo.id}/remove`); toast(t('Photo removed')); onSaved(); }} />}
    </Modal>
  );
}

function ConsentChip({ decision }: { decision: string | null }) {
  const t = useT();
  if (decision === 'yes') return <span className="chip ok">{t('Consent: yes')}</span>;
  if (decision === 'no') return <span className="chip bad">{t('Consent: no')}</span>;
  return <span className="chip" style={{ background: 'var(--warning-50)', color: 'var(--warning)' }}>{t('Not asked')}</span>;
}

// =================================================================== reports (approvers)
function ReportsTab() {
  const t = useT();
  const toast = useToast();
  const [status, setStatus] = useState('open');
  const list = useAsync<any[]>(() => api.get(`/gallery/reports?status=${status}`), [status]);
  const [decide, setDecide] = useState<{ r: any; decision: 'keep' | 'remove' } | null>(null);
  const [note, setNote] = useState('');
  return (
    <>
      <div className="toolbar"><select className="input" style={{ width: 'auto' }} value={status} onChange={e => setStatus(e.target.value)}>
        <option value="open">{t('Waiting for review')}</option><option value="all">{t('All reports')}</option></select></div>
      <div style={{ marginTop: 12 }}>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data!.length ? <Empty text={t('No reported photos.')} icon="i-check" /> :
          <div className="stack" style={{ gap: 12 }}>
            {list.data!.map(r => (
              <div key={r.id} className="card row" style={{ gap: 14, padding: 12, alignItems: 'flex-start', flexWrap: 'wrap' }}>
                <img src={r.url} alt="" style={{ width: 180, borderRadius: 8 }} />
                <div style={{ flex: 1, minWidth: 220 }}>
                  <div><Link to={`/gallery/${r.albumId}`}><b>{r.albumTitle}</b></Link>{r.caption && <> · {r.caption}</>}</div>
                  <div className="small" style={{ marginTop: 6 }}>"{r.reason}"</div>
                  <div className="muted small" style={{ marginTop: 4 }}>{r.reportedBy} · {fmtDateTime(r.createdAt)}</div>
                  {r.status !== 'open' && <div className="small" style={{ marginTop: 6 }}><StatusChip status={r.status} /> {r.resolutionNote}</div>}
                </div>
                {r.status === 'open' && <div className="row" style={{ gap: 8 }}>
                  <button className="btn" onClick={() => setDecide({ r, decision: 'keep' })}>{t('Keep photo')}</button>
                  <button className="btn danger" onClick={() => setDecide({ r, decision: 'remove' })}>{t('Remove photo')}</button>
                </div>}
              </div>))}
          </div>}
      </div>
      {decide && <Confirm title={decide.decision === 'keep' ? t('Keep photo') : t('Remove photo')} danger={decide.decision === 'remove'} confirmLabel={decide.decision === 'keep' ? t('Keep photo') : t('Remove photo')}
        onClose={() => { setDecide(null); setNote(''); }}
        onConfirm={async () => { await api.post(`/gallery/reports/${decide.r.id}/resolve`, { decision: decide.decision, note }); toast(t('Decision saved. The person who reported it has been told.')); setNote(''); list.reload(); }}>
        <Field label={t('Note for the person who reported it')} required><textarea className="input" rows={2} value={note} onChange={e => setNote(e.target.value)} maxLength={500} /></Field>
      </Confirm>}
    </>
  );
}

// =================================================================== consent
/** Parents: photo permission per child. */
function ConsentCard() {
  const t = useT();
  const toast = useToast();
  const c = useAsync<any>(() => api.get('/gallery/consent'), []);
  if (!c.data || !c.data.students.length) return null;
  const set = async (studentId: string, decision: 'yes' | 'no') => {
    try { await api.put(`/gallery/consent/${studentId}`, { decision }); toast(decision === 'yes' ? t('Photo permission given') : t('Photo permission withdrawn. Photos of your child are hidden.')); c.reload(); }
    catch (e) { toast(errorText(e)); }
  };
  return (
    <Card title={t('Photo permission')}>
      <p className="small" style={{ marginTop: 0 }}>{c.data.consentText} <span className="muted">({c.data.consentVersion})</span></p>
      <div className="stack" style={{ gap: 8 }}>
        {c.data.students.map((s: any) => (
          <div key={s.studentId} className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
            <b style={{ minWidth: 160 }}>{s.name}</b><ConsentChip decision={s.decision} />
            {s.decidedAt && <span className="muted small">{fmtDateTime(s.decidedAt)}</span>}
            <span style={{ marginInlineStart: 'auto' }} className="row">
              <button className={`btn sm ${s.decision === 'yes' ? 'primary' : ''}`} onClick={() => set(s.studentId, 'yes')} disabled={s.decision === 'yes' && s.textVersion === c.data.consentVersion}>{t('Allow')}</button>
              <button className={`btn sm ${s.decision === 'no' ? 'danger' : ''}`} style={{ marginInlineStart: 6 }} onClick={() => set(s.studentId, 'no')} disabled={s.decision === 'no'}>{t('Do not allow')}</button>
            </span>
          </div>))}
      </div>
    </Card>
  );
}

/** Approvers: consent per section, and recording an answer given on paper or by phone. */
function ConsentTab() {
  const t = useT();
  const toast = useToast();
  const opts = useAsync<any>(() => api.get('/gallery/options').catch(() => ({ sections: [] })), []);
  const [section, setSection] = useState('');
  const c = useAsync<any>(() => api.get(`/gallery/consent${section ? `?sectionId=${section}` : ''}`), [section]);
  const [record, setRecord] = useState<any | null>(null);
  const f = useForm({ decision: 'yes', evidence: '' });
  return (
    <>
      <div className="toolbar row" style={{ gap: 10, flexWrap: 'wrap' }}>
        <select className="input" style={{ width: 'auto' }} value={section} onChange={e => setSection(e.target.value)}>
          <option value="">{t('All sections')}</option>{opts.data?.sections.map((s: any) => <option key={s.id} value={s.id}>{s.label}</option>)}</select>
        {c.data?.summary && <span className="muted small"><span style={{ color: 'var(--success)' }}>{c.data.summary.yes} {t('yes')}</span> · <span style={{ color: 'var(--danger)' }}>{c.data.summary.no} {t('no')}</span> · <span style={{ color: 'var(--warning)' }}>{c.data.summary.notAsked} {t('not asked')}</span></span>}
      </div>
      <div style={{ marginTop: 12 }}>
        {c.loading && !c.data ? <Loading /> : c.error ? <ErrorBox error={c.error} onRetry={c.reload} /> :
          <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tbl">
            <thead><tr><th>{t('Student')}</th><th>{t('Section')}</th><th>{t('Photo consent')}</th><th>{t('Recorded')}</th><th /></tr></thead>
            <tbody>{c.data.students.map((s: any) => (
              <tr key={s.studentId}>
                <td>{s.name}</td><td>{s.section}</td><td><ConsentChip decision={s.decision} /></td>
                <td className="small">{s.decidedAt ? <>{fmtDateTime(s.decidedAt)} · {s.source === 'office' ? t('office') : t('parent in portal')} · {s.textVersion}</> : '—'}</td>
                <td style={{ textAlign: 'right' }}><button className="btn sm" onClick={() => { setRecord(s); f.setValues({ decision: s.decision === 'yes' ? 'no' : 'yes', evidence: '' }); }}>{t('Record answer')}</button></td>
              </tr>))}</tbody>
          </table></div></div>}
      </div>
      {record && <Modal title={`${t('Record answer')}: ${record.name}`} onClose={() => setRecord(null)} footer={<>
        <button className="btn" onClick={() => setRecord(null)}>{t('Cancel')}</button>
        <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
          await api.put(`/gallery/consent/${record.studentId}`, f.values); toast(t('Consent recorded')); setRecord(null); c.reload();
        })}>{t('Save')}</button></>}>
        <div className="form-grid">
          <Field label={t('Guardian’s answer')}><select {...f.bind('decision')}><option value="yes">{t('Allow photos')}</option><option value="no">{t('Do not allow photos')}</option></select></Field>
          <Field label={t('How was it given?')} required full error={f.errors.evidence}><input {...f.bind('evidence')} maxLength={300} placeholder={t('For example: signed form received 3 Dec')} /></Field>
        </div>
        {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
      </Modal>}
    </>
  );
}

function SettingsTab() {
  const t = useT();
  const toast = useToast();
  const s = useAsync<any>(() => api.get('/gallery/settings'), []);
  const f = useForm({ consentText: '' });
  useEffect(() => { if (s.data) f.setValues({ consentText: s.data.consentText }); }, [s.data]); // eslint-disable-line react-hooks/exhaustive-deps
  if (s.loading && !s.data) return <Loading />;
  if (s.error) return <ErrorBox error={s.error} onRetry={s.reload} />;
  return (
    <Card title={t('Photo consent wording')}>
      <Field label={`${t('Text parents agree to')} (GAL-${s.data.consentVersion})`} full error={f.errors.consentText}
        hint={t('Changing the wording starts a new version. Earlier answers stay on record with the version they agreed to.')}>
        <textarea {...f.bind('consentText')} rows={4} maxLength={2000} /></Field>
      <div className="row" style={{ justifyContent: 'flex-end', marginTop: 10 }}>
        <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => { const r = await api.put('/gallery/settings', f.values); toast(`${t('Saved')} · GAL-${r.consentVersion}`); s.reload(); })}>{t('Save')}</button>
      </div>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Card>
  );
}

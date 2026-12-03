import { useEffect, useMemo, useState } from 'react';
import { api, download, qs } from '../api';
import { useAuth } from '../auth';
import { addDays, DAY, localToday, useCampuses, useChild, useSections, useSubjects } from '../lookups';
import { Card, Confirm, Empty, ErrorBox, Field, fmtDate, fmtDateTime, Icon, Loading, Modal, PageHead, StatusChip, useAsync, useToast, errorText } from '../ui';

export function TimetablePage() {
  const { me, can } = useAuth();
  const { studentId, picker } = useChild();
  const toast = useToast();
  const [view, setView] = useState<'week' | 'day'>(me!.activeRole === 'teacher' ? 'day' : 'week');
  const [date, setDate] = useState(localToday());
  const office = can('timetable.manage') || me!.permissions['timetable.view'] === 'school';
  const [who, setWho] = useState<{ staffId?: string; sectionId?: string }>({});
  const sections = useSections();
  const staff = useAsync(() => (office ? api.get('/staff?limit=200&status=active') : Promise.resolve({ data: [] })), [office]);
  const params = { view, date, studentId: who.staffId || who.sectionId ? undefined : studentId || undefined, ...who };
  const tt = useAsync(() => (office && !who.staffId && !who.sectionId && !me!.staffId ? Promise.resolve(null) : api.get(`/timetable${qs(params)}`)), [JSON.stringify(params)]);
  const days = tt.data?.days ?? [];
  const periods = useMemo(() => [...new Map(days.flatMap((d: any) => d.slots.map((s: any) => [s.periodNo, s]))).values()].sort((a: any, b: any) => a.periodNo - b.periodNo), [days]);

  return (
    <>
      <PageHead title={tt.data?.label ?? 'Timetable'} sub={tt.data?.effectiveFrom ? `Effective from ${fmtDate(tt.data.effectiveFrom)}` : undefined}
        actions={<>
          <div className="seg" role="group">{(['day', 'week'] as const).map(v => <button key={v} className={view === v ? 'P on' : ''} onClick={() => setView(v)}>{v === 'day' ? 'Day' : 'Week'}</button>)}</div>
          <button className="btn" onClick={() => setDate(addDays(date, view === 'day' ? -1 : -7))} aria-label="Previous"><Icon name="i-chev-l" size="sm" /></button>
          <input type="date" className="input" value={date} onChange={e => setDate(e.target.value)} aria-label="Date" />
          <button className="btn" onClick={() => setDate(addDays(date, view === 'day' ? 1 : 7))} aria-label="Next"><Icon name="i-chev-r" size="sm" /></button>
          {tt.data && <button className="btn" onClick={() => download(`/timetable${qs({ ...params, format: 'pdf' })}`, 'timetable.pdf').catch(e => toast(errorText(e), 'bad'))}><Icon name="i-download" size="sm" /> PDF</button>}
        </>} />
      {picker}
      {office && <div className="toolbar">
        <select className="input" value={who.staffId ?? ''} onChange={e => setWho({ staffId: e.target.value || undefined })} aria-label="Teacher">
          <option value="">{me!.staffId ? 'My timetable' : 'Choose a teacher…'}</option>{staff.data?.data?.map((s: any) => <option key={s.id} value={s.id}>{s.fullName}</option>)}</select>
        <select className="input" value={who.sectionId ?? ''} onChange={e => setWho({ sectionId: e.target.value || undefined })} aria-label="Section">
          <option value="">or a section…</option>{sections.data?.map(s => <option key={s.id} value={s.id}>{s.label} · {s.campusName}</option>)}</select>
      </div>}
      {tt.loading && !tt.data ? <Loading /> : tt.error ? <ErrorBox error={tt.error} onRetry={tt.reload} /> : !tt.data ? <Empty text="Choose a teacher or section" icon="i-calendar" /> :
        !periods.length ? <Empty text="No timetable published yet." icon="i-calendar" /> : (
          <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tt">
            <thead><tr><th>Period</th>{days.map((d: any) => <th key={d.date} style={d.date === localToday() ? { color: 'var(--accent)' } : undefined}>{DAY[d.dow]} {d.date.slice(8)}/{d.date.slice(5, 7)}</th>)}</tr></thead>
            <tbody>{periods.map((p: any) => (
              <tr key={p.periodNo}><td className="tm"><b>P{p.periodNo}</b><br /><small>{p.startsAt}–{p.endsAt}</small></td>
                {days.map((d: any) => {
                  if (d.holiday) return <td key={d.date}><div className="cell empty">{d.holiday}</div></td>;
                  const s = d.slots.filter((x: any) => x.periodNo === p.periodNo);
                  return <td key={d.date}>{s.length ? s.map((x: any, i: number) => (
                    <div key={i} className={`cell ${d.date === localToday() ? 'today' : ''}`} style={x.kind === 'substitution' ? { borderColor: 'var(--warning)' } : undefined}>
                      <b>{tt.data.staffId ? x.sectionLabel : x.subjectName}</b>
                      <div className="small">{tt.data.staffId ? x.subjectName : x.teacherName}{x.room ? ` · ${x.room}` : ''}</div>
                      {x.kind === 'substitution' && <span className="chip warn">Substitution for {x.absentTeacher}</span>}
                      {x.coveredBy && <span className="chip neutral">Covered by {x.coveredBy}</span>}
                      {x.substitutionStatus === 'free_period' && <span className="chip neutral">Free period</span>}
                      {x.substitutionStatus === 'merged' && <span className="chip neutral">Merged class</span>}
                    </div>)) : <div className="cell empty" />}</td>;
                })}</tr>))}</tbody>
          </table></div></div>
        )}
    </>
  );
}

// ------------------------------------------------------------------ editor
export function TimetableEditor() {
  const campuses = useCampuses();
  const toast = useToast();
  const [campusId, setCampusId] = useState('');
  useEffect(() => { if (!campusId && campuses.data?.[0]) setCampusId(campuses.data[0].id); }, [campuses.data, campusId]);
  const versions = useAsync(() => (campusId ? api.get(`/timetable-versions?campusId=${campusId}`) : Promise.resolve([])), [campusId]);
  const [open, setOpen] = useState<string | null>(null);
  const [periodsOpen, setPeriodsOpen] = useState(false);
  const [newDraft, setNewDraft] = useState(false);
  const draft = versions.data?.find((v: any) => v.status === 'draft');
  if (open) return <VersionGrid id={open} onBack={() => { setOpen(null); versions.reload(); }} />;
  return (
    <>
      <PageHead title="Timetable editor" sub="Edit a draft, check clashes, then publish with an effective date. Published versions are kept as history."
        actions={<>
          <select className="input" value={campusId} onChange={e => setCampusId(e.target.value)} aria-label="Campus">{campuses.data?.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
          <button className="btn" onClick={() => setPeriodsOpen(true)}><Icon name="i-clock" size="sm" /> Bell schedule</button>
          {draft ? <button className="btn primary" onClick={() => setOpen(draft.id)}>Open draft</button> : <button className="btn primary" onClick={() => setNewDraft(true)}><Icon name="i-plus" size="sm" /> New version</button>}
          {campusId && <button className="btn" onClick={() => download(`/timetable/school.pdf?campusId=${campusId}`, 'school-timetable.pdf').catch(e => toast(errorText(e), 'bad'))}><Icon name="i-download" size="sm" /> Whole-school PDF</button>}
        </>} />
      {versions.loading ? <Loading /> : <div className="card"><table className="tbl">
        <thead><tr><th>Effective from</th><th>Session</th><th>Status</th><th>Entries</th><th>Published</th><th /></tr></thead>
        <tbody>{versions.data!.map((v: any) => <tr key={v.id}><td><b>{fmtDate(v.effectiveFrom)}</b></td><td>{v.sessionName}</td>
          <td><StatusChip status={v.status === 'published' ? 'active' : v.status === 'draft' ? 'invited' : 'graduated'} /> {v.status}</td><td>{v.entryCount}</td>
          <td className="small">{v.publishedAt ? `${fmtDateTime(v.publishedAt)} · ${v.publishedBy ?? ''}` : '—'}</td>
          <td><button className="btn sm" onClick={() => setOpen(v.id)}>{v.status === 'draft' ? 'Edit' : 'View'}</button></td></tr>)}</tbody>
      </table>{!versions.data!.length && <Empty text="No timetable yet. Set the bell schedule, then create a version." />}</div>}
      {periodsOpen && campusId && <PeriodsModal campusId={campusId} onClose={() => setPeriodsOpen(false)} />}
      {newDraft && <NewVersionModal campusId={campusId} onClose={() => setNewDraft(false)} onDone={id => { setNewDraft(false); setOpen(id); }} />}
    </>
  );
}

function NewVersionModal({ campusId, onClose, onDone }: { campusId: string; onClose: () => void; onDone: (id: string) => void }) {
  const [date, setDate] = useState(addDays(localToday(), 7));
  const [err, setErr] = useState<string | null>(null);
  return (
    <Modal title="New timetable version" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" onClick={async () => { try { const r = await api.post('/timetable-versions', { campusId, effectiveFrom: date }); onDone(r.id); } catch (e) { setErr(errorText(e)); } }}>Create draft</button></>}>
      <p className="muted">The draft starts as a copy of the timetable in force, so you change only what moves.</p>
      <Field label="Effective from" required><input type="date" className="input" value={date} onChange={e => setDate(e.target.value)} /></Field>
      {err && <div className="info warn"><Icon name="i-alert" /><span>{err}</span></div>}
    </Modal>
  );
}

function PeriodsModal({ campusId, onClose }: { campusId: string; onClose: () => void }) {
  const toast = useToast();
  const p = useAsync(() => api.get(`/periods?campusId=${campusId}`), [campusId]);
  const [rows, setRows] = useState<{ periodNo: number; startsAt: string; endsAt: string }[] | null>(null);
  const [days, setDays] = useState<number[]>([1, 2, 3, 4, 5, 6]);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (!p.data || rows) return;
    const mon = p.data.filter((x: any) => x.dayOfWeek === Math.min(...p.data.map((y: any) => y.dayOfWeek)));
    setRows(mon.length ? mon.map((x: any) => ({ periodNo: x.periodNo, startsAt: x.startsAt, endsAt: x.endsAt })) : [{ periodNo: 1, startsAt: '08:00', endsAt: '08:40' }]);
    if (p.data.length) setDays([...new Set<number>(p.data.map((x: any) => x.dayOfWeek))].sort());
  }, [p.data, rows]);
  return (
    <Modal title="Bell schedule" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" onClick={async () => { setErr(null); try { await api.put('/periods', { campusId, days, periods: rows }); toast('Bell schedule saved'); onClose(); } catch (e) { setErr(errorText(e)); } }}>Save</button></>}>
      {!rows ? <Loading /> : <>
        <Field label="School days"><div className="choice">{[1, 2, 3, 4, 5, 6, 7].map(d => <label key={d}><input type="checkbox" checked={days.includes(d)}
          onChange={e => setDays(ds => (e.target.checked ? [...ds, d].sort() : ds.filter(x => x !== d)))} /> {DAY[d]}</label>)}</div></Field>
        <table className="tbl"><thead><tr><th>Period</th><th>Starts</th><th>Ends</th><th /></tr></thead>
          <tbody>{rows.map((r, i) => <tr key={i}><td>P{r.periodNo}</td>
            <td><input type="time" className="input" value={r.startsAt} onChange={e => setRows(rs => rs!.map((x, j) => (j === i ? { ...x, startsAt: e.target.value } : x)))} /></td>
            <td><input type="time" className="input" value={r.endsAt} onChange={e => setRows(rs => rs!.map((x, j) => (j === i ? { ...x, endsAt: e.target.value } : x)))} /></td>
            <td><button className="icon-btn" aria-label="Remove" onClick={() => setRows(rs => rs!.filter((_, j) => j !== i))}><Icon name="i-x" /></button></td></tr>)}</tbody></table>
        <button className="btn sm" onClick={() => setRows(rs => [...rs!, { periodNo: (rs!.at(-1)?.periodNo ?? 0) + 1, startsAt: rs!.at(-1)?.endsAt ?? '08:00', endsAt: rs!.at(-1)?.endsAt ?? '08:40' }])}><Icon name="i-plus" size="sm" /> Add period</button>
        <p className="muted small">Leave a gap between periods for the break. Periods already used by a timetable are kept.</p>
        {err && <div className="info warn"><Icon name="i-alert" /><span>{err}</span></div>}
      </>}
    </Modal>
  );
}

function VersionGrid({ id, onBack }: { id: string; onBack: () => void }) {
  const v = useAsync(() => api.get(`/timetable-versions/${id}`), [id]);
  const subjects = useSubjects();
  const staff = useAsync(() => api.get('/staff?limit=200&status=active'), []);
  const toast = useToast();
  const [sectionId, setSectionId] = useState('');
  const [edit, setEdit] = useState<{ periodId: string; entry?: any } | null>(null);
  const [clash, setClash] = useState<Record<string, string>>({});
  const [publish, setPublish] = useState(false);
  useEffect(() => { if (!sectionId && v.data?.sections[0]) setSectionId(v.data.sections[0].id); }, [v.data, sectionId]);
  if (v.loading && !v.data) return <Loading />;
  if (v.error) return <ErrorBox error={v.error} />;
  const ver = v.data;
  const isDraft = ver.status === 'draft';
  const dows = [...new Set<number>(ver.periods.map((p: any) => p.dayOfWeek))].sort();
  const nos = [...new Set<number>(ver.periods.map((p: any) => p.periodNo))].sort((a, b) => a - b);
  const periodOf = (dow: number, no: number) => ver.periods.find((p: any) => p.dayOfWeek === dow && p.periodNo === no);
  const entryOf = (pid: string) => ver.entries.find((e: any) => e.periodId === pid && e.sectionId === sectionId);
  const save = async (body: any, key: string) => {
    try { await api.put(`/timetable-versions/${id}/entries`, body); setClash(c => { const { [key]: _, ...r } = c; return r; }); setEdit(null); v.reload(); }
    catch (e: any) { setClash(c => ({ ...c, [key]: e?.problem?.errors?.[0]?.message ?? errorText(e) })); setEdit(null); toast(e?.problem?.errors?.[0]?.message ?? errorText(e), 'bad'); }
  };
  return (
    <>
      <PageHead title={`${ver.campusName} — effective ${fmtDate(ver.effectiveFrom)}`} sub={`${ver.sessionName} · ${ver.status}`}
        crumbs={<a href="#" onClick={e => { e.preventDefault(); onBack(); }}>Timetable editor</a>}
        actions={isDraft && <>
          <button className="btn danger" onClick={async () => { await api.del(`/timetable-versions/${id}`); toast('Draft deleted'); onBack(); }}>Delete draft</button>
          <button className="btn primary" onClick={() => setPublish(true)}>Publish</button></>} />
      <div className="toolbar"><select className="input" value={sectionId} onChange={e => setSectionId(e.target.value)} aria-label="Section">
        {ver.sections.map((s: any) => <option key={s.id} value={s.id}>{s.label}</option>)}</select>
        {isDraft && <span className="muted small">Click a cell to set subject, teacher and room. Clashes are checked on save.</span>}</div>
      <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tt">
        <thead><tr><th>Period</th>{dows.map(d => <th key={d}>{DAY[d]}</th>)}</tr></thead>
        <tbody>{nos.map(no => {
          const any = ver.periods.find((p: any) => p.periodNo === no);
          return <tr key={no}><td className="tm"><b>P{no}</b><br /><small>{any.startsAt}–{any.endsAt}</small></td>
            {dows.map(d => {
              const p = periodOf(d, no);
              if (!p) return <td key={d} />;
              const e = entryOf(p.id);
              const key = `${p.id}|${sectionId}`;
              return <td key={d}><button className={`cell ${clash[key] ? 'clash' : ''} ${e ? '' : 'empty'}`} style={{ width: '100%', textAlign: 'start' }} disabled={!isDraft}
                onClick={() => setEdit({ periodId: p.id, entry: e })} title={clash[key]}>
                {e ? <><b>{e.subjectName}</b><div className="small">{e.teacherName}{e.room ? ` · ${e.room}` : ''}</div></> : isDraft ? <span className="muted small">+</span> : null}
                {clash[key] && <div className="small" style={{ color: 'var(--danger)' }}>{clash[key]}</div>}
              </button></td>;
            })}</tr>;
        })}</tbody>
      </table></div></div>
      {edit && <EntryModal entry={edit.entry} subjects={subjects.data ?? []} staff={staff.data?.data ?? []} onClose={() => setEdit(null)}
        onClear={() => save({ clear: [{ periodId: edit.periodId, sectionId }] }, `${edit.periodId}|${sectionId}`)}
        onSave={x => save({ set: [{ periodId: edit.periodId, sectionId, ...x }] }, `${edit.periodId}|${sectionId}`)} />}
      {publish && <Confirm title="Publish timetable?" confirmLabel="Publish" onClose={() => setPublish(false)}
        text={`It applies from ${fmtDate(ver.effectiveFrom)}. Teachers are notified. The previous version stays in history.`}
        onConfirm={async () => { await api.post(`/timetable-versions/${id}/publish`); toast('Timetable published'); onBack(); }} />}
    </>
  );
}

function EntryModal({ entry, subjects, staff, onClose, onSave, onClear }: { entry?: any; subjects: any[]; staff: any[]; onClose: () => void; onSave: (x: any) => void; onClear: () => void }) {
  const [subjectId, setSubjectId] = useState(entry?.subjectId ?? '');
  const [staffId, setStaffId] = useState(entry?.staffId ?? '');
  const [room, setRoom] = useState(entry?.room ?? '');
  return (
    <Modal title="Period" onClose={onClose} footer={<>{entry && <button className="btn danger" onClick={onClear}>Clear</button>}
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={!subjectId || !staffId} onClick={() => onSave({ subjectId, staffId, room: room || undefined })}>Save</button></>}>
      <div className="form-grid">
        <Field label="Subject" required><select className="input" value={subjectId} onChange={e => setSubjectId(e.target.value)}><option value="">Choose…</option>{subjects.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</select></Field>
        <Field label="Teacher" required><select className="input" value={staffId} onChange={e => setStaffId(e.target.value)}><option value="">Choose…</option>{staff.map(s => <option key={s.id} value={s.id}>{s.fullName}</option>)}</select></Field>
        <Field label="Room"><input className="input" value={room} onChange={e => setRoom(e.target.value)} maxLength={20} /></Field>
      </div>
    </Modal>
  );
}

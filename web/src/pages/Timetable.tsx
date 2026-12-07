import { useEffect, useMemo, useRef, useState } from 'react';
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
  const cols = useMemo(() => gridColumns(days), [days]);
  const hasClasses = days.some((d: any) => d.slots.length);
  const [dutiesOpen, setDutiesOpen] = useState(false);
  const isTeacherView = !!tt.data?.staffId;
  /** One timetable cell: the class (teacher view) or subject (section view), with substitution notes. */
  const slotCell = (d: any, x: any, i: number) => (
    <div key={i} className={`cell ${d.date === localToday() ? 'today' : ''}`} style={x.kind === 'substitution' ? { borderColor: 'var(--warning)' } : undefined}>
      <b>{isTeacherView ? x.sectionLabel : x.subjectName}</b>
      <div className="small">{isTeacherView ? x.subjectName : x.teacherName}{x.room ? ` · ${x.room}` : ''}</div>
      {x.kind === 'substitution' && <span className="chip warn">Substitution for {x.absentTeacher}</span>}
      {x.coveredBy && <span className="chip neutral">Covered by {x.coveredBy}</span>}
      {x.substitutionStatus === 'free_period' && <span className="chip neutral">Free period</span>}
      {x.substitutionStatus === 'merged' && <span className="chip neutral">Merged class</span>}
    </div>);
  /** A break: plain for a class, or the teacher's duty and where it is. */
  const breakCell = (b: any) => b.duties.length
    ? <div className="brk-cell duty">{b.duties.map((x: any) => <div key={x.id}><b>Duty</b><div className="small">{x.area}</div>{x.note && <div className="small muted">{x.note}</div>}</div>)}</div>
    : <div className="brk-cell">Break</div>;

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
        {can('timetable.manage') && <button className="btn" onClick={() => setDutiesOpen(true)}><Icon name="i-users" size="sm" /> Break duties</button>}
      </div>}
      {tt.loading && !tt.data ? <Loading /> : tt.error ? <ErrorBox error={tt.error} onRetry={tt.reload} /> : !tt.data ? <Empty text="Choose a teacher or section" icon="i-calendar" /> :
        !hasClasses ? <Empty text="No timetable published yet." icon="i-calendar" /> : view === 'week' ? (
          // Week: days down the side, periods across the top, with a column for each break.
          <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tt tt-week">
            <thead><tr><th>Day</th>{cols.map(c => c.kind === 'break'
              ? <th key={`b${c.afterPeriod}`} className="brk-h">Break<br /><small>{c.startsAt}–{c.endsAt}</small></th>
              : <th key={c.periodNo}>P{c.periodNo}<br /><small>{c.startsAt}–{c.endsAt}</small></th>)}</tr></thead>
            <tbody>{days.map((d: any) => (
              <tr key={d.date} className={d.date === localToday() ? 'today' : ''}>
                <td className="tm"><b>{DAY[d.dow]}</b><br /><small>{d.date.slice(8)}/{d.date.slice(5, 7)}</small></td>
                {d.holiday ? <td colSpan={cols.length}><div className="cell empty">{d.holiday}</div></td> : cols.map(c => {
                  if (c.kind === 'break') {
                    const b = d.breaks.find((x: any) => x.afterPeriod === c.afterPeriod);
                    return <td key={`b${c.afterPeriod}`} className="brk-c">{b ? breakCell(b) : null}</td>;
                  }
                  const s = d.slots.filter((x: any) => x.periodNo === c.periodNo);
                  return <td key={c.periodNo}>{s.length ? s.map((x: any, i: number) => slotCell(d, x, i)) : <div className="cell empty" />}</td>;
                })}
              </tr>))}</tbody>
          </table></div></div>
        ) : (
          // Day: one period per line, breaks in between.
          <div className="card"><table className="tt tt-day"><tbody>{days.map((d: any) => d.holiday
            ? <tr key={d.date}><td colSpan={2}><div className="cell empty">{d.holiday}</div></td></tr>
            : cols.map(c => {
              if (c.kind === 'break') {
                const b = d.breaks.find((x: any) => x.afterPeriod === c.afterPeriod);
                return b ? <tr key={`b${c.afterPeriod}`}><td className="tm"><b>Break</b><br /><small>{b.startsAt}–{b.endsAt}</small></td><td className="brk-c">{breakCell(b)}</td></tr> : null;
              }
              const s = d.slots.filter((x: any) => x.periodNo === c.periodNo);
              return <tr key={c.periodNo}><td className="tm"><b>P{c.periodNo}</b><br /><small>{c.startsAt}–{c.endsAt}</small></td>
                <td>{s.length ? s.map((x: any, i: number) => slotCell(d, x, i)) : <div className="cell empty"><span className="small">Free</span></div>}</td></tr>;
            }))}</tbody></table></div>
        )}
      {dutiesOpen && <BreakDutiesModal onClose={() => { setDutiesOpen(false); tt.reload(); }} />}
    </>
  );
}

type GridCol = { kind: 'period'; periodNo: number; startsAt: string; endsAt: string } | { kind: 'break'; afterPeriod: number; startsAt: string; endsAt: string };

/** Columns of the timetable: every period of the bell schedule, with a break column after a period that is followed by a break. */
function gridColumns(days: any[]): GridCol[] {
  const periods = new Map<number, { startsAt: string; endsAt: string }>();
  for (const d of days) for (const x of [...(d.periods ?? []), ...d.slots]) if (!periods.has(x.periodNo)) periods.set(x.periodNo, x);
  const brks = new Map<number, any>();
  for (const d of days) for (const b of d.breaks ?? []) if (!brks.has(b.afterPeriod)) brks.set(b.afterPeriod, b);
  const out: GridCol[] = [];
  for (const no of [...periods.keys()].sort((x, y) => x - y)) {
    const p = periods.get(no)!;
    out.push({ kind: 'period', periodNo: no, startsAt: p.startsAt, endsAt: p.endsAt });
    const b = brks.get(no);
    if (b) out.push({ kind: 'break', afterPeriod: no, startsAt: b.startsAt, endsAt: b.endsAt });
  }
  return out;
}

const AREAS = ['Playground', 'Main gate', 'Canteen', 'Corridors', 'Prayer area', 'Library'];

/** Weekly break-duty roster for a campus: who is on duty in each break, and where. */
function BreakDutiesModal({ onClose }: { onClose: () => void }) {
  const campuses = useCampuses();
  const toast = useToast();
  const [campusId, setCampusId] = useState('');
  useEffect(() => { if (!campusId && campuses.data?.[0]) setCampusId(campuses.data[0].id); }, [campuses.data, campusId]);
  const r = useAsync(() => (campusId ? api.get(`/break-duties?campusId=${campusId}`) : Promise.resolve(null)), [campusId]);
  const staff = useAsync(() => api.get('/staff?limit=200&status=active'), []);
  const [add, setAdd] = useState<{ dayOfWeek: number; afterPeriod: number; startsAt: string; endsAt: string } | null>(null);
  const [form, setForm] = useState({ staffId: '', area: 'Playground', note: '' });
  const [err, setErr] = useState<string | null>(null);
  // The add form sits under the roster: bring it into view and put the cursor on Teacher.
  const addRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!add || !addRef.current) return;
    addRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    addRef.current.querySelector('select')?.focus({ preventScroll: true });
  }, [add]);
  const breakNos = [...new Set<number>((r.data?.days ?? []).flatMap((d: any) => d.breaks.map((b: any) => b.afterPeriod)))].sort((a, b) => a - b);
  const teachers = (staff.data?.data ?? []).filter((s: any) => s.campusId === campusId);
  const save = async () => {
    setErr(null);
    try {
      await api.post('/break-duties', { campusId, dayOfWeek: add!.dayOfWeek, afterPeriod: add!.afterPeriod, staffId: form.staffId, area: form.area, note: form.note || undefined });
      toast('Break duty added. The teacher is told.'); setAdd(null); setForm(f => ({ ...f, staffId: '', note: '' })); r.reload();
    } catch (e) { setErr(errorText(e)); }
  };
  return (
    <Modal title="Break duties" onClose={onClose} wide footer={<button className="btn" onClick={onClose}>Close</button>}>
      <div className="toolbar">
        <select className="input" value={campusId} onChange={e => setCampusId(e.target.value)} aria-label="Campus">{campuses.data?.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
        <span className="muted small">Breaks come from the bell schedule. The roster repeats every week; teachers see their duty in their timetable.</span>
      </div>
      {r.loading && !r.data ? <Loading /> : r.error ? <ErrorBox error={r.error} onRetry={r.reload} /> : !breakNos.length
        ? <Empty text="The bell schedule has no breaks. Leave a gap between two periods to make one." icon="i-clock" /> : (
        <div className="tbl-wrap" tabIndex={0}><table className="tbl">
          <thead><tr><th>Day</th>{breakNos.map(n => { const b = r.data.days.flatMap((d: any) => d.breaks).find((x: any) => x.afterPeriod === n);
            return <th key={n}>Break after P{n}<br /><small className="muted">{b.startsAt}–{b.endsAt}</small></th>; })}</tr></thead>
          <tbody>{r.data.days.map((d: any) => <tr key={d.dayOfWeek}><td><b>{DAY[d.dayOfWeek]}</b></td>
            {breakNos.map(n => { const b = d.breaks.find((x: any) => x.afterPeriod === n);
              if (!b) return <td key={n} className="muted small">No break</td>;
              return <td key={n}>
                {b.duties.map((x: any) => <div key={x.id} className="row" style={{ gap: 6, alignItems: 'center', marginBottom: 4 }}>
                  <span><b>{x.teacherName}</b> · {x.area}{x.note ? <span className="muted small"> ({x.note})</span> : null}</span>
                  <button className="icon-btn" aria-label={`Remove ${x.teacherName}'s duty`} onClick={async () => {
                    try { await api.del(`/break-duties/${x.id}`); toast('Duty removed'); r.reload(); } catch (e) { toast(errorText(e), 'bad'); } }}><Icon name="i-x" size="sm" /></button>
                </div>)}
                {!b.duties.length && <div className="muted small" style={{ marginBottom: 4 }}>No one on duty</div>}
                <button className="btn sm" onClick={() => { setErr(null); setAdd({ dayOfWeek: d.dayOfWeek, afterPeriod: n, startsAt: b.startsAt, endsAt: b.endsAt }); }}><Icon name="i-plus" size="sm" /> Add</button>
              </td>; })}</tr>)}</tbody>
        </table></div>)}
      {add && <div ref={addRef} className="info" style={{ display: 'block', marginTop: 12 }}>
        <b>Add break duty — {DAY[add.dayOfWeek]} {add.startsAt}–{add.endsAt}</b>
        <div className="form-grid" style={{ marginTop: 8 }}>
          <Field label="Teacher" required><select className="input" value={form.staffId} onChange={e => setForm(f => ({ ...f, staffId: e.target.value }))}>
            <option value="">Choose…</option>{teachers.map((s: any) => <option key={s.id} value={s.id}>{s.fullName}</option>)}</select></Field>
          <Field label="Where" required><input className="input" list="duty-areas" value={form.area} maxLength={60} onChange={e => setForm(f => ({ ...f, area: e.target.value }))} />
            <datalist id="duty-areas">{AREAS.map(a => <option key={a} value={a} />)}</datalist></Field>
          <Field label="Note"><input className="input" value={form.note} maxLength={200} placeholder="e.g. junior block" onChange={e => setForm(f => ({ ...f, note: e.target.value }))} /></Field>
        </div>
        {err && <div className="info warn"><Icon name="i-alert" /><span>{err}</span></div>}
        <div className="row" style={{ gap: 8, marginTop: 8 }}>
          <button className="btn primary" disabled={!form.staffId || !form.area.trim()} onClick={save}>Add duty</button>
          <button className="btn" onClick={() => setAdd(null)}>Cancel</button>
        </div>
      </div>}
    </Modal>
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
  // A break is the gap after a period, before the next one, on that day.
  const breakOn = (dow: number, no: number) => {
    const p = periodOf(dow, no), next = ver.periods.filter((x: any) => x.dayOfWeek === dow && x.periodNo > no).sort((x: any, y: any) => x.periodNo - y.periodNo)[0];
    return p && next && next.startsAt > p.endsAt ? { startsAt: p.endsAt, endsAt: next.startsAt } : null;
  };
  const breakAfter = (no: number) => dows.map(d => breakOn(d, no)).find(Boolean) ?? null;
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
      <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tt tt-week">
        <thead><tr><th>Day</th>{nos.map(no => {
          const any = ver.periods.find((p: any) => p.periodNo === no);
          const brk = breakAfter(no);
          return [<th key={no}>P{no}<br /><small>{any.startsAt}–{any.endsAt}</small></th>,
            brk && <th key={`b${no}`} className="brk-h">Break<br /><small>{brk.startsAt}–{brk.endsAt}</small></th>];
        })}</tr></thead>
        <tbody>{dows.map(d => {
          return <tr key={d}><td className="tm"><b>{DAY[d]}</b></td>
            {nos.map(no => {
              const p = periodOf(d, no);
              const brk = breakAfter(no);
              const brkCell = brk && <td key={`b${no}`} className="brk-c">{breakOn(d, no) ? <div className="brk-cell">Break</div> : null}</td>;
              if (!p) return [<td key={no} />, brkCell];
              const e = entryOf(p.id);
              const key = `${p.id}|${sectionId}`;
              return [<td key={no}><button className={`cell ${clash[key] ? 'clash' : ''} ${e ? '' : 'empty'}`} style={{ width: '100%', textAlign: 'start' }} disabled={!isDraft}
                onClick={() => setEdit({ periodId: p.id, entry: e })} title={clash[key]}>
                {e ? <><b>{e.subjectName}</b><div className="small">{e.teacherName}{e.room ? ` · ${e.room}` : ''}</div></> : isDraft ? <span className="muted small">+</span> : null}
                {clash[key] && <div className="small" style={{ color: 'var(--danger)' }}>{clash[key]}</div>}
              </button></td>, brkCell];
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

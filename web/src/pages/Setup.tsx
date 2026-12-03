import { useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api, qs } from '../api';
import { useAuth } from '../auth';
import { useCampuses, useClasses, useSections, useSessions, useSubjects } from '../lookups';
import { Card, Confirm, Empty, ErrorBox, Field, fmtDate, Icon, Loading, Modal, PageHead, Tabs, useAsync, useForm, useToast } from '../ui';

type FieldDef = { k: string; label: string; type?: 'text' | 'date' | 'number' | 'select' | 'checkbox' | 'time'; options?: [string, string][]; required?: boolean; hint?: string; full?: boolean };

/** Generic create/edit modal driven by a field list. */
function FormModal({ title, fields, initial, onSubmit, onClose }: { title: string; fields: FieldDef[]; initial: Record<string, any>; onSubmit: (v: Record<string, any>) => Promise<void>; onClose: () => void }) {
  const f = useForm<Record<string, any>>(initial);
  return (
    <Modal title={title} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
        const out: Record<string, any> = {};
        const isEmpty = (x: unknown) => x === '' || x == null;
        for (const d of fields) {
          const v = f.values[d.k];
          if (d.type === 'checkbox') { out[d.k] = !!v; continue; }
          if (isEmpty(v)) {
            // Empty: send null only to clear a value that was set before; otherwise leave the field out.
            if (d.required) out[d.k] = '';
            else if (!isEmpty(initial[d.k])) out[d.k] = null;
            continue;
          }
          out[d.k] = d.type === 'number' ? Number(v) : v;
        }
        await onSubmit(out);
      })}>Save</button></>}>
      <div className="form-grid">{fields.map(d => (
        <Field key={d.k} label={d.label} required={d.required} error={f.errors[d.k]} hint={d.hint} full={d.full}>
          {d.type === 'select' ? <select {...f.bind(d.k)}><option value="">{d.required ? 'Choose…' : '—'}</option>{d.options!.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
            : d.type === 'checkbox' ? <label className="row"><input type="checkbox" checked={!!f.values[d.k]} onChange={e => f.set(d.k, e.target.checked)} /> {d.hint ?? ''}</label>
              : <input type={d.type ?? 'text'} {...f.bind(d.k)} />}
        </Field>))}</div>
      {f.formError && <div className="info warn" style={{ marginTop: 10 }}><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

type TabKey = 'profile' | 'campuses' | 'sessions' | 'classes' | 'sections' | 'subjects' | 'assignments' | 'holidays';

export default function Setup() {
  const { '*': sub } = useParams();
  const nav = useNavigate();
  const tab = (sub || 'profile') as TabKey;
  const { can } = useAuth();
  const edit = can('school.configure');
  return (
    <>
      <PageHead title="School setup" sub={edit ? 'Every change is recorded in the audit log.' : 'Read-only: your role can view the school configuration.'} />
      <Tabs value={tab} onChange={k => nav(`/setup/${k === 'profile' ? '' : k}`)} tabs={[
        ['profile', 'School profile'], ['campuses', 'Campuses'], ['sessions', 'Sessions'], ['classes', 'Classes'], ['sections', 'Sections'],
        ['subjects', 'Subjects'], ['assignments', 'Teacher assignments'], ['holidays', 'Holidays'],
      ]} />
      <div style={{ marginTop: 16 }}>
        {tab === 'profile' && <Profile edit={edit} />}
        {tab === 'campuses' && <Campuses edit={edit} />}
        {tab === 'sessions' && <Sessions edit={edit} />}
        {tab === 'classes' && <Classes edit={edit} />}
        {tab === 'sections' && <Sections edit={edit} />}
        {tab === 'subjects' && <Subjects edit={edit} />}
        {tab === 'assignments' && <Assignments edit={edit} />}
        {tab === 'holidays' && <Holidays edit={edit} />}
      </div>
    </>
  );
}

function Profile({ edit }: { edit: boolean }) {
  const p = useAsync(() => api.get('/school/profile'), []);
  const toast = useToast();
  const { refreshMe } = useAuth();
  if (p.loading) return <Loading />;
  if (p.error) return <ErrorBox error={p.error} />;
  return <ProfileForm data={p.data} edit={edit} onSaved={() => { toast('School profile saved'); p.reload(); refreshMe(); }} />;
}

function ProfileForm({ data, edit, onSaved }: { data: any; edit: boolean; onSaved: () => void }) {
  const s = data.settings;
  const f = useForm<any>({ name: data.name, timezone: data.timezone, ...s, calendar: { ...s.calendar, workingDays: s.calendar.workingDays } });
  const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const save = () => f.submit(async () => {
    const v = f.values;
    await api.put('/school/profile', { name: v.name, timezone: v.timezone, settings: {
      profile: v.profile, numbering: v.numbering, calendar: v.calendar, admissions: v.admissions, accounts: v.accounts,
      branding: { letterheadText: v.branding.letterheadText },
    } });
    onSaved();
  });
  const ro = !edit;
  const inp = (k: string, props: any = {}) => <input {...f.bind(k)} disabled={ro} {...props} />;
  return (
    <div className="stack">
      <Card title="School"><div className="form-grid">
        <Field label="School name" required error={f.errors.name}>{inp('name')}</Field>
        <Field label="School code" hint="Used at sign-in and in the admission link"><input className="input" value={data.code} disabled /></Field>
        <Field label="Address" full>{inp('profile.address')}</Field>
        <Field label="City">{inp('profile.city')}</Field><Field label="Phone">{inp('profile.phone')}</Field>
        <Field label="Email" error={f.errors['settings.profile.email']}>{inp('profile.email')}</Field><Field label="Website">{inp('profile.website')}</Field>
        <Field label="Timezone" error={f.errors.timezone}>{inp('timezone')}</Field><Field label="Currency"><input className="input" value={data.currency} disabled /></Field>
        <Field label="PDF letterhead text" full>{inp('branding.letterheadText')}</Field>
      </div></Card>
      <Card title="Calendar & timings"><div className="form-grid">
        <Field label="Working days" full><div className="choice">{days.map((d, i) => (
          <label key={d}><input type="checkbox" disabled={ro} checked={f.values.calendar.workingDays.includes(i + 1)}
            onChange={e => f.set('calendar.workingDays', e.target.checked ? [...f.values.calendar.workingDays, i + 1].sort() : f.values.calendar.workingDays.filter((x: number) => x !== i + 1))} /> {d}</label>))}</div></Field>
        <Field label="School starts" error={f.errors['settings.calendar.schoolStart']}>{inp('calendar.schoolStart', { type: 'time' })}</Field>
        <Field label="School ends" error={f.errors['settings.calendar.schoolEnd']}>{inp('calendar.schoolEnd', { type: 'time' })}</Field>
      </div></Card>
      <Card title="Admissions & numbering"><div className="form-grid">
        <Field label="Online admissions"><label className="row"><input type="checkbox" disabled={ro} checked={f.values.admissions.open} onChange={e => f.set('admissions.open', e.target.checked)} /> Accept applications online</label></Field>
        <Field label="B-form on admission form"><label className="row"><input type="checkbox" disabled={ro} checked={f.values.admissions.requireBform} onChange={e => f.set('admissions.requireBform', e.target.checked)} /> Required</label></Field>
        <Field label="Application number prefix" error={f.errors['settings.numbering.applicationPrefix']} hint="e.g. BFS → BFS-2028-0001">{inp('numbering.applicationPrefix')}</Field>
        <Field label="GR number prefix" error={f.errors['settings.numbering.grPrefix']}>{inp('numbering.grPrefix')}</Field>
        <Field label="Employee number prefix" error={f.errors['settings.numbering.employeePrefix']}>{inp('numbering.employeePrefix')}</Field>
      </div></Card>
      <Card title="Accounts office contact" right={<span className="muted small">Shown on fee and result-hold notices</span>}><div className="form-grid">
        <Field label="Phone">{inp('accounts.phone')}</Field><Field label="WhatsApp">{inp('accounts.whatsapp')}</Field><Field label="Office hours">{inp('accounts.hours')}</Field>
      </div></Card>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
      {edit && <div className="form-foot"><button className="btn primary" disabled={f.busy} onClick={save}>Save changes</button></div>}
    </div>
  );
}

function SimpleTable({ head, rows, empty }: { head: string[]; rows: React.ReactNode[][]; empty: string }) {
  return (
    <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tbl">
      <thead><tr>{head.map(h => <th key={h}>{h}</th>)}</tr></thead>
      <tbody>{rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody>
    </table>{!rows.length && <Empty text={empty} />}</div></div>
  );
}

function useModal() {
  const [m, setM] = useState<null | { title: string; fields: FieldDef[]; initial: any; submit: (v: any) => Promise<void> }>(null);
  return [m, setM] as const;
}

function Campuses({ edit }: { edit: boolean }) {
  const c = useAsync(() => api.get('/campuses?includeArchived=true'), []);
  const [m, setM] = useModal();
  const toast = useToast();
  const fields: FieldDef[] = [{ k: 'name', label: 'Name', required: true }, { k: 'address', label: 'Address', full: true },
    { k: 'latitude', label: 'Latitude', type: 'number', hint: 'For teacher check-in geofence (Phase 2)' }, { k: 'longitude', label: 'Longitude', type: 'number' },
    { k: 'geofenceM', label: 'Geofence radius (m)', type: 'number', hint: '50–5000' }];
  if (c.loading) return <Loading />;
  return (
    <>
      {edit && <div className="toolbar"><button className="btn primary" onClick={() => setM({ title: 'Add campus', fields, initial: {}, submit: async v => { await api.post('/campuses', v); } })}><Icon name="i-plus" size="sm" /> Add campus</button></div>}
      <SimpleTable head={['Campus', 'Address', 'Classes', 'Staff', 'Status', '']} empty="No campuses" rows={c.data!.map((x: any) => [
        <b>{x.name}</b>, x.address ?? '—', x.classCount, x.staffCount, x.archivedAt ? <span className="chip neutral">archived</span> : <span className="chip ok">active</span>,
        edit && <div className="row">
          <button className="btn sm" onClick={() => setM({ title: `Edit ${x.name}`, fields, initial: { ...x, latitude: x.latitude ?? '', longitude: x.longitude ?? '', geofenceM: x.geofenceM ?? '' }, submit: async v => { await api.patch(`/campuses/${x.id}`, v); } })}>Edit</button>
          <button className="btn sm ghost" onClick={async () => { try { await api.patch(`/campuses/${x.id}`, { archived: !x.archivedAt }); c.reload(); } catch (e: any) { toast(e.message, 'bad'); } }}>{x.archivedAt ? 'Restore' : 'Archive'}</button>
        </div>])} />
      {m && <FormModal title={m.title} fields={m.fields} initial={m.initial} onClose={() => setM(null)} onSubmit={async v => { await m.submit(v); setM(null); toast('Saved'); c.reload(); }} />}
    </>
  );
}

function Sessions({ edit }: { edit: boolean }) {
  const s = useSessions();
  const [m, setM] = useModal();
  const [activate, setActivate] = useState<any>(null);
  const toast = useToast();
  const fields: FieldDef[] = [{ k: 'name', label: 'Name', required: true, hint: 'e.g. 2027-28' }, { k: 'startsOn', label: 'Starts', type: 'date', required: true }, { k: 'endsOn', label: 'Ends', type: 'date', required: true }];
  if (s.loading) return <Loading />;
  return (
    <>
      {edit && <div className="toolbar"><button className="btn primary" onClick={() => setM({ title: 'New academic session', fields, initial: {}, submit: async v => { await api.post('/sessions', v); } })}><Icon name="i-plus" size="sm" /> New session</button></div>}
      <SimpleTable head={['Session', 'Starts', 'Ends', 'Sections', 'Status', '']} empty="No sessions" rows={s.data!.map((x: any) => [
        <b>{x.name}</b>, fmtDate(x.startsOn), fmtDate(x.endsOn), x.sectionCount, x.isActive ? <span className="chip ok">active</span> : <span className="chip neutral">inactive</span>,
        edit && <div className="row">
          <button className="btn sm" onClick={() => setM({ title: `Edit ${x.name}`, fields, initial: x, submit: async v => { await api.patch(`/sessions/${x.id}`, v); } })}>Edit</button>
          {!x.isActive && <button className="btn sm ghost" onClick={() => setActivate(x)}>Make active</button>}
        </div>])} />
      <p className="muted small">Only one session can be active. Daily work (attendance, sections lists) uses the active session; admissions use the next session that has not ended.</p>
      {m && <FormModal title={m.title} fields={m.fields} initial={m.initial} onClose={() => setM(null)} onSubmit={async v => { await m.submit(v); setM(null); toast('Saved'); s.reload(); }} />}
      {activate && <Confirm title={`Make ${activate.name} the active session?`} text="The current active session becomes inactive. Section lists and dashboards switch to this session." onClose={() => setActivate(null)}
        onConfirm={async () => { await api.post(`/sessions/${activate.id}/activate`); toast('Active session changed'); s.reload(); }} />}
    </>
  );
}

function Classes({ edit }: { edit: boolean }) {
  const c = useClasses();
  const campuses = useCampuses();
  const [m, setM] = useModal();
  const toast = useToast();
  const fields: FieldDef[] = [
    { k: 'campusId', label: 'Campus', type: 'select', required: true, options: (campuses.data ?? []).map((x: any) => [x.id, x.name]) },
    { k: 'name', label: 'Name', required: true, hint: 'e.g. Class 6' }, { k: 'sortOrder', label: 'Order', type: 'number' },
    { k: 'minAge', label: 'Minimum age', type: 'number' }, { k: 'maxAge', label: 'Maximum age', type: 'number' },
    { k: 'admissionOpen', label: 'Admission', type: 'checkbox', hint: 'Open for online admission' },
  ];
  if (c.loading) return <Loading />;
  return (
    <>
      {edit && <div className="toolbar"><button className="btn primary" onClick={() => setM({ title: 'Add class', fields, initial: { admissionOpen: true }, submit: async v => { await api.post('/classes', v); } })}><Icon name="i-plus" size="sm" /> Add class</button></div>}
      <SimpleTable head={['Class', 'Campus', 'Age range', 'Sections (active session)', 'Online admission', '']} empty="No classes" rows={c.data!.map((x: any) => [
        <b>{x.name}</b>, x.campusName, x.minAge ? `${x.minAge}–${x.maxAge}` : '—', x.sectionCount, x.admissionOpen ? <span className="chip ok">open</span> : <span className="chip neutral">closed</span>,
        edit && <button className="btn sm" onClick={() => setM({ title: `Edit ${x.name}`, fields: fields.filter(d => d.k !== 'campusId'), initial: { ...x, minAge: x.minAge ?? '', maxAge: x.maxAge ?? '' }, submit: async v => { await api.patch(`/classes/${x.id}`, v); } })}>Edit</button>])} />
      {m && <FormModal title={m.title} fields={m.fields} initial={m.initial} onClose={() => setM(null)} onSubmit={async v => { await m.submit(v); setM(null); toast('Saved'); c.reload(); }} />}
    </>
  );
}

function Sections({ edit }: { edit: boolean }) {
  const sessions = useSessions();
  const [sessionId, setSessionId] = useState('');
  const sec = useSections(sessionId || undefined);
  const classes = useClasses();
  const staff = useAsync(() => api.get('/staff?limit=200&status=active'), []);
  const [m, setM] = useModal();
  const toast = useToast();
  const teacherOpts: [string, string][] = (staff.data?.data ?? []).map((s: any) => [s.id, `${s.fullName} (${s.designation})`]);
  const activeSession = sessions.data?.find((s: any) => s.isActive);
  if (sec.loading && !sec.data) return <Loading />;
  return (
    <>
      <div className="toolbar">
        <select className="input" value={sessionId} onChange={e => setSessionId(e.target.value)} aria-label="Session">
          <option value="">Active session{activeSession ? ` (${activeSession.name})` : ''}</option>
          {sessions.data?.filter((s: any) => !s.isActive).map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}</select>
        {edit && <button className="btn primary" onClick={() => setM({ title: 'Add section', fields: [
          { k: 'sessionId', label: 'Session', type: 'select', required: true, options: (sessions.data ?? []).map((s: any) => [s.id, s.name]) },
          { k: 'classId', label: 'Class', type: 'select', required: true, options: (classes.data ?? []).map((c: any) => [c.id, `${c.name} — ${c.campusName}`]) },
          { k: 'name', label: 'Section name', required: true, hint: 'e.g. A' },
          { k: 'classTeacherId', label: 'Class teacher', type: 'select', options: teacherOpts },
        ], initial: { sessionId: sessionId || activeSession?.id || '' }, submit: async v => { await api.post('/sections', v); } })}><Icon name="i-plus" size="sm" /> Add section</button>}
      </div>
      <SimpleTable head={['Section', 'Campus', 'Session', 'Class teacher', 'Students', '']} empty="No sections in this session" rows={(sec.data ?? []).map(x => [
        <b>{x.label}</b>, x.campusName, x.sessionName, x.classTeacherName ?? <span className="muted">not set</span>, x.studentCount,
        edit && <button className="btn sm" onClick={() => setM({ title: `Edit ${x.label}`, fields: [{ k: 'name', label: 'Section name', required: true }, { k: 'classTeacherId', label: 'Class teacher', type: 'select', options: teacherOpts }],
          initial: { name: x.label.split('-').pop(), classTeacherId: x.classTeacherId ?? '' }, submit: async v => { await api.patch(`/sections/${x.id}`, v); } })}>Edit</button>])} />
      {m && <FormModal title={m.title} fields={m.fields} initial={m.initial} onClose={() => setM(null)} onSubmit={async v => { await m.submit(v); setM(null); toast('Saved'); sec.reload(); }} />}
    </>
  );
}

function Subjects({ edit }: { edit: boolean }) {
  const s = useSubjects();
  const [m, setM] = useModal();
  const toast = useToast();
  const fields: FieldDef[] = [{ k: 'code', label: 'Code', required: true, hint: 'e.g. MATH' }, { k: 'name', label: 'Name', required: true },
    { k: 'kind', label: 'Kind', type: 'select', required: true, options: [['theory', 'Theory'], ['practical', 'Practical'], ['activity', 'Activity']] }];
  if (s.loading) return <Loading />;
  return (
    <>
      {edit && <div className="toolbar"><button className="btn primary" onClick={() => setM({ title: 'Add subject', fields, initial: { kind: 'theory' }, submit: async v => { await api.post('/subjects', v); } })}><Icon name="i-plus" size="sm" /> Add subject</button></div>}
      <SimpleTable head={['Code', 'Subject', 'Kind', '']} empty="No subjects" rows={s.data!.map((x: any) => [<b>{x.code}</b>, x.name, x.kind,
        edit && <button className="btn sm" onClick={() => setM({ title: `Edit ${x.name}`, fields, initial: x, submit: async v => { await api.patch(`/subjects/${x.id}`, v); } })}>Edit</button>])} />
      {m && <FormModal title={m.title} fields={m.fields} initial={m.initial} onClose={() => setM(null)} onSubmit={async v => { await m.submit(v); setM(null); toast('Saved'); s.reload(); }} />}
    </>
  );
}

function Assignments({ edit }: { edit: boolean }) {
  const sections = useSections();
  const subjects = useSubjects();
  const staff = useAsync(() => api.get('/staff?limit=200&status=active'), []);
  const [sectionId, setSectionId] = useState('');
  const a = useAsync(() => api.get(`/teacher-assignments${qs({ sectionId })}`), [sectionId]);
  const [m, setM] = useModal();
  const [end, setEnd] = useState<any>(null);
  const toast = useToast();
  if (a.loading && !a.data) return <Loading />;
  return (
    <>
      <div className="toolbar">
        <select className="input" value={sectionId} onChange={e => setSectionId(e.target.value)} aria-label="Section"><option value="">All sections</option>
          {sections.data?.map(s => <option key={s.id} value={s.id}>{s.label} · {s.campusName}</option>)}</select>
        {edit && <button className="btn primary" onClick={() => setM({ title: 'Assign teacher', fields: [
          { k: 'sectionId', label: 'Section', type: 'select', required: true, options: (sections.data ?? []).map(s => [s.id, `${s.label} · ${s.campusName}`]) },
          { k: 'subjectId', label: 'Subject', type: 'select', required: true, options: (subjects.data ?? []).map((s: any) => [s.id, s.name]) },
          { k: 'staffId', label: 'Teacher', type: 'select', required: true, options: (staff.data?.data ?? []).map((s: any) => [s.id, `${s.fullName} (${s.designation})`]) },
          { k: 'validFrom', label: 'Effective from', type: 'date', hint: 'Default today. The previous teacher for this subject is ended the day before.' },
        ], initial: { sectionId }, submit: async v => { await api.post('/teacher-assignments', v); } })}><Icon name="i-plus" size="sm" /> Assign teacher</button>}
      </div>
      <SimpleTable head={['Section', 'Subject', 'Teacher', 'From', '']} empty="No assignments" rows={(a.data ?? []).map((x: any) => [
        <b>{x.sectionLabel}</b>, x.subjectName, x.staffName, fmtDate(x.validFrom), edit && <button className="btn sm ghost" onClick={() => setEnd(x)}>End</button>])} />
      <p className="muted small">Teachers see only students of sections they are assigned to (or are class teacher of). History is kept when an assignment ends.</p>
      {m && <FormModal title={m.title} fields={m.fields} initial={m.initial} onClose={() => setM(null)} onSubmit={async v => { await m.submit(v); setM(null); toast('Teacher assigned'); a.reload(); }} />}
      {end && <Confirm title={`End ${end.staffName} — ${end.subjectName} (${end.sectionLabel})?`} danger confirmLabel="End assignment" onClose={() => setEnd(null)}
        onConfirm={async () => { await api.del(`/teacher-assignments/${end.id}`); toast('Assignment ended'); a.reload(); }} />}
    </>
  );
}

function Holidays({ edit }: { edit: boolean }) {
  const h = useAsync(() => api.get('/holidays'), []);
  const campuses = useCampuses();
  const [m, setM] = useModal();
  const toast = useToast();
  if (h.loading) return <Loading />;
  return (
    <>
      {edit && <div className="toolbar"><button className="btn primary" onClick={() => setM({ title: 'Add holiday', fields: [
        { k: 'title', label: 'Title', required: true, full: true }, { k: 'startsOn', label: 'From', type: 'date', required: true }, { k: 'endsOn', label: 'To', type: 'date', required: true },
        { k: 'campusId', label: 'Campus', type: 'select', options: (campuses.data ?? []).map((c: any) => [c.id, c.name]), hint: 'Leave empty for all campuses' },
      ], initial: {}, submit: async v => { await api.post('/holidays', v); } })}><Icon name="i-plus" size="sm" /> Add holiday</button></div>}
      <SimpleTable head={['Holiday', 'From', 'To', 'Campus', '']} empty="No holidays" rows={h.data!.map((x: any) => [<b>{x.title}</b>, fmtDate(x.startsOn), fmtDate(x.endsOn), x.campusName ?? 'All',
        edit && <button className="btn sm ghost" onClick={async () => { await api.del(`/holidays/${x.id}`); toast('Holiday removed'); h.reload(); }}>Remove</button>])} />
      {m && <FormModal title={m.title} fields={m.fields} initial={m.initial} onClose={() => setM(null)} onSubmit={async v => { await m.submit(v); setM(null); toast('Holiday added'); h.reload(); }} />}
    </>
  );
}

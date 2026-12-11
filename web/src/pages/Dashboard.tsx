import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../auth';
import { useT } from '../i18n';
import { Card, Empty, ErrorBox, fmtDate, fmtDateTime, Icon, Loading, PageHead, roleLabel, StatusChip, useAsync } from '../ui';

const TILE_ICON: Record<string, string> = {
  students: 'i-users', staff: 'i-briefcase', newApplications: 'i-user-plus', pendingApplications: 'i-clipboard', sections: 'i-layers',
  invited: 'i-mail', attendance: 'i-check-cal', fees: 'i-wallet', heldResults: 'i-award', tenants: 'i-building', activeTenants: 'i-check',
  homework: 'i-book', dues: 'i-wallet', results: 'i-award', timetable: 'i-calendar', payroll: 'i-card', payrollApprove: 'i-card', invIssue: 'i-tag', invLow: 'i-alert', invApprove: 'i-tag',
};

function Tiles({ tiles }: { tiles: any[] }) {
  const t = useT();
  const nav = useNavigate();
  return (
    <div className="grid g4">
      {tiles.map(tile => tile.available === false ? (
        <div key={tile.key} className="kpi phase-tile" title={`${t('Coming in a later phase')} (Phase ${tile.phase})`}>
          <div className="top"><span>{tile.label}</span><Icon name={TILE_ICON[tile.key] ?? 'i-chart'} /></div>
          <div className="val muted" style={{ fontSize: 15 }}>Phase {tile.phase}</div>
          <div className="sub">{t('Coming in a later phase')}</div>
        </div>
      ) : (
        <button key={tile.key} className="kpi" style={{ textAlign: 'start' }} onClick={() => tile.link && nav(tile.link)}>
          <div className="top"><span>{tile.label}</span><Icon name={TILE_ICON[tile.key] ?? 'i-chart'} /></div>
          <div className="val">{tile.value.toLocaleString()}</div>
          {tile.sub && <div className="sub">{tile.sub}</div>}
        </button>
      ))}
    </div>
  );
}

export default function Dashboard() {
  const { me } = useAuth();
  const t = useT();
  const d = useAsync(() => api.get('/dashboards/me'), [me?.activeRole]);
  if (d.loading && !d.data) return <Loading />;
  if (d.error) return <ErrorBox error={d.error} onRetry={d.reload} />;
  const data = d.data;
  const hello = `Assalam-o-Alaikum, ${me!.fullName.split(' ')[0]}`;
  const updated = <span className="updated muted small">Updated {fmtDateTime(data.generatedAt)}</span>;
  const todayCard = data.todaySlots && (
    <Card title="Today's periods" right={<Link to="/timetable">Timetable</Link>} pad={false}>
      {data.todaySlots.length ? <table className="tbl"><tbody>{data.todaySlots.map((s: any, i: number) => (
        <tr key={i}><td><b>P{s.periodNo}</b> <span className="muted small">{s.startsAt}–{s.endsAt}</span></td>
          <td>{me!.activeRole === 'teacher' ? s.sectionLabel : s.subjectName}<div className="muted small">{me!.activeRole === 'teacher' ? s.subjectName : s.teacherName}{s.room ? ` · ${s.room}` : ''}</div></td>
          <td>{s.kind === 'substitution' && <span className="chip warn">Substitution</span>}{s.coveredBy && <span className="chip neutral">covered by {s.coveredBy}</span>}</td></tr>))}</tbody></table>
        : <Empty text="No periods today." icon="i-calendar" />}
    </Card>
  );
  const noticesCard = data.notices?.length > 0 && (
    <Card title="Notices" right={<Link to="/notices">All</Link>}>
      {data.notices.map((n: any) => <div key={n.id} className="act"><span className="ic"><Icon name="i-megaphone" size="sm" /></span><div><b>{n.title}</b><time>{fmtDateTime(n.publishAt)}</time></div></div>)}
    </Card>
  );
  const holidays = data.upcomingHolidays?.length > 0 && (
    <Card title={t('Upcoming holidays')}>
      {data.upcomingHolidays.map((h: any) => <div key={h.title + h.startsOn} className="act"><span className="ic"><Icon name="i-calendar" size="sm" /></span>
        <div><b>{h.title}</b><time>{fmtDate(h.startsOn)}{h.endsOn !== h.startsOn ? ` – ${fmtDate(h.endsOn)}` : ''}</time></div></div>)}
    </Card>
  );

  if (me!.activeRole === 'parent') return (
    <>
      <PageHead title={hello} sub={`${roleLabel('parent')} · ${me!.tenant.name}`} actions={updated} />
      <div className="grid g3" style={{ marginBottom: 16 }}>
        {data.children.map((c: any) => (
          <Link key={c.id} to={`/students/${c.id}`} className="card" style={{ color: 'inherit' }}><div className="card-b">
            <div className="person"><span className="ini">{c.fullName.split(' ').map((p: string) => p[0]).join('').slice(0, 2)}</span>
              <div><b>{c.fullName}</b><div className="muted small">{c.classSection ?? '—'} · {c.grNo}</div></div></div>
            {c.classTeacher && <p className="muted small" style={{ marginBottom: 0 }}>Class teacher: {c.classTeacher}</p>}
            <div className="row" style={{ marginTop: 8 }}>
              <span className={`chip ${c.todayAttendance === 'absent' ? 'bad' : c.todayAttendance ? 'ok' : 'neutral'}`}>Today: {c.todayAttendance ?? 'not marked yet'}</span>
              {c.monthAttendance !== null && <span className="chip neutral">This month {c.monthAttendance}%</span>}
              {c.homeworkDue > 0 && <span className="chip warn">{c.homeworkDue} homework due</span>}
            </div>
            {c.latestDiary && <p className="small" style={{ marginBottom: 0 }}><Icon name="i-book" size="sm" /> {c.latestDiary.subject ? `${c.latestDiary.subject}: ` : ''}{c.latestDiary.title}</p>}
          </div></Link>
        ))}
        {!data.children.length && <Card><p className="muted">No children are linked to your account yet. Please contact the school office.</p></Card>}
      </div>
      <Tiles tiles={data.tiles} />
      <div className="grid g2" style={{ marginTop: 16 }}>{noticesCard}{holidays}</div>
    </>
  );

  if (me!.activeRole === 'student') return (
    <>
      <PageHead title={hello} sub={`${data.me?.classSection ?? ''} · ${data.me?.grNo ?? ''}`} actions={updated} />
      <Tiles tiles={data.tiles} />
      <div className="grid g2" style={{ marginTop: 16 }}>{todayCard}{noticesCard}{holidays}</div>
    </>
  );

  const duties: any[] = data.breakDuties ?? [];
  const dutyToday = duties.filter(d => d.today);
  const dutyCard = duties.length > 0 && (
    <Card title={t('My break duties')} right={<Link to="/timetable">{t('Timetable')}</Link>} pad={false}>
      <table className="tbl"><thead><tr><th>{t('Day')}</th><th>{t('Time')}</th><th>{t('Area')}</th></tr></thead>
        <tbody>{duties.map((d, i) => (
          <tr key={i} className={d.today ? 'selrow' : undefined}>
            <td><b>{t(d.day)}</b>{d.today && <> <span className="chip warn">{t('Today')}</span></>}</td>
            <td><span dir="ltr">{d.startsAt}–{d.endsAt}</span><div className="muted small">{t('after period')} {d.afterPeriod}</div></td>
            <td>{d.area}{d.note && <div className="muted small">{d.note}</div>}</td></tr>))}</tbody></table>
    </Card>
  );

  if (me!.activeRole === 'teacher') return (
    <>
      <PageHead title={hello} sub={roleLabel('teacher')} actions={updated} />
      <Tiles tiles={data.tiles} />
      {data.myAttendance === null && <div className="info" style={{ marginTop: 12 }}><Icon name="i-clock" /><span>You have not checked in today. <Link to="/attendance/staff">Check in</Link></span></div>}
      {dutyToday.length > 0 && <div className="info warn" style={{ marginTop: 12 }}><Icon name="i-bell" />
        <span><b>{t('Break duty today:')}</b> {dutyToday.map((d, i) => <span key={i}>{i > 0 && ', '}{d.area} (<span dir="ltr">{d.startsAt}–{d.endsAt}</span>)</span>)}</span></div>}
      {data.pendingAttendance?.length > 0 && <div className="info warn" style={{ marginTop: 12 }}><Icon name="i-alert" />
        <span>Attendance not submitted: {data.pendingAttendance.map((s: any) => <Link key={s.sectionId} to={`/attendance?section=${s.sectionId}`} style={{ marginInlineEnd: 8 }}>{s.sectionLabel}</Link>)}</span></div>}
      <div className="grid g2" style={{ marginTop: 16 }}>
        {todayCard}
        {dutyCard}
        <Card title="My sections" pad={false}>
          <table className="tbl"><thead><tr><th>{t('Section')}</th><th>Role</th><th className="num">{t('Students')}</th></tr></thead>
            <tbody>{data.sections.map((s: any) => <tr key={s.id}><td><Link to={`/students?sectionId=${s.id}`}>{s.label}</Link></td>
              <td>{s.isClassTeacher ? 'Class teacher' : 'Subject teacher'}</td><td className="num">{s.studentCount}</td></tr>)}
              {!data.sections.length && <tr><td colSpan={3} className="muted">No sections assigned yet.</td></tr>}</tbody></table>
        </Card>
        <Card title="My subjects" pad={false}>
          <table className="tbl"><thead><tr><th>{t('Section')}</th><th>Subject</th></tr></thead>
            <tbody>{data.subjects.map((s: any, i: number) => <tr key={i}><td>{s.section}</td><td>{s.subject}</td></tr>)}
              {!data.subjects.length && <tr><td colSpan={2} className="muted">No subjects assigned yet.</td></tr>}</tbody></table>
        </Card>
      </div>
      <div style={{ marginTop: 16 }}>{holidays}</div>
    </>
  );

  return (
    <>
      <PageHead title={hello} sub={`${roleLabel(me!.activeRole)}${data.sessionName ? ` · Session ${data.sessionName}` : ''}`} actions={updated} />
      <Tiles tiles={data.tiles} />
      {me!.activeRole !== 'super_admin' && <div className="grid g2" style={{ marginTop: 16 }}>
        {(data.unmarkedSections?.length > 0 || data.absentTeachers?.length > 0) && <Card title="Needs attention today">
          {data.unmarkedSections?.length > 0 && <p><b>Attendance not marked:</b> {data.unmarkedSections.map((s: any) => `${s.sectionLabel}${s.classTeacher ? ` (${s.classTeacher})` : ''}`).join(', ')}</p>}
          {data.absentTeachers?.length > 0 && <p><b>Teachers absent:</b> {data.absentTeachers.map((t: any) => t.full_name ?? t.fullName).join(', ')} — <Link to="/substitutions">arrange cover</Link></p>}
        </Card>}
        {noticesCard}
        {data.recentApplications?.length > 0 && <Card title="Recent applications" right={<Link to="/admissions">View all</Link>} pad={false}>
          <table className="tbl"><tbody>{data.recentApplications.map((a: any) => (
            <tr key={a.id}><td><Link to={`/admissions/applications/${a.id}`}>{a.studentName}</Link><div className="muted small">{a.applicationNo} · {a.className}</div></td>
              <td><StatusChip status={a.status} /></td><td className="muted small">{fmtDate(a.submittedAt)}</td></tr>))}</tbody></table>
        </Card>}
        {data.studentsByClass?.length > 0 && <Card title="Students by class">
          {(() => { const max = Math.max(...data.studentsByClass.map((c: any) => c.students), 1); return data.studentsByClass.map((c: any) => (
            <div key={c.className} className="funnel-row" style={{ display: 'grid', gridTemplateColumns: '90px 1fr 40px', gap: 10, alignItems: 'center', margin: '6px 0' }}>
              <span className="small">{c.className}</span><div className="bar"><span style={{ width: `${(c.students / max) * 100}%` }} /></div><b className="small num">{c.students}</b>
            </div>)); })()}
        </Card>}
        {holidays}
      </div>}
    </>
  );
}

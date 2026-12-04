// Transport (SRS 5.15, Release 2): routes, stops, vehicles, drivers and date-aware student assignments (FR-TRN-01),
// transport fee status (FR-TRN-02), optional live bus location after the School Admin's review (FR-TRN-03).
// Families see their child's route, stop, driver and, during a school run, where the bus is.
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, qs } from '../api';
import { useAuth } from '../auth';
import { useT } from '../i18n';
import {
  Card, Confirm, Empty, ErrorBox, Field, fmtDate, fmtDateTime, Icon, Loading, Modal, PageHead, Tabs,
  errorText, useAsync, useForm, useToast,
} from '../ui';

const rs = (n: number) => `Rs ${Math.round(Number(n) || 0).toLocaleString('en-PK')}`;
const isoToday = () => new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10);
const tel = (m?: string | null) => (m ? <a href={`tel:${m}`}>{m.replace(/^\+92/, '0')}</a> : '—');
const mapLink = (lat: number, lng: number) => `https://www.google.com/maps?q=${lat},${lng}`;
const daysTo = (d?: string | null) => (d ? Math.round((Date.parse(d + 'T12:00:00Z') - Date.parse(isoToday() + 'T12:00:00Z')) / 86_400_000) : null);

/** Expiry date with a warning colour when close or past. */
function Expiry({ d, warn = 30 }: { d?: string | null; warn?: number }) {
  const t = useT();
  const n = daysTo(d);
  if (n == null) return <span className="muted">—</span>;
  const color = n < 0 ? 'var(--danger)' : n <= warn ? 'var(--warning)' : undefined;
  return <span style={{ color, fontWeight: color ? 600 : undefined }}>{fmtDate(d)}{n < 0 ? ` · ${t('expired')}` : n <= warn ? ` · ${n} ${t('days left')}` : ''}</span>;
}
function Seats({ riders, capacity }: { riders: number; capacity: number | null }) {
  if (!capacity) return <span>{riders}</span>;
  const pct = Math.min(100, Math.round((riders / capacity) * 100));
  return (
    <span className="row" style={{ gap: 6, whiteSpace: 'nowrap', flexWrap: 'nowrap' }}>
      <span style={{ display: 'inline-block', flex: 'none', width: 60, height: 6, borderRadius: 3, background: 'var(--line, #ddd)', overflow: 'hidden' }}>
        <span style={{ display: 'block', height: '100%', width: `${pct}%`, background: pct >= 100 ? 'var(--danger)' : 'var(--success)' }} /></span>
      <b>{riders}</b>/{capacity}
    </span>
  );
}

// =================================================================== entry
export function TransportPage() {
  const { can } = useAuth();
  if (can('transport.manage', 'transport.view')) return <TransportStaff />;
  return <MyTransport />;
}

function TransportStaff() {
  const t = useT();
  const [params, setParams] = useSearchParams();
  type Tab = 'routes' | 'vehicles' | 'drivers' | 'reports' | 'settings';
  const tabs: [Tab, string][] = [['routes', t('Routes')], ['vehicles', t('Vehicles')], ['drivers', t('Drivers')], ['reports', t('Reports')], ['settings', t('Settings')]];
  const tab = (tabs.find(x => x[0] === params.get('tab'))?.[0] ?? 'routes') as Tab;
  return (
    <div className="page">
      <PageHead title={t('Transport')} sub={t('Routes, stops, vehicles, drivers and students on school transport')} />
      <Tabs tabs={tabs} value={tab} onChange={k => setParams(k === 'routes' ? {} : { tab: k })} />
      <div style={{ marginTop: 14 }}>
        {tab === 'routes' && <RoutesTab />}
        {tab === 'vehicles' && <VehiclesTab />}
        {tab === 'drivers' && <DriversTab />}
        {tab === 'reports' && <ReportsTab />}
        {tab === 'settings' && <SettingsTab />}
      </div>
    </div>
  );
}

// =================================================================== routes
function RoutesTab() {
  const t = useT();
  const nav = useNavigate();
  const { can } = useAuth();
  const list = useAsync<any[]>(() => api.get('/transport/routes'), []);
  const [add, setAdd] = useState(false);
  return (
    <>
      {can('transport.manage') && <div className="toolbar"><button className="btn primary right" onClick={() => setAdd(true)}><Icon name="i-plus" size="sm" /> {t('Add route')}</button></div>}
      <div style={{ marginTop: 12 }}>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data!.length ? <Empty text={t('No routes yet.')} icon="i-bus" /> :
          <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tbl">
            <thead><tr><th>{t('Route')}</th><th>{t('Vehicle')}</th><th>{t('Driver')}</th><th>{t('Stops')}</th><th>{t('Students')}</th><th style={{ textAlign: 'right' }}>{t('Monthly fee')}</th></tr></thead>
            <tbody>{list.data!.map(r => (
              <tr key={r.id} onClick={() => nav(`/transport/routes/${r.id}`)} style={{ opacity: r.active ? 1 : 0.55 }}>
                <td><b>{r.code}</b> · {r.name}{r.tripOpen && <> <span className="chip ok">{t('On a run')}</span></>}{!r.active && <> <span className="chip neutral">{t('Inactive')}</span></>}</td>
                <td>{r.vehicleRegNo ?? '—'}</td>
                <td>{r.driverName ?? '—'}{r.driverMobile && <div className="muted small">{r.driverMobile.replace(/^\+92/, '0')}</div>}</td>
                <td>{r.stops}</td>
                <td><Seats riders={r.riders} capacity={r.capacity} /></td>
                <td style={{ textAlign: 'right' }}>{rs(r.monthlyFee)}</td>
              </tr>))}</tbody>
          </table></div></div>}
      </div>
      {add && <RouteModal onClose={() => setAdd(false)} onSaved={id => { setAdd(false); nav(`/transport/routes/${id}`); }} />}
    </>
  );
}

function RouteModal({ route, onClose, onSaved }: { route?: any; onClose: () => void; onSaved: (id: string) => void }) {
  const t = useT();
  const toast = useToast();
  const vehicles = useAsync<any[]>(() => api.get('/transport/vehicles'), []);
  const drivers = useAsync<any[]>(() => api.get('/transport/drivers'), []);
  const f = useForm({
    code: route?.code ?? '', name: route?.name ?? '', vehicleId: route?.vehicleId ?? '', driverId: route?.driverId ?? '',
    attendantName: route?.attendantName ?? '', attendantMobile: route?.attendantMobile?.replace(/^\+92/, '0') ?? '', monthlyFee: route ? String(route.monthlyFee) : '',
  });
  return (
    <Modal title={route ? t('Edit route') : t('Add route')} onClose={onClose} footer={<>
      {route && <button className="btn ghost" style={{ marginInlineEnd: 'auto' }} onClick={() => f.submit(async () => {
        await api.patch(`/transport/routes/${route.id}`, { ...f.values, active: !route.active }); toast(route.active ? t('Route switched off') : t('Route switched on')); onSaved(route.id);
      })}>{route.active ? t('Switch off route') : t('Switch on route')}</button>}
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
        const r = route ? await api.patch(`/transport/routes/${route.id}`, f.values) : await api.post('/transport/routes', f.values);
        toast(t('Route saved')); onSaved(route?.id ?? r.id);
      })}>{t('Save')}</button></>}>
      <div className="form-grid">
        <Field label={t('Route code')} required error={f.errors.code} hint="R1, R2 …"><input {...f.bind('code')} /></Field>
        <Field label={t('Route name')} required error={f.errors.name}><input {...f.bind('name')} placeholder={t('For example: Model Town – Faisal Town')} /></Field>
        <Field label={t('Vehicle')} error={f.errors.vehicleId}><select {...f.bind('vehicleId')}><option value="">—</option>
          {vehicles.data?.filter(v => v.active || v.id === route?.vehicleId).map(v => <option key={v.id} value={v.id}>{v.regNo} · {v.capacity} {t('seats')}</option>)}</select></Field>
        <Field label={t('Driver')} error={f.errors.driverId}><select {...f.bind('driverId')}><option value="">—</option>
          {drivers.data?.filter(d => d.active || d.id === route?.driverId).map(d => <option key={d.id} value={d.id}>{d.fullName}</option>)}</select></Field>
        <Field label={t('Attendant (optional)')} error={f.errors.attendantName}><input {...f.bind('attendantName')} /></Field>
        <Field label={t('Attendant mobile')} error={f.errors.attendantMobile}><input {...f.bind('attendantMobile')} inputMode="tel" placeholder="03XX XXXXXXX" /></Field>
        <Field label={t('Monthly fee (Rs)')} required error={f.errors.monthlyFee} hint={t('A stop can have its own fare')}><input {...f.bind('monthlyFee')} inputMode="decimal" /></Field>
      </div>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

export function RouteDetailPage() {
  const t = useT();
  const { id } = useParams();
  const { can } = useAuth();
  const toast = useToast();
  const manage = can('transport.manage');
  const r = useAsync<any>(() => api.get(`/transport/routes/${id}`), [id]);
  const settings = useAsync<any>(() => api.get('/transport/settings'), []);
  const [m, setM] = useState<null | { k: 'edit' } | { k: 'stop'; stop?: any } | { k: 'assign'; studentId?: string; name?: string } | { k: 'end'; row: any } | { k: 'alert' }>(null);
  useEffect(() => {   // refresh the live position while a run is open
    if (!r.data?.trip) return;
    const h = setInterval(r.reload, 30_000);
    return () => clearInterval(h);
  }, [r.data?.trip?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (r.loading && !r.data) return <div className="page"><Loading /></div>;
  if (r.error) return <div className="page"><ErrorBox error={r.error} onRetry={r.reload} /></div>;
  const d = r.data;
  const gps = !!settings.data?.gpsEnabled;
  const trip = async (action: 'start' | 'end', direction?: 'pickup' | 'drop') => {
    try { await api.post(`/transport/routes/${d.id}/trip`, { action, direction }); toast(action === 'start' ? t('Run started') : t('Run ended')); r.reload(); } catch (e) { toast(errorText(e), 'bad'); }
  };
  const byStop: Record<string, any[]> = {};
  for (const s of d.roster) (byStop[s.stopId] ??= []).push(s);
  return (
    <div className="page">
      <PageHead title={`${d.code} · ${d.name}`} sub={d.active ? `${d.roster.length} ${t('students')} · ${rs(d.monthlyFee)} ${t('a month')}` : t('Inactive')}
        crumbs={<Link to="/transport">{t('Transport')}</Link>}
        actions={manage && <div className="row">
          <button className="btn" onClick={() => setM({ k: 'alert' })}><Icon name="i-megaphone" size="sm" /> {t('Message guardians')}</button>
          <button className="btn" onClick={() => setM({ k: 'edit' })}><Icon name="i-pen" size="sm" /> {t('Edit')}</button>
          <button className="btn primary" onClick={() => setM({ k: 'assign' })}><Icon name="i-user-plus" size="sm" /> {t('Add student')}</button>
        </div>} />
      <div className="grid g2" style={{ alignItems: 'start' }}>
        <Card title={t('Vehicle and staff')}>
          <dl className="kv">
            <dt>{t('Vehicle')}</dt><dd>{d.vehicleRegNo ? `${d.vehicleRegNo}${d.vehicleModel ? ` · ${d.vehicleModel}` : ''}` : '—'}</dd>
            <dt>{t('Seats')}</dt><dd><Seats riders={d.roster.length} capacity={d.capacity} /></dd>
            <dt>{t('Driver')}</dt><dd>{d.driverName ?? '—'} {d.driverMobile && <>· {tel(d.driverMobile)}</>}</dd>
            <dt>{t('Attendant')}</dt><dd>{d.attendantName ?? '—'} {d.attendantMobile && <>· {tel(d.attendantMobile)}</>}</dd>
          </dl>
        </Card>
        <Card title={t('Live location')}>
          {!gps ? <p className="muted small">{t('Live bus location is off. The School Admin can turn it on in Transport → Settings after the safety and consent review.')}</p>
            : d.trip ? <>
              <p><span className="chip ok">{d.trip.direction === 'pickup' ? t('Morning pickup') : t('Afternoon drop')}</span> <span className="small">{t('since')} {fmtDateTime(d.trip.startedAt)}</span></p>
              {d.trip.last ? <p className="small"><Icon name="i-map-pin" size="sm" /> {t('Last seen')} {fmtDateTime(d.trip.last.recordedAt)}{d.trip.last.speedKmh != null ? ` · ${Math.round(d.trip.last.speedKmh)} km/h` : ''} ·{' '}
                <a href={mapLink(d.trip.last.lat, d.trip.last.lng)} target="_blank" rel="noreferrer">{t('Open map')}</a></p>
                : <p className="muted small">{t('Waiting for the first location from the tracker.')}</p>}
              {manage && <button className="btn sm" onClick={() => trip('end')}>{t('End run')}</button>}
            </> : <>
              <p className="muted small">{t('No run in progress. The tracker or driver app starts a run; you can also start one here.')}</p>
              {manage && d.vehicleId && <div className="row"><button className="btn sm" onClick={() => trip('start', 'pickup')}>{t('Start morning pickup')}</button>
                <button className="btn sm" onClick={() => trip('start', 'drop')}>{t('Start afternoon drop')}</button></div>}
            </>}
        </Card>
      </div>

      <div style={{ marginTop: 14 }}>
        <Card title={`${t('Stops and students')} (${fmtDate(d.date)})`} right={manage && <button className="btn sm" onClick={() => setM({ k: 'stop' })}><Icon name="i-plus" size="sm" /> {t('Add stop')}</button>} pad={false}>
          {!d.stops.length ? <div className="card-b"><p className="muted small">{t('No stops yet. Add the stops in the order of the morning run.')}</p></div> : d.stops.map((s: any) => (
            <div key={s.id} style={{ borderTop: '1px solid var(--line, #e5e7eb)', padding: '10px 16px', opacity: s.active ? 1 : 0.55 }}>
              <div className="row">
                <b>{s.seq}. {s.name}</b>{s.landmark && <span className="muted small">{s.landmark}</span>}
                <span className="small">{t('Pickup')} {s.pickupTime ?? '—'} · {t('Drop')} {s.dropTime ?? '—'} · {rs(s.fee ?? d.monthlyFee)}</span>
                {!s.active && <span className="chip neutral">{t('Inactive')}</span>}
                <span className="right muted small">{s.riders} {t('students')}</span>
                {manage && <button className="btn sm ghost" onClick={() => setM({ k: 'stop', stop: s })}>{t('Edit')}</button>}
              </div>
              {(byStop[s.id] ?? []).length > 0 && <table className="tbl" style={{ marginTop: 6 }}><tbody>{byStop[s.id].map(x => (
                <tr key={x.assignmentId} style={{ cursor: 'default' }}>
                  <td><Link to={`/students/${x.studentId}`}><b>{x.studentName}</b></Link><div className="muted small">{x.grNo}{x.classSection ? ` · ${x.classSection}` : ''}</div></td>
                  <td className="small">{x.direction === 'both' ? t('Both ways') : x.direction === 'pickup' ? t('Pickup only') : t('Drop only')}<div className="muted">{t('since')} {fmtDate(x.fromDate)}{x.toDate ? ` · ${t('until')} ${fmtDate(x.toDate)}` : ''}</div></td>
                  <td className="small">{(x.guardians ?? []).slice(0, 2).map((g: any, i: number) => <div key={i}>{g.name} · {tel(g.mobile)}</div>)}</td>
                  <td style={{ textAlign: 'right' }}>{manage && <div className="row" style={{ justifyContent: 'flex-end', gap: 6 }}>
                    <button className="btn sm" onClick={() => setM({ k: 'assign', studentId: x.studentId, name: x.studentName })}>{t('Change')}</button>
                    <button className="btn sm ghost" onClick={() => setM({ k: 'end', row: x })}>{t('End')}</button></div>}</td>
                </tr>))}</tbody></table>}
            </div>))}
        </Card>
      </div>
      {m?.k === 'edit' && <RouteModal route={d} onClose={() => setM(null)} onSaved={() => { setM(null); r.reload(); }} />}
      {m?.k === 'stop' && <StopModal routeId={d.id} stop={m.stop} onClose={() => setM(null)} onSaved={() => { setM(null); r.reload(); }} />}
      {m?.k === 'assign' && <AssignModal routeId={d.id} studentId={m.studentId} studentName={m.name} onClose={() => setM(null)} onDone={() => { setM(null); r.reload(); }} />}
      {m?.k === 'end' && <EndModal row={m.row} onClose={() => setM(null)} onDone={() => { setM(null); r.reload(); }} />}
      {m?.k === 'alert' && <AlertModal route={d} onClose={() => setM(null)} />}
    </div>
  );
}

function StopModal({ routeId, stop, onClose, onSaved }: { routeId: string; stop?: any; onClose: () => void; onSaved: () => void }) {
  const t = useT();
  const toast = useToast();
  const f = useForm({ name: stop?.name ?? '', seq: stop ? String(stop.seq) : '', landmark: stop?.landmark ?? '', pickupTime: stop?.pickupTime ?? '', dropTime: stop?.dropTime ?? '', fee: stop?.fee != null ? String(stop.fee) : '' });
  const save = (extra: any = {}) => f.submit(async () => {
    if (stop) await api.patch(`/transport/routes/${routeId}/stops/${stop.id}`, { ...f.values, ...extra });
    else await api.post(`/transport/routes/${routeId}/stops`, f.values);
    toast(t('Stop saved')); onSaved();
  });
  return (
    <Modal title={stop ? t('Edit stop') : t('Add stop')} onClose={onClose} footer={<>
      {stop && <button className="btn ghost" style={{ marginInlineEnd: 'auto' }} onClick={() => save({ active: !stop.active })}>{stop.active ? t('Switch off stop') : t('Switch on stop')}</button>}
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy} onClick={() => save()}>{t('Save')}</button></>}>
      <div className="form-grid">
        <Field label={t('Stop name')} required error={f.errors.name} full><input {...f.bind('name')} /></Field>
        <Field label={t('Order on the morning run')} error={f.errors.seq} hint={t('Leave empty to add at the end')}><input {...f.bind('seq')} inputMode="numeric" /></Field>
        <Field label={t('Landmark')} error={f.errors.landmark}><input {...f.bind('landmark')} /></Field>
        <Field label={t('Pickup time')} error={f.errors.pickupTime}><input type="time" {...f.bind('pickupTime')} /></Field>
        <Field label={t('Drop time')} error={f.errors.dropTime}><input type="time" {...f.bind('dropTime')} /></Field>
        <Field label={t('Stop fare (Rs)')} error={f.errors.fee} hint={t('Leave empty to use the route fee')}><input {...f.bind('fee')} inputMode="decimal" /></Field>
      </div>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

/** Put a student on a route, or change their route/stop, from a date (the current assignment ends the day before). */
function AssignModal({ routeId, studentId, studentName, onClose, onDone }: { routeId: string; studentId?: string; studentName?: string; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const toast = useToast();
  const routes = useAsync<any[]>(() => api.get('/transport/routes'), []);
  const [who, setWho] = useState<{ id: string; name: string } | null>(studentId ? { id: studentId, name: studentName ?? '' } : null);
  const [q, setQ] = useState('');
  const [found, setFound] = useState<any[] | null>(null);
  const f = useForm({ routeId, stopId: '', direction: 'both', fromDate: isoToday() });
  const stops = useAsync<any>(() => api.get(`/transport/routes/${f.values.routeId}`), [f.values.routeId]);
  const current = useAsync<any>(() => (who ? api.get(`/transport/students/${who.id}`) : Promise.resolve(null)), [who?.id]);
  useEffect(() => {
    if (q.trim().length < 2) { setFound(null); return; }
    const h = setTimeout(() => api.get(`/students${qs({ q: q.trim(), limit: 10 })}`).then(r => setFound(r.data)).catch(() => setFound([])), 250);
    return () => clearTimeout(h);
  }, [q]);
  return (
    <Modal title={t('Student transport')} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy || !who || !f.values.stopId} onClick={() => f.submit(async () => {
        await api.post('/transport/assignments', { studentId: who!.id, ...f.values });
        toast(t('Transport saved. The family has been told.')); onDone();
      })}>{t('Save')}</button></>}>
      {!who ? <Field label={t('Student')} full>
        <div>
          <input className="input" value={q} onChange={e => setQ(e.target.value)} placeholder={t('Name or GR no.')} autoFocus aria-label={t('Find student')} />
          {found && (found.length ? found.map(s => (
            <button key={s.id} className="setrow" style={{ width: '100%', textAlign: 'start', background: 'none', border: 0, cursor: 'pointer' }} onClick={() => setWho({ id: s.id, name: s.fullName })}>
              <div><b>{s.fullName}</b> <span className="muted small">{s.grNo}{s.classSection ? ` · ${s.classSection}` : ''}</span></div><Icon name="i-chev-r" size="sm" />
            </button>)) : <p className="muted small">{t('No one found.')}</p>)}
        </div></Field> : <>
        <p><b>{who.name}</b>{!studentId && <button className="btn sm ghost" onClick={() => setWho(null)}>{t('Change')}</button>}</p>
        {current.data?.current && <p className="small muted">{t('Now')}: {current.data.current.routeCode} · {current.data.current.stopName} ({t('since')} {fmtDate(current.data.current.fromDate)}). {t('It ends the day before the new start date.')}</p>}
      </>}
      <div className="form-grid">
        <Field label={t('Route')}><select {...f.bind('routeId')} onChange={e => { f.set('routeId', e.target.value); f.set('stopId', ''); }}>
          {routes.data?.filter(r => r.active).map(r => <option key={r.id} value={r.id}>{r.code} · {r.name} ({r.riders}/{r.capacity ?? '—'})</option>)}</select></Field>
        <Field label={t('Stop')} required error={f.errors.stopId}><select {...f.bind('stopId')}><option value="">{t('Choose…')}</option>
          {stops.data?.stops.filter((s: any) => s.active).map((s: any) => <option key={s.id} value={s.id}>{s.seq}. {s.name} · {s.pickupTime ?? ''} · {rs(s.fee ?? stops.data.monthlyFee)}</option>)}</select></Field>
        <Field label={t('Uses the bus')}><select {...f.bind('direction')}><option value="both">{t('Both ways')}</option><option value="pickup">{t('Pickup only')}</option><option value="drop">{t('Drop only')}</option></select></Field>
        <Field label={t('From')} error={f.errors.fromDate}><input type="date" {...f.bind('fromDate')} /></Field>
      </div>
      <p className="muted small">{t('The monthly fare is added to the fee voucher for every month the student uses transport.')}</p>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

function EndModal({ row, onClose, onDone }: { row: any; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [toDate, setToDate] = useState(isoToday());
  const [reason, setReason] = useState('');
  return (
    <Confirm title={`${t('Stop transport')}: ${row.studentName}`} confirmLabel={t('Stop transport')} danger onClose={onClose}
      text={t('The student stays on the route until the last day you choose. Later vouchers will not include transport.')}
      onConfirm={async () => { await api.post(`/transport/assignments/${row.assignmentId}/end`, { toDate, reason }); onDone(); }}>
      <div className="form-grid">
        <Field label={t('Last day on transport')}><input type="date" className="input" value={toDate} min={row.fromDate} onChange={e => setToDate(e.target.value)} /></Field>
        <Field label={t('Reason')} required><input className="input" value={reason} onChange={e => setReason(e.target.value)} placeholder={t('For example: family moved')} /></Field>
      </div>
    </Confirm>
  );
}

function AlertModal({ route, onClose }: { route: any; onClose: () => void }) {
  const t = useT();
  const toast = useToast();
  const f = useForm({ title: '', body: '' });
  const quick = [[t('Running late'), t('The bus is running about 15 minutes late today.')], [t('Vehicle changed'), t('A different vehicle is running this route today.')], [t('No service today'), t('There is no school transport on this route today. Please make other arrangements.')]];
  return (
    <Modal title={`${t('Message guardians')} · ${route.code}`} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy || f.values.title.trim().length < 3 || f.values.body.trim().length < 5} onClick={() => f.submit(async () => {
        const r = await api.post(`/transport/routes/${route.id}/alert`, f.values);
        toast(`${t('Sent to')} ${r.guardians} ${t('guardians')}`); onClose();
      })}><Icon name="i-send" size="sm" /> {t('Send')}</button></>}>
      <p className="muted small">{t('Goes to the guardians of every student on this route today (app and WhatsApp).')}</p>
      <div className="row" style={{ flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>{quick.map(([a, b]) => <button key={a} className="btn sm ghost" onClick={() => f.setValues({ title: a, body: b })}>{a}</button>)}</div>
      <Field label={t('Title')} required error={f.errors.title}><input {...f.bind('title')} maxLength={80} /></Field>
      <Field label={t('Message')} required error={f.errors.body}><textarea className="input" rows={3} value={f.values.body} onChange={e => f.set('body', e.target.value)} maxLength={500} /></Field>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

// =================================================================== vehicles and drivers
function VehiclesTab() {
  const t = useT();
  const { can } = useAuth();
  const toast = useToast();
  const manage = can('transport.manage');
  const list = useAsync<any[]>(() => api.get('/transport/vehicles'), []);
  const settings = useAsync<any>(() => api.get('/transport/settings'), []);
  const [edit, setEdit] = useState<any | null | undefined>(undefined);
  const [key, setKey] = useState<any | null>(null);
  const [revoke, setRevoke] = useState<any | null>(null);
  const warn = settings.data?.expiryWarningDays ?? 30;
  return (
    <>
      {manage && <div className="toolbar"><button className="btn primary right" onClick={() => setEdit(null)}><Icon name="i-plus" size="sm" /> {t('Add vehicle')}</button></div>}
      <div style={{ marginTop: 12 }}>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data!.length ? <Empty text={t('No vehicles yet.')} icon="i-bus" /> :
          <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tbl">
            <thead><tr><th>{t('Vehicle')}</th><th>{t('Seats')}</th><th>{t('Fitness certificate')}</th><th>{t('Insurance')}</th><th>{t('Routes')}</th><th>{t('GPS tracker')}</th>{manage && <th />}</tr></thead>
            <tbody>{list.data!.map(v => (
              <tr key={v.id} style={{ cursor: 'default', opacity: v.active ? 1 : 0.55 }}>
                <td><b>{v.regNo}</b><div className="muted small">{v.makeModel ?? ''}{!v.active ? ` · ${t('Inactive')}` : ''}</div></td>
                <td>{v.capacity}</td><td><Expiry d={v.fitnessExpiry} warn={warn} /></td><td><Expiry d={v.insuranceExpiry} warn={warn} /></td>
                <td>{v.routes ?? '—'}</td>
                <td className="small">{v.hasTracker ? <>{t('Key ending')} <code>{v.trackerKeyHint}</code></> : <span className="muted">{t('None')}</span>}</td>
                {manage && <td style={{ textAlign: 'right' }}><div className="row" style={{ justifyContent: 'flex-end', gap: 6 }}>
                  <button className="btn sm" onClick={() => setEdit(v)}>{t('Edit')}</button>
                  <button className="btn sm ghost" onClick={async () => { try { setKey({ v, ...(await api.post(`/transport/vehicles/${v.id}/tracker-key`, {})) }); list.reload(); } catch (e) { toast(errorText(e), 'bad'); } }}>
                    {v.hasTracker ? t('New tracker key') : t('Tracker key')}</button>
                  {v.hasTracker && <button className="btn sm ghost" onClick={() => setRevoke(v)}>{t('Revoke')}</button>}
                </div></td>}
              </tr>))}</tbody>
          </table></div></div>}
      </div>
      {edit !== undefined && <VehicleModal vehicle={edit} onClose={() => setEdit(undefined)} onSaved={() => { setEdit(undefined); list.reload(); }} />}
      {key && <Modal title={`${t('Tracker key')} · ${key.v.regNo}`} onClose={() => setKey(null)} footer={<button className="btn primary" onClick={() => setKey(null)}>{t('Done')}</button>}>
        <p className="small">{t('Enter this key in the GPS tracker or driver app. It is shown only once; a new key replaces the old one.')}</p>
        <pre className="small" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', userSelect: 'all' }} data-no-translate>{key.key}</pre>
        <p className="small">{t('Endpoint')}: <code data-no-translate>{window.location.origin}{key.endpoint}</code></p>
        <p className="muted small">{t('Header X-Tracker-Key. Body: {"action":"start","direction":"pickup"}, then {"action":"ping","lat":…,"lng":…} every 15–30 seconds, and {"action":"end"} at school or after the last drop.')}</p>
        {!settings.data?.gpsEnabled && <div className="info warn"><Icon name="i-alert" /><span>{t('Live location is still off, so the tracker will be refused until the School Admin turns it on.')}</span></div>}
      </Modal>}
      {revoke && <Confirm title={`${t('Revoke tracker key')} · ${revoke.regNo}`} danger confirmLabel={t('Revoke')} onClose={() => setRevoke(null)}
        text={t('The tracker or driver app using this key stops sending the bus location.')}
        onConfirm={async () => { await api.post(`/transport/vehicles/${revoke.id}/tracker-key`, { revoke: true }); list.reload(); }} />}
    </>
  );
}

function VehicleModal({ vehicle, onClose, onSaved }: { vehicle: any | null; onClose: () => void; onSaved: () => void }) {
  const t = useT();
  const toast = useToast();
  const f = useForm({ regNo: vehicle?.regNo ?? '', makeModel: vehicle?.makeModel ?? '', capacity: vehicle ? String(vehicle.capacity) : '', fitnessExpiry: vehicle?.fitnessExpiry ?? '', insuranceExpiry: vehicle?.insuranceExpiry ?? '', notes: vehicle?.notes ?? '' });
  const save = (extra: any = {}) => f.submit(async () => {
    if (vehicle) await api.patch(`/transport/vehicles/${vehicle.id}`, { ...f.values, ...extra }); else await api.post('/transport/vehicles', f.values);
    toast(t('Vehicle saved')); onSaved();
  });
  return (
    <Modal title={vehicle ? t('Edit vehicle') : t('Add vehicle')} onClose={onClose} footer={<>
      {vehicle && <button className="btn ghost" style={{ marginInlineEnd: 'auto' }} onClick={() => save({ active: !vehicle.active })}>{vehicle.active ? t('Take off the road') : t('Back on the road')}</button>}
      <button className="btn" onClick={onClose}>{t('Cancel')}</button><button className="btn primary" disabled={f.busy} onClick={() => save()}>{t('Save')}</button></>}>
      <div className="form-grid">
        <Field label={t('Registration no.')} required error={f.errors.regNo}><input {...f.bind('regNo')} placeholder="LEB-1234" /></Field>
        <Field label={t('Make and model')} error={f.errors.makeModel}><input {...f.bind('makeModel')} placeholder="Toyota Hiace (2019)" /></Field>
        <Field label={t('Seats for students')} required error={f.errors.capacity}><input {...f.bind('capacity')} inputMode="numeric" /></Field>
        <Field label={t('Fitness certificate valid until')} error={f.errors.fitnessExpiry}><input type="date" {...f.bind('fitnessExpiry')} /></Field>
        <Field label={t('Insurance valid until')} error={f.errors.insuranceExpiry}><input type="date" {...f.bind('insuranceExpiry')} /></Field>
        <Field label={t('Notes')} error={f.errors.notes} full><input {...f.bind('notes')} /></Field>
      </div>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

function DriversTab() {
  const t = useT();
  const { can } = useAuth();
  const manage = can('transport.manage');
  const list = useAsync<any[]>(() => api.get('/transport/drivers'), []);
  const [edit, setEdit] = useState<any | null | undefined>(undefined);
  return (
    <>
      {manage && <div className="toolbar"><button className="btn primary right" onClick={() => setEdit(null)}><Icon name="i-plus" size="sm" /> {t('Add driver')}</button></div>}
      <div style={{ marginTop: 12 }}>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data!.length ? <Empty text={t('No drivers yet.')} icon="i-user" /> :
          <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tbl">
            <thead><tr><th>{t('Driver')}</th><th>{t('Mobile')}</th><th>{t('Licence no.')}</th><th>{t('Licence valid until')}</th><th>{t('Routes')}</th>{manage && <th />}</tr></thead>
            <tbody>{list.data!.map(d => (
              <tr key={d.id} style={{ cursor: 'default', opacity: d.active ? 1 : 0.55 }}>
                <td><b>{d.fullName}</b>{!d.active && <div className="muted small">{t('Inactive')}</div>}</td><td>{tel(d.mobile)}</td><td>{d.licenceNo ?? '—'}</td>
                <td><Expiry d={d.licenceExpiry} /></td><td>{d.routes ?? '—'}</td>
                {manage && <td style={{ textAlign: 'right' }}><button className="btn sm" onClick={() => setEdit(d)}>{t('Edit')}</button></td>}
              </tr>))}</tbody>
          </table></div></div>}
      </div>
      {edit !== undefined && <DriverModal driver={edit} onClose={() => setEdit(undefined)} onSaved={() => { setEdit(undefined); list.reload(); }} />}
    </>
  );
}

function DriverModal({ driver, onClose, onSaved }: { driver: any | null; onClose: () => void; onSaved: () => void }) {
  const t = useT();
  const toast = useToast();
  const f = useForm({ fullName: driver?.fullName ?? '', mobile: driver?.mobile?.replace(/^\+92/, '0') ?? '', licenceNo: driver?.licenceNo ?? '', licenceExpiry: driver?.licenceExpiry ?? '', notes: driver?.notes ?? '' });
  const save = (extra: any = {}) => f.submit(async () => {
    if (driver) await api.patch(`/transport/drivers/${driver.id}`, { ...f.values, ...extra }); else await api.post('/transport/drivers', f.values);
    toast(t('Driver saved')); onSaved();
  });
  return (
    <Modal title={driver ? t('Edit driver') : t('Add driver')} onClose={onClose} footer={<>
      {driver && <button className="btn ghost" style={{ marginInlineEnd: 'auto' }} onClick={() => save({ active: !driver.active })}>{driver.active ? t('Mark inactive') : t('Mark active')}</button>}
      <button className="btn" onClick={onClose}>{t('Cancel')}</button><button className="btn primary" disabled={f.busy} onClick={() => save()}>{t('Save')}</button></>}>
      <div className="form-grid">
        <Field label={t('Full name')} required error={f.errors.fullName}><input {...f.bind('fullName')} /></Field>
        <Field label={t('Mobile')} required error={f.errors.mobile}><input {...f.bind('mobile')} inputMode="tel" placeholder="03XX XXXXXXX" /></Field>
        <Field label={t('Licence no.')} error={f.errors.licenceNo}><input {...f.bind('licenceNo')} /></Field>
        <Field label={t('Licence valid until')} error={f.errors.licenceExpiry}><input type="date" {...f.bind('licenceExpiry')} /></Field>
        <Field label={t('Notes')} error={f.errors.notes} full><input {...f.bind('notes')} /></Field>
      </div>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

// =================================================================== reports
function ReportsTab() {
  const t = useT();
  const [period, setPeriod] = useState(isoToday().slice(0, 7));
  const r = useAsync<any>(() => api.get(`/transport/reports${qs({ period })}`), [period]);
  return (
    <>
      <div className="toolbar"><label className="row small">{t('Month')} <input type="month" className="input" value={period} onChange={e => e.target.value && setPeriod(e.target.value)} /></label></div>
      {r.loading && !r.data ? <Loading /> : r.error ? <ErrorBox error={r.error} onRetry={r.reload} /> : <div className="stack" style={{ marginTop: 12 }}>
        <div className="grid g2" style={{ alignItems: 'start' }}>
          <Card title={t('Seats by route (today)')} pad={false}>
            <table className="tbl"><tbody>{r.data.routes.map((x: any) => (
              <tr key={x.id} style={{ cursor: 'default' }}><td><Link to={`/transport/routes/${x.id}`}><b>{x.code}</b> · {x.name}</Link><div className="muted small">{x.vehicleRegNo ?? '—'}</div></td>
                <td style={{ textAlign: 'right' }}><Seats riders={x.riders} capacity={x.capacity} /></td></tr>))}</tbody></table>
            <div className="card-b small muted">{r.data.changes.started} {t('joined')} · {r.data.changes.ended} {t('left or changed route this month')}</div>
          </Card>
          <Card title={t('Documents expiring')} pad={false}>
            {!r.data.expiring.length ? <div className="card-b"><p className="muted small">{t('Nothing expiring soon.')}</p></div> :
              <table className="tbl"><tbody>{r.data.expiring.map((x: any, i: number) => (
                <tr key={i} style={{ cursor: 'default' }}><td><b>{x.name}</b><div className="muted small">{t(x.document)}</div></td><td style={{ textAlign: 'right' }}><Expiry d={x.expiresOn} /></td></tr>))}</tbody></table>}
          </Card>
        </div>
        <Card title={t('Transport fees on this month’s vouchers')} pad={false}>
          {!r.data.fees.length ? <div className="card-b"><p className="muted small">{t('No vouchers with transport for this month yet.')}</p></div> :
            <div className="tbl-wrap" tabIndex={0}><table className="tbl">
              <thead><tr><th>{t('Route')}</th><th style={{ textAlign: 'right' }}>{t('Vouchers')}</th><th style={{ textAlign: 'right' }}>{t('Billed')}</th><th style={{ textAlign: 'right' }}>{t('Collected')}</th><th style={{ textAlign: 'right' }}>{t('Outstanding')}</th></tr></thead>
              <tbody>{r.data.fees.map((x: any) => (
                <tr key={x.routeId} style={{ cursor: 'default' }}><td><b>{x.code}</b></td><td style={{ textAlign: 'right' }}>{x.vouchers}</td><td style={{ textAlign: 'right' }}>{rs(x.billed)}</td>
                  <td style={{ textAlign: 'right' }}>{rs(x.collected)}</td><td style={{ textAlign: 'right', color: x.billed - x.collected > 0 ? 'var(--danger)' : undefined }}>{rs(x.billed - x.collected)}</td></tr>))}</tbody>
            </table></div>}
        </Card>
      </div>}
    </>
  );
}

// =================================================================== settings
function SettingsTab() {
  const t = useT();
  const toast = useToast();
  const { can } = useAuth();
  const manage = can('transport.manage');
  const admin = can('school.configure');
  const s = useAsync<any>(() => api.get('/transport/settings'), []);
  const f = useForm<Record<string, any>>({});
  const [note, setNote] = useState('');
  const [off, setOff] = useState(false);
  useEffect(() => { if (s.data) f.setValues({ locationRetentionDays: String(s.data.locationRetentionDays), expiryWarningDays: String(s.data.expiryWarningDays), showLocationToGuardians: s.data.showLocationToGuardians }); }, [s.data]); // eslint-disable-line react-hooks/exhaustive-deps
  if (s.loading && !s.data) return <Loading />;
  if (s.error) return <ErrorBox error={s.error} onRetry={s.reload} />;
  const d = s.data;
  return (
    <div className="stack">
      <Card title={t('Live bus location')}>
        {d.gpsEnabled ? <>
          <p><span className="chip ok">{t('On')}</span> {t('Reviewed on')} {fmtDate(d.gpsReviewedOn)}</p>
          <p className="small" style={{ whiteSpace: 'pre-wrap' }}>{d.gpsReviewNote}</p>
          {admin && <button className="btn" onClick={() => setOff(true)}>{t('Turn off live location')}</button>}
        </> : <>
          <p><span className="chip neutral">{t('Off')}</span></p>
          <p className="small">{t('Before turning this on, the school should collect guardian consent, review the GPS provider or driver app, decide who can see the location, and agree how long it is kept. Location is recorded only during school runs.')}</p>
          {admin ? <>
            <Field label={t('Safety and consent review')} required error={f.errors.gpsReviewNote} hint={t('What was checked and agreed, and by whom. Kept with the setting and in the audit log.')}>
              <textarea className="input" rows={3} value={note} onChange={e => setNote(e.target.value)} /></Field>
            <button className="btn primary" disabled={f.busy || note.trim().length < 10} onClick={() => f.submit(async () => {
              await api.put('/transport/settings', { gpsEnabled: true, gpsReviewNote: note }); toast(t('Live location turned on')); s.reload();
            })}>{t('Turn on live location')}</button>
          </> : <p className="muted small">{t('Only the School Admin can turn it on.')}</p>}
        </>}
      </Card>
      <Card title={t('Rules')}>
        <div className="form-grid">
          <Field label={t('Keep location points for (days)')} error={f.errors.locationRetentionDays}><input {...f.bind('locationRetentionDays')} inputMode="numeric" disabled={!manage} /></Field>
          <Field label={t('Warn before documents expire (days)')} error={f.errors.expiryWarningDays}><input {...f.bind('expiryWarningDays')} inputMode="numeric" disabled={!manage} /></Field>
          <Field label={t('Guardians')} full><label className="row"><input type="checkbox" checked={!!f.values.showLocationToGuardians} disabled={!manage} onChange={e => f.set('showLocationToGuardians', e.target.checked)} />
            {t('Show the bus location to guardians of students on the route during a run')}</label></Field>
        </div>
        {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
        {manage && <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
          await api.put('/transport/settings', { locationRetentionDays: f.values.locationRetentionDays, expiryWarningDays: f.values.expiryWarningDays, showLocationToGuardians: !!f.values.showLocationToGuardians });
          toast(t('Transport settings saved')); s.reload();
        })}>{t('Save')}</button>}
      </Card>
      {off && <Confirm title={t('Turn off live location')} confirmLabel={t('Turn off')} onClose={() => setOff(false)}
        text={t('Trackers are refused and families no longer see the bus. Runs in progress end now.')}
        onConfirm={async () => { await api.put('/transport/settings', { gpsEnabled: false }); s.reload(); }} />}
    </div>
  );
}

// =================================================================== families
export function MyTransport() {
  const t = useT();
  const m = useAsync<any[]>(() => api.get('/transport/mine'), []);
  const live = !!m.data?.some(c => c.live?.direction);
  useEffect(() => {
    if (!live) return;
    const h = setInterval(m.reload, 30_000);
    return () => clearInterval(h);
  }, [live]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="page">
      <PageHead title={t('Transport')} sub={t('School van or bus: route, stop, timings and driver')} />
      {m.loading && !m.data ? <Loading /> : m.error ? <ErrorBox error={m.error} onRetry={m.reload} /> : !m.data!.length ? <Empty text={t('No students linked to your account.')} icon="i-bus" /> :
        <div className="stack">{m.data!.map(c => (
          <Card key={c.studentId} title={c.name} right={c.current && <span className="chip ok">{c.current.routeCode}</span>}>
            {!c.current ? <>
              <p className="muted small">{t('Not using school transport.')}</p>
              {c.upcoming && <p className="small">{t('From')} <b>{fmtDate(c.upcoming.fromDate)}</b>: {c.upcoming.routeCode} · {c.upcoming.routeName} · {c.upcoming.stopName}</p>}
            </> : <>
              <dl className="kv">
                <dt>{t('Route')}</dt><dd>{c.current.routeCode} · {c.current.routeName}</dd>
                <dt>{t('Stop')}</dt><dd>{c.current.stopName}{c.current.landmark ? ` (${c.current.landmark})` : ''}</dd>
                <dt>{t('Pickup')}</dt><dd>{c.current.direction === 'drop' ? '—' : c.current.pickupTime ?? '—'}</dd>
                <dt>{t('Drop')}</dt><dd>{c.current.direction === 'pickup' ? '—' : c.current.dropTime ?? '—'}</dd>
                <dt>{t('Vehicle')}</dt><dd>{c.current.vehicleRegNo ?? '—'}{c.current.vehicleModel ? ` · ${c.current.vehicleModel}` : ''}</dd>
                <dt>{t('Driver')}</dt><dd>{c.current.driverName ?? '—'} {c.current.driverMobile && <>· {tel(c.current.driverMobile)}</>}</dd>
                {c.current.attendantName && <><dt>{t('Attendant')}</dt><dd>{c.current.attendantName} {c.current.attendantMobile && <>· {tel(c.current.attendantMobile)}</>}</dd></>}
                <dt>{t('Monthly fare')}</dt><dd>{rs(c.current.fee)}</dd>
              </dl>
              {c.current.toDate && <p className="small">{t('Transport ends after')} <b>{fmtDate(c.current.toDate)}</b>.</p>}
              {c.upcoming && <p className="small">{t('From')} <b>{fmtDate(c.upcoming.fromDate)}</b>: {c.upcoming.routeCode} · {c.upcoming.stopName}</p>}
              {c.gpsEnabled && <div className="info" style={{ marginTop: 8 }}><Icon name="i-map-pin" />
                {c.live?.direction ? <span>
                  <b>{c.live.direction === 'pickup' ? t('The bus is on the morning run.') : t('The bus is on the afternoon run.')}</b>{' '}
                  {c.live.last ? <>{t('Last seen')} {fmtDateTime(c.live.last.recordedAt)} · <a href={mapLink(c.live.last.lat, c.live.last.lng)} target="_blank" rel="noreferrer">{t('See on map')}</a></> : t('Waiting for its location.')}
                </span> : <span>{t('The bus location appears here during school runs.')}</span>}
              </div>}
            </>}
          </Card>))}</div>}
    </div>
  );
}

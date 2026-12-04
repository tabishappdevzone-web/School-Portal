import { useState } from 'react';
import { api } from '../api';
import { useAuth } from '../auth';
import { useI18n } from '../i18n';
import { MobileChangeCard, MyCorrectionsCard } from './Records';
import { Card, ErrorBox, Field, fmtDateTime, Icon, Loading, PageHead, roleLabel, StatusChip, useAsync, useForm, useToast, errorText } from '../ui';

export default function Account() {
  const { me, refreshMe } = useAuth();
  const { lang, setLang } = useI18n();
  const toast = useToast();
  const sessions = useAsync(() => api.get('/me/sessions'), []);
  const consents = useAsync(() => (me!.guardianId ? api.get('/guardians/me/consents') : Promise.resolve([])), [me!.guardianId]);
  const pw = useForm({ currentPassword: '', newPassword: '', repeat: '' });
  const [totp, setTotp] = useState<any>(null);
  const [code, setCode] = useState('');

  return (
    <>
      <PageHead title="My account" sub={`${me!.fullName} · ${me!.roles.map(roleLabel).join(', ')}`} />
      <div className="grid g2">
        <Card title="Profile">
          <dl className="kv"><dt>Name</dt><dd>{me!.fullName}</dd><dt>Email</dt><dd>{me!.email ?? '—'}</dd><dt>Mobile</dt><dd>{me!.mobile ?? '—'}</dd>
            <dt>School</dt><dd>{me!.tenant.name} ({me!.tenant.code})</dd></dl>
          <Field label="Language">
            <select className="input" value={lang} onChange={async e => {
              const l = e.target.value as 'en' | 'ur'; setLang(l);
              await api.patch('/me', { preferredLanguage: l }); refreshMe();
            }}><option value="en">English</option><option value="ur">اردو (Urdu)</option></select></Field>
        </Card>

        <MobileChangeCard />

        <Card title="Password">
          <div className="form-grid">
            <Field label="Current password" error={pw.errors.currentPassword} full><input type="password" {...pw.bind('currentPassword')} autoComplete="current-password" /></Field>
            <Field label="New password" error={pw.errors.newPassword} hint="8+ characters with a letter and a number"><input type="password" {...pw.bind('newPassword')} autoComplete="new-password" /></Field>
            <Field label="Repeat new password" error={pw.errors.repeat}><input type="password" {...pw.bind('repeat')} autoComplete="new-password" /></Field>
          </div>
          {pw.formError && <div className="info warn"><Icon name="i-alert" /><span>{pw.formError}</span></div>}
          <button className="btn primary" disabled={pw.busy} onClick={() => pw.submit(async () => {
            if (pw.values.newPassword !== pw.values.repeat) { pw.setErrors({ repeat: 'Passwords do not match' }); return; }
            await api.put('/me/password', { currentPassword: pw.values.currentPassword, newPassword: pw.values.newPassword });
            pw.setValues({ currentPassword: '', newPassword: '', repeat: '' });
            toast('Password changed. Other devices were signed out.');
          })}>Change password</button>
        </Card>

        <Card title="Two-step verification">
          {me!.mfaEnabled ? <div className="info ok"><Icon name="i-shield" /><span>Authenticator app is set up. You will be asked for its code when you sign in.</span></div> : totp ? <>
            <p>Add this key to Google Authenticator, Microsoft Authenticator or a similar app, then enter the 6-digit code it shows.</p>
            <p><code style={{ fontSize: 15, wordBreak: 'break-all' }}>{totp.secret}</code></p>
            <div className="row"><input className="input" value={code} onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} placeholder="6-digit code" style={{ maxWidth: 160 }} aria-label="Authenticator code" />
              <button className="btn primary" disabled={code.length !== 6} onClick={async () => {
                try { await api.post('/me/mfa/totp/enable', { setupToken: totp.setupToken, code }); toast('Authenticator app enabled'); setTotp(null); refreshMe(); }
                catch (e: any) { toast(e.message, 'bad'); }
              }}>Enable</button></div>
          </> : <>
            <p className="muted">{['school_admin', 'principal', 'accountant', 'super_admin'].some(r => me!.roles.includes(r)) ? 'Your role needs a second step at sign-in. You receive an SMS code now; an authenticator app works without mobile signal.' : 'Optional for your role.'}</p>
            <button className="btn" onClick={async () => setTotp(await api.post('/me/mfa/totp/setup'))}>Set up authenticator app</button>
          </>}
        </Card>

        <Card title="Signed-in devices" pad={false}>
          {sessions.loading ? <Loading /> : <table className="tbl"><tbody>{sessions.data.map((s: any) => (
            <tr key={s.id}><td><b className="small">{s.deviceLabel?.slice(0, 60)}</b><div className="muted small">{s.ip ?? ''} · since {fmtDateTime(s.createdAt)}</div></td>
              <td>{s.current ? <span className="chip ok">this device</span> : <button className="btn sm" onClick={async () => { await api.del(`/me/sessions/${s.id}`); toast('Device signed out'); sessions.reload(); }}>Sign out</button>}</td></tr>))}</tbody></table>}
        </Card>

        {me!.guardianId && <Card title="Messages from the school">
          <p className="muted small">Choose how the school may contact you. Urgent safety messages may still be sent by SMS.</p>
          {consents.loading ? <Loading /> : ['whatsapp', 'sms'].map(ch => {
            const c = consents.data.find((x: any) => x.channel === ch);
            const on = c?.status === 'opted_in';
            return <div key={ch} className="setrow"><div><b>{ch === 'whatsapp' ? 'WhatsApp' : 'SMS'}</b><div className="muted small">{c ? <><StatusChip status={c.status} /> since {fmtDateTime(c.recordedAt)}</> : 'Not set'}</div></div>
              <button className="btn sm" onClick={async () => { await api.put('/guardians/me/consents', { channel: ch, status: on ? 'opted_out' : 'opted_in', consentTextVersion: 'consent-v1-2026-12' }); consents.reload(); }}>{on ? 'Opt out' : 'Opt in'}</button></div>;
          })}
        </Card>}

        {(me!.guardianId || me!.studentId) && <MyCorrectionsCard />}

        <NotificationPrefs />
      </div>
    </>
  );
}

/** FR-AUTO-05: mute categories marked Mutable in SRS 6.7; push devices registered by the mobile app. */
function NotificationPrefs() {
  const toast = useToast();
  const prefs = useAsync<any>(() => api.get('/me/notification-preferences'), []);
  const devices = useAsync<any[]>(() => api.get('/devices/push'), []);
  const toggle = async (code: string) => {
    const muted = prefs.data.events.filter((e: any) => (e.code === code ? !e.muted : e.muted)).map((e: any) => e.code);
    try { prefs.setData(await api.put('/me/notification-preferences', { muted })); toast('Preferences saved'); } catch (e) { toast(errorText(e), 'bad'); }
  };
  return (
    <Card title="Notifications">
      {prefs.loading ? <Loading /> : prefs.error ? <ErrorBox error={prefs.error} /> : <>
        <p className="muted small">{prefs.data.note} Muted items still appear in your notification history.</p>
        {prefs.data.events.map((e: any) => <div key={e.code} className="setrow"><div><b>{e.label}</b><div className="muted small">{e.group}</div></div>
          <label className="switch"><input type="checkbox" checked={!e.muted} onChange={() => toggle(e.code)} aria-label={`${e.label} notifications`} /><span /></label></div>)}
      </>}
      <h4 style={{ margin: '14px 0 6px' }}>Phones with the school app</h4>
      {devices.loading ? <Loading /> : !devices.data?.length ? <p className="muted small">No phone registered yet. Install the school app and sign in to get push notifications.</p>
        : devices.data.map(d => <div key={d.id} className="row small" style={{ marginBottom: 4 }}><b>{d.deviceLabel ?? d.platform}</b><span className="muted">{d.platform} · app {d.appVersion ?? '—'} · last seen {fmtDateTime(d.lastSeenAt)}</span>
          {d.disabledAt ? <span className="chip neutral">{d.disabledReason ?? 'off'}</span> : <span className="chip ok">active</span>}</div>)}
    </Card>
  );
}

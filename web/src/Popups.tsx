import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, openFile } from './api';
import { fmtDateTime, Icon } from './ui';

/**
 * Urgent / important announcements (FR-POP-02/03/06): one at a time, urgent first.
 * Urgent needs "I have read this"; important closes with one tap. Checked on load and every minute.
 */
export function AnnouncementPopups() {
  const [queue, setQueue] = useState<any[]>([]);
  const [busy, setBusy] = useState(false);
  const load = () => api.get('/announcements/active').then(setQueue).catch(() => {});
  useEffect(() => { load(); const h = setInterval(load, 60_000); return () => clearInterval(h); }, []);
  const a = queue[0];
  if (!a) return null;
  const close = async () => {
    setBusy(true);
    try { await api.post(`/announcements/${a.id}/ack`); setQueue(q => q.slice(1)); } finally { setBusy(false); }
  };
  return (
    <div className="overlay open" style={{ zIndex: 200 }}>
      <div className="modal popup-urgent" role="alertdialog" aria-modal="true" aria-labelledby="pop-title">
        <div className="modal-h">
          <h3 id="pop-title"><Icon name="i-megaphone" /> {a.title}</h3>
          {a.priority === 'important' && <button className="icon-btn" onClick={close} aria-label="Close"><Icon name="i-x" /></button>}
        </div>
        <div className="modal-b">
          <span className={`chip ${a.priority === 'urgent' ? 'bad' : 'warn'}`}>{a.priority === 'urgent' ? 'Urgent' : 'Important'}</span>
          <p style={{ whiteSpace: 'pre-wrap', fontSize: 15 }}>{a.message}</p>
          {a.linkUrl && <p><a href={a.linkUrl} target="_blank" rel="noreferrer noopener">{a.linkUrl}</a></p>}
          {a.attachmentId && <button className="btn sm" onClick={() => openFile(a.attachmentId)}><Icon name="i-paperclip" size="sm" /> Attachment</button>}
          <p className="muted small">Until {fmtDateTime(a.endsAt)}{queue.length > 1 ? ` · ${queue.length - 1} more` : ''}</p>
        </div>
        <div className="modal-f">
          <button className="btn primary" disabled={busy} onClick={close}>{a.priority === 'urgent' ? 'I have read this' : 'Close'}</button>
        </div>
      </div>
    </div>
  );
}

export function NotificationBell() {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<{ data: any[]; unread: number }>({ data: [], unread: 0 });
  const nav = useNavigate();
  const box = useRef<HTMLDivElement>(null);
  const load = () => api.get('/notifications?limit=15').then(setData).catch(() => {});
  useEffect(() => { load(); const h = setInterval(load, 60_000); return () => clearInterval(h); }, []);
  useEffect(() => {
    const h = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);
  return (
    <div className="rowmenu" style={{ position: 'relative' }} ref={box}>
      <button className="icon-btn" onClick={() => { setOpen(o => !o); if (!open) load(); }} aria-label={`Notifications, ${data.unread} unread`}>
        <Icon name="i-bell" />{data.unread > 0 && <span className="dot" />}
      </button>
      <div className={`menu ${open ? 'open' : ''}`} style={{ minWidth: 340, maxHeight: 440, overflow: 'auto' }}>
        <div className="row" style={{ padding: '6px 10px' }}><b>Notifications</b>
          {data.unread > 0 && <button className="btn sm ghost right" onClick={async () => { await api.post('/notifications/read', {}); load(); }}>Mark all read</button>}</div>
        <hr />
        {data.data.length === 0 && <div className="muted small" style={{ padding: 10 }}>Nothing yet.</div>}
        {data.data.map(n => (
          <button key={n.id} className="mi" style={{ alignItems: 'flex-start', fontWeight: n.readAt ? 400 : 600 }} onClick={async () => {
            setOpen(false);
            if (!n.readAt) await api.post('/notifications/read', { id: n.id }).catch(() => {});
            if (n.link) nav(n.link);
            load();
          }}>
            <span style={{ display: 'grid', gap: 2 }}><span>{n.title}</span><span className="muted small" style={{ fontWeight: 400 }}>{n.body}</span>
              <span className="muted small" style={{ fontWeight: 400 }}>{fmtDateTime(n.createdAt)}</span></span>
          </button>
        ))}
        <hr /><button className="mi" onClick={() => { setOpen(false); nav('/notifications'); }}>View all</button>
      </div>
    </div>
  );
}

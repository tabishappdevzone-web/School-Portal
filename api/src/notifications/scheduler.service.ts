import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Db, Q } from '../db/db.service';
import { config } from '../config';
import { isWorkingDay } from '../common/academic-scope';
import { localParts, NotificationsService } from './notifications.service';
import { consecutiveAbsences, sendAbsenceAlerts, unmarkedSections } from '../attendance/attendance.service';
import { publishEntry } from '../diary/diary.service';
import { publishNotice } from '../communication/notices.service';
import { FeesService } from '../fees/fees.service';
import { LecturesService } from '../lectures/lectures.service';
import { ProgressService } from '../progress/progress.service';
import { OpsService } from '../ops/ops.service';
import { RetentionService } from '../retention/retention.service';
import { LibraryService } from '../library/library.service';
import { TransportService } from '../transport/transport.service';
import { QuizzesService } from '../quizzes/quizzes.service';
import { PtmService } from '../ptm/ptm.service';
import { InventoryService } from '../inventory/inventory.service';
import { metrics } from '../common/ops';

const TICK_MS = 30_000;

/**
 * In-process scheduler for the automatic jobs in SRS 6.7. Daily jobs are guarded
 * by a unique row in job_run (tenant, job, date) so they run once even when
 * several API instances are up. Set SCHEDULER=off to disable on an instance.
 */
@Injectable()
export class SchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Scheduler');
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly db: Db, private readonly notifications: NotificationsService, private readonly fees: FeesService,
    private readonly lectures: LecturesService, private readonly progress: ProgressService,
    private readonly ops: OpsService, private readonly retention: RetentionService, private readonly library: LibraryService,
    private readonly transport: TransportService,
    private readonly quizzes: QuizzesService, private readonly ptm: PtmService, private readonly inventory: InventoryService) {}

  onModuleInit() {
    if (process.env.SCHEDULER === 'off' || config.appRole === 'api') return;
    this.timer = setInterval(() => this.tick().catch(e => this.log.error(e?.message ?? e)), TICK_MS);
    setTimeout(() => this.tick().catch(() => {}), 3000);
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  /** Claims a daily job; returns false if it already ran today for this tenant. */
  private async claim(q: Q, tenantId: string, job: string, key: string) {
    return (await q.exec(`INSERT INTO job_run (tenant_id, job, run_key) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [tenantId, job, key])) > 0;
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const tenants = await this.db.tx(null, q => q.many<{ id: string; timezone: string }>(`SELECT id, timezone FROM tenant WHERE status = 'active' AND code <> 'platform'`));
      let errors = 0;
      for (const t of tenants) {
        try { await this.runTenant(t.id, t.timezone); } catch (e: any) { errors++; metrics.inc('scheduler_errors_total'); this.log.error(`tenant ${t.id}: ${e?.message ?? e}`); }
      }
      metrics.inc('scheduler_ticks_total');
      // Heartbeat for readiness/monitoring, then operational alerts (SRS 12.3)
      await this.ops.heartbeat({ tenants: tenants.length, errors, at: new Date().toISOString() }).catch(() => {});
      await this.ops.checkAlerts().catch(e => this.log.error(`alerts: ${e?.message ?? e}`));
    } finally { this.running = false; }
  }

  async runTenant(tenantId: string, tz: string, force?: { job: string; date?: string }) {
    const lp = localParts(tz);
    const date = force?.date ?? lp.date;
    const due = (job: string, hour: number) => (force ? force.job === job : lp.hour >= hour);
    const summary: Record<string, unknown> = {};
    let retentionDue = false;

    await this.db.tx(tenantId, async q => {
      // Scheduled diary entries, notices and popups
      for (const e of await q.many<{ id: string }>(`SELECT id FROM diary_entry WHERE status = 'scheduled' AND publish_at <= now() LIMIT 100`)) {
        await publishEntry(q, this.notifications, tenantId, e.id);
      }
      for (const n of await q.many<{ id: string }>(`SELECT id FROM notice WHERE status = 'scheduled' AND publish_at <= now() LIMIT 50`)) {
        await publishNotice(q, this.notifications, tenantId, n.id);
      }
      const started = await q.many<{ id: string; title: string; message: string }>(
        `UPDATE announcement SET status = 'active' WHERE status = 'scheduled' AND starts_at <= now() RETURNING id, title, message`);
      for (const an of started) {
        const users = (await q.many<{ user_id: string }>(`SELECT user_id FROM announcement_recipient WHERE announcement_id = $1`, [an.id])).map(r => r.user_id);
        await this.notifications.notify(q, tenantId, { event: 'URGENT_ANNOUNCEMENT', dedupeKey: `ann:${an.id}`, toUsers: users, title: an.title, body: an.message.slice(0, 300), priority: 'urgent', link: '/notices' });
      }
      await q.exec(`UPDATE announcement SET status = 'expired' WHERE status IN ('active','scheduled') AND ends_at <= now()`);
      // Quizzes: submit attempts whose time ran out, send released results
      const qz = await this.quizzes.tick(q, tenantId);
      if (qz.submitted || qz.results) summary.quizzes = qz;
      // PTM days: booking-closing and meeting reminders, finished days closed
      const pt = await this.ptm.tick(q, tenantId, tz);
      if (pt.reminded || pt.completed) summary.ptm = pt;

      const working = await isWorkingDay(q, tenantId, date) && !(await q.one(`SELECT 1 FROM holiday WHERE $1::date BETWEEN starts_on AND ends_on AND campus_id IS NULL`, [date]));

      // 10:00 — absence messages, unmarked reminders, consecutive absences (FR-ATT-04/07/08)
      if (working && due('absence_alerts', 10) && (force || await this.claim(q, tenantId, 'absence_alerts', date))) {
        summary.absenceAlerts = await sendAbsenceAlerts(q, this.notifications, tenantId, date);
        const unmarked = await unmarkedSections(q, tenantId, date, null);
        for (const s of unmarked.filter(x => x.classTeacherUserId)) {
          await this.notifications.notify(q, tenantId, { event: 'ATTENDANCE_UNMARKED', dedupeKey: `unmarked:${s.sectionId}:${date}`, toUsers: [s.classTeacherUserId],
            title: `Attendance not submitted: ${s.sectionLabel}`, body: `Please mark today's attendance for ${s.sectionLabel}.`, link: `/attendance?section=${s.sectionId}` });
        }
        summary.unmarkedSections = unmarked.length;
        const streaks = await consecutiveAbsences(q, date, 3);
        if (streaks.length) {
          const principals = (await q.many<{ user_id: string }>(
            `SELECT DISTINCT ur.user_id FROM user_role ur JOIN role r ON r.id = ur.role_id WHERE r.code = 'principal' AND (ur.valid_to IS NULL OR ur.valid_to >= current_date)`)).map(r => r.user_id);
          for (const s of streaks) {
            const ct = s.class_teacher_id ? (await q.one(`SELECT user_id FROM staff WHERE id = $1`, [s.class_teacher_id]))?.user_id : null;
            await this.notifications.notify(q, tenantId, { event: 'CONSECUTIVE_ABSENCE', dedupeKey: `streak:${s.id}:${date}`, toUsers: [...principals, ...(ct ? [ct] : [])],
              title: `${s.full_name} absent 3 days in a row`, body: `${s.full_name} (${s.label}) has been absent for 3 consecutive school days.`, link: `/students/${s.id}` });
          }
        }
        summary.consecutiveAbsences = streaks.length;
        if (force) await q.exec(`INSERT INTO job_run (tenant_id, job, run_key, summary) VALUES ($1,'absence_alerts',$2,$3) ON CONFLICT (tenant_id, job, run_key) DO UPDATE SET summary = EXCLUDED.summary`,
          [tenantId, date, JSON.stringify(summary)]);
      }

      // 15:00 — diary completeness check (FR-DRY-05)
      if (working && due('diary_check', 15) && (force || await this.claim(q, tenantId, 'diary_check', date))) {
        const missing = await q.many<{ user_id: string; n: number }>(
          `SELECT st.user_id, count(*)::int AS n FROM teacher_assignment ta JOIN section sec ON sec.id = ta.section_id
             JOIN academic_session se ON se.id = sec.session_id AND se.is_active JOIN staff st ON st.id = ta.staff_id
            WHERE (ta.valid_to IS NULL OR ta.valid_to >= $1) AND st.user_id IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM diary_entry de WHERE de.section_id = ta.section_id AND de.subject_id = ta.subject_id AND de.entry_date = $1 AND de.status = 'published')
            GROUP BY st.user_id`, [date]);
        for (const m of missing) {
          await this.notifications.notify(q, tenantId, { event: 'DIARY_MISSING', dedupeKey: `diarycheck:${date}`, toUsers: [m.user_id],
            title: 'Daily diary incomplete', body: `${m.n} of your subject/section(s) have no diary entry for today.`, link: '/diary' });
        }
        summary.diaryMissing = missing.length;
      }

      // Fees: late fines once a day; reminders 09:00–20:00; overdue dispute tickets escalate (FR-FEE-04/09, FR-HOLD-08)
      if ((force ? force.job === 'fees_daily' : true) && (force || await this.claim(q, tenantId, 'fees_fines', date))) {
        summary.fines = await this.fees.applyFines(q, tenantId, date);
      }
      if ((force ? force.job === 'fees_daily' : lp.hour >= 9 && lp.hour < 20) && (force || await this.claim(q, tenantId, 'fee_reminders', date))) {
        summary.feeReminders = await this.fees.sendReminders(q, tenantId, date);
        summary.disputesEscalated = await this.fees.escalateDisputes(q, tenantId);
      }

      // Online lectures: 10-minute reminders, not-held marking, auto-end, recording expiry (FR-OLL-01/05/07)
      if (!force || force.job === 'lectures') summary.lectures = await this.lectures.tick(q, tenantId);
      // Pending online payments re-checked with the provider; expired after 24 h (payment hardening)
      if (!force || force.job === 'payments_verify') summary.payments = await this.fees.verifyPending(q, tenantId);
      // Progress report deadline reminders, 3 days and 1 day before (FR-PRG-07)
      if ((force ? force.job === 'progress_reminders' : lp.hour >= 8) && (force || await this.claim(q, tenantId, 'progress_reminders', date))) {
        summary.progressReminders = await this.progress.remind(q, tenantId, date);
      }

      // Library overdue reminders, once a day from 08:00 (SRS 6.7, FR-LIB-02)
      if ((force ? force.job === 'library_overdue' : lp.hour >= 8) && (force || await this.claim(q, tenantId, 'library_overdue', date))) {
        summary.libraryOverdue = await this.library.sendOverdueReminders(q, tenantId, date);
      }
      // Transport: document expiry warnings, forgotten trips closed, old bus locations deleted (FR-TRN-03), from 07:00
      if ((force ? force.job === 'transport_daily' : lp.hour >= 7) && (force || await this.claim(q, tenantId, 'transport_daily', date))) {
        summary.transport = await this.transport.daily(q, tenantId, date);
      }

      // Inventory: one low-stock alert a day to the store, from 08:00
      if ((force ? force.job === 'inventory_low' : lp.hour >= 8) && (force || await this.claim(q, tenantId, 'inventory_low', date))) {
        summary.inventoryLow = await this.inventory.lowStockDaily(q, tenantId, date);
      }

      // Retention schedule (SRS 8.5): monthly, at night (02:00 or later), once per school per month
      if (force ? force.job === 'retention' : lp.hour >= 2 && lp.hour < 6) {
        const month = date.slice(0, 7);
        if (force || await this.claim(q, tenantId, 'retention', month)) retentionDue = true;
      }

      // Meeting and appointment reminders 24 h and 1 h before (FR-MTG-04, FR-APT-05)
      for (const [label, minutes] of [['24h', 24 * 60], ['1h', 60]] as const) {
        const meetings = await q.many(
          `SELECT m.id, m.title, m.starts_at, m.venue, m.organiser_id, array_agg(mi.guardian_id) AS guardians FROM meeting_invitation m
             JOIN meeting_invitee mi ON mi.meeting_id = m.id AND mi.response <> 'cannot'
            WHERE m.status IN ('scheduled','changed') AND m.starts_at > now() AND m.starts_at <= now() + ($1 || ' minutes')::interval
            GROUP BY m.id`, [String(minutes)]);
        for (const m of meetings) {
          await this.notifications.notify(q, tenantId, { event: 'MEETING_REMINDER', dedupeKey: `meeting:${m.id}:${label}:${m.starts_at.toISOString?.() ?? m.starts_at}`,
            toGuardians: m.guardians, toUsers: [m.organiser_id], title: `Reminder: ${m.title}`,
            body: `Starts ${new Date(m.starts_at).toLocaleString('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', day: '2-digit', month: 'short' })} · ${m.venue ?? ''}`, link: '/meetings' });
        }
        const appts = await q.many(
          `SELECT r.id, r.guardian_id, sl.host_user_id, lower(sl.during) AS starts FROM appointment_request r JOIN appointment_slot sl ON sl.id = r.slot_id
            WHERE r.status = 'approved' AND lower(sl.during) > now() AND lower(sl.during) <= now() + ($1 || ' minutes')::interval`, [String(minutes)]);
        for (const r of appts) {
          await this.notifications.notify(q, tenantId, { event: 'APPOINTMENT_REMINDER', dedupeKey: `appt:${r.id}:${label}`, toGuardians: [r.guardian_id], toUsers: [r.host_user_id],
            title: 'Appointment reminder', body: new Date(r.starts).toLocaleString('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', day: '2-digit', month: 'short' }), link: '/appointments' });
        }
      }
    });

    if (retentionDue) summary.retention = (await this.retention.run(tenantId, false, null)).results.filter((r: any) => r.processed || r.error);
    summary.dispatched = await this.notifications.dispatch(tenantId);
    return summary;
  }
}

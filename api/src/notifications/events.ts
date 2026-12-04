import type { Channel } from '../messaging/providers';

/**
 * SRS 6.7 notification event catalogue: default channels per event, whether a
 * guardian may mute it (FR-AUTO-05) and whether it is critical (SMS once if
 * WhatsApp fails or is not delivered within 15 minutes — FR-WA-06).
 * "push" covers the in-app notification and the mobile push; WhatsApp falls
 * back to SMS when the guardian has not opted in (FR-AUTO-02).
 * Schools can change channels per event (FR-AUTO-06) in event_channel_setting.
 */
export interface EventPolicy { label: string; channels: Channel[]; mutable?: boolean; critical?: boolean; group: string }

export const EVENTS: Record<string, EventPolicy> = {
  ADMISSION_RECEIVED:      { label: 'Admission received', channels: ['whatsapp', 'sms', 'email'], critical: true, group: 'Admissions' },
  ADMISSION_STATUS:        { label: 'Admission status change', channels: ['whatsapp', 'sms'], group: 'Admissions' },
  INVITATION:              { label: 'Account created / invitation', channels: ['whatsapp', 'sms'], group: 'Admissions' },
  ATTENDANCE_ABSENT:       { label: 'Absent alert', channels: ['whatsapp', 'push'], critical: true, group: 'Attendance' },
  CONSECUTIVE_ABSENCE:     { label: 'Consecutive absence', channels: ['push', 'email'], group: 'Attendance' },
  ATTENDANCE_UNMARKED:     { label: 'Unmarked attendance', channels: ['push'], group: 'Attendance' },
  HOMEWORK_POSTED:         { label: 'Homework posted', channels: ['push'], mutable: true, group: 'Learning' },
  DIARY_PUBLISHED:         { label: 'Daily diary published', channels: ['push'], mutable: true, group: 'Learning' },
  FEE_VOUCHER_ISSUED:      { label: 'Fee voucher issued', channels: ['push', 'whatsapp'], group: 'Fees' },
  FEE_REMINDER:            { label: 'Fee reminder', channels: ['whatsapp', 'sms', 'push'], group: 'Fees' },
  PAYMENT_RECEIPT:         { label: 'Payment receipt', channels: ['whatsapp', 'email', 'push'], critical: true, group: 'Fees' },
  RESULT_PUBLISHED:        { label: 'Result published', channels: ['whatsapp', 'push', 'email'], group: 'Results' },
  RESULT_CORRECTED:        { label: 'Result corrected', channels: ['whatsapp', 'push'], group: 'Results' },
  RESULT_ON_HOLD:          { label: 'Result on hold', channels: ['whatsapp', 'sms', 'push'], critical: true, group: 'Results' },
  PAYMENT_DISPUTE:         { label: 'Payment-dispute ticket', channels: ['whatsapp', 'sms', 'push'], group: 'Fees' },
  HOLIDAY_NOTICE:          { label: 'Holiday / closure', channels: ['push', 'whatsapp'], group: 'School' },
  EVENT_REMINDER:          { label: 'Event, PTM or exam reminder', channels: ['push'], mutable: true, group: 'School' },
  LEAVE_DECISION:          { label: 'Leave decision', channels: ['push', 'whatsapp'], group: 'Attendance' },
  LEAVE_SUBMITTED:         { label: 'Leave application received', channels: ['push'], group: 'Attendance' },
  NEW_MESSAGE:             { label: 'New chat message', channels: ['push'], mutable: true, group: 'Messages' },
  COMPLAINT_OPENED:        { label: 'Complaint received', channels: ['push'], group: 'Messages' },
  COMPLAINT_UPDATED:       { label: 'Complaint updated', channels: ['push'], group: 'Messages' },
  DIARY_MISSING:           { label: 'Diary incomplete', channels: ['push'], group: 'Staff' },
  PLANNER_REVIEWED:        { label: 'Planner reviewed', channels: ['push'], group: 'Staff' },
  PLANNER_OVERDUE:         { label: 'Planner overdue', channels: ['push'], group: 'Staff' },
  SUBSTITUTION_ASSIGNED:   { label: 'Substitution assigned', channels: ['push', 'whatsapp'], group: 'Staff' },
  SUBSTITUTION_CANCELLED:  { label: 'Substitution cancelled', channels: ['push'], group: 'Staff' },
  TIMETABLE_CHANGED:       { label: 'Timetable changed', channels: ['push'], group: 'Staff' },
  MARKS_ENTRY_OPEN:        { label: 'Marks entry open', channels: ['push'], group: 'Staff' },
  MARKS_RETURNED:          { label: 'Marks returned', channels: ['push'], group: 'Staff' },
  LECTURE_SCHEDULED:       { label: 'Online lecture scheduled', channels: ['push'], mutable: true, group: 'Learning' },
  LECTURE_STARTING:        { label: 'Online lecture starting', channels: ['push'], mutable: true, group: 'Learning' },
  PROGRESS_REPORT_PUBLISHED: { label: 'Progress report published', channels: ['push', 'whatsapp'], group: 'Results' },
  PROGRESS_REPORT_RETURNED:  { label: 'Progress report returned', channels: ['push'], group: 'Staff' },
  PROGRESS_REPORT_DUE:       { label: 'Progress report deadline', channels: ['push'], group: 'Staff' },
  MEETING_INVITATION:      { label: 'Meeting invitation', channels: ['push', 'whatsapp'], group: 'Meetings' },
  MEETING_CHANGED:         { label: 'Meeting changed', channels: ['push', 'whatsapp'], group: 'Meetings' },
  MEETING_RESPONSE:        { label: 'Meeting response', channels: ['push'], group: 'Meetings' },
  MEETING_REMINDER:        { label: 'Meeting reminder', channels: ['push'], group: 'Meetings' },
  APPOINTMENT_REQUEST:     { label: 'Appointment request', channels: ['push'], group: 'Meetings' },
  APPOINTMENT_DECISION:    { label: 'Appointment decision', channels: ['push', 'whatsapp'], group: 'Meetings' },
  APPOINTMENT_REMINDER:    { label: 'Appointment reminder', channels: ['push'], group: 'Meetings' },
  PTM_PUBLISHED:           { label: 'Parent-teacher meeting day', channels: ['push', 'whatsapp'], group: 'Meetings' },
  PTM_BOOKING_REMINDER:    { label: 'PTM times not booked yet', channels: ['push'], group: 'Meetings' },
  PTM_BOOKING_CHANGED:     { label: 'PTM booking made or cancelled by the school', channels: ['push', 'whatsapp'], group: 'Meetings' },
  PTM_REMINDER:            { label: 'PTM reminder', channels: ['push'], group: 'Meetings' },
  PTM_RUNNING_LATE:        { label: 'Teacher running late at PTM', channels: ['push'], group: 'Meetings' },
  PTM_NOTES_SHARED:        { label: 'PTM notes shared', channels: ['push'], group: 'Meetings' },
  PTM_CANCELLED:           { label: 'PTM day cancelled', channels: ['push', 'whatsapp'], group: 'Meetings' },
  PAYROLL_TO_APPROVE:      { label: 'Payroll to approve', channels: ['push'], group: 'Staff' },
  PAYROLL_DECISION:        { label: 'Payroll approved or reopened', channels: ['push'], group: 'Staff' },
  PAYSLIP_READY:           { label: 'Payslip ready', channels: ['push'], group: 'Staff' },
  REQUISITION_SUBMITTED:   { label: 'Store request to approve or issue', channels: ['push'], group: 'Staff' },
  REQUISITION_DECISION:    { label: 'Store request approved, rejected or cancelled', channels: ['push'], group: 'Staff' },
  REQUISITION_ISSUED:      { label: 'Store items ready', channels: ['push'], group: 'Staff' },
  INVENTORY_LOW_STOCK:     { label: 'Store items low in stock', channels: ['push'], group: 'Staff' },
  CORRECTION_SUBMITTED:    { label: 'Profile correction requested', channels: ['push'], group: 'Students' },
  CORRECTION_DECISION:     { label: 'Profile correction decision', channels: ['push'], group: 'Students' },
  QUIZ_PUBLISHED:          { label: 'Quiz published', channels: ['push'], mutable: true, group: 'Learning' },
  QUIZ_RESULT:             { label: 'Quiz result', channels: ['push'], mutable: true, group: 'Learning' },
  GALLERY_PUBLISHED:       { label: 'New photo album', channels: ['push'], mutable: true, group: 'School' },
  GALLERY_SUBMITTED:       { label: 'Photo album to approve', channels: ['push'], group: 'School' },
  GALLERY_REVIEWED:        { label: 'Photo album or report decision', channels: ['push'], group: 'School' },
  GALLERY_PHOTO_REPORTED:  { label: 'Photo reported', channels: ['push'], group: 'School' },
  LIBRARY_OVERDUE:         { label: 'Library overdue', channels: ['push'], group: 'Learning' },
  TRANSPORT_ASSIGNED:      { label: 'Transport route assigned', channels: ['push', 'whatsapp'], group: 'Transport' },
  TRANSPORT_ALERT:         { label: 'Transport alert (bus late, route change)', channels: ['push', 'whatsapp'], group: 'Transport' },
  TRANSPORT_DOC_EXPIRY:    { label: 'Vehicle or driver document expiring', channels: ['push'], group: 'Transport' },
  URGENT_ANNOUNCEMENT:     { label: 'Urgent announcement', channels: ['push'], group: 'School' },
  MESSAGING_ALERT:         { label: 'Messaging alert (admin)', channels: ['push'], group: 'Admin' },
  OPS_ALERT:               { label: 'System alert (admin)', channels: ['push', 'email'], group: 'Admin' },
};

export const policyOf = (event: string): EventPolicy =>
  EVENTS[event] ?? (event.startsWith('ADMISSION_') ? EVENTS.ADMISSION_STATUS : { label: event, channels: ['push', 'whatsapp'], group: 'Other' });

export const MUTABLE_EVENTS = Object.entries(EVENTS).filter(([, p]) => p.mutable).map(([k]) => k);
/** Events that are never held for quiet hours (FR-AUTO-03). */
export const QUIET_EXEMPT = new Set(['ADMISSION_RECEIVED', 'PAYMENT_RECEIPT', 'OTP']);

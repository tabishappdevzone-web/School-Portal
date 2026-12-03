# Accessibility report — WCAG 2.1 AA (NFR-ACC-01), 2026-12-03

**Method:** axe-core 4 (rules tagged wcag2a, wcag2aa, wcag21a, wcag21aa) run in the browser on the
live web portal with real data, for each role, in dark theme, plus Urdu (RTL) mode. Automated checks
find roughly a third of WCAG issues; a manual keyboard and screen-reader pass (NVDA + Chrome, TalkBack
on Android) is part of UAT.

| Area | Pages checked | Violations found | After fixes |
|---|---|---|---|
| Sign-in | 1 | 0 | 0 |
| Parent | 12 (dashboard, fees, results, progress, lectures, diary, attendance, timetable, notices, messages, account, appointments, leave) | 4 types | 0 |
| Teacher | 9 (dashboard, attendance, diary, planners, marks, lectures, progress, messages, timetable) | 1 type | 0 |
| School admin | 16 (dashboard, students, admissions, staff, users, setup, fee vouchers, fee setup, exams, integrations, security, retention, audit, timetable editor, notices, popup alerts) | 0 | 0 |
| Urdu / RTL (fees) | 1 | 0 (`dir="rtl"`, `lang="ur"`) | 0 |

## Issues fixed

| Rule | Where | Fix |
|---|---|---|
| label-content-name-mismatch (2.5.3) | Language button, profile button in the top bar | Accessible names now contain the visible text |
| color-contrast (1.4.3) | Conversation list in Messages (browser default grey button background in dark mode) | List buttons styled explicitly; secondary text uses the theme's secondary colour |
| scrollable-region-focusable (2.1.1) | Every horizontally scrolling table (40 tables) | Table wrappers are keyboard-focusable with a visible focus ring |
| link-in-text-block (1.4.1) | Links inside sentences (e.g. dashboard notes) | Links inside content are underlined, not only coloured |

Earlier phases already added: labels linked to every form control with error/hint descriptions
(`aria-describedby`), dialogs with `role="dialog"`/`aria-modal`, live regions for toasts, tab roles,
and full keyboard operation.

**Mobile app:** every touchable has `accessibilityRole` and labels, tabs expose `selected` state,
inputs carry labels, toasts announce politely, Urdu switches layout direction. Verify with TalkBack and
VoiceOver during UAT.

Re-run: open any page signed in, then in the browser console load `node_modules/axe-core/axe.min.js`
and call `axe.run()`; or add the same check to the staging smoke test.

import { StrictMode, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import './prototype.css';
import './styles.css';
import { I18nProvider } from './i18n';
import { AuthProvider, useAuth } from './auth';
import { ToastProvider, Loading } from './ui';
import Shell from './Shell';
import Login, { TokenPage } from './pages/Login';
import { PublicAdmission, TrackApplication } from './pages/PublicAdmission';
import Dashboard from './pages/Dashboard';
import { StudentsList, StudentProfile } from './pages/Students';
import { AdmissionsList, ApplicationDetail } from './pages/Admissions';
import { StaffList, StaffProfile } from './pages/Staff';
import { UsersList, UserDetail, RolesPage } from './pages/Users';
import Setup from './pages/Setup';
import { ImportPage, PromotionPage, AuditPage, OutboxPage } from './pages/Tools';
import Account from './pages/Account';
import { CertificateSettingsPage, CorrectionsPage, IdScanPage } from './pages/Records';
import Platform from './pages/Platform';
import { TimetableEditor, TimetablePage } from './pages/Timetable';
import { AttendancePage } from './pages/Attendance';
import { LeavePage, SubstitutionsPage } from './pages/Leave';
import { DiaryPage, HomeworkPage } from './pages/Diary';
import { PlannerDetail, PlannersPage } from './pages/Planners';
import { AnnouncementsPage, CalendarPage, NoticesPage, NotificationsPage } from './pages/Notices';
import { AppointmentsPage, MeetingsPage } from './pages/Meetings';
import { ComplaintsPage, MessagesPage } from './pages/Messages';
import { FeesPage, PaymentResultPage, SandboxPayPage } from './pages/Fees';
import { ExamDetail, ExamsPage, HoldsPage, MarksListPage, MarksSheetPage, ResultsPage } from './pages/Exams';
import { IntegrationsPage } from './pages/Integrations';
import { LecturesPage, LiveRoomPage, RecordingPage } from './pages/Lectures';
import { ProgressPage } from './pages/Progress';
import { PlatformOpsPage, RetentionPage, SecurityPage } from './pages/Operations';
import { BookDetailPage, LibraryPage } from './pages/Library';
import { RouteDetailPage, TransportPage } from './pages/Transport';
import { AttemptPage, QuizDetailPage, QuizzesPage } from './pages/Quizzes';
import { AlbumPage, GalleryPage } from './pages/Gallery';
import { PtmDayPage, PtmPage } from './pages/PTM';
import { MyPayslipsPage, PayrollPage, PayrollRunPage } from './pages/Payroll';
import { InventoryPage } from './pages/Inventory';

function RequireAuth({ children }: { children: ReactNode }) {
  const { me, ready } = useAuth();
  const loc = useLocation();
  if (!ready) return <Loading />;
  if (!me) return <Navigate to={`/sign-in${loc.pathname !== '/' ? `?next=${encodeURIComponent(loc.pathname)}` : ''}`} replace />;
  return <>{children}</>;
}

function PublicOnly({ children }: { children: ReactNode }) {
  const { me, ready } = useAuth();
  if (!ready) return <Loading />;
  return me ? <Navigate to="/" replace /> : <>{children}</>;
}

function App() {
  return (
    <Routes>
      <Route path="/sign-in" element={<PublicOnly><Login /></PublicOnly>} />
      <Route path="/accept-invite" element={<TokenPage mode="invite" />} />
      <Route path="/reset-password" element={<TokenPage mode="reset" />} />
      <Route path="/admissions/:school/track" element={<TrackApplication />} />
      <Route path="/admissions/:school" element={<PublicAdmission />} />
      <Route path="/pay/sandbox/:id" element={<SandboxPayPage />} />
      <Route path="/live/:id" element={<LiveRoomPage />} />
      <Route path="/live/:id/recording" element={<RecordingPage />} />
      <Route element={<RequireAuth><Shell /></RequireAuth>}>
        <Route index element={<Dashboard />} />
        <Route path="students" element={<StudentsList />} />
        <Route path="students/:id" element={<StudentProfile />} />
        <Route path="admissions" element={<AdmissionsList />} />
        <Route path="admissions/applications/:id" element={<ApplicationDetail />} />
        <Route path="staff" element={<StaffList />} />
        <Route path="staff/:id" element={<StaffProfile />} />
        <Route path="users" element={<UsersList />} />
        <Route path="users/:id" element={<UserDetail />} />
        <Route path="roles" element={<RolesPage />} />
        <Route path="setup/*" element={<Setup />} />
        <Route path="import" element={<ImportPage />} />
        <Route path="promotion" element={<PromotionPage />} />
        <Route path="audit" element={<AuditPage />} />
        <Route path="outbox" element={<OutboxPage />} />
        <Route path="account" element={<Account />} />
        <Route path="corrections" element={<CorrectionsPage />} />
        <Route path="certificates/settings" element={<CertificateSettingsPage />} />
        <Route path="id/:token" element={<IdScanPage />} />
        <Route path="platform/schools" element={<Platform />} />
        <Route path="timetable" element={<TimetablePage />} />
        <Route path="timetable/edit" element={<TimetableEditor />} />
        <Route path="attendance" element={<AttendancePage />} />
        <Route path="attendance/:tab" element={<AttendancePage />} />
        <Route path="leave" element={<LeavePage />} />
        <Route path="substitutions" element={<SubstitutionsPage />} />
        <Route path="diary" element={<DiaryPage />} />
        <Route path="homework" element={<HomeworkPage />} />
        <Route path="planners" element={<PlannersPage />} />
        <Route path="planners/:id" element={<PlannerDetail />} />
        <Route path="notices" element={<NoticesPage />} />
        <Route path="announcements" element={<AnnouncementsPage />} />
        <Route path="calendar" element={<CalendarPage />} />
        <Route path="notifications" element={<NotificationsPage />} />
        <Route path="meetings" element={<MeetingsPage />} />
        <Route path="ptm" element={<PtmPage />} />
        <Route path="ptm/:id" element={<PtmDayPage />} />
        <Route path="payroll" element={<PayrollPage />} />
        <Route path="payroll/:id" element={<PayrollRunPage />} />
        <Route path="payslips" element={<MyPayslipsPage />} />
        <Route path="inventory" element={<InventoryPage />} />
        <Route path="appointments" element={<AppointmentsPage />} />
        <Route path="messages" element={<MessagesPage />} />
        <Route path="messages/:id" element={<MessagesPage />} />
        <Route path="complaints" element={<ComplaintsPage />} />
        <Route path="fees" element={<FeesPage />} />
        <Route path="fees/payment" element={<PaymentResultPage />} />
        <Route path="fees/dispute" element={<FeesPage />} />
        <Route path="fees/:tab" element={<FeesPage />} />
        <Route path="exams" element={<ExamsPage />} />
        <Route path="exams/:id" element={<ExamDetail />} />
        <Route path="marks" element={<MarksListPage />} />
        <Route path="marks/:id" element={<MarksSheetPage />} />
        <Route path="results" element={<ResultsPage />} />
        <Route path="results/holds" element={<HoldsPage />} />
        <Route path="lectures" element={<LecturesPage />} />
        <Route path="progress" element={<ProgressPage />} />
        <Route path="library" element={<LibraryPage />} />
        <Route path="library/books/:id" element={<BookDetailPage />} />
        <Route path="transport" element={<TransportPage />} />
        <Route path="transport/routes/:id" element={<RouteDetailPage />} />
        <Route path="quizzes" element={<QuizzesPage />} />
        <Route path="quizzes/attempts/:attemptId" element={<AttemptPage />} />
        <Route path="quizzes/:id" element={<QuizDetailPage />} />
        <Route path="gallery" element={<GalleryPage />} />
        <Route path="gallery/:id" element={<AlbumPage />} />
        <Route path="integrations" element={<IntegrationsPage />} />
        <Route path="security" element={<SecurityPage />} />
        <Route path="retention" element={<RetentionPage />} />
        <Route path="platform/ops" element={<PlatformOpsPage />} />
        <Route path="*" element={<div className="empty"><h2>Page not found</h2></div>} />
      </Route>
    </Routes>
  );
}

// Reuse the root when Vite hot-reloads this module during development.
const w = window as unknown as { __spRoot?: ReturnType<typeof createRoot> };
w.__spRoot ??= createRoot(document.getElementById('root')!);
w.__spRoot.render(
  <StrictMode>
    <I18nProvider>
      <ToastProvider>
        <BrowserRouter>
          <AuthProvider>
            <App />
          </AuthProvider>
        </BrowserRouter>
      </ToastProvider>
    </I18nProvider>
  </StrictMode>,
);

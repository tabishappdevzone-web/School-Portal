import { ComponentType, lazy, ReactNode, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import './prototype.css';
import './styles.css';
import { I18nProvider } from './i18n';
import { AuthProvider, useAuth } from './auth';
import { ToastProvider, Loading } from './ui';
import Shell from './Shell';
import Login, { TokenPage } from './pages/Login';
import Dashboard from './pages/Dashboard';

/** Loads a named page export on first visit, so each page module becomes its own chunk. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function page<M extends Record<K, ComponentType<any>>, K extends keyof M>(load: () => Promise<M>, name: K) {
  return lazy(() => load().then((m) => ({ default: m[name] })));
}

const PublicAdmission = page(() => import('./pages/PublicAdmission'), 'PublicAdmission');
const TrackApplication = page(() => import('./pages/PublicAdmission'), 'TrackApplication');
const StudentsList = page(() => import('./pages/Students'), 'StudentsList');
const StudentProfile = page(() => import('./pages/Students'), 'StudentProfile');
const AdmissionsList = page(() => import('./pages/Admissions'), 'AdmissionsList');
const ApplicationDetail = page(() => import('./pages/Admissions'), 'ApplicationDetail');
const StaffList = page(() => import('./pages/Staff'), 'StaffList');
const StaffProfile = page(() => import('./pages/Staff'), 'StaffProfile');
const UsersList = page(() => import('./pages/Users'), 'UsersList');
const UserDetail = page(() => import('./pages/Users'), 'UserDetail');
const RolesPage = page(() => import('./pages/Users'), 'RolesPage');
const Setup = lazy(() => import('./pages/Setup'));
const ImportPage = page(() => import('./pages/Tools'), 'ImportPage');
const PromotionPage = page(() => import('./pages/Tools'), 'PromotionPage');
const AuditPage = page(() => import('./pages/Tools'), 'AuditPage');
const OutboxPage = page(() => import('./pages/Tools'), 'OutboxPage');
const Account = lazy(() => import('./pages/Account'));
const CertificateSettingsPage = page(() => import('./pages/Records'), 'CertificateSettingsPage');
const CorrectionsPage = page(() => import('./pages/Records'), 'CorrectionsPage');
const IdScanPage = page(() => import('./pages/Records'), 'IdScanPage');
const Platform = lazy(() => import('./pages/Platform'));
const TimetableEditor = page(() => import('./pages/Timetable'), 'TimetableEditor');
const TimetablePage = page(() => import('./pages/Timetable'), 'TimetablePage');
const AttendancePage = page(() => import('./pages/Attendance'), 'AttendancePage');
const LeavePage = page(() => import('./pages/Leave'), 'LeavePage');
const SubstitutionsPage = page(() => import('./pages/Leave'), 'SubstitutionsPage');
const DiaryPage = page(() => import('./pages/Diary'), 'DiaryPage');
const HomeworkPage = page(() => import('./pages/Diary'), 'HomeworkPage');
const PlannerDetail = page(() => import('./pages/Planners'), 'PlannerDetail');
const PlannersPage = page(() => import('./pages/Planners'), 'PlannersPage');
const AnnouncementsPage = page(() => import('./pages/Notices'), 'AnnouncementsPage');
const CalendarPage = page(() => import('./pages/Notices'), 'CalendarPage');
const NoticesPage = page(() => import('./pages/Notices'), 'NoticesPage');
const NotificationsPage = page(() => import('./pages/Notices'), 'NotificationsPage');
const AppointmentsPage = page(() => import('./pages/Meetings'), 'AppointmentsPage');
const MeetingsPage = page(() => import('./pages/Meetings'), 'MeetingsPage');
const ComplaintsPage = page(() => import('./pages/Messages'), 'ComplaintsPage');
const MessagesPage = page(() => import('./pages/Messages'), 'MessagesPage');
const FeesPage = page(() => import('./pages/Fees'), 'FeesPage');
const PaymentResultPage = page(() => import('./pages/Fees'), 'PaymentResultPage');
const SandboxPayPage = page(() => import('./pages/Fees'), 'SandboxPayPage');
const ExamDetail = page(() => import('./pages/Exams'), 'ExamDetail');
const ExamsPage = page(() => import('./pages/Exams'), 'ExamsPage');
const HoldsPage = page(() => import('./pages/Exams'), 'HoldsPage');
const MarksListPage = page(() => import('./pages/Exams'), 'MarksListPage');
const MarksSheetPage = page(() => import('./pages/Exams'), 'MarksSheetPage');
const ResultsPage = page(() => import('./pages/Exams'), 'ResultsPage');
const IntegrationsPage = page(() => import('./pages/Integrations'), 'IntegrationsPage');
const LecturesPage = page(() => import('./pages/Lectures'), 'LecturesPage');
const LiveRoomPage = page(() => import('./pages/Lectures'), 'LiveRoomPage');
const RecordingPage = page(() => import('./pages/Lectures'), 'RecordingPage');
const ProgressPage = page(() => import('./pages/Progress'), 'ProgressPage');
const PlatformOpsPage = page(() => import('./pages/Operations'), 'PlatformOpsPage');
const SchoolDetailPage = page(() => import('./pages/Platform'), 'SchoolDetailPage');
const RetentionPage = page(() => import('./pages/Operations'), 'RetentionPage');
const SecurityPage = page(() => import('./pages/Operations'), 'SecurityPage');
const BookDetailPage = page(() => import('./pages/Library'), 'BookDetailPage');
const LibraryPage = page(() => import('./pages/Library'), 'LibraryPage');
const RouteDetailPage = page(() => import('./pages/Transport'), 'RouteDetailPage');
const TransportPage = page(() => import('./pages/Transport'), 'TransportPage');
const AttemptPage = page(() => import('./pages/Quizzes'), 'AttemptPage');
const QuizDetailPage = page(() => import('./pages/Quizzes'), 'QuizDetailPage');
const QuizzesPage = page(() => import('./pages/Quizzes'), 'QuizzesPage');
const AlbumPage = page(() => import('./pages/Gallery'), 'AlbumPage');
const GalleryPage = page(() => import('./pages/Gallery'), 'GalleryPage');
const PtmDayPage = page(() => import('./pages/PTM'), 'PtmDayPage');
const PtmPage = page(() => import('./pages/PTM'), 'PtmPage');
const MyPayslipsPage = page(() => import('./pages/Payroll'), 'MyPayslipsPage');
const PayrollPage = page(() => import('./pages/Payroll'), 'PayrollPage');
const PayrollRunPage = page(() => import('./pages/Payroll'), 'PayrollRunPage');
const InventoryPage = page(() => import('./pages/Inventory'), 'InventoryPage');
const ResourcesPage = page(() => import('./pages/Resources'), 'ResourcesPage');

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
    <Suspense fallback={<Loading />}>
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
        <Route path="platform/schools/:id" element={<SchoolDetailPage />} />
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
        <Route path="books-notes" element={<ResourcesPage />} />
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
    </Suspense>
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

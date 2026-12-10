import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Db } from './db/db.service';
import { AuthGuard } from './auth/auth.guard';
import { AuthController } from './auth/auth.controller';
import { AuthService } from './auth/auth.service';
import { MessagingService } from './messaging/messaging.service';
import { SetupController } from './setup/setup.controller';
import { SetupService } from './setup/setup.service';
import { UsersController } from './users/users.controller';
import { UsersService } from './users/users.service';
import { FilesController } from './files/files.controller';
import { FilesService } from './files/files.service';
import { StaffController } from './staff/staff.controller';
import { StaffService } from './staff/staff.service';
import { StudentsController } from './students/students.controller';
import { StudentsService } from './students/students.service';
import { AdmissionsController } from './admissions/admissions.controller';
import { AdmissionsService } from './admissions/admissions.service';
import { DashboardController } from './dashboard/dashboard.controller';
import { PlatformController } from './platform/platform.controller';
import { PlatformService } from './platform/platform.service';
import { ImportsController } from './imports/imports.controller';
import { AuditController } from './audit/audit.controller';
import { HealthController } from './health.controller';
import { NotificationsService } from './notifications/notifications.service';
import { NotificationsController } from './notifications/notifications.controller';
import { TimetableService } from './timetable/timetable.service';
import { SubstitutionsService } from './timetable/substitutions.service';
import { TimetableController } from './timetable/timetable.controller';
import { AttendanceService } from './attendance/attendance.service';
import { LeaveService } from './attendance/leave.service';
import { AttendanceController } from './attendance/attendance.controller';
import { DiaryService } from './diary/diary.service';
import { PlannerService } from './diary/planner.service';
import { DiaryController } from './diary/diary.controller';
import { NoticesService } from './communication/notices.service';
import { MeetingsService } from './communication/meetings.service';
import { MessagesService } from './communication/messages.service';
import { CommunicationController } from './communication/communication.controller';
import { SchedulerService } from './notifications/scheduler.service';
import { FeesService } from './fees/fees.service';
import { FeesController } from './fees/fees.controller';
import { ResultsService } from './results/results.service';
import { ResultsController } from './results/results.controller';
import { IntegrationsService } from './integrations/integrations.service';
import { IntegrationsController } from './integrations/integrations.controller';
import { LecturesService } from './lectures/lectures.service';
import { LecturesController } from './lectures/lectures.controller';
import { ProgressService } from './progress/progress.service';
import { ProgressController } from './progress/progress.controller';
import { OpsService } from './ops/ops.service';
import { OpsController } from './ops/ops.controller';
import { RetentionService } from './retention/retention.service';
import { RetentionController } from './retention/retention.controller';
import { RecordsService } from './records/records.service';
import { RecordsController } from './records/records.controller';
import { LibraryService } from './library/library.service';
import { LibraryController } from './library/library.controller';
import { ResourcesService } from './resources/resources.service';
import { ResourcesController } from './resources/resources.controller';
import { TransportService } from './transport/transport.service';
import { TransportController } from './transport/transport.controller';
import { QuizzesService } from './quizzes/quizzes.service';
import { QuizzesController } from './quizzes/quizzes.controller';
import { GalleryService } from './gallery/gallery.service';
import { GalleryController } from './gallery/gallery.controller';
import { PtmService } from './ptm/ptm.service';
import { PtmController } from './ptm/ptm.controller';
import { PayrollService } from './payroll/payroll.service';
import { PayrollController } from './payroll/payroll.controller';
import { InventoryService } from './inventory/inventory.service';
import { InventoryController } from './inventory/inventory.controller';

@Module({
  controllers: [
    HealthController, AuthController, SetupController, UsersController, FilesController, StaffController,
    StudentsController, AdmissionsController, DashboardController, PlatformController, ImportsController, AuditController,
    NotificationsController, TimetableController, AttendanceController, DiaryController, CommunicationController, FeesController, ResultsController,
    IntegrationsController, LecturesController, ProgressController, OpsController, RetentionController, RecordsController, LibraryController, TransportController, QuizzesController, GalleryController, PtmController, PayrollController, InventoryController, ResourcesController,
  ],
  providers: [
    Db, MessagingService, AuthService, SetupService, UsersService, FilesService, StaffService, StudentsService, AdmissionsService,
    NotificationsService, TimetableService, SubstitutionsService, AttendanceService, LeaveService, DiaryService, PlannerService,
    NoticesService, MeetingsService, MessagesService, SchedulerService, FeesService, ResultsService, IntegrationsService, LecturesService, ProgressService, OpsService, RetentionService, RecordsService, LibraryService, TransportService, QuizzesService, GalleryService, PtmService, PayrollService, InventoryService, ResourcesService, PlatformService,
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
})
export class AppModule {}

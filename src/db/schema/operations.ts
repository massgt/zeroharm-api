import {
  pgTable, uuid, text, boolean, integer, date, timestamp, jsonb, bigint,
  numeric, bigserial, index, unique, uniqueIndex, check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { teamMembersTable } from "./team-members.js";

export const userAccountsTable = pgTable("user_accounts", {
  id: uuid("id").defaultRandom().primaryKey(),
  username: text("username").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  role: text("role").notNull(),
  nik: text("nik").references(() => teamMembersTable.nik, { onUpdate: "cascade", onDelete: "restrict" }),
  isActive: boolean("is_active").notNull().default(true),
  mustChangePassword: boolean("must_change_password").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
}, (t) => [
  uniqueIndex("user_accounts_nik_unique_idx").on(t.nik).where(sql`${t.nik} IS NOT NULL`),
  index("user_accounts_role_active_idx").on(t.role, t.isActive),
  check("user_accounts_role_check", sql`${t.role} IN ('admin','pjo','supervisor','hse','te','technician','worker')`),
  check("user_accounts_role_nik_check", sql`(${t.role} = 'worker' AND ${t.nik} IS NOT NULL) OR ${t.role} <> 'worker'`),
]);

export const pushSubscriptionsTable = pgTable("push_subscriptions", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: uuid("user_id").notNull().references(() => userAccountsTable.id, { onDelete: "cascade" }),
  endpoint: text("endpoint").notNull().unique(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  expirationTime: bigint("expiration_time", { mode: "number" }),
  userAgent: text("user_agent"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
}, (t) => [
  index("push_subscriptions_user_idx").on(t.userId, t.createdAt),
]);

export const userNotificationsTable = pgTable("user_notifications", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: uuid("user_id").notNull().references(() => userAccountsTable.id, { onDelete: "cascade" }),
  type: text("type").notNull(),
  title: text("title").notNull(),
  message: text("message").notNull(),
  entityType: text("entity_type"),
  entityId: text("entity_id"),
  readAt: timestamp("read_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("user_notifications_user_created_idx").on(t.userId, t.createdAt),
  index("user_notifications_user_unread_idx").on(t.userId, t.readAt, t.createdAt),
  check("user_notifications_type_check", sql`${t.type} IN ('FTW_SUBMITTED','FTW_WAITING_P5M','FTW_WAITING_APPROVAL','FTW_APPROVED','FTW_REJECTED','FTW_NEW_QUEUE','P5M_CORRECTION_REQUESTED')`),
]);

export const auditLogsTable = pgTable("audit_logs", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  actorUserId: uuid("actor_user_id").references(() => userAccountsTable.id, { onDelete: "set null" }),
  action: text("action").notNull(),
  entityType: text("entity_type").notNull(),
  entityId: text("entity_id"),
  details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("audit_logs_entity_idx").on(t.entityType, t.entityId, t.createdAt),
  index("audit_logs_actor_idx").on(t.actorUserId, t.createdAt),
]);

export const reportLateRequestsTable = pgTable("report_late_requests", {
  id: uuid("id").defaultRandom().primaryKey(),
  reportType: text("report_type").notNull(),
  userId: uuid("user_id").notNull().references(() => userAccountsTable.id, { onDelete: "restrict" }),
  nik: text("nik").references(() => teamMembersTable.nik, { onUpdate: "cascade", onDelete: "restrict" }),
  eventDate: date("event_date", { mode: "string" }).notNull(),
  shift: text("shift").notNull(),
  reason: text("reason").notNull(),
  status: text("status").notNull().default("PENDING"),
  reviewedBy: uuid("reviewed_by").references(() => userAccountsTable.id, { onDelete: "set null" }),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
  reviewNote: text("review_note"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("report_late_requests_user_idx").on(t.userId, t.createdAt),
  index("report_late_requests_status_idx").on(t.status, t.reportType, t.eventDate, t.shift),
  check("report_late_requests_type_check", sql`${t.reportType} IN ('FTW','P5M')`),
  check("report_late_requests_shift_check", sql`${t.shift} IN ('DAY','NIGHT','MOBILE')`),
  check("report_late_requests_status_check", sql`${t.status} IN ('PENDING','APPROVED','REJECTED')`),
  check("report_late_requests_reason_check", sql`length(trim(${t.reason})) > 0`),
]);
export const p5mSchedulesTable = pgTable("p5m_schedules", {
  id: uuid("id").defaultRandom().primaryKey(),
  scheduleDate: date("schedule_date", { mode: "string" }).notNull().unique(),
  title: text("title").notNull().default("Jadwal P5M"),
  notes: text("notes"),
  status: text("status").notNull().default("published"),
  createdBy: uuid("created_by").references(() => userAccountsTable.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("p5m_schedules_date_idx").on(t.scheduleDate),
  index("p5m_schedules_created_by_idx").on(t.createdBy),
  check("p5m_schedules_status_check", sql`${t.status} IN ('draft','published','archived')`),
]);

export const p5mScheduleItemsTable = pgTable("p5m_schedule_items", {
  id: uuid("id").defaultRandom().primaryKey(),
  scheduleId: uuid("schedule_id").notNull().references(() => p5mSchedulesTable.id, { onDelete: "cascade" }),
  sequenceNo: integer("sequence_no").notNull(),
  activityTitle: text("activity_title").notNull(),
  activityDetail: text("activity_detail"),
  location: text("location"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("p5m_schedule_items_schedule_sequence_key").on(t.scheduleId, t.sequenceNo),
  index("p5m_schedule_items_schedule_idx").on(t.scheduleId, t.sequenceNo),
  check("p5m_schedule_items_sequence_check", sql`${t.sequenceNo} > 0`),
]);

export const p5mSubmissionsTable = pgTable("p5m_submissions", {
  id: uuid("id").defaultRandom().primaryKey(),
  scheduleId: uuid("schedule_id").notNull().references(() => p5mSchedulesTable.id, { onDelete: "restrict" }),
  supervisorUserId: uuid("supervisor_user_id").notNull().references(() => userAccountsTable.id, { onDelete: "restrict" }),
  shift: text("shift").notNull(),
  lateReason: text("late_reason"),
  notes: text("notes"),
  submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("p5m_submissions_schedule_shift_key").on(t.scheduleId, t.shift),
  index("p5m_submissions_schedule_idx").on(t.scheduleId, t.shift),
  index("p5m_submissions_supervisor_idx").on(t.supervisorUserId, t.submittedAt),
  check("p5m_submissions_shift_check", sql`${t.shift} IN ('DAY','NIGHT','MOBILE')`),
  check("p5m_late_reason_nonblank", sql`${t.lateReason} IS NULL OR length(trim(${t.lateReason})) > 0`),
]);

export const ftwApprovalAssignmentsTable = pgTable("ftw_approval_assignments", {
  id: uuid("id").defaultRandom().primaryKey(),
  eventDate: date("event_date", { mode: "string" }).notNull(),
  shift: text("shift").notNull(),
  supervisorUserId: uuid("supervisor_user_id").notNull().references(() => userAccountsTable.id, { onDelete: "restrict" }),
  p5mSubmissionId: uuid("p5m_submission_id").notNull().references(() => p5mSubmissionsTable.id, { onDelete: "restrict" }),
  assignedBy: uuid("assigned_by").notNull().references(() => userAccountsTable.id, { onDelete: "restrict" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("ftw_approval_assignments_date_shift_key").on(t.eventDate, t.shift),
  index("ftw_approval_assignments_supervisor_idx").on(t.supervisorUserId, t.eventDate, t.shift),
  check("ftw_approval_assignments_shift_check", sql`${t.shift} IN ('DAY','NIGHT','MOBILE')`),
]);
export const p5mResponsibilityCorrectionRequestsTable = pgTable("p5m_responsibility_correction_requests", {
  id: uuid("id").defaultRandom().primaryKey(),
  p5mSubmissionId: uuid("p5m_submission_id").notNull().references(() => p5mSubmissionsTable.id, { onDelete: "restrict" }),
  requestedByUserId: uuid("requested_by_user_id").notNull().references(() => userAccountsTable.id, { onDelete: "restrict" }),
  currentSupervisorUserId: uuid("current_supervisor_user_id").notNull().references(() => userAccountsTable.id, { onDelete: "restrict" }),
  currentShift: text("current_shift").notNull(),
  reason: text("reason").notNull(),
  status: text("status").notNull().default("PENDING"),
  newSupervisorUserId: uuid("new_supervisor_user_id").references(() => userAccountsTable.id, { onDelete: "restrict" }),
  newShift: text("new_shift"),
  reviewedByUserId: uuid("reviewed_by_user_id").references(() => userAccountsTable.id, { onDelete: "set null" }),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
  reviewNote: text("review_note"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("p5m_responsibility_corrections_status_idx").on(t.status, t.createdAt),
  index("p5m_responsibility_corrections_submission_idx").on(t.p5mSubmissionId, t.createdAt),
  uniqueIndex("p5m_responsibility_corrections_pending_unique_idx").on(t.p5mSubmissionId, t.currentShift).where(sql`${t.status} = 'PENDING'`),
  check("p5m_responsibility_corrections_shift_check", sql`${t.currentShift} IN ('DAY','NIGHT','MOBILE') AND (${t.newShift} IS NULL OR ${t.newShift} IN ('DAY','NIGHT','MOBILE'))`),
  check("p5m_responsibility_corrections_status_check", sql`${t.status} IN ('PENDING','APPROVED','REJECTED')`),
  check("p5m_responsibility_corrections_reason_check", sql`length(trim(${t.reason})) > 0`),
]);

export const p5mSubmissionItemsTable = pgTable("p5m_submission_items", {
  id: uuid("id").defaultRandom().primaryKey(),
  submissionId: uuid("submission_id").notNull().references(() => p5mSubmissionsTable.id, { onDelete: "cascade" }),
  scheduleItemId: uuid("schedule_item_id").notNull().references(() => p5mScheduleItemsTable.id, { onDelete: "restrict" }),
  isCompliant: boolean("is_compliant").notNull(),
  actualTitle: text("actual_title"),
  notes: text("notes"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("p5m_submission_items_submission_schedule_item_key").on(t.submissionId, t.scheduleItemId),
  index("p5m_submission_items_submission_idx").on(t.submissionId),
  index("p5m_submission_items_schedule_item_id_idx").on(t.scheduleItemId),
  check("p5m_noncompliant_actual_title", sql`${t.isCompliant} = true OR (${t.actualTitle} IS NOT NULL AND length(trim(${t.actualTitle})) > 0)`),
]);

export const ftwQuestionnaireVersionsTable = pgTable("ftw_questionnaire_versions", {
  id: uuid("id").defaultRandom().primaryKey(),
  category: text("category").notNull(),
  versionNo: integer("version_no").notNull(),
  title: text("title").notNull(),
  description: text("description"),
  isActive: boolean("is_active").notNull().default(false),
  effectiveFrom: date("effective_from", { mode: "string" }),
  createdBy: uuid("created_by").references(() => userAccountsTable.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("ftw_questionnaire_versions_category_version_key").on(t.category, t.versionNo),
  index("ftw_questionnaire_versions_created_by_idx").on(t.createdBy),
  check("ftw_questionnaire_category_check", sql`${t.category} IN ('GENERAL','DRIVER','NON_DRIVER')`),
  check("ftw_questionnaire_version_positive", sql`${t.versionNo} > 0`),
]);

export const ftwQuestionsTable = pgTable("ftw_questions", {
  id: uuid("id").defaultRandom().primaryKey(),
  versionId: uuid("version_id").notNull().references(() => ftwQuestionnaireVersionsTable.id, { onDelete: "cascade" }),
  sequenceNo: integer("sequence_no").notNull(),
  questionText: text("question_text").notNull(),
  answerType: text("answer_type").notNull(),
  isRequired: boolean("is_required").notNull().default(true),
  helpText: text("help_text"),
  description: text("description"),
}, (t) => [
  unique("ftw_questions_version_sequence_key").on(t.versionId, t.sequenceNo),
  index("ftw_questions_version_idx").on(t.versionId, t.sequenceNo),
  check("ftw_questions_sequence_check", sql`${t.sequenceNo} > 0`),
  check("ftw_questions_answer_type_check", sql`${t.answerType} IN ('BOOLEAN','SINGLE_CHOICE','MULTIPLE_CHOICE','TEXT','NUMBER')`),
]);

export const ftwQuestionOptionsTable = pgTable("ftw_question_options", {
  id: uuid("id").defaultRandom().primaryKey(),
  questionId: uuid("question_id").notNull().references(() => ftwQuestionsTable.id, { onDelete: "cascade" }),
  sequenceNo: integer("sequence_no").notNull(),
  optionLabel: text("option_label").notNull(),
  optionValue: text("option_value").notNull(),
  score: integer("score").notNull().default(0),
  requiresNote: boolean("requires_note").notNull().default(false),
}, (t) => [
  unique("ftw_question_options_question_sequence_key").on(t.questionId, t.sequenceNo),
  unique("ftw_question_options_question_value_key").on(t.questionId, t.optionValue),
]);

export const ftwSubmissionsTable = pgTable("ftw_submissions", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: uuid("user_id").notNull().references(() => userAccountsTable.id, { onDelete: "restrict" }),
  nik: text("nik").notNull().references(() => teamMembersTable.nik, { onUpdate: "cascade", onDelete: "restrict" }),
  eventDate: date("event_date", { mode: "string" }).notNull(),
  shift: text("shift").notNull(),
  category: text("category").notNull(),
  questionnaireVersionId: uuid("questionnaire_version_id").notNull().references(() => ftwQuestionnaireVersionsTable.id, { onDelete: "restrict" }),
  questionnaireVersionIds: uuid("questionnaire_version_ids").array().notNull().default(sql`ARRAY[]::uuid[]`),
  totalScore: integer("total_score").notNull().default(0),
  fatigueStatus: text("fatigue_status").notNull().default("AMAN_BEKERJA"),
  scoringSnapshot: jsonb("scoring_snapshot").$type<Record<string, unknown>>().notNull().default({}),
  submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
  approvalStatus: text("approval_status").notNull().default("PENDING"),
  assignedSupervisorUserId: uuid("assigned_supervisor_user_id").references(() => userAccountsTable.id, { onDelete: "restrict" }),
  approvedByUserId: uuid("approved_by_user_id").references(() => userAccountsTable.id, { onDelete: "set null" }),
  approvedAt: timestamp("approved_at", { withTimezone: true }),
  approvalNote: text("approval_note"),
  lateReason: text("late_reason"),
}, (t) => [
  unique("ftw_submissions_nik_date_shift_key").on(t.nik, t.eventDate, t.shift),
  index("ftw_submissions_user_history_idx").on(t.userId, t.eventDate),
  index("ftw_submissions_date_idx").on(t.eventDate, t.shift),
  index("ftw_submissions_questionnaire_version_id_idx").on(t.questionnaireVersionId),
  index("ftw_submissions_approval_queue_idx").on(t.approvalStatus, t.eventDate, t.shift),
  index("ftw_submissions_assigned_supervisor_idx").on(t.assignedSupervisorUserId, t.approvalStatus, t.submittedAt),
  check("ftw_submissions_approval_status_check", sql`${t.approvalStatus} IN ('QUEUED','PENDING','APPROVED','REJECTED','LEGACY','NOT_REQUIRED')`),
  check("ftw_submissions_shift_check", sql`${t.shift} IN ('DAY','NIGHT','MOBILE')`),
  check("ftw_submissions_category_check", sql`${t.category} IN ('GENERAL','DRIVER','NON_DRIVER')`),
]);

export const ftwAnswersTable = pgTable("ftw_answers", {
  id: uuid("id").defaultRandom().primaryKey(),
  submissionId: uuid("submission_id").notNull().references(() => ftwSubmissionsTable.id, { onDelete: "cascade" }),
  questionId: uuid("question_id").notNull().references(() => ftwQuestionsTable.id, { onDelete: "restrict" }),
  answerBoolean: boolean("answer_boolean"),
  answerText: text("answer_text"),
  answerNumber: numeric("answer_number"),
  note: text("note"),
  selectedOptionIds: uuid("selected_option_ids").array().notNull().default(sql`ARRAY[]::uuid[]`),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("ftw_answers_submission_question_key").on(t.submissionId, t.questionId),
  index("ftw_answers_submission_idx").on(t.submissionId),
  index("ftw_answers_question_id_idx").on(t.questionId),
]);

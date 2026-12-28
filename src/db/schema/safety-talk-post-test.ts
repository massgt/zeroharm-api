import {
  pgTable, uuid, text, date, timestamp, jsonb, numeric,
  integer, boolean, index, unique, check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { userAccountsTable } from "./operations.js";
import { teamMembersTable } from "./team-members.js";

export type SafetyTalkQuestionOption = {
  key: string;
  text: string;
};

export const safetyTalkAgendasTable = pgTable("safety_talk_agendas", {
  id: uuid("id").defaultRandom().primaryKey(),
  title: text("title").notNull(),
  description: text("description"),
  speakerName: text("speaker_name").notNull(),
  speakerNik: text("speaker_nik").references(() => teamMembersTable.nik, { onUpdate: "cascade", onDelete: "set null" }),
  speakerPosition: text("speaker_position"),
  eventDate: date("event_date", { mode: "string" }).notNull(),
  shift: text("shift").notNull(),
  status: text("status").notNull().default("DRAFT"),
  qrToken: text("qr_token").notNull().unique(),
  createdByUserId: uuid("created_by_user_id").references(() => userAccountsTable.id, { onDelete: "set null" }),
  createdByRole: text("created_by_role").notNull(),
  publishedAt: timestamp("published_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("safety_talk_agendas_date_status_idx").on(t.eventDate, t.status),
  index("safety_talk_agendas_creator_idx").on(t.createdByUserId, t.createdAt),
  index("safety_talk_agendas_speaker_nik_idx").on(t.speakerNik, t.eventDate),
  check("safety_talk_agendas_shift_check", sql`${t.shift} IN ('DAY','NIGHT','MOBILE')`),
  check("safety_talk_agendas_status_check", sql`${t.status} IN ('DRAFT','PUBLISHED','ARCHIVED')`),
  check("safety_talk_agendas_creator_role_check", sql`${t.createdByRole} IN ('admin','pjo','supervisor')`),
  check("safety_talk_agendas_title_nonblank", sql`length(trim(${t.title})) > 0`),
  check("safety_talk_agendas_speaker_nonblank", sql`length(trim(${t.speakerName})) > 0`),
]);

export const safetyTalkQuestionsTable = pgTable("safety_talk_questions", {
  id: uuid("id").defaultRandom().primaryKey(),
  agendaId: uuid("agenda_id").notNull().references(() => safetyTalkAgendasTable.id, { onDelete: "cascade" }),
  sequenceNo: integer("sequence_no").notNull(),
  questionText: text("question_text").notNull(),
  options: jsonb("options").$type<SafetyTalkQuestionOption[]>().notNull(),
  correctOptionKey: text("correct_option_key").notNull(),
  weight: numeric("weight", { precision: 8, scale: 2 }).notNull().default("1"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("safety_talk_questions_agenda_sequence_key").on(t.agendaId, t.sequenceNo),
  index("safety_talk_questions_agenda_idx").on(t.agendaId, t.sequenceNo),
  check("safety_talk_questions_sequence_positive", sql`${t.sequenceNo} > 0`),
  check("safety_talk_questions_text_nonblank", sql`length(trim(${t.questionText})) > 0`),
  check("safety_talk_questions_weight_positive", sql`${t.weight} > 0`),
  check("safety_talk_questions_options_array", sql`jsonb_typeof(${t.options}) = 'array' AND jsonb_array_length(${t.options}) >= 2`),
]);

export const safetyTalkAttemptsTable = pgTable("safety_talk_attempts", {
  id: uuid("id").defaultRandom().primaryKey(),
  agendaId: uuid("agenda_id").notNull().references(() => safetyTalkAgendasTable.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => userAccountsTable.id, { onDelete: "cascade" }),
  nik: text("nik").notNull(),
  participantName: text("participant_name").notNull(),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("safety_talk_attempts_agenda_user_key").on(t.agendaId, t.userId),
  unique("safety_talk_attempts_agenda_nik_key").on(t.agendaId, t.nik),
  index("safety_talk_attempts_user_history_idx").on(t.userId, t.startedAt),
]);

export const safetyTalkParticipantsTable = pgTable("safety_talk_participants", {
  id: uuid("id").defaultRandom().primaryKey(),
  agendaId: uuid("agenda_id").notNull().references(() => safetyTalkAgendasTable.id, { onDelete: "restrict" }),
  userId: uuid("user_id").notNull().references(() => userAccountsTable.id, { onDelete: "restrict" }),
  nik: text("nik").notNull(),
  participantName: text("participant_name").notNull(),
  submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
  totalWeight: numeric("total_weight", { precision: 10, scale: 2 }).notNull(),
  earnedWeight: numeric("earned_weight", { precision: 10, scale: 2 }).notNull(),
  scorePercentage: numeric("score_percentage", { precision: 6, scale: 2 }).notNull(),
  durationSeconds: integer("duration_seconds").notNull().default(0),
}, (t) => [
  unique("safety_talk_participants_agenda_user_key").on(t.agendaId, t.userId),
  unique("safety_talk_participants_agenda_nik_key").on(t.agendaId, t.nik),
  index("safety_talk_participants_agenda_submitted_idx").on(t.agendaId, t.submittedAt),
  index("safety_talk_participants_user_history_idx").on(t.userId, t.submittedAt),
  check("safety_talk_participants_total_weight_positive", sql`${t.totalWeight} > 0`),
  check("safety_talk_participants_earned_weight_nonnegative", sql`${t.earnedWeight} >= 0 AND ${t.earnedWeight} <= ${t.totalWeight}`),
  check("safety_talk_participants_score_range", sql`${t.scorePercentage} >= 0 AND ${t.scorePercentage} <= 100`),
]);

export const safetyTalkAnswersTable = pgTable("safety_talk_answers", {
  id: uuid("id").defaultRandom().primaryKey(),
  participantId: uuid("participant_id").notNull().references(() => safetyTalkParticipantsTable.id, { onDelete: "cascade" }),
  questionId: uuid("question_id").notNull().references(() => safetyTalkQuestionsTable.id, { onDelete: "restrict" }),
  questionTextSnapshot: text("question_text_snapshot").notNull(),
  optionsSnapshot: jsonb("options_snapshot").$type<SafetyTalkQuestionOption[]>().notNull(),
  selectedOptionKey: text("selected_option_key").notNull(),
  correctOptionKeySnapshot: text("correct_option_key_snapshot").notNull(),
  isCorrect: boolean("is_correct").notNull(),
  weightSnapshot: numeric("weight_snapshot", { precision: 8, scale: 2 }).notNull(),
  awardedWeight: numeric("awarded_weight", { precision: 8, scale: 2 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("safety_talk_answers_participant_question_key").on(t.participantId, t.questionId),
  index("safety_talk_answers_participant_idx").on(t.participantId),
  check("safety_talk_answers_weight_nonnegative", sql`${t.weightSnapshot} > 0 AND ${t.awardedWeight} >= 0 AND ${t.awardedWeight} <= ${t.weightSnapshot}`),
]);

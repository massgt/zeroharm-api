import { Router, type IRouter } from "express";
import { and, desc, eq, gte, inArray, lte, type SQL } from "drizzle-orm";
import {
  db, ftwSubmissionsTable, p5mSubmissionsTable, p5mSchedulesTable,
  ftwApprovalAssignmentsTable, p5mResponsibilityCorrectionRequestsTable,
  auditLogsTable, userAccountsTable, teamMembersTable,
} from "../db/index.js";
import { requireAccountRoles, type AccountSession } from "../lib/account-auth.js";
import { getReportDeadlineWita } from "../lib/report-deadlines.js";

const router: IRouter = Router();
const allowedRoles = ["admin", "pjo", "supervisor"] as const;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;

function dateRange(period: string, fromInput: string, toInput: string) {
  const now = new Date();
  const today = now.toLocaleDateString("en-CA", { timeZone: "Asia/Makassar" });
  if (period === "ALL") return { from: undefined, to: undefined };
  if (period === "CUSTOM") return { from: fromInput, to: toInput };
  if (period === "DAILY") return { from: today, to: today };
  const [year, month, day] = today.split("-").map(Number);
  if (period === "WEEKLY") {
    const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    const start = new Date(Date.UTC(year, month - 1, day - (weekday === 0 ? 6 : weekday - 1)));
    return { from: start.toISOString().slice(0, 10), to: today };
  }
  if (period === "MONTHLY") return { from: today.slice(0, 7) + "-01", to: today };
  return null;
}

function shiftLabel(shift: string) {
  return shift === "DAY" ? "Shift 1" : shift === "MOBILE" ? "Tim Mobile" : "Shift 2";
}
function isOnTime(timestamp: Date | string, eventDate: string, shift: "DAY" | "NIGHT" | "MOBILE") {
  const deadline = getReportDeadlineWita(eventDate, shift);
  return !!deadline && new Date(timestamp).getTime() <= deadline.getTime();
}

router.get("/report-discipline", requireAccountRoles(...allowedRoles), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const period = typeof req.query.period === "string" ? req.query.period : "MONTHLY";
  const fromInput = typeof req.query.from === "string" ? req.query.from : "";
  const toInput = typeof req.query.to === "string" ? req.query.to : "";
  const shift = typeof req.query.shift === "string" ? req.query.shift : "ALL";
  const range = dateRange(period, fromInput, toInput);
  if (!range || (period === "CUSTOM" && (!range.from || !range.to)) || (range.from && !datePattern.test(range.from)) || (range.to && !datePattern.test(range.to)) ||
      (range.from && range.to && range.from > range.to) || !["ALL", "DAY", "NIGHT", "MOBILE"].includes(shift)) {
    res.status(400).json({ error: "Filter periode atau shift tidak valid" }); return;
  }

  const ftwFilters: SQL[] = [];
  const p5mFilters: SQL[] = [];
  if (range.from) {
    ftwFilters.push(gte(ftwSubmissionsTable.eventDate, range.from));
    p5mFilters.push(gte(p5mSchedulesTable.scheduleDate, range.from));
  }
  if (range.to) {
    ftwFilters.push(lte(ftwSubmissionsTable.eventDate, range.to));
    p5mFilters.push(lte(p5mSchedulesTable.scheduleDate, range.to));
  }
  if (shift !== "ALL") {
    ftwFilters.push(eq(ftwSubmissionsTable.shift, shift));
    p5mFilters.push(eq(p5mSubmissionsTable.shift, shift));
  }
  if (actor.role === "supervisor") {
    ftwFilters.push(eq(ftwSubmissionsTable.assignedSupervisorUserId, actor.id));
    p5mFilters.push(eq(p5mSubmissionsTable.supervisorUserId, actor.id));
  }

  const [ftwRows, p5mRows] = await Promise.all([
    db.select({
      id: ftwSubmissionsTable.id, nik: ftwSubmissionsTable.nik, eventDate: ftwSubmissionsTable.eventDate,
      shift: ftwSubmissionsTable.shift, submittedAt: ftwSubmissionsTable.submittedAt,
      lateReason: ftwSubmissionsTable.lateReason,
      approvalStatus: ftwSubmissionsTable.approvalStatus, assignedSupervisorUserId: ftwSubmissionsTable.assignedSupervisorUserId,
      approvedAt: ftwSubmissionsTable.approvedAt, approvalNote: ftwSubmissionsTable.approvalNote,
      approvedByUserId: ftwSubmissionsTable.approvedByUserId, name: teamMembersTable.name,
    }).from(ftwSubmissionsTable).leftJoin(teamMembersTable, eq(teamMembersTable.nik, ftwSubmissionsTable.nik))
      .where(ftwFilters.length ? and(...ftwFilters) : undefined)
      .orderBy(desc(ftwSubmissionsTable.eventDate), desc(ftwSubmissionsTable.submittedAt)),
    db.select({
      id: p5mSubmissionsTable.id, scheduleDate: p5mSchedulesTable.scheduleDate, shift: p5mSubmissionsTable.shift,
      submittedAt: p5mSubmissionsTable.submittedAt, lateReason: p5mSubmissionsTable.lateReason,
      supervisorUserId: p5mSubmissionsTable.supervisorUserId,
      nik: userAccountsTable.nik, name: teamMembersTable.name,
    }).from(p5mSubmissionsTable).innerJoin(p5mSchedulesTable, eq(p5mSubmissionsTable.scheduleId, p5mSchedulesTable.id))
      .innerJoin(userAccountsTable, eq(p5mSubmissionsTable.supervisorUserId, userAccountsTable.id))
      .leftJoin(teamMembersTable, eq(userAccountsTable.nik, teamMembersTable.nik))
      .where(p5mFilters.length ? and(...p5mFilters) : undefined)
      .orderBy(desc(p5mSchedulesTable.scheduleDate), desc(p5mSubmissionsTable.submittedAt)),

  ]);

  const supervisorIds = [...new Set(ftwRows.map(row => row.assignedSupervisorUserId).filter((id): id is string => !!id))];
  const supervisorAccounts = supervisorIds.length ? await db.select({
    id: userAccountsTable.id, nik: userAccountsTable.nik, name: teamMembersTable.name,
  }).from(userAccountsTable).leftJoin(teamMembersTable, eq(teamMembersTable.nik, userAccountsTable.nik))
    .where(inArray(userAccountsTable.id, supervisorIds)) : [];
  const supervisorById = new Map(supervisorAccounts.map(row => [row.id, row]));

  const ftwSubmittedOnTime = ftwRows.filter(row => isOnTime(row.submittedAt, row.eventDate, row.shift as "DAY" | "NIGHT" | "MOBILE"));
  const p5mSubmittedOnTime = p5mRows.filter(row => isOnTime(row.submittedAt, row.scheduleDate, row.shift as "DAY" | "NIGHT" | "MOBILE"));
  const decided = ftwRows.filter(row => ["APPROVED", "REJECTED"].includes(row.approvalStatus) && row.approvedAt);
  const approvalOnTime = decided.filter(row => isOnTime(row.approvedAt!, row.eventDate, row.shift as "DAY" | "NIGHT" | "MOBILE"));
  const now = Date.now();
  const overduePending = ftwRows.filter(row =>
    row.approvalStatus === "PENDING" && row.assignedSupervisorUserId &&
    (getReportDeadlineWita(row.eventDate, row.shift as "DAY" | "NIGHT" | "MOBILE")?.getTime() ?? Infinity) < now,
  );
  const queued = ftwRows.filter(row => row.approvalStatus === "QUEUED");
  const percent = (n: number, d: number) => d ? Math.round(n / d * 100) : 0;
  const trendDates = [...new Set([...ftwRows.map(row => row.eventDate), ...p5mRows.map(row => row.scheduleDate)])].sort();
  const trend = trendDates.map(date => {
    const dailyFtw = ftwRows.filter(row => row.eventDate === date);
    const dailyP5m = p5mRows.filter(row => row.scheduleDate === date);
    const dailyFtwOnTime = dailyFtw.filter(row => isOnTime(row.submittedAt, row.eventDate, row.shift as "DAY" | "NIGHT" | "MOBILE")).length;
    const dailyP5mOnTime = dailyP5m.filter(row => isOnTime(row.submittedAt, row.scheduleDate, row.shift as "DAY" | "NIGHT" | "MOBILE")).length;
    return { date, ftwPercent: percent(dailyFtwOnTime, dailyFtw.length), p5mPercent: percent(dailyP5mOnTime, dailyP5m.length), ftwCount: dailyFtw.length, p5mCount: dailyP5m.length };
  });
  const approvalLate = decided.filter(row => !isOnTime(row.approvedAt!, row.eventDate, row.shift as "DAY" | "NIGHT" | "MOBILE"));

  const ftwData = ftwRows.map(row => ({
    ...row, supervisorName: row.assignedSupervisorUserId ? supervisorById.get(row.assignedSupervisorUserId)?.name ?? null : null, supervisorNik: row.assignedSupervisorUserId ? supervisorById.get(row.assignedSupervisorUserId)?.nik ?? null : null, shiftLabel: shiftLabel(row.shift), submitStatus: isOnTime(row.submittedAt, row.eventDate, row.shift as "DAY" | "NIGHT" | "MOBILE") ? "TEPAT_WAKTU" : "TERLAMBAT",
    approvalTimeliness: row.approvedAt ? (isOnTime(row.approvedAt, row.eventDate, row.shift as "DAY" | "NIGHT" | "MOBILE") ? "TEPAT_WAKTU" : "TERLAMBAT") : null,
    deadline: getReportDeadlineWita(row.eventDate, row.shift as "DAY" | "NIGHT" | "MOBILE"),
  }));
  const p5mData = p5mRows.map(row => ({
    ...row, shiftLabel: shiftLabel(row.shift),
    submitStatus: isOnTime(row.submittedAt, row.scheduleDate, row.shift as "DAY" | "NIGHT" | "MOBILE") ? "TEPAT_WAKTU" : "TERLAMBAT",
  }));
  res.json({
    period, from: range.from ?? null, to: range.to ?? null,
    metrics: {
      ftw: { submitted: ftwRows.length, onTime: ftwSubmittedOnTime.length, late: ftwRows.length - ftwSubmittedOnTime.length, percent: percent(ftwSubmittedOnTime.length, ftwRows.length) },
      p5m: { submitted: p5mRows.length, onTime: p5mSubmittedOnTime.length, late: p5mRows.length - p5mSubmittedOnTime.length, percent: percent(p5mSubmittedOnTime.length, p5mRows.length) },
      approval: { decided: decided.length, onTime: approvalOnTime.length, late: decided.length - approvalOnTime.length, percent: percent(approvalOnTime.length, decided.length), overduePending: overduePending.length, queued: queued.length },
      rejected: ftwRows.filter(row => row.approvalStatus === "REJECTED").length,
      pending: ftwRows.filter(row => row.approvalStatus === "PENDING").length,
    },
    trend, approvalLate: approvalLate.map(row => ({ ...row, shiftLabel: shiftLabel(row.shift) })),
    ftw: ftwData, p5m: p5mData, overduePending: overduePending.map(row => ({ ...row, shiftLabel: shiftLabel(row.shift) })),
    queued: queued.map(row => ({ ...row, shiftLabel: shiftLabel(row.shift) })),
    scope: actor.role === "supervisor" ? "SUPERVISOR" : "SITE",
    note: "Persentase dihitung dari laporan yang sudah disubmit. Crew yang belum melapor tetap dipantau manual oleh Admin/HSE.",
  });
});


router.delete("/report-discipline/ftw/:id", requireAccountRoles("admin"), async (req, res): Promise<void> => {
  const submissionId = String(req.params.id);
  const actor = res.locals.account as AccountSession;
  const [submission] = await db.select({
    id: ftwSubmissionsTable.id, nik: ftwSubmissionsTable.nik,
    eventDate: ftwSubmissionsTable.eventDate, shift: ftwSubmissionsTable.shift,
    approvalStatus: ftwSubmissionsTable.approvalStatus,
  }).from(ftwSubmissionsTable).where(eq(ftwSubmissionsTable.id, submissionId)).limit(1);
  if (!submission) { res.status(404).json({ error: "Riwayat FTW tidak ditemukan." }); return; }
  await db.transaction(async (tx) => {
    await tx.delete(ftwSubmissionsTable).where(eq(ftwSubmissionsTable.id, submissionId));
    await tx.insert(auditLogsTable).values({
      actorUserId: actor.id, action: "delete", entityType: "ftw_submission",
      entityId: submissionId,
      details: { nik: submission.nik, eventDate: submission.eventDate, shift: submission.shift, approvalStatus: submission.approvalStatus, source: "report_discipline" },
    });
  });
  res.json({ success: true });
});

router.delete("/report-discipline/p5m/:id", requireAccountRoles("admin"), async (req, res): Promise<void> => {
  const submissionId = String(req.params.id);
  const actor = res.locals.account as AccountSession;
  const [submission] = await db.select({
    id: p5mSubmissionsTable.id, scheduleId: p5mSubmissionsTable.scheduleId,
    supervisorUserId: p5mSubmissionsTable.supervisorUserId, shift: p5mSubmissionsTable.shift,
    scheduleDate: p5mSchedulesTable.scheduleDate,
  }).from(p5mSubmissionsTable)
    .innerJoin(p5mSchedulesTable, eq(p5mSubmissionsTable.scheduleId, p5mSchedulesTable.id))
    .where(eq(p5mSubmissionsTable.id, submissionId)).limit(1);
  if (!submission) { res.status(404).json({ error: "Riwayat P5M tidak ditemukan." }); return; }
  await db.transaction(async (tx) => {
    await tx.delete(ftwApprovalAssignmentsTable).where(eq(ftwApprovalAssignmentsTable.p5mSubmissionId, submissionId));
    await tx.delete(p5mResponsibilityCorrectionRequestsTable).where(eq(p5mResponsibilityCorrectionRequestsTable.p5mSubmissionId, submissionId));
    await tx.delete(p5mSubmissionsTable).where(eq(p5mSubmissionsTable.id, submissionId));
    await tx.insert(auditLogsTable).values({
      actorUserId: actor.id, action: "delete", entityType: "p5m_submission",
      entityId: submissionId,
      details: { scheduleId: submission.scheduleId, scheduleDate: submission.scheduleDate, shift: submission.shift, supervisorUserId: submission.supervisorUserId, source: "report_discipline" },
    });
  });
  res.json({ success: true });
});

export default router;

import { Router, type IRouter } from "express";
import { and, asc, desc, eq, gte, inArray, lte, type SQL } from "drizzle-orm";
import {
  db, p5mSchedulesTable, p5mScheduleItemsTable, p5mSubmissionsTable,
  p5mSubmissionItemsTable, auditLogsTable,
} from "../db/index.js";
import { requireAccountRoles, type AccountSession } from "../lib/account-auth.js";

const router: IRouter = Router();
const monitoringRoles = ["admin", "pjo", "supervisor", "hse"] as const;
const scheduleManagerRoles = ["admin", "pjo", "hse"] as const;
const reportingRoles = ["supervisor", "hse"] as const;

router.get("/p5m/schedules", requireAccountRoles(...monitoringRoles), async (req, res): Promise<void> => {
  const from = typeof req.query.from === "string" ? req.query.from : undefined;
  const to = typeof req.query.to === "string" ? req.query.to : undefined;
  const conditions: SQL[] = [];
  if (from) conditions.push(gte(p5mSchedulesTable.scheduleDate, from));
  if (to) conditions.push(lte(p5mSchedulesTable.scheduleDate, to));
  const rows = await db.select().from(p5mSchedulesTable)
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(p5mSchedulesTable.scheduleDate)).limit(100);
  res.json(rows);
});

router.get("/p5m/schedules/:id", requireAccountRoles(...monitoringRoles), async (req, res): Promise<void> => {
  const [schedule] = await db.select().from(p5mSchedulesTable)
    .where(eq(p5mSchedulesTable.id, String(req.params.id))).limit(1);
  if (!schedule) {
    res.status(404).json({ error: "P5M schedule not found" });
    return;
  }
  const [items, submissions] = await Promise.all([
    db.select().from(p5mScheduleItemsTable)
      .where(eq(p5mScheduleItemsTable.scheduleId, schedule.id))
      .orderBy(asc(p5mScheduleItemsTable.sequenceNo)),
    db.select().from(p5mSubmissionsTable)
      .where(eq(p5mSubmissionsTable.scheduleId, schedule.id))
      .orderBy(asc(p5mSubmissionsTable.shift), desc(p5mSubmissionsTable.submittedAt)),
  ]);
  const submissionIds = submissions.map((item: typeof p5mSubmissionsTable.$inferSelect) => item.id);
  const results = submissionIds.length
    ? await db.select().from(p5mSubmissionItemsTable)
        .where(inArray(p5mSubmissionItemsTable.submissionId, submissionIds))
    : [];
  res.json({
    ...schedule,
    items,
    submissions: submissions.map((submission: typeof p5mSubmissionsTable.$inferSelect) => ({
      ...submission,
      items: results.filter((item: typeof p5mSubmissionItemsTable.$inferSelect) => item.submissionId === submission.id),
    })),
  });
});

router.post("/p5m/schedules", requireAccountRoles(...scheduleManagerRoles), async (req, res): Promise<void> => {
  const scheduleDate = typeof req.body?.scheduleDate === "string" ? req.body.scheduleDate : "";
  const title = typeof req.body?.title === "string" && req.body.title.trim() ? req.body.title.trim() : "Jadwal P5M";
  const notes = typeof req.body?.notes === "string" ? req.body.notes.trim() : null;
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(scheduleDate) || items.length === 0 || items.length > 100) {
    res.status(400).json({ error: "Tanggal jadwal atau daftar aktivitas tidak valid" });
    return;
  }
  const normalized = items.map((item: any, index: number) => ({
    sequenceNo: index + 1,
    activityTitle: typeof item?.activityTitle === "string" ? item.activityTitle.trim() : "",
    activityDetail: typeof item?.activityDetail === "string" ? item.activityDetail.trim() : null,
    location: typeof item?.location === "string" ? item.location.trim() : null,
  }));
  if (normalized.some((item: { activityTitle: string }) => !item.activityTitle || item.activityTitle.length > 240)) {
    res.status(400).json({ error: "Setiap aktivitas wajib memiliki judul maksimal 240 karakter" });
    return;
  }
  const actor = res.locals.account as AccountSession;
  try {
    const created = await db.transaction(async (tx) => {
      const [schedule] = await tx.insert(p5mSchedulesTable).values({
        scheduleDate, title, notes, status: "published", createdBy: actor.id,
      }).returning();
      const insertedItems = await tx.insert(p5mScheduleItemsTable).values(
        normalized.map((item: { sequenceNo: number; activityTitle: string; activityDetail: string | null; location: string | null }) => ({ ...item, scheduleId: schedule.id })),
      ).returning();
      await tx.insert(auditLogsTable).values({
        actorUserId: actor.id, action: "create", entityType: "p5m_schedule",
        entityId: schedule.id, details: { scheduleDate, itemCount: insertedItems.length },
      });
      return { ...schedule, items: insertedItems };
    });
    res.status(201).json(created);
  } catch (error) {
    req.log?.error({ err: error }, "P5M schedule creation failed");
    res.status(409).json({ error: "Jadwal P5M pada tanggal tersebut sudah tersedia atau data tidak valid" });
  }
});

router.post("/p5m/submissions", requireAccountRoles(...reportingRoles), async (req, res): Promise<void> => {
  const scheduleId = typeof req.body?.scheduleId === "string" ? req.body.scheduleId : "";
  const shift = req.body?.shift;
  const lateReason = typeof req.body?.lateReason === "string" ? req.body.lateReason.trim() : "";
  const notes = typeof req.body?.notes === "string" ? req.body.notes.trim() : null;
  const submittedItems = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!scheduleId || !["DAY", "NIGHT"].includes(shift) || submittedItems.length === 0 || submittedItems.length > 100) {
    res.status(400).json({ error: "Data laporan P5M tidak valid" });
    return;
  }
  const [schedule] = await db.select().from(p5mSchedulesTable)
    .where(eq(p5mSchedulesTable.id, scheduleId)).limit(1);
  if (!schedule || schedule.status !== "published") {
    res.status(404).json({ error: "Jadwal P5M tidak ditemukan atau belum dipublikasikan" });
    return;
  }
  const items = await db.select().from(p5mScheduleItemsTable)
    .where(eq(p5mScheduleItemsTable.scheduleId, schedule.id));
  if (items.length !== submittedItems.length) {
    res.status(400).json({ error: "Semua aktivitas dalam jadwal wajib dilaporkan tepat satu kali" });
    return;
  }
  const itemById = new Map(items.map((item) => [item.id, item]));
  const normalized = submittedItems.map((item: any) => {
    const scheduleItemId = typeof item?.scheduleItemId === "string" ? item.scheduleItemId : "";
    const isCompliant = item?.isCompliant;
    const actualTitle = typeof item?.actualTitle === "string" ? item.actualTitle.trim() : "";
    return {
      scheduleItemId, isCompliant,
      actualTitle: actualTitle || null,
      notes: typeof item?.notes === "string" ? item.notes.trim() : null,
    };
  });
  const ids = new Set(normalized.map((item: { scheduleItemId: string }) => item.scheduleItemId));
  if (ids.size !== items.length || normalized.some((item: { scheduleItemId: string; isCompliant: boolean; actualTitle: string | null }) =>
    !itemById.has(item.scheduleItemId) || typeof item.isCompliant !== "boolean" ||
    (!item.isCompliant && !item.actualTitle)
  )) {
    res.status(400).json({ error: "Periksa kembali status dan aktivitas aktual setiap item" });
    return;
  }
  const today = new Date().toISOString().slice(0, 10);
  if (schedule.scheduleDate < today && !lateReason) {
    res.status(400).json({ error: "Alasan keterlambatan wajib diisi untuk laporan tanggal sebelumnya" });
    return;
  }
  const actor = res.locals.account as AccountSession;
  try {
    const result = await db.transaction(async (tx) => {
      const [submission] = await tx.insert(p5mSubmissionsTable).values({
        scheduleId, supervisorUserId: actor.id, shift, lateReason: lateReason || null, notes,
      }).returning();
      const responseItems = await tx.insert(p5mSubmissionItemsTable).values(
        normalized.map((item: { scheduleItemId: string; isCompliant: boolean; actualTitle: string | null; notes: string | null }) => ({ ...item, submissionId: submission.id })),
      ).returning();
      await tx.insert(auditLogsTable).values({
        actorUserId: actor.id, action: "submit", entityType: "p5m_submission",
        entityId: submission.id, details: { scheduleId, shift, itemCount: responseItems.length },
      });
      return { ...submission, items: responseItems };
    });
    res.status(201).json(result);
  } catch (error) {
    req.log?.error({ err: error }, "P5M submission failed");
    res.status(409).json({ error: "Laporan untuk jadwal dan shift ini sudah dikirim atau data tidak valid" });
  }
});

export default router;

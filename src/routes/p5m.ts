import { Router, type IRouter } from "express";
import ExcelJS from "exceljs";
import { and, asc, count, desc, eq, gte, ilike, inArray, lte, or, sql, type SQL } from "drizzle-orm";
import {
  db, p5mSchedulesTable, p5mScheduleItemsTable, p5mSubmissionsTable,
  p5mSubmissionItemsTable, auditLogsTable, userAccountsTable, teamMembersTable,
  reportLateRequestsTable, ftwApprovalAssignmentsTable, ftwSubmissionsTable, p5mResponsibilityCorrectionRequestsTable, userNotificationsTable,
} from "../db/index.js";
import { requireAccountRoles, type AccountSession } from "../lib/account-auth.js";
import { getReportDeadlineWita, isWithinReportDeadline, type ReportShift } from "../lib/report-deadlines.js";

const router: IRouter = Router();
const monitoringRoles = ["admin", "pjo", "supervisor"] as const;
const scheduleManagerRoles = ["admin"] as const;
const reportingRoles = ["admin", "pjo", "supervisor"] as const;

router.get("/p5m/schedules", requireAccountRoles(...monitoringRoles), async (req, res): Promise<void> => {
  const from = typeof req.query.from === "string" ? req.query.from : undefined;
  const to = typeof req.query.to === "string" ? req.query.to : undefined;
  const conditions: SQL[] = [];
  if (from) conditions.push(gte(p5mSchedulesTable.scheduleDate, from));
  if (to) conditions.push(lte(p5mSchedulesTable.scheduleDate, to));
  const rows = await db.select().from(p5mSchedulesTable)
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(asc(p5mSchedulesTable.scheduleDate)).limit(500);
  const scheduleIds = rows.map(row => row.id);
  const items = scheduleIds.length ? await db.select().from(p5mScheduleItemsTable)
    .where(inArray(p5mScheduleItemsTable.scheduleId, scheduleIds))
    .orderBy(asc(p5mScheduleItemsTable.sequenceNo)) : [];
  res.json(rows.map(row => ({ ...row, items: items.filter(item => item.scheduleId === row.id) })));
});

router.get("/p5m/reports/export", requireAccountRoles("admin", "pjo"), async (req, res): Promise<void> => {
  const from = typeof req.query.from === "string" ? req.query.from : undefined;
  const to = typeof req.query.to === "string" ? req.query.to : undefined;
  const shift = typeof req.query.shift === "string" ? req.query.shift : undefined;
  const nik = typeof req.query.nik === "string" ? req.query.nik : undefined;
  const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 120) : "";
  const conditions: SQL[] = [];
  if (from) conditions.push(gte(p5mSchedulesTable.scheduleDate, from));
  if (to) conditions.push(lte(p5mSchedulesTable.scheduleDate, to));
  if (shift && ["DAY", "NIGHT", "MOBILE"].includes(shift)) conditions.push(eq(p5mSubmissionsTable.shift, shift));
  if (nik && nik !== "ALL") conditions.push(eq(userAccountsTable.nik, nik));
  if (search) {
    const pattern = "%" + search + "%";
    conditions.push(or(ilike(teamMembersTable.name, pattern), ilike(userAccountsTable.nik, pattern), ilike(p5mSchedulesTable.title, pattern), ilike(p5mSubmissionsTable.shift, pattern), ilike(p5mSubmissionsTable.notes, pattern), ilike(p5mSubmissionsTable.lateReason, pattern))!);
  }
  const rows = await db.select({
    id: p5mSubmissionsTable.id, scheduleDate: p5mSchedulesTable.scheduleDate,
    scheduleTitle: p5mSchedulesTable.title, shift: p5mSubmissionsTable.shift,
    submittedAt: p5mSubmissionsTable.submittedAt, lateReason: p5mSubmissionsTable.lateReason,
    generalNotes: p5mSubmissionsTable.notes, nik: userAccountsTable.nik,
    supervisorName: teamMembersTable.name,
  }).from(p5mSubmissionsTable)
    .innerJoin(p5mSchedulesTable, eq(p5mSubmissionsTable.scheduleId, p5mSchedulesTable.id))
    .innerJoin(userAccountsTable, eq(p5mSubmissionsTable.supervisorUserId, userAccountsTable.id))
    .leftJoin(teamMembersTable, eq(userAccountsTable.nik, teamMembersTable.nik))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(p5mSchedulesTable.scheduleDate), desc(p5mSubmissionsTable.submittedAt))
    .limit(10000);
  const ids = rows.map(row => row.id);
  const details = ids.length ? await db.select().from(p5mSubmissionItemsTable)
    .where(inArray(p5mSubmissionItemsTable.submissionId, ids)) : [];
  const itemIds = [...new Set(details.map(row => row.scheduleItemId))];
  const plans = itemIds.length ? await db.select().from(p5mScheduleItemsTable)
    .where(inArray(p5mScheduleItemsTable.id, itemIds)) : [];
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Zero Harm 2.0 - PT Minergo Visi Maxima";
  workbook.created = new Date();
  const sheet = workbook.addWorksheet("Laporan P5M", { views: [{ state: "frozen", ySplit: 1 }] });
  sheet.columns = [
    { header: "Tanggal", key: "date", width: 14 },
    { header: "Shift", key: "shift", width: 16 },
    { header: "NIK Pengawas", key: "nik", width: 18 },
    { header: "Nama Pengawas", key: "name", width: 28 },
    { header: "Waktu Laporan", key: "submittedAt", width: 22 },
    { header: "Judul Jadwal", key: "scheduleTitle", width: 24 },
    { header: "Tema Plan", key: "plan", width: 42 },
    { header: "Tema Aktual", key: "actual", width: 42 },
    { header: "Status", key: "status", width: 16 },
    { header: "Keterangan Tema", key: "itemNotes", width: 32 },
    { header: "Alasan Keterlambatan", key: "lateReason", width: 32 },
    { header: "Catatan Umum", key: "generalNotes", width: 32 },
  ];
  sheet.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
  sheet.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF17365D" } };
  for (const row of rows) {
    const reportItems = details.filter(item => item.submissionId === row.id);
    for (const item of reportItems) {
      sheet.addRow({
        date: row.scheduleDate,
        shift: row.shift === "DAY" ? "Shift 1" : row.shift === "NIGHT" ? "Shift 2" : "Tim Mobile",
        nik: row.nik ?? "-",
        name: row.supervisorName ?? "Nama tidak ditemukan",
        submittedAt: new Date(row.submittedAt).toLocaleString("id-ID", { timeZone: "Asia/Makassar" }),
        scheduleTitle: row.scheduleTitle,
        plan: plans.find(plan => plan.id === item.scheduleItemId)?.activityTitle ?? "-",
        actual: item.actualTitle ?? "-",
        status: item.isCompliant ? "Sesuai" : "Tidak sesuai",
        itemNotes: item.notes ?? "",
        lateReason: row.lateReason ?? "",
        generalNotes: row.generalNotes ?? "",
      });
    }
  }
  sheet.autoFilter = { from: "A1", to: "L1" };
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber > 1) row.alignment = { vertical: "top", wrapText: true };
  });
  const buffer = await workbook.xlsx.writeBuffer();
  const fileDate = new Date().toISOString().slice(0, 10);
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="Laporan_P5M_${fileDate}.xlsx"`);
  res.status(200).send(Buffer.from(buffer));
});

router.get("/p5m/reports", requireAccountRoles(...monitoringRoles), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const from = typeof req.query.from === "string" ? req.query.from : undefined;
  const to = typeof req.query.to === "string" ? req.query.to : undefined;
  const shift = typeof req.query.shift === "string" ? req.query.shift : undefined;
  const supervisorNik = typeof req.query.nik === "string" ? req.query.nik : undefined;
  const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 120) : "";
  const page = Math.max(1, Number.parseInt(String(req.query.page ?? "1"), 10) || 1);
  const pageSize = Math.min(50, Math.max(1, Number.parseInt(String(req.query.pageSize ?? "10"), 10) || 10));
  const conditions: SQL[] = [];
  if (from) conditions.push(gte(p5mSchedulesTable.scheduleDate, from));
  if (to) conditions.push(lte(p5mSchedulesTable.scheduleDate, to));
  if (shift && ["DAY", "NIGHT", "MOBILE"].includes(shift)) conditions.push(eq(p5mSubmissionsTable.shift, shift));
  if (actor.role === "supervisor") conditions.push(eq(p5mSubmissionsTable.supervisorUserId, actor.id));
  else if (supervisorNik) conditions.push(eq(userAccountsTable.nik, supervisorNik));
  if (search) {
    const pattern = "%" + search + "%";
    conditions.push(or(
      ilike(teamMembersTable.name, pattern),
      ilike(userAccountsTable.nik, pattern),
      ilike(p5mSchedulesTable.title, pattern),
      ilike(p5mSubmissionsTable.shift, pattern),
      ilike(p5mSubmissionsTable.notes, pattern),
      ilike(p5mSubmissionsTable.lateReason, pattern),
      sql<boolean>`EXISTS (SELECT 1 FROM p5m_submission_items psi WHERE psi.submission_id = ${p5mSubmissionsTable.id} AND (lower(CASE WHEN psi.is_compliant THEN 'sesuai' ELSE 'tidak sesuai' END) LIKE lower(${pattern}) OR lower(coalesce(psi.actual_title, '')) LIKE lower(${pattern}) OR lower(coalesce(psi.notes, '')) LIKE lower(${pattern})))`,
      sql<boolean>`${p5mSchedulesTable.scheduleDate}::text ILIKE ${pattern}`,
    )!);
  }

  const supervisorConditions: SQL[] = [];
  if (from) supervisorConditions.push(gte(p5mSchedulesTable.scheduleDate, from));
  if (to) supervisorConditions.push(lte(p5mSchedulesTable.scheduleDate, to));
  if (shift && ["DAY", "NIGHT", "MOBILE"].includes(shift)) supervisorConditions.push(eq(p5mSubmissionsTable.shift, shift));

  const [totalRows, summaryRows, trendRows, supervisorRows] = await Promise.all([
    db.select({ total: count() }).from(p5mSubmissionsTable)
      .innerJoin(p5mSchedulesTable, eq(p5mSubmissionsTable.scheduleId, p5mSchedulesTable.id))
      .innerJoin(userAccountsTable, eq(p5mSubmissionsTable.supervisorUserId, userAccountsTable.id))
      .leftJoin(teamMembersTable, eq(userAccountsTable.nik, teamMembersTable.nik))
      .where(conditions.length ? and(...conditions) : undefined),
    db.select({
      totalItems: count(p5mSubmissionItemsTable.id),
      compliant: sql<number>`coalesce(sum(case when ${p5mSubmissionItemsTable.isCompliant} then 1 else 0 end), 0)`,
      nonCompliant: sql<number>`coalesce(sum(case when ${p5mSubmissionItemsTable.isCompliant} then 0 else 1 end), 0)`,
    }).from(p5mSubmissionsTable)
      .innerJoin(p5mSchedulesTable, eq(p5mSubmissionsTable.scheduleId, p5mSchedulesTable.id))
      .innerJoin(userAccountsTable, eq(p5mSubmissionsTable.supervisorUserId, userAccountsTable.id))
      .leftJoin(teamMembersTable, eq(userAccountsTable.nik, teamMembersTable.nik))
      .leftJoin(p5mSubmissionItemsTable, eq(p5mSubmissionItemsTable.submissionId, p5mSubmissionsTable.id))
      .where(conditions.length ? and(...conditions) : undefined),
    db.select({
      date: p5mSchedulesTable.scheduleDate,
      totalItems: count(p5mSubmissionItemsTable.id),
      compliant: sql<number>`coalesce(sum(case when ${p5mSubmissionItemsTable.isCompliant} then 1 else 0 end), 0)`,
    }).from(p5mSubmissionsTable)
      .innerJoin(p5mSchedulesTable, eq(p5mSubmissionsTable.scheduleId, p5mSchedulesTable.id))
      .innerJoin(userAccountsTable, eq(p5mSubmissionsTable.supervisorUserId, userAccountsTable.id))
      .leftJoin(teamMembersTable, eq(userAccountsTable.nik, teamMembersTable.nik))
      .leftJoin(p5mSubmissionItemsTable, eq(p5mSubmissionItemsTable.submissionId, p5mSubmissionsTable.id))
      .where(conditions.length ? and(...conditions) : undefined)
      .groupBy(p5mSchedulesTable.scheduleDate)
      .orderBy(p5mSchedulesTable.scheduleDate),
    db.selectDistinct({ nik: userAccountsTable.nik, name: teamMembersTable.name })
      .from(p5mSubmissionsTable)
      .innerJoin(p5mSchedulesTable, eq(p5mSubmissionsTable.scheduleId, p5mSchedulesTable.id))
      .innerJoin(userAccountsTable, eq(p5mSubmissionsTable.supervisorUserId, userAccountsTable.id))
      .leftJoin(teamMembersTable, eq(userAccountsTable.nik, teamMembersTable.nik))
      .where(supervisorConditions.length ? and(...supervisorConditions) : undefined)
      .orderBy(teamMembersTable.name),
  ]);

  const total = Number(totalRows[0]?.total ?? 0);
  const summary = {
    totalItems: Number(summaryRows[0]?.totalItems ?? 0),
    compliant: Number(summaryRows[0]?.compliant ?? 0),
    nonCompliant: Number(summaryRows[0]?.nonCompliant ?? 0),
  };
  const rows = await db.select({
    id: p5mSubmissionsTable.id,
    scheduleId: p5mSubmissionsTable.scheduleId,
    scheduleDate: p5mSchedulesTable.scheduleDate,
    scheduleTitle: p5mSchedulesTable.title,
    shift: p5mSubmissionsTable.shift,
    submittedAt: p5mSubmissionsTable.submittedAt,
    lateReason: p5mSubmissionsTable.lateReason,
    generalNotes: p5mSubmissionsTable.notes,
    supervisorUserId: p5mSubmissionsTable.supervisorUserId,
    nik: userAccountsTable.nik,
    supervisorName: teamMembersTable.name,
  }).from(p5mSubmissionsTable)
    .innerJoin(p5mSchedulesTable, eq(p5mSubmissionsTable.scheduleId, p5mSchedulesTable.id))
    .innerJoin(userAccountsTable, eq(p5mSubmissionsTable.supervisorUserId, userAccountsTable.id))
    .leftJoin(teamMembersTable, eq(userAccountsTable.nik, teamMembersTable.nik))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(p5mSchedulesTable.scheduleDate), desc(p5mSubmissionsTable.submittedAt))
    .limit(pageSize).offset((page - 1) * pageSize);

  const ids = rows.map(row => row.id);
  const details = ids.length ? await db.select().from(p5mSubmissionItemsTable)
    .where(inArray(p5mSubmissionItemsTable.submissionId, ids)) : [];
  const scheduleItemIds = [...new Set(details.map(row => row.scheduleItemId))];
  const plans = scheduleItemIds.length ? await db.select().from(p5mScheduleItemsTable)
    .where(inArray(p5mScheduleItemsTable.id, scheduleItemIds)) : [];
  const submissions = rows.map(row => {
    const items = details.filter(item => item.submissionId === row.id).map(item => ({
      ...item,
      planTitle: plans.find(plan => plan.id === item.scheduleItemId)?.activityTitle ?? "-",
    }));
    return {
      ...row,
      supervisorName: row.supervisorName ?? "Nama tidak ditemukan",
      punctualityStatus: (() => { const deadline = getReportDeadlineWita(row.scheduleDate, row.shift as ReportShift); return deadline && new Date(row.submittedAt).getTime() <= deadline.getTime() ? "ON_TIME" : "LATE"; })(),
      items,
      compliantCount: items.filter(item => item.isCompliant).length,
      nonCompliantCount: items.filter(item => !item.isCompliant).length,
    };
  });
  res.json({
    data: submissions, total, page, pageSize,
    totalPages: Math.ceil(total / pageSize), summary,
    supervisors: supervisorRows.filter(row => row.nik).map(row => ({ nik: row.nik!, name: row.name ?? "Nama tidak ditemukan" })),
    trend: trendRows.map(row => ({
      date: row.date,
      percent: Number(row.totalItems) ? Math.round(Number(row.compliant) / Number(row.totalItems) * 100) : 0,
    })),
  });
});

router.get("/p5m/schedules/:id", requireAccountRoles(...monitoringRoles), async (req, res): Promise<void> => {
  const [schedule] = await db.select().from(p5mSchedulesTable)
    .where(eq(p5mSchedulesTable.id, String(req.params.id))).limit(1);
  if (!schedule) { res.status(404).json({ error: "P5M schedule not found" }); return; }
  const actor = res.locals.account as AccountSession;
  const [items, allSubmissions] = await Promise.all([
    db.select().from(p5mScheduleItemsTable)
      .where(eq(p5mScheduleItemsTable.scheduleId, schedule.id))
      .orderBy(asc(p5mScheduleItemsTable.sequenceNo)),
    db.select({
      id: p5mSubmissionsTable.id,
      supervisorUserId: p5mSubmissionsTable.supervisorUserId,
      shift: p5mSubmissionsTable.shift,
      submittedAt: p5mSubmissionsTable.submittedAt,
      nik: userAccountsTable.nik,
      supervisorName: teamMembersTable.name,
    }).from(p5mSubmissionsTable)
      .innerJoin(userAccountsTable, eq(p5mSubmissionsTable.supervisorUserId, userAccountsTable.id))
      .leftJoin(teamMembersTable, eq(userAccountsTable.nik, teamMembersTable.nik))
      .where(eq(p5mSubmissionsTable.scheduleId, schedule.id))
      .orderBy(desc(p5mSubmissionsTable.submittedAt)),
  ]);
  const allSubmissionIds = allSubmissions.map(row => row.id);
  const actualRows = allSubmissionIds.length ? await db.select({
    submissionId: p5mSubmissionItemsTable.submissionId,
    actualTitle: p5mSubmissionItemsTable.actualTitle,
  }).from(p5mSubmissionItemsTable)
    .where(inArray(p5mSubmissionItemsTable.submissionId, allSubmissionIds))
    .orderBy(asc(p5mSubmissionItemsTable.createdAt)) : [];
  const actualTitlesBySubmission = new Map<string, string[]>();
  for (const row of actualRows) {
    const values = actualTitlesBySubmission.get(row.submissionId) ?? [];
    if (row.actualTitle && !values.includes(row.actualTitle)) values.push(row.actualTitle);
    actualTitlesBySubmission.set(row.submissionId, values);
  }
  const ownSubmissionIds = allSubmissions.filter(row => actor.role !== "supervisor" || row.supervisorUserId === actor.id).map(row => row.id);
  const ownSubmissions = ownSubmissionIds.length ? await db.select().from(p5mSubmissionsTable)
    .where(inArray(p5mSubmissionsTable.id, ownSubmissionIds)) : [];
  const results = ownSubmissionIds.length ? await db.select().from(p5mSubmissionItemsTable)
    .where(inArray(p5mSubmissionItemsTable.submissionId, ownSubmissionIds)) : [];
  res.json({
    ...schedule,
    items,
    shiftLocks: allSubmissions.map(row => ({
      shift: row.shift, nik: row.nik, supervisorName: row.supervisorName ?? "Nama tidak ditemukan",
      submittedAt: row.submittedAt,
      actualTitle: actualTitlesBySubmission.get(row.id)?.join(" · ") ?? null,
    })),
    submissions: ownSubmissions.map(submission => ({
      ...submission,
      items: results.filter(item => item.submissionId === submission.id),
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


router.put("/p5m/schedules/:id", requireAccountRoles(...scheduleManagerRoles), async (req, res): Promise<void> => {
  const scheduleId = String(req.params.id);
  const scheduleDate = typeof req.body?.scheduleDate === "string" ? req.body.scheduleDate : "";
  const title = typeof req.body?.title === "string" && req.body.title.trim() ? req.body.title.trim() : "Jadwal P5M";
  const notes = typeof req.body?.notes === "string" ? req.body.notes.trim() : null;
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(scheduleDate) || items.length === 0 || items.length > 100) {
    res.status(400).json({ error: "Tanggal jadwal atau daftar tema tidak valid" }); return;
  }
  const normalized = items.map((item: any, index: number) => ({
    sequenceNo: index + 1,
    activityTitle: typeof item?.activityTitle === "string" ? item.activityTitle.trim() : "",
    activityDetail: typeof item?.activityDetail === "string" ? item.activityDetail.trim() : null,
    location: typeof item?.location === "string" ? item.location.trim() : null,
  }));
  if (normalized.some((item: { activityTitle: string }) => !item.activityTitle || item.activityTitle.length > 240)) {
    res.status(400).json({ error: "Setiap tema wajib memiliki judul maksimal 240 karakter" }); return;
  }
  try {
    const updated = await db.transaction(async (tx) => {
      const [existing] = await tx.select().from(p5mSchedulesTable).where(eq(p5mSchedulesTable.id, scheduleId)).limit(1);
      if (!existing) throw new Error("NOT_FOUND");
      const [reports] = await tx.select({ id: p5mSubmissionsTable.id }).from(p5mSubmissionsTable).where(eq(p5mSubmissionsTable.scheduleId, scheduleId)).limit(1);
      if (reports) throw new Error("HAS_REPORTS");
      const [schedule] = await tx.update(p5mSchedulesTable).set({ scheduleDate, title, notes, updatedAt: new Date() }).where(eq(p5mSchedulesTable.id, scheduleId)).returning();
      await tx.delete(p5mScheduleItemsTable).where(eq(p5mScheduleItemsTable.scheduleId, scheduleId));
      const insertedItems = await tx.insert(p5mScheduleItemsTable).values(normalized.map((item: any) => ({ ...item, scheduleId }))).returning();
      const actor = res.locals.account as AccountSession;
      await tx.insert(auditLogsTable).values({ actorUserId: actor.id, action: "update", entityType: "p5m_schedule", entityId: scheduleId, details: { scheduleDate, itemCount: insertedItems.length } });
      return { ...schedule, items: insertedItems };
    });
    res.json(updated);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    res.status(message === "NOT_FOUND" ? 404 : message === "HAS_REPORTS" ? 409 : 400).json({ error: message === "NOT_FOUND" ? "Jadwal tidak ditemukan" : message === "HAS_REPORTS" ? "Jadwal sudah memiliki laporan dan tidak dapat diubah. Buat revisi jadwal baru." : "Gagal memperbarui jadwal P5M" });
  }
});

router.post("/p5m/schedules/import/progress", requireAccountRoles(...scheduleManagerRoles), async (req, res): Promise<void> => {
  const rows = Array.isArray(req.body?.schedules) ? req.body.schedules : [];
  if (!rows.length || rows.length > 500) { res.status(400).json({ error: "Data import kosong atau melebihi 500 tanggal" }); return; }
  const normalizedRows = rows.map((row: any) => ({
    scheduleDate: typeof row?.scheduleDate === "string" ? row.scheduleDate : "",
    title: typeof row?.title === "string" && row.title.trim() ? row.title.trim() : "Jadwal P5M",
    notes: typeof row?.notes === "string" ? row.notes.trim() : null,
    activityTitle: typeof row?.activityTitle === "string" ? row.activityTitle.trim() : "",
  }));
  if (normalizedRows.some((row: any) => !/^\d{4}-\d{2}-\d{2}$/.test(row.scheduleDate) || !row.activityTitle || row.activityTitle.length > 240) ||
      new Set(normalizedRows.map((row: any) => row.scheduleDate)).size !== normalizedRows.length) {
    res.status(400).json({ error: "Pastikan setiap tanggal unik, valid, dan memiliki satu judul tema" }); return;
  }

  res.status(200);
  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();
  const sendProgress = (payload: Record<string, unknown>) => res.write(JSON.stringify(payload) + "\n");
  const actor = res.locals.account as AccountSession;
  sendProgress({ type: "progress", phase: "processing", processed: 0, total: normalizedRows.length, created: 0, updated: 0, skipped: 0 });

  try {
    const result = await db.transaction(async (tx) => {
      let created = 0; let updated = 0; let skipped = 0;
      for (let index = 0; index < normalizedRows.length; index++) {
        const row = normalizedRows[index]!;
        const [existing] = await tx.select().from(p5mSchedulesTable).where(eq(p5mSchedulesTable.scheduleDate, row.scheduleDate)).limit(1);
        if (existing) {
          const [reports] = await tx.select({ id: p5mSubmissionsTable.id }).from(p5mSubmissionsTable).where(eq(p5mSubmissionsTable.scheduleId, existing.id)).limit(1);
          if (reports) { skipped++; }
          else {
            await tx.update(p5mSchedulesTable).set({ title: row.title, notes: row.notes, status: "published", updatedAt: new Date() }).where(eq(p5mSchedulesTable.id, existing.id));
            await tx.delete(p5mScheduleItemsTable).where(eq(p5mScheduleItemsTable.scheduleId, existing.id));
            await tx.insert(p5mScheduleItemsTable).values({ scheduleId: existing.id, sequenceNo: 1, activityTitle: row.activityTitle });
            updated++;
          }
        } else {
          const [schedule] = await tx.insert(p5mSchedulesTable).values({ scheduleDate: row.scheduleDate, title: row.title, notes: row.notes, status: "published", createdBy: actor.id }).returning();
          await tx.insert(p5mScheduleItemsTable).values({ scheduleId: schedule.id, sequenceNo: 1, activityTitle: row.activityTitle });
          created++;
        }
        sendProgress({ type: "progress", phase: "processing", processed: index + 1, total: normalizedRows.length, created, updated, skipped });
      }
      await tx.insert(auditLogsTable).values({ actorUserId: actor.id, action: "import", entityType: "p5m_schedule", details: { total: normalizedRows.length, created, updated, skipped } });
      return { total: normalizedRows.length, created, updated, skipped };
    });
    sendProgress({ type: "complete", ...result });
  } catch (error) {
    req.log?.error({ err: error }, "P5M schedule progress import failed");
    sendProgress({ type: "error", error: "Import jadwal P5M gagal diproses. Tidak ada perubahan yang disimpan." });
  } finally {
    res.end();
  }
});

router.post("/p5m/schedules/import", requireAccountRoles(...scheduleManagerRoles), async (req, res): Promise<void> => {
  const rows = Array.isArray(req.body?.schedules) ? req.body.schedules : [];
  if (!rows.length || rows.length > 500) { res.status(400).json({ error: "Data import kosong atau melebihi 500 tanggal" }); return; }
  const normalizedRows = rows.map((row: any) => ({
    scheduleDate: typeof row?.scheduleDate === "string" ? row.scheduleDate : "",
    title: typeof row?.title === "string" && row.title.trim() ? row.title.trim() : "Jadwal P5M",
    notes: typeof row?.notes === "string" ? row.notes.trim() : null,
    activityTitle: typeof row?.activityTitle === "string" ? row.activityTitle.trim() : "",
  }));
  if (normalizedRows.some((row: any) => !/^\d{4}-\d{2}-\d{2}$/.test(row.scheduleDate) || !row.activityTitle || row.activityTitle.length > 240) ||
      new Set(normalizedRows.map((row: any) => row.scheduleDate)).size !== normalizedRows.length) {
    res.status(400).json({ error: "Pastikan setiap tanggal unik, valid, dan memiliki satu judul tema" }); return;
  }
  const actor = res.locals.account as AccountSession;
  try {
    const result = await db.transaction(async (tx) => {
      let created = 0; let updated = 0; let skipped = 0;
      for (const row of normalizedRows) {
        const [existing] = await tx.select().from(p5mSchedulesTable).where(eq(p5mSchedulesTable.scheduleDate, row.scheduleDate)).limit(1);
        if (existing) {
          const [reports] = await tx.select({ id: p5mSubmissionsTable.id }).from(p5mSubmissionsTable).where(eq(p5mSubmissionsTable.scheduleId, existing.id)).limit(1);
          if (reports) { skipped++; continue; }
          await tx.update(p5mSchedulesTable).set({ title: row.title, notes: row.notes, status: "published", updatedAt: new Date() }).where(eq(p5mSchedulesTable.id, existing.id));
          await tx.delete(p5mScheduleItemsTable).where(eq(p5mScheduleItemsTable.scheduleId, existing.id));
          await tx.insert(p5mScheduleItemsTable).values({ scheduleId: existing.id, sequenceNo: 1, activityTitle: row.activityTitle });
          updated++;
        } else {
          const [schedule] = await tx.insert(p5mSchedulesTable).values({ scheduleDate: row.scheduleDate, title: row.title, notes: row.notes, status: "published", createdBy: actor.id }).returning();
          await tx.insert(p5mScheduleItemsTable).values({ scheduleId: schedule.id, sequenceNo: 1, activityTitle: row.activityTitle });
          created++;
        }
      }
      await tx.insert(auditLogsTable).values({ actorUserId: actor.id, action: "import", entityType: "p5m_schedule", details: { total: normalizedRows.length, created, updated, skipped } });
      return { total: normalizedRows.length, created, updated, skipped };
    });
    res.json(result);
  } catch (error) {
    req.log?.error({ err: error }, "P5M schedule import failed");
    res.status(400).json({ error: "Import jadwal P5M gagal diproses" });
  }
});

router.patch("/p5m/schedules/:id/archive", requireAccountRoles(...scheduleManagerRoles), async (req, res): Promise<void> => {
  const scheduleId = String(req.params.id);
  const [schedule] = await db.update(p5mSchedulesTable).set({ status: "archived", updatedAt: new Date() }).where(eq(p5mSchedulesTable.id, scheduleId)).returning();
  if (!schedule) { res.status(404).json({ error: "Jadwal tidak ditemukan" }); return; }
  const actor = res.locals.account as AccountSession;
  await db.insert(auditLogsTable).values({ actorUserId: actor.id, action: "archive", entityType: "p5m_schedule", entityId: scheduleId, details: { scheduleDate: schedule.scheduleDate } });
  res.json(schedule);
});

router.post("/p5m/submissions", requireAccountRoles(...reportingRoles), async (req, res): Promise<void> => {
  const scheduleId = typeof req.body?.scheduleId === "string" ? req.body.scheduleId : "";
  const shift = req.body?.shift as "DAY" | "NIGHT" | "MOBILE";
  const lateReason = typeof req.body?.lateReason === "string" ? req.body.lateReason.trim() : "";
  const notes = typeof req.body?.notes === "string" ? req.body.notes.trim() : null;
  const submittedItems = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!scheduleId || !["DAY", "NIGHT", "MOBILE"].includes(shift) || submittedItems.length === 0 || submittedItems.length > 100) {
    res.status(400).json({ error: "Data laporan P5M tidak valid" }); return;
  }
  const [schedule] = await db.select().from(p5mSchedulesTable)
    .where(eq(p5mSchedulesTable.id, scheduleId)).limit(1);
  if (!schedule || schedule.status !== "published") {
    res.status(404).json({ error: "Jadwal P5M tidak ditemukan atau belum dipublikasikan" }); return;
  }
  const items = await db.select().from(p5mScheduleItemsTable).where(eq(p5mScheduleItemsTable.scheduleId, schedule.id));
  if (items.length !== submittedItems.length) {
    res.status(400).json({ error: "Semua aktivitas dalam jadwal wajib dilaporkan tepat satu kali" }); return;
  }
  const itemById = new Map(items.map(item => [item.id, item]));
  const normalized = submittedItems.map((item: any) => ({
    scheduleItemId: typeof item?.scheduleItemId === "string" ? item.scheduleItemId : "",
    isCompliant: item?.isCompliant,
    actualTitle: typeof item?.actualTitle === "string" ? item.actualTitle.trim() || null : null,
    notes: typeof item?.notes === "string" ? item.notes.trim() || null : null,
  }));
  const ids = new Set(normalized.map((item: { scheduleItemId: string }) => item.scheduleItemId));
  if (ids.size !== items.length || normalized.some((item: { scheduleItemId: string; isCompliant: boolean; actualTitle: string | null }) =>
    !itemById.has(item.scheduleItemId) || typeof item.isCompliant !== "boolean" || (!item.isCompliant && !item.actualTitle)
  )) {
    res.status(400).json({ error: "Periksa kembali status dan aktivitas aktual setiap item" }); return;
  }
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Makassar" });
  const actor = res.locals.account as AccountSession;
  if (schedule.scheduleDate < today && !lateReason) {
    res.status(400).json({ error: "Alasan keterlambatan wajib diisi untuk laporan tanggal sebelumnya" }); return;
  }
  if (!isWithinReportDeadline(schedule.scheduleDate, shift) && !lateReason) {
    res.status(400).json({ error: "Alasan keterlambatan wajib diisi setelah batas H+2 jam." }); return;
  }
  const requestedCoverage: Array<"DAY" | "NIGHT" | "MOBILE"> = Array.isArray(req.body?.approvalCoverage)
    ? req.body.approvalCoverage.filter((value: unknown): value is "DAY" | "NIGHT" | "MOBILE" => value === "DAY" || value === "NIGHT" || value === "MOBILE")
    : [shift];
  const allowedCoverage: Array<"DAY" | "NIGHT" | "MOBILE"> = shift === "DAY" ? ["DAY", "MOBILE"] : [shift];
  const approvalCoverage: Array<"DAY" | "NIGHT" | "MOBILE"> = [...new Set(requestedCoverage)];
  if (approvalCoverage.length === 0 || approvalCoverage.some(value => !allowedCoverage.includes(value))) {
    res.status(400).json({ error: "Cakupan approval FTW tidak valid untuk shift P5M ini" }); return;
  }
  const getExistingLock = async () => {
    const [existing] = await db.select({
      nik: userAccountsTable.nik, supervisorName: teamMembersTable.name,
      submittedAt: p5mSubmissionsTable.submittedAt, shift: p5mSubmissionsTable.shift,
    }).from(p5mSubmissionsTable)
      .innerJoin(userAccountsTable, eq(p5mSubmissionsTable.supervisorUserId, userAccountsTable.id))
      .leftJoin(teamMembersTable, eq(userAccountsTable.nik, teamMembersTable.nik))
      .where(and(eq(p5mSubmissionsTable.scheduleId, scheduleId), eq(p5mSubmissionsTable.shift, shift)))
      .limit(1);
    return existing;
  };
  const existing = await getExistingLock();
  if (existing) {
    res.status(409).json({
      code: "P5M_SHIFT_ALREADY_SUBMITTED",
      error: "Laporan P5M untuk tanggal dan shift ini sudah dibuat.",
      conflict: {
        date: schedule.scheduleDate, shift,
        supervisorName: existing.supervisorName ?? "Nama tidak ditemukan",
        nik: existing.nik, submittedAt: existing.submittedAt,
        title: schedule.title,
      },
    });
    return;
  }
  try {
    const result = await db.transaction(async tx => {
      const [submission] = await tx.insert(p5mSubmissionsTable).values({
        scheduleId, supervisorUserId: actor.id, shift, lateReason: lateReason || null, notes,
      }).returning();
      if (actor.role === "supervisor") {
        for (const coverageShift of approvalCoverage) {
          await tx.insert(ftwApprovalAssignmentsTable).values({
            eventDate: schedule.scheduleDate, shift: coverageShift,
            supervisorUserId: actor.id, p5mSubmissionId: submission.id, assignedBy: actor.id,
          });
          const newlyAssigned = await tx.update(ftwSubmissionsTable).set({
            approvalStatus: "PENDING", assignedSupervisorUserId: actor.id,
          }).where(and(
            eq(ftwSubmissionsTable.eventDate, schedule.scheduleDate),
            eq(ftwSubmissionsTable.shift, coverageShift),
            eq(ftwSubmissionsTable.approvalStatus, "QUEUED"),
          )).returning({ id: ftwSubmissionsTable.id, userId: ftwSubmissionsTable.userId, nik: ftwSubmissionsTable.nik });
          const assignedNiks = [...new Set(newlyAssigned.map(item => item.nik))];
          const assignedMembers = assignedNiks.length ? await tx.select({
            nik: teamMembersTable.nik,
            name: teamMembersTable.name,
          }).from(teamMembersTable).where(inArray(teamMembersTable.nik, assignedNiks)) : [];
          const shiftLabel = coverageShift === "DAY" ? "Shift 1" : coverageShift === "MOBILE" ? "Tim Mobile" : "Shift 2";
          for (const ftw of newlyAssigned) {
            const personnelName = assignedMembers.find(member => member.nik === ftw.nik)?.name ?? "Personel";
            await tx.insert(userNotificationsTable).values([
              {
                userId: ftw.userId, type: "FTW_WAITING_APPROVAL",
                title: "FTW menunggu approval",
                message: `P5M untuk tanggal ${schedule.scheduleDate} · ${shiftLabel} sudah dikirim. FTW Anda sekarang menunggu approval Pengawas.`,
                entityType: "ftw_submission", entityId: ftw.id,
              },
              {
                userId: actor.id, type: "FTW_NEW_QUEUE",
                title: "FTW baru dalam antrean approval",
                message: `FTW dari ${personnelName} tanggal ${schedule.scheduleDate} · ${shiftLabel} masuk ke antrean approval Anda.`,
                entityType: "ftw_submission", entityId: ftw.id,
              },
            ]);
          }
        }
      }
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
    // The database unique constraint is the final guard against concurrent submissions.
    const conflict = await getExistingLock();
    if (conflict) {
      res.status(409).json({
        code: "P5M_SHIFT_ALREADY_SUBMITTED",
        error: "Laporan P5M untuk tanggal dan shift ini sudah dibuat.",
        conflict: {
          date: schedule.scheduleDate, shift,
          supervisorName: conflict.supervisorName ?? "Nama tidak ditemukan",
          nik: conflict.nik, submittedAt: conflict.submittedAt, title: schedule.title,
        },
      });
      return;
    }
    res.status(409).json({ error: "Laporan P5M gagal disimpan. Periksa kembali data dan coba lagi." });
  }
});


router.get("/p5m/responsibility-corrections/mine", requireAccountRoles("supervisor"), async (_req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const rows = await db.select().from(p5mResponsibilityCorrectionRequestsTable)
    .where(eq(p5mResponsibilityCorrectionRequestsTable.requestedByUserId, actor.id))
    .orderBy(desc(p5mResponsibilityCorrectionRequestsTable.createdAt)).limit(100);
  res.json(rows);
});

router.get("/p5m/responsibility-corrections/assignments/mine", requireAccountRoles("supervisor"), async (_req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const rows = await db.select({
    p5mSubmissionId: ftwApprovalAssignmentsTable.p5mSubmissionId,
    eventDate: ftwApprovalAssignmentsTable.eventDate,
    shift: ftwApprovalAssignmentsTable.shift,
    supervisorUserId: ftwApprovalAssignmentsTable.supervisorUserId,
    p5mSubmittedAt: p5mSubmissionsTable.submittedAt,
  }).from(ftwApprovalAssignmentsTable)
    .innerJoin(p5mSubmissionsTable, eq(p5mSubmissionsTable.id, ftwApprovalAssignmentsTable.p5mSubmissionId))
    .where(eq(ftwApprovalAssignmentsTable.supervisorUserId, actor.id))
    .orderBy(desc(ftwApprovalAssignmentsTable.eventDate), asc(ftwApprovalAssignmentsTable.shift)).limit(100);
  res.json(rows);
});

router.post("/p5m/responsibility-corrections", requireAccountRoles("supervisor"), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const p5mSubmissionId = typeof req.body?.p5mSubmissionId === "string" ? req.body.p5mSubmissionId : "";
  const currentShift = req.body?.currentShift;
  const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
  if (!p5mSubmissionId || !["DAY", "NIGHT", "MOBILE"].includes(currentShift) || !reason || reason.length > 1000) {
    res.status(400).json({ error: "Laporan, shift/tim, dan alasan koreksi wajib diisi." }); return;
  }
  const [assignment] = await db.select().from(ftwApprovalAssignmentsTable).where(and(
    eq(ftwApprovalAssignmentsTable.p5mSubmissionId, p5mSubmissionId),
    eq(ftwApprovalAssignmentsTable.shift, currentShift),
    eq(ftwApprovalAssignmentsTable.supervisorUserId, actor.id),
  )).limit(1);
  if (!assignment) {
    res.status(403).json({ error: "Anda bukan penanggung jawab P5M untuk shift/tim tersebut." }); return;
  }
  const [existing] = await db.select().from(p5mResponsibilityCorrectionRequestsTable).where(and(
    eq(p5mResponsibilityCorrectionRequestsTable.p5mSubmissionId, p5mSubmissionId),
    eq(p5mResponsibilityCorrectionRequestsTable.currentShift, currentShift),
    eq(p5mResponsibilityCorrectionRequestsTable.status, "PENDING"),
  )).limit(1);
  if (existing) {
    res.status(409).json({ error: "Permintaan koreksi untuk shift/tim ini masih menunggu HSE/Admin.", request: existing }); return;
  }
  const [created] = await db.insert(p5mResponsibilityCorrectionRequestsTable).values({
    p5mSubmissionId, requestedByUserId: actor.id, currentSupervisorUserId: actor.id,
    currentShift, reason,
  }).returning();
  await db.insert(auditLogsTable).values({
    actorUserId: actor.id, action: "request_p5m_responsibility_correction",
    entityType: "p5m_responsibility_correction", entityId: created.id,
    details: { p5mSubmissionId, currentShift, reason },
  });

  const [p5mDate] = await db.select({ eventDate: p5mSchedulesTable.scheduleDate })
    .from(p5mSubmissionsTable)
    .innerJoin(p5mSchedulesTable, eq(p5mSchedulesTable.id, p5mSubmissionsTable.scheduleId))
    .where(eq(p5mSubmissionsTable.id, p5mSubmissionId)).limit(1);
  const [requester] = await db.select({ name: teamMembersTable.name })
    .from(teamMembersTable).where(eq(teamMembersTable.nik, actor.nik!)).limit(1);
  const hseAccounts = await db.select({ id: userAccountsTable.id })
    .from(userAccountsTable)
    .where(and(eq(userAccountsTable.role, "admin"), eq(userAccountsTable.isActive, true)));
  if (hseAccounts.length > 0) {
    const shiftLabel = currentShift === "DAY" ? "Shift 1" : currentShift === "MOBILE" ? "Tim Mobile" : "Shift 2";
    await db.insert(userNotificationsTable).values(hseAccounts.map((account) => ({
      userId: account.id,
      type: "P5M_CORRECTION_REQUESTED",
      title: "Permintaan koreksi P5M baru",
      message: `${requester?.name ?? "Pengawas"} mengajukan koreksi penanggung jawab P5M tanggal ${p5mDate?.eventDate ?? "—"} · ${shiftLabel}. Alasan: ${reason}`,
      entityType: "p5m_responsibility_correction",
      entityId: created.id,
    })));
  }
  res.status(201).json(created);
});

router.get("/p5m/responsibility-corrections", requireAccountRoles("admin"), async (_req, res): Promise<void> => {
  const rows = await db.select({
    id: p5mResponsibilityCorrectionRequestsTable.id,
    p5mSubmissionId: p5mResponsibilityCorrectionRequestsTable.p5mSubmissionId,
    requestedByUserId: p5mResponsibilityCorrectionRequestsTable.requestedByUserId,
    currentSupervisorUserId: p5mResponsibilityCorrectionRequestsTable.currentSupervisorUserId,
    currentShift: p5mResponsibilityCorrectionRequestsTable.currentShift,
    reason: p5mResponsibilityCorrectionRequestsTable.reason,
    status: p5mResponsibilityCorrectionRequestsTable.status,
    createdAt: p5mResponsibilityCorrectionRequestsTable.createdAt,
    requesterNik: userAccountsTable.nik,
    requesterName: teamMembersTable.name,
    eventDate: p5mSchedulesTable.scheduleDate,
    p5mShift: p5mSubmissionsTable.shift,
  }).from(p5mResponsibilityCorrectionRequestsTable)
    .innerJoin(p5mSubmissionsTable, eq(p5mSubmissionsTable.id, p5mResponsibilityCorrectionRequestsTable.p5mSubmissionId))
    .innerJoin(p5mSchedulesTable, eq(p5mSchedulesTable.id, p5mSubmissionsTable.scheduleId))
    .innerJoin(userAccountsTable, eq(userAccountsTable.id, p5mResponsibilityCorrectionRequestsTable.requestedByUserId))
    .leftJoin(teamMembersTable, eq(teamMembersTable.nik, userAccountsTable.nik))
    .where(eq(p5mResponsibilityCorrectionRequestsTable.status, "PENDING"))
    .orderBy(asc(p5mResponsibilityCorrectionRequestsTable.createdAt)).limit(300);
  const supervisors = await db.select({
    id: userAccountsTable.id, nik: userAccountsTable.nik, name: teamMembersTable.name,
  }).from(userAccountsTable)
    .leftJoin(teamMembersTable, eq(teamMembersTable.nik, userAccountsTable.nik))
    .where(and(eq(userAccountsTable.role, "supervisor"), eq(userAccountsTable.isActive, true)))
    .orderBy(asc(teamMembersTable.name)).limit(300);
  res.json({ requests: rows, supervisors });
});

router.patch("/p5m/responsibility-corrections/:id/review", requireAccountRoles("admin"), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const decision = req.body?.decision;
  const reviewNote = typeof req.body?.reviewNote === "string" ? req.body.reviewNote.trim() : "";
  const newSupervisorUserId = typeof req.body?.newSupervisorUserId === "string" ? req.body.newSupervisorUserId : "";
  const newShift = req.body?.newShift;
  if (!["APPROVED", "REJECTED"].includes(decision) || (decision === "REJECTED" && !reviewNote) ||
      (decision === "APPROVED" && (!newSupervisorUserId || !["DAY", "NIGHT", "MOBILE"].includes(newShift)))) {
    res.status(400).json({ error: "Keputusan tidak valid. Penolakan wajib disertai alasan; persetujuan wajib menentukan pengawas dan shift/tim baru." }); return;
  }
  const requestId = String(req.params.id);
  const result = await db.transaction(async tx => {
    const [request] = await tx.select().from(p5mResponsibilityCorrectionRequestsTable)
      .where(eq(p5mResponsibilityCorrectionRequestsTable.id, requestId)).limit(1);
    if (!request) throw new Error("NOT_FOUND");
    if (request.status !== "PENDING") throw new Error("ALREADY_REVIEWED");
    if (decision === "REJECTED") {
      const [updated] = await tx.update(p5mResponsibilityCorrectionRequestsTable).set({
        status: "REJECTED", reviewedByUserId: actor.id, reviewedAt: new Date(),
        reviewNote, updatedAt: new Date(),
      }).where(and(eq(p5mResponsibilityCorrectionRequestsTable.id, requestId), eq(p5mResponsibilityCorrectionRequestsTable.status, "PENDING"))).returning();
      if (!updated) throw new Error("ALREADY_REVIEWED");
      await tx.insert(auditLogsTable).values({
        actorUserId: actor.id, action: "reject_p5m_responsibility_correction",
        entityType: "p5m_responsibility_correction", entityId: requestId,
        details: { oldSupervisorUserId: request.currentSupervisorUserId, oldShift: request.currentShift, reason: request.reason, reviewNote },
      });
      return updated;
    }
    const [newSupervisor] = await tx.select({ id: userAccountsTable.id }).from(userAccountsTable).where(and(
      eq(userAccountsTable.id, newSupervisorUserId), eq(userAccountsTable.role, "supervisor"), eq(userAccountsTable.isActive, true),
    )).limit(1);
    if (!newSupervisor) throw new Error("INVALID_SUPERVISOR");
    const [submission] = await tx.select().from(p5mSubmissionsTable)
      .where(eq(p5mSubmissionsTable.id, request.p5mSubmissionId)).limit(1);
    if (!submission) throw new Error("SUBMISSION_NOT_FOUND");
    const [schedule] = await tx.select({ date: p5mSchedulesTable.scheduleDate }).from(p5mSchedulesTable)
      .where(eq(p5mSchedulesTable.id, submission.scheduleId)).limit(1);
    if (!schedule) throw new Error("SUBMISSION_NOT_FOUND");
    const [oldAssignment] = await tx.select().from(ftwApprovalAssignmentsTable).where(and(
      eq(ftwApprovalAssignmentsTable.p5mSubmissionId, request.p5mSubmissionId),
      eq(ftwApprovalAssignmentsTable.eventDate, schedule.date),
      eq(ftwApprovalAssignmentsTable.shift, request.currentShift),
      eq(ftwApprovalAssignmentsTable.supervisorUserId, request.currentSupervisorUserId),
    )).limit(1);
    if (!oldAssignment) throw new Error("ASSIGNMENT_CHANGED");
    if (newShift === request.currentShift) {
      await tx.update(ftwApprovalAssignmentsTable).set({
        supervisorUserId: newSupervisorUserId, assignedBy: actor.id,
      }).where(eq(ftwApprovalAssignmentsTable.id, oldAssignment.id));
      await tx.update(ftwSubmissionsTable).set({ assignedSupervisorUserId: newSupervisorUserId })
        .where(and(
          eq(ftwSubmissionsTable.eventDate, schedule.date),
          eq(ftwSubmissionsTable.shift, request.currentShift),
          eq(ftwSubmissionsTable.assignedSupervisorUserId, request.currentSupervisorUserId),
          eq(ftwSubmissionsTable.approvalStatus, "PENDING"),
        ));
    } else {
      // A correction changes the P5M report's actual shift, not only its approval assignment.
      // Do not move a report when the requested assignment is only an additional coverage shift.
      if (submission.shift !== request.currentShift) throw new Error("SUBMISSION_SHIFT_CHANGED");

      const [targetSubmission] = await tx.select({ id: p5mSubmissionsTable.id }).from(p5mSubmissionsTable)
        .where(and(
          eq(p5mSubmissionsTable.scheduleId, submission.scheduleId),
          eq(p5mSubmissionsTable.shift, newShift),
        )).limit(1);
      if (targetSubmission && targetSubmission.id !== submission.id) throw new Error("TARGET_SHIFT_HAS_P5M");

      const [targetAssignment] = await tx.select().from(ftwApprovalAssignmentsTable).where(and(
        eq(ftwApprovalAssignmentsTable.eventDate, schedule.date),
        eq(ftwApprovalAssignmentsTable.shift, newShift),
      )).limit(1);
      if (targetAssignment && targetAssignment.p5mSubmissionId !== request.p5mSubmissionId) {
        throw new Error("TARGET_SHIFT_ASSIGNED");
      }

      // Release the old shift's pending FTW reports. Their original shift remains unchanged.
      const releasedFtw = await tx.update(ftwSubmissionsTable).set({
        approvalStatus: "QUEUED",
        assignedSupervisorUserId: null,
      }).where(and(
        eq(ftwSubmissionsTable.eventDate, schedule.date),
        eq(ftwSubmissionsTable.shift, request.currentShift),
        eq(ftwSubmissionsTable.assignedSupervisorUserId, request.currentSupervisorUserId),
        eq(ftwSubmissionsTable.approvalStatus, "PENDING"),
      )).returning({
        id: ftwSubmissionsTable.id,
        userId: ftwSubmissionsTable.userId,
      });

      if (releasedFtw.length) {
        const oldShiftLabel = request.currentShift === "DAY" ? "Shift 1" : request.currentShift === "MOBILE" ? "Tim Mobile" : "Shift 2";
        await tx.insert(userNotificationsTable).values(releasedFtw.map(ftw => ({
          userId: ftw.userId,
          type: "FTW_WAITING_P5M",
          title: "FTW menunggu penanggung jawab P5M",
          message: `FTW tanggal ${schedule.date} · ${oldShiftLabel} tetap tersimpan. Penanggung jawab P5M sedang diperbarui dan FTW akan diteruskan ke Pengawas setelah P5M shift ini tersedia.`,
          entityType: "ftw_submission",
          entityId: ftw.id,
        })));
      }

      await tx.delete(ftwApprovalAssignmentsTable).where(eq(ftwApprovalAssignmentsTable.id, oldAssignment.id));

      if (targetAssignment) {
        await tx.update(ftwApprovalAssignmentsTable).set({
          supervisorUserId: newSupervisorUserId,
          assignedBy: actor.id,
        }).where(eq(ftwApprovalAssignmentsTable.id, targetAssignment.id));
      } else {
        await tx.insert(ftwApprovalAssignmentsTable).values({
          eventDate: schedule.date,
          shift: newShift,
          supervisorUserId: newSupervisorUserId,
          p5mSubmissionId: request.p5mSubmissionId,
          assignedBy: actor.id,
        });
      }

      const [movedSubmission] = await tx.update(p5mSubmissionsTable).set({
        shift: newShift,
        updatedAt: new Date(),
      }).where(and(
        eq(p5mSubmissionsTable.id, request.p5mSubmissionId),
        eq(p5mSubmissionsTable.shift, request.currentShift),
      )).returning({ id: p5mSubmissionsTable.id });
      if (!movedSubmission) throw new Error("SUBMISSION_SHIFT_CHANGED");

      // FTW already queued for the destination shift can now be assigned to its new P5M owner.
      const newlyAssigned = await tx.update(ftwSubmissionsTable).set({
        approvalStatus: "PENDING",
        assignedSupervisorUserId: newSupervisorUserId,
      }).where(and(
        eq(ftwSubmissionsTable.eventDate, schedule.date),
        eq(ftwSubmissionsTable.shift, newShift),
        eq(ftwSubmissionsTable.approvalStatus, "QUEUED"),
      )).returning({
        id: ftwSubmissionsTable.id,
        userId: ftwSubmissionsTable.userId,
        nik: ftwSubmissionsTable.nik,
      });
      const assignedNiks = [...new Set(newlyAssigned.map(item => item.nik))];
      const assignedMembers = assignedNiks.length ? await tx.select({
        nik: teamMembersTable.nik,
        name: teamMembersTable.name,
      }).from(teamMembersTable).where(inArray(teamMembersTable.nik, assignedNiks)) : [];

      const shiftLabel = newShift === "DAY" ? "Shift 1" : newShift === "MOBILE" ? "Tim Mobile" : "Shift 2";
      for (const ftw of newlyAssigned) {
        const personnelName = assignedMembers.find(member => member.nik === ftw.nik)?.name ?? "Personel";
        await tx.insert(userNotificationsTable).values([
          {
            userId: ftw.userId,
            type: "FTW_WAITING_APPROVAL",
            title: "FTW menunggu approval",
            message: `P5M untuk tanggal ${schedule.date} · ${shiftLabel} sudah dikirim. FTW Anda sekarang menunggu approval Pengawas.`,
            entityType: "ftw_submission",
            entityId: ftw.id,
          },
          {
            userId: newSupervisorUserId,
            type: "FTW_NEW_QUEUE",
            title: "FTW baru dalam antrean approval",
            message: `FTW dari ${personnelName} tanggal ${schedule.date} · ${shiftLabel} masuk ke antrean approval Anda.`,
            entityType: "ftw_submission",
            entityId: ftw.id,
          },
        ]);
      }
    }
    const [updated] = await tx.update(p5mResponsibilityCorrectionRequestsTable).set({
      status: "APPROVED", newSupervisorUserId, newShift, reviewedByUserId: actor.id,
      reviewedAt: new Date(), reviewNote: reviewNote || null, updatedAt: new Date(),
    }).where(and(eq(p5mResponsibilityCorrectionRequestsTable.id, requestId), eq(p5mResponsibilityCorrectionRequestsTable.status, "PENDING"))).returning();
    if (!updated) throw new Error("ALREADY_REVIEWED");
    await tx.insert(auditLogsTable).values({
      actorUserId: actor.id, action: "approve_p5m_responsibility_correction",
      entityType: "p5m_responsibility_correction", entityId: requestId,
      details: { p5mSubmissionId: request.p5mSubmissionId, oldSupervisorUserId: request.currentSupervisorUserId,
        newSupervisorUserId, oldShift: request.currentShift, newShift, reason: request.reason,
        requestedByUserId: request.requestedByUserId, reviewedByUserId: actor.id },
    });
    return updated;
  }).catch(error => {
    const message = error instanceof Error ? error.message : "";
    if (["NOT_FOUND", "ALREADY_REVIEWED", "INVALID_SUPERVISOR", "SUBMISSION_NOT_FOUND", "ASSIGNMENT_CHANGED", "TARGET_SHIFT_ASSIGNED", "TARGET_SHIFT_HAS_P5M", "SUBMISSION_SHIFT_CHANGED"].includes(message)) return { error: message };
    throw error;
  });
  if ("error" in result) {
    const status = result.error === "NOT_FOUND" || result.error === "SUBMISSION_NOT_FOUND" ? 404 : result.error === "ALREADY_REVIEWED" || result.error === "ASSIGNMENT_CHANGED" || result.error === "TARGET_SHIFT_ASSIGNED" || result.error === "TARGET_SHIFT_HAS_P5M" || result.error === "SUBMISSION_SHIFT_CHANGED" ? 409 : 400;
    res.status(status).json({ error: result.error === "NOT_FOUND" || result.error === "SUBMISSION_NOT_FOUND" ? "Permintaan atau laporan P5M tidak ditemukan." : result.error === "ALREADY_REVIEWED" ? "Permintaan koreksi sudah diproses." : result.error === "ASSIGNMENT_CHANGED" ? "Penanggung jawab sudah berubah. Muat ulang data sebelum memproses." : result.error === "TARGET_SHIFT_ASSIGNED" || result.error === "TARGET_SHIFT_HAS_P5M" ? "Shift/tim tujuan sudah memiliki laporan atau penanggung jawab P5M lain." : result.error === "SUBMISSION_SHIFT_CHANGED" ? "Shift laporan P5M sudah berubah atau permintaan koreksi tidak sesuai dengan shift laporan. Muat ulang data." : "Pengawas pengganti tidak aktif atau tidak valid." }); return;
  }
  res.json(result);
});

export default router;

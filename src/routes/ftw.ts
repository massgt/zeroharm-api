import { Router, type IRouter } from "express";
import ExcelJS from "exceljs";
import { and, asc, count, desc, eq, gte, ilike, inArray, lte, or } from "drizzle-orm";
import {
  db, teamMembersTable, ftwQuestionnaireVersionsTable, ftwQuestionsTable,
  ftwQuestionOptionsTable, ftwSubmissionsTable, ftwAnswersTable, auditLogsTable,
  reportLateRequestsTable, ftwApprovalAssignmentsTable, userNotificationsTable, userAccountsTable,
} from "../db/index.js";
import { requireAccountRoles, type AccountSession } from "../lib/account-auth.js";
import { getReportDeadlineWita, isWithinReportDeadline, type ReportShift } from "../lib/report-deadlines.js";

const router: IRouter = Router();
const readRoles = ["admin", "pjo", "supervisor", "worker"] as const;
const submissionRoles = ["admin", "pjo", "supervisor", "worker"] as const;
const monitorRoles = ["admin", "pjo", "supervisor"] as const;
type AnswerInput = {
  questionId?: unknown;
  answerBoolean?: unknown;
  answerText?: unknown;
  answerNumber?: unknown;
  selectedOptionIds?: unknown;
  note?: unknown;
};


router.post("/ftw/late-requests", requireAccountRoles(...readRoles), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const reportType = req.body?.reportType;
  const eventDate = typeof req.body?.eventDate === "string" ? req.body.eventDate : "";
  const shift = req.body?.shift;
  const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
  if (!["FTW", "P5M"].includes(reportType) || !/^\d{4}-\d{2}-\d{2}$/.test(eventDate) ||
      !["DAY", "NIGHT", "MOBILE"].includes(shift) || !reason || reason.length > 1000) {
    res.status(400).json({ error: "Jenis laporan, tanggal, shift, atau alasan izin tidak valid" }); return;
  }
  if (reportType === "P5M" && actor.role !== "supervisor") {
    res.status(403).json({ error: "Pengajuan izin terlambat P5M hanya dapat dibuat oleh Pengawas" }); return;
  }
  if (reportType === "FTW" && actor.role === "pjo") {
    res.status(403).json({ error: "PJO tidak mengajukan izin FTW melalui alur personel" }); return;
  }
  if (isWithinReportDeadline(eventDate, shift)) {
    res.status(400).json({ error: "Pengajuan izin hanya diperlukan setelah batas H+2 WITA terlewati" }); return;
  }
  if (eventDate > new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Makassar" })) {
    res.status(400).json({ error: "Tanggal laporan tidak boleh di masa depan" }); return;
  }
  const [existing] = await db.select().from(reportLateRequestsTable).where(and(
    eq(reportLateRequestsTable.userId, actor.id),
    eq(reportLateRequestsTable.reportType, reportType),
    eq(reportLateRequestsTable.eventDate, eventDate),
    eq(reportLateRequestsTable.shift, shift),
  )).limit(1);
  if (existing) {
    res.status(409).json({ error: "Pengajuan izin untuk jenis laporan, tanggal, dan shift ini sudah pernah dibuat", request: existing }); return;
  }
  const [created] = await db.insert(reportLateRequestsTable).values({
    reportType, userId: actor.id, nik: actor.nik, eventDate, shift, reason,
  }).returning();
  await db.insert(auditLogsTable).values({
    actorUserId: actor.id, action: "request_late_permission", entityType: "report_late_request",
    entityId: created.id, details: { reportType, eventDate, shift },
  });
  res.status(201).json(created);
});

router.get("/ftw/late-requests/mine", requireAccountRoles(...readRoles), async (_req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const rows = await db.select().from(reportLateRequestsTable)
    .where(eq(reportLateRequestsTable.userId, actor.id))
    .orderBy(desc(reportLateRequestsTable.createdAt)).limit(100);
  res.json(rows);
});

router.get("/ftw/late-requests", requireAccountRoles("admin", "pjo"), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const status = typeof req.query.status === "string" ? req.query.status : undefined;
  const type = typeof req.query.reportType === "string" ? req.query.reportType : undefined;
  if ((status && !["PENDING", "APPROVED", "REJECTED"].includes(status)) ||
      (type && !["FTW", "P5M"].includes(type))) {
    res.status(400).json({ error: "Filter pengajuan izin tidak valid" }); return;
  }
  const filters = [];
  if (status) filters.push(eq(reportLateRequestsTable.status, status));
  if (type) filters.push(eq(reportLateRequestsTable.reportType, type));
  const rows = await db.select().from(reportLateRequestsTable)
    .where(filters.length ? and(...filters) : undefined)
    .orderBy(desc(reportLateRequestsTable.createdAt)).limit(500);
  res.json(rows);
});

router.patch("/ftw/late-requests/:id/review", requireAccountRoles("admin"), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const decision = req.body?.decision;
  const reviewNote = typeof req.body?.reviewNote === "string" ? req.body.reviewNote.trim() : "";
  if (!["APPROVED", "REJECTED"].includes(decision) || (decision === "REJECTED" && !reviewNote)) {
    res.status(400).json({ error: "Keputusan tidak valid. Alasan penolakan wajib diisi." }); return;
  }
  const requestId = String(req.params.id);
  const result = await db.transaction(async tx => {
    const [request] = await tx.select().from(reportLateRequestsTable)
      .where(eq(reportLateRequestsTable.id, requestId)).limit(1);
    if (!request) throw new Error("NOT_FOUND");
    if (request.status !== "PENDING") throw new Error("ALREADY_REVIEWED");
    const [updated] = await tx.update(reportLateRequestsTable).set({
      status: decision, reviewedBy: actor.id, reviewedAt: new Date(),
      reviewNote: reviewNote || null, updatedAt: new Date(),
    }).where(and(eq(reportLateRequestsTable.id, requestId), eq(reportLateRequestsTable.status, "PENDING"))).returning();
    if (!updated) throw new Error("ALREADY_REVIEWED");
    await tx.insert(auditLogsTable).values({
      actorUserId: actor.id, action: decision === "APPROVED" ? "approve_late_permission" : "reject_late_permission",
      entityType: "report_late_request", entityId: requestId,
      details: { reportType: request.reportType, eventDate: request.eventDate, shift: request.shift, reviewNote: reviewNote || null },
    });
    return updated;
  }).catch(error => {
    const message = error instanceof Error ? error.message : "";
    if (message === "NOT_FOUND" || message === "ALREADY_REVIEWED") return { error: message };
    throw error;
  });
  if ("error" in result) {
    res.status(result.error === "NOT_FOUND" ? 404 : 409).json({ error: result.error === "NOT_FOUND" ? "Pengajuan izin tidak ditemukan" : "Pengajuan izin sudah diproses" }); return;
  }
  res.json(result);
});

router.get("/ftw/approval-queue", requireAccountRoles("admin", "pjo", "supervisor"), async (_req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const filters = actor.role === "supervisor"
    ? and(eq(ftwSubmissionsTable.assignedSupervisorUserId, actor.id), eq(ftwSubmissionsTable.approvalStatus, "PENDING"))
    : inArray(ftwSubmissionsTable.approvalStatus, ["QUEUED", "PENDING"]);
  const rows = await db.select({
    id: ftwSubmissionsTable.id, nik: ftwSubmissionsTable.nik, eventDate: ftwSubmissionsTable.eventDate,
    shift: ftwSubmissionsTable.shift, totalScore: ftwSubmissionsTable.totalScore,
    fatigueStatus: ftwSubmissionsTable.fatigueStatus, submittedAt: ftwSubmissionsTable.submittedAt,
    approvalStatus: ftwSubmissionsTable.approvalStatus,
    assignedSupervisorUserId: ftwSubmissionsTable.assignedSupervisorUserId,
    name: teamMembersTable.name, jabatan: teamMembersTable.jabatan, department: teamMembersTable.department,
  }).from(ftwSubmissionsTable)
    .leftJoin(teamMembersTable, eq(teamMembersTable.nik, ftwSubmissionsTable.nik))
    .where(filters).orderBy(asc(ftwSubmissionsTable.eventDate), asc(ftwSubmissionsTable.shift), asc(ftwSubmissionsTable.submittedAt))
    .limit(500);
  res.json(rows);
});

router.patch("/ftw/submissions/:id/approval", requireAccountRoles("admin", "supervisor"), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const decision = req.body?.decision;
  const note = typeof req.body?.note === "string" ? req.body.note.trim() : "";
  const backupReason = typeof req.body?.backupReason === "string" ? req.body.backupReason.trim() : "";
  if (!["APPROVED", "REJECTED"].includes(decision) || (decision === "REJECTED" && !note) ||
      (actor.role === "admin" && !backupReason)) {
    res.status(400).json({ error: "Keputusan tidak valid. Penolakan wajib memiliki catatan; approval oleh HSE/Admin wajib memiliki alasan backup." }); return;
  }
  const submissionId = String(req.params.id);
  const result = await db.transaction(async tx => {
    const [submission] = await tx.select().from(ftwSubmissionsTable)
      .where(eq(ftwSubmissionsTable.id, submissionId)).limit(1);
    if (!submission) throw new Error("NOT_FOUND");
    // QUEUED FTW belum memiliki penanggung jawab P5M dan tidak boleh diproses.
    // HSE/Admin hanya menjadi approver backup setelah status berubah menjadi PENDING.
    if (submission.approvalStatus !== "PENDING") {
      throw new Error("NOT_PENDING");
    }
    if (actor.role === "supervisor" && submission.assignedSupervisorUserId !== actor.id) throw new Error("FORBIDDEN");
    const [updated] = await tx.update(ftwSubmissionsTable).set({
      approvalStatus: decision, approvedByUserId: actor.id, approvedAt: new Date(),
      approvalNote: [note, actor.role === "admin" ? `Backup HSE/Admin: ${backupReason}` : ""].filter(Boolean).join(" | ") || null,
    }).where(and(eq(ftwSubmissionsTable.id, submissionId), eq(ftwSubmissionsTable.approvalStatus, submission.approvalStatus))).returning();
    if (!updated) throw new Error("NOT_PENDING");
    await tx.insert(userNotificationsTable).values({
      userId: submission.userId,
      type: decision === "APPROVED" ? "FTW_APPROVED" : "FTW_REJECTED",
      title: decision === "APPROVED" ? "FTW disetujui" : "FTW ditolak",
      message: decision === "APPROVED"
        ? `FTW tanggal ${submission.eventDate} shift ${submission.shift === "DAY" ? "Shift 1" : submission.shift === "MOBILE" ? "Tim Mobile" : "Shift 2"} telah disetujui Pengawas.${note ? " Catatan: " + note : ""}`
        : `FTW tanggal ${submission.eventDate} shift ${submission.shift === "DAY" ? "Shift 1" : submission.shift === "MOBILE" ? "Tim Mobile" : "Shift 2"} ditolak. Catatan Pengawas: ${note}`,
      entityType: "ftw_submission", entityId: submissionId,
    });
    await tx.insert(auditLogsTable).values({
      actorUserId: actor.id, action: decision === "APPROVED" ? "approve_ftw" : "reject_ftw",
      entityType: "ftw_submission", entityId: submissionId,
      details: { decision, note: note || null, backupReason: actor.role === "admin" ? backupReason : null },
    });
    return updated;
  }).catch(error => {
    const message = error instanceof Error ? error.message : "";
    if (["NOT_FOUND", "NOT_PENDING", "FORBIDDEN"].includes(message)) return { error: message };
    throw error;
  });
  if ("error" in result) {
    const status = result.error === "NOT_FOUND" ? 404 : result.error === "FORBIDDEN" ? 403 : 409;
    res.status(status).json({ error: result.error === "NOT_FOUND" ? "FTW tidak ditemukan" : result.error === "FORBIDDEN" ? "FTW ini bukan tanggung jawab approval Anda" : "FTW sudah diproses atau tidak lagi menunggu approval" }); return;
  }
  res.json(result);
});

router.get("/ftw/questionnaire-versions", requireAccountRoles("admin"), async (_req, res): Promise<void> => {
  const versions = await db.select().from(ftwQuestionnaireVersionsTable)
    .orderBy(desc(ftwQuestionnaireVersionsTable.createdAt)).limit(100);
  res.json(versions);
});

router.get("/ftw/questionnaire-versions/:id", requireAccountRoles("admin"), async (req, res): Promise<void> => {
  const [version] = await db.select().from(ftwQuestionnaireVersionsTable)
    .where(eq(ftwQuestionnaireVersionsTable.id, String(req.params.id))).limit(1);
  if (!version) {
    res.status(404).json({ error: "Versi kuesioner tidak ditemukan" });
    return;
  }
  const questions = await db.select().from(ftwQuestionsTable)
    .where(eq(ftwQuestionsTable.versionId, version.id))
    .orderBy(asc(ftwQuestionsTable.sequenceNo));
  const questionIds = questions.map((question) => question.id);
  const options = questionIds.length
    ? await db.select().from(ftwQuestionOptionsTable)
        .where(inArray(ftwQuestionOptionsTable.questionId, questionIds))
        .orderBy(asc(ftwQuestionOptionsTable.sequenceNo))
    : [];
  res.json({
    ...version,
    questions: questions.map((question) => ({
      ...question,
      options: options.filter((option) => option.questionId === question.id),
    })),
  });
});

router.post("/ftw/questionnaire-versions", requireAccountRoles("admin"), async (req, res): Promise<void> => {
  const category = req.body?.category;
  const title = typeof req.body?.title === "string" ? req.body.title.trim() : "";
  const description = typeof req.body?.description === "string" ? req.body.description.trim() : null;
  const questions = Array.isArray(req.body?.questions) ? req.body.questions : [];
  if (category !== "GENERAL" || !title ||
      questions.length === 0 || questions.length > 100) {
    res.status(400).json({ error: "Kategori, judul, dan daftar pertanyaan wajib diisi" });
    return;
  }
  const allowedTypes = ["BOOLEAN", "SINGLE_CHOICE", "MULTIPLE_CHOICE", "TEXT", "NUMBER"];
  const normalized = questions.map((question: any, index: number) => {
    const answerType = question?.answerType;
    const questionText = typeof question?.questionText === "string" ? question.questionText.trim() : "";
    const options = Array.isArray(question?.options) ? question.options : [];
    return {
      sequenceNo: index + 1,
      questionText,
      answerType,
      isRequired: question?.isRequired !== false,
      helpText: typeof question?.helpText === "string" ? question.helpText.trim() : null,
      description: typeof question?.description === "string" ? question.description.trim() : null,
      options: options.map((option: any, optionIndex: number) => ({
        sequenceNo: optionIndex + 1,
        optionLabel: typeof option?.label === "string" ? option.label.trim() : "",
        optionValue: typeof option?.value === "string" ? option.value.trim() : "",
        score: Number.isInteger(option?.score) && option.score >= 0 ? option.score : 0,
        requiresNote: option?.requiresNote === true,
      })),
    };
  });
  if (normalized.some((question: { questionText: string; answerType: string; options: Array<{ optionLabel: string; optionValue: string }> }) => !question.questionText ||
      !allowedTypes.includes(question.answerType) ||
      (["SINGLE_CHOICE", "MULTIPLE_CHOICE"].includes(question.answerType) &&
        (question.options.length < 2 || question.options.some((option: any) => !option.optionLabel || !option.optionValue)))
  )) {
    res.status(400).json({ error: "Format pertanyaan atau pilihan jawaban tidak valid" });
    return;
  }
  const actor = res.locals.account as AccountSession;
  const [latest] = await db.select({ versionNo: ftwQuestionnaireVersionsTable.versionNo })
    .from(ftwQuestionnaireVersionsTable)
    .where(eq(ftwQuestionnaireVersionsTable.category, category))
    .orderBy(desc(ftwQuestionnaireVersionsTable.versionNo)).limit(1);
  const versionNo = (latest?.versionNo ?? 0) + 1;
  const result = await db.transaction(async (tx) => {
    await tx.update(ftwQuestionnaireVersionsTable).set({ isActive: false })
      .where(and(
        eq(ftwQuestionnaireVersionsTable.category, category),
        eq(ftwQuestionnaireVersionsTable.isActive, true),
      ));
    const [version] = await tx.insert(ftwQuestionnaireVersionsTable).values({
      category, versionNo, title, description, isActive: true,
      createdBy: actor.id, effectiveFrom: new Date().toISOString().slice(0, 10),
    }).returning();
    const createdQuestions = [];
    for (const question of normalized) {
      const [created] = await tx.insert(ftwQuestionsTable).values({
        versionId: version.id,
        sequenceNo: question.sequenceNo,
        questionText: question.questionText,
        answerType: question.answerType,
        isRequired: question.isRequired,
        helpText: question.helpText,
        description: question.description,
      }).returning();
      let options: typeof ftwQuestionOptionsTable.$inferSelect[] = [];
      if (question.options.length) {
        options = await tx.insert(ftwQuestionOptionsTable).values(
          question.options.map((option: any) => ({ ...option, questionId: created.id })),
        ).returning();
      }
      createdQuestions.push({ ...created, options });
    }
    await tx.insert(auditLogsTable).values({
      actorUserId: actor.id, action: "create_version", entityType: "ftw_questionnaire",
      entityId: version.id, details: { category, versionNo, questionCount: createdQuestions.length },
    });
    return { ...version, questions: createdQuestions };
  });
  res.status(201).json(result);
});

router.get("/ftw/questionnaire", requireAccountRoles(...readRoles), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  if (!actor.nik) {
    res.status(403).json({ error: "Akun belum terhubung dengan NIK personel" });
    return;
  }
  const [member] = await db.select({ isActive: teamMembersTable.isActive })
    .from(teamMembersTable).where(eq(teamMembersTable.nik, actor.nik)).limit(1);
  if (!member || !member.isActive) {
    res.status(403).json({ error: "Data personel tidak aktif atau tidak ditemukan" });
    return;
  }
  const [version] = await db.select().from(ftwQuestionnaireVersionsTable)
    .where(and(
      eq(ftwQuestionnaireVersionsTable.category, "GENERAL"),
      eq(ftwQuestionnaireVersionsTable.isActive, true),
    )).limit(1);
  if (!version) {
    res.status(404).json({ error: "Kuesioner umum aktif belum tersedia" });
    return;
  }
  const versionIds = [version.id];
  const questions = await db.select().from(ftwQuestionsTable)
    .where(eq(ftwQuestionsTable.versionId, version.id))
    .orderBy(asc(ftwQuestionsTable.sequenceNo));
  const questionIds = questions.map((question: typeof ftwQuestionsTable.$inferSelect) => question.id);
  const options = questionIds.length
    ? await db.select().from(ftwQuestionOptionsTable)
        .where(inArray(ftwQuestionOptionsTable.questionId, questionIds))
        .orderBy(asc(ftwQuestionOptionsTable.sequenceNo))
    : [];
  res.json({ ...version, includedVersions: [{ id: version.id, category: version.category, versionNo: version.versionNo, title: version.title }], questions: questions.map((question: typeof ftwQuestionsTable.$inferSelect) => ({
    ...question,
    options: options.filter((option: typeof ftwQuestionOptionsTable.$inferSelect) => option.questionId === question.id),
  })) });
});

router.post("/ftw/submissions", requireAccountRoles(...submissionRoles), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  if (!actor.nik) {
    res.status(403).json({ error: "Akun belum terhubung dengan NIK personel" });
    return;
  }
  const eventDate = typeof req.body?.eventDate === "string" ? req.body.eventDate : "";
  const shift = req.body?.shift;
  const lateReason = typeof req.body?.lateReason === "string" ? req.body.lateReason.trim() : "";
  const answers = Array.isArray(req.body?.answers) ? req.body.answers as AnswerInput[] : [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate) || !["DAY", "NIGHT", "MOBILE"].includes(shift) || answers.length === 0 || answers.length > 100) {
    res.status(400).json({ error: "Tanggal, shift, atau jawaban FTW tidak valid" });
    return;
  }
  const deadline = getReportDeadlineWita(eventDate, shift);
  const todayWita = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Makassar" });
  if (eventDate > todayWita) {
    res.status(400).json({ error: "Tanggal FTW tidak boleh di masa depan" }); return;
  }
  if (!deadline) {
    res.status(400).json({ error: "Tanggal FTW tidak valid" });
    return;
  }
  if (!isWithinReportDeadline(eventDate, shift) && !lateReason) {
    res.status(400).json({ error: "Alasan keterlambatan wajib diisi setelah batas H+2 jam." });
    return;
  }
  const [member] = await db.select({
    nik: teamMembersTable.nik, name: teamMembersTable.name,
    category: teamMembersTable.ftwCategory, isActive: teamMembersTable.isActive,
  }).from(teamMembersTable).where(eq(teamMembersTable.nik, actor.nik)).limit(1);
  if (!member || !member.isActive) {
    res.status(403).json({ error: "Personel tidak aktif atau tidak ditemukan" });
    return;
  }
  const [version] = await db.select().from(ftwQuestionnaireVersionsTable)
    .where(and(
      eq(ftwQuestionnaireVersionsTable.category, "GENERAL"),
      eq(ftwQuestionnaireVersionsTable.isActive, true),
    )).limit(1);
  if (!version) {
    res.status(404).json({ error: "Kuesioner FTW umum aktif belum tersedia" });
    return;
  }
  const versionIds = [version.id];
  const questions = await db.select().from(ftwQuestionsTable)
    .where(eq(ftwQuestionsTable.versionId, version.id));
  const byQuestion = new Map(answers.map((answer: AnswerInput) => [String(answer.questionId ?? ""), answer]));
  const validQuestionIds = new Set(questions.map((question: typeof ftwQuestionsTable.$inferSelect) => question.id));
  if (byQuestion.size !== answers.length ||
      [...byQuestion.keys()].some((questionId) => !validQuestionIds.has(questionId)) ||
      questions.some((question: typeof ftwQuestionsTable.$inferSelect) =>
        question.isRequired && !byQuestion.has(question.id)
      )) {
    res.status(400).json({ error: "Setiap pertanyaan wajib harus dijawab satu kali" });
    return;
  }
  const questionIds = questions.map((question) => question.id);
  const options = questionIds.length
    ? await db.select().from(ftwQuestionOptionsTable)
        .where(inArray(ftwQuestionOptionsTable.questionId, questionIds))
    : [];
  const normalized: Array<{ questionId: string; answerBoolean: boolean | null; answerText: string | null; answerNumber: string | null; selectedOptionIds: string[]; note: string | null }> = [];
  for (const question of questions) {
    const answer = byQuestion.get(question.id);
    if (!answer) continue;
    const selected = Array.isArray(answer.selectedOptionIds)
      ? answer.selectedOptionIds.filter((id): id is string => typeof id === "string")
      : [];
    if (question.answerType === "BOOLEAN" && typeof answer.answerBoolean !== "boolean") {
      res.status(400).json({ error: "Jawaban boolean tidak valid" }); return;
    }
    if (question.answerType === "TEXT" && typeof answer.answerText !== "string") {
      res.status(400).json({ error: "Jawaban teks tidak valid" }); return;
    }
    if (question.answerType === "NUMBER" && (typeof answer.answerNumber !== "number" || !Number.isFinite(answer.answerNumber))) {
      res.status(400).json({ error: "Jawaban angka tidak valid" }); return;
    }
    if (question.answerType === "SINGLE_CHOICE" && selected.length !== 1) {
      res.status(400).json({ error: "Pilih satu jawaban untuk pertanyaan ini" }); return;
    }
    if (question.answerType === "MULTIPLE_CHOICE" && selected.length === 0) {
      res.status(400).json({ error: "Pilih minimal satu jawaban untuk pertanyaan ini" }); return;
    }
    const validOptionIds = new Set(options.filter((option) => option.questionId === question.id).map((option) => option.id));
    if (selected.some((id) => !validOptionIds.has(id))) {
      res.status(400).json({ error: "Pilihan jawaban tidak sesuai dengan pertanyaan" }); return;
    }
    const selectedOptions = options.filter((option) => option.questionId === question.id && selected.includes(option.id));
    const requiresNote = selectedOptions.some((option) => option.requiresNote || option.score > 0) || (question.answerType === "BOOLEAN" && answer.answerBoolean === false);
    const note = typeof answer.note === "string" ? answer.note.trim() : "";
    if (requiresNote && !note) {
      res.status(400).json({ error: "Catatan wajib diisi untuk jawaban ini", questionId: question.id }); return;
    }
    normalized.push({
      questionId: question.id,
      answerBoolean: typeof answer.answerBoolean === "boolean" ? answer.answerBoolean : null,
      answerText: typeof answer.answerText === "string" ? answer.answerText.trim() : null,
      answerNumber: typeof answer.answerNumber === "number" ? String(answer.answerNumber) : null,
      selectedOptionIds: selected,
      note: note || null,
    });
  }
  try {
    const scoreByOption = new Map(options.map((option) => [option.id, option.score]));
    const totalScore = normalized.reduce((sum, answer) => sum + answer.selectedOptionIds.reduce((sub, id) => sub + (scoreByOption.get(id) ?? 0), 0), 0);
    const fatigueStatus = totalScore === 0 ? "AMAN_BEKERJA" : totalScore <= 4 ? "PENGAWASAN_PRIBADI" : totalScore <= 8 ? "PENGAWASAN_PENGAWAS" : "TIDAK_DAPAT_BEKERJA";
    const scoringSnapshot = { versionIds, versionId: version.id, versionNo: version.versionNo, totalScore, fatigueStatus, answers: normalized.map(answer => ({ questionId: answer.questionId, selectedOptionIds: answer.selectedOptionIds, score: answer.selectedOptionIds.reduce((sum, id) => sum + (scoreByOption.get(id) ?? 0), 0) })) };
    const result = await db.transaction(async (tx) => {
      const approvalRequired = actor.role === "worker";
      const [assignment] = approvalRequired ? await tx.select().from(ftwApprovalAssignmentsTable).where(and(
        eq(ftwApprovalAssignmentsTable.eventDate, eventDate),
        eq(ftwApprovalAssignmentsTable.shift, shift),
      )).limit(1) : [];
      const [submission] = await tx.insert(ftwSubmissionsTable).values({
        userId: actor.id, nik: member.nik, eventDate, shift,
        category: "GENERAL", questionnaireVersionId: version.id, questionnaireVersionIds: versionIds,
        totalScore, fatigueStatus, scoringSnapshot,
        approvalStatus: approvalRequired ? (assignment ? "PENDING" : "QUEUED") : "NOT_REQUIRED",
        assignedSupervisorUserId: approvalRequired ? (assignment?.supervisorUserId ?? null) : null,
        lateReason: lateReason || null,
      }).returning();
      const insertedAnswers = await tx.insert(ftwAnswersTable).values(
        normalized.map((answer) => ({ ...answer, submissionId: submission.id })),
      ).returning();
      const shiftLabel = shift === "DAY" ? "Shift 1" : shift === "MOBILE" ? "Tim Mobile" : "Shift 2";
      const notificationType = !approvalRequired ? "FTW_SUBMITTED" : assignment ? "FTW_WAITING_APPROVAL" : "FTW_WAITING_P5M";
      await tx.insert(userNotificationsTable).values({
        userId: actor.id, type: notificationType,
        title: "FTW berhasil dikirim",
        message: !approvalRequired
          ? `FTW tanggal ${eventDate} · ${shiftLabel} berhasil dikirim. Role Anda tidak memerlukan approval Pengawas.`
          : assignment
            ? `FTW tanggal ${eventDate} · ${shiftLabel} berhasil dikirim dan menunggu approval Pengawas.`
            : `FTW tanggal ${eventDate} · ${shiftLabel} berhasil dikirim. Laporan menunggu P5M agar dapat diteruskan ke Pengawas.`,
        entityType: "ftw_submission", entityId: submission.id,
      });
      if (assignment && approvalRequired) {
        await tx.insert(userNotificationsTable).values({
          userId: assignment.supervisorUserId, type: "FTW_NEW_QUEUE",
          title: "FTW baru dalam antrean approval",
          message: `Ada FTW baru dari ${member.name ?? "Personel"} tanggal ${eventDate} · ${shiftLabel} yang menunggu approval Anda.`,
          entityType: "ftw_submission", entityId: submission.id,
        });
      }
      await tx.insert(auditLogsTable).values({
        actorUserId: actor.id, action: "submit", entityType: "ftw_submission",
        entityId: submission.id, details: { nik: member.nik, eventDate, shift, category: "GENERAL", answerCount: insertedAnswers.length, totalScore, fatigueStatus },
      });
      return { ...submission, answers: insertedAnswers };
    });
    res.status(201).json(result);
  } catch (error) {
    req.log?.error({ err: error }, "FTW submission failed");
    res.status(409).json({ error: "FTW untuk NIK, tanggal, dan shift ini sudah pernah dikirim atau data tidak valid" });
  }
});

router.get("/ftw/history", requireAccountRoles(...readRoles), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const requestedNik = typeof req.query.nik === "string" ? req.query.nik : undefined;
  if (actor.role === "worker" && requestedNik && requestedNik !== actor.nik) {
    res.status(403).json({ error: "Anda hanya dapat melihat riwayat FTW milik sendiri" }); return;
  }
  if (actor.role !== "worker" && requestedNik && !monitorRoles.includes(actor.role as typeof monitorRoles[number])) {
    res.status(403).json({ error: "Insufficient permissions" }); return;
  }
  const from = typeof req.query.from === "string" ? req.query.from : undefined;
  const to = typeof req.query.to === "string" ? req.query.to : undefined;
  const shift = typeof req.query.shift === "string" ? req.query.shift : undefined;
  const status = typeof req.query.status === "string" ? req.query.status : undefined;
  const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
  const paginated = req.query.paginated === "true" || req.query.page !== undefined || req.query.pageSize !== undefined;
  if ((from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) || (to && !/^\d{4}-\d{2}-\d{2}$/.test(to)) ||
      (from && to && from > to) || (shift && !["DAY", "NIGHT", "MOBILE"].includes(shift)) ||
      (status && !["AMAN_BEKERJA", "PENGAWASAN_PRIBADI", "PENGAWASAN_PENGAWAS", "TIDAK_DAPAT_BEKERJA"].includes(status))) {
    res.status(400).json({ error: "Parameter filter riwayat FTW tidak valid" }); return;
  }
  const canMonitorAll = monitorRoles.includes(actor.role as typeof monitorRoles[number]);
  const filters = canMonitorAll ? (requestedNik ? [eq(ftwSubmissionsTable.nik, requestedNik)] : []) : [eq(ftwSubmissionsTable.userId, actor.id)];
  if (from) filters.push(gte(ftwSubmissionsTable.eventDate, from));
  if (to) filters.push(lte(ftwSubmissionsTable.eventDate, to));
  if (shift) filters.push(eq(ftwSubmissionsTable.shift, shift));
  if (status) filters.push(eq(ftwSubmissionsTable.fatigueStatus, status));
  if (search) {
    const pattern = "%" + search + "%";
    filters.push(or(ilike(ftwSubmissionsTable.nik, pattern), ilike(teamMembersTable.name, pattern), ilike(teamMembersTable.jabatan, pattern), ilike(teamMembersTable.department, pattern), ilike(ftwSubmissionsTable.fatigueStatus, pattern), ilike(ftwSubmissionsTable.category, pattern))!);
  }
  const whereClause = filters.length ? and(...filters) : undefined;
  let submissions: typeof ftwSubmissionsTable.$inferSelect[];
  let pagination: { total: number; page: number; pageSize: number; totalPages: number } | null = null;
  let summary: { total: number; dayCount: number; nightCount: number; safeCount: number; personalCount: number; supervisorCount: number; unfitCount: number } | null = null;
  if (paginated) {
    const rawPage = Number.parseInt(String(req.query.page ?? "1"), 10);
    const rawSize = Number.parseInt(String(req.query.pageSize ?? "10"), 10);
    const page = Number.isFinite(rawPage) ? Math.max(1, rawPage) : 1;
    const pageSize = Number.isFinite(rawSize) ? Math.min(100, Math.max(1, rawSize)) : 10;
    const [totalRow] = await db.select({ value: count() }).from(ftwSubmissionsTable).leftJoin(teamMembersTable, eq(teamMembersTable.nik, ftwSubmissionsTable.nik)).where(whereClause);
    const total = totalRow?.value ?? 0;
    const pageRows = await db.select({ id: ftwSubmissionsTable.id }).from(ftwSubmissionsTable)
      .leftJoin(teamMembersTable, eq(teamMembersTable.nik, ftwSubmissionsTable.nik)).where(whereClause)
      .orderBy(desc(ftwSubmissionsTable.eventDate), desc(ftwSubmissionsTable.submittedAt))
      .limit(pageSize).offset((page - 1) * pageSize);
    const ids = pageRows.map((row) => row.id);
    const rows = ids.length ? await db.select().from(ftwSubmissionsTable).where(inArray(ftwSubmissionsTable.id, ids)) : [];
    const byId = new Map(rows.map((row) => [row.id, row]));
    submissions = ids.map((id) => byId.get(id)).filter((row): row is typeof ftwSubmissionsTable.$inferSelect => Boolean(row));
    const countBy = async (condition?: ReturnType<typeof eq>) => {
      const [row] = await db.select({ value: count() }).from(ftwSubmissionsTable).leftJoin(teamMembersTable, eq(teamMembersTable.nik, ftwSubmissionsTable.nik))
        .where(condition ? and(whereClause, condition) : whereClause);
      return row?.value ?? 0;
    };
    const [dayCount, nightCount, safeCount, personalCount, supervisorCount, unfitCount] = await Promise.all([
      countBy(eq(ftwSubmissionsTable.shift, "DAY")), countBy(eq(ftwSubmissionsTable.shift, "NIGHT")),
      countBy(eq(ftwSubmissionsTable.fatigueStatus, "AMAN_BEKERJA")), countBy(eq(ftwSubmissionsTable.fatigueStatus, "PENGAWASAN_PRIBADI")),
      countBy(eq(ftwSubmissionsTable.fatigueStatus, "PENGAWASAN_PENGAWAS")), countBy(eq(ftwSubmissionsTable.fatigueStatus, "TIDAK_DAPAT_BEKERJA")),
    ]);
    pagination = { total, page, pageSize, totalPages: Math.ceil(total / pageSize) };
    summary = { total, dayCount, nightCount, safeCount, personalCount, supervisorCount, unfitCount };
  } else {
    submissions = await db.select().from(ftwSubmissionsTable).where(whereClause)
      .orderBy(desc(ftwSubmissionsTable.eventDate), desc(ftwSubmissionsTable.submittedAt)).limit(200);
  }
  const ids = submissions.map((submission) => submission.id);
  const answers = ids.length ? await db.select().from(ftwAnswersTable).where(inArray(ftwAnswersTable.submissionId, ids)) : [];
  const niks = [...new Set(submissions.map((submission) => submission.nik))];
  const members = niks.length ? await db.select({ nik: teamMembersTable.nik, name: teamMembersTable.name, jabatan: teamMembersTable.jabatan, department: teamMembersTable.department }).from(teamMembersTable).where(inArray(teamMembersTable.nik, niks)) : [];
  const approverIds = [...new Set(submissions.map((submission) => submission.approvedByUserId).filter((id): id is string => Boolean(id)))];
  const approvers = approverIds.length ? await db.select({ id: userAccountsTable.id, username: userAccountsTable.username, nik: userAccountsTable.nik }).from(userAccountsTable).where(inArray(userAccountsTable.id, approverIds)) : [];
  const approverNiks = approvers.map((approver) => approver.nik).filter((nik): nik is string => Boolean(nik));
  const approverMembers = approverNiks.length ? await db.select({ nik: teamMembersTable.nik, name: teamMembersTable.name, jabatan: teamMembersTable.jabatan }).from(teamMembersTable).where(inArray(teamMembersTable.nik, approverNiks)) : [];
  const questionIds = [...new Set(answers.map((answer) => answer.questionId))];
  const questions = questionIds.length ? await db.select({ id: ftwQuestionsTable.id, questionText: ftwQuestionsTable.questionText, answerType: ftwQuestionsTable.answerType }).from(ftwQuestionsTable).where(inArray(ftwQuestionsTable.id, questionIds)) : [];
  const optionIds = answers.flatMap((answer) => answer.selectedOptionIds ?? []);
  const options = optionIds.length ? await db.select({ id: ftwQuestionOptionsTable.id, optionLabel: ftwQuestionOptionsTable.optionLabel }).from(ftwQuestionOptionsTable).where(inArray(ftwQuestionOptionsTable.id, optionIds)) : [];
  const data = submissions.map((submission) => { const deadline = getReportDeadlineWita(submission.eventDate, submission.shift as ReportShift); const approver = approvers.find((item) => item.id === submission.approvedByUserId); const approverMember = approver?.nik ? approverMembers.find((item) => item.nik === approver.nik) : null; return { ...submission, punctualityStatus: deadline && new Date(submission.submittedAt).getTime() <= deadline.getTime() ? "ON_TIME" : "LATE", approver: approver ? { id: approver.id, username: approver.username, nik: approver.nik, name: approverMember?.name ?? approver.username, jabatan: approverMember?.jabatan ?? null } : null, member: members.find((member) => member.nik === submission.nik) ?? null,
    answers: answers.filter((answer) => answer.submissionId === submission.id).map((answer) => ({ ...answer,
      questionText: questions.find((question) => question.id === answer.questionId)?.questionText ?? "Pertanyaan tidak ditemukan",
      answerType: questions.find((question) => question.id === answer.questionId)?.answerType ?? null,
      selectedOptionLabels: (answer.selectedOptionIds ?? []).map((id) => options.find((option) => option.id === id)?.optionLabel ?? id),
    })),
  }; });
  if (pagination && summary) { res.json({ data, ...pagination, summary }); return; }
  res.json(data);
});


router.get("/ftw/history/export", requireAccountRoles(...readRoles), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const requestedNik = typeof req.query.nik === "string" ? req.query.nik : undefined;
  if (actor.role === "worker" && requestedNik && requestedNik !== actor.nik) {
    res.status(403).json({ error: "Anda hanya dapat mengekspor riwayat FTW milik sendiri" }); return;
  }
  const from = typeof req.query.from === "string" ? req.query.from : undefined;
  const to = typeof req.query.to === "string" ? req.query.to : undefined;
  const shift = typeof req.query.shift === "string" ? req.query.shift : undefined;
  const status = typeof req.query.status === "string" ? req.query.status : undefined;
  const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 120) : "";
  if ((from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) || (to && !/^\d{4}-\d{2}-\d{2}$/.test(to)) ||
      (from && to && from > to) || (shift && !["DAY", "NIGHT", "MOBILE"].includes(shift)) ||
      (status && !["AMAN_BEKERJA", "PENGAWASAN_PRIBADI", "PENGAWASAN_PENGAWAS", "TIDAK_DAPAT_BEKERJA"].includes(status))) {
    res.status(400).json({ error: "Parameter filter export FTW tidak valid" }); return;
  }
  const canMonitorAll = monitorRoles.includes(actor.role as typeof monitorRoles[number]);
  const conditions = canMonitorAll
    ? (requestedNik ? [eq(ftwSubmissionsTable.nik, requestedNik)] : [])
    : [eq(ftwSubmissionsTable.userId, actor.id)];
  if (from) conditions.push(gte(ftwSubmissionsTable.eventDate, from));
  if (to) conditions.push(lte(ftwSubmissionsTable.eventDate, to));
  if (shift) conditions.push(eq(ftwSubmissionsTable.shift, shift));
  if (status) conditions.push(eq(ftwSubmissionsTable.fatigueStatus, status));
  if (search) {
    const pattern = "%" + search + "%";
    conditions.push(or(ilike(ftwSubmissionsTable.nik, pattern), ilike(teamMembersTable.name, pattern),
      ilike(teamMembersTable.jabatan, pattern), ilike(teamMembersTable.department, pattern),
      ilike(ftwSubmissionsTable.fatigueStatus, pattern), ilike(ftwSubmissionsTable.category, pattern))!);
  }
  const rows = await db.select({
    id: ftwSubmissionsTable.id, nik: ftwSubmissionsTable.nik, eventDate: ftwSubmissionsTable.eventDate,
    shift: ftwSubmissionsTable.shift, category: ftwSubmissionsTable.category,
    submittedAt: ftwSubmissionsTable.submittedAt, totalScore: ftwSubmissionsTable.totalScore,
    fatigueStatus: ftwSubmissionsTable.fatigueStatus, name: teamMembersTable.name,
    jabatan: teamMembersTable.jabatan, department: teamMembersTable.department,
  }).from(ftwSubmissionsTable)
    .leftJoin(teamMembersTable, eq(teamMembersTable.nik, ftwSubmissionsTable.nik))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(ftwSubmissionsTable.eventDate), desc(ftwSubmissionsTable.submittedAt))
    .limit(10000);
  const ids = rows.map(row => row.id);
  const answers = ids.length ? await db.select().from(ftwAnswersTable)
    .where(inArray(ftwAnswersTable.submissionId, ids)) : [];
  const questionIds = [...new Set(answers.map(answer => answer.questionId))];
  const questions = questionIds.length ? await db.select({
    id: ftwQuestionsTable.id, questionText: ftwQuestionsTable.questionText,
  }).from(ftwQuestionsTable).where(inArray(ftwQuestionsTable.id, questionIds)) : [];
  const optionIds = [...new Set(answers.flatMap(answer => answer.selectedOptionIds ?? []))];
  const options = optionIds.length ? await db.select({
    id: ftwQuestionOptionsTable.id, optionLabel: ftwQuestionOptionsTable.optionLabel,
  }).from(ftwQuestionOptionsTable).where(inArray(ftwQuestionOptionsTable.id, optionIds)) : [];
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Zero Harm 2.0 - PT Minergo Visi Maxima";
  workbook.created = new Date();
  const sheet = workbook.addWorksheet("Riwayat FTW", { views: [{ state: "frozen", ySplit: 1 }] });
  sheet.columns = [
    { header: "Tanggal Pemeriksaan", key: "date", width: 18 },
    { header: "Shift", key: "shift", width: 14 },
    { header: "NIK", key: "nik", width: 18 },
    { header: "Nama Personel", key: "name", width: 28 },
    { header: "Jabatan", key: "jabatan", width: 24 },
    { header: "Departemen", key: "department", width: 22 },
    { header: "Kategori", key: "category", width: 16 },
    { header: "Total Score", key: "score", width: 14 },
    { header: "Status", key: "status", width: 26 },
    { header: "Waktu Submit", key: "submittedAt", width: 22 },
    { header: "Pertanyaan", key: "question", width: 48 },
    { header: "Jawaban", key: "answer", width: 36 },
    { header: "Catatan Jawaban", key: "note", width: 36 },
  ];
  sheet.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
  sheet.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF17365D" } };
  const formatAnswer = (answer: typeof answers[number]) => {
    if (answer.answerBoolean !== null) return answer.answerBoolean ? "Ya" : "Tidak";
    if (answer.answerText !== null) return answer.answerText;
    if (answer.answerNumber !== null) return answer.answerNumber;
    return (answer.selectedOptionIds ?? []).map(id => options.find(option => option.id === id)?.optionLabel ?? id).join(", ") || "—";
  };
  for (const report of rows) {
    const reportAnswers = answers.filter(answer => answer.submissionId === report.id);
    const base = {
      date: report.eventDate,
      shift: report.shift === "DAY" ? "Shift 1" : report.shift === "NIGHT" ? "Shift 2" : "Tim Mobile",
      nik: report.nik,
      name: report.name ?? "Nama tidak ditemukan",
      jabatan: report.jabatan ?? "—",
      department: report.department ?? "—",
      category: report.category === "NON_DRIVER" ? "Non-Driver" : report.category === "DRIVER" ? "Driver" : "General",
      score: report.totalScore,
      status: report.fatigueStatus,
      submittedAt: new Date(report.submittedAt).toLocaleString("id-ID", { timeZone: "Asia/Makassar" }),
    };
    if (!reportAnswers.length) sheet.addRow({ ...base, question: "—", answer: "—", note: "" });
    for (const answer of reportAnswers) {
      sheet.addRow({
        ...base,
        question: questions.find(question => question.id === answer.questionId)?.questionText ?? "Pertanyaan tidak ditemukan",
        answer: formatAnswer(answer),
        note: answer.note ?? "",
      });
    }
  }
  sheet.autoFilter = { from: "A1", to: "M1" };
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber > 1) row.alignment = { vertical: "top", wrapText: true };
  });
  const buffer = await workbook.xlsx.writeBuffer();
  const fileDate = new Date().toISOString().slice(0, 10);
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="Riwayat_FTW_${fileDate}.xlsx"`);
  res.status(200).send(Buffer.from(buffer));
});

export default router;

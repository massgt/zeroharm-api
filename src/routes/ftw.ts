import { Router, type IRouter } from "express";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import {
  db, teamMembersTable, ftwQuestionnaireVersionsTable, ftwQuestionsTable,
  ftwQuestionOptionsTable, ftwSubmissionsTable, ftwAnswersTable, auditLogsTable,
} from "../db/index.js";
import { requireAccountRoles, type AccountSession } from "../lib/account-auth.js";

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
  if (!["GENERAL", "DRIVER", "NON_DRIVER"].includes(category) || !title ||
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
  let category = typeof req.query.category === "string" ? req.query.category : "";
  if (actor.role === "worker" || actor.role === "admin" || actor.role === "pjo" || actor.role === "supervisor") {
    if (!actor.nik) {
      res.status(403).json({ error: "Akun belum terhubung dengan NIK personel" });
      return;
    }
    const [member] = await db.select({
      category: teamMembersTable.ftwCategory,
      isActive: teamMembersTable.isActive,
    }).from(teamMembersTable)
      .where(eq(teamMembersTable.nik, actor.nik)).limit(1);
    if (!member || !member.isActive) {
      res.status(403).json({ error: "Data personel tidak aktif atau tidak ditemukan" });
      return;
    }
    category = member.category;
  }
  if (!["GENERAL", "DRIVER", "NON_DRIVER"].includes(category)) {
    res.status(400).json({ error: "Kategori kuesioner tidak valid" });
    return;
  }
  const versions = await db.select().from(ftwQuestionnaireVersionsTable)
    .where(and(
      inArray(ftwQuestionnaireVersionsTable.category, category === "GENERAL" ? ["GENERAL"] : ["GENERAL", category]),
      eq(ftwQuestionnaireVersionsTable.isActive, true),
    ));
  const version = versions.find((item) => item.category === category) ?? versions.find((item) => item.category === "GENERAL");
  if (!version) {
    res.status(404).json({ error: "Kuesioner umum aktif belum tersedia" });
    return;
  }
  const versionIds = versions.map((item) => item.id);
  const questions = await db.select().from(ftwQuestionsTable)
    .where(inArray(ftwQuestionsTable.versionId, versionIds))
    .orderBy(asc(ftwQuestionsTable.versionId), asc(ftwQuestionsTable.sequenceNo));
  const questionIds = questions.map((question: typeof ftwQuestionsTable.$inferSelect) => question.id);
  const options = questionIds.length
    ? await db.select().from(ftwQuestionOptionsTable)
        .where(inArray(ftwQuestionOptionsTable.questionId, questionIds))
        .orderBy(asc(ftwQuestionOptionsTable.sequenceNo))
    : [];
  res.json({ ...version, includedVersions: versions.map(({id,category,versionNo,title})=>({id,category,versionNo,title})), questions: questions.map((question: typeof ftwQuestionsTable.$inferSelect) => ({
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
  const answers = Array.isArray(req.body?.answers) ? req.body.answers as AnswerInput[] : [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate) || !["DAY", "NIGHT"].includes(shift) || answers.length === 0 || answers.length > 100) {
    res.status(400).json({ error: "Tanggal, shift, atau jawaban FTW tidak valid" });
    return;
  }
  const [member] = await db.select({
    nik: teamMembersTable.nik, category: teamMembersTable.ftwCategory,
    isActive: teamMembersTable.isActive,
  }).from(teamMembersTable).where(eq(teamMembersTable.nik, actor.nik)).limit(1);
  if (!member || !member.isActive) {
    res.status(403).json({ error: "Personel tidak aktif atau tidak ditemukan" });
    return;
  }
  const versions = await db.select().from(ftwQuestionnaireVersionsTable)
    .where(and(
      inArray(ftwQuestionnaireVersionsTable.category, member.category === "GENERAL" ? ["GENERAL"] : ["GENERAL", member.category]),
      eq(ftwQuestionnaireVersionsTable.isActive, true),
    ));
  const version = versions.find((item) => item.category === member.category) ?? versions.find((item) => item.category === "GENERAL");
  if (!version) {
    res.status(404).json({ error: "Kuesioner FTW umum aktif belum tersedia" });
    return;
  }
  const versionIds = versions.map((item) => item.id);
  const questions = await db.select().from(ftwQuestionsTable)
    .where(inArray(ftwQuestionsTable.versionId, versionIds));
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
    const requiresNote = selectedOptions.some((option) => option.requiresNote);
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
      const [submission] = await tx.insert(ftwSubmissionsTable).values({
        userId: actor.id, nik: member.nik, eventDate, shift,
        category: member.category, questionnaireVersionId: version.id, questionnaireVersionIds: versionIds,
        totalScore, fatigueStatus, scoringSnapshot,
      }).returning();
      const insertedAnswers = await tx.insert(ftwAnswersTable).values(
        normalized.map((answer) => ({ ...answer, submissionId: submission.id })),
      ).returning();
      await tx.insert(auditLogsTable).values({
        actorUserId: actor.id, action: "submit", entityType: "ftw_submission",
        entityId: submission.id, details: { nik: member.nik, eventDate, shift, category: member.category, answerCount: insertedAnswers.length, totalScore, fatigueStatus },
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
    res.status(403).json({ error: "Anda hanya dapat melihat riwayat FTW milik sendiri" });
    return;
  }
  if (actor.role !== "worker" && requestedNik && !monitorRoles.includes(actor.role as typeof monitorRoles[number])) {
    res.status(403).json({ error: "Insufficient permissions" });
    return;
  }
  const canMonitorAll = monitorRoles.includes(actor.role as typeof monitorRoles[number]);
  const filters = canMonitorAll
    ? (requestedNik ? [eq(ftwSubmissionsTable.nik, requestedNik)] : [])
    : [eq(ftwSubmissionsTable.userId, actor.id)];
  const submissions = await db.select().from(ftwSubmissionsTable)
    .where(filters.length ? and(...filters) : undefined)
    .orderBy(desc(ftwSubmissionsTable.eventDate), desc(ftwSubmissionsTable.submittedAt))
    .limit(200);
  const ids = submissions.map((submission) => submission.id);
  const answers = ids.length
    ? await db.select().from(ftwAnswersTable).where(inArray(ftwAnswersTable.submissionId, ids))
    : [];
  const niks = [...new Set(submissions.map((submission) => submission.nik))];
  const members = niks.length
    ? await db.select({ nik: teamMembersTable.nik, name: teamMembersTable.name, jabatan: teamMembersTable.jabatan, department: teamMembersTable.department })
        .from(teamMembersTable).where(inArray(teamMembersTable.nik, niks))
    : [];
  const questionIds = [...new Set(answers.map((answer) => answer.questionId))];
  const questions = questionIds.length
    ? await db.select({ id: ftwQuestionsTable.id, questionText: ftwQuestionsTable.questionText, answerType: ftwQuestionsTable.answerType })
        .from(ftwQuestionsTable).where(inArray(ftwQuestionsTable.id, questionIds))
    : [];
  const optionIds = answers.flatMap((answer) => answer.selectedOptionIds ?? []);
  const options = optionIds.length
    ? await db.select({ id: ftwQuestionOptionsTable.id, optionLabel: ftwQuestionOptionsTable.optionLabel })
        .from(ftwQuestionOptionsTable).where(inArray(ftwQuestionOptionsTable.id, optionIds))
    : [];
  res.json(submissions.map((submission) => ({
    ...submission,
    member: members.find((member) => member.nik === submission.nik) ?? null,
    answers: answers.filter((answer) => answer.submissionId === submission.id).map((answer) => ({
      ...answer,
      questionText: questions.find((question) => question.id === answer.questionId)?.questionText ?? "Pertanyaan tidak ditemukan",
      answerType: questions.find((question) => question.id === answer.questionId)?.answerType ?? null,
      selectedOptionLabels: (answer.selectedOptionIds ?? []).map((id) => options.find((option) => option.id === id)?.optionLabel ?? id),
    })),
  })));
});

export default router;

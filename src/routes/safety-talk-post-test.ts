import { randomUUID } from "node:crypto";
import { Router, type IRouter } from "express";
import multer from "multer";
import ExcelJS from "exceljs";
import { and, asc, desc, eq, gte, inArray, lte, or } from "drizzle-orm";
import {
  db,
  safetyTalkAgendasTable,
  safetyTalkQuestionsTable,
  safetyTalkParticipantsTable,
  safetyTalkAttemptsTable,
  safetyTalkAnswersTable,
  teamMembersTable,
  userAccountsTable,
} from "../db/index.js";
import { requireAccountRoles, type AccountSession } from "../lib/account-auth.js";
import type { SafetyTalkQuestionOption } from "../db/schema/safety-talk-post-test.js";

const router: IRouter = Router();
const managerRoles = ["admin", "pjo", "supervisor"] as const;
const participantRoles = ["admin", "pjo", "supervisor", "worker"] as const;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

type QuestionInput = {
  questionText: string;
  options: SafetyTalkQuestionOption[];
  correctOptionKey: string;
  weight: number;
};

function isQuestionInput(value: unknown): value is QuestionInput {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  if (typeof item.questionText !== "string" || !item.questionText.trim()) return false;
  if (!Array.isArray(item.options) || item.options.length < 2) return false;
  const keys = new Set<string>();
  for (const option of item.options) {
    if (!option || typeof option !== "object") return false;
    const entry = option as Record<string, unknown>;
    if (typeof entry.key !== "string" || !entry.key.trim() || typeof entry.text !== "string" || !entry.text.trim()) return false;
    if (keys.has(entry.key)) return false;
    keys.add(entry.key);
  }
  return typeof item.correctOptionKey === "string"
    && keys.has(item.correctOptionKey)
    && typeof item.weight === "number"
    && Number.isFinite(item.weight)
    && item.weight > 0;
}

function cleanQuestion(input: QuestionInput): QuestionInput {
  return {
    questionText: input.questionText.trim(),
    options: input.options.map((option) => ({ key: option.key.trim(), text: option.text.trim() })),
    correctOptionKey: input.correctOptionKey,
    weight: input.weight,
  };
}

async function getAgendaForEdit(agendaId: string, actor: AccountSession) {
  const [agenda] = await db.select().from(safetyTalkAgendasTable)
    .where(eq(safetyTalkAgendasTable.id, agendaId)).limit(1);
  if (!agenda) return undefined;
  if (actor.role === "admin" || actor.role === "pjo") return agenda;
  if (actor.role === "supervisor" && actor.nik && agenda.speakerNik === actor.nik) return agenda;
  return undefined;
}


// Speaker directory: PIC SAP entries for the dropdown, plus NIK lookup for non-PIC-SAP employees.
router.get("/speakers", requireAccountRoles(...managerRoles), async (_req, res): Promise<void> => {
  const speakers = await db.select({
    nik: teamMembersTable.nik,
    name: teamMembersTable.name,
    jabatan: teamMembersTable.jabatan,
    department: teamMembersTable.department,
  }).from(teamMembersTable)
    .where(and(eq(teamMembersTable.isActive, true), eq(teamMembersTable.isSapParticipant, true)))
    .orderBy(asc(teamMembersTable.name))
    .limit(2000);
  res.json({ speakers });
});

router.get("/speakers/lookup", requireAccountRoles(...managerRoles), async (req, res): Promise<void> => {
  const nik = typeof req.query.nik === "string" ? req.query.nik.trim() : "";
  if (!nik) { res.status(400).json({ error: "NIK wajib diisi." }); return; }
  const [speaker] = await db.select({
    nik: teamMembersTable.nik,
    name: teamMembersTable.name,
    jabatan: teamMembersTable.jabatan,
    department: teamMembersTable.department,
  }).from(teamMembersTable)
    .where(and(eq(teamMembersTable.nik, nik), eq(teamMembersTable.isActive, true)))
    .limit(1);
  if (!speaker) { res.status(404).json({ error: "NIK tidak ditemukan atau karyawan tidak aktif." }); return; }
  res.json({ speaker });
});

router.get("/agendas", requireAccountRoles(...participantRoles), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const rows = await db.select({
    id: safetyTalkAgendasTable.id,
    title: safetyTalkAgendasTable.title,
    description: safetyTalkAgendasTable.description,
    speakerName: safetyTalkAgendasTable.speakerName,
    speakerNik: safetyTalkAgendasTable.speakerNik,
    speakerPosition: safetyTalkAgendasTable.speakerPosition,
    eventDate: safetyTalkAgendasTable.eventDate,
    shift: safetyTalkAgendasTable.shift,
    status: safetyTalkAgendasTable.status,
    qrToken: safetyTalkAgendasTable.qrToken,
    createdByRole: safetyTalkAgendasTable.createdByRole,
    createdAt: safetyTalkAgendasTable.createdAt,
    createdByName: teamMembersTable.name,
    publishedAt: safetyTalkAgendasTable.publishedAt,
  }).from(safetyTalkAgendasTable)
    .leftJoin(userAccountsTable, eq(safetyTalkAgendasTable.createdByUserId, userAccountsTable.id))
    .leftJoin(teamMembersTable, eq(userAccountsTable.nik, teamMembersTable.nik))
    .where(actor.role === "admin" || actor.role === "pjo"
      ? undefined
      : actor.role === "worker" || actor.role === "supervisor"
        ? or(eq(safetyTalkAgendasTable.status, "PUBLISHED"), eq(safetyTalkAgendasTable.createdByUserId, actor.id))
        : eq(safetyTalkAgendasTable.createdByUserId, actor.id))
    .orderBy(desc(safetyTalkAgendasTable.eventDate), desc(safetyTalkAgendasTable.createdAt))
    .limit(500);
  res.json({ agendas: rows });
});

router.post("/agendas", requireAccountRoles(...managerRoles), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const body = req.body as Record<string, unknown>;
  const title = typeof body.title === "string" ? body.title.trim() : "";
  const speakerNik = typeof body.speakerNik === "string" ? body.speakerNik.trim() : "";
  const eventDate = typeof body.eventDate === "string" ? body.eventDate : "";
  const shift = typeof body.shift === "string" ? body.shift : "";
  if (!title || !speakerNik || !/^\d{4}-\d{2}-\d{2}$/.test(eventDate) || !["DAY", "NIGHT", "MOBILE"].includes(shift)) {
    res.status(400).json({ error: "Judul materi, NIK pembicara, tanggal, dan shift wajib diisi dengan format yang benar." });
    return;
  }
  const [speaker] = await db.select({ nik: teamMembersTable.nik, name: teamMembersTable.name, jabatan: teamMembersTable.jabatan })
    .from(teamMembersTable).where(and(eq(teamMembersTable.nik, speakerNik), eq(teamMembersTable.isActive, true))).limit(1);
  if (!speaker) { res.status(400).json({ error: "NIK pembicara tidak ditemukan atau tidak aktif pada data karyawan." }); return; }
  const [agenda] = await db.insert(safetyTalkAgendasTable).values({
    title,
    description: typeof body.description === "string" ? body.description.trim() || null : null,
    speakerName: speaker.name,
    speakerNik: speaker.nik,
    speakerPosition: speaker.jabatan,
    eventDate,
    shift,
    qrToken: randomUUID(),
    createdByUserId: actor.id,
    createdByRole: actor.role,
  }).returning();
  res.status(201).json({ agenda });
});


router.put("/agendas/:agendaId", requireAccountRoles(...managerRoles), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const agendaId = String(req.params.agendaId);
  const agenda = await getAgendaForEdit(agendaId, actor);
  if (!agenda) { res.status(404).json({ error: "Materi tidak ditemukan atau Anda tidak memiliki akses." }); return; }
  if (agenda.status !== "DRAFT") { res.status(409).json({ error: "Materi yang sudah dipublikasikan tidak dapat diubah." }); return; }
  const body = req.body as Record<string, unknown>;
  const title = typeof body.title === "string" ? body.title.trim() : "";
  const speakerNik = typeof body.speakerNik === "string" ? body.speakerNik.trim() : "";
  const eventDate = typeof body.eventDate === "string" ? body.eventDate : "";
  const shift = typeof body.shift === "string" ? body.shift : "";
  if (!title || !speakerNik || !/^\d{4}-\d{2}-\d{2}$/.test(eventDate) || !["DAY", "NIGHT", "MOBILE"].includes(shift)) {
    res.status(400).json({ error: "Judul materi, NIK pembicara, tanggal, dan shift wajib diisi." }); return;
  }
  const [speaker] = await db.select({ nik: teamMembersTable.nik, name: teamMembersTable.name, jabatan: teamMembersTable.jabatan })
    .from(teamMembersTable).where(and(eq(teamMembersTable.nik, speakerNik), eq(teamMembersTable.isActive, true))).limit(1);
  if (!speaker) { res.status(400).json({ error: "NIK pembicara tidak ditemukan atau tidak aktif." }); return; }
  const [updated] = await db.update(safetyTalkAgendasTable).set({
    title,
    description: typeof body.description === "string" ? body.description.trim() || null : null,
    speakerName: speaker.name,
    speakerNik: speaker.nik,
    speakerPosition: speaker.jabatan,
    eventDate,
    shift,
    updatedAt: new Date(),
  }).where(and(eq(safetyTalkAgendasTable.id, agendaId), eq(safetyTalkAgendasTable.status, "DRAFT"))).returning();
  if (!updated) { res.status(409).json({ error: "Materi berubah. Muat ulang daftar." }); return; }
  res.json({ agenda: updated });
});

router.delete("/agendas/:agendaId", requireAccountRoles("admin"), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const agendaId = String(req.params.agendaId);
  const agenda = await getAgendaForEdit(agendaId, actor);
  if (!agenda) { res.status(404).json({ error: "Materi tidak ditemukan atau Anda tidak memiliki akses." }); return; }
  const [participant] = await db.select({ id: safetyTalkParticipantsTable.id }).from(safetyTalkParticipantsTable)
    .where(eq(safetyTalkParticipantsTable.agendaId, agendaId)).limit(1);
  if (participant) {
    await db.update(safetyTalkAgendasTable)
      .set({ status: "ARCHIVED", updatedAt: new Date() })
      .where(eq(safetyTalkAgendasTable.id, agendaId));
    res.json({ success: true, archived: true, message: "Materi diarsipkan. Riwayat dan nilai peserta tetap tersimpan." });
    return;
  }
  await db.delete(safetyTalkAgendasTable).where(eq(safetyTalkAgendasTable.id, agendaId));
  res.json({ success: true, archived: false });
});

router.get("/agendas/:agendaId/manage-questions", requireAccountRoles(...managerRoles), async (req, res): Promise<void> => {
  const agenda = await getAgendaForEdit(String(req.params.agendaId), res.locals.account as AccountSession);
  if (!agenda) { res.status(404).json({ error: "Agenda tidak ditemukan." }); return; }
  const questions = await db.select({
    id: safetyTalkQuestionsTable.id,
    sequenceNo: safetyTalkQuestionsTable.sequenceNo,
    questionText: safetyTalkQuestionsTable.questionText,
    options: safetyTalkQuestionsTable.options,
    correctOptionKey: safetyTalkQuestionsTable.correctOptionKey,
    weight: safetyTalkQuestionsTable.weight,
  }).from(safetyTalkQuestionsTable)
    .where(eq(safetyTalkQuestionsTable.agendaId, agenda.id))
    .orderBy(asc(safetyTalkQuestionsTable.sequenceNo));
  res.json({ questions });
});

router.put("/agendas/:agendaId/questions", requireAccountRoles(...managerRoles), async (req, res): Promise<void> => {
  const agendaId = String(req.params.agendaId);
  const agenda = await getAgendaForEdit(agendaId, res.locals.account as AccountSession);
  if (!agenda) { res.status(404).json({ error: "Agenda tidak ditemukan." }); return; }
  if (agenda.status !== "DRAFT") { res.status(409).json({ error: "Soal tidak dapat diubah setelah agenda dipublikasikan." }); return; }
  const questions = req.body?.questions;
  if (!Array.isArray(questions) || questions.length < 5 || !questions.every(isQuestionInput)) {
    res.status(400).json({ error: "Minimal 5 soal diperlukan. Periksa pertanyaan, pilihan, kunci jawaban, dan bobot setiap soal." });
    return;
  }
  const cleaned = questions.map(cleanQuestion);
  await db.transaction(async (tx) => {
    await tx.delete(safetyTalkQuestionsTable).where(eq(safetyTalkQuestionsTable.agendaId, agendaId));
    await tx.insert(safetyTalkQuestionsTable).values(cleaned.map((question, index) => ({
      agendaId,
      sequenceNo: index + 1,
      questionText: question.questionText,
      options: question.options,
      correctOptionKey: question.correctOptionKey,
      weight: String(question.weight),
    })));
    await tx.update(safetyTalkAgendasTable).set({ updatedAt: new Date() }).where(eq(safetyTalkAgendasTable.id, agendaId));
  });
  res.json({ success: true, questionCount: cleaned.length });
});

router.get("/agendas/:agendaId/questions/template", requireAccountRoles(...managerRoles), async (_req, res): Promise<void> => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Soal");
  sheet.columns = [
    { header: "Pertanyaan", key: "question", width: 60 },
    { header: "Pilihan A", key: "a", width: 30 },
    { header: "Pilihan B", key: "b", width: 30 },
    { header: "Pilihan C", key: "c", width: 30 },
    { header: "Pilihan D", key: "d", width: 30 },
    { header: "Kunci (A/B/C/D)", key: "answer", width: 20 },
    { header: "Bobot", key: "weight", width: 12 },
  ];
  sheet.addRow({ question: "Contoh: Apa tindakan pertama saat menemukan kondisi tidak aman?", a: "Melanjutkan pekerjaan", b: "Menghentikan pekerjaan dan melapor", c: "Mengabaikan kondisi", d: "Menunggu instruksi tanpa mengamankan area", answer: "B", weight: 1 });
  sheet.getRow(1).font = { bold: true };
  const buffer = await workbook.xlsx.writeBuffer();
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", 'attachment; filename="Template_Soal_Safety_Talk.xlsx"');
  res.send(Buffer.from(buffer));
});

router.post("/agendas/:agendaId/questions/import", requireAccountRoles(...managerRoles), upload.single("file"), async (req, res): Promise<void> => {
  const agendaId = String(req.params.agendaId);
  const agenda = await getAgendaForEdit(agendaId, res.locals.account as AccountSession);
  if (!agenda) { res.status(404).json({ error: "Agenda tidak ditemukan." }); return; }
  if (agenda.status !== "DRAFT") { res.status(409).json({ error: "Soal tidak dapat diubah setelah agenda dipublikasikan." }); return; }
  if (!req.file) { res.status(400).json({ error: "File Excel belum dipilih." }); return; }
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.from(req.file.buffer) as unknown as Parameters<typeof workbook.xlsx.load>[0]);
  const sheet = workbook.getWorksheet("Soal") ?? workbook.worksheets[0];
  if (!sheet || sheet.rowCount < 6) { res.status(400).json({ error: "File harus berisi minimal 5 soal di bawah baris header." }); return; }
  const parsed: QuestionInput[] = [];
  const errors: string[] = [];
  for (let rowNumber = 2; rowNumber <= sheet.rowCount; rowNumber++) {
    const row = sheet.getRow(rowNumber);
    const questionText = String(row.getCell(1).text ?? "").trim();
    if (!questionText) continue;
    const optionTexts = [2, 3, 4, 5].map((column) => String(row.getCell(column).text ?? "").trim());
    const answer = String(row.getCell(6).text ?? "").trim().toUpperCase();
    const weightValue = Number(row.getCell(7).value ?? 1);
    const keys = ["A", "B", "C", "D"];
    if (optionTexts.some((option) => !option) || !keys.includes(answer) || !Number.isFinite(weightValue) || weightValue <= 0) {
      errors.push(`Baris ${rowNumber}: pilihan A-D, kunci A/B/C/D, dan bobot harus valid.`);
      continue;
    }
    parsed.push({
      questionText,
      options: keys.map((key, index) => ({ key, text: optionTexts[index] })),
      correctOptionKey: answer,
      weight: weightValue,
    });
  }
  if (errors.length || parsed.length < 5) {
    res.status(400).json({ error: errors[0] ?? "Minimal 5 soal valid diperlukan.", details: errors, validQuestionCount: parsed.length });
    return;
  }
  await db.transaction(async (tx) => {
    await tx.delete(safetyTalkQuestionsTable).where(eq(safetyTalkQuestionsTable.agendaId, agendaId));
    await tx.insert(safetyTalkQuestionsTable).values(parsed.map((question, index) => ({
      agendaId, sequenceNo: index + 1, questionText: question.questionText.trim(),
      options: question.options, correctOptionKey: question.correctOptionKey, weight: String(question.weight),
    })));
    await tx.update(safetyTalkAgendasTable).set({ updatedAt: new Date() }).where(eq(safetyTalkAgendasTable.id, agendaId));
  });
  res.json({ success: true, imported: parsed.length });
});

router.post("/agendas/:agendaId/publish", requireAccountRoles(...managerRoles), async (req, res): Promise<void> => {
  const agendaId = String(req.params.agendaId);
  const agenda = await getAgendaForEdit(agendaId, res.locals.account as AccountSession);
  if (!agenda) { res.status(404).json({ error: "Agenda tidak ditemukan." }); return; }
  if (agenda.status !== "DRAFT") { res.status(409).json({ error: "Agenda bukan berstatus Draft." }); return; }
  const questions = await db.select({ id: safetyTalkQuestionsTable.id }).from(safetyTalkQuestionsTable)
    .where(eq(safetyTalkQuestionsTable.agendaId, agendaId));
  if (questions.length < 5) { res.status(400).json({ error: "Agenda harus memiliki minimal 5 soal sebelum dipublikasikan." }); return; }
  const [published] = await db.update(safetyTalkAgendasTable)
    .set({ status: "PUBLISHED", publishedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(safetyTalkAgendasTable.id, agendaId), eq(safetyTalkAgendasTable.status, "DRAFT")))
    .returning();
  if (!published) { res.status(409).json({ error: "Status agenda berubah. Muat ulang data." }); return; }
  res.json({ success: true, agenda: published });
});

router.get("/agendas/:agendaId/questions", requireAccountRoles("admin", "pjo", "supervisor", "worker"), async (req, res): Promise<void> => {
  const [agenda] = await db.select().from(safetyTalkAgendasTable).where(eq(safetyTalkAgendasTable.id, String(req.params.agendaId))).limit(1);
  if (!agenda || agenda.status !== "PUBLISHED") { res.status(404).json({ error: "Agenda tidak ditemukan atau belum dipublikasikan." }); return; }
  const questions = await db.select({
    id: safetyTalkQuestionsTable.id,
    sequenceNo: safetyTalkQuestionsTable.sequenceNo,
    questionText: safetyTalkQuestionsTable.questionText,
    options: safetyTalkQuestionsTable.options,
    weight: safetyTalkQuestionsTable.weight,
  }).from(safetyTalkQuestionsTable)
    .where(eq(safetyTalkQuestionsTable.agendaId, agenda.id))
    .orderBy(asc(safetyTalkQuestionsTable.sequenceNo));
  res.json({ agenda: { id: agenda.id, title: agenda.title, speakerName: agenda.speakerName, eventDate: agenda.eventDate, shift: agenda.shift }, questions });
});

router.post("/agendas/:agendaId/start", requireAccountRoles(...participantRoles), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const agendaId = String(req.params.agendaId);
  const [agenda] = await db.select({ id: safetyTalkAgendasTable.id, status: safetyTalkAgendasTable.status })
    .from(safetyTalkAgendasTable).where(eq(safetyTalkAgendasTable.id, agendaId)).limit(1);
  if (!agenda || agenda.status !== "PUBLISHED") { res.status(404).json({ error: "Materi tidak ditemukan atau belum dipublikasikan." }); return; }
  const dateParts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Makassar", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const todayInMakassar = `${dateParts.find((part) => part.type === "year")?.value}-${dateParts.find((part) => part.type === "month")?.value}-${dateParts.find((part) => part.type === "day")?.value}`;
  const [agendaDate] = await db.select({ eventDate: safetyTalkAgendasTable.eventDate }).from(safetyTalkAgendasTable).where(eq(safetyTalkAgendasTable.id, agendaId)).limit(1);
  if (agendaDate?.eventDate !== todayInMakassar) { res.status(409).json({ error: "Post Test hanya dapat dimulai pada tanggal pelaksanaan Safety Talk." }); return; }
  if (!actor.nik) { res.status(403).json({ error: "Akun belum terhubung dengan NIK karyawan." }); return; }
  const [member] = await db.select({ nik: teamMembersTable.nik, name: teamMembersTable.name })
    .from(teamMembersTable).where(and(eq(teamMembersTable.nik, actor.nik), eq(teamMembersTable.isActive, true))).limit(1);
  if (!member) { res.status(403).json({ error: "Data peserta tidak ditemukan atau tidak aktif." }); return; }
  const [completed] = await db.select({ id: safetyTalkParticipantsTable.id }).from(safetyTalkParticipantsTable)
    .where(and(eq(safetyTalkParticipantsTable.agendaId, agendaId), eq(safetyTalkParticipantsTable.userId, actor.id))).limit(1);
  if (completed) { res.status(409).json({ error: "Anda sudah menyelesaikan Post Test materi ini." }); return; }
  const [existing] = await db.select().from(safetyTalkAttemptsTable)
    .where(and(eq(safetyTalkAttemptsTable.agendaId, agendaId), eq(safetyTalkAttemptsTable.userId, actor.id))).limit(1);
  if (existing) { res.json({ startedAt: existing.startedAt }); return; }
  const [created] = await db.insert(safetyTalkAttemptsTable).values({
    agendaId, userId: actor.id, nik: member.nik, participantName: member.name,
  }).onConflictDoNothing().returning();
  if (created) { res.status(201).json({ startedAt: created.startedAt }); return; }
  const [raced] = await db.select().from(safetyTalkAttemptsTable)
    .where(and(eq(safetyTalkAttemptsTable.agendaId, agendaId), eq(safetyTalkAttemptsTable.userId, actor.id))).limit(1);
  if (!raced) { res.status(409).json({ error: "Sesi Post Test belum dapat dimulai. Silakan coba kembali." }); return; }
  res.json({ startedAt: raced.startedAt });
});

router.post("/agendas/:agendaId/submit", requireAccountRoles(...participantRoles), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const agendaId = String(req.params.agendaId);
  const [agenda] = await db.select().from(safetyTalkAgendasTable)
    .where(and(eq(safetyTalkAgendasTable.id, agendaId), eq(safetyTalkAgendasTable.status, "PUBLISHED"))).limit(1);
  if (!agenda) { res.status(404).json({ error: "Agenda tidak ditemukan atau belum dipublikasikan." }); return; }
  const [member] = await db.select({ name: teamMembersTable.name, nik: teamMembersTable.nik })
    .from(teamMembersTable).where(eq(teamMembersTable.nik, actor.nik)).limit(1);
  if (!member) { res.status(403).json({ error: "Data peserta tidak ditemukan." }); return; }
  const [attempt] = await db.select().from(safetyTalkAttemptsTable)
    .where(and(eq(safetyTalkAttemptsTable.agendaId, agendaId), eq(safetyTalkAttemptsTable.userId, actor.id))).limit(1);
  if (!attempt) { res.status(409).json({ error: "Mulai Post Test terlebih dahulu sebelum mengirim jawaban." }); return; }
  const submittedAt = new Date();
  const durationSeconds = Math.max(0, Math.floor((submittedAt.getTime() - attempt.startedAt.getTime()) / 1000));
  const submittedAnswers = req.body?.answers;
  if (!Array.isArray(submittedAnswers)) { res.status(400).json({ error: "Jawaban tidak valid." }); return; }
  const questions = await db.select().from(safetyTalkQuestionsTable)
    .where(eq(safetyTalkQuestionsTable.agendaId, agendaId)).orderBy(asc(safetyTalkQuestionsTable.sequenceNo));
  if (questions.length < 5 || submittedAnswers.length !== questions.length) {
    res.status(400).json({ error: "Seluruh soal wajib dijawab." }); return;
  }
  const answersById = new Map<string, string>();
  for (const answer of submittedAnswers) {
    if (!answer || typeof answer.questionId !== "string" || typeof answer.selectedOptionKey !== "string" || answersById.has(answer.questionId)) {
      res.status(400).json({ error: "Format jawaban tidak valid." }); return;
    }
    answersById.set(answer.questionId, answer.selectedOptionKey);
  }
  let totalWeight = 0;
  let earnedWeight = 0;
  const answerRows: Array<Omit<typeof safetyTalkAnswersTable.$inferInsert, "participantId">> = [];
  for (const question of questions) {
    const selectedOptionKey = answersById.get(question.id);
    const options = question.options as SafetyTalkQuestionOption[];
    if (!selectedOptionKey || !options.some((option) => option.key === selectedOptionKey)) {
      res.status(400).json({ error: "Ada jawaban yang kosong atau tidak valid." }); return;
    }
    const weight = Number(question.weight);
    const isCorrect = selectedOptionKey === question.correctOptionKey;
    totalWeight += weight;
    if (isCorrect) earnedWeight += weight;
    answerRows.push({
      questionId: question.id,
      questionTextSnapshot: question.questionText,
      optionsSnapshot: options,
      selectedOptionKey,
      correctOptionKeySnapshot: question.correctOptionKey,
      isCorrect,
      weightSnapshot: String(weight),
      awardedWeight: String(isCorrect ? weight : 0),
    });
  }
  const scorePercentage = Math.round((earnedWeight / totalWeight) * 10000) / 100;
  try {
    const participant = await db.transaction(async (tx) => {
      const [saved] = await tx.insert(safetyTalkParticipantsTable).values({
        agendaId, userId: actor.id, nik: member.nik, participantName: member.name,
        totalWeight: String(totalWeight), earnedWeight: String(earnedWeight), scorePercentage: String(scorePercentage), durationSeconds,
      }).returning();
      await tx.insert(safetyTalkAnswersTable).values(answerRows.map((answer) => ({ ...answer, participantId: saved.id })));
      return saved;
    });
    res.status(201).json({ success: true, result: { submittedAt: participant.submittedAt, totalWeight, earnedWeight, scorePercentage, durationSeconds } });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "23505") {
      res.status(409).json({ error: "Anda sudah pernah mengerjakan Post Test untuk agenda ini." }); return;
    }
    throw error;
  }
});

router.get("/my-history", requireAccountRoles(...participantRoles), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const participants = await db.select().from(safetyTalkParticipantsTable)
    .where(eq(safetyTalkParticipantsTable.userId, actor.id))
    .orderBy(desc(safetyTalkParticipantsTable.submittedAt));
  const agendaIds = [...new Set(participants.map((participant) => participant.agendaId))];
  const agendas = agendaIds.length ? await db.select().from(safetyTalkAgendasTable)
    .where(inArray(safetyTalkAgendasTable.id, agendaIds)) : [];
  const participantIds = participants.map((participant) => participant.id);
  const answers = participantIds.length ? await db.select().from(safetyTalkAnswersTable)
    .where(inArray(safetyTalkAnswersTable.participantId, participantIds)) : [];
  const agendaById = new Map(agendas.map((agenda) => [agenda.id, agenda]));
  const answersByParticipant = new Map<string, typeof answers>();
  for (const answer of answers) answersByParticipant.set(answer.participantId, [...(answersByParticipant.get(answer.participantId) ?? []), answer]);
  res.json({ history: participants.map((participant) => ({
    ...participant,
    agenda: agendaById.get(participant.agendaId) ?? null,
    answers: answersByParticipant.get(participant.id) ?? [],
  })) });
});

router.get("/agendas/:agendaId/my-result", requireAccountRoles(...participantRoles), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const [participant] = await db.select().from(safetyTalkParticipantsTable)
    .where(and(eq(safetyTalkParticipantsTable.agendaId, String(req.params.agendaId)), eq(safetyTalkParticipantsTable.userId, actor.id))).limit(1);
  if (!participant) { res.status(404).json({ error: "Hasil Post Test belum tersedia." }); return; }
  const answers = await db.select().from(safetyTalkAnswersTable)
    .where(eq(safetyTalkAnswersTable.participantId, participant.id));
  res.json({ participant, answers });
});

router.get("/reports", requireAccountRoles("admin"), async (req, res): Promise<void> => {
  const from = typeof req.query.from === "string" ? req.query.from : "";
  const to = typeof req.query.to === "string" ? req.query.to : "";
  if ((from && !/^\\d{4}-\\d{2}-\\d{2}$/.test(from)) || (to && !/^\\d{4}-\\d{2}-\\d{2}$/.test(to))) {
    res.status(400).json({ error: "Format tanggal laporan tidak valid." }); return;
  }
  const agendaConditions = [];
  if (from) agendaConditions.push(gte(safetyTalkAgendasTable.eventDate, from));
  if (to) agendaConditions.push(lte(safetyTalkAgendasTable.eventDate, to));
  const agendas = await db.select().from(safetyTalkAgendasTable)
    .where(agendaConditions.length ? and(...agendaConditions) : undefined)
    .orderBy(desc(safetyTalkAgendasTable.eventDate), desc(safetyTalkAgendasTable.createdAt))
    .limit(2000);
  const agendaIds = agendas.map((agenda) => agenda.id);
  const participants = agendaIds.length ? await db.select().from(safetyTalkParticipantsTable)
    .where(inArray(safetyTalkParticipantsTable.agendaId, agendaIds))
    .orderBy(desc(safetyTalkParticipantsTable.submittedAt)) : [];
  const participantIds = participants.map((participant) => participant.id);
  const answers = participantIds.length ? await db.select().from(safetyTalkAnswersTable)
    .where(inArray(safetyTalkAnswersTable.participantId, participantIds)) : [];
  const nicks = [...new Set(participants.map((participant) => participant.nik))];
  const members = nicks.length ? await db.select({ nik: teamMembersTable.nik, jabatan: teamMembersTable.jabatan, department: teamMembersTable.department })
    .from(teamMembersTable).where(inArray(teamMembersTable.nik, nicks)) : [];
  const memberByNik = new Map(members.map((member) => [member.nik, member]));
  res.json({
    agendas,
    participants: participants.map((participant) => ({
      ...participant,
      jabatan: memberByNik.get(participant.nik)?.jabatan ?? "-",
      department: memberByNik.get(participant.nik)?.department ?? "-",
    })),
    answers,
  });
});

router.get("/agendas/:agendaId/report", requireAccountRoles(...participantRoles), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const [agenda] = await db.select().from(safetyTalkAgendasTable).where(eq(safetyTalkAgendasTable.id, String(req.params.agendaId))).limit(1);
  const [member] = actor.nik ? await db.select({ isSapParticipant: teamMembersTable.isSapParticipant }).from(teamMembersTable).where(and(eq(teamMembersTable.nik, actor.nik), eq(teamMembersTable.isActive, true))).limit(1) : [];
  const canViewReport = actor.role === "admin" || actor.role === "pjo" || (Boolean(member?.isSapParticipant) && agenda?.status === "PUBLISHED");
  if (!agenda || !canViewReport) { res.status(404).json({ error: "Hasil Post Test tidak ditemukan atau akses khusus PIC SAP." }); return; }
  const participants = await db.select().from(safetyTalkParticipantsTable)
    .where(eq(safetyTalkParticipantsTable.agendaId, agenda.id))
    .orderBy(desc(safetyTalkParticipantsTable.submittedAt));
  const participantIds = participants.map((participant) => participant.id);
  const answers = participantIds.length ? await db.select().from(safetyTalkAnswersTable)
    .where(inArray(safetyTalkAnswersTable.participantId, participantIds)) : [];
  const nicks = [...new Set(participants.map((participant) => participant.nik))];
  const members = nicks.length ? await db.select({ nik: teamMembersTable.nik, jabatan: teamMembersTable.jabatan, department: teamMembersTable.department })
    .from(teamMembersTable).where(inArray(teamMembersTable.nik, nicks)) : [];
  const memberByNik = new Map(members.map((member) => [member.nik, member]));
  res.json({ agenda, participants: participants.map((participant) => ({ ...participant, jabatan: memberByNik.get(participant.nik)?.jabatan ?? "-", department: memberByNik.get(participant.nik)?.department ?? "-" })), answers });
});

router.get("/agendas/:agendaId/export", requireAccountRoles(...participantRoles), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const [agenda] = await db.select().from(safetyTalkAgendasTable).where(eq(safetyTalkAgendasTable.id, String(req.params.agendaId))).limit(1);
  const [member] = actor.nik ? await db.select({ isSapParticipant: teamMembersTable.isSapParticipant }).from(teamMembersTable).where(and(eq(teamMembersTable.nik, actor.nik), eq(teamMembersTable.isActive, true))).limit(1) : [];
  const canExport = actor.role === "admin" || actor.role === "pjo" || (Boolean(member?.isSapParticipant) && agenda?.status === "PUBLISHED");
  if (!agenda || !canExport) { res.status(404).json({ error: "Hasil Post Test tidak ditemukan atau akses khusus PIC SAP." }); return; }
  const participants = await db.select().from(safetyTalkParticipantsTable)
    .where(eq(safetyTalkParticipantsTable.agendaId, agenda.id))
    .orderBy(asc(safetyTalkParticipantsTable.participantName));
  const participantIds = participants.map((participant) => participant.id);
  const answers = participantIds.length ? await db.select().from(safetyTalkAnswersTable)
    .where(inArray(safetyTalkAnswersTable.participantId, participantIds)) : [];
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Zero Harm 2.0 - PT Minergo Visi Maxima";
  const recap = workbook.addWorksheet("Rekap Peserta");
  recap.columns = [
    { header: "NIK", key: "nik", width: 18 }, { header: "Nama", key: "name", width: 30 },
    { header: "Waktu Submit", key: "submittedAt", width: 24 }, { header: "Nilai", key: "score", width: 14 },
    { header: "Nilai Diperoleh", key: "earned", width: 18 }, { header: "Total Bobot", key: "total", width: 16 },
  ];
  for (const participant of participants) recap.addRow({
    nik: participant.nik, name: participant.participantName,
    submittedAt: participant.submittedAt.toLocaleString("id-ID", { timeZone: "Asia/Makassar" }),
    score: Number(participant.scorePercentage), earned: Number(participant.earnedWeight), total: Number(participant.totalWeight),
  });
  const detail = workbook.addWorksheet("Detail Jawaban");
  detail.columns = [
    { header: "NIK", key: "nik", width: 18 }, { header: "Nama", key: "name", width: 30 },
    { header: "Pertanyaan", key: "question", width: 60 }, { header: "Jawaban Peserta", key: "answer", width: 32 },
    { header: "Kunci Jawaban", key: "correct", width: 18 }, { header: "Hasil", key: "result", width: 14 },
    { header: "Bobot", key: "weight", width: 12 }, { header: "Nilai", key: "awarded", width: 12 },
  ];
  const questionRecap = workbook.addWorksheet("Rekap Soal");
  questionRecap.columns = [
    { header: "Pertanyaan", key: "question", width: 60 }, { header: "Jumlah Peserta", key: "total", width: 18 },
    { header: "Benar", key: "correct", width: 14 }, { header: "Salah", key: "wrong", width: 14 },
    { header: "Persentase Benar", key: "percentage", width: 20 },
  ];
  for (const answer of answers) {
    const participant = participants.find((item) => item.id === answer.participantId);
    const options = answer.optionsSnapshot as SafetyTalkQuestionOption[];
    detail.addRow({
      nik: participant?.nik ?? "", name: participant?.participantName ?? "",
      question: answer.questionTextSnapshot,
      answer: options.find((option) => option.key === answer.selectedOptionKey)?.text ?? answer.selectedOptionKey,
      correct: options.find((option) => option.key === answer.correctOptionKeySnapshot)?.text ?? answer.correctOptionKeySnapshot,
      result: answer.isCorrect ? "Benar" : "Salah",
      weight: Number(answer.weightSnapshot), awarded: Number(answer.awardedWeight),
    });
  }
  const questionGroups = new Map<string, typeof answers>();
  for (const answer of answers) questionGroups.set(answer.questionId, [...(questionGroups.get(answer.questionId) ?? []), answer]);
  for (const group of questionGroups.values()) {
    const first = group[0];
    const correct = group.filter((answer) => answer.isCorrect).length;
    questionRecap.addRow({
      question: first.questionTextSnapshot, total: group.length, correct, wrong: group.length - correct,
      percentage: group.length ? Math.round((correct / group.length) * 10000) / 100 : 0,
    });
  }
  for (const sheet of [recap, detail, questionRecap]) {
    sheet.getRow(1).font = { bold: true };
    sheet.views = [{ state: "frozen", ySplit: 1 }];
    sheet.autoFilter = { from: "A1", to: { row: 1, column: sheet.columnCount } };
  }
  const buffer = await workbook.xlsx.writeBuffer();
  const safeTitle = agenda.title.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 50);
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="Post_Test_${safeTitle}.xlsx"`);
  res.send(Buffer.from(buffer));
});

export default router;

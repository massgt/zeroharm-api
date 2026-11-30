import { Router, type IRouter } from "express";

import multer from "multer";

import * as xlsx from "xlsx";

import ExcelJS from "exceljs";

import fs from "node:fs/promises";

import {
	db,
	excelUploadsTable,
	reportEntriesTable,
	teamMembersTable,
	attendanceRecordsTable,
	attendanceUploadLinksTable,
} from "../db/index.js";

import { ListUploadsResponse } from "../api-zod/index.js";

import { and, desc, eq, inArray, notInArray, sql } from "drizzle-orm";

import { getGoogleSheetValues } from "../services/google-sheets.js";

import {
	getGoogleDriveFile,
	downloadGoogleDriveFile,
	testGoogleDriveFile,
} from "../services/google-drive.js";

import {
	parseGoogleDriveXlsx,
	type ParsedGoogleEntry,
} from "../services/google-sheet-stream.js";

import {
	appendExcelChunkToFile,
	createExcelChunkUploadUrl,
	deleteExcelChunks,
} from "../services/supabase-excel-storage.js";

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
import { requireAdmin } from "./auth.js";

const router: IRouter = Router();

// Lindungi hanya endpoint upload dan daftar upload.
// Jangan pasang middleware ini ke seluruh router karena router ini juga
// dilewati oleh endpoint lain seperti GET /weeks dan GET /dashboard.
router.use("/upload", requireAdmin);
router.use("/uploads", (req, res, next) => {
	if (req.method === "GET" && req.path === "/uploads/latest") {
		next();
		return;
	}
	requireAdmin(req, res, next);
});
const storage = multer.diskStorage({
	destination: "/tmp",
	filename: (_req, file, cb) => {
		const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_");
		cb(null, `${Date.now()}-${safeName}`);
	},
});

const upload = multer({
	storage,
	limits: { fileSize: 200 * 1024 * 1024 },
});

const COMPANY = "PT. Minergo Visi Maxima";

const GOOGLE_SHEET_SOURCES = [
	{
		name: "Hazard",
		companyColumn: "G",
	},
	{
		name: "Inspeksi",
		companyColumn: "E",
	},
	{
		name: "Observasi",
		companyColumn: "W",
	},
	{
		name: "OPK",
		companyColumn: "D",
	},
] as const;

function extractGoogleSpreadsheetId(url: string): string | null {
	try {
		const parsed = new URL(url);

		if (parsed.hostname !== "docs.google.com") {
			return null;
		}

		const match = parsed.pathname.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);

		return match?.[1] ?? null;
	} catch {
		return null;
	}
}

function buildGoogleSheetQueryUrl(
	spreadsheetId: string,
	sheetName: string,
	companyColumn: string,
): string {
	const query = `select * where ${companyColumn} = '${COMPANY.replace(/'/g, "''")}'`;

	const params = new URLSearchParams({
		sheet: sheetName,
		tqx: "out:csv",
		tq: query,
	});

	return `https://docs.google.com/spreadsheets/d/${spreadsheetId}/gviz/tq?${params.toString()}`;
}

async function downloadGoogleSheetTab(
	spreadsheetId: string,
	sheetName: string,
	companyColumn: string,
): Promise<Buffer> {
	const url = buildGoogleSheetQueryUrl(spreadsheetId, sheetName, companyColumn);

	const response = await fetch(url, {
		redirect: "follow",
		headers: {
			"User-Agent":
				"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/151 Safari/537.36",
			Accept: "text/csv,text/plain,*/*",
		},
	});

	if (!response.ok) {
		throw new Error(
			`Failed to download Google Sheet "${sheetName}": HTTP ${response.status}`,
		);
	}

	const text = await response.text();

	if (!text.trim()) {
		throw new Error(`Google Sheet "${sheetName}" returned empty data`);
	}

	return Buffer.from(text, "utf8");
}

function excelDateToYear(val: unknown): number {
	if (val instanceof Date) {
		return val.getFullYear();
	}

	if (typeof val === "number") {
		const excelEpoch = Date.UTC(1899, 11, 30);
		const date = new Date(excelEpoch + val * 24 * 60 * 60 * 1000);

		return date.getUTCFullYear();
	}

	if (typeof val === "string") {
		const parsed = new Date(val);

		if (!Number.isNaN(parsed.getTime())) {
			return parsed.getFullYear();
		}
	}

	return new Date().getFullYear();
}

type OPKSubType =
	| "keberadaan_pengawas"
	| "fungsi_pengawas"
	| "pencahayaan"
	| "p2h"
	| "seatbelt"
	| "simper"
	| "roster"
	| "fatigue"
	| "lototo";

interface ParsedEntry {
	sourceId: string;
	type: "tta" | "hazard" | "inspeksi" | "observasi" | "opk";
	subType?: OPKSubType;
	timeCompliance?: string;
	nik: string;
	week: string;
	month: number;
	year: number;
}

interface ParsedAttendanceEntry {
	nik: string;
	eventDate: string;
	eventType: string;
	week: string;
	month: number;
	year: number;
}

function normalizeCompanyName(value: unknown): string {
	return String(value ?? "")
		.toUpperCase()
		.replace(/[^A-Z0-9]/g, "");
}

function isMinergoCompany(value: unknown): boolean {
	return normalizeCompanyName(value) === normalizeCompanyName(COMPANY);
}

function getAttendanceEventDate(value: unknown): string | undefined {
	if (value instanceof Date && !Number.isNaN(value.getTime())) {
		return value.toISOString().slice(0, 10);
	}

	if (typeof value === "number" && Number.isFinite(value)) {
		const date = new Date(Date.UTC(1899, 11, 30) + value * 86400000);

		return date.toISOString().slice(0, 10);
	}

	const textValue = String(value ?? "").trim();

	if (!textValue) return undefined;

	// Format YYYY-MM-DD atau YYYY-MM-DDTHH:mm:ss
	const isoMatch = textValue.match(/^(\d{4})-(\d{2})-(\d{2})/);

	if (isoMatch) {
		return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
	}

	// Format DD/MM/YYYY atau DD-MM-YYYY
	const localMatch = textValue.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);

	if (localMatch) {
		const day = Number(localMatch[1]);
		const month = Number(localMatch[2]);
		const year = Number(localMatch[3]);

		const date = new Date(Date.UTC(year, month - 1, day));

		if (
			date.getUTCFullYear() === year &&
			date.getUTCMonth() === month - 1 &&
			date.getUTCDate() === day
		) {
			return [
				year,
				String(month).padStart(2, "0"),
				String(day).padStart(2, "0"),
			].join("-");
		}
	}

	return undefined;
}

function convertGoogleEntry(entry: ParsedGoogleEntry): ParsedEntry {
	return {
		sourceId: entry.sourceId,
		type: entry.type,
		subType: entry.subType,
		nik: entry.nik,
		week: entry.week,
		month: entry.month,
		year: entry.year,
		timeCompliance: entry.timeCompliance,
	};
}

// OPK sub-type mapping: normalized column value → subType key
// TODO: Update these mappings once OPK column indices are confirmed from the actual Excel file.
// Currently mapping based on expected "Jenis OPK" column values.

function normalizeOPKSubType(value: unknown): OPKSubType | undefined {
	const str = String(value ?? "")
		.trim()
		.toLowerCase();

	if (str.includes("sidak p2h")) return "p2h";

	if (str.includes("seatbelt")) return "seatbelt";

	if (str.includes("simper")) return "simper";

	if (str.includes("roster")) return "roster";

	if (str.includes("fatigue")) return "fatigue";

	if (str.includes("lototo")) return "lototo";

	if (str.includes("keberadaan pengawas")) return "keberadaan_pengawas";

	if (str.includes("fungsi pengawas")) return "fungsi_pengawas";

	if (str.includes("sidak pencahayaan")) return "pencahayaan";

	return undefined;
}

async function parseExcelStreaming(
	filePath: string,
	onEntry?: (entry: ParsedEntry) => Promise<void> | void,
): Promise<{
	entries: ParsedEntry[];
	attendanceEntries: ParsedAttendanceEntry[];
	rowsProcessed: number;
}> {
	const entries: ParsedEntry[] = [];
	const attendanceEntries: ParsedAttendanceEntry[] = [];
	let rowsProcessed = 0;

	const workbook = new ExcelJS.stream.xlsx.WorkbookReader(filePath, {
		entries: "ignore",
		sharedStrings: "cache",
		styles: "ignore",
		hyperlinks: "ignore",
		worksheets: "emit",
	});

	for await (const worksheet of workbook) {
		const sheetName = (worksheet as typeof worksheet & { name: string }).name;

		if (
			!["Hazard", "Inspeksi", "Observasi", "OPK", "Attendance"].includes(
				sheetName,
			)
		) {
			continue;
		}

		let isHeader = true;

		for await (const row of worksheet) {
			if (isHeader) {
				isHeader = false;
				continue;
			}

			const r: unknown[] = [];

			for (let i = 1; i <= row.cellCount; i++) {
				const cell = row.getCell(i);
				r[i - 1] = cell.value ?? "";
			}

			let entry: ParsedEntry | undefined;
			// Attendance: data Sosialisasi IBPR & Golden Rules
			if (sheetName === "Attendance") {
				// Kolom L: Perusahaan
				if (!isMinergoCompany(r[11])) continue;

				// Kolom G: NIK
				const nik = String(r[6] ?? "").trim();
				if (!nik) continue;

				// Kolom B: Tanggal Event
				const eventDate = getAttendanceEventDate(r[1]);
				if (!eventDate) continue;

				// Kolom D: Tipe Event
				const eventType = String(r[3] ?? "").trim();

				const normalizeAttendanceEventType = (value: unknown) =>
	String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

const allowedAttendanceEventTypes = new Set([
	"SAFETYTALK",
	"SAFETYTALKSOSIALISASIIBPRDANSOSIALISASIGOLDENRULES",
	"P5MSOSIALISASIIBPRDANSOSIALISASIGOLDENRULES",
	"SOSIALISASIGOLDENRULES",
	"SOSIALISASIIBPR",
]);

				if (!allowedAttendanceEventTypes.has(normalizeAttendanceEventType(eventType))) {
					continue;
				}

				// Kolom Q: Week
				const week = String(r[16] ?? "").trim();
				if (!week) continue;

				// Kolom R: Month
				const month = Number(r[17]);

				if (!Number.isInteger(month) || month < 1 || month > 12) {
					continue;
				}

				// Tahun mengikuti tanggal event pada kolom B
				const year = Number(eventDate.slice(0, 4));

				attendanceEntries.push({
					nik,
					eventDate,
					eventType,
					week,
					month,
					year,
				});

				continue;
			}

			if (sheetName === "Hazard") {
				if (String(r[6] ?? "").trim() !== COMPANY) continue;

				const nik = String(r[2] ?? "").trim();
				if (!nik) continue;

				const week = String(r[31] ?? "").trim();
				const month = Number(r[32]) || 0;
				const year = excelDateToYear(r[22]);
				const sourceId = String(r[0] ?? "").trim();

				if (!sourceId || !week) continue;

				entry = {
					sourceId: `haz_${sourceId}`,
					type: "hazard",
					nik,
					week,
					month,
					year,
				};

				await onEntry?.(entry);
				entries.push(entry);

				const jenisTemuan = String(r[15] ?? "")
					.trim()
					.toUpperCase();

				if (jenisTemuan === "TTA") {
					const ttaEntry: ParsedEntry = {
						sourceId: `tta_${sourceId}`,
						type: "tta",
						nik,
						week,
						month,
						year,
					};

					await onEntry?.(ttaEntry);
					entries.push(ttaEntry);
				}

				rowsProcessed++;
				continue;
			}

			if (sheetName === "Inspeksi") {
				if (String(r[4] ?? "").trim() !== COMPANY) continue;

				const nik = String(r[2] ?? "").trim();
				if (!nik) continue;

				const week = String(r[22] ?? "").trim();
				const month = Number(r[23]) || 0;
				const year = excelDateToYear(r[16]);
				const sourceId = String(r[6] ?? "").trim();
				const timeCompliance = String(r[25] ?? "").trim();

				if (!sourceId || !week) continue;

				entry = {
					sourceId: `ins_${sourceId}`,
					type: "inspeksi",
					nik,
					week,
					month,
					year,
					timeCompliance: timeCompliance || undefined,
				};

				await onEntry?.(entry);
				entries.push(entry);

				rowsProcessed++;
				continue;
			}

			if (sheetName === "Observasi") {
				if (String(r[22] ?? "").trim() !== COMPANY) continue;

				const nik = String(r[18] ?? "").trim();
				if (!nik) continue;

				const week = String(r[23] ?? "").trim();
				const month = Number(r[24]) || 0;
				const year = excelDateToYear(r[5]);
				const sourceId = String(r[0] ?? "").trim();

				if (!sourceId || !week) continue;

				entry = {
					sourceId: `obs_${sourceId}`,
					type: "observasi",
					nik,
					week,
					month,
					year,
				};

				await onEntry?.(entry);
				entries.push(entry);

				rowsProcessed++;
				continue;
			}

			if (sheetName === "OPK") {
				if (String(r[3] ?? "").trim() !== COMPANY) continue;

				const nik = String(r[2] ?? "").trim();
				if (!nik) continue;

				const week = String(r[18] ?? "").trim();
				if (!week) continue;

				const month = Number(r[19]) || 0;
				const year = excelDateToYear(r[16]);
				const sourceId = String(r[0] ?? "").trim();

				if (!sourceId) continue;

				const jenisPekerjaan = String(r[15] ?? "").trim();
				const status = Number(r[17]) || 0;

				if (status !== 1) continue;

				const subType = normalizeOPKSubType(jenisPekerjaan);

				if (!subType) continue;

				entry = {
					sourceId: `opk_${sourceId}`,
					type: "opk",
					subType,
					nik,
					week,
					month,
					year,
				};

				await onEntry?.(entry);
				entries.push(entry);

				rowsProcessed++;
			}
		}
	}

	return {
		entries,
		attendanceEntries,
		rowsProcessed,
	};
}

async function parseGoogleSheet(spreadsheetId: string): Promise<{
	entries: ParsedEntry[];
	rowsProcessed: number;
	sheetsProcessed: string[];
}> {
	const entries: ParsedEntry[] = [];
	let rowsProcessed = 0;
	const sheetsProcessed: string[] = [];

	for (const source of GOOGLE_SHEET_SOURCES) {
		const csvBuffer = await downloadGoogleSheetTab(
			spreadsheetId,
			source.name,
			source.companyColumn,
		);

		const wb = xlsx.read(csvBuffer, {
			type: "buffer",
			cellStyles: false,
			cellHTML: false,
			cellFormula: false,
			cellNF: false,
			cellDates: false,
		});

		const ws = wb.Sheets[wb.SheetNames[0]];

		if (!ws) {
			throw new Error(`Google Sheet "${source.name}" returned no worksheet`);
		}

		const rows = xlsx.utils.sheet_to_json<unknown[]>(ws, {
			header: 1,
			defval: "",
		});

		if (rows.length <= 1) {
			sheetsProcessed.push(source.name);
			continue;
		}

		if (source.name === "Hazard") {
			for (let i = 1; i < rows.length; i++) {
				const r = rows[i] as unknown[];

				const nik = String(r[2] ?? "").trim();
				if (!nik) continue;

				const week = String(r[31] ?? "").trim();
				const month = Number(r[32]) || 0;
				const year = excelDateToYear(r[22]);
				const sourceId = String(r[0] ?? "").trim();

				if (!sourceId || !week) continue;

				entries.push({
					sourceId: `haz_${sourceId}`,
					type: "hazard",
					nik,
					week,
					month,
					year,
				});

				const jenisTemuan = String(r[15] ?? "")
					.trim()
					.toUpperCase();

				if (jenisTemuan === "TTA") {
					entries.push({
						sourceId: `tta_${sourceId}`,
						type: "tta",
						nik,
						week,
						month,
						year,
					});
				}

				rowsProcessed++;
			}
		}

		if (source.name === "Inspeksi") {
			for (let i = 1; i < rows.length; i++) {
				const r = rows[i] as unknown[];

				const nik = String(r[2] ?? "").trim();
				if (!nik) continue;

				const week = String(r[22] ?? "").trim();
				const month = Number(r[23]) || 0;
				const year = excelDateToYear(r[16]);
				const sourceId = String(r[6] ?? "").trim();
				const timeCompliance = String(r[25] ?? "").trim();

				if (!sourceId || !week) continue;

				entries.push({
					sourceId: `ins_${sourceId}`,
					type: "inspeksi",
					nik,
					week,
					month,
					year,
					timeCompliance: timeCompliance || undefined,
				});

				rowsProcessed++;
			}
		}

		if (source.name === "Observasi") {
			for (let i = 1; i < rows.length; i++) {
				const r = rows[i] as unknown[];

				const nik = String(r[18] ?? "").trim();
				if (!nik) continue;

				const week = String(r[23] ?? "").trim();
				const month = Number(r[24]) || 0;
				const year = excelDateToYear(r[5]);
				const sourceId = String(r[0] ?? "").trim();

				if (!sourceId || !week) continue;

				entries.push({
					sourceId: `obs_${sourceId}`,
					type: "observasi",
					nik,
					week,
					month,
					year,
				});

				rowsProcessed++;
			}
		}

		if (source.name === "OPK") {
			for (let i = 1; i < rows.length; i++) {
				const r = rows[i] as unknown[];

				const nik = String(r[2] ?? "").trim();
				if (!nik) continue;

				const week = String(r[18] ?? "").trim();
				if (!week) continue;

				const month = Number(r[19]) || 0;
				const year = excelDateToYear(r[16]);
				const sourceId = String(r[0] ?? "").trim();

				if (!sourceId) continue;

				const jenisPekerjaan = String(r[15] ?? "").trim();
				const status = Number(r[17]) || 0;

				if (status !== 1) continue;

				const subType = normalizeOPKSubType(jenisPekerjaan);

				if (!subType) continue;

				entries.push({
					sourceId: `opk_${sourceId}`,
					type: "opk",
					subType,
					nik,
					week,
					month,
					year,
				});

				rowsProcessed++;
			}
		}

		sheetsProcessed.push(source.name);
	}

	return {
		entries,
		rowsProcessed,
		sheetsProcessed,
	};
}

type UploadProgressStageStatus =
	| "pending"
	| "processing"
	| "completed"
	| "failed";

type UploadProgressUpdate = {
	progress: number;
	message: string;
	stageId: string;
	stageStatus: UploadProgressStageStatus;
};

type UploadProgressCallback = (update: UploadProgressUpdate) => void;

function emitUploadProgress(
	res: { write: (data: string) => unknown },
	update: UploadProgressUpdate,
) {
	res.write(`${JSON.stringify(update)}\n`);
}

function logUploadStage(
	stage: string,
	startedAt: number,
	details: Record<string, unknown> = {},
) {
	console.log(
		JSON.stringify({
			scope: "google_sheet_upload",
			stage,
			durationMs: Math.round(performance.now() - startedAt),
			timestamp: new Date().toISOString(),
			...details,
		}),
	);
}

async function saveGoogleSheetData(
	spreadsheetId: string,
	sourceUrl: string,
	onProgress?: UploadProgressCallback,
): Promise<{
	uploadId: number;
	entries: number;
	attendanceRows: number;
	rowsProcessed: number;
	weeksFound: string[];
}> {
	// ==========================================
	// 1. PARSE GOOGLE SHEETS
	// ==========================================
	const totalStartedAt = performance.now();

	onProgress?.({
		progress: 5,
		message: "Menghubungkan ke Google Sheet...",
		stageId: "read",
		stageStatus: "processing",
	});

	// 1. PARSE GOOGLE SHEETS
	const parseStartedAt = performance.now();

	logUploadStage("google_sheet_parse_started", parseStartedAt, {
		spreadsheetId,
	});

	onProgress?.({
		progress: 10,
		message: "Sedang membaca sumber data Google Sheet...",
		stageId: "read",
		stageStatus: "processing",
	});

	const entries: ParsedEntry[] = [];

	const result = await parseGoogleDriveXlsx(spreadsheetId, (entry) => {
		entries.push(convertGoogleEntry(entry));
	});

	logUploadStage("google_sheet_parse_completed", parseStartedAt, {
		spreadsheetId,
		sapEntries: entries.length,
		attendanceEntries: result.attendanceEntries.length,
		rowsProcessed: result.rowsProcessed,
		sheetsProcessed: result.sheetsProcessed,
	});

	onProgress?.({
		progress: 25,
		message: "Pembacaan selesai. Memvalidasi data...",
		stageId: "parse",
		stageStatus: "completed",
	});

	// ==========================================
	// 2. VALIDASI DATA
	// ==========================================
	if (entries.length === 0 && result.attendanceEntries.length === 0) {
		throw new Error(
			"No PT. Minergo Visi Maxima data found in the Google Spreadsheet",
		);
	}

	// ==========================================
	// 3. SIMPAN SAP + ATTENDANCE
	//    MENGGUNAKAN FUNGSI YANG SAMA
	// ==========================================
	const saveStartedAt = performance.now();

	logUploadStage("google_sheet_save_started", saveStartedAt, {
		spreadsheetId,
		sapEntries: entries.length,
		attendanceEntries: result.attendanceEntries.length,
	});

	const saveResult = await saveParsedEntries(
		entries,
		result.rowsProcessed,
		{
			filename: `Google Sheet ${spreadsheetId}`,
			sourceType: "google_sheet",
			sourceUrl,
			sourceId: spreadsheetId,
		},
		result.attendanceEntries,
		onProgress,
	);

	logUploadStage("google_sheet_save_completed", saveStartedAt, {
		spreadsheetId,
		uploadId: saveResult.uploadId,
		sapRows: saveResult.minergoRows,
		attendanceRows: saveResult.attendanceRows,
	});

	// ==========================================
	// 4. RESPONSE
	// ==========================================
	logUploadStage("google_sheet_upload_completed", totalStartedAt, {
		spreadsheetId,
		uploadId: saveResult.uploadId,
	});
	return {
		uploadId: saveResult.uploadId,
		entries: saveResult.minergoRows,
		attendanceRows: saveResult.attendanceRows,
		rowsProcessed: result.rowsProcessed,
		weeksFound: saveResult.weeksFound,
	};
}

async function reconcileBeforeUpload(
	tx: DbTransaction,
	deduped: ParsedEntry[],
	weeksFound: string[],
	options: {
		sourceType: "manual" | "google_sheet";
		sourceId?: string;
	},
) {
	if (deduped.length === 0) return;

	const newLatestPeriod = deduped.reduce(
		(max, entry) => Math.max(max, entry.year * 100 + entry.month),
		Number.NEGATIVE_INFINITY,
	);

	const newWeeks = [...new Set(weeksFound)];

	// Ambil metadata upload melalui transaksi yang sama.
	const previousUploads = await tx
		.select({
			id: excelUploadsTable.id,
			sourceId: excelUploadsTable.sourceId,
			sourceType: excelUploadsTable.sourceType,
		})
		.from(excelUploadsTable);

	const uploadIds = previousUploads.map((upload) => upload.id);

	if (uploadIds.length === 0) return;

	// Ambil kombinasi periode dan minggu yang unik saja.
	const previousEntries = await tx
		.selectDistinct({
			uploadId: reportEntriesTable.uploadId,
			week: reportEntriesTable.week,
			month: reportEntriesTable.month,
			year: reportEntriesTable.year,
		})
		.from(reportEntriesTable)
		.where(inArray(reportEntriesTable.uploadId, uploadIds));

	const entriesByUpload = new Map<
		number,
		{ week: string; month: number; year: number }[]
	>();

	for (const entry of previousEntries) {
		const rows = entriesByUpload.get(entry.uploadId) ?? [];
		rows.push(entry);
		entriesByUpload.set(entry.uploadId, rows);
	}

	const fullDeleteUploadIds: number[] = [];
	const partialDeleteUploadIds: number[] = [];

	for (const previousUpload of previousUploads) {
		const sameGoogleSheet =
			options.sourceType === "google_sheet" &&
			previousUpload.sourceType === "google_sheet" &&
			previousUpload.sourceId === options.sourceId;

		if (sameGoogleSheet) {
			fullDeleteUploadIds.push(previousUpload.id);
			continue;
		}

		const rows = entriesByUpload.get(previousUpload.id);
		if (!rows?.length) continue;

		const previousLatestPeriod = rows.reduce(
			(max, entry) => Math.max(max, entry.year * 100 + entry.month),
			Number.NEGATIVE_INFINITY,
		);

		if (previousLatestPeriod > newLatestPeriod) continue;
		if (previousLatestPeriod === newLatestPeriod) {
			fullDeleteUploadIds.push(previousUpload.id);
			continue;
		}

		if (newWeeks.length > 0) {
			partialDeleteUploadIds.push(previousUpload.id);
		}
	}

	// Hapus semua upload yang harus diganti dalam satu query.
	if (fullDeleteUploadIds.length > 0) {
		await tx
			.delete(reportEntriesTable)
			.where(inArray(reportEntriesTable.uploadId, fullDeleteUploadIds));
	}

	// Untuk periode lama, pertahankan minggu yang masih digunakan.
	if (partialDeleteUploadIds.length > 0 && newWeeks.length > 0) {
		await tx
			.delete(reportEntriesTable)
			.where(
				and(
					inArray(reportEntriesTable.uploadId, partialDeleteUploadIds),
					sql`(${reportEntriesTable.year} * 100 + ${reportEntriesTable.month}) < ${newLatestPeriod}`,
					notInArray(reportEntriesTable.week, newWeeks),
				),
			);
	}
}

async function deleteOrphanAttendanceRecords(tx: DbTransaction) {
	await tx.execute(sql`DELETE FROM attendance_records ar
		WHERE NOT EXISTS (
			SELECT 1
			FROM attendance_upload_links aul
			WHERE aul.attendance_id = ar.id
		)`);
}

async function reconcileAttendanceBeforeUpload(
	tx: DbTransaction,
	attendanceEntries: ParsedAttendanceEntry[],
	options: {
		sourceType: "manual" | "google_sheet";
		sourceId?: string;
	},
) {
	if (attendanceEntries.length === 0) return;

	const newLatestPeriod = attendanceEntries.reduce(
		(max, entry) => Math.max(max, entry.year * 100 + entry.month),
		Number.NEGATIVE_INFINITY,
	);
	const newWeeks = [...new Set(attendanceEntries.map((entry) => entry.week))];

	const previousUploads = await tx
		.select({
			id: excelUploadsTable.id,
			sourceId: excelUploadsTable.sourceId,
			sourceType: excelUploadsTable.sourceType,
		})
		.from(excelUploadsTable);

	const uploadIds = previousUploads.map((upload) => upload.id);
	if (uploadIds.length === 0) return;

	// Resolve each upload's Attendance periods through the many-to-many links.
	const previousEntries = await tx
		.selectDistinct({
			linkId: attendanceUploadLinksTable.id,
			uploadId: attendanceUploadLinksTable.uploadId,
			week: attendanceRecordsTable.week,
			month: attendanceRecordsTable.month,
			year: attendanceRecordsTable.year,
		})
		.from(attendanceUploadLinksTable)
		.innerJoin(
			attendanceRecordsTable,
			eq(attendanceUploadLinksTable.attendanceId, attendanceRecordsTable.id),
		)
		.where(inArray(attendanceUploadLinksTable.uploadId, uploadIds));

	const entriesByUpload = new Map<
		number,
		{ linkId: number; week: string; month: number; year: number }[]
	>();
	for (const entry of previousEntries) {
		const rows = entriesByUpload.get(entry.uploadId) ?? [];
		rows.push(entry);
		entriesByUpload.set(entry.uploadId, rows);
	}

	const fullDeleteUploadIds: number[] = [];
	const partialDeleteUploadIds: number[] = [];
	for (const previousUpload of previousUploads) {
		const sameGoogleSheet =
			options.sourceType === "google_sheet" &&
			previousUpload.sourceType === "google_sheet" &&
			previousUpload.sourceId === options.sourceId;

		if (sameGoogleSheet) {
			fullDeleteUploadIds.push(previousUpload.id);
			continue;
		}

		const rows = entriesByUpload.get(previousUpload.id);
		if (!rows?.length) continue;

		const previousLatestPeriod = rows.reduce(
			(max, entry) => Math.max(max, entry.year * 100 + entry.month),
			Number.NEGATIVE_INFINITY,
		);
		if (previousLatestPeriod > newLatestPeriod) continue;
		if (previousLatestPeriod === newLatestPeriod) {
			fullDeleteUploadIds.push(previousUpload.id);
			continue;
		}
		if (newWeeks.length > 0) partialDeleteUploadIds.push(previousUpload.id);
	}

	// Remove only the replaced upload relationships. Shared Attendance rows survive.
	if (fullDeleteUploadIds.length > 0) {
		await tx
			.delete(attendanceUploadLinksTable)
			.where(inArray(attendanceUploadLinksTable.uploadId, fullDeleteUploadIds));
	}

	if (partialDeleteUploadIds.length > 0 && newWeeks.length > 0) {
		const obsoleteLinks = await tx
			.select({ id: attendanceUploadLinksTable.id })
			.from(attendanceUploadLinksTable)
			.innerJoin(
				attendanceRecordsTable,
				eq(attendanceUploadLinksTable.attendanceId, attendanceRecordsTable.id),
			)
			.where(
				and(
					inArray(attendanceUploadLinksTable.uploadId, partialDeleteUploadIds),
					sql`(${attendanceRecordsTable.year} * 100 + ${attendanceRecordsTable.month}) < ${newLatestPeriod}`,
					notInArray(attendanceRecordsTable.week, newWeeks),
				),
			);

		if (obsoleteLinks.length > 0) {
			await tx
				.delete(attendanceUploadLinksTable)
				.where(inArray(attendanceUploadLinksTable.id, obsoleteLinks.map((link) => link.id)));
		}
	}

	await deleteOrphanAttendanceRecords(tx);
}

async function saveParsedEntries(
	entries: ParsedEntry[],
	rowsProcessed: number,
	options: {
		filename: string;
		sourceType: "manual" | "google_sheet";
		sourceUrl?: string;
		sourceId?: string;
	},
	attendanceEntries: ParsedAttendanceEntry[] = [],
	onProgress?: UploadProgressCallback,
) {
	const totalStartedAt = performance.now();

	// 1. DEDUPLICATE SAP
	const sapDedupStartedAt = performance.now();

	const uniqueEntries = new Map<string, ParsedEntry>();

	for (const e of entries) {
		uniqueEntries.set(`${e.sourceId}|${e.type}|${e.subType ?? ""}`, e);
	}

	const deduped = Array.from(uniqueEntries.values());
	const weeksFound = Array.from(new Set(deduped.map((e) => e.week))).sort();

	logUploadStage("deduplicate_sap", sapDedupStartedAt, {
		inputRows: entries.length,
		outputRows: deduped.length,
	});

	// 2. DEDUPLICATE ATTENDANCE
	const attendanceDedupStartedAt = performance.now();

	const uniqueAttendance = new Map<string, ParsedAttendanceEntry>();

	for (const e of attendanceEntries) {
		const key = [e.nik, e.eventDate, e.eventType, e.week, e.month, e.year].join(
			"|",
		);

		uniqueAttendance.set(key, e);
	}

	const dedupedAttendance = Array.from(uniqueAttendance.values());

	logUploadStage("deduplicate_attendance", attendanceDedupStartedAt, {
		inputRows: attendanceEntries.length,
		outputRows: dedupedAttendance.length,
	});

	const BATCH = 500;

	onProgress?.({
		progress: 40,
		message: "Sedang melakukan rekonsiliasi data...",
		stageId: "reconcile",
		stageStatus: "processing",
	});

	// 3. DATABASE TRANSACTION
	const transactionStartedAt = performance.now();
	logUploadStage("database_transaction_started", transactionStartedAt, {
		sapRows: deduped.length,
		attendanceRows: dedupedAttendance.length,
	});

	try {
		const result = await db.transaction(async (tx) => {
			// A. RECONCILE SAP
			const reconcileSAPStartedAt = performance.now();
			logUploadStage("reconcile_sap_started", reconcileSAPStartedAt, {
				sapRows: deduped.length,
			});

			await reconcileBeforeUpload(tx, deduped, weeksFound, {
				sourceType: options.sourceType,
				sourceId: options.sourceId,
			});

			logUploadStage("reconcile_sap", reconcileSAPStartedAt);

			// B. RECONCILE ATTENDANCE
			const reconcileAttendanceStartedAt = performance.now();

			logUploadStage(
				"reconcile_attendance_started",
				reconcileAttendanceStartedAt,
				{
					attendanceRows: dedupedAttendance.length,
				},
			);

			await reconcileAttendanceBeforeUpload(tx, dedupedAttendance, {
				sourceType: options.sourceType,
				sourceId: options.sourceId,
			});

			logUploadStage("reconcile_attendance", reconcileAttendanceStartedAt);
			onProgress?.({
				progress: 60,
				message: "Rekonsiliasi data selesai. Menyiapkan penyimpanan SAP...",
				stageId: "reconcile",
				stageStatus: "completed",
			});

			// C. INSERT METADATA
			const metadataStartedAt = performance.now();
			logUploadStage("insert_metadata_started", metadataStartedAt);

			const [uploadRecord] = await tx
				.insert(excelUploadsTable)
				.values({
					filename: options.filename,
					sourceType: options.sourceType,
					sourceUrl: options.sourceUrl ?? null,
					sourceId: options.sourceId ?? null,
					lastSyncedAt:
						options.sourceType === "google_sheet" ? new Date() : null,
					weeksFound,
					rowsProcessed,
				})
				.returning();

			logUploadStage("insert_metadata", metadataStartedAt, {
				uploadId: uploadRecord.id,
			});

			// D. INSERT SAP
			onProgress?.({
				progress: 65,
				message: "Sedang menyimpan data SAP...",
				stageId: "insert_sap",
				stageStatus: "processing",
			});
			const toInsertSAP = deduped.map((e) => ({
				uploadId: uploadRecord.id,
				sourceId: e.sourceId,
				type: e.type,
				subType: e.subType ?? null,
				nik: e.nik,
				week: e.week,
				month: e.month,
				year: e.year,
				timeCompliance: e.timeCompliance ?? null,
			}));

			const insertSAPStartedAt = performance.now();
			let sapBatches = 0;

			for (let i = 0; i < toInsertSAP.length; i += BATCH) {
				const batchStartedAt = performance.now();

				// LOG SEBELUM INSERT SAP
				logUploadStage("insert_sap_batch_started", batchStartedAt, {
					batch: sapBatches + 1,
					batchRows: Math.min(BATCH, toInsertSAP.length - i),
				});

				await tx
					.insert(reportEntriesTable)
					.values(toInsertSAP.slice(i, i + BATCH))
					.onConflictDoNothing();

				sapBatches++;

				logUploadStage("insert_sap_batch", batchStartedAt, {
					batch: sapBatches,
					batchRows: Math.min(BATCH, toInsertSAP.length - i),
				});
			}

			logUploadStage("insert_sap_total", insertSAPStartedAt, {
				totalRows: toInsertSAP.length,
				batches: sapBatches,
			});
			onProgress?.({
				progress: 82,
				message: "Penyimpanan data SAP selesai.",
				stageId: "insert_sap",
				stageStatus: "completed",
			});

			// E. INSERT ATTENDANCE AND LINK EACH RECORD TO THIS UPLOAD
			const toInsertAttendance = dedupedAttendance.map((e) => ({
				uploadId: uploadRecord.id,
				nik: e.nik,
				eventDate: e.eventDate,
				eventType: e.eventType,
				week: e.week,
				month: e.month,
				year: e.year,
				sourceFile: options.filename,
			}));
			onProgress?.({
				progress: 85,
				message: "Sedang menyimpan data Attendance...",
				stageId: "insert_attendance",
				stageStatus: "processing",
			});
			const insertAttendanceStartedAt = performance.now();
			let attendanceBatches = 0;
			let attendanceLinksCreated = 0;

			for (let i = 0; i < toInsertAttendance.length; i += BATCH) {
				const batchStartedAt = performance.now();
				const batch = toInsertAttendance.slice(i, i + BATCH);

				logUploadStage("insert_attendance_batch_started", batchStartedAt, {
					batch: attendanceBatches + 1,
					batchRows: batch.length,
				});

				// Insert only new unique events; existing events are resolved below.
				await tx
					.insert(attendanceRecordsTable)
					.values(batch)
					.onConflictDoNothing();

				// Resolve IDs for both newly inserted and previously existing events.
				const tuples = batch.map((entry) =>
					sql`(${entry.nik}, ${entry.eventDate}::date, ${entry.eventType}, ${entry.week}, ${entry.month}, ${entry.year})`,
				);
				const matchedRecords = await tx
					.select({ id: attendanceRecordsTable.id })
					.from(attendanceRecordsTable)
					.where(
						sql`(${attendanceRecordsTable.nik}, ${attendanceRecordsTable.eventDate}, ${attendanceRecordsTable.eventType}, ${attendanceRecordsTable.week}, ${attendanceRecordsTable.month}, ${attendanceRecordsTable.year}) IN (${sql.join(tuples, sql`, `)})`,
					);

				if (matchedRecords.length > 0) {
					const links = matchedRecords.map((record) => ({
						attendanceId: record.id,
						uploadId: uploadRecord.id,
					}));
					await tx
						.insert(attendanceUploadLinksTable)
						.values(links)
						.onConflictDoNothing();
					attendanceLinksCreated += links.length;
				}

				attendanceBatches++;
				logUploadStage("insert_attendance_batch", batchStartedAt, {
					batch: attendanceBatches,
					batchRows: batch.length,
					matchedRecords: matchedRecords.length,
				});
			}

			logUploadStage("insert_attendance_total", insertAttendanceStartedAt, {
				totalRows: toInsertAttendance.length,
				batches: attendanceBatches,
				linksCreated: attendanceLinksCreated,
			});
			onProgress?.({
				progress: 95,
				message: "Penyimpanan data Attendance selesai.",
				stageId: "insert_attendance",
				stageStatus: "completed",
			});

			return {
				uploadId: uploadRecord.id,
			};
		});

		logUploadStage("database_transaction_completed", transactionStartedAt, {
			uploadId: result.uploadId,
		});

		onProgress?.({
			progress: 99,
			message: "Finalisasi upload...",
			stageId: "finalize",
			stageStatus: "processing",
		});

		logUploadStage("save_parsed_entries_completed", totalStartedAt, {
			uploadId: result.uploadId,
			sapRows: deduped.length,
			attendanceRows: dedupedAttendance.length,
			rowsProcessed,
		});

		return {
			uploadId: result.uploadId,
			weeksFound,
			rowsProcessed,
			minergoRows: deduped.length,
			attendanceRows: dedupedAttendance.length,
		};
	} catch (error) {
		logUploadStage("database_transaction_failed", transactionStartedAt, {
			error: error instanceof Error ? error.message : String(error),
		});

		throw error;
	}
}

router.post(
	"/upload/google-sheet/test-stream",
	async (req, res): Promise<void> => {
		try {
			const { url } = req.body as { url?: string };

			if (!url) {
				res.status(400).json({
					error: "Google Spreadsheet URL is required",
				});
				return;
			}

			const spreadsheetId = extractGoogleSpreadsheetId(url);

			if (!spreadsheetId) {
				res.status(400).json({
					error: "Invalid Google Spreadsheet URL",
				});
				return;
			}

			req.log.info(
				{ spreadsheetId },
				"Testing streaming Google Drive XLSX parser",
			);

			const result = await parseGoogleDriveXlsx(spreadsheetId);

			res.json({
				success: true,
				spreadsheetId,
				...result,
			});
		} catch (err) {
			req.log.error({ err }, "Streaming Google Drive XLSX test failed");

			res.status(500).json({
				error: String(err),
			});
		}
	},
);

router.post(
	"/upload/google-sheet/test-api",
	async (req, res): Promise<void> => {
		try {
			const { url } = req.body as { url?: string };

			if (!url) {
				res.status(400).json({
					error: "Google Spreadsheet URL is required",
				});
				return;
			}

			const spreadsheetId = extractGoogleSpreadsheetId(url);

			if (!spreadsheetId) {
				res.status(400).json({
					error: "Invalid Google Spreadsheet URL",
				});
				return;
			}

			req.log.info({ spreadsheetId }, "Testing Google Drive metadata access");

			const file = await getGoogleDriveFile(spreadsheetId);

			res.json({
				success: true,
				spreadsheetId,
				file,
			});
		} catch (err) {
			req.log.error({ err }, "Google Drive metadata test failed");

			res.status(500).json({
				error: String(err),
			});
		}
	},
);

router.post(
	"/upload/google-sheet/test-api",
	async (req, res): Promise<void> => {
		try {
			const { url } = req.body as { url?: string };

			if (!url) {
				res.status(400).json({
					error: "Google Spreadsheet URL is required",
				});
				return;
			}

			const spreadsheetId = extractGoogleSpreadsheetId(url);

			if (!spreadsheetId) {
				res.status(400).json({
					error: "Invalid Google Spreadsheet URL",
				});
				return;
			}

			req.log.info({ spreadsheetId }, "Testing Google Drive API access");

			const file = await testGoogleDriveFile(spreadsheetId);

			res.json({
				success: true,
				spreadsheetId,
				file,
			});
		} catch (err) {
			req.log.error({ err }, "Google Drive API test failed");

			res.status(500).json({
				error: String(err),
			});
		}
	},
);

router.post("/upload/google-sheet", async (req, res): Promise<void> => {
	try {
		const { url } = req.body as { url?: string };

		if (!url) {
			res.status(400).json({
				error: "Google Spreadsheet URL is required",
			});
			return;
		}

		const spreadsheetId = extractGoogleSpreadsheetId(url);

		if (!spreadsheetId) {
			res.status(400).json({
				error: "Invalid Google Spreadsheet URL",
			});
			return;
		}

		req.log.info({ spreadsheetId }, "Processing Google Spreadsheet upload");

		// Aktifkan streaming response
		res.status(200);
		res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
		res.setHeader("Cache-Control", "no-cache, no-transform");
		res.setHeader("Connection", "keep-alive");
		res.setHeader("X-Accel-Buffering", "no");
		res.flushHeaders();

		// Proses Google Sheet dan kirim progress ke frontend
		const result = await saveGoogleSheetData(spreadsheetId, url, (update) =>
			emitUploadProgress(res, update),
		);

		req.log.info(
			{
				uploadId: result.uploadId,
				spreadsheetId,
				minergoRows: result.entries,
				weeks: result.weeksFound,
			},
			"Google Spreadsheet processed",
		);

		// Kirim progress 100% setelah proses berhasil
		emitUploadProgress(res, {
			progress: 100,
			message: "Upload Google Sheet berhasil.",
			stageId: "finalize",
			stageStatus: "completed",
		});

		// Kirim hasil akhir
		res.write(
			`${JSON.stringify({
				event: "complete",
				success: true,
				sourceType: "google_sheet",
				uploadId: result.uploadId,
				spreadsheetId,
				weeksFound: result.weeksFound,
				rowsProcessed: result.rowsProcessed,
				minergoRows: result.entries,
			})}\n`,
		);

		res.end();
	} catch (err) {
		req.log.error({ err }, "Google Spreadsheet upload failed");

		if (res.headersSent) {
			res.write(
				`${JSON.stringify({
					event: "error",
					error: err instanceof Error ? err.message : String(err),
				})}\n`,
			);
			res.end();
		} else {
			res.status(500).json({
				error: String(err),
			});
		}
	}
});

router.post("/upload/excel-chunk-url", async (req, res): Promise<void> => {
	try {
		const body = req.body as {
			sessionId?: string;
			chunkIndex?: number;
		};

		const sessionId = String(body.sessionId ?? "").trim();
		const chunkIndex = Number(body.chunkIndex);

		if (!sessionId || !/^[a-f0-9-]{36}$/i.test(sessionId)) {
			res.status(400).json({
				error: "Invalid sessionId",
			});
			return;
		}

		if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
			res.status(400).json({
				error: "Invalid chunkIndex",
			});
			return;
		}

		const path = `excel/${sessionId}/${chunkIndex}.part`;

		const result = await createExcelChunkUploadUrl(path);

		res.json({
			signedUrl: result.signedUrl,
		});
	} catch (err) {
		req.log.error({ err }, "Failed to create Excel chunk upload URL");

		res.status(500).json({
			error: String(err),
		});
	}
});

router.post("/upload/excel-chunked", async (req, res): Promise<void> => {
	let tempFilePath: string | undefined;
	let chunkPaths: string[] = [];

	try {
		const body = req.body as {
			filename?: string;
			sessionId?: string;
			totalChunks?: number;
		};

		const filename = String(body.filename ?? "").trim();
		const sessionId = String(body.sessionId ?? "").trim();
		const totalChunks = Number(body.totalChunks);

		if (!filename) {
			res.status(400).json({
				error: "filename is required",
			});
			return;
		}

		if (!sessionId || !/^[a-f0-9-]{36}$/i.test(sessionId)) {
			res.status(400).json({
				error: "Invalid sessionId",
			});
			return;
		}

		if (
			!Number.isInteger(totalChunks) ||
			totalChunks < 1 ||
			totalChunks > 100
		) {
			res.status(400).json({
				error: "Invalid totalChunks",
			});
			return;
		}

		// Aktifkan streaming response
		res.status(200);
		res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
		res.setHeader("Cache-Control", "no-cache, no-transform");
		res.setHeader("Connection", "keep-alive");
		res.setHeader("X-Accel-Buffering", "no");
		res.flushHeaders();

		const sendProgress = (update: UploadProgressUpdate) => {
			emitUploadProgress(res, update);
		};

		sendProgress({
			progress: 5,
			message: "Menyiapkan file Excel...",
			stageId: "read",
			stageStatus: "processing",
		});

		chunkPaths = Array.from(
			{ length: totalChunks },
			(_, index) => `excel/${sessionId}/${index}.part`,
		);

		const safeFilename = filename.replace(/[^a-zA-Z0-9._-]/g, "_");

		tempFilePath = `/tmp/${Date.now()}-${safeFilename}`;

		req.log.info(
			{
				filename,
				sessionId,
				totalChunks,
			},
			"Processing chunked Excel upload",
		);

		for (let i = 0; i < chunkPaths.length; i++) {
			await appendExcelChunkToFile({
				path: chunkPaths[i],
				outputPath: tempFilePath,
				truncate: i === 0,
			});
		}

		sendProgress({
			progress: 10,
			message: "File Excel berhasil disiapkan. Memulai parsing...",
			stageId: "read",
			stageStatus: "completed",
		});

		sendProgress({
			progress: 15,
			message: "Sedang membaca dan memvalidasi file Excel...",
			stageId: "parse",
			stageStatus: "processing",
		});

		const { entries, attendanceEntries, rowsProcessed } =
			await parseExcelStreaming(tempFilePath);

		sendProgress({
			progress: 25,
			message: "Parsing selesai. Menyiapkan penyimpanan data...",
			stageId: "parse",
			stageStatus: "completed",
		});

		const result = await saveParsedEntries(
			entries,
			rowsProcessed,
			{
				filename,
				sourceType: "manual",
			},
			attendanceEntries,
			sendProgress,
		);

		req.log.info(
			{
				uploadId: result.uploadId,
				minergoRows: result.minergoRows,
				weeks: result.weeksFound,
			},
			"Chunked Excel upload processed",
		);

		sendProgress({
			progress: 100,
			message: "Upload Excel berhasil.",
			stageId: "finalize",
			stageStatus: "completed",
		});

		res.write(
			`${JSON.stringify({
				event: "complete",
				success: true,
				sourceType: "manual",
				uploadId: result.uploadId,
				weeksFound: result.weeksFound,
				rowsProcessed: result.rowsProcessed,
				minergoRows: result.minergoRows,
			})}\n`,
		);

		res.end();
	} catch (err) {
		req.log.error({ err }, "Chunked Excel upload failed");

		if (res.headersSent) {
			res.write(
				`${JSON.stringify({
					event: "error",
					error: err instanceof Error ? err.message : String(err),
				})}\n`,
			);
			res.end();
		} else {
			res.status(500).json({
				error: String(err),
			});
		}
	} finally {
		if (chunkPaths.length > 0) {
			await deleteExcelChunks(chunkPaths).catch((cleanupError) => {
				req.log.error({ err: cleanupError }, "Failed to cleanup Excel chunks");
			});
		}

		if (tempFilePath) {
			await fs.unlink(tempFilePath).catch(() => {});
		}
	}
});

router.post(
	"/upload",
	upload.single("file"),
	async (req, res): Promise<void> => {
		try {
			if (!req.file) {
				res
					.status(400)
					.json({ error: "No file uploaded. Use form field name: file" });
				return;
			}

			req.log.info(
				{ filename: req.file.originalname, size: req.file.size },
				"Processing Excel upload",
			);

			const { entries, rowsProcessed } = await parseExcelStreaming(
				req.file.path,
			);

			const result = await saveParsedEntries(entries, rowsProcessed, {
				filename: req.file.originalname,
				sourceType: "manual",
			});

			req.log.info(
				{
					uploadId: result.uploadId,
					minergoRows: result.minergoRows,
					weeks: result.weeksFound,
				},
				"Upload processed",
			);

			res.json({
				uploadId: result.uploadId,
				weeksFound: result.weeksFound,
				rowsProcessed: result.rowsProcessed,
				minergoRows: result.minergoRows,
			});
		} catch (err) {
			console.error("UPLOAD ERROR");
			console.error(err);
			res.status(500).json({
				error: String(err),
			});
		} finally {
			if (req.file?.path) {
				await fs.unlink(req.file.path).catch(() => {});
			}
		}
	},
);

router.delete("/uploads/:id", async (req, res): Promise<void> => {
	try {
		const uploadId = Number(req.params.id);

		if (!Number.isInteger(uploadId) || uploadId <= 0) {
			res.status(400).json({
				success: false,
				error: "Invalid upload ID",
			});
			return;
		}

		const [uploadRecord] = await db
			.select()
			.from(excelUploadsTable)
			.where(eq(excelUploadsTable.id, uploadId))
			.limit(1);

		if (!uploadRecord) {
			res.status(404).json({
				success: false,
				error: "Upload data not found",
			});
			return;
		}

		await db.transaction(async (tx) => {
			// Hapus data SAP
			await tx
				.delete(reportEntriesTable)
				.where(eq(reportEntriesTable.uploadId, uploadId));

			// Remove this upload's links, then delete only orphan Attendance rows.
			await tx
				.delete(attendanceUploadLinksTable)
				.where(eq(attendanceUploadLinksTable.uploadId, uploadId));
			await deleteOrphanAttendanceRecords(tx);

			// Hapus metadata upload
			await tx
				.delete(excelUploadsTable)
				.where(eq(excelUploadsTable.id, uploadId));
		});

		res.json({
			success: true,
			uploadId,
			filename: uploadRecord.filename,
			sourceType: uploadRecord.sourceType,
			message: "Upload data deleted successfully",
		});
	} catch (error) {
		console.error("Failed to delete upload", error);

		res.status(500).json({
			success: false,
			error: "Failed to delete upload data",
		});
	}
});

router.get("/uploads/latest", async (_req, res): Promise<void> => {
	try {
		const [latestUpload] = await db
			.select({ uploadedAt: excelUploadsTable.uploadedAt })
			.from(excelUploadsTable)
			.orderBy(desc(excelUploadsTable.uploadedAt))
			.limit(1);

		res.json({
			uploadedAt: latestUpload?.uploadedAt.toISOString() ?? null,
		});
	} catch (error) {
		console.error("Failed to fetch latest upload", error);
		res.status(500).json({ error: "Failed to fetch latest upload" });
	}
});

router.get("/uploads", async (_req, res): Promise<void> => {
	const uploads = await db
		.select()
		.from(excelUploadsTable)
		.orderBy(excelUploadsTable.uploadedAt);
	res.json(
		ListUploadsResponse.parse(
			uploads.map((u) => ({
				...u,
				uploadedAt: u.uploadedAt.toISOString(),
				weeksFound: u.weeksFound as string[],
			})),
		),
	);
});
router.post(
	"/upload/employees",
	upload.single("file"),
	async (req, res): Promise<void> => {
		try {
			if (!req.file) {
				res.status(400).json({
					error: "File Excel wajib diunggah dengan field name: file",
				});
				return;
			}

			const fileBuffer = await fs.readFile(req.file.path);

			const workbook = xlsx.read(fileBuffer, {
				type: "buffer",
				cellDates: false,
			});

			const sheetName = workbook.SheetNames[0];

			if (!sheetName) {
				res.status(400).json({ error: "Sheet Excel tidak ditemukan" });
				return;
			}

			const worksheet = workbook.Sheets[sheetName];

			const rows = xlsx.utils.sheet_to_json<Record<string, unknown>>(
				worksheet,
				{ defval: "" },
			);

			if (rows.length === 0) {
				res.status(400).json({ error: "Data Excel kosong" });
				return;
			}

			const normalize = (value: unknown) => String(value ?? "").trim();

			const defaultTargets = {
				PJO: {
					targetTta: 0,
					targetHazard: 1,
					targetInspeksi: 1,
					targetObservasi: 1,
					targetOpkKeberadaanPengawas: 0,
					targetOpkFungsiPengawas: 0,
					targetOpkPencahayaan: 0,
					targetOpkP2h: 0,
					targetOpkSeatbelt: 0,
					targetOpkSimper: 0,
					targetOpkRoster: 0,
					targetOpkFatigue: 0,
					targetOpkLototo: 0,
				},
				HSE: {
					targetTta: 0,
					targetHazard: 7,
					targetInspeksi: 7,
					targetObservasi: 4,
					targetOpkKeberadaanPengawas: 10,
					targetOpkFungsiPengawas: 10,
					targetOpkPencahayaan: 1,
					targetOpkP2h: 0,
					targetOpkSeatbelt: 0,
					targetOpkSimper: 0,
					targetOpkRoster: 0,
					targetOpkFatigue: 0,
					targetOpkLototo: 0,
				},
				PENGAWAS: {
					targetTta: 0,
					targetHazard: 7,
					targetInspeksi: 7,
					targetObservasi: 4,
					targetOpkKeberadaanPengawas: 0,
					targetOpkFungsiPengawas: 0,
					targetOpkPencahayaan: 0,
					targetOpkP2h: 5,
					targetOpkSeatbelt: 5,
					targetOpkSimper: 10,
					targetOpkRoster: 10,
					targetOpkFatigue: 10,
					targetOpkLototo: 1,
				},
				CREW: {
					targetTta: 0,
					targetHazard: 0,
					targetInspeksi: 0,
					targetObservasi: 0,
					targetOpkKeberadaanPengawas: 0,
					targetOpkFungsiPengawas: 0,
					targetOpkPencahayaan: 0,
					targetOpkP2h: 0,
					targetOpkSeatbelt: 0,
					targetOpkSimper: 0,
					targetOpkRoster: 0,
					targetOpkFatigue: 0,
					targetOpkLototo: 0,
				},
				TE: {
					targetTta: 0,
					targetHazard: 0,
					targetInspeksi: 0,
					targetObservasi: 0,
					targetOpkKeberadaanPengawas: 0,
					targetOpkFungsiPengawas: 0,
					targetOpkPencahayaan: 0,
					targetOpkP2h: 0,
					targetOpkSeatbelt: 0,
					targetOpkSimper: 0,
					targetOpkRoster: 0,
					targetOpkFatigue: 0,
					targetOpkLototo: 0,
				},
			} as const;

			const supervisorNiks = new Set([
				"C-027910",
				"C-042739",
				"C-079700",
				"C-049954",
				"C-075988",
			]);

			const importedAccessRole = (nik: string, role: string) => {
				if (role === "PJO") return "pjo";
				if (role === "HSE") return "hse";
				if (supervisorNiks.has(nik.trim().toUpperCase())) return "supervisor";
				return "crew";
			};

			const roleFlags = {
				PJO: {
					accessRole: "pjo",
					isPjo: true,
					isHse: false,
					isSapParticipant: true,
				},
				HSE: {
					accessRole: "hse",
					isPjo: false,
					isHse: true,
					isSapParticipant: true,
				},
				PENGAWAS: {
					accessRole: "supervisor",
					isPjo: false,
					isHse: false,
					isSapParticipant: true,
				},
				CREW: {
					accessRole: "crew",
					isPjo: false,
					isHse: false,
					isSapParticipant: false,
				},
				TE: {
					accessRole: "te",
					isPjo: false,
					isHse: false,
					isSapParticipant: false,
				},
			} as const;

			const normalizeHeader = (value: string) =>
				value.toLowerCase().replace(/[\s_-]+/g, "");

			const headers = Object.keys(rows[0] ?? {});
			const headerMap = new Map(
				headers.map((header) => [normalizeHeader(header), header]),
			);

			const getValue = (row: Record<string, unknown>, aliases: string[]) => {
				for (const alias of aliases) {
					const header = headerMap.get(normalizeHeader(alias));
					if (header !== undefined) return normalize(row[header]);
				}
				return "";
			};

			const requiredHeaders = [
				{ name: "NIK", aliases: ["NIK"] },
				{ name: "Nama", aliases: ["Nama", "Nama Lengkap"] },
				{ name: "Departemen", aliases: ["Departemen", "Department"] },
				{ name: "Jabatan", aliases: ["Jabatan", "Position"] },
				{ name: "Role", aliases: ["Role"] },
				{ name: "FTW Category", aliases: ["FTW Category", "Kategori FTW"] },
				{ name: "Status", aliases: ["Status", "Status Kehadiran"] },
			];

			const missingHeaders = requiredHeaders
				.filter(
					(item) =>
						!item.aliases.some((alias) =>
							headerMap.has(normalizeHeader(alias)),
						),
				)
				.map((item) => item.name);

			if (missingHeaders.length > 0) {
				res.status(400).json({
					error: `Kolom wajib tidak ditemukan: ${missingHeaders.join(", ")}`,
				});
				return;
			}

			const seenNiks = new Set<string>();
			const validRows: {
				nik: string;
				name: string;
				department: string;
				jabatan: string;
				role: keyof typeof defaultTargets;
				ftwCategory: "GENERAL" | "DRIVER" | "NON_DRIVER";
				isOnLeave: boolean;
				targets: {
					targetTta: number;
					targetHazard: number;
					targetInspeksi: number;
					targetObservasi: number;
					targetOpkKeberadaanPengawas: number;
					targetOpkFungsiPengawas: number;
					targetOpkPencahayaan: number;
					targetOpkP2h: number;
					targetOpkSeatbelt: number;
					targetOpkSimper: number;
					targetOpkRoster: number;
					targetOpkFatigue: number;
					targetOpkLototo: number;
				};
			}[] = [];

			const errors: {
				row: number;
				nik: string;
				reason: string;
			}[] = [];

			rows.forEach((row, index) => {
				const excelRow = index + 2;
				const nik = getValue(row, ["NIK"]);
				const name = getValue(row, ["Nama", "Nama Lengkap"]);
				const department = getValue(row, ["Departemen", "Department"]);
				const jabatan = getValue(row, ["Jabatan", "Position"]);

				const role = getValue(row, ["Role"]).toUpperCase() as keyof typeof defaultTargets;
				const ftwCategory = (getValue(row, ["FTW Category", "Kategori FTW"]).toUpperCase() || "GENERAL") as "GENERAL" | "DRIVER" | "NON_DRIVER";

				const readTarget = (
					header: string,
					defaultValue: number,
				): number | null => {
					const raw = getValue(row, [header]);

					if (raw === "") return defaultValue;

					const parsed = Number(raw.replace(",", "."));

					if (!Number.isFinite(parsed) || parsed < 0) {
						return null;
					}

					return parsed;
				};

				const targets = {
					targetTta: readTarget(
						"Target TTA",
						defaultTargets[role]?.targetTta ?? 0,
					),
					targetHazard: readTarget(
						"Target Hazard",
						defaultTargets[role]?.targetHazard ?? 0,
					),
					targetInspeksi: readTarget(
						"Target Inspeksi",
						defaultTargets[role]?.targetInspeksi ?? 0,
					),
					targetObservasi: readTarget(
						"Target Observasi",
						defaultTargets[role]?.targetObservasi ?? 0,
					),
					targetOpkKeberadaanPengawas: readTarget(
						"Target OPK Keberadaan Pengawas",
						defaultTargets[role]?.targetOpkKeberadaanPengawas ?? 0,
					),
					targetOpkFungsiPengawas: readTarget(
						"Target OPK Fungsi Pengawas",
						defaultTargets[role]?.targetOpkFungsiPengawas ?? 0,
					),
					targetOpkPencahayaan: readTarget(
						"Target OPK Pencahayaan",
						defaultTargets[role]?.targetOpkPencahayaan ?? 0,
					),
					targetOpkP2h: readTarget(
						"Target OPK P2H",
						defaultTargets[role]?.targetOpkP2h ?? 0,
					),
					targetOpkSeatbelt: readTarget(
						"Target OPK Seatbelt",
						defaultTargets[role]?.targetOpkSeatbelt ?? 0,
					),
					targetOpkSimper: readTarget(
						"Target OPK Simper",
						defaultTargets[role]?.targetOpkSimper ?? 0,
					),
					targetOpkRoster: readTarget(
						"Target OPK Roster",
						defaultTargets[role]?.targetOpkRoster ?? 0,
					),
					targetOpkFatigue: readTarget(
						"Target OPK Fatigue",
						defaultTargets[role]?.targetOpkFatigue ?? 0,
					),
					targetOpkLototo: readTarget(
						"Target OPK LOTOTO",
						defaultTargets[role]?.targetOpkLototo ?? 0,
					),
				};

				const status = getValue(row, [
					"Status",
					"Status Kehadiran",
				]).toUpperCase();

				if (!nik) {
					errors.push({
						row: excelRow,
						nik: "-",
						reason: "NIK kosong",
					});
					return;
				}

				if (seenNiks.has(nik)) {
					errors.push({
						row: excelRow,
						nik,
						reason: "NIK duplikat dalam file",
					});
					return;
				}

				seenNiks.add(nik);

				if (!name || !department || !jabatan) {
					errors.push({
						row: excelRow,
						nik,
						reason: "Nama, departemen, atau jabatan kosong",
					});
					return;
				}

				if (!["ONSITE", "CUTI"].includes(status)) {
					errors.push({
						row: excelRow,
						nik,
						reason: "Status wajib diisi dengan ONSITE atau CUTI",
					});
					return;
				}
				if (!["PJO", "HSE", "PENGAWAS", "CREW", "TE"].includes(role)) {
					errors.push({
						row: excelRow,
						nik,
						reason: "Role wajib diisi dengan PJO, HSE, PENGAWAS, CREW, atau TE",
					});
					return;
				}

				if (!["GENERAL", "DRIVER", "NON_DRIVER"].includes(ftwCategory)) {
					errors.push({ row: excelRow, nik, reason: "Kategori FTW harus GENERAL, DRIVER, atau NON_DRIVER" });
					return;
				}
				const invalidTarget = Object.entries(targets).find(
					([, value]) => value === null,
				);

				if (invalidTarget) {
					errors.push({
						row: excelRow,
						nik,
						reason: `Nilai target ${invalidTarget[0]} harus berupa angka nol atau lebih.`,
					});
					return;
				}

				validRows.push({
					nik,
					name,
					department,
					jabatan,
					role,
					ftwCategory,
					isOnLeave: status === "CUTI",
					targets: targets as {
						targetTta: number;
						targetHazard: number;
						targetInspeksi: number;
						targetObservasi: number;
						targetOpkKeberadaanPengawas: number;
						targetOpkFungsiPengawas: number;
						targetOpkPencahayaan: number;
						targetOpkP2h: number;
						targetOpkSeatbelt: number;
						targetOpkSimper: number;
						targetOpkRoster: number;
						targetOpkFatigue: number;
						targetOpkLototo: number;
					},
				});
			});

			let inserted = 0;
			let updated = 0;

			await db.transaction(async (tx) => {
				for (const employee of validRows) {
					const existing = await tx
						.select({ nik: teamMembersTable.nik })
						.from(teamMembersTable)
						.where(eq(teamMembersTable.nik, employee.nik))
						.limit(1);

					if (existing.length > 0) {
						await tx
							.update(teamMembersTable)
							.set({
								name: employee.name,
								department: employee.department,
								jabatan: employee.jabatan,
								isOnLeave: employee.isOnLeave,
								ftwCategory: employee.ftwCategory,

								// Role akun ditentukan oleh PJO/HSE dan allowlist NIK Supervisor.
								...roleFlags[employee.role],
								accessRole: importedAccessRole(employee.nik, employee.role),

								// Target SAP dan OPK
								...employee.targets,
							})
							.where(eq(teamMembersTable.nik, employee.nik));

						updated++;
					} else {
						await tx.insert(teamMembersTable).values({
							nik: employee.nik,
							name: employee.name,
							department: employee.department,
							jabatan: employee.jabatan,
							isOnLeave: employee.isOnLeave,
							ftwCategory: employee.ftwCategory,

							// Role akun ditentukan oleh PJO/HSE dan allowlist NIK Supervisor.
							...roleFlags[employee.role],
							accessRole: importedAccessRole(employee.nik, employee.role),

							// Target SAP dan OPK
							...employee.targets,

							// Status kepegawaian
							isActive: true,
						});

						inserted++;
					}
				}
			});

			res.json({
				success: true,
				totalRows: rows.length,
				inserted,
				updated,
				failed: errors.length,
				errors,
			});
		} catch (error) {
			req.log.error({ err: error }, "Employee Excel import failed");

			res.status(500).json({
				error: "Gagal memproses import data karyawan",
			});
		} finally {
			if (req.file?.path) {
				await fs.unlink(req.file.path).catch(() => {});
			}
		}
	},
);

export default router;

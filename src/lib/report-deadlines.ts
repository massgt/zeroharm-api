export type ReportShift = "DAY" | "NIGHT" | "MOBILE";
export type ReportType = "FTW" | "P5M";

const WITA_OFFSET = "+08:00";

export function getReportDeadlineWita(eventDate: string, shift: ReportShift): Date | null {
  if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(eventDate)) return null;
  const hour = shift === "NIGHT" ? "21" : "09";
  const deadline = new Date(`${eventDate}T${hour}:00:00${WITA_OFFSET}`);
  if (Number.isNaN(deadline.getTime()) || deadline.toISOString().slice(0, 10) !== eventDate) return null;
  return deadline;
}

export function isWithinReportDeadline(eventDate: string, shift: ReportShift, now = new Date()): boolean {
  const deadline = getReportDeadlineWita(eventDate, shift);
  return deadline !== null && now.getTime() <= deadline.getTime();
}

export function getReportDeadlineLabel(shift: ReportShift): string {
  return shift === "NIGHT" ? "21.00 WITA" : "09.00 WITA";
}

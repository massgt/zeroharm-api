import { Router, type RequestHandler } from "express";
import { db, teamMembersTable } from "../db/index.js";
import { eq } from "drizzle-orm";
import { clearAccountSessionCookie, getAccountSession } from "../lib/account-auth.js";

const router = Router();

export async function isAdminRequest(req: { cookies?: Record<string, string> }): Promise<boolean> {
  const session = await getAccountSession(req);
  return session?.role === "admin" && !session.mustChangePassword;
}

export const requireAdmin: RequestHandler = (req, res, next) => {
  void getAccountSession(req).then((session) => {
    if (!session) {
      res.status(401).json({ error: "Authentication required" }); return;
    }
    if (session.mustChangePassword) {
      res.status(403).json({ error: "Password change required", code: "PASSWORD_CHANGE_REQUIRED" }); return;
    }
    if (session.role !== "admin") {
      res.status(403).json({ error: "Administrator access required" }); return;
    }
    res.locals.account = session;
    next();
  }).catch((error: unknown) => {
    req.log?.error({ err: error }, "Authorization failed");
    res.status(500).json({ error: "Unable to verify account session" });
  });
};

router.post("/auth/logout", (_req, res): void => {
  clearAccountSessionCookie(res);
  res.json({ authenticated: false, role: "viewer" });
});

router.get("/auth/me", async (req, res): Promise<void> => {
  // Authentication state must never be served from a browser or intermediary cache.
  res.set({
    "Cache-Control": "no-store, no-cache, must-revalidate, private",
    Pragma: "no-cache",
    Expires: "0",
  });
  const account = await getAccountSession(req);
  if (!account) {
    res.json({ authenticated: false, role: "viewer" });
    return;
  }
  const [member] = account.nik ? await db.select({ name: teamMembersTable.name, jabatan: teamMembersTable.jabatan }).from(teamMembersTable).where(eq(teamMembersTable.nik, account.nik)).limit(1) : [];
  res.json({ authenticated: true, account: { ...account, displayName: member?.name ?? (account.role === "admin" ? "Administrator" : account.nik), jabatan: member?.jabatan ?? (account.role === "admin" ? "Administrator" : account.role.toUpperCase()) }, role: account.role });
});

export default router;

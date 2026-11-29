import { Router, type RequestHandler } from "express";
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

// Password-only legacy administrator login is intentionally retired.
router.post("/auth/login", (_req, res): void => {
  res.status(410).json({ error: "Login lama dinonaktifkan. Silakan login menggunakan NIK." });
});

router.post("/auth/logout", (_req, res): void => {
  clearAccountSessionCookie(res);
  res.json({ authenticated: false, role: "viewer" });
});

router.get("/auth/me", async (req, res): Promise<void> => {
  const account = await getAccountSession(req);
  if (!account) {
    res.json({ authenticated: false, role: "viewer" });
    return;
  }
  res.json({ authenticated: true, account, role: account.role });
});

export default router;

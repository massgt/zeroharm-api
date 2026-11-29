import { Router, type IRouter } from "express";
import { eq } from "drizzle-orm";
import {
  db, userAccountsTable, auditLogsTable, teamMembersTable,
} from "../db/index.js";
import {
  clearAccountSessionCookie, getAccountSession, hashAccountPassword, roleFromMasterData,
  requireAccountRoles, setAccountSessionCookie, verifyAccountPassword,
} from "../lib/account-auth.js";

const router: IRouter = Router();
const loginAttempts = new Map<string, { count: number; resetAt: number }>();
router.post("/auth/login", async (req, res): Promise<void> => {
  const origin = req.get("origin");
  const allowedOrigins = (process.env.FRONTEND_ORIGINS ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  const allowedPreview = process.env.VERCEL_ENV === "preview" && !!origin &&
    origin.startsWith("https://zeroharm-dashboard-") && origin.endsWith("-sigit-wijayas-projects.vercel.app");
  if (origin && !allowedOrigins.includes(origin) && !allowedPreview) {
    res.status(403).json({ error: "Request origin is not allowed" }); return;
  }
  const key = req.ip || req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const attempts = loginAttempts.get(key);
  if (attempts && attempts.resetAt > now && attempts.count >= 10) {
    res.status(429).json({ error: "Terlalu banyak percobaan login. Coba lagi 15 menit." }); return;
  }
  if (!attempts || attempts.resetAt <= now) loginAttempts.set(key, { count: 1, resetAt: now + 15 * 60 * 1000 });
  else attempts.count += 1;
  const nik = typeof req.body?.nik === "string" ? req.body.nik.trim() : "";
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (!nik || !password || nik.length > 64) {
    res.status(400).json({ error: "NIK and password are required" }); return;
  }
  const [member] = await db.select({
    nik: teamMembersTable.nik, accessRole: teamMembersTable.accessRole, isHse: teamMembersTable.isHse,
    isPjo: teamMembersTable.isPjo, isActive: teamMembersTable.isActive,
  }).from(teamMembersTable).where(eq(teamMembersTable.nik, nik)).limit(1);
  const role = member && member.isActive ? roleFromMasterData(member.accessRole, member.isHse, member.isPjo) : null;
  if (!member || !member.isActive || !role) {
    res.status(401).json({ error: "NIK tidak terdaftar atau role belum ditetapkan di Master Data" }); return;
  }
  const [usernameCollision] = await db.select({ id: userAccountsTable.id, nik: userAccountsTable.nik }).from(userAccountsTable).where(eq(userAccountsTable.username, nik)).limit(1);
  if (usernameCollision && usernameCollision.nik !== nik) {
    res.status(409).json({ error: "NIK berbenturan dengan username akun lama. Hubungi administrator." }); return;
  }
  const matches = await db.select().from(userAccountsTable).where(eq(userAccountsTable.nik, nik)).limit(2);
  if (matches.length > 1) {
    res.status(409).json({ error: "Terdapat lebih dari satu akun untuk NIK ini. Hubungi administrator." }); return;
  }
  let account = matches[0];
  if (!account) {
    if (password !== nik) { res.status(401).json({ error: "Username atau password salah" }); return; }
    const [created] = await db.insert(userAccountsTable).values({
      username: nik, nik, role, passwordHash: hashAccountPassword(nik), mustChangePassword: true, authMigrated: true,
    }).returning();
    account = created;
  } else {
    if (!account.isActive) {
      res.status(401).json({ error: "Username atau password salah" }); return;
    }
    if (!account.authMigrated) {
      if (password !== nik) {
        res.status(401).json({ error: "Password awal akun adalah NIK personel" }); return;
      }
      await db.update(userAccountsTable).set({
        passwordHash: hashAccountPassword(nik), mustChangePassword: true,
        authMigrated: true, role, lastLoginAt: new Date(), updatedAt: new Date(),
      }).where(eq(userAccountsTable.id, account.id));
      account = { ...account, role, mustChangePassword: true, authMigrated: true };
    } else {
      if (!verifyAccountPassword(password, account.passwordHash)) {
        res.status(401).json({ error: "Username atau password salah" }); return;
      }
      await db.update(userAccountsTable).set({ role, lastLoginAt: new Date(), updatedAt: new Date() })
        .where(eq(userAccountsTable.id, account.id));
      account = { ...account, role };
    }
  }
  loginAttempts.delete(key);
  await db.insert(auditLogsTable).values({
    actorUserId: account.id, action: "login", entityType: "user_account",
    entityId: account.id, details: { nik, role },
  });
  setAccountSessionCookie(res, account.id);
  res.json({ authenticated: true, account: {
    id: account.id, username: account.username, nik, role, mustChangePassword: account.mustChangePassword,
  }});
});

router.post("/auth/change-password", async (req, res): Promise<void> => {
  const session = await getAccountSession(req);
  if (!session) { res.status(401).json({ error: "Authentication required" }); return; }
  const currentPassword = typeof req.body?.currentPassword === "string" ? req.body.currentPassword : "";
  const newPassword = typeof req.body?.newPassword === "string" ? req.body.newPassword : "";
  if (newPassword.length < 12 || newPassword.length > 200 || newPassword === session.nik) {
    res.status(400).json({ error: "Password baru minimal 12 karakter dan tidak boleh sama dengan NIK" }); return;
  }
  const [account] = await db.select().from(userAccountsTable).where(eq(userAccountsTable.id, session.id)).limit(1);
  if (!account || !verifyAccountPassword(currentPassword, account.passwordHash)) {
    res.status(401).json({ error: "Password saat ini tidak sesuai" }); return;
  }
  await db.update(userAccountsTable).set({
    passwordHash: hashAccountPassword(newPassword), mustChangePassword: false, updatedAt: new Date(),
  }).where(eq(userAccountsTable.id, session.id));
  await db.insert(auditLogsTable).values({
    actorUserId: session.id, action: "change_password", entityType: "user_account",
    entityId: session.id, details: { forced: session.mustChangePassword },
  });
  res.json({ updated: true, mustChangePassword: false });
});



router.post("/auth/accounts/bootstrap", (_req, res): void => {
  res.status(410).json({ error: "Bootstrap akun lama sudah dinonaktifkan. Akun dibuat dari Master Data melalui login NIK." });
});

router.post("/auth/accounts/login", (_req, res): void => {
  res.status(410).json({ error: "Endpoint login lama dinonaktifkan. Gunakan login NIK." });
});

router.post("/auth/accounts/logout", (_req, res): void => {
  clearAccountSessionCookie(res);
  res.json({ authenticated: false });
});

router.get("/auth/accounts/me", async (req, res): Promise<void> => {
  const account = await getAccountSession(req);
  if (!account) {
    res.status(401).json({ authenticated: false });
    return;
  }
  res.json({ authenticated: true, account });
});



router.get("/accounts", requireAccountRoles("admin"), async (_req, res): Promise<void> => {
  const accounts = await db.select({
    id: userAccountsTable.id, username: userAccountsTable.username,
    role: userAccountsTable.role, nik: userAccountsTable.nik,
    isActive: userAccountsTable.isActive, createdAt: userAccountsTable.createdAt,
    lastLoginAt: userAccountsTable.lastLoginAt,
  }).from(userAccountsTable).orderBy(userAccountsTable.username);
  res.json(accounts);
});

export default router;

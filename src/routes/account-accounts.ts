import { Router, type IRouter } from "express";
import { createHmac } from "node:crypto";
import { count, eq } from "drizzle-orm";
import {
  db, pool, userAccountsTable, auditLogsTable, teamMembersTable,
} from "../db/index.js";
import {
  clearAccountSessionCookie, getAccountSession, hashAccountPassword, roleFromMasterData,
  requireAccountRoles, setAccountSessionCookie, verifyAccountPassword,
  type AccountRole, type AccountSession,
} from "../lib/account-auth.js";

const router: IRouter = Router();
const LOGIN_WINDOW_MINUTES = 15;
const LOGIN_MAX_FAILURES = 5;

function loginNIKHash(nik: string): string {
  const secret = process.env.AUTH_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("AUTH_SECRET must be configured with at least 32 characters.");
  }
  return createHmac("sha256", secret).update(nik).digest("hex");
}

async function isLoginBlocked(nik: string): Promise<boolean> {
  const key = loginNIKHash(nik);
  try {
    const result = await pool.query<{ blocked: boolean }>(
      "SELECT COALESCE(blocked_until > now(), false) AS blocked FROM auth_login_attempts WHERE nik_hash = $1",
      [key],
    );
    return result.rows[0]?.blocked ?? false;
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    // Keep login available before the separately reviewed migration is applied.
    if (code === "42P01") return false;
    throw error;
  }
}

async function recordFailedLogin(nik: string): Promise<number> {
  const key = loginNIKHash(nik);
  try {
    const result = await pool.query<{ attempts: number }>(
      `INSERT INTO auth_login_attempts (nik_hash, attempts, window_started_at, blocked_until, updated_at)
       VALUES ($1, 1, now(), NULL, now())
       ON CONFLICT (nik_hash) DO UPDATE SET
         attempts = CASE
           WHEN auth_login_attempts.window_started_at <= now() - ($2 * interval '1 minute') THEN 1
           ELSE auth_login_attempts.attempts + 1
         END,
         window_started_at = CASE
           WHEN auth_login_attempts.window_started_at <= now() - ($2 * interval '1 minute') THEN now()
           ELSE auth_login_attempts.window_started_at
         END,
         blocked_until = CASE
           WHEN CASE
             WHEN auth_login_attempts.window_started_at <= now() - ($2 * interval '1 minute') THEN 1
             ELSE auth_login_attempts.attempts + 1
           END >= $3 THEN now() + ($2 * interval '1 minute')
           ELSE NULL
         END,
         updated_at = now()
       RETURNING attempts`,
      [key, LOGIN_WINDOW_MINUTES, LOGIN_MAX_FAILURES],
    );
    return result.rows[0]?.attempts ?? LOGIN_MAX_FAILURES;
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (code === "42P01") return 0;
    throw error;
  }
}

async function clearLoginFailures(nik: string): Promise<void> {
  try {
    await pool.query("DELETE FROM auth_login_attempts WHERE nik_hash = $1", [loginNIKHash(nik)]);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (code !== "42P01") throw error;
  }
}

router.post("/auth/login", async (req, res): Promise<void> => {
  const nik = typeof req.body?.nik === "string" ? req.body.nik.trim() : "";
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (!nik || !password || nik.length > 64) {
    res.status(400).json({ error: "NIK and password are required" }); return;
  }
  if (await isLoginBlocked(nik)) {
    res.status(429).json({ error: "Terlalu banyak percobaan login. Coba lagi setelah 15 menit." }); return;
  }

  const rejectLogin = async (): Promise<void> => {
    const attempts = await recordFailedLogin(nik);
    if (attempts >= LOGIN_MAX_FAILURES) {
      res.status(429).json({ error: "Terlalu banyak percobaan login. Coba lagi setelah 15 menit." });
      return;
    }
    res.status(401).json({ error: "Username atau password salah" });
  };

  const [member] = await db.select({
    nik: teamMembersTable.nik, accessRole: teamMembersTable.accessRole, isActive: teamMembersTable.isActive,
  }).from(teamMembersTable).where(eq(teamMembersTable.nik, nik)).limit(1);
  const role = member && member.isActive ? roleFromMasterData(member.accessRole) : null;
  if (!member || !member.isActive || !role) {
    // Do not create throttle rows for arbitrary or inactive NIK values.
    res.status(401).json({ error: "Username atau password salah" }); return;
  }

  const matches = await db.select().from(userAccountsTable).where(eq(userAccountsTable.nik, nik)).limit(2);
  if (matches.length > 1) {
    res.status(409).json({ error: "Terdapat lebih dari satu akun untuk NIK ini. Hubungi administrator." }); return;
  }
  let account = matches[0];
  if (!account) {
    if (password !== nik) { await rejectLogin(); return; }
    try {
      const [created] = await db.insert(userAccountsTable).values({
        username: nik, nik, role, passwordHash: hashAccountPassword(nik), mustChangePassword: true,
      }).returning();
      account = created;
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      if (code !== "23505") throw error;
      // A concurrent first login may have created this NIK account first.
      const [concurrentAccount] = await db.select().from(userAccountsTable)
        .where(eq(userAccountsTable.nik, nik)).limit(1);
      if (!concurrentAccount) throw error;
      account = concurrentAccount;
    }
  }
  if (!account.isActive || !verifyAccountPassword(password, account.passwordHash)) {
    await rejectLogin(); return;
  }
  const loginTimestamp = new Date();
  await db.update(userAccountsTable).set({ role, lastLoginAt: loginTimestamp, updatedAt: loginTimestamp })
    .where(eq(userAccountsTable.id, account.id));
  account = { ...account, role, updatedAt: loginTimestamp };
  await clearLoginFailures(nik);
  await db.insert(auditLogsTable).values({
    actorUserId: account.id, action: "login", entityType: "user_account",
    entityId: account.id, details: { nik, role },
  });
  setAccountSessionCookie(res, account.id, account.updatedAt);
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
  const changedAt = new Date();
  await db.update(userAccountsTable).set({
    passwordHash: hashAccountPassword(newPassword), mustChangePassword: false, updatedAt: changedAt,
  }).where(eq(userAccountsTable.id, session.id));
  await db.insert(auditLogsTable).values({
    actorUserId: session.id, action: "change_password", entityType: "user_account",
    entityId: session.id, details: { forced: session.mustChangePassword },
  });
  setAccountSessionCookie(res, session.id, changedAt);
  res.json({ updated: true, mustChangePassword: false });
});

const validRoles: string[] = ["admin", "pjo", "supervisor", "hse", "worker"];

router.post("/auth/accounts/bootstrap", async (req, res): Promise<void> => {
  if (process.env.VERCEL_ENV === "production") {
    res.status(404).end();
    return;
  }
  const configuredKey = process.env.ACCOUNT_BOOTSTRAP_KEY;
  const suppliedKey = typeof req.body?.bootstrapKey === "string" ? req.body.bootstrapKey : "";
  if (!configuredKey || suppliedKey.length !== configuredKey.length ||
      !Buffer.from(suppliedKey).equals(Buffer.from(configuredKey))) {
    res.status(403).json({ error: "Bootstrap is not authorized" });
    return;
  }
  const [{ value: total }] = await db.select({ value: count() }).from(userAccountsTable);
  if (total > 0) {
    res.status(409).json({ error: "Initial account has already been created" });
    return;
  }
  const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (!/^[a-zA-Z0-9._-]{3,64}$/.test(username) || password.length < 12) {
    res.status(400).json({ error: "Username must be 3-64 characters and password at least 12 characters" });
    return;
  }
  const [account] = await db.insert(userAccountsTable).values({
    username,
    passwordHash: hashAccountPassword(password),
    role: "admin",
  }).returning({ id: userAccountsTable.id, username: userAccountsTable.username, role: userAccountsTable.role, updatedAt: userAccountsTable.updatedAt });
  await db.insert(auditLogsTable).values({
    actorUserId: account.id, action: "bootstrap", entityType: "user_account",
    entityId: account.id, details: { username: account.username, role: account.role },
  });
  setAccountSessionCookie(res, account.id, account.updatedAt);
  res.status(201).json({ account });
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

router.post("/accounts", requireAccountRoles("admin"), async (req, res): Promise<void> => {
  const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  const role = req.body?.role as AccountRole;
  const nik = typeof req.body?.nik === "string" ? req.body.nik.trim() : null;
  if (!/^[a-zA-Z0-9._-]{3,64}$/.test(username) || password.length < 12 || !validRoles.includes(role)) {
    res.status(400).json({ error: "Invalid username, password, or role" });
    return;
  }
  if (role === "worker" && !nik) {
    res.status(400).json({ error: "Worker account requires NIK" });
    return;
  }
  if (nik) {
    const [member] = await db.select({ nik: teamMembersTable.nik }).from(teamMembersTable)
      .where(eq(teamMembersTable.nik, nik)).limit(1);
    if (!member) {
      res.status(400).json({ error: "Personnel NIK was not found" });
      return;
    }
    const [existingAccount] = await db.select({ id: userAccountsTable.id }).from(userAccountsTable)
      .where(eq(userAccountsTable.nik, nik)).limit(1);
    if (existingAccount) {
      res.status(409).json({ error: "An account is already linked to this NIK" });
      return;
    }
  }
  const [account] = await db.insert(userAccountsTable).values({
    username, passwordHash: hashAccountPassword(password), role, nik,
  }).returning({
    id: userAccountsTable.id, username: userAccountsTable.username,
    role: userAccountsTable.role, nik: userAccountsTable.nik,
    isActive: userAccountsTable.isActive,
  });
  const actor = res.locals.account as AccountSession;
  await db.insert(auditLogsTable).values({
    actorUserId: actor.id, action: "create", entityType: "user_account",
    entityId: account.id, details: { username, role, nik },
  });
  res.status(201).json({ account });
});

router.post("/accounts/:id/reset-password", requireAccountRoles("admin"), async (req, res): Promise<void> => {
  const accountId = String(req.params.id);
  const [account] = await db.select({
    id: userAccountsTable.id, nik: userAccountsTable.nik, role: userAccountsTable.role,
  }).from(userAccountsTable).where(eq(userAccountsTable.id, accountId)).limit(1);
  if (!account) { res.status(404).json({ error: "Akun pengguna tidak ditemukan" }); return; }
  const actor = res.locals.account as AccountSession;
  if (account.id === actor.id) {
    res.status(403).json({ error: "Anda tidak dapat mereset password akun sendiri melalui menu ini." }); return;
  }
  // Password reset uses the linked personnel NIK as a one-time default password.
  // The account is forced to change it immediately after the next successful login.
  if (!account.nik) {
    res.status(400).json({ error: "Akun ini belum terhubung dengan NIK karyawan." }); return;
  }
  const resetAt = new Date();
  await db.update(userAccountsTable).set({
    passwordHash: hashAccountPassword(account.nik), mustChangePassword: true, updatedAt: resetAt,
  }).where(eq(userAccountsTable.id, account.id));
  await db.insert(auditLogsTable).values({
    actorUserId: actor.id, action: "reset_password", entityType: "user_account",
    entityId: account.id, details: { nik: account.nik, role: account.role, mustChangePassword: true },
  });
  res.json({ reset: true, mustChangePassword: true });
});
router.get("/accounts", requireAccountRoles("admin"), async (_req, res): Promise<void> => {
  const accounts = await db.select({
    id: userAccountsTable.id, username: userAccountsTable.username,
    name: teamMembersTable.name,
    role: userAccountsTable.role, nik: userAccountsTable.nik,
    isActive: userAccountsTable.isActive, createdAt: userAccountsTable.createdAt,
    lastLoginAt: userAccountsTable.lastLoginAt,
  }).from(userAccountsTable)
    .leftJoin(teamMembersTable, eq(userAccountsTable.nik, teamMembersTable.nik))
    .orderBy(teamMembersTable.name, userAccountsTable.username);
  res.json(accounts);
});

export default router;

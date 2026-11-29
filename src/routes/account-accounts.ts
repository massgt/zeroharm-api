import { Router, type IRouter } from "express";
import { count, eq } from "drizzle-orm";
import {
  db, userAccountsTable, auditLogsTable, teamMembersTable,
} from "../db/index.js";
import {
  clearAccountSessionCookie, getAccountSession, hashAccountPassword,
  requireAccountRoles, setAccountSessionCookie, verifyAccountPassword,
  type AccountRole, type AccountSession,
} from "../lib/account-auth.js";

const router: IRouter = Router();
const validRoles: AccountRole[] = ["admin", "pjo", "supervisor", "hse", "te", "technician", "worker"];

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
  }).returning({ id: userAccountsTable.id, username: userAccountsTable.username, role: userAccountsTable.role });
  await db.insert(auditLogsTable).values({
    actorUserId: account.id, action: "bootstrap", entityType: "user_account",
    entityId: account.id, details: { username: account.username, role: account.role },
  });
  setAccountSessionCookie(res, account.id);
  res.status(201).json({ account });
});

router.post("/auth/accounts/login", async (req, res): Promise<void> => {
  const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (!username || !password) {
    res.status(400).json({ error: "Username and password are required" });
    return;
  }
  const [account] = await db.select().from(userAccountsTable)
    .where(eq(userAccountsTable.username, username)).limit(1);
  if (!account || !account.isActive || !verifyAccountPassword(password, account.passwordHash)) {
    res.status(401).json({ error: "Username or password is incorrect" });
    return;
  }
  await db.update(userAccountsTable).set({ lastLoginAt: new Date(), updatedAt: new Date() })
    .where(eq(userAccountsTable.id, account.id));
  await db.insert(auditLogsTable).values({
    actorUserId: account.id, action: "login", entityType: "user_account",
    entityId: account.id, details: { role: account.role },
  });
  setAccountSessionCookie(res, account.id);
  res.json({ authenticated: true, account: {
    id: account.id, username: account.username, role: account.role, nik: account.nik,
  }});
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

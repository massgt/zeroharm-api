import {
  createHmac, randomBytes, scryptSync, timingSafeEqual,
} from "node:crypto";
import type { RequestHandler, Response } from "express";
import { eq } from "drizzle-orm";
import { db, teamMembersTable, userAccountsTable } from "../db/index.js";

const COOKIE_NAME = "zh_session";
const SESSION_TTL_SECONDS = 12 * 60 * 60;
const PASSWORD_KEY_LENGTH = 64;

export type AccountRole = "admin" | "pjo" | "supervisor" | "te";

export interface AccountSession {
  id: string;
  username: string;
  role: AccountRole;
  nik: string;
  mustChangePassword: boolean;
}

export function roleFromMasterData(accessRole: string | null | undefined, isHse = false, isPjo = false): AccountRole | null {
  switch ((accessRole ?? "").trim().toLowerCase()) {
    case "hse": return "admin";
    case "pjo": return "pjo";
    case "supervisor": return "supervisor";
    case "te": return "te";
    default: return isHse ? "admin" : isPjo ? "pjo" : null;
  }
}

function secret(): string {
  const value = process.env.AUTH_SECRET;
  if (!value || value.length < 32) {
    throw new Error("AUTH_SECRET must be configured with at least 32 characters.");
  }
  return value;
}

function signature(payload: string): string {
  return createHmac("sha256", secret()).update(payload).digest("base64url");
}

export function hashAccountPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, PASSWORD_KEY_LENGTH);
  return `scrypt$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

export function verifyAccountPassword(password: string, stored: string): boolean {
  const [algorithm, saltText, hashText, extra] = stored.split("$");
  if (algorithm !== "scrypt" || !saltText || !hashText || extra !== undefined) return false;
  try {
    const salt = Buffer.from(saltText, "base64url");
    const expected = Buffer.from(hashText, "base64url");
    if (expected.length !== PASSWORD_KEY_LENGTH) return false;
    const actual = scryptSync(password, salt, PASSWORD_KEY_LENGTH);
    return timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export function createAccountSessionToken(userId: string): string {
  const expiresAt = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  const payload = `${userId}.${expiresAt}`;
  return `${payload}.${signature(payload)}`;
}

export async function getAccountSession(req: {
  cookies?: Record<string, string>;
}): Promise<AccountSession | null> {
  const token = req.cookies?.[COOKIE_NAME];
  if (!token) return null;
  const [id, expiresText, suppliedSignature, extra] = token.split(".");
  if (!id || !expiresText || !suppliedSignature || extra !== undefined) return null;
  const expiresAt = Number(expiresText);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Math.floor(Date.now() / 1000)) return null;

  try {
    const payload = `${id}.${expiresText}`;
    const expected = Buffer.from(signature(payload));
    const actual = Buffer.from(suppliedSignature);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;

    const [account] = await db.select({
      id: userAccountsTable.id,
      username: userAccountsTable.username,
      nik: userAccountsTable.nik,
      mustChangePassword: userAccountsTable.mustChangePassword,
      accountActive: userAccountsTable.isActive,
    }).from(userAccountsTable).where(eq(userAccountsTable.id, id)).limit(1);
    if (!account || !account.accountActive || !account.nik) return null;

    const [member] = await db.select({
      accessRole: teamMembersTable.accessRole,
      isHse: teamMembersTable.isHse,
      isPjo: teamMembersTable.isPjo,
      isActive: teamMembersTable.isActive,
    }).from(teamMembersTable).where(eq(teamMembersTable.nik, account.nik)).limit(1);
    if (!member || !member.isActive) return null;

    const role = roleFromMasterData(member.accessRole, member.isHse, member.isPjo);
    if (!role) return null;

    return {
      id: account.id,
      username: account.username,
      nik: account.nik,
      role,
      mustChangePassword: account.mustChangePassword,
    };
  } catch {
    return null;
  }
}

export function requireAccountRoles(...allowedRoles: AccountRole[]): RequestHandler {
  return (req, res, next) => {
    void getAccountSession(req).then((session) => {
      if (!session) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }
      if (session.mustChangePassword) {
        res.status(403).json({ error: "Password change required", code: "PASSWORD_CHANGE_REQUIRED" });
        return;
      }
      if (allowedRoles.length > 0 && !allowedRoles.includes(session.role)) {
        res.status(403).json({ error: "Insufficient permissions" });
        return;
      }
      res.locals.account = session;
      next();
    }).catch((error: unknown) => {
      req.log?.error({ err: error }, "Account authorization failed");
      res.status(500).json({ error: "Unable to verify account session" });
    });
  };
}

export function setAccountSessionCookie(res: Response, userId: string): void {
  res.cookie(COOKIE_NAME, createAccountSessionToken(userId), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
    maxAge: SESSION_TTL_SECONDS * 1000,
    path: "/",
  });
}

export function clearAccountSessionCookie(res: Response): void {
  res.clearCookie(COOKIE_NAME, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
    path: "/",
  });
}

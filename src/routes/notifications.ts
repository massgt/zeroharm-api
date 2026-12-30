import { Router, type IRouter } from "express";
import { and, desc, eq, isNull } from "drizzle-orm";
import { db, pushSubscriptionsTable, userNotificationsTable } from "../db/index.js";
import { requireAccountRoles, type AccountSession } from "../lib/account-auth.js";

const router: IRouter = Router();
const authenticatedRoles = ["admin", "pjo", "supervisor", "worker"] as const;

router.get("/notifications/mine", requireAccountRoles(...authenticatedRoles), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const unreadOnly = req.query.unread === "true";
  const filters = [eq(userNotificationsTable.userId, actor.id)];
  if (unreadOnly) filters.push(isNull(userNotificationsTable.readAt));
  const rows = await db.select().from(userNotificationsTable)
    .where(and(...filters))
    .orderBy(desc(userNotificationsTable.createdAt)).limit(100);
  res.json(rows);
});

router.patch("/notifications/:id/read", requireAccountRoles(...authenticatedRoles), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const [updated] = await db.update(userNotificationsTable).set({ readAt: new Date() })
    .where(and(
      eq(userNotificationsTable.id, String(req.params.id)),
      eq(userNotificationsTable.userId, actor.id),
      isNull(userNotificationsTable.readAt),
    )).returning();
  if (!updated) {
    res.status(404).json({ error: "Notifikasi tidak ditemukan atau sudah dibaca." });
    return;
  }
  res.json(updated);
});

router.patch("/notifications/read-all", requireAccountRoles(...authenticatedRoles), async (_req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const updated = await db.update(userNotificationsTable).set({ readAt: new Date() })
    .where(and(eq(userNotificationsTable.userId, actor.id), isNull(userNotificationsTable.readAt)))
    .returning({ id: userNotificationsTable.id });
  res.json({ updated: updated.length });
});


router.get("/notifications/push-subscriptions", requireAccountRoles(...authenticatedRoles), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const rows = await db.select({
    id: pushSubscriptionsTable.id,
    endpoint: pushSubscriptionsTable.endpoint,
    userAgent: pushSubscriptionsTable.userAgent,
    createdAt: pushSubscriptionsTable.createdAt,
    lastUsedAt: pushSubscriptionsTable.lastUsedAt,
  }).from(pushSubscriptionsTable).where(eq(pushSubscriptionsTable.userId, actor.id))
    .orderBy(desc(pushSubscriptionsTable.createdAt));
  res.json(rows);
});

router.post("/notifications/push-subscriptions", requireAccountRoles(...authenticatedRoles), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const body = req.body as {
    endpoint?: unknown;
    keys?: { p256dh?: unknown; auth?: unknown };
    expirationTime?: unknown;
  };
  const endpoint = typeof body.endpoint === "string" ? body.endpoint.trim() : "";
  const p256dh = typeof body.keys?.p256dh === "string" ? body.keys.p256dh.trim() : "";
  const auth = typeof body.keys?.auth === "string" ? body.keys.auth.trim() : "";
  if (!endpoint || !p256dh || !auth) {
    res.status(400).json({ error: "Subscription push tidak valid." });
    return;
  }
  let parsedEndpoint: URL;
  try { parsedEndpoint = new URL(endpoint); } catch {
    res.status(400).json({ error: "Endpoint push tidak valid." });
    return;
  }
  if (parsedEndpoint.protocol !== "https:") {
    res.status(400).json({ error: "Endpoint push harus menggunakan HTTPS." });
    return;
  }
  const expirationTime = typeof body.expirationTime === "number" && Number.isFinite(body.expirationTime)
    ? body.expirationTime : null;
  const userAgent = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"].slice(0, 500) : null;
  const [saved] = await db.insert(pushSubscriptionsTable).values({
    userId: actor.id, endpoint, p256dh, auth, expirationTime, userAgent, updatedAt: new Date(),
  }).onConflictDoUpdate({
    target: pushSubscriptionsTable.endpoint,
    set: { userId: actor.id, p256dh, auth, expirationTime, userAgent, updatedAt: new Date() },
  }).returning({ id: pushSubscriptionsTable.id });
  res.status(201).json({ success: true, id: saved.id });
});

router.delete("/notifications/push-subscriptions/:id", requireAccountRoles(...authenticatedRoles), async (req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  const [deleted] = await db.delete(pushSubscriptionsTable).where(and(
    eq(pushSubscriptionsTable.id, String(req.params.id)),
    eq(pushSubscriptionsTable.userId, actor.id),
  )).returning({ id: pushSubscriptionsTable.id });
  if (!deleted) {
    res.status(404).json({ error: "Subscription perangkat tidak ditemukan." });
    return;
  }
  res.json({ success: true });
});

export default router;

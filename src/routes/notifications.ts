import { Router, type IRouter } from "express";
import webpush = require("web-push");
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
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



function getVapidConfig(): { publicKey: string; privateKey: string; subject: string } | null {
  const publicKey = process.env.VAPID_PUBLIC_KEY?.trim();
  const privateKey = process.env.VAPID_PRIVATE_KEY?.trim();
  const subject = process.env.VAPID_SUBJECT?.trim();
  if (!publicKey || !privateKey || !subject) return null;
  return { publicKey, privateKey, subject };
}

function configureWebPush(): boolean {
  const config = getVapidConfig();
  if (!config) return false;
  webpush.setVapidDetails(config.subject, config.publicKey, config.privateKey);
  return true;
}

router.get("/notifications/push-public-key", requireAccountRoles(...authenticatedRoles), async (_req, res): Promise<void> => {
  const config = getVapidConfig();
  if (!config) {
    res.status(503).json({ error: "Push notification belum dikonfigurasi." });
    return;
  }
  res.json({ publicKey: config.publicKey });
});

router.post("/notifications/test-push", requireAccountRoles(...authenticatedRoles), async (_req, res): Promise<void> => {
  const actor = res.locals.account as AccountSession;
  if (!configureWebPush()) {
    res.status(503).json({ error: "VAPID belum dikonfigurasi pada backend." });
    return;
  }
  const subscriptions = await db.select({
    id: pushSubscriptionsTable.id,
    endpoint: pushSubscriptionsTable.endpoint,
    p256dh: pushSubscriptionsTable.p256dh,
    auth: pushSubscriptionsTable.auth,
  }).from(pushSubscriptionsTable).where(eq(pushSubscriptionsTable.userId, actor.id));
  if (!subscriptions.length) {
    res.status(409).json({ error: "Belum ada perangkat yang mengaktifkan push notification." });
    return;
  }
  const outcomes = await Promise.allSettled(subscriptions.map(async (subscription) => {
    await webpush.sendNotification({
      endpoint: subscription.endpoint,
      keys: { p256dh: subscription.p256dh, auth: subscription.auth },
    }, JSON.stringify({
      title: "Tes notifikasi M-Safety",
      body: "Push notification perangkat Anda sudah terhubung.",
      url: "/",
      tag: "m-safety-push-test",
    }));
    await db.update(pushSubscriptionsTable).set({ lastUsedAt: new Date() })
      .where(eq(pushSubscriptionsTable.id, subscription.id));
  }));
  const expiredIds = subscriptions.filter((_subscription, index) => {
    const result = outcomes[index];
    return result.status === "rejected" &&
      typeof result.reason === "object" && result.reason !== null &&
      "statusCode" in result.reason &&
      ((result.reason as { statusCode?: number }).statusCode === 404 ||
       (result.reason as { statusCode?: number }).statusCode === 410);
  }).map(subscription => subscription.id);
  if (expiredIds.length) {
    await db.delete(pushSubscriptionsTable).where(inArray(pushSubscriptionsTable.id, expiredIds));
  }
  const sent = outcomes.filter(result => result.status === "fulfilled").length;
  res.json({ success: sent > 0, sent, total: subscriptions.length, expiredRemoved: expiredIds.length });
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

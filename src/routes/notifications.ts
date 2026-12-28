import { Router, type IRouter } from "express";
import { and, desc, eq, isNull } from "drizzle-orm";
import { db, userNotificationsTable } from "../db/index.js";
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

export default router;

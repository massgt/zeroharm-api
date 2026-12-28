import { Router, type IRouter } from "express";
import healthRouter from "./health.js";
import membersRouter from "./members.js";
import uploadRouter from "./upload.js";
import dashboardRouter from "./dashboard.js";
import safetyCampaignsRouter from "./safety-campaigns.js";
import sosialisasiRouter from "./sosialisasi.js";
import safetyTalkRouter from "./safety-talk.js";
import authRouter from "./auth.js";
import accountAccountsRouter from "./account-accounts.js";
import p5mRouter from "./p5m.js";
import ftwRouter from "./ftw.js";
import notificationsRouter from "./notifications.js";
import reportDisciplineRouter from "./report-discipline.js";
import safetyTalkPostTestRouter from "./safety-talk-post-test.js";

const router: IRouter = Router();

router.use(healthRouter);
router.use(authRouter);
router.use(accountAccountsRouter);
router.use(p5mRouter);
router.use(ftwRouter);
router.use(notificationsRouter);
router.use(reportDisciplineRouter);
router.use("/safety-talk-post-test", safetyTalkPostTestRouter);
router.use(membersRouter);
router.use(uploadRouter);
router.use(dashboardRouter);
router.use("/safety-campaigns", safetyCampaignsRouter);
router.use("/sosialisasi", sosialisasiRouter);
router.use("/safety-talk", safetyTalkRouter);

export default router;

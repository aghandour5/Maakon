import { Router, type IRouter } from "express";
import { requireAuth } from "../middlewares/auth";
import { rateLimit } from "../middlewares/rateLimit";
import { db } from "@workspace/db";
import { reportsTable, postsTable } from "@workspace/db/schema";
import { eq, sql } from "drizzle-orm";
import { CreateReportBody } from "@workspace/api-zod";
import { logger } from "../lib/logger";

const router: IRouter = Router();
const createReportRateLimiter = rateLimit(
  15 * 60 * 1000,
  10,
  "Too many report submissions, please try again after 15 minutes.",
);

router.post("/reports", requireAuth, createReportRateLimiter, async (req, res) => {
  const body = CreateReportBody.safeParse(req.body);
  if (!body.success) {
    logger.warn({ err: body.error, path: req.originalUrl }, "Report validation failed");
    res.status(400).json({ error: "Validation failed" });
    return;
  }

  const { postId, reason, details } = body.data;

  const result = await db.transaction(async (tx) => {
    const [post] = await tx.select({
      userId: postsTable.userId, status: postsTable.status,
      hiddenByAdmin: postsTable.hiddenByAdmin, expiresAt: postsTable.expiresAt,
    }).from(postsTable).where(eq(postsTable.id, postId)).for("update");
    if (!post || post.hiddenByAdmin || post.status !== "active" || (post.expiresAt && post.expiresAt.getTime() <= Date.now())) {
      return { status: 404, body: { error: "Post not found" } };
    }
    if (post.userId === req.user!.id) {
      return { status: 400, body: { error: "You cannot report your own post" } };
    }
    const [report] = await tx.insert(reportsTable)
      .values({ postId, reason, details: details?.trim() || null })
      .returning({
        id: reportsTable.id, postId: reportsTable.postId, reason: reportsTable.reason,
        reportedAt: reportsTable.reportedAt, status: reportsTable.status,
      });
    await tx.update(postsTable).set({ reportCount: sql`${postsTable.reportCount} + 1` })
      .where(eq(postsTable.id, postId));
    return { status: 201, body: report };
  });
  res.status(result.status).json(result.body);
});

export default router;

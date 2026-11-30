/**
 * Admin/moderation routes.
 * Requires an authenticated user with the 'admin' role.
 * Exposes moderation views without private requester coordinates.
 */
import { Router, type IRouter, type RequestHandler } from "express";
import { requireAuth, requireAdmin, requireMfa } from "../middlewares/auth";
import { db } from "@workspace/db";
import { postsTable, reportsTable, ngosTable, adminActionsTable, usersTable } from "@workspace/db/schema";
import { eq, ne, notInArray, desc, and, sql, inArray } from "drizzle-orm";
import { supabaseAdmin } from "../lib/supabase-admin";
import { logger } from "../lib/logger";
import { rateLimit } from "express-rate-limit";
import { adminSubdomainCheck, adminIpWhitelist } from "../middlewares/adminSecurity";
import { isValidLocation } from "@workspace/locations";
import { getReferralApprovalError } from "@workspace/db/referrals";

import { durationDays, isSubmittedNeed, nextPostVersion, reviewStates } from "../lib/post-review";

const router: IRouter = Router();
const INTERNAL_SERVER_ERROR = { error: "Internal server error" };

type PostStatus = "frozen" | "pending" | "active" | "hidden" | "resolved" | "expired" | "removed";
type ReportStatus = "pending" | "reviewed" | "dismissed" | "actioned";
type NgoStatus = "active" | "hidden" | "removed";

const VALID_POST_STATUSES: PostStatus[] = ["frozen", "pending", "active", "hidden", "resolved", "expired", "removed"];
const VALID_REPORT_STATUSES: ReportStatus[] = ["pending", "reviewed", "dismissed", "actioned"];
const VALID_NGO_STATUSES: NgoStatus[] = ["active", "hidden", "removed"];

const adminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  message: { error: "Too many admin requests from this IP, please try again later" },
});

// Protect all /admin routes with Subdomain, IP Whitelist, Rate Limiting, Auth, and MFA
router.use("/admin", adminSubdomainCheck, adminIpWhitelist, adminLimiter, requireAuth, requireAdmin, requireMfa);

function isPostStatus(v: unknown): v is PostStatus {
  return typeof v === "string" && (VALID_POST_STATUSES as string[]).includes(v);
}

function isReportStatus(v: unknown): v is ReportStatus {
  return typeof v === "string" && (VALID_REPORT_STATUSES as string[]).includes(v);
}

function isNgoStatus(v: unknown): v is NgoStatus {
  return typeof v === "string" && (VALID_NGO_STATUSES as string[]).includes(v);
}

function normalizeCount(value: unknown): number {
  const count = typeof value === "number" ? value : Number(value);
  return Number.isFinite(count) ? count : 0;
}

// Admin post view. Private requester coordinates and exact private addresses
// are intentionally not included in the default moderation list.
function toAdminPost(post: typeof postsTable.$inferSelect) {
  return {
    id: post.id,
    postType: post.postType,
    title: post.title,
    category: post.category,
    description: post.description,
    urgency: post.urgency ?? null,
    governorate: post.governorate,
    district: post.district ?? null,
    publicLat: post.publicLat ?? null,
    publicLng: post.publicLng ?? null,
    providerType: post.providerType ?? null,
    ...(post.postType === "offer" ? { contactMethod: post.contactMethod, contactInfo: post.contactInfo } : {}),
    publicContactMethod: post.publicContactMethod,
    publicContactInfo: post.publicContactInfo,
    durationDays: durationDays(post),
    status: post.status,
    hiddenByAdmin: post.hiddenByAdmin,
    reportCount: post.reportCount,
    createdAt: post.createdAt,
    updatedAt: post.updatedAt,
    expiresAt: post.expiresAt ?? null,
    lastConfirmedAt: post.lastConfirmedAt ?? null,
  };
}

function toAdminUser(user: typeof usersTable.$inferSelect) {
  return {
    id: user.id,
    email: user.email ?? null,
    displayName: user.displayName ?? null,
    role: user.role,
    accountType: user.accountType,
    onboardingComplete: user.onboardingComplete,
    emailVerified: user.emailVerified,
    ngoVerificationStatus: user.ngoVerificationStatus ?? null,
    mfaEnabled: user.mfaEnabled,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

function toAdminNgo(ngo: typeof ngosTable.$inferSelect) {
  return {
    id: ngo.id,
    name: ngo.name,
    description: ngo.description ?? null,
    governorate: ngo.governorate,
    district: ngo.district ?? null,
    lat: ngo.lat ?? null,
    lng: ngo.lng ?? null,
    phone: ngo.phone ?? null,
    website: ngo.website ?? null,
    verifiedAt: ngo.verifiedAt ?? null,
    referralApprovedAt: ngo.referralApprovedAt ?? null,
    status: ngo.status,
    createdAt: ngo.createdAt,
  };
}

// ── Stats ─────────────────────────────────────────────────────────────────────

router.get("/admin/stats", async (_req, res) => {
  try {
    const [postRowsByStatus, reportRowsByStatus, ngoAggregates] = await Promise.all([
      db
        .select({
          status: postsTable.status,
          count: sql<number>`count(*)::int`,
        })
        .from(postsTable)
        .where(ne(postsTable.status, "draft"))
        .groupBy(postsTable.status),
      db
        .select({
          status: reportsTable.status,
          count: sql<number>`count(*)::int`,
        })
        .from(reportsTable)
        .groupBy(reportsTable.status),
      db
        .select({
          total: sql<number>`count(*)::int`,
          verified: sql<number>`count(*) FILTER (WHERE ${ngosTable.verifiedAt} IS NOT NULL)::int`,
          unverified: sql<number>`count(*) FILTER (WHERE ${ngosTable.verifiedAt} IS NULL)::int`,
        })
        .from(ngosTable),
    ]);

    const postStatusCounts: Record<PostStatus, number> = {
      pending: 0,
      frozen: 0,
      active: 0,
      hidden: 0,
      resolved: 0,
      expired: 0,
      removed: 0,
    };
    for (const row of postRowsByStatus) {
      if (isPostStatus(row.status)) {
        postStatusCounts[row.status] = normalizeCount(row.count);
      }
    }

    const reportStatusCounts: Record<ReportStatus, number> = {
      pending: 0,
      reviewed: 0,
      dismissed: 0,
      actioned: 0,
    };
    for (const row of reportRowsByStatus) {
      if (isReportStatus(row.status)) {
        reportStatusCounts[row.status] = normalizeCount(row.count);
      }
    }

    const ngoCounts = ngoAggregates[0] ?? { total: 0, verified: 0, unverified: 0 };
    const totalPosts = Object.values(postStatusCounts).reduce((sum, value) => sum + value, 0);
    const totalReports = Object.values(reportStatusCounts).reduce((sum, value) => sum + value, 0);

    res.json({
      posts: {
        total: totalPosts,
        active: postStatusCounts.active,
        hidden: postStatusCounts.hidden,
        resolved: postStatusCounts.resolved,
        expired: postStatusCounts.expired,
        pending: postStatusCounts.pending,
        frozen: postStatusCounts.frozen,
        removed: postStatusCounts.removed,
      },
      reports: {
        total: totalReports,
        open: reportStatusCounts.pending,
        reviewed: reportStatusCounts.reviewed,
        dismissed: reportStatusCounts.dismissed,
        actioned: reportStatusCounts.actioned,
      },
      ngos: {
        total: normalizeCount(ngoCounts.total),
        verified: normalizeCount(ngoCounts.verified),
        unverified: normalizeCount(ngoCounts.unverified),
      },
    });
  } catch (err) {
    logger.error({ err }, "Failed to fetch stats");
    res.status(500).json(INTERNAL_SERVER_ERROR);
  }
});

// ── Posts ──────────────────────────────────────────────────────────────────────

router.get("/admin/posts", async (_req, res) => {
  try {
    const posts = await db.select().from(postsTable).where(ne(postsTable.status, "draft")).orderBy(desc(postsTable.createdAt));
    res.json(posts.map(toAdminPost));
  } catch (err) {
    logger.error({ err }, "Failed to fetch posts");
    res.status(500).json(INTERNAL_SERVER_ERROR);
  }
});

router.post("/admin/posts/:id/review", async (req, res) => {
  const id = Number(req.params.id);
  const { decision, expectedUpdatedAt, reason } = req.body ?? {};
  if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647 || !["accept", "freeze", "reject"].includes(decision)) {
    return void res.status(400).json({ error: "Invalid review decision" });
  }
  const note = typeof reason === "string" ? reason.trim() : "";
  if (decision === "reject" && (!note || note.length > 500)) {
    return void res.status(400).json({ error: "Enter a rejection reason of 1 to 500 characters" });
  }
  if (decision === "accept" && (typeof expectedUpdatedAt !== "string" || !Number.isFinite(Date.parse(expectedUpdatedAt)))) {
    return void res.status(400).json({ error: "The reviewed version is required" });
  }

  const result = await db.transaction(async (tx) => {
    const [post] = await tx.select().from(postsTable).where(eq(postsTable.id, id)).for("update");
    if (!post || !isSubmittedNeed(post)) return { status: 404, body: { error: "This request no longer exists" } };
    if (post.status !== "pending" && (post.status !== "frozen" || decision === "freeze")) {
      return { status: 409, body: { error: "Another admin already decided this request", code: "ALREADY_DECIDED" } };
    }
    if (decision === "accept" && post.updatedAt.getTime() !== Date.parse(expectedUpdatedAt)) {
      return { status: 409, body: { error: "Request changed. Review the current wording again", code: "STALE_REVIEW" } };
    }
    if (decision === "reject") {
      await tx.delete(reportsTable).where(eq(reportsTable.postId, id));
      await tx.delete(postsTable).where(eq(postsTable.id, id));
    } else if (decision === "accept") {
      const now = new Date();
      await tx.update(postsTable).set({
        status: post.hiddenByAdmin ? "hidden" : "active", updatedAt: nextPostVersion, lastConfirmedAt: now,
        expiresAt: new Date(now.getTime() + durationDays(post) * 86400000),
      }).where(eq(postsTable.id, id));
    } else {
      await tx.update(postsTable).set({ status: "frozen", updatedAt: nextPostVersion }).where(eq(postsTable.id, id));
    }
    await tx.insert(adminActionsTable).values({
      adminId: req.user!.id, targetType: "post", targetId: id,
      action: `review:${decision}`, note: decision === "reject" ? note : null,
    });
    return { status: 200, body: { success: true } };
  });
  res.status(result.status).json(result.body);
});

router.patch("/admin/posts/:id/status", async (req, res) => {
  const id = Number(req.params.id);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid post ID" });
    return;
  }

  const { status, note } = req.body ?? {};
  if (!isPostStatus(status) || status === "pending" || status === "frozen") {
    res.status(400).json({ error: "Choose a visibility status outside review" });
    return;
  }

  const post = await db.transaction(async (tx) => {
    const [updated] = await tx.update(postsTable)
      .set({
        status, updatedAt: nextPostVersion,
        hiddenByAdmin: status === "hidden" || status === "active" ? status === "hidden" : undefined,
      })
      .where(and(eq(postsTable.id, id), notInArray(postsTable.status, [...reviewStates])))
      .returning();
    if (updated) await tx.insert(adminActionsTable).values({
      adminId: req.user!.id,
      targetType: "post",
      targetId: id,
      action: `status:${status}`,
      note: typeof note === "string" ? note : null,
    });
    return updated;
  });

  if (!post) {
    const [existing] = await db.select({ id: postsTable.id }).from(postsTable).where(eq(postsTable.id, id));
    if (existing) return void res.status(409).json({ error: "Use Accept, Freeze or Reject for requests in review" });
    res.status(404).json({ error: "Post not found" });
    return;
  }

  res.json(toAdminPost(post));
});

// ── Reports ────────────────────────────────────────────────────────────────────

router.get("/admin/reports", async (_req, res) => {
  try {
    const rows = await db
      .select({
        report: reportsTable,
        postTitle: postsTable.title,
        postStatus: postsTable.status,
      })
      .from(reportsTable)
      .leftJoin(postsTable, eq(reportsTable.postId, postsTable.id))
      .orderBy(desc(reportsTable.reportedAt));

    res.json(
      rows.map(({ report, postTitle, postStatus }) => ({
        ...report,
        postTitle: postTitle ?? "(deleted)",
        postStatus: postStatus ?? "(unknown)",
      }))
    );
  } catch (err) {
    logger.error({ err }, "Failed to fetch reports");
    res.status(500).json(INTERNAL_SERVER_ERROR);
  }
});

router.patch("/admin/reports/:id/status", async (req, res) => {
  const id = Number(req.params.id);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid report ID" });
    return;
  }

  const { status } = req.body ?? {};
  if (!isReportStatus(status)) {
    res.status(400).json({ error: `status must be one of: ${VALID_REPORT_STATUSES.join(", ")}` });
    return;
  }

  const resolvedAt =
    status === "dismissed" || status === "actioned" ? new Date() : null;

  const [report] = await db
    .update(reportsTable)
    .set({ status: status as any, resolvedAt })
    .where(eq(reportsTable.id, id))
    .returning();

  if (!report) {
    res.status(404).json({ error: "Report not found" });
    return;
  }

  res.json(report);
});

// ── Users ───────────────────────────────────────────────────────────────────────

router.get("/admin/users", async (_req, res) => {
  try {
    const users = await db.select().from(usersTable).orderBy(desc(usersTable.createdAt));
    res.json(users.map(toAdminUser));
  } catch (err) {
    logger.error({ err }, "Failed to fetch users");
    res.status(500).json(INTERNAL_SERVER_ERROR);
  }
});

router.delete("/admin/users/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid User ID" });
    return;
  }
  try {
    const [existingUser] = await db
      .select()
      .from(usersTable)
      .where(eq(usersTable.id, id))
      .limit(1);

    if (!existingUser) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    if (existingUser.role === "admin") {
      res.status(403).json({ error: "Admin users cannot be deleted from this endpoint" });
      return;
    }

    // 1. Find the user's posts so we can delete their reports first
    const userPosts = await db
      .select({ id: postsTable.id })
      .from(postsTable)
      .where(eq(postsTable.userId, id));

    // 2. Delete reports on those posts
    if (userPosts.length > 0) {
      const postIds = userPosts.map((p) => p.id);
      await db.delete(reportsTable).where(inArray(reportsTable.postId, postIds));
    }

    // 3. Delete the user's posts
    await db.delete(postsTable).where(eq(postsTable.userId, id));

    // 4. Delete admin actions by this user
    await db.delete(adminActionsTable).where(eq(adminActionsTable.adminId, id));

    // 5. Delete the user
    const [deletedUser] = await db
      .delete(usersTable)
      .where(eq(usersTable.id, id))
      .returning();

    if (!deletedUser) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    // 6. Attempt to delete from Supabase Auth if a UID is present
    const supabaseUid = (deletedUser as { supabaseUid?: string | null }).supabaseUid;
    if (supabaseUid && supabaseAdmin) {
      const { error: authError } = await supabaseAdmin.auth.admin.deleteUser(supabaseUid);
      if (authError) {
        logger.error({ err: authError, supabaseUid }, "Failed to delete user from Supabase Auth");
      }
    }

    res.json(toAdminUser(deletedUser));
  } catch (err: any) {
    logger.error({ err, userId: id }, "Failed to delete user");
    res.status(500).json(INTERNAL_SERVER_ERROR);
  }
});

// ── NGOs ───────────────────────────────────────────────────────────────────────

router.get("/admin/ngos", async (_req, res) => {
  try {
    const ngos = await db.select().from(ngosTable).orderBy(desc(ngosTable.createdAt));
    res.json(ngos.map(toAdminNgo));
  } catch (err) {
    logger.error({ err }, "Failed to fetch NGOs");
    res.status(500).json(INTERNAL_SERVER_ERROR);
  }
});

router.post("/admin/ngos", async (req, res) => {
  const { name, description, governorate, district, lat, lng, phone, website, status, verified } = req.body ?? {};

  if (!name || typeof name !== "string" || name.length < 2) {
    res.status(400).json({ error: "name is required (min 2 chars)" });
    return;
  }
  if (!description || typeof description !== "string" || description.length < 10) {
    res.status(400).json({ error: "description is required (min 10 chars)" });
    return;
  }
  if (!governorate || typeof governorate !== "string") {
    res.status(400).json({ error: "governorate is required" });
    return;
  }
  if (!isValidLocation(governorate, district ? String(district) : null)) {
    res.status(400).json({ error: "Invalid governorate or district" });
    return;
  }
  if (status != null && !isNgoStatus(status)) {
    res.status(400).json({ error: `status must be one of: ${VALID_NGO_STATUSES.join(", ")}` });
    return;
  }

  const [ngo] = await db
    .insert(ngosTable)
    .values({
      name: String(name),
      description: String(description),
      governorate: String(governorate),
      district: district ? String(district) : null,
      lat: lat != null ? Number(lat) : null,
      lng: lng != null ? Number(lng) : null,
      phone: phone ? String(phone) : null,
      website: website ? String(website) : null,
      status: status ?? "active",
      verifiedAt: verified ? new Date() : null,
    })
    .returning();

  res.status(201).json(toAdminNgo(ngo));
});

router.patch("/admin/ngos/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid NGO ID" });
    return;
  }

  const { name, description, governorate, district, lat, lng, phone, website, status } = req.body ?? {};
  const updates: Record<string, unknown> = {};

  if (name != null) updates.name = String(name);
  if (description != null) updates.description = String(description);
  if (governorate != null) updates.governorate = String(governorate);
  if (district != null) updates.district = String(district);
  if (governorate != null && district == null) updates.district = null;
  if (lat != null) updates.lat = Number(lat);
  if (lng != null) updates.lng = Number(lng);
  if (phone != null) updates.phone = String(phone);
  if (website != null) updates.website = String(website);
  if (status != null) {
    if (!isNgoStatus(status)) {
      res.status(400).json({ error: `status must be one of: ${VALID_NGO_STATUSES.join(", ")}` });
      return;
    }
    updates.status = status;
  }

  if (Object.keys(updates).length === 0) {
    res.status(400).json({ error: "No fields provided to update" });
    return;
  }

  if (updates.governorate != null || updates.district != null) {
    let validationGovernorate =
      typeof updates.governorate === "string" ? updates.governorate : undefined;

    if (!validationGovernorate) {
      const [existingNgo] = await db
        .select({ governorate: ngosTable.governorate })
        .from(ngosTable)
        .where(eq(ngosTable.id, id))
        .limit(1);

      if (!existingNgo) {
        res.status(404).json({ error: "NGO not found" });
        return;
      }

      validationGovernorate = existingNgo?.governorate;
    }

    if (
      !isValidLocation(
        validationGovernorate,
        typeof updates.district === "string" ? updates.district : null,
      )
    ) {
      res.status(400).json({ error: "Invalid governorate or district" });
      return;
    }
  }

  const [ngo] = await db
    .update(ngosTable)
    .set(updates as any)
    .where(eq(ngosTable.id, id))
    .returning();

  if (!ngo) {
    res.status(404).json({ error: "NGO not found" });
    return;
  }

  res.json(toAdminNgo(ngo));
});

router.delete("/admin/ngos/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid NGO ID" });
    return;
  }
  try {
    const [ngo] = await db
      .delete(ngosTable)
      .where(eq(ngosTable.id, id))
      .returning();

    if (!ngo) {
      res.status(404).json({ error: "NGO not found" });
      return;
    }
    res.json(toAdminNgo(ngo));
  } catch (err: any) {
    logger.error({ err, ngoId: id }, "Failed to delete NGO");
    res.status(500).json(INTERNAL_SERVER_ERROR);
  }
});

router.patch("/admin/ngos/:id/verify", async (req, res) => {
  const id = Number(req.params.id);
  const [ngo] = await db
    .update(ngosTable)
    .set({ verifiedAt: new Date() })
    .where(eq(ngosTable.id, id))
    .returning();

  if (!ngo) {
    res.status(404).json({ error: "NGO not found" });
    return;
  }

  if ((ngo as any).userId) {
    await db
      .update(postsTable)
      .set({ verifiedBadgeType: "ngo" })
      .where(and(eq(postsTable.userId, (ngo as any).userId), eq(postsTable.providerType, "ngo")));
  }

  res.json(toAdminNgo(ngo));
});

router.delete("/admin/ngos/:id/verify", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1 || id > 2147483647) {
    return void res.status(400).json({ error: "Invalid NGO ID" });
  }

  const ngo = await db.transaction(async (tx) => {
    const [existing] = await tx.select().from(ngosTable)
      .where(eq(ngosTable.id, id)).for("update");
    if (!existing) return null;

    const [updated] = await tx.update(ngosTable)
      .set({ verifiedAt: null, referralApprovedAt: null })
      .where(eq(ngosTable.id, id))
      .returning();

    if (existing.userId !== null) {
      await tx.update(postsTable)
        .set({ verifiedBadgeType: null })
        .where(and(eq(postsTable.userId, existing.userId), eq(postsTable.providerType, "ngo")));
    }
    if (existing.referralApprovedAt) {
      await tx.insert(adminActionsTable).values({
        adminId: req.user!.id,
        targetType: "ngo",
        targetId: id,
        action: "referral:revoke",
        note: "Organization verification removed",
      });
    }
    return updated;
  });

  if (!ngo) return void res.status(404).json({ error: "NGO not found" });
  res.json(toAdminNgo(ngo));
});

const manageReferralApproval: RequestHandler<{ id: string }> = async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1 || id > 2147483647) {
    return void res.status(400).json({ error: "Invalid NGO ID" });
  }

  const approve = req.method === "PATCH";
  const result = await db.transaction(async (tx) => {
    const [ngo] = await tx.select().from(ngosTable)
      .where(eq(ngosTable.id, id)).for("update");
    if (!ngo) return { status: 404, body: { error: "NGO not found" } };

    const error = approve ? getReferralApprovalError(ngo) : null;
    if (error) return { status: 400, body: { error } };
    if (Boolean(ngo.referralApprovedAt) === approve) {
      return { status: 200, body: toAdminNgo(ngo) };
    }

    const [updated] = await tx.update(ngosTable)
      .set({ referralApprovedAt: approve ? new Date() : null })
      .where(eq(ngosTable.id, id))
      .returning();
    await tx.insert(adminActionsTable).values({
      adminId: req.user!.id,
      targetType: "ngo",
      targetId: id,
      action: approve ? "referral:approve" : "referral:revoke",
    });
    return { status: 200, body: toAdminNgo(updated) };
  });

  res.status(result.status).json(result.body);
};

router.route("/admin/ngos/:id/referral")
  .patch(manageReferralApproval)
  .delete(manageReferralApproval);

// ── Stale post cleanup ─────────────────────────────────────────────────────────

router.post("/admin/cleanup", async (_req, res) => {
  try {
    const now = new Date();
    const result = await db
      .update(postsTable)
      .set({ status: "expired" as any, updatedAt: now })
      .where(
        and(
          eq(postsTable.status, "active"),
          sql`${postsTable.expiresAt} IS NOT NULL AND ${postsTable.expiresAt} <= ${now}`
        )
      )
      .returning({ id: postsTable.id });

    res.json({
      message: `Marked ${result.length} post(s) as expired`,
      expiredCount: result.length,
      expiredIds: result.map((r) => r.id),
    });
  } catch (err) {
    logger.error({ err }, "Cleanup failed");
    res.status(500).json(INTERNAL_SERVER_ERROR);
  }
});

export default router;

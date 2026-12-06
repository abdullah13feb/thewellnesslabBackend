import { Router, Request, Response } from "express";
import prisma from "../lib/prisma.js";
import { requireAdminOrApiKey, requireAuthOrApiKey } from "../middleware/auth.js";

const router = Router();

// POST /api/visitor/track - called by the frontend on each page load
router.post("/track", async (req: Request, res: Response) => {
  try {
    const ip = req.ip || req.headers["x-forwarded-for"]?.toString().split(",")[0]?.trim() || "";
    const ua = req.headers["user-agent"] || "";
    const { path, guestId, userId, sessionId, referer } = req.body;

    await prisma.pageVisit.create({
      data: {
        ip,
        path: path || "/",
        userAgent: ua.substring(0, 500),
        referer: (referer || req.headers.referer || "").substring(0, 500),
        guestId: guestId || null,
        userId: userId || null,
        sessionId: sessionId || null,
      },
    });

    res.json({ success: true });
  } catch (error) {
    console.error("Visitor track error:", error);
    res.json({ success: false });
  }
});

// GET /api/visitor/stats - admin: get visitor stats for a date range
router.get("/stats", requireAuthOrApiKey, requireAdminOrApiKey, async (req: Request, res: Response) => {
  try {
    const { from, to } = req.query;
    const startDate = from ? new Date(from as string) : new Date(Date.now() - 30 * 86400000);
    const endDate = to ? new Date(to as string) : new Date();

    const [totalVisits, uniqueIps, dailyStats] = await Promise.all([
      prisma.pageVisit.count({
        where: { createdAt: { gte: startDate, lte: endDate } },
      }),
      prisma.pageVisit.groupBy({
        by: ["ip"],
        where: { createdAt: { gte: startDate, lte: endDate } },
      }),
      prisma.$queryRawUnsafe(`
        SELECT
          DATE("createdAt") as date,
          COUNT(*) as total_visits,
          COUNT(DISTINCT ip) as unique_visitors,
          COUNT(DISTINCT "guestId") as unique_guests
        FROM "PageVisit"
        WHERE "createdAt" >= $1 AND "createdAt" <= $2
        GROUP BY DATE("createdAt")
        ORDER BY date DESC
      `, startDate, endDate),
    ]);

    res.json({
      success: true,
      data: {
        totalVisits,
        uniqueVisitors: uniqueIps.length,
        daily: dailyStats,
      },
    });
  } catch (error) {
    console.error("Visitor stats error:", error);
    res.status(500).json({ success: false, error: "Failed to fetch stats" });
  }
});

// GET /api/visitor/top-ips - admin: top visiting IPs
router.get("/top-ips", requireAuthOrApiKey, requireAdminOrApiKey, async (req: Request, res: Response) => {
  try {
    const days = parseInt(req.query.days as string) || 30;
    const since = new Date(Date.now() - days * 86400000);

    const topIps = await prisma.$queryRawUnsafe(`
      SELECT
        ip,
        COUNT(*) as visits,
        COUNT(DISTINCT path) as pages_viewed,
        MIN("createdAt") as first_visit,
        MAX("createdAt") as last_visit,
        MAX("userAgent") as user_agent
      FROM "PageVisit"
      WHERE "createdAt" >= $1
      GROUP BY ip
      ORDER BY visits DESC
      LIMIT 50
    `, since);

    res.json({ success: true, data: topIps });
  } catch (error) {
    console.error("Top IPs error:", error);
    res.status(500).json({ success: false, error: "Failed to fetch top IPs" });
  }
});

export default router;

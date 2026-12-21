import express, { type Request, type Response } from "express";
import { createServer } from "http";
import { WebSocketServer, WebSocket } from "ws";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import * as RoomManager from "./RoomManager.js";
import * as WordPool from "./WordPool.js";
import { initDb, getPool } from "./db.js";
import { MessageRateLimiter, AiThrottle } from "./rateLimit.js";
import { logger } from "./logger.js";
import { createAuthRouter } from "./auth.js";
import { handleMessage } from "./messageHandler.js";
import type { ClientMessage } from "../shared/messages.js";

const MAX_MESSAGE_BYTES = 4096;

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = parseInt(process.env.PORT || "4567", 10);

const app = express();
app.use(express.json());

// Static files
const clientDir = join(__dirname, "..", "client");
app.use(express.static(clientDir));

// Health check
app.get("/health", (_req, res) => {
  res.json({ status: "ok", rooms: RoomManager.getRoomCount(), uptime: Math.floor(process.uptime()) });
});

// KPI endpoint
app.get("/api/kpi", async (req: Request, res: Response) => {
  if (req.headers["x-kpi-api-key"] !== process.env.KPI_API_KEY) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  try {
    const pool = getPool();
    if (!pool) {
      return res.status(503).json({ error: "Database unavailable" });
    }

    const [sessionsRes, modeRes, retentionRes] = await Promise.all([
      pool.query(`
        SELECT
          AVG(rounds_played) AS avg_rounds,
          AVG(EXTRACT(EPOCH FROM (ended_at - started_at)) * 1000) AS avg_duration_ms,
          COUNT(*) FILTER (WHERE completed) AS completed_count,
          COUNT(*) AS total_count
        FROM game_sessions
        WHERE started_at > NOW() - INTERVAL '30 days'
      `),
      pool.query(`
        SELECT game_mode, COUNT(*) AS cnt
        FROM game_sessions
        WHERE started_at > NOW() - INTERVAL '30 days'
        GROUP BY game_mode
      `),
      pool.query(`
        SELECT
          COUNT(DISTINCT ge.session_id)::float / NULLIF(COUNT(DISTINCT gs.id), 0) AS dropout_rate
        FROM game_sessions gs
        LEFT JOIN game_events ge ON ge.session_id = gs.id AND ge.event_type = 'player_left'
        WHERE gs.started_at > NOW() - INTERVAL '30 days'
      `),
    ]);

    const s = sessionsRes.rows[0] || {};
    const modeDistribution: Record<string, number> = {};
    for (const row of modeRes.rows) {
      modeDistribution[row.game_mode] = parseInt(row.cnt);
    }
    const dropoutRate = parseFloat(retentionRes.rows[0]?.dropout_rate || 0);

    // emoji reactions per session
    const emojiRes = await pool.query(`
      SELECT AVG(emoji_count) AS avg_emoji FROM (
        SELECT session_id, COUNT(*) AS emoji_count
        FROM game_events
        WHERE event_type = 'emoji'
          AND created_at > NOW() - INTERVAL '30 days'
        GROUP BY session_id
      ) sub
    `);

    res.json({
      project: "impostor",
      generated_at: new Date().toISOString(),
      kpis: {
        emoji_reactions_per_session: {
          value: parseFloat(emojiRes.rows[0]?.avg_emoji || 0),
          label: "Avg Emoji Reactions / Session",
          unit: "reactions"
        },
        rounds_per_session: {
          value: parseFloat(s.avg_rounds || 0),
          label: "Avg Rounds / Session",
          unit: "rounds"
        },
        avg_round_duration_ms: {
          value: parseFloat(s.avg_duration_ms || 0),
          label: "Avg Game Duration",
          unit: "ms"
        },
        player_retention_rate: {
          value: parseFloat(((1 - dropoutRate) * 100).toFixed(1)),
          label: "Player Retention Rate",
          unit: "%"
        },
        completed_games_30d: {
          value: parseInt(s.completed_count || 0),
          label: "Completed Games (30d)",
          unit: "games"
        },
        game_mode_distribution: {
          value: JSON.stringify(modeDistribution) as any,
          label: "Game Mode Distribution",
          unit: "json"
        }
      }
    });
  } catch (err) {
    console.error("KPI error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Bug report → flightdeck
app.post("/api/bug-report", async (req: Request, res: Response) => {
  const key = process.env.FLIGHTDECK_INGEST_KEY;
  if (!key) return res.status(503).json({ error: "Bug reporting is not configured." });
  const { message, severity, url, meta } = req.body || {};
  if (!message || typeof message !== "string" || !message.trim()) {
    return res.status(400).json({ error: "A description is required." });
  }
  const base = (process.env.FLIGHTDECK_URL || "http://flightdeck:8080").replace(/\/$/, "");
  try {
    const r = await fetch(base + "/api/ingest/bug", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": key },
      body: JSON.stringify({
        site: "impostor",
        url: url || "",
        message: message.trim().slice(0, 5000),
        severity: ["low", "med", "high", "urgent"].includes(severity) ? severity : "med",
        meta: meta || {},
      }),
    });
    if (!r.ok) throw new Error("ingest " + r.status);
    const created = (await r.json().catch(() => ({}))) as { id?: string };
    const id = typeof created.id === "string" ? created.id : null;
    if (id) rememberBugReportId(id);
    res.json({ ok: true, id });
  } catch (err) {
    console.error("bug-report forward failed:", err);
    res.status(502).json({ error: "Could not reach the bug tracker." });
  }
});

// Screenshot attachments for bug reports → flightdeck
const MAX_SCREENSHOTS = 4;
const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024; // 8MB, matches flightdeck
// Only accept uploads for ids we created ourselves (flightdeck also rejects items >15 min old).
const recentBugReportIds = new Map<string, number>(); // id -> created-at ms
const BUG_REPORT_ID_TTL_MS = 15 * 60 * 1000;

function rememberBugReportId(id: string): void {
  const now = Date.now();
  for (const [k, t] of recentBugReportIds) {
    if (now - t > BUG_REPORT_ID_TTL_MS) recentBugReportIds.delete(k);
  }
  recentBugReportIds.set(id, now);
}

function isSupportedImage(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false;
  const starts = (sig: number[], offset = 0) => sig.every((b, i) => bytes[offset + i] === b);
  if (starts([0x89, 0x50, 0x4e, 0x47])) return true; // png
  if (starts([0xff, 0xd8, 0xff])) return true; // jpeg
  if (starts([0x47, 0x49, 0x46, 0x38])) return true; // gif
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return true; // webp
  return false;
}

app.post(
  "/api/bug-report/:id/screenshots",
  express.raw({ type: "multipart/form-data", limit: MAX_SCREENSHOTS * MAX_SCREENSHOT_BYTES + 1024 * 1024 }),
  async (req: Request, res: Response) => {
    const key = process.env.FLIGHTDECK_INGEST_KEY;
    if (!key) return res.status(503).json({ error: "Bug reporting is not configured." });
    const id = typeof req.params.id === "string" ? req.params.id : "";
    const createdAt = recentBugReportIds.get(id);
    if (createdAt === undefined || Date.now() - createdAt > BUG_REPORT_ID_TTL_MS) {
      return res.status(404).json({ error: "Unknown or expired bug report." });
    }
    const contentType = req.headers["content-type"];
    if (!contentType || !Buffer.isBuffer(req.body)) {
      return res.status(400).json({ error: "Expected multipart/form-data with screenshot files." });
    }
    try {
      // Parse the multipart body with the platform parser, then rebuild a clean
      // request so only validated image files reach flightdeck.
      const parsed = await new globalThis.Request("http://local/", {
        method: "POST",
        headers: { "content-type": contentType },
        body: new Uint8Array(req.body),
      }).formData();
      const files = parsed.getAll("files").filter((f): f is File => f instanceof File);
      if (files.length === 0) return res.status(400).json({ error: "No screenshots were attached." });
      if (files.length > MAX_SCREENSHOTS) {
        return res.status(400).json({ error: `At most ${MAX_SCREENSHOTS} screenshots per report.` });
      }
      const outbound = new FormData();
      for (const file of files) {
        if (file.size > MAX_SCREENSHOT_BYTES) {
          return res.status(400).json({ error: "Each screenshot must be 8MB or smaller." });
        }
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (!isSupportedImage(bytes)) {
          return res.status(400).json({ error: "Screenshots must be PNG, JPEG, WebP, or GIF images." });
        }
        outbound.append("files", new File([bytes], file.name || "screenshot.png", { type: file.type }));
      }
      const base = (process.env.FLIGHTDECK_URL || "http://flightdeck:8080").replace(/\/$/, "");
      const r = await fetch(`${base}/api/ingest/attachments/${encodeURIComponent(id)}`, {
        method: "POST",
        headers: { "X-API-Key": key },
        body: outbound,
      });
      if (!r.ok) throw new Error("attachments " + r.status);
      const uploaded: unknown = await r.json().catch(() => []);
      res.status(201).json({ ok: true, uploaded: Array.isArray(uploaded) ? uploaded.length : files.length });
    } catch (err) {
      console.error("bug-report screenshot forward failed:", err);
      res.status(502).json({ error: "Could not upload screenshots." });
    }
  }
);

// Player accounts (optional, via Squawk) — see server/auth.ts
app.use("/api/auth", createAuthRouter());

// SPA fallback
app.get("/{*splat}", (_req, res) => {
  res.sendFile(join(clientDir, "index.html"));
});

const server = createServer(app);
const wss = new WebSocketServer({ server });

wss.on("connection", (ws: WebSocket, req) => {
  let playerId: string | null = null;
  const limiter = new MessageRateLimiter();
  const aiThrottle = new AiThrottle();
  const ip = (req.headers["x-forwarded-for"] as string)?.split(",")[0].trim()
    ?? req.socket.remoteAddress
    ?? "unknown";
  logger.info(`WS connect ip=${ip}`);

  ws.on("message", (data) => {
    // Size check
    const raw = data.toString();
    if (Buffer.byteLength(raw, "utf8") > MAX_MESSAGE_BYTES) {
      logger.warn(`Oversized message from ip=${ip}`);
      ws.send(JSON.stringify({ type: "ERROR", message: "Message too large" }));
      ws.terminate();
      return;
    }

    // Flood check
    if (!limiter.check()) {
      if (limiter.isAbusive()) {
        logger.warn(`Abusive flood from ip=${ip}, terminating`);
        ws.terminate();
        return;
      }
      ws.send(JSON.stringify({ type: "ERROR", message: "Slow down" }));
      return;
    }

    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw);
    } catch {
      ws.send(JSON.stringify({ type: "ERROR", message: "Invalid message" }));
      return;
    }

    // One bad message must never end everyone's game: an exception from the
    // handler (or from a room method it calls) is logged and answered, not left
    // as an unhandled rejection, which exits the process.
    handleMessage(ws, msg, playerId, ip, aiThrottle)
      .then((newId) => {
        if (newId) playerId = newId;
      })
      .catch((err) => {
        console.error("handleMessage failed:", err);
        try {
          ws.send(JSON.stringify({ type: "ERROR", message: "Something went wrong" }));
        } catch {
          // the socket is already gone
        }
      });
  });

  ws.on("close", () => {
    if (playerId) {
      RoomManager.handleDisconnect(playerId);
    }
  });
});

// Initialize and start
async function main() {
  await initDb();
  await WordPool.init();
  server.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

main().catch(console.error);

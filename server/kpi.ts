// Analytics rows behind GET /api/kpi (see server/main.ts). A "session" is one
// game: a game_sessions row is inserted on START_GAME and closed on
// RETURN_TO_LOBBY (server/messageHandler.ts); game_events rows hang off it.
import { getPool } from "./db.js";

/** Room code -> id of the room's open game_sessions row, while a game is on. */
export const roomSessionIds = new Map<string, number>();

/** Why a player is gone: they pressed leave, or dropped and did not reconnect in time. */
export type DepartureReason = "left" | "timed_out";

/**
 * Write the `player_left` event that /api/kpi's dropout_rate counts (the share
 * of the last 30 days' sessions that have at least one such event). Nothing is
 * written when the room has no open session or there is no database.
 */
export function recordPlayerLeft(roomCode: string, data: { reason: DepartureReason; phase: string; mode: string }): void {
  const sessionId = roomSessionIds.get(roomCode);
  if (!sessionId) return;
  const pool = getPool();
  if (!pool) return;
  pool
    .query("INSERT INTO game_events (session_id, event_type, data) VALUES ($1, 'player_left', $2)", [
      sessionId,
      JSON.stringify(data),
    ])
    .catch((e) => console.error("KPI player_left insert failed:", e));
}

/** A destroyed room's code can be handed to a new room: drop its session id. */
export function forgetRoomSession(roomCode: string): void {
  roomSessionIds.delete(roomCode);
}

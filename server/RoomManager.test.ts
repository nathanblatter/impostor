// Characterization tests for RoomManager: rooms, joining, reconnecting, and the
// three ways a player is removed from a room (leaving, dropping in the lobby,
// dropping mid-game and not coming back within the reconnect window).
//
// The room is the real GameRoom and the players are real Players on a fake
// socket. The room's phase is set directly instead of starting a game, so no
// word pool and no AI call is involved. The database pool is a stub that
// records SQL; nothing here reaches a database or the model API.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { RECONNECT_TIMEOUT_MS } from "../shared/constants.js";
import type { GameRoom } from "./GameRoom.js";
import { Player } from "./Player.js";

const h = vi.hoisted(() => ({
  poolEnabled: true,
  sql: [] as { sql: string; params: unknown[] }[],
}));

vi.mock("./db.js", () => ({
  getPool: () =>
    h.poolEnabled
      ? {
          query: (sql: string, params: unknown[]) => {
            h.sql.push({ sql, params });
            return Promise.resolve({ rows: [] });
          },
        }
      : null,
  saveAsset: async () => {},
  getRecentAssets: async () => [],
}));

type Manager = typeof import("./RoomManager.js");
let RoomManager: Manager;
let kpi: typeof import("./kpi.js");

interface FakeSocket {
  readyState: number;
  send: ReturnType<typeof vi.fn>;
}

function socket(): FakeSocket {
  return { readyState: 1, send: vi.fn() };
}

let nextId = 0;
function makePlayer(name: string, opts: { spectator?: boolean } = {}): Player {
  nextId += 1;
  return new Player(`p${nextId}`, name, socket() as unknown as WebSocket, false, opts.spectator ?? false);
}

/** A room with a host and the named extra players, all in the lobby. */
function roomWith(...names: string[]): { room: GameRoom; host: Player; others: Player[] } {
  const host = makePlayer("Host");
  const room = RoomManager.createRoom(host);
  const others = names.map((n) => {
    const p = makePlayer(n);
    const joined = RoomManager.joinRoom(room.code, p);
    expect(joined).toBe(room);
    return p;
  });
  return { room, host, others };
}

function watch(room: GameRoom) {
  return {
    broadcast: vi.spyOn(room, "broadcastState"),
    destroy: vi.spyOn(room, "destroy"),
  };
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  h.poolEnabled = true;
  h.sql.length = 0;
  RoomManager = await import("./RoomManager.js");
  kpi = await import("./kpi.js");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("creating and joining", () => {
  it("createRoom makes the creator host of a new four-letter room and indexes them", () => {
    const host = makePlayer("Host");
    const room = RoomManager.createRoom(host);
    expect(room.code).toMatch(/^[A-Z]{4}$/);
    expect(host.isHost).toBe(true);
    expect(room.players.get(host.id)).toBe(host);
    expect(RoomManager.getRoomForPlayer(host.id)).toBe(room);
    expect(RoomManager.getRoomCount()).toBe(1);
  });

  it("joinRoom finds the room whatever the case of the code", () => {
    const { room } = roomWith();
    const p = makePlayer("Ann");
    expect(RoomManager.joinRoom(room.code.toLowerCase(), p)).toBe(room);
    expect(RoomManager.getRoomForPlayer(p.id)).toBe(room);
    expect(p.isHost).toBe(false);
  });

  it("joinRoom refuses an unknown room, a taken name, a full room and a game in progress", () => {
    const { room } = roomWith("Ann");
    expect(RoomManager.joinRoom("ZZZZ", makePlayer("Bob"))).toBe("Room not found");
    expect(RoomManager.joinRoom(room.code, makePlayer("ann"))).toBe("That name is already taken in this room");

    room.settings.maxPlayers = 2;
    expect(RoomManager.joinRoom(room.code, makePlayer("Bob"))).toBe("Room is full");
    room.settings.maxPlayers = 10;

    room.phase = "PLAYING";
    const late = makePlayer("Bob");
    expect(RoomManager.joinRoom(room.code, late)).toBe("Game already in progress — join as spectator to watch");
    expect(RoomManager.getRoomForPlayer(late.id)).toBeUndefined();
  });

  it("a spectator can join a full room and a game in progress, but not with a taken name", () => {
    const { room } = roomWith("Ann");
    room.settings.maxPlayers = 2;
    room.phase = "PLAYING";
    const spec = makePlayer("Watcher", { spectator: true });
    expect(RoomManager.joinRoom(room.code, spec)).toBe(room);
    expect(RoomManager.getRoomForPlayer(spec.id)).toBe(room);
    expect(room.spectators).toEqual([spec]);
    expect(RoomManager.joinRoom(room.code, makePlayer("ANN", { spectator: true }))).toBe(
      "That name is already taken in this room"
    );
  });

  it("getRoomForPlayer is undefined for a player in no room", () => {
    expect(RoomManager.getRoomForPlayer("nobody")).toBeUndefined();
  });
});

describe("leaveRoom", () => {
  it("removes the player, keeps the room and broadcasts to the rest", () => {
    const { room, host, others } = roomWith("Ann");
    const [ann] = others;
    const w = watch(room);

    RoomManager.leaveRoom(ann.id);

    expect(room.players.has(ann.id)).toBe(false);
    expect(RoomManager.getRoomForPlayer(ann.id)).toBeUndefined();
    expect(RoomManager.getRoomForPlayer(host.id)).toBe(room);
    expect(host.isHost).toBe(true);
    expect(w.broadcast).toHaveBeenCalledTimes(1);
    expect(w.destroy).not.toHaveBeenCalled();
    expect(RoomManager.getRoomCount()).toBe(1);
  });

  it("hands host to the first remaining player when the host leaves", () => {
    const { room, host, others } = roomWith("Ann", "Bob");
    const w = watch(room);

    RoomManager.leaveRoom(host.id);

    expect(others[0].isHost).toBe(true);
    expect(others[1].isHost).toBe(false);
    expect(w.broadcast).toHaveBeenCalledTimes(1);
  });

  it("never hands host to a spectator", () => {
    const { room, host } = roomWith();
    const spec = makePlayer("Watcher", { spectator: true });
    RoomManager.joinRoom(room.code, spec);
    const w = watch(room);

    RoomManager.leaveRoom(host.id);

    expect(spec.isHost).toBe(false);
    // A room with only spectators left stays open.
    expect(w.destroy).not.toHaveBeenCalled();
    expect(w.broadcast).toHaveBeenCalledTimes(1);
    expect(RoomManager.getRoomCount()).toBe(1);
  });

  it("destroys the room, without a broadcast, when the last person leaves", () => {
    const { room, host } = roomWith();
    const w = watch(room);

    RoomManager.leaveRoom(host.id);

    expect(w.destroy).toHaveBeenCalledTimes(1);
    expect(w.broadcast).not.toHaveBeenCalled();
    expect(RoomManager.getRoomCount()).toBe(0);
    expect(RoomManager.getRoomForPlayer(host.id)).toBeUndefined();
    expect(RoomManager.joinRoom(room.code, makePlayer("Late"))).toBe("Room not found");
  });

  it("works the same mid-game: the leaver is removed at once", () => {
    const { room, host, others } = roomWith("Ann", "Bob");
    room.phase = "PLAYING";
    const w = watch(room);

    RoomManager.leaveRoom(host.id);

    expect(room.players.has(host.id)).toBe(false);
    expect(others[0].isHost).toBe(true);
    expect(w.broadcast).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does nothing for an unknown player, or one who already left", () => {
    const { room, others } = roomWith("Ann");
    const w = watch(room);
    RoomManager.leaveRoom("nobody");
    RoomManager.leaveRoom(others[0].id);
    RoomManager.leaveRoom(others[0].id);
    expect(w.broadcast).toHaveBeenCalledTimes(1);
  });
});

describe("handleDisconnect in the lobby", () => {
  it("removes the player immediately and broadcasts", () => {
    const { room, others } = roomWith("Ann");
    const [ann] = others;
    const w = watch(room);

    RoomManager.handleDisconnect(ann.id);

    expect(ann.ws).toBeNull();
    expect(room.players.has(ann.id)).toBe(false);
    expect(RoomManager.getRoomForPlayer(ann.id)).toBeUndefined();
    expect(w.broadcast).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(RoomManager.reconnectPlayer(ann.id, socket() as unknown as WebSocket)).toBeNull();
  });

  it("hands host on when the host drops", () => {
    const { host, others } = roomWith("Ann", "Bob");
    RoomManager.handleDisconnect(host.id);
    expect(others[0].isHost).toBe(true);
    expect(others[1].isHost).toBe(false);
  });

  it("destroys the room when the last person drops", () => {
    const { room, host } = roomWith();
    const w = watch(room);
    RoomManager.handleDisconnect(host.id);
    expect(w.destroy).toHaveBeenCalledTimes(1);
    expect(w.broadcast).not.toHaveBeenCalled();
    expect(RoomManager.getRoomCount()).toBe(0);
  });

  it("does nothing for an unknown player", () => {
    const { room } = roomWith("Ann");
    const w = watch(room);
    RoomManager.handleDisconnect("nobody");
    expect(w.broadcast).not.toHaveBeenCalled();
  });
});

describe("handleDisconnect mid-game", () => {
  it("keeps the player in the room, marked disconnected, and broadcasts", () => {
    const { room, host, others } = roomWith("Ann", "Bob");
    room.phase = "PLAYING";
    const w = watch(room);

    RoomManager.handleDisconnect(host.id);

    expect(room.players.get(host.id)).toBe(host);
    expect(host.isConnected).toBe(false);
    expect(host.disconnectedAt).not.toBeNull();
    expect(RoomManager.getRoomForPlayer(host.id)).toBe(room);
    // Host is not handed on while the reconnect window is open.
    expect(host.isHost).toBe(true);
    expect(others[0].isHost).toBe(false);
    expect(w.broadcast).toHaveBeenCalledTimes(1);
  });

  it("removes the player when the reconnect window ends, handing host on", () => {
    const { room, host, others } = roomWith("Ann", "Bob");
    room.phase = "PLAYING";
    const w = watch(room);
    RoomManager.handleDisconnect(host.id);

    vi.advanceTimersByTime(RECONNECT_TIMEOUT_MS - 1);
    expect(room.players.has(host.id)).toBe(true);

    vi.advanceTimersByTime(1);
    expect(room.players.has(host.id)).toBe(false);
    expect(RoomManager.getRoomForPlayer(host.id)).toBeUndefined();
    expect(others[0].isHost).toBe(true);
    expect(w.broadcast).toHaveBeenCalledTimes(2); // on the drop, and on the removal
    expect(w.destroy).not.toHaveBeenCalled();
  });

  it("destroys the room when the last player's reconnect window ends", () => {
    const { room, host, others } = roomWith("Ann");
    room.phase = "PLAYING";
    RoomManager.leaveRoom(others[0].id);
    const w = watch(room);

    RoomManager.handleDisconnect(host.id);
    expect(RoomManager.getRoomCount()).toBe(1);
    vi.advanceTimersByTime(RECONNECT_TIMEOUT_MS);

    expect(w.destroy).toHaveBeenCalledTimes(1);
    expect(w.broadcast).toHaveBeenCalledTimes(1); // only the one on the drop
    expect(RoomManager.getRoomCount()).toBe(0);
  });

  it("a room whose players all dropped is destroyed once, when the last window ends", () => {
    const { room, host, others } = roomWith("Ann");
    room.phase = "PLAYING";
    const w = watch(room);

    RoomManager.handleDisconnect(host.id);
    vi.advanceTimersByTime(1000);
    RoomManager.handleDisconnect(others[0].id);

    vi.advanceTimersByTime(RECONNECT_TIMEOUT_MS - 1000);
    expect(room.players.has(host.id)).toBe(false);
    expect(others[0].isHost).toBe(true); // host goes to a player who is also disconnected
    expect(w.destroy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1000);
    expect(w.destroy).toHaveBeenCalledTimes(1);
    expect(RoomManager.getRoomCount()).toBe(0);
  });

  it("a player who reconnects in time is kept", () => {
    const { room, others } = roomWith("Ann", "Bob");
    const [ann] = others;
    room.phase = "PLAYING";
    RoomManager.handleDisconnect(ann.id);
    vi.advanceTimersByTime(30_000);
    const w = watch(room);

    const ws = socket() as unknown as WebSocket;
    const result = RoomManager.reconnectPlayer(ann.id, ws);

    expect(result).toEqual({ room, player: ann });
    expect(ann.ws).toBe(ws);
    expect(ann.disconnectedAt).toBeNull();
    expect(w.broadcast).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(RECONNECT_TIMEOUT_MS);
    expect(room.players.get(ann.id)).toBe(ann);
    expect(RoomManager.getRoomForPlayer(ann.id)).toBe(room);
    expect(w.broadcast).toHaveBeenCalledTimes(1);
  });

  it("drop, reconnect, drop again: removed only when the second window ends", () => {
    const { room, others } = roomWith("Ann", "Bob");
    const [ann] = others;
    room.phase = "PLAYING";

    RoomManager.handleDisconnect(ann.id);
    vi.advanceTimersByTime(20_000);
    RoomManager.reconnectPlayer(ann.id, socket() as unknown as WebSocket);
    vi.advanceTimersByTime(20_000);
    RoomManager.handleDisconnect(ann.id);

    vi.advanceTimersByTime(20_000); // the first window's timer fires here
    expect(room.players.has(ann.id)).toBe(true);

    vi.advanceTimersByTime(40_000); // the second window ends
    expect(room.players.has(ann.id)).toBe(false);
    expect(RoomManager.getRoomForPlayer(ann.id)).toBeUndefined();
  });

  it("a dropped player is still removed if the room went back to the lobby meanwhile", () => {
    const { room, others } = roomWith("Ann", "Bob");
    const [ann] = others;
    room.phase = "PLAYING";
    RoomManager.handleDisconnect(ann.id);
    room.phase = "LOBBY";
    vi.advanceTimersByTime(RECONNECT_TIMEOUT_MS);
    expect(room.players.has(ann.id)).toBe(false);
  });

  it("a spectator who drops mid-game gets the same reconnect window", () => {
    const { room } = roomWith("Ann");
    room.phase = "PLAYING";
    const spec = makePlayer("Watcher", { spectator: true });
    RoomManager.joinRoom(room.code, spec);

    RoomManager.handleDisconnect(spec.id);
    expect(room.players.has(spec.id)).toBe(true);
    vi.advanceTimersByTime(RECONNECT_TIMEOUT_MS);
    expect(room.players.has(spec.id)).toBe(false);
  });
});

describe("reconnectPlayer", () => {
  it("is null for an unknown player", () => {
    expect(RoomManager.reconnectPlayer("nobody", socket() as unknown as WebSocket)).toBeNull();
  });

  it("is null for a player the host kicked", () => {
    const { room, host, others } = roomWith("Ann");
    expect(room.kickPlayer(host.id, others[0].id)).toBeNull();
    expect(RoomManager.reconnectPlayer(others[0].id, socket() as unknown as WebSocket)).toBeNull();
  });
});

describe("without an open game session, no removal path writes to the database", () => {
  it("nothing", () => {
    const { room, host, others } = roomWith("Ann", "Bob");
    RoomManager.handleDisconnect(others[1].id); // lobby drop
    room.phase = "PLAYING";
    RoomManager.leaveRoom(others[0].id); // mid-game leave
    RoomManager.handleDisconnect(host.id); // mid-game drop
    vi.advanceTimersByTime(RECONNECT_TIMEOUT_MS);
    expect(RoomManager.getRoomCount()).toBe(0);
    expect(h.sql).toEqual([]);
  });
});

// The event behind /api/kpi's dropout_rate (server/main.ts): the query counts
// sessions that have a game_events row with event_type 'player_left'.
describe("player_left event", () => {
  const SESSION = 41;
  const INSERT = "INSERT INTO game_events (session_id, event_type, data) VALUES ($1, 'player_left', $2)";

  /** A room mid-game with an open KPI session, as START_GAME leaves it. */
  function gameWith(...names: string[]) {
    const g = roomWith(...names);
    g.room.phase = "PLAYING";
    kpi.roomSessionIds.set(g.room.code, SESSION);
    return g;
  }

  function events() {
    return h.sql.map((q) => ({ sql: q.sql, session: q.params[0], data: JSON.parse(q.params[1] as string) }));
  }

  it("is written once when a player leaves mid-game", () => {
    const { others } = gameWith("Ann", "Bob");
    RoomManager.leaveRoom(others[0].id);
    expect(events()).toEqual([
      { sql: INSERT, session: SESSION, data: { reason: "left", phase: "PLAYING", mode: "IMPOSTOR" } },
    ]);

    // The socket closing afterwards, or a second leave, adds nothing.
    RoomManager.handleDisconnect(others[0].id);
    RoomManager.leaveRoom(others[0].id);
    vi.advanceTimersByTime(RECONNECT_TIMEOUT_MS);
    expect(h.sql).toHaveLength(1);
  });

  it("is written once when a dropped player's reconnect window ends, not when they drop", () => {
    const { others } = gameWith("Ann", "Bob");
    RoomManager.handleDisconnect(others[0].id);
    vi.advanceTimersByTime(RECONNECT_TIMEOUT_MS - 1);
    expect(h.sql).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(events()).toEqual([
      { sql: INSERT, session: SESSION, data: { reason: "timed_out", phase: "PLAYING", mode: "IMPOSTOR" } },
    ]);
    vi.advanceTimersByTime(RECONNECT_TIMEOUT_MS * 2);
    expect(h.sql).toHaveLength(1);
  });

  it("is not written for a player who reconnects in time", () => {
    const { others } = gameWith("Ann", "Bob");
    RoomManager.handleDisconnect(others[0].id);
    vi.advanceTimersByTime(30_000);
    RoomManager.reconnectPlayer(others[0].id, socket() as unknown as WebSocket);
    vi.advanceTimersByTime(RECONNECT_TIMEOUT_MS * 2);
    expect(h.sql).toEqual([]);
  });

  it("drop, reconnect, drop for good: one event, not two", () => {
    const { others } = gameWith("Ann", "Bob");
    RoomManager.handleDisconnect(others[0].id);
    vi.advanceTimersByTime(20_000);
    RoomManager.reconnectPlayer(others[0].id, socket() as unknown as WebSocket);
    vi.advanceTimersByTime(20_000);
    RoomManager.handleDisconnect(others[0].id);
    vi.advanceTimersByTime(RECONNECT_TIMEOUT_MS * 2);
    expect(events().map((e) => e.data.reason)).toEqual(["timed_out"]);
  });

  it("one event per player when several go, the last one included", () => {
    const { room, host, others } = gameWith("Ann");
    RoomManager.leaveRoom(others[0].id);
    RoomManager.leaveRoom(host.id);
    expect(events().map((e) => [e.session, e.data.reason])).toEqual([
      [SESSION, "left"],
      [SESSION, "left"],
    ]);
    expect(RoomManager.getRoomCount()).toBe(0);
    // The destroyed room's session id is dropped, so a new room that is given
    // the same code cannot write into the old session.
    expect(kpi.roomSessionIds.has(room.code)).toBe(false);
  });

  it("is not written in the lobby, even with a session id still on the room", () => {
    const { room, others } = gameWith("Ann", "Bob");
    room.phase = "LOBBY";
    RoomManager.leaveRoom(others[0].id);
    RoomManager.handleDisconnect(others[1].id);
    expect(h.sql).toEqual([]);
  });

  it.each(["RESULTS", "BONUS"] as const)("is not written when leaving on the %s screen", (phase) => {
    const { room, host, others } = gameWith("Ann", "Bob");
    room.phase = phase;
    RoomManager.leaveRoom(others[0].id);
    RoomManager.handleDisconnect(others[1].id);
    RoomManager.handleDisconnect(host.id);
    vi.advanceTimersByTime(RECONNECT_TIMEOUT_MS);
    expect(RoomManager.getRoomCount()).toBe(0);
    expect(h.sql).toEqual([]);
  });

  it("is not written when everyone goes after a mode with its own end state is over", () => {
    const { room, host, others } = gameWith("Ann");
    room.settings.mode = "MAFIA";
    let over = false;
    // A stand-in for the mode's own game object; the state broadcast would
    // read much more of it, so that is switched off for this room.
    (room as unknown as { mafiaGame: unknown }).mafiaGame = { isGameOver: () => over, destroy: () => {} };
    vi.spyOn(room, "broadcastState").mockImplementation(() => {});
    expect(room.isGameInProgress()).toBe(true);
    over = true;
    expect(room.isGameInProgress()).toBe(false);

    RoomManager.leaveRoom(others[0].id);
    RoomManager.handleDisconnect(host.id);
    vi.advanceTimersByTime(RECONNECT_TIMEOUT_MS);
    expect(RoomManager.getRoomCount()).toBe(0);
    expect(h.sql).toEqual([]);
  });

  it("is not written if the game ended while the dropped player's window was open", () => {
    const { room, others } = gameWith("Ann", "Bob");
    RoomManager.handleDisconnect(others[0].id);
    room.phase = "RESULTS";
    vi.advanceTimersByTime(RECONNECT_TIMEOUT_MS);
    expect(room.players.has(others[0].id)).toBe(false);
    expect(h.sql).toEqual([]);
  });

  it("is not written for a spectator", () => {
    const { room } = gameWith("Ann");
    const a = makePlayer("Watcher", { spectator: true });
    const b = makePlayer("Watcher2", { spectator: true });
    RoomManager.joinRoom(room.code, a);
    RoomManager.joinRoom(room.code, b);
    RoomManager.leaveRoom(a.id);
    RoomManager.handleDisconnect(b.id);
    vi.advanceTimersByTime(RECONNECT_TIMEOUT_MS);
    expect(h.sql).toEqual([]);
  });

  it("is not written for a player the host kicked, including one kicked while disconnected", () => {
    const { room, host, others } = gameWith("Ann", "Bob");
    room.kickPlayer(host.id, others[0].id);
    RoomManager.handleDisconnect(others[0].id); // their socket closing
    RoomManager.handleDisconnect(others[1].id);
    room.kickPlayer(host.id, others[1].id);
    vi.advanceTimersByTime(RECONNECT_TIMEOUT_MS);
    expect(h.sql).toEqual([]);
  });

  it("is not written before the session row exists, or without a database", () => {
    const { room, others } = roomWith("Ann", "Bob");
    room.phase = "PLAYING";
    RoomManager.leaveRoom(others[0].id); // no session id yet
    kpi.roomSessionIds.set(room.code, SESSION);
    h.poolEnabled = false;
    RoomManager.leaveRoom(others[1].id);
    expect(h.sql).toEqual([]);
  });
});

// Kicking goes through GameRoom.kickPlayer, not through RoomManager's
// removeFromRoom, so RoomManager's player index is not told (impostor-35).
describe("kicking and handing host over", () => {
  function sent(p: Player): { type: string }[] {
    return (p.ws as unknown as FakeSocket).send.mock.calls.map((c) => JSON.parse(c[0] as string));
  }

  it("only the host can kick, never themselves, and only someone in the room", () => {
    const { room, host, others } = roomWith("Ann", "Bob");
    const [ann, bob] = others;
    expect(room.kickPlayer(ann.id, bob.id)).toBe("Only host can kick players");
    expect(room.kickPlayer(host.id, host.id)).toBe("Cannot kick yourself");
    expect(room.kickPlayer(host.id, "nobody")).toBe("Player not found");
    expect(room.players.size).toBe(3);
  });

  it("a kicked player is told, leaves the room and the scoreboard, and the rest are sent the new state", () => {
    const { room, host, others } = roomWith("Ann", "Bob");
    const [ann, bob] = others;
    room.scores.set(ann.id, 3);
    const w = watch(room);
    expect(room.kickPlayer(host.id, ann.id)).toBeNull();
    expect(sent(ann).map((m) => m.type)).toContain("KICKED");
    expect(room.players.has(ann.id)).toBe(false);
    expect(room.scores.has(ann.id)).toBe(false);
    expect(w.broadcast).toHaveBeenCalledTimes(1);
    expect(sent(bob).at(-1)?.type).toBe("GAME_STATE");
    // A kicked player can join again under the same name, as a new player.
    const again = makePlayer("Ann");
    expect(RoomManager.joinRoom(room.code, again)).toBe(room);
  });

  it("the host can hand host to a player, not to a spectator or themselves", () => {
    const { room, host, others } = roomWith("Ann");
    const [ann] = others;
    const spec = makePlayer("Watcher", { spectator: true });
    RoomManager.joinRoom(room.code, spec);
    expect(room.transferHost(ann.id, host.id)).toBe("Only host can transfer host");
    expect(room.transferHost(host.id, spec.id)).toBe("Target player not found");
    expect(room.transferHost(host.id, host.id)).toBe("Already host");
    expect(room.transferHost(host.id, ann.id)).toBeNull();
    expect([host.isHost, ann.isHost]).toEqual([false, true]);
    // The new host leaving hands it back to the first remaining player.
    RoomManager.leaveRoom(ann.id);
    expect(host.isHost).toBe(true);
  });

  it("a player who reconnects keeps their identity: same id, host flag, colour and score", () => {
    const { room, host } = roomWith("Ann");
    room.phase = "PLAYING";
    room.scores.set(host.id, 5);
    const colour = host.color;
    RoomManager.handleDisconnect(host.id);
    const ws = socket() as unknown as WebSocket;
    const result = RoomManager.reconnectPlayer(host.id, ws);
    expect(result?.player).toBe(host);
    expect(host.isHost).toBe(true);
    expect(host.color).toBe(colour);
    expect(room.scores.get(host.id)).toBe(5);
    expect(host.isConnected).toBe(true);
  });

  it.fails("impostor-35: after a kick, getRoomForPlayer(kicked) is undefined", () => {
    const { room, host, others } = roomWith("Ann");
    room.kickPlayer(host.id, others[0].id);
    expect(RoomManager.getRoomForPlayer(others[0].id)).toBeUndefined();
  });

  it.fails("impostor-35: the reconnect timer of a player kicked while disconnected does nothing", () => {
    const { room, host, others } = roomWith("Ann", "Bob");
    room.phase = "PLAYING";
    RoomManager.handleDisconnect(others[0].id);
    room.kickPlayer(host.id, others[0].id);
    const w = watch(room);
    vi.advanceTimersByTime(RECONNECT_TIMEOUT_MS);
    expect(w.broadcast).not.toHaveBeenCalled();
  });
});

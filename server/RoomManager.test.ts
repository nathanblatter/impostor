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

describe("what the three removal paths write to the database on main", () => {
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

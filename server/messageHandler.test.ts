// Characterization tests for the websocket message handler.
//
// They pin down what handleMessage does today, as seen from outside: what is
// sent on the socket, which RoomManager / room methods are called with which
// arguments, which SQL is issued, in what order, and what the handler returns
// (the connection's new player id, or null). RoomManager, the room, the
// database pool and uuid are stubbed; sanitizing and rate limiting are real.
//
// Two layers:
//  - readable, explicit assertions for a representative set of messages;
//  - a snapshot matrix that drives EVERY message type through every scenario
//    (no player, no room, success, room error, non-host, each routed mode,
//    malformed payloads), so a refactor of the handler can be checked against
//    the recorded behaviour of the old one.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import type { ClientMessage } from "../shared/messages.js";
import type { AiThrottle } from "./rateLimit.js";

type LogEntry =
  | { sent: unknown }
  | { call: string; args: unknown[] }
  | { sql: string; params: unknown[] };

interface StubPlayer {
  id: string;
  name: string;
  color: string;
  isHost: boolean;
  send: (msg: unknown) => void;
}

const h = vi.hoisted(() => ({
  log: [] as unknown[],
  room: null as unknown,
  poolEnabled: false,
  reconnectResult: null as unknown,
  joinResult: null as unknown,
  fallbackRoom: null as unknown,
}));

const log = h.log as LogEntry[];

vi.mock("uuid", () => ({ v4: () => "new-uuid" }));

vi.mock("./db.js", () => ({
  getPool: () =>
    h.poolEnabled
      ? {
          query: (sql: string, params: unknown[]) => {
            h.log.push({ sql, params });
            return Promise.resolve({ rows: [{ id: 77 }] });
          },
        }
      : null,
}));

vi.mock("./RoomManager.js", () => ({
  getRoomForPlayer: (playerId: string) => {
    h.log.push({ call: "RoomManager.getRoomForPlayer", args: [playerId] });
    return h.room ?? undefined;
  },
  reconnectPlayer: (playerId: string, _ws: unknown) => {
    h.log.push({ call: "RoomManager.reconnectPlayer", args: [playerId] });
    return h.reconnectResult;
  },
  createRoom: (player: { id: string; name: string; isHost: boolean; isSpectator: boolean }) => {
    h.log.push({
      call: "RoomManager.createRoom",
      args: [{ id: player.id, name: player.name, isHost: player.isHost, isSpectator: player.isSpectator }],
    });
    return h.room ?? h.fallbackRoom;
  },
  joinRoom: (code: string, player: { id: string; name: string; isHost: boolean; isSpectator: boolean }) => {
    h.log.push({
      call: "RoomManager.joinRoom",
      args: [code, { id: player.id, name: player.name, isHost: player.isHost, isSpectator: player.isSpectator }],
    });
    return h.joinResult ?? "Room not found";
  },
  leaveRoom: (playerId: string) => {
    h.log.push({ call: "RoomManager.leaveRoom", args: [playerId] });
  },
}));

const ASYNC_ROOM_METHODS = new Set(["triggerGetSuggestion", "codenamesAiHint"]);

function stubPlayer(id: string, name: string, isHost: boolean): StubPlayer {
  return {
    id,
    name,
    color: `color-of-${name}`,
    isHost,
    send: (msg) => log.push({ call: `player(${name}).send`, args: [msg] }),
  };
}

interface RoomOptions {
  mode?: string;
  /** What every room method returns (the error string, or null for success). */
  result?: string | null;
  /** Is the acting player (id "p1") the host? */
  host?: boolean;
  /** Is the acting player present in room.players at all? */
  present?: boolean;
}

/** A room whose every method is recorded and returns `result`. */
function stubRoom(opts: RoomOptions = {}): unknown {
  const { mode = "IMPOSTOR", result = null, host = true, present = true } = opts;
  const players = new Map<string, StubPlayer>();
  if (present) players.set("p1", stubPlayer("p1", "Ann", host));
  players.set("p2", stubPlayer("p2", "Bob", !host));
  const fixed: Record<string, unknown> = {
    code: "ABCD",
    roundNumber: 3,
    settings: { mode },
    players,
  };
  return new Proxy(fixed, {
    get(target, prop) {
      if (typeof prop !== "string" || prop === "then") return undefined;
      if (prop in target) return target[prop];
      return (...args: unknown[]) => {
        log.push({ call: `room.${prop}`, args });
        return ASYNC_ROOM_METHODS.has(prop) ? Promise.resolve(result) : result;
      };
    },
  });
}

function fakeSocket(): WebSocket {
  const socket = {
    readyState: 1,
    send: (data: string) => {
      log.push({ sent: JSON.parse(data) });
    },
  };
  return socket as unknown as WebSocket;
}

type Handle = typeof import("./messageHandler.js").handleMessage;

interface Connection {
  handle: Handle;
  ws: WebSocket;
  throttle: AiThrottle;
}

/** A fresh copy of the handler module (its session map and IP limits start empty). */
async function connect(): Promise<Connection> {
  vi.resetModules();
  const { handleMessage } = await import("./messageHandler.js");
  const { AiThrottle: Throttle } = await import("./rateLimit.js");
  return { handle: handleMessage, ws: fakeSocket(), throttle: new Throttle() };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

/** Send one message; returns what the handler returned and everything it did. */
async function send(
  conn: Connection,
  msg: unknown,
  playerId: string | null = "p1",
  ip = "10.0.0.1"
): Promise<{ returned: string | null; did: LogEntry[] }> {
  log.length = 0;
  const returned = await conn.handle(conn.ws, msg as ClientMessage, playerId, ip, conn.throttle);
  await flush();
  return { returned, did: [...log] };
}

const error = (message: string) => ({ sent: { type: "ERROR", message } });
const lookup = { call: "RoomManager.getRoomForPlayer", args: ["p1"] };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-21T12:00:00Z"));
  log.length = 0;
  h.room = null;
  h.poolEnabled = false;
  h.reconnectResult = null;
  h.joinResult = null;
  h.fallbackRoom = stubRoom();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("plain room actions (player lookup, room lookup, one room call, error reply)", () => {
  const msg: ClientMessage = { type: "MAFIA_ACTION", targetId: "p2" };

  it("does nothing and stays silent when the connection has no player", async () => {
    h.room = stubRoom();
    const conn = await connect();
    expect(await send(conn, msg, null)).toEqual({ returned: null, did: [] });
  });

  it("stays silent when the player is in no room", async () => {
    const conn = await connect();
    expect(await send(conn, msg)).toEqual({ returned: null, did: [lookup] });
  });

  it("calls the room method and sends nothing on success", async () => {
    h.room = stubRoom();
    const conn = await connect();
    expect(await send(conn, msg)).toEqual({
      returned: null,
      did: [lookup, { call: "room.mafiaAction", args: ["p1", "p2"] }],
    });
  });

  it("replies with an ERROR message when the room method returns a string", async () => {
    h.room = stubRoom({ result: "Not your turn" });
    const conn = await connect();
    expect(await send(conn, msg)).toEqual({
      returned: null,
      did: [lookup, { call: "room.mafiaAction", args: ["p1", "p2"] }, error("Not your turn")],
    });
  });

  it("sends the error as exactly {type, message}", async () => {
    h.room = stubRoom({ result: "Not your turn" });
    const conn = await connect();
    const raw: string[] = [];
    const ws = { readyState: 1, send: (d: string) => raw.push(d) } as unknown as WebSocket;
    await conn.handle(ws, msg, "p1", "10.0.0.1", conn.throttle);
    expect(raw).toEqual(['{"type":"ERROR","message":"Not your turn"}']);
  });

  it("runs the room call synchronously, before the handler's promise settles", async () => {
    h.room = stubRoom({ result: "Not your turn" });
    const conn = await connect();
    log.length = 0;
    const pending = conn.handle(conn.ws, msg, "p1", "10.0.0.1", conn.throttle);
    expect([...log]).toEqual([lookup, { call: "room.mafiaAction", args: ["p1", "p2"] }, error("Not your turn")]);
    await pending;
  });

  it("passes every message field through in order", async () => {
    h.room = stubRoom();
    const conn = await connect();
    expect((await send(conn, { type: "CODENAMES_SET_TEAM", targetId: "p2", team: "red" })).did).toEqual([
      lookup,
      { call: "room.setCodenamesTeam", args: ["p1", "p2", "red"] },
    ]);
    expect((await send(conn, { type: "SCALE_ORDER", correct: false })).did).toEqual([
      lookup,
      { call: "room.scaleOrder", args: ["p1", false] },
    ]);
    expect((await send(conn, { type: "SECRET_HITLER_EXECUTIVE" })).did).toEqual([
      lookup,
      { call: "room.secretHitlerExecutive", args: ["p1", undefined] },
    ]);
  });
});

describe("room actions with a variation", () => {
  it("sanitizes text and replies with its own error before calling the room", async () => {
    h.room = stubRoom();
    const conn = await connect();
    expect((await send(conn, { type: "SUBMIT_DESCRIPTOR", word: "  sp\u0000icy  " })).did).toEqual([
      lookup,
      { call: "room.submitDescriptor", args: ["p1", "spicy"] },
    ]);
    expect((await send(conn, { type: "SUBMIT_DESCRIPTOR", word: "   " })).did).toEqual([lookup, error("Invalid word")]);
    expect((await send(conn, { type: "CODENAMES_CLUE", word: "x".repeat(31), count: 2 })).did).toEqual([
      lookup,
      error("Invalid clue"),
    ]);
    expect((await send(conn, { type: "SECRET_HITLER_CHAT", text: "" })).did).toEqual([lookup, error("Invalid message")]);
  });

  it("a sanitize failure with no room is silent", async () => {
    const conn = await connect();
    expect((await send(conn, { type: "SUBMIT_ANSWER", answer: "" })).did).toEqual([lookup]);
  });

  it("coerces Secret Hitler booleans with === true", async () => {
    h.room = stubRoom();
    const conn = await connect();
    expect((await send(conn, { type: "SECRET_HITLER_VOTE", ja: "yes" })).did).toEqual([
      lookup,
      { call: "room.secretHitlerVote", args: ["p1", false] },
    ]);
    expect((await send(conn, { type: "SECRET_HITLER_VETO_RESPONSE", approve: true })).did).toEqual([
      lookup,
      { call: "room.secretHitlerVetoResponse", args: ["p1", true] },
    ]);
  });

  it("routes CAST_VOTE and READY_TO_VOTE by game mode", async () => {
    const conn = await connect();
    const routed = async (mode: string, type: "CAST_VOTE" | "READY_TO_VOTE") => {
      h.room = stubRoom({ mode });
      const { did } = await send(conn, { type, targetId: "p2" });
      return (did[1] as { call: string }).call;
    };
    expect(await routed("MAFIA", "CAST_VOTE")).toBe("room.mafiaCastVote");
    expect(await routed("FINGER_POINT", "CAST_VOTE")).toBe("room.fingerPointVote");
    expect(await routed("TRIGGER", "CAST_VOTE")).toBe("room.castVote");
    expect(await routed("MAFIA", "READY_TO_VOTE")).toBe("room.mafiaReadyToVote");
    expect(await routed("FINGER_POINT", "READY_TO_VOTE")).toBe("room.fingerPointReady");
    expect(await routed("TRIGGER", "READY_TO_VOTE")).toBe("room.triggerStartGuessing");
    expect(await routed("IMPOSTOR", "READY_TO_VOTE")).toBe("room.readyToVoteAction");
  });

  it("TRIGGER_GUESS: the __REVEAL__ sentinel skips to reveal; otherwise the guess is sanitized, raw as fallback", async () => {
    h.room = stubRoom();
    const conn = await connect();
    expect((await send(conn, { type: "TRIGGER_GUESS", targetName: "Bob", triggerGuess: "__REVEAL__" })).did).toEqual([
      lookup,
      { call: "room.triggerSkipToReveal", args: ["p1"] },
    ]);
    expect((await send(conn, { type: "TRIGGER_GUESS", targetName: "Bob", triggerGuess: " claps " })).did).toEqual([
      lookup,
      { call: "room.triggerGuess", args: ["p1", "Bob", "claps"] },
    ]);
    expect((await send(conn, { type: "TRIGGER_GUESS", targetName: "Bob", triggerGuess: "   " })).did).toEqual([
      lookup,
      { call: "room.triggerGuess", args: ["p1", "Bob", "   "] },
    ]);
  });

  it("host-only actions reject a non-host before calling the room", async () => {
    const conn = await connect();
    h.room = stubRoom({ host: false });
    expect((await send(conn, { type: "NEXT_ROUND" })).did).toEqual([lookup, error("Only host can start next round")]);
    expect((await send(conn, { type: "UPDATE_SETTINGS", settings: { maxPlayers: 4 } })).did).toEqual([
      lookup,
      error("Only host can change settings"),
    ]);
    expect((await send(conn, { type: "FINISH_BONUS" })).did).toEqual([lookup, error("Only host can continue")]);
    h.room = stubRoom({ host: true, result: "Too early" });
    expect((await send(conn, { type: "NEXT_ROUND" })).did).toEqual([
      lookup,
      { call: "room.nextRound", args: [] },
      error("Too early"),
    ]);
    expect((await send(conn, { type: "UPDATE_SETTINGS", settings: { maxPlayers: 4 } })).did).toEqual([
      lookup,
      { call: "room.updateSettings", args: [{ maxPlayers: 4 }] },
      error("Too early"),
    ]);
    expect((await send(conn, { type: "FINISH_BONUS" })).did).toEqual([
      lookup,
      { call: "room.finishBonus", args: ["p1"] },
      error("Too early"),
    ]);
  });

  it("AI requests are throttled per connection, before the room lookup", async () => {
    h.room = stubRoom();
    const conn = await connect();
    expect((await send(conn, { type: "CODENAMES_AI_HINT" })).did).toEqual([
      lookup,
      { call: "room.codenamesAiHint", args: ["p1"] },
    ]);
    vi.advanceTimersByTime(2500);
    expect((await send(conn, { type: "CODENAMES_AI_HINT" })).did).toEqual([
      error("Wait 8s before requesting another hint"),
    ]);
    // the throttle is shared between the two AI messages
    expect((await send(conn, { type: "TRIGGER_GET_SUGGESTION" })).did).toEqual([
      error("Wait 8s before requesting another suggestion"),
    ]);
    vi.advanceTimersByTime(7500);
    expect((await send(conn, { type: "TRIGGER_GET_SUGGESTION" })).did).toEqual([
      lookup,
      { call: "room.triggerGetSuggestion", args: ["p1"] },
    ]);
  });

  it("an AI request from a player in no room still uses up the throttle", async () => {
    const conn = await connect();
    expect((await send(conn, { type: "TRIGGER_GET_SUGGESTION" })).did).toEqual([lookup]);
    expect((await send(conn, { type: "TRIGGER_GET_SUGGESTION" })).did).toEqual([
      error("Wait 10s before requesting another suggestion"),
    ]);
    // ...but not from a connection with no player
    const other = await connect();
    expect((await send(other, { type: "CODENAMES_AI_HINT" }, null)).did).toEqual([]);
    h.room = stubRoom();
    expect((await send(other, { type: "CODENAMES_AI_HINT" })).did).toHaveLength(2);
  });

  it("an AI request replies with the room's error after awaiting it", async () => {
    h.room = stubRoom({ result: "No hints left" });
    const conn = await connect();
    expect((await send(conn, { type: "CODENAMES_AI_HINT" })).did).toEqual([
      lookup,
      { call: "room.codenamesAiHint", args: ["p1"] },
      error("No hints left"),
    ]);
  });

  it("START_GAME records a KPI session only on success, and only for the host", async () => {
    h.poolEnabled = true;
    const conn = await connect();
    h.room = stubRoom({ host: false });
    expect((await send(conn, { type: "START_GAME" })).did).toEqual([lookup, error("Only host can start")]);
    h.room = stubRoom({ result: "Need 3 players" });
    expect((await send(conn, { type: "START_GAME" })).did).toEqual([
      lookup,
      { call: "room.startGame", args: [] },
      error("Need 3 players"),
    ]);
    h.room = stubRoom({ mode: "MAFIA" });
    expect((await send(conn, { type: "START_GAME" })).did).toEqual([
      lookup,
      { call: "room.startGame", args: [] },
      {
        sql: "INSERT INTO game_sessions (room_id, game_mode, player_count) VALUES ($1, $2, $3) RETURNING id",
        params: ["ABCD", "MAFIA", 2],
      },
    ]);
  });

  it("REACT broadcasts to the room and logs the emoji against the session START_GAME opened", async () => {
    h.poolEnabled = true;
    h.room = stubRoom();
    const conn = await connect();
    const reaction = { type: "REACTION", emoji: "🔥", playerName: "Ann", color: "color-of-Ann" };
    const broadcast = [
      lookup,
      { call: "player(Ann).send", args: [reaction] },
      { call: "player(Bob).send", args: [reaction] },
    ];
    // no session yet: broadcast only
    expect((await send(conn, { type: "REACT", emoji: "🔥" })).did).toEqual(broadcast);
    await send(conn, { type: "START_GAME" });
    expect((await send(conn, { type: "REACT", emoji: "🔥" })).did).toEqual([
      ...broadcast,
      {
        sql: "INSERT INTO game_events (session_id, event_type, data) VALUES ($1, 'emoji', $2)",
        params: [77, '{"emoji":"🔥","playerName":"Ann"}'],
      },
    ]);
    // an emoji outside the allow-list is dropped silently
    expect((await send(conn, { type: "REACT", emoji: "🍕" })).did).toEqual([lookup]);
  });

  it("RETURN_TO_LOBBY closes the KPI session before returning to the lobby, once", async () => {
    h.poolEnabled = true;
    h.room = stubRoom();
    const conn = await connect();
    await send(conn, { type: "START_GAME" });
    expect((await send(conn, { type: "RETURN_TO_LOBBY" })).did).toEqual([
      lookup,
      {
        sql: "UPDATE game_sessions SET ended_at = NOW(), completed = true, rounds_played = $2 WHERE id = $1",
        params: [77, 3],
      },
      { call: "room.returnToLobby", args: [] },
    ]);
    expect((await send(conn, { type: "RETURN_TO_LOBBY" })).did).toEqual([
      lookup,
      { call: "room.returnToLobby", args: [] },
    ]);
    h.room = stubRoom({ host: false });
    expect((await send(conn, { type: "RETURN_TO_LOBBY" })).did).toEqual([
      lookup,
      error("Only host can return to lobby"),
    ]);
  });
});

describe("connection-level messages", () => {
  it("PING answers PONG with or without a player", async () => {
    const conn = await connect();
    expect(await send(conn, { type: "PING" }, null)).toEqual({ returned: null, did: [{ sent: { type: "PONG" } }] });
    expect(await send(conn, { type: "PING" })).toEqual({ returned: null, did: [{ sent: { type: "PONG" } }] });
  });

  it("CREATE_ROOM creates a host player and returns the new player id", async () => {
    h.room = stubRoom();
    const conn = await connect();
    expect(await send(conn, { type: "CREATE_ROOM", playerName: " Ann " }, null)).toEqual({
      returned: "new-uuid",
      did: [
        { call: "RoomManager.createRoom", args: [{ id: "new-uuid", name: "Ann", isHost: true, isSpectator: false }] },
        { sent: { type: "ROOM_CREATED", roomCode: "ABCD", playerId: "new-uuid" } },
        { call: "room.broadcastState", args: [] },
      ],
    });
    expect(await send(conn, { type: "CREATE_ROOM", playerName: "" }, null)).toEqual({
      returned: null,
      did: [error("Invalid player name")],
    });
  });

  it("CREATE_ROOM is limited to 10 per IP per minute", async () => {
    h.room = stubRoom();
    const conn = await connect();
    for (let i = 0; i < 10; i++) {
      expect((await send(conn, { type: "CREATE_ROOM", playerName: "Ann" }, null)).returned).toBe("new-uuid");
    }
    expect(await send(conn, { type: "CREATE_ROOM", playerName: "Ann" }, null)).toEqual({
      returned: null,
      did: [error("Too many rooms created — try again later")],
    });
    expect((await send(conn, { type: "CREATE_ROOM", playerName: "Ann" }, null, "10.0.0.2")).returned).toBe("new-uuid");
  });

  it("JOIN_ROOM joins, reports a join error, or rejects bad input", async () => {
    const conn = await connect();
    h.joinResult = stubRoom();
    expect(await send(conn, { type: "JOIN_ROOM", roomCode: "abcd", playerName: "Bob" }, null)).toEqual({
      returned: "new-uuid",
      did: [
        {
          call: "RoomManager.joinRoom",
          args: ["ABCD", { id: "new-uuid", name: "Bob", isHost: false, isSpectator: false }],
        },
        { sent: { type: "ROOM_JOINED", roomCode: "ABCD", playerId: "new-uuid" } },
        { call: "room.broadcastState", args: [] },
      ],
    });
    h.joinResult = "Room is full";
    expect(await send(conn, { type: "JOIN_ROOM", roomCode: "ABCD", playerName: "Bob" }, null)).toEqual({
      returned: null,
      did: [
        {
          call: "RoomManager.joinRoom",
          args: ["ABCD", { id: "new-uuid", name: "Bob", isHost: false, isSpectator: false }],
        },
        error("Room is full"),
      ],
    });
    expect(await send(conn, { type: "JOIN_ROOM", roomCode: "AB", playerName: "Bob" }, null)).toEqual({
      returned: null,
      did: [error("Invalid name or room code")],
    });
  });

  it("JOIN_ROOM from a known player reconnects instead, unless joining as a spectator", async () => {
    const conn = await connect();
    h.reconnectResult = { room: stubRoom(), player: stubPlayer("p1", "Ann", true) };
    expect(await send(conn, { type: "JOIN_ROOM", roomCode: "WXYZ", playerName: "Ann" })).toEqual({
      returned: "p1",
      did: [
        { call: "RoomManager.reconnectPlayer", args: ["p1"] },
        { call: "player(Ann).send", args: [{ type: "ROOM_JOINED", roomCode: "ABCD", playerId: "p1" }] },
        { call: "room.broadcastState", args: [] },
      ],
    });
    h.joinResult = stubRoom();
    const asSpectator = await send(conn, { type: "JOIN_ROOM", roomCode: "WXYZ", playerName: "Ann", asSpectator: true });
    expect(asSpectator.returned).toBe("new-uuid");
    expect(asSpectator.did[0]).toEqual({
      call: "RoomManager.joinRoom",
      args: ["WXYZ", { id: "new-uuid", name: "Ann", isHost: false, isSpectator: true }],
    });
  });

  it("RECONNECT returns the reconnected player id, or fails silently", async () => {
    const conn = await connect();
    expect(await send(conn, { type: "RECONNECT", playerId: "old" }, null)).toEqual({
      returned: null,
      did: [{ call: "RoomManager.reconnectPlayer", args: ["old"] }],
    });
    h.reconnectResult = { room: stubRoom(), player: stubPlayer("old", "Ann", true) };
    expect(await send(conn, { type: "RECONNECT", playerId: "old" }, null)).toEqual({
      returned: "old",
      did: [
        { call: "RoomManager.reconnectPlayer", args: ["old"] },
        { call: "player(Ann).send", args: [{ type: "ROOM_JOINED", roomCode: "ABCD", playerId: "old" }] },
        { call: "room.broadcastState", args: [] },
      ],
    });
  });

  it("LEAVE_ROOM leaves through RoomManager without looking the room up", async () => {
    const conn = await connect();
    expect(await send(conn, { type: "LEAVE_ROOM" })).toEqual({
      returned: null,
      did: [{ call: "RoomManager.leaveRoom", args: ["p1"] }],
    });
    expect(await send(conn, { type: "LEAVE_ROOM" }, null)).toEqual({ returned: null, did: [] });
  });

  it("a JSON null frame gets an error instead of throwing, and other non-objects are unknown types", async () => {
    h.room = stubRoom();
    const conn = await connect();
    const invalid = { returned: null, did: [error("Invalid message")] };
    expect(await send(conn, null)).toEqual(invalid);
    expect(await send(conn, null, null)).toEqual(invalid);
    const unknown = { returned: null, did: [error("Unknown message type")] };
    for (const frame of [7, true, "PING", [{ type: "PING" }]]) {
      expect(await send(conn, frame)).toEqual(unknown);
    }
  });

  it("an unknown message type gets an error, with or without a player or a room", async () => {
    h.room = stubRoom();
    const conn = await connect();
    const unknown = { returned: null, did: [error("Unknown message type")] };
    // The type comes straight off the wire: names inherited from Object.prototype
    // and values that merely stringify to a real type are unknown too.
    for (const type of ["NOPE", "mafia_action", "", "constructor", "toString", "hasOwnProperty", "__proto__", 7, null, ["MAFIA_ACTION"], { type: "MAFIA_ACTION" }]) {
      expect(await send(conn, { type }), `type ${String(type)}`).toEqual(unknown);
      expect(await send(conn, { type }, null), `type ${String(type)}, no player`).toEqual(unknown);
    }
    expect(await send(conn, {})).toEqual(unknown);
    expect(await send(conn, [])).toEqual(unknown);
    expect(await send(conn, "MAFIA_ACTION")).toEqual(unknown);
  });
});

// ---------------------------------------------------------------------------
// Snapshot matrix: every message type through every scenario.
// ---------------------------------------------------------------------------

type MessageOf<T extends ClientMessage["type"]> = Extract<ClientMessage, { type: T }>;

/** One well-formed sample per message type; the compiler requires all of them. */
const samples: { [T in ClientMessage["type"]]: MessageOf<T> } = {
  CREATE_ROOM: { type: "CREATE_ROOM", playerName: "Ann" },
  JOIN_ROOM: { type: "JOIN_ROOM", roomCode: "abcd", playerName: "Bob" },
  START_GAME: { type: "START_GAME" },
  UPDATE_SETTINGS: { type: "UPDATE_SETTINGS", settings: { maxPlayers: 6 } },
  CALL_VOTE: { type: "CALL_VOTE" },
  CAST_VOTE: { type: "CAST_VOTE", targetId: "p2" },
  NEXT_ROUND: { type: "NEXT_ROUND" },
  RETURN_TO_LOBBY: { type: "RETURN_TO_LOBBY" },
  LEAVE_ROOM: { type: "LEAVE_ROOM" },
  PING: { type: "PING" },
  SPY_GUESS: { type: "SPY_GUESS", locationGuess: "Casino" },
  SUBMIT_DESCRIPTOR: { type: "SUBMIT_DESCRIPTOR", word: " crunchy " },
  SUBMIT_ANSWER: { type: "SUBMIT_ANSWER", answer: " forty two " },
  SUBMIT_PICK: { type: "SUBMIT_PICK", pick: "A" },
  READY_TO_VOTE: { type: "READY_TO_VOTE" },
  MAFIA_ACTION: { type: "MAFIA_ACTION", targetId: "p2" },
  FINGER_POINT_PICK: { type: "FINGER_POINT_PICK", targetId: "p2" },
  TOUCHY_VOTE: { type: "TOUCHY_VOTE", targetId: "p2" },
  TOUCHY_GUESS: { type: "TOUCHY_GUESS", targetId: "p2" },
  TRIGGER_SUBMIT_ASSIGNMENT: { type: "TRIGGER_SUBMIT_ASSIGNMENT", trigger: " someone laughs ", action: " stand up " },
  TRIGGER_GUESS: { type: "TRIGGER_GUESS", targetName: "Bob", triggerGuess: " when someone laughs " },
  TRIGGER_GET_SUGGESTION: { type: "TRIGGER_GET_SUGGESTION" },
  RECONNECT: { type: "RECONNECT", playerId: "old-id" },
  SET_COLOR: { type: "SET_COLOR", color: "#ff0000" },
  KICK_PLAYER: { type: "KICK_PLAYER", targetId: "p2" },
  TRANSFER_HOST: { type: "TRANSFER_HOST", targetId: "p2" },
  TOGGLE_PAUSE: { type: "TOGGLE_PAUSE" },
  BONUS_VOTE: { type: "BONUS_VOTE", targetId: "p2" },
  FINISH_BONUS: { type: "FINISH_BONUS" },
  REACT: { type: "REACT", emoji: "😂" },
  SCALE_DESCRIBE: { type: "SCALE_DESCRIBE", description: " like a warm bath " },
  SCALE_ADVANCE: { type: "SCALE_ADVANCE" },
  SCALE_ORDER: { type: "SCALE_ORDER", correct: true },
  SCALE_VOTE: { type: "SCALE_VOTE", targetId: "p2" },
  SCALE_NEXT: { type: "SCALE_NEXT" },
  CODENAMES_SET_TEAM: { type: "CODENAMES_SET_TEAM", targetId: "p2", team: "blue" },
  CODENAMES_SET_SPYMASTER: { type: "CODENAMES_SET_SPYMASTER", targetId: "p2" },
  CODENAMES_CLUE: { type: "CODENAMES_CLUE", word: " ocean ", count: 2 },
  CODENAMES_GUESS: { type: "CODENAMES_GUESS", index: 7 },
  CODENAMES_END_TURN: { type: "CODENAMES_END_TURN" },
  CODENAMES_AI_HINT: { type: "CODENAMES_AI_HINT" },
  SECRET_HITLER_NOMINATE: { type: "SECRET_HITLER_NOMINATE", targetId: "p2" },
  SECRET_HITLER_VOTE: { type: "SECRET_HITLER_VOTE", ja: true },
  SECRET_HITLER_DISCARD: { type: "SECRET_HITLER_DISCARD", index: 1 },
  SECRET_HITLER_ENACT: { type: "SECRET_HITLER_ENACT", index: 0 },
  SECRET_HITLER_VETO_REQUEST: { type: "SECRET_HITLER_VETO_REQUEST" },
  SECRET_HITLER_VETO_RESPONSE: { type: "SECRET_HITLER_VETO_RESPONSE", approve: false },
  SECRET_HITLER_EXECUTIVE: { type: "SECRET_HITLER_EXECUTIVE", targetId: "p2" },
  SECRET_HITLER_READY: { type: "SECRET_HITLER_READY" },
  SECRET_HITLER_CHAT: { type: "SECRET_HITLER_CHAT", text: " trust me " },
};

/** What a client could send that the types do not allow. */
function malformed(sample: ClientMessage): Record<string, unknown> {
  const variants: Record<string, unknown> = { "only the type": { type: sample.type } };
  for (const [key, value] of Object.entries(sample)) {
    if (key === "type") continue;
    variants[`${key} empty string`] = { ...sample, [key]: "" };
    variants[`${key} blank with control chars`] = { ...sample, [key]: " \u0007\t " };
    variants[`${key} 300 chars`] = { ...sample, [key]: "x".repeat(300) };
    variants[`${key} a number`] = { ...sample, [key]: 5 };
    variants[`${key} null`] = { ...sample, [key]: null };
    variants[`${key} an object`] = { ...sample, [key]: { nested: true } };
    if (typeof value === "boolean") variants[`${key} flipped`] = { ...sample, [key]: !value };
  }
  if (sample.type === "TRIGGER_GUESS") variants["reveal sentinel"] = { ...sample, triggerGuess: "__REVEAL__" };
  if (sample.type === "REACT") variants["emoji not allowed"] = { ...sample, emoji: "🍕" };
  if (sample.type === "JOIN_ROOM") variants["as spectator"] = { ...sample, asSpectator: true };
  return variants;
}

/** Both sides of every length limit the handler applies to text, for each text field. */
function atLengthLimits(sample: ClientMessage): Record<string, unknown> {
  const variants: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(sample)) {
    if (key === "type" || typeof value !== "string") continue;
    for (const length of [20, 21, 30, 31, 80, 81, 100, 101, 150, 151, 200, 201]) {
      variants[`${key} ${length} chars`] = { ...sample, [key]: "x".repeat(length) };
    }
  }
  return variants;
}

const MODES = ["IMPOSTOR", "MAFIA", "FINGER_POINT", "TRIGGER"];

describe("snapshot matrix: every message type, every scenario", () => {
  const types = Object.keys(samples) as ClientMessage["type"][];

  it("covers all 50 message types", () => {
    expect(types).toHaveLength(50);
  });

  it.each(types)("%s", async (type) => {
    const sample: ClientMessage = samples[type];
    const results: Record<string, string> = {};

    /** Each scenario runs on a fresh module and connection, at a fixed time. */
    const scenario = async (
      name: string,
      setup: { room?: RoomOptions | null; pool?: boolean; reconnect?: boolean; join?: "room" | "error" | null },
      msg: unknown,
      playerId: string | null,
      repeat = 1
    ) => {
      vi.setSystemTime(new Date("2026-12-21T12:00:00Z"));
      h.room = setup.room ? stubRoom(setup.room) : null;
      h.poolEnabled = setup.pool ?? false;
      h.reconnectResult = setup.reconnect ? { room: stubRoom(), player: stubPlayer("r1", "Rex", false) } : null;
      h.joinResult = setup.join === "room" ? stubRoom() : setup.join === "error" ? "Room not found" : null;
      const conn = await connect();
      const runs: unknown[] = [];
      for (let i = 0; i < repeat; i++) {
        let outcome: unknown;
        try {
          outcome = await send(conn, msg, playerId);
        } catch (e) {
          outcome = { threw: String(e), did: [...log] };
        }
        runs.push(outcome);
        vi.advanceTimersByTime(1000);
      }
      // One compact line per scenario keeps the snapshot file reviewable.
      results[name] = JSON.stringify(repeat === 1 ? runs[0] : runs, (_key, value: unknown) =>
        value === undefined ? "<undefined>" : value
      );
    };

    await scenario("no player, no room", {}, sample, null);
    await scenario("no player, room exists", { room: {}, join: "room" }, sample, null);
    await scenario("player, no room", {}, sample, "p1");
    await scenario("player, no room, sent twice", {}, sample, "p1", 2);
    for (const mode of MODES) {
      await scenario(`host, ${mode}, room accepts`, { room: { mode }, join: "room" }, sample, "p1");
      await scenario(`host, ${mode}, room returns error`, { room: { mode, result: "Room says no" }, join: "error" }, sample, "p1");
    }
    await scenario("not host, room accepts", { room: { host: false }, join: "room" }, sample, "p1");
    await scenario("not host, room returns error", { room: { host: false, result: "Room says no" } }, sample, "p1");
    await scenario("player missing from room.players", { room: { present: false } }, sample, "p1");
    await scenario("host, with database, sent three times", { room: {}, pool: true, join: "room" }, sample, "p1", 3);
    await scenario("host, room returns error, with database", { room: { result: "Room says no" }, pool: true }, sample, "p1");
    await scenario("reconnect succeeds", { room: {}, reconnect: true, join: "room" }, sample, "p1");
    await scenario("reconnect succeeds, no player", { room: {}, reconnect: true, join: "room" }, sample, null);
    if (type === "CREATE_ROOM" || type === "JOIN_ROOM") {
      await scenario("sent 22 times from one IP", { room: {}, join: "room" }, sample, null, 22);
    }
    for (const [name, msg] of Object.entries(malformed(sample))) {
      await scenario(`malformed (${name}), host`, { room: {}, join: "room" }, msg, "p1");
      await scenario(`malformed (${name}), room returns error`, { room: { result: "Room says no" }, join: "error" }, msg, "p1");
      await scenario(`malformed (${name}), no room`, {}, msg, "p1");
    }

    for (const [name, msg] of Object.entries(atLengthLimits(sample))) {
      await scenario(`length limit (${name}), host`, { room: {}, join: "room" }, msg, "p1");
    }

    expect(results).toMatchSnapshot();
  });

  it("START_GAME, REACT and RETURN_TO_LOBBY share the KPI session across a game", async () => {
    h.poolEnabled = true;
    h.room = stubRoom({ mode: "MAFIA" });
    const conn = await connect();
    const steps: unknown[] = [];
    for (const msg of [
      samples.REACT,
      samples.RETURN_TO_LOBBY,
      samples.START_GAME,
      samples.REACT,
      samples.MAFIA_ACTION,
      samples.REACT,
      samples.RETURN_TO_LOBBY,
      samples.REACT,
      samples.RETURN_TO_LOBBY,
      samples.START_GAME,
      samples.START_GAME,
      samples.REACT,
    ]) {
      steps.push(JSON.stringify({ msg, ...(await send(conn, msg)) }));
    }
    expect(steps).toMatchSnapshot();
  });
});

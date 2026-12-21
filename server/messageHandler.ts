import type { WebSocket } from "ws";
import { v4 as uuid } from "uuid";
import { Player } from "./Player.js";
import * as RoomManager from "./RoomManager.js";
import type { GameRoom } from "./GameRoom.js";
import { getPool } from "./db.js";
import { AiThrottle, checkIpLimit, sanitizeName, sanitizeText, sanitizeRoomCode } from "./rateLimit.js";
import type { ClientMessage } from "../shared/messages.js";

// Maps room code -> KPI session id for active game sessions
const roomSessionIds = new Map<string, number>();

type MessageOf<T extends ClientMessage["type"]> = Extract<ClientMessage, { type: T }>;

/**
 * Messages that handleMessage answers with a hand-written case, because they
 * do more than "find the player's room and call one thing on it": connection
 * lifecycle (they work without a player, or set the connection's player id),
 * KPI rows in the database, the per-connection AI throttle (checked before the
 * room lookup, and the call is awaited), or a broadcast with silent rejects.
 */
type HandWrittenType =
  | "PING"
  | "RECONNECT"
  | "CREATE_ROOM"
  | "JOIN_ROOM"
  | "LEAVE_ROOM"
  | "START_GAME"
  | "RETURN_TO_LOBBY"
  | "REACT"
  | "TRIGGER_GET_SUGGESTION"
  | "CODENAMES_AI_HINT";

/** Every other message is a room action: one entry in the table below. */
type RoomActionType = Exclude<ClientMessage["type"], HandWrittenType>;

/** The union of room-action messages, written so that `msg.type` indexes the table. */
type RoomActionMessage<T extends RoomActionType = RoomActionType> = { [K in T]: MessageOf<K> }[T];

/**
 * What a room action does with the player's room. It returns an error to send
 * back to the player, or null. It runs synchronously.
 */
type RoomAction<T extends RoomActionType> = (room: GameRoom, playerId: string, msg: MessageOf<T>) => string | null;

function isHost(room: GameRoom, playerId: string): boolean {
  const player = room.players.get(playerId);
  return !!player?.isHost;
}

/**
 * One entry per room-action message. The mapped type makes a missing, extra or
 * misspelled entry a compile error, and gives each entry its own message type.
 */
const roomActions: { [T in RoomActionType]: RoomAction<T> } = {
  UPDATE_SETTINGS: (room, playerId, msg) =>
    isHost(room, playerId) ? room.updateSettings(msg.settings) : "Only host can change settings",

  SUBMIT_DESCRIPTOR: (room, playerId, msg) => {
    const word = sanitizeText(msg.word, 30);
    return word ? room.submitDescriptor(playerId, word) : "Invalid word";
  },

  SPY_GUESS: (room, playerId, msg) => room.spyGuess(playerId, msg.locationGuess),

  CALL_VOTE: (room, playerId) => room.callVote(playerId),

  CAST_VOTE: (room, playerId, msg) =>
    room.settings.mode === "MAFIA"
      ? room.mafiaCastVote(playerId, msg.targetId)
      : room.settings.mode === "FINGER_POINT"
      ? room.fingerPointVote(playerId, msg.targetId)
      : room.castVote(playerId, msg.targetId),

  READY_TO_VOTE: (room, playerId) =>
    room.settings.mode === "MAFIA"
      ? room.mafiaReadyToVote(playerId)
      : room.settings.mode === "FINGER_POINT"
      ? room.fingerPointReady(playerId)
      : room.settings.mode === "TRIGGER"
      ? room.triggerStartGuessing(playerId)
      : room.readyToVoteAction(playerId),

  TOUCHY_VOTE: (room, playerId, msg) => room.touchyVote(playerId, msg.targetId),

  TOUCHY_GUESS: (room, playerId, msg) => room.touchyGuess(playerId, msg.targetId),

  TRIGGER_SUBMIT_ASSIGNMENT: (room, playerId, msg) => {
    const trigger = sanitizeText(msg.trigger, 80);
    const action = sanitizeText(msg.action, 80);
    if (!trigger || !action) return "Invalid trigger or action";
    return room.triggerSubmitAssignment(playerId, trigger, action);
  },

  TRIGGER_GUESS: (room, playerId, msg) =>
    msg.triggerGuess === "__REVEAL__"
      ? room.triggerSkipToReveal(playerId)
      : room.triggerGuess(playerId, msg.targetName, sanitizeText(msg.triggerGuess, 100) ?? msg.triggerGuess),

  FINGER_POINT_PICK: (room, playerId, msg) => room.fingerPointPick(playerId, msg.targetId),

  MAFIA_ACTION: (room, playerId, msg) => room.mafiaAction(playerId, msg.targetId),

  SUBMIT_ANSWER: (room, playerId, msg) => {
    const answer = sanitizeText(msg.answer, 100);
    return answer ? room.submitAnswer(playerId, answer) : "Invalid answer";
  },

  SUBMIT_PICK: (room, playerId, msg) => room.submitPick(playerId, msg.pick),

  NEXT_ROUND: (room, playerId) => (isHost(room, playerId) ? room.nextRound() : "Only host can start next round"),

  KICK_PLAYER: (room, playerId, msg) => room.kickPlayer(playerId, msg.targetId),

  TRANSFER_HOST: (room, playerId, msg) => room.transferHost(playerId, msg.targetId),

  SET_COLOR: (room, playerId, msg) => room.setPlayerColor(playerId, msg.color),

  TOGGLE_PAUSE: (room, playerId) => room.togglePause(playerId),

  BONUS_VOTE: (room, playerId, msg) => room.bonusCastVote(playerId, msg.targetId),

  SCALE_DESCRIBE: (room, playerId, msg) => {
    const desc = sanitizeText(msg.description, 150);
    return desc ? room.scaleDescribe(playerId, desc) : "Invalid description";
  },

  SCALE_ADVANCE: (room, playerId) => room.scaleAdvance(playerId),

  SCALE_ORDER: (room, playerId, msg) => room.scaleOrder(playerId, msg.correct),

  SCALE_VOTE: (room, playerId, msg) => room.scaleVote(playerId, msg.targetId),

  SCALE_NEXT: (room, playerId) => room.scaleNext(playerId),

  FINISH_BONUS: (room, playerId) => (isHost(room, playerId) ? room.finishBonus(playerId) : "Only host can continue"),

  CODENAMES_SET_TEAM: (room, playerId, msg) => room.setCodenamesTeam(playerId, msg.targetId, msg.team),

  CODENAMES_SET_SPYMASTER: (room, playerId, msg) => room.setCodenamesSpymaster(playerId, msg.targetId),

  CODENAMES_CLUE: (room, playerId, msg) => {
    const word = sanitizeText(msg.word, 30);
    return word ? room.codenamesGiveClue(playerId, word, msg.count) : "Invalid clue";
  },

  CODENAMES_GUESS: (room, playerId, msg) => room.codenamesGuess(playerId, msg.index),

  CODENAMES_END_TURN: (room, playerId) => room.codenamesEndTurn(playerId),

  SECRET_HITLER_NOMINATE: (room, playerId, msg) => room.secretHitlerNominate(playerId, msg.targetId),

  SECRET_HITLER_VOTE: (room, playerId, msg) => room.secretHitlerVote(playerId, msg.ja === true),

  SECRET_HITLER_DISCARD: (room, playerId, msg) => room.secretHitlerDiscard(playerId, msg.index),

  SECRET_HITLER_ENACT: (room, playerId, msg) => room.secretHitlerEnact(playerId, msg.index),

  SECRET_HITLER_VETO_REQUEST: (room, playerId) => room.secretHitlerVetoRequest(playerId),

  SECRET_HITLER_VETO_RESPONSE: (room, playerId, msg) => room.secretHitlerVetoResponse(playerId, msg.approve === true),

  SECRET_HITLER_EXECUTIVE: (room, playerId, msg) => room.secretHitlerExecutive(playerId, msg.targetId),

  SECRET_HITLER_READY: (room, playerId) => room.secretHitlerReady(playerId),

  SECRET_HITLER_CHAT: (room, playerId, msg) => {
    const text = sanitizeText(msg.text, 200);
    return text ? room.secretHitlerChat(playerId, text) : "Invalid message";
  },
};

/**
 * The one shared path for room actions: find the player, find their room, run
 * the table entry, and send back the error if it returned one. A connection
 * with no player, or a player in no room, gets no reply at all.
 */
function runRoomAction<T extends RoomActionType>(
  ws: WebSocket,
  currentPlayerId: string | null,
  msg: RoomActionMessage<T>
): void {
  if (!currentPlayerId) return;
  const room = RoomManager.getRoomForPlayer(currentPlayerId);
  if (!room) return;
  const err = roomActions[msg.type](room, currentPlayerId, msg);
  if (err) ws.send(JSON.stringify({ type: "ERROR", message: err }));
}

export async function handleMessage(
  ws: WebSocket,
  msg: ClientMessage,
  currentPlayerId: string | null,
  ip: string,
  aiThrottle: AiThrottle
): Promise<string | null> {
  // msg is whatever JSON.parse returned, and `null` is valid JSON. Reading
  // `.type` of null threw inside this async function and took the process
  // down. (Numbers, strings and arrays have no usable `type` and fall through
  // to "Unknown message type" below.)
  if (msg == null) {
    ws.send(JSON.stringify({ type: "ERROR", message: "Invalid message" }));
    return null;
  }
  switch (msg.type) {
    case "PING": {
      ws.send(JSON.stringify({ type: "PONG" }));
      return null;
    }

    case "RECONNECT": {
      const result = RoomManager.reconnectPlayer(msg.playerId, ws);
      if (result) {
        result.player.send({
          type: "ROOM_JOINED",
          roomCode: result.room.code,
          playerId: msg.playerId,
        });
        result.room.broadcastState();
        return msg.playerId;
      }
      // Player not found — silently fail, client will show home screen
      return null;
    }

    case "CREATE_ROOM": {
      if (!checkIpLimit(ip, 10)) {
        ws.send(JSON.stringify({ type: "ERROR", message: "Too many rooms created — try again later" }));
        return null;
      }
      const name = sanitizeName(msg.playerName);
      if (!name) {
        ws.send(JSON.stringify({ type: "ERROR", message: "Invalid player name" }));
        return null;
      }
      const id = uuid();
      const player = new Player(id, name, ws, true);
      const room = RoomManager.createRoom(player);
      player.send({ type: "ROOM_CREATED", roomCode: room.code, playerId: id });
      room.broadcastState();
      return id;
    }

    case "JOIN_ROOM": {
      // Check for reconnection first (skip if joining as spectator)
      if (currentPlayerId && !msg.asSpectator) {
        const result = RoomManager.reconnectPlayer(currentPlayerId, ws);
        if (result) {
          result.player.send({
            type: "ROOM_JOINED",
            roomCode: result.room.code,
            playerId: currentPlayerId,
          });
          result.room.broadcastState();
          return currentPlayerId;
        }
      }

      if (!checkIpLimit(ip, 20)) {
        ws.send(JSON.stringify({ type: "ERROR", message: "Too many join attempts — try again later" }));
        return null;
      }
      const joinName = sanitizeName(msg.playerName);
      const roomCode = sanitizeRoomCode(msg.roomCode);
      if (!joinName || !roomCode) {
        ws.send(JSON.stringify({ type: "ERROR", message: "Invalid name or room code" }));
        return null;
      }
      const id = uuid();
      const player = new Player(id, joinName, ws, false, msg.asSpectator ?? false);
      const result = RoomManager.joinRoom(roomCode, player);
      if (typeof result === "string") {
        ws.send(JSON.stringify({ type: "ERROR", message: result }));
        return null;
      }
      player.send({ type: "ROOM_JOINED", roomCode: result.code, playerId: id });
      result.broadcastState();
      return id;
    }

    case "START_GAME": {
      if (!currentPlayerId) return null;
      const room = RoomManager.getRoomForPlayer(currentPlayerId);
      if (!room) return null;
      const player = room.players.get(currentPlayerId);
      if (!player?.isHost) {
        ws.send(JSON.stringify({ type: "ERROR", message: "Only host can start" }));
        return null;
      }
      const err = room.startGame();
      if (err) ws.send(JSON.stringify({ type: "ERROR", message: err }));
      else {
        const pool = getPool();
        if (pool) {
          pool.query(
            "INSERT INTO game_sessions (room_id, game_mode, player_count) VALUES ($1, $2, $3) RETURNING id",
            [room.code, room.settings.mode, room.players.size]
          ).then((res) => {
            const sessionId = res.rows[0]?.id;
            if (sessionId) roomSessionIds.set(room.code, sessionId);
          }).catch((e) => console.error("KPI start_game insert failed:", e));
        }
      }
      return null;
    }

    case "TRIGGER_GET_SUGGESTION": {
      if (!currentPlayerId) return null;
      if (!aiThrottle.isAllowed()) {
        ws.send(JSON.stringify({ type: "ERROR", message: `Wait ${aiThrottle.cooldownSeconds()}s before requesting another suggestion` }));
        return null;
      }
      const room = RoomManager.getRoomForPlayer(currentPlayerId);
      if (!room) return null;
      const err = await room.triggerGetSuggestion(currentPlayerId);
      if (err) ws.send(JSON.stringify({ type: "ERROR", message: err }));
      return null;
    }

    case "RETURN_TO_LOBBY": {
      if (!currentPlayerId) return null;
      const room = RoomManager.getRoomForPlayer(currentPlayerId);
      if (!room) return null;
      const player = room.players.get(currentPlayerId);
      if (!player?.isHost) {
        ws.send(JSON.stringify({ type: "ERROR", message: "Only host can return to lobby" }));
        return null;
      }
      const sessionId = roomSessionIds.get(room.code);
      if (sessionId) {
        const pool = getPool();
        if (pool) {
          pool.query(
            "UPDATE game_sessions SET ended_at = NOW(), completed = true, rounds_played = $2 WHERE id = $1",
            [sessionId, room.roundNumber]
          ).catch((e) => console.error("KPI return_to_lobby update failed:", e));
        }
        roomSessionIds.delete(room.code);
      }
      const err = room.returnToLobby();
      if (err) ws.send(JSON.stringify({ type: "ERROR", message: err }));
      return null;
    }

    case "LEAVE_ROOM": {
      if (!currentPlayerId) return null;
      RoomManager.leaveRoom(currentPlayerId);
      return null;
    }

    case "REACT": {
      if (!currentPlayerId) return null;
      const room = RoomManager.getRoomForPlayer(currentPlayerId);
      if (!room) return null;
      const player = room.players.get(currentPlayerId);
      if (!player) return null;
      const ALLOWED_EMOJIS = ["😂", "🤔", "😱", "👀", "🔥", "💀"];
      if (!ALLOWED_EMOJIS.includes(msg.emoji)) return null;
      for (const p of room.players.values()) {
        p.send({ type: "REACTION", emoji: msg.emoji, playerName: player.name, color: player.color });
      }
      const sessionId = roomSessionIds.get(room.code);
      if (sessionId) {
        const pool = getPool();
        if (pool) {
          pool.query(
            "INSERT INTO game_events (session_id, event_type, data) VALUES ($1, 'emoji', $2)",
            [sessionId, JSON.stringify({ emoji: msg.emoji, playerName: player.name })]
          ).catch((e) => console.error("KPI emoji insert failed:", e));
        }
      }
      return null;
    }

    case "CODENAMES_AI_HINT": {
      if (!currentPlayerId) return null;
      if (!aiThrottle.isAllowed()) {
        ws.send(JSON.stringify({ type: "ERROR", message: `Wait ${aiThrottle.cooldownSeconds()}s before requesting another hint` }));
        return null;
      }
      const room = RoomManager.getRoomForPlayer(currentPlayerId);
      if (!room) return null;
      const err = await room.codenamesAiHint(currentPlayerId);
      if (err) ws.send(JSON.stringify({ type: "ERROR", message: err }));
      return null;
    }

    default: {
      // Every hand-written case is above, so the compiler knows msg is a room
      // action here. The wire does not: msg is unvalidated JSON, so only a
      // string that is one of the table's own keys counts (not "constructor",
      // and not ["MAFIA_ACTION"], which would index the table as a string).
      if (typeof msg.type !== "string" || !Object.hasOwn(roomActions, msg.type)) {
        ws.send(JSON.stringify({ type: "ERROR", message: "Unknown message type" }));
        return null;
      }
      runRoomAction(ws, currentPlayerId, msg);
      return null;
    }
  }
}

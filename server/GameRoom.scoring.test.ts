// Session scoring in GameRoom: points per round in the classic modes, points a
// finished mode (Scale, Trigger, …) hands over, the bonus-stars phase, and what
// happens to the scoreboard when players come and go between rounds.
//
// The room and the players are real; the AI, the word pool, speech and the
// database are stubs (see testSupport.ts), Math.random is seeded and the clock
// is fake, so every run deals the same game and nothing leaves the process.
//
// Tests written with `it.fails` pin a known bug: they assert the correct
// behaviour and are expected to fail until the bug is fixed. When a fix lands,
// vitest reports them as unexpectedly passing: turn them into plain `it`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GameRoom } from "./GameRoom.js";
import type { Player } from "./Player.js";
import { flush, makePlayer, seedRandom } from "./testSupport.js";

vi.mock("./AiPlayer.js", async () => (await import("./testSupport.js")).aiPlayerStub());
vi.mock("./anthropic.js", async () => (await import("./testSupport.js")).anthropicStub());
vi.mock("./tts.js", async () => (await import("./testSupport.js")).ttsStub());
vi.mock("./db.js", async () => (await import("./testSupport.js")).dbStub());
vi.mock("./WordPool.js", async () => (await import("./testSupport.js")).wordPoolStub());

/** Hidden round state the tests need to know who to vote for. */
function hidden(room: GameRoom) {
  return room as unknown as {
    impostorIds: string[];
    bonusCategoryIndex: number;
    bonusDone: boolean;
    bonusRevealPhase: boolean;
    timerCallback: (() => void) | null;
    triggerGame: { isGameOver(): boolean } | null;
  };
}

/** A lobby with a host and three more players. */
function lobby(): { room: GameRoom; host: Player; players: Player[] } {
  const room = new GameRoom("TEST");
  const host = makePlayer("Host", { host: true });
  const players = [host, makePlayer("Ann"), makePlayer("Bob"), makePlayer("Cat")];
  for (const p of players) room.addPlayer(p);
  return { room, host, players };
}

function scoresOf(room: GameRoom, players: Player[]): number[] {
  return players.map((p) => room.scores.get(p.id) ?? 0);
}

/** Impostor mode: let the round timer run out, then everyone votes for `target`. */
function voteOut(room: GameRoom, players: Player[], target: (impostor: string) => string): void {
  vi.advanceTimersByTime(room.settings.roundDurationSec * 1000);
  expect(room.phase).toBe("VOTING");
  const impostor = hidden(room).impostorIds[0];
  const t = target(impostor);
  for (const p of players) expect(room.castVote(p.id, t)).toBeNull();
  expect(room.phase).toBe("RESULTS");
}

/** Everyone in the bonus phase votes for `winner` (who votes for someone else). */
function bonusVoteFor(room: GameRoom, players: Player[], winner: Player): void {
  const other = players.find((p) => p !== winner)!;
  for (const p of players) {
    expect(room.bonusCastVote(p.id, p === winner ? other.id : winner.id)).toBeNull();
  }
}

/**
 * Trigger mode with AI assignments, played to its reveal: the guesser makes
 * no correct guess, so every other player gets 1 point and the guesser none.
 */
async function finishedTriggerGame(): Promise<{ room: GameRoom; host: Player; players: Player[]; guesser: Player }> {
  const g = lobby();
  g.room.settings.mode = "TRIGGER";
  expect(g.room.startGame()).toBeNull();
  await flush();
  const guesserId = (g.room as unknown as { triggerGame: { guesserId: string } }).triggerGame.guesserId;
  const guesser = g.players.find((p) => p.id === guesserId)!;
  expect(g.room.triggerStartGuessing(g.host.id)).toBeNull();
  expect(g.room.triggerSkipToReveal(guesser.id)).toBeNull();
  expect(hidden(g.room).triggerGame!.isGameOver()).toBe(true);
  return { ...g, guesser };
}

/**
 * Scale with one scenario, played to its end through the room: the host marks
 * the order correct (+1 each) and Ann gets every vote for best clue (+1).
 * Nothing has been paid into the session yet.
 */
async function finishedScaleGame(): Promise<{ room: GameRoom; host: Player; players: Player[] }> {
  const g = lobby();
  g.room.settings.mode = "SCALE";
  g.room.settings.descriptorRounds = 1;
  expect(g.room.startGame()).toBeNull();
  await flush();
  for (const p of g.players) expect(g.room.scaleDescribe(p.id, `clue from ${p.name}`)).toBeNull();
  expect(g.room.scaleAdvance(g.host.id)).toBeNull();
  expect(g.room.scaleOrder(g.host.id, true)).toBeNull();
  const [h, ann] = g.players;
  for (const p of g.players) expect(g.room.scaleVote(p.id, p === ann ? h.id : ann.id)).toBeNull();
  return g;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  seedRandom(26);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("classic modes: points per round", () => {
  it("a caught impostor gives every other player 1 point, and points add up over rounds", () => {
    const { room, players } = lobby();
    expect(room.startGame()).toBeNull();
    const impostor1 = hidden(room).impostorIds[0];
    voteOut(room, players, (imp) => imp);
    expect(scoresOf(room, players)).toEqual(players.map((p) => (p.id === impostor1 ? 0 : 1)));

    expect(room.nextRound()).toBeNull();
    expect(room.roundNumber).toBe(2);
    const impostor2 = hidden(room).impostorIds[0];
    voteOut(room, players, (imp) => imp);
    expect(scoresOf(room, players)).toEqual(
      players.map((p) => (p.id === impostor1 ? 0 : 1) + (p.id === impostor2 ? 0 : 1))
    );
  });

  it("an impostor who survives the vote gets 2 points; a tie counts as surviving", () => {
    const { room, players } = lobby();
    room.startGame();
    const impostor = hidden(room).impostorIds[0];
    const innocent = players.find((p) => p.id !== impostor)!;
    voteOut(room, players, () => innocent.id);
    expect(room.scores.get(impostor)).toBe(2);
    expect([...room.scores.values()].reduce((a, b) => a + b, 0)).toBe(2);

    room.nextRound();
    vi.advanceTimersByTime(room.settings.roundDurationSec * 1000);
    const imp2 = hidden(room).impostorIds[0];
    // Two votes each on two players: a tie, whoever the impostor is.
    const [a, b, c, d] = players;
    room.castVote(a.id, b.id);
    room.castVote(b.id, a.id);
    room.castVote(c.id, a.id);
    room.castVote(d.id, b.id);
    expect(room.phase).toBe("RESULTS");
    expect((room as unknown as { resultReason: string }).resultReason).toBe("Vote was a tie — impostor(s) win!");
    expect(room.scores.get(imp2)).toBe((imp2 === impostor ? 2 : 0) + 2);
  });

  it("an unanswered vote resolves when the vote timer ends, and nobody votes is a tie", () => {
    const { room, players } = lobby();
    room.startGame();
    const impostor = hidden(room).impostorIds[0];
    vi.advanceTimersByTime(room.settings.roundDurationSec * 1000);
    vi.advanceTimersByTime(room.settings.voteDurationSec * 1000);
    expect(room.phase).toBe("RESULTS");
    expect(scoresOf(room, players)).toEqual(players.map((p) => (p.id === impostor ? 2 : 0)));
  });

  it("NEXT_ROUND is refused outside the results screen, so one result is scored once", () => {
    const { room, players } = lobby();
    expect(room.nextRound()).toBe("Not in results phase");
    room.startGame();
    expect(room.nextRound()).toBe("Not in results phase");
    voteOut(room, players, (imp) => imp);
    const after = scoresOf(room, players);
    expect(room.nextRound()).toBeNull();
    expect(room.nextRound()).toBe("Not in results phase");
    expect(scoresOf(room, players)).toEqual(after);
  });

  it("START_GAME needs four players outside Secret Hitler, and is refused once a game runs", () => {
    const room = new GameRoom("MINI");
    const three = [makePlayer("A", { host: true }), makePlayer("B"), makePlayer("C")];
    for (const p of three) room.addPlayer(p);
    expect(room.startGame()).toBe("Need at least 4 players");
    room.addPlayer(makePlayer("Spectator", { spectator: true }));
    expect(room.startGame()).toBe("Need at least 4 players");
    room.addPlayer(makePlayer("D"));
    expect(room.startGame()).toBeNull();
    expect(room.startGame()).toBe("Game already in progress");
  });
});

describe("players coming and going between rounds", () => {
  it("a player who joins starts at 0; a spectator never gets a score", () => {
    const { room, players } = lobby();
    room.startGame();
    voteOut(room, players, (imp) => imp);
    room.returnToLobby();
    room.finishBonus(players[0].id);
    const late = makePlayer("Late");
    const watcher = makePlayer("Watcher", { spectator: true });
    room.addPlayer(late);
    room.addPlayer(watcher);
    expect(room.scores.get(late.id)).toBe(0);
    expect(room.scores.has(watcher.id)).toBe(false);
  });

  // Current behaviour, pinned. Whether leaving between rounds (or being
  // kicked) should count as a dropout is an open question for Nathan; this
  // only records that the leaver's points leave the scoreboard with them.
  it("a player who leaves or is kicked on the results screen loses their session points", () => {
    const { room, host, players } = lobby();
    room.startGame();
    voteOut(room, players, (imp) => imp);
    const [, ann, bob] = players;
    room.removePlayer(ann.id);
    expect(room.kickPlayer(host.id, bob.id)).toBeNull();
    expect(room.scores.has(ann.id)).toBe(false);
    expect(room.scores.has(bob.id)).toBe(false);
    expect(room.nextRound()).toBeNull();
    expect(hidden(room).impostorIds.every((id) => id !== ann.id && id !== bob.id)).toBe(true);
  });

  // Current behaviour, pinned: a mode that keeps its own scoreboard still
  // pays a player who left before it ended, and the room's session scores
  // then carry an id with no player behind it (the lobby scoreboard only
  // lists players in the room, so it is not shown).
  it("a finished mode still pays a player who has left the room", async () => {
    const { room, players, guesser } = await finishedTriggerGame();
    const leaver = players.find((p) => p !== guesser && !p.isHost)!;
    room.removePlayer(leaver.id);
    expect(room.returnToLobby()).toBeNull();
    expect(room.scores.get(leaver.id)).toBe(1);
    expect(room.players.has(leaver.id)).toBe(false);
  });
});

describe("bonus stars", () => {
  it("RETURN_TO_LOBBY after a scored round opens bonus voting; each category winner gets a star and a point", () => {
    const { room, host, players } = lobby();
    room.startGame();
    voteOut(room, players, (imp) => imp);
    const before = scoresOf(room, players);

    expect(room.returnToLobby()).toBeNull();
    expect(room.phase).toBe("BONUS");

    const [, ann, bob] = players;
    bonusVoteFor(room, players, ann);
    expect(hidden(room).bonusRevealPhase).toBe(true);
    expect(room.bonusCastVote(bob.id, ann.id)).toBe("Voting is closed");
    vi.advanceTimersByTime(3500);
    expect(hidden(room).bonusCategoryIndex).toBe(1);

    bonusVoteFor(room, players, ann);
    vi.advanceTimersByTime(3500);
    // Third category: nobody votes, the 25 s timer reveals no winner.
    vi.advanceTimersByTime(25_000);
    vi.advanceTimersByTime(3500);
    expect(hidden(room).bonusDone).toBe(true);

    const expected = [...before];
    expected[1] += 2;
    expect(scoresOf(room, players)).toEqual(expected);

    expect(room.finishBonus(ann.id)).toBe("Only host can continue");
    expect(room.finishBonus(host.id)).toBeNull();
    expect(room.phase).toBe("LOBBY");
    expect(scoresOf(room, players)).toEqual([0, 0, 0, 0]);
  });

  it("a bonus vote for yourself, a spectator, or twice is refused; a tie gives no star", () => {
    const { room, players } = lobby();
    const watcher = makePlayer("Watcher", { spectator: true });
    room.addPlayer(watcher);
    room.startGame();
    voteOut(room, players, (imp) => imp);
    room.returnToLobby();
    const [h, ann, bob, cat] = players;
    const before = scoresOf(room, players);
    expect(room.bonusCastVote(ann.id, ann.id)).toBe("Cannot vote for yourself");
    expect(room.bonusCastVote(ann.id, watcher.id)).toBe("Invalid target");
    expect(room.bonusCastVote(ann.id, bob.id)).toBeNull();
    expect(room.bonusCastVote(ann.id, cat.id)).toBe("Already voted");
    room.bonusCastVote(bob.id, ann.id);
    room.bonusCastVote(cat.id, ann.id);
    room.bonusCastVote(h.id, bob.id);
    expect(hidden(room).bonusRevealPhase).toBe(true);
    expect(scoresOf(room, players)).toEqual(before);
  });

  it("with bonus stars off, or nobody scored, RETURN_TO_LOBBY goes straight to the lobby and keeps the scores", () => {
    const { room, players } = lobby();
    room.settings.bonusStarsEnabled = false;
    room.startGame();
    voteOut(room, players, (imp) => imp);
    const scored = scoresOf(room, players);
    expect(room.returnToLobby()).toBeNull();
    expect(room.phase).toBe("LOBBY");
    expect(scoresOf(room, players)).toEqual(scored);

    const fresh = lobby();
    fresh.room.phase = "RESULTS";
    expect(fresh.room.returnToLobby()).toBeNull();
    expect(fresh.room.phase).toBe("LOBBY");
  });

  it("RETURN_TO_LOBBY is refused mid-round", () => {
    const { room } = lobby();
    room.startGame();
    expect(room.returnToLobby()).toBe("Cannot return to lobby now");
    expect(room.phase).toBe("PLAYING");
  });
});

describe("modes that keep their own score: points reach the session once", () => {
  it("a finished Trigger game's awards are added on RETURN_TO_LOBBY", async () => {
    const { room, players, guesser } = await finishedTriggerGame();
    expect(room.returnToLobby()).toBeNull();
    expect(room.phase).toBe("BONUS");
    expect(scoresOf(room, players)).toEqual(players.map((p) => (p === guesser ? 0 : 1)));
  });

  it("a finished Trigger game's awards are added once on NEXT_ROUND, and the next game starts", async () => {
    const { room, players, guesser } = await finishedTriggerGame();
    expect(room.nextRound()).toBeNull();
    expect(hidden(room).triggerGame!.isGameOver()).toBe(false);
    expect(scoresOf(room, players)).toEqual(players.map((p) => (p === guesser ? 0 : 1)));
  });

  // impostor-21: scaleNext awards the finished game, then calls returnToLobby,
  // which awards it again. Reproduced here with real Scale actions.
  it("a finished Scale game holds 1 point each for the right order and 1 for the best clue", async () => {
    const { room, players } = await finishedScaleGame();
    const scale = (room as unknown as { scaleGame: { isGameOver(): boolean; getFinalScoreAwards(): Record<string, number> } })
      .scaleGame;
    expect(scale.isGameOver()).toBe(true);
    expect(players.map((p) => scale.getFinalScoreAwards()[p.id])).toEqual([1, 2, 1, 1]);
    expect(scoresOf(room, players)).toEqual([0, 0, 0, 0]);
  });

  it.fails("impostor-21: finishing a Scale game adds each player's award once, not twice", async () => {
    const { room, host, players } = await finishedScaleGame();
    expect(room.scaleNext(host.id)).toBeNull();
    expect(room.phase).toBe("BONUS");
    expect(scoresOf(room, players)).toEqual([1, 2, 1, 1]);
  });

  // impostor-21: in the bonus phase the finished sub-game is still there and
  // still "over", so a second RETURN_TO_LOBBY (a double tap, or a second
  // client) pays it again and restarts bonus voting from the first category.
  it.fails("impostor-21: a second RETURN_TO_LOBBY during bonus stars changes nothing", async () => {
    const { room, players } = await finishedTriggerGame();
    room.returnToLobby();
    const [, ann] = players;
    bonusVoteFor(room, players, ann);
    vi.advanceTimersByTime(3500);
    expect(hidden(room).bonusCategoryIndex).toBe(1);
    const before = scoresOf(room, players);

    room.returnToLobby();
    expect(scoresOf(room, players)).toEqual(before);
    expect(hidden(room).bonusCategoryIndex).toBe(1);
  });

  // impostor-21: after the host finishes bonus stars the scores are reset to
  // 0, but RETURN_TO_LOBBY is accepted in the lobby and pays the old game again.
  it.fails("impostor-21: RETURN_TO_LOBBY in the lobby does not pay the last game into the new session", async () => {
    const { room, host, players } = await finishedTriggerGame();
    room.returnToLobby();
    room.finishBonus(host.id);
    expect(scoresOf(room, players)).toEqual([0, 0, 0, 0]);
    room.returnToLobby();
    expect(scoresOf(room, players)).toEqual([0, 0, 0, 0]);
    expect(room.phase).toBe("LOBBY");
  });

  // impostor-21: NEXT_ROUND is accepted during bonus stars while the old game
  // is "over": it pays the game a second time and starts a new one mid-bonus.
  it.fails("impostor-21: NEXT_ROUND during bonus stars is refused", async () => {
    const { room, players } = await finishedTriggerGame();
    room.returnToLobby();
    const before = scoresOf(room, players);
    expect(room.nextRound()).not.toBeNull();
    expect(scoresOf(room, players)).toEqual(before);
    expect(room.phase).toBe("BONUS");
  });
});

describe("impostor-22: the bonus reveal's 3.5 s continuation is not cancelled", () => {
  /** In bonus stars, with every vote cast for the first category: the reveal is showing. */
  function revealing() {
    const g = lobby();
    g.room.startGame();
    voteOut(g.room, g.players, (imp) => imp);
    g.room.returnToLobby();
    bonusVoteFor(g.room, g.players, g.players[1]);
    expect(hidden(g.room).bonusRevealPhase).toBe(true);
    return g;
  }

  it("without interruption, the continuation moves to the next category and arms its 25 s timer", () => {
    const { room } = revealing();
    vi.advanceTimersByTime(3500);
    expect(hidden(room).bonusRevealPhase).toBe(false);
    expect(hidden(room).bonusCategoryIndex).toBe(1);
    expect(hidden(room).timerCallback).not.toBeNull();
  });

  it.fails("finishing bonus during the reveal leaves no timer and no broadcast behind in the lobby", () => {
    const { room, host } = revealing();
    expect(room.finishBonus(host.id)).toBeNull();
    const broadcast = vi.spyOn(room, "broadcastState");
    vi.advanceTimersByTime(60_000);
    expect(room.phase).toBe("LOBBY");
    expect(hidden(room).timerCallback).toBeNull();
    expect(broadcast).not.toHaveBeenCalled();
  });

  it.fails("a round started right after finishing bonus keeps its own round timer", () => {
    const { room, host, players } = revealing();
    room.finishBonus(host.id);
    expect(room.startGame()).toBeNull();
    // The stale continuation fires 3.5 s in and replaces the round timer with
    // a 25 s bonus timer; the round should still end on its own timer.
    vi.advanceTimersByTime(room.settings.roundDurationSec * 1000);
    expect(room.phase).toBe("VOTING");
    expect(players).toHaveLength(4);
  });
});

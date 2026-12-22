// TriggerGame: one guesser; every other player secretly gets a trigger and an
// action, written by the AI (stubbed) or by another player in a circle. The
// guesser has three guesses. Math.random is seeded and the clock is fake.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as AiPlayer from "./AiPlayer.js";
import { GameRoom } from "./GameRoom.js";
import type { Player } from "./Player.js";
import { TriggerGame } from "./TriggerGame.js";
import { flush, makePlayer, seedRandom } from "./testSupport.js";

vi.mock("./AiPlayer.js", async () => (await import("./testSupport.js")).aiPlayerStub());
vi.mock("./anthropic.js", async () => (await import("./testSupport.js")).anthropicStub());
vi.mock("./tts.js", async () => (await import("./testSupport.js")).ttsStub());
vi.mock("./db.js", async () => (await import("./testSupport.js")).dbStub());
vi.mock("./WordPool.js", async () => (await import("./testSupport.js")).wordPoolStub());

async function setup(mode: "AI" | "PLAYERS", timer = true) {
  const players = ["Ann", "Bob", "Cat", "Dan"].map((n) => makePlayer(n));
  const game = new TriggerGame(new Map(players.map((p) => [p.id, p])), vi.fn(), mode, timer);
  await flush();
  const guesser = players.find((p) => game.getStateForPlayer(p.id).isGuesser)!;
  const others = players.filter((p) => p !== guesser);
  const state = (p: Player = guesser) => game.getStateForPlayer(p.id);
  return { game, players, guesser, others, state };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  seedRandom(13);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("assigning", () => {
  it("AI mode: every non-guesser gets a trigger at once and play starts", async () => {
    const { others, guesser, state } = await setup("AI");
    expect(state().subPhase).toBe("PLAYING");
    for (const p of others) expect(state(p).myAssignment?.targetName).toBe(p.name);
    expect(state(guesser).myAssignment).toBeNull();
  });

  it("AI mode falls back to fixed triggers when the AI call fails", async () => {
    vi.mocked(AiPlayer.generateTriggerAssignments).mockRejectedValueOnce(new Error("down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { others, state } = await setup("AI");
    expect(state().subPhase).toBe("PLAYING");
    expect(others.map((p) => state(p).myAssignment?.trigger)).toEqual([
      "laughs",
      "checks their phone",
      "says 'like'",
    ]);
  });

  it("player mode: each non-guesser writes for the next one in a circle; the guesser cannot", async () => {
    const { game, guesser, others, state } = await setup("PLAYERS");
    expect(state().subPhase).toBe("ASSIGNING");
    const targets = others.map((p) => state(p).assignTarget);
    expect(new Set(targets)).toEqual(new Set(others.map((p) => p.name)));
    for (const p of others) expect(state(p).assignTarget).not.toBe(p.name);

    expect(game.submitAssignment(guesser.id, "x", "y")).toBe("Guesser cannot assign");
    others.forEach((p, i) => {
      expect(game.submitAssignment(p.id, ` sneezes ${i} `, "clap")).toBeNull();
      if (i === 0) expect(game.submitAssignment(p.id, "again", "again")).toBe("Already submitted");
    });
    expect(state().subPhase).toBe("PLAYING");
    for (const p of others) expect(state(p).myAssignment?.trigger).toMatch(/^sneezes \d$/);
  });
});

describe("a full game", () => {
  it("one right guess out of three: 1 point to the guesser, 1 to each player whose trigger was not found", async () => {
    const { game, guesser, others, state } = await setup("AI");
    const [found, missed] = others;
    const foundTrigger = state(found).myAssignment!.trigger;
    expect(game.submitGuess(guesser.id, found.name, "x")).toBe("Not in guessing phase");
    expect(game.startGuessing()).toBeNull();
    expect(game.submitGuess(found.id, found.name, foundTrigger)).toBe("Only guesser can guess");

    expect(game.submitGuess(guesser.id, found.name, foundTrigger.toUpperCase())).toBeNull();
    expect(game.submitGuess(guesser.id, missed.name, "something else entirely")).toBeNull();
    expect(state().guessesRemaining).toBe(1);
    expect(game.submitGuess(guesser.id, "Nobody", "x")).toBeNull();

    expect(game.isGameOver()).toBe(true);
    expect(state().allAssignments).toHaveLength(3);
    expect(state().guesserScore).toBe(1);
    expect(game.getFinalScoreAwards()).toEqual({
      [guesser.id]: 1,
      ...Object.fromEntries(others.filter((p) => p !== found).map((p) => [p.id, 1])),
    });
  });

  it("a guess matches on any shared word longer than two letters, ignoring filler words", async () => {
    const { game, guesser, others, state } = await setup("PLAYERS");
    for (const p of others) game.submitAssignment(p.id, "touches their face", "clap");
    game.startGuessing();
    game.submitGuess(guesser.id, others[0].name, "the face");
    game.submitGuess(guesser.id, others[1].name, "when they");
    expect(state().guessHistory.map((g) => g.correct)).toEqual([true, false]);
  });

  // Current behaviour, pinned: guessing the same player right twice pays the
  // guesser twice.
  it("the same right guess twice counts twice for the guesser", async () => {
    const { game, guesser, others, state } = await setup("AI");
    const t = state(others[0]).myAssignment!.trigger;
    game.startGuessing();
    game.submitGuess(guesser.id, others[0].name, t);
    game.submitGuess(guesser.id, others[0].name, t);
    game.skipToReveal(guesser.id);
    expect(game.getFinalScoreAwards()[guesser.id]).toBe(2);
  });
});

describe("timers and players who leave", () => {
  it("with the timer on, play moves to guessing after 5 minutes; with it off, it waits", async () => {
    const on = await setup("AI", true);
    vi.advanceTimersByTime(300_000);
    expect(on.state().subPhase).toBe("GUESSING");
    const off = await setup("AI", false);
    vi.advanceTimersByTime(3_600_000);
    expect(off.state().subPhase).toBe("PLAYING");
    expect(off.state().guessesRemaining).toBe(3);
  });

  it("in a room, needs four players; a non-guesser who leaves still keeps their trigger", async () => {
    const room = new GameRoom("TRIG");
    const players = [makePlayer("Host", { host: true }), makePlayer("Ann"), makePlayer("Bob")];
    for (const p of players) room.addPlayer(p);
    room.settings.mode = "TRIGGER";
    expect(room.startGame()).toBe("Need at least 4 players");
    players.push(makePlayer("Cat"));
    room.addPlayer(players[3]);
    expect(room.startGame()).toBeNull();
    await flush();
    const game = (room as unknown as { triggerGame: TriggerGame }).triggerGame;
    const guesser = players.find((p) => game.getStateForPlayer(p.id).isGuesser)!;
    const leaver = players.find((p) => p !== guesser)!;
    room.removePlayer(leaver.id);
    expect(room.triggerStartGuessing(guesser.id)).toBeNull();
    expect(room.triggerSkipToReveal(guesser.id)).toBeNull();
    expect(game.getStateForPlayer(guesser.id).allAssignments!.map((a) => a.targetName)).toContain(leaver.name);
    expect(room.isGameInProgress()).toBe(false);
  });
});

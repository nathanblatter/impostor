// TouchySubjectsGame: each question, everyone votes for a player, then guesses
// who got the most votes; a right guess is a point. The question comes from a
// stubbed AI, Math.random is seeded and the clock is fake.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as AiPlayer from "./AiPlayer.js";
import { GameRoom } from "./GameRoom.js";
import { TouchySubjectsGame } from "./TouchySubjectsGame.js";
import { flush, makePlayer, seedRandom } from "./testSupport.js";

vi.mock("./AiPlayer.js", async () => (await import("./testSupport.js")).aiPlayerStub());
vi.mock("./anthropic.js", async () => (await import("./testSupport.js")).anthropicStub());
vi.mock("./tts.js", async () => (await import("./testSupport.js")).ttsStub());
vi.mock("./db.js", async () => (await import("./testSupport.js")).dbStub());
vi.mock("./WordPool.js", async () => (await import("./testSupport.js")).wordPoolStub());

async function setup(rounds: number) {
  const players = ["Ann", "Bob", "Cat", "Dan"].map((n) => makePlayer(n));
  const game = new TouchySubjectsGame(new Map(players.map((p) => [p.id, p])), vi.fn(), rounds);
  await flush();
  return { game, players, state: (i = 0) => game.getStateForPlayer(players[i].id) };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  seedRandom(5);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("rounds", () => {
  it("fewer than 3 rounds asked for means 6", async () => {
    expect((await setup(2)).state().totalRounds).toBe(6);
    expect((await setup(3)).state().totalRounds).toBe(3);
  });
});

describe("a full game", () => {
  it("three questions; right guesses score, a tie accepts either player; then over", async () => {
    const { game, players, state } = await setup(3);
    const [a, b, c, d] = players;
    expect(state().question).toBe("Who would win a staring contest?");

    // Q1: Bob gets 3 votes. Ann and Cat guess Bob, Bob and Dan guess wrong.
    for (const p of [a, c, d]) expect(game.submitVote(p.id, b.id)).toBeNull();
    expect(game.submitVote(a.id, c.id)).toBe("Already voted");
    expect(game.submitGuess(a.id, b.id)).toBe("Not in guessing phase");
    game.submitVote(b.id, a.id);
    expect(state().subPhase).toBe("GUESSING");
    game.submitGuess(a.id, b.id);
    game.submitGuess(b.id, a.id);
    game.submitGuess(c.id, b.id);
    game.submitGuess(d.id, d.id);
    expect(state().subPhase).toBe("REVEAL");
    expect(state().majorityPlayerName).toBe("Bob");
    expect(state(0).myGuessCorrect).toBe(true);
    expect(state(1).myGuessCorrect).toBe(false);

    // Q2: Ann and Cat tie with 2 each; guessing either is right.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(state().questionRound).toBe(2);
    game.submitVote(a.id, c.id);
    game.submitVote(b.id, c.id);
    game.submitVote(c.id, a.id);
    game.submitVote(d.id, a.id);
    game.submitGuess(a.id, a.id);
    game.submitGuess(b.id, c.id);
    game.submitGuess(c.id, d.id);
    game.submitGuess(d.id, b.id);
    expect(state().majorityPlayerName).toBe("Ann / Cat");

    // Q3: everyone votes Dan and guesses Dan.
    await vi.advanceTimersByTimeAsync(10_000);
    for (const p of players) game.submitVote(p.id, d.id);
    for (const p of players) game.submitGuess(p.id, d.id);
    expect(game.isGameOver()).toBe(false);
    vi.advanceTimersByTime(10_000);

    expect(game.isGameOver()).toBe(true);
    expect(state().history.map((h) => h.majorityName)).toEqual(["Bob", "Ann / Cat", "Dan"]);
    const awards = game.getFinalScoreAwards();
    expect(players.map((p) => awards[p.id])).toEqual([3, 2, 2, 1]);
  });

  it("falls back to a fixed question when the AI call fails", async () => {
    vi.mocked(AiPlayer.generateTouchyQuestion).mockRejectedValueOnce(new Error("down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { state } = await setup(3);
    expect(state().question).toBe("Who is the most likely to start drama?");
  });
});

describe("a player who stops playing", () => {
  it("gets a random vote after 30 s and a random guess after 20 s", async () => {
    const { game, players, state } = await setup(3);
    const [a, b, c, gone] = players;
    for (const p of [a, b, c]) game.submitVote(p.id, gone.id);
    vi.advanceTimersByTime(30_000);
    expect(state().subPhase).toBe("GUESSING");
    for (const p of [a, b, c]) game.submitGuess(p.id, gone.id);
    vi.advanceTimersByTime(20_000);
    expect(state().subPhase).toBe("REVEAL");
    expect(state().majorityPlayerId).toBe(gone.id);
  });

  it("in a room, a player who leaves is still counted, so the round waits for the timers", async () => {
    const room = new GameRoom("TOUC");
    const players = [makePlayer("Host", { host: true }), makePlayer("Ann"), makePlayer("Bob"), makePlayer("Cat")];
    for (const p of players) room.addPlayer(p);
    room.settings.mode = "TOUCHY_SUBJECTS";
    room.settings.descriptorRounds = 3;
    room.startGame();
    await flush();
    room.removePlayer(players[3].id);
    for (const p of players.slice(0, 3)) expect(room.touchyVote(p.id, players[0].id)).toBeNull();
    const game = (room as unknown as { touchyGame: TouchySubjectsGame }).touchyGame;
    expect(game.getStateForPlayer(players[0].id).subPhase).toBe("VOTING");
    vi.advanceTimersByTime(30_000);
    expect(game.getStateForPlayer(players[0].id).subPhase).toBe("GUESSING");
  });
});

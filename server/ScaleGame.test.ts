// ScaleGame: secret numbers, describe → discuss → reveal → done, its own
// scoreboard over several scenarios, and the timers that keep a round moving
// when someone stops playing. How the room pays these points into the
// session (and impostor-21) is in GameRoom.scoring.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as AiPlayer from "./AiPlayer.js";
import { GameRoom } from "./GameRoom.js";
import { ScaleGame } from "./ScaleGame.js";
import { flush, makePlayer, seedRandom } from "./testSupport.js";

vi.mock("./AiPlayer.js", async () => (await import("./testSupport.js")).aiPlayerStub());
vi.mock("./anthropic.js", async () => (await import("./testSupport.js")).anthropicStub());
vi.mock("./tts.js", async () => (await import("./testSupport.js")).ttsStub());
vi.mock("./db.js", async () => (await import("./testSupport.js")).dbStub());
vi.mock("./WordPool.js", async () => (await import("./testSupport.js")).wordPoolStub());

async function setup(rounds = 2, names = ["Ann", "Bob", "Cat", "Dan"]) {
  const players = names.map((n) => makePlayer(n));
  const broadcast = vi.fn();
  const game = new ScaleGame(new Map(players.map((p) => [p.id, p])), broadcast, rounds);
  await flush();
  return { game, players, broadcast, state: (i = 0) => game.getStateForPlayer(players[i].id) };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  seedRandom(3);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("numbers", () => {
  it("each player gets a different number in 1–100, one from each equal slice", async () => {
    for (const n of [4, 7, 10]) {
      const { game, players } = await setup(1, Array.from({ length: n }, (_, i) => `P${i}`));
      const numbers = players.map((p) => game.getStateForPlayer(p.id).myNumber).sort((a, b) => a - b);
      numbers.forEach((num, i) => {
        expect(num).toBeGreaterThanOrEqual(Math.round((i * 100) / n) + 1);
        expect(num).toBeLessThanOrEqual(Math.round(((i + 1) * 100) / n));
      });
      game.destroy();
    }
  });

  it("numbers stay hidden until the reveal, then are shown in order", async () => {
    const { game, players, state } = await setup(1);
    for (const p of players) game.submitDescription(p.id, "x");
    expect(state().descriptions!.every((d) => d.number === undefined)).toBe(true);
    game.advance();
    const shown = state().descriptions!.map((d) => d.number!);
    expect(shown).toEqual([...shown].sort((a, b) => a - b));
  });
});

describe("a full game", () => {
  it("two scenarios: right order +1 each, best clue +1, wrong order nothing; then over", async () => {
    const { game, players, state } = await setup(2);
    const [a, b, c, d] = players;
    expect(state().scenario).toBe("Planning a surprise party");

    expect(game.advance()).toBe("Not in discussion phase");
    for (const p of players) expect(game.submitDescription(p.id, ` a clue that is long ${"x".repeat(200)}`)).toBeNull();
    expect(state().descriptions![0].description).toHaveLength(150);
    expect(state().subPhase).toBe("DISCUSSING");
    expect(game.advance()).toBeNull();
    expect(game.setOrderResult(true)).toBeNull();
    expect(game.setOrderResult(false)).toBe("Order already decided");
    expect(game.castVote(a.id, a.id)).toBe("Can't vote for yourself");
    for (const p of [a, c, d]) game.castVote(p.id, b.id);
    expect(state().subPhase).toBe("REVEAL");
    game.castVote(b.id, a.id);
    expect(state().subPhase).toBe("DONE");
    expect(state().bestDescriptorId).toBe(b.id);
    expect(game.isGameOver()).toBe(false);

    expect(game.nextScenario()).toBeNull();
    await flush();
    expect(state().scenarioRound).toBe(2);
    expect(AiPlayer.generateScaleScenario).toHaveBeenCalledTimes(2);
    for (const p of players) game.submitDescription(p.id, "x");
    game.advance();
    game.setOrderResult(false);
    for (const p of [a, b, d]) game.castVote(p.id, c.id);
    game.castVote(c.id, d.id);

    expect(game.isGameOver()).toBe(true);
    expect(game.nextScenario()).toBe("Game over — return to lobby");
    const awards = game.getFinalScoreAwards();
    expect(players.map((p) => awards[p.id])).toEqual([1, 2, 2, 1]);
  });

  it("the scenario falls back to a fixed list when the AI call fails", async () => {
    vi.mocked(AiPlayer.generateScaleScenario).mockRejectedValueOnce(new Error("down"));
    const { state } = await setup(1);
    expect(state().scenario).not.toBe("Loading scenario...");
    expect(state().scenario).not.toBe("Planning a surprise party");
  });
});

describe("a player who stops playing", () => {
  it("missing clues become '...' after 75 s, and missing votes stop blocking after 25 s", async () => {
    const { game, players, state } = await setup(1);
    const [a, b, c, gone] = players;
    for (const p of [a, b, c]) game.submitDescription(p.id, "clue");
    expect(state().subPhase).toBe("DESCRIBING");
    vi.advanceTimersByTime(75_000);
    expect(state().subPhase).toBe("DISCUSSING");
    expect(state().descriptions!.find((x) => x.playerId === gone.id)!.description).toBe("...");

    game.advance();
    game.setOrderResult(true);
    for (const p of [a, b, c]) game.castVote(p.id, p === a ? b.id : a.id);
    expect(state().subPhase).toBe("REVEAL");
    vi.advanceTimersByTime(25_000);
    expect(state().subPhase).toBe("DONE");
    // Best clue: Ann has two votes to Bob's one.
    expect(state().bestDescriptorId).toBe(a.id);
  });

  it("in a room, a player who leaves mid-round is still waited for, until the timers run out", async () => {
    const room = new GameRoom("SCAL");
    const host = makePlayer("Host", { host: true });
    const players = [host, makePlayer("Ann"), makePlayer("Bob"), makePlayer("Cat")];
    for (const p of players) room.addPlayer(p);
    room.settings.mode = "SCALE";
    room.settings.descriptorRounds = 1;
    room.startGame();
    await flush();
    room.removePlayer(players[3].id);
    for (const p of players.slice(0, 3)) room.scaleDescribe(p.id, "clue");
    expect(room.isGameInProgress()).toBe(true);
    vi.advanceTimersByTime(75_000);
    expect(room.scaleAdvance(players[1].id)).toBe("Only host can advance");
    expect(room.scaleAdvance(host.id)).toBeNull();
    expect(room.scaleOrder(host.id, true)).toBeNull();
    vi.advanceTimersByTime(25_000);
    expect(room.isGameInProgress()).toBe(false);
  });
});

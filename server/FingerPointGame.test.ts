// FingerPointGame: one faker gets a different prompt; every second prompt
// round ends in a vote; voting out the faker wins for the town, surviving six
// rounds wins for the faker. Prompts come from a stubbed AI, Math.random is
// seeded and the clock is fake.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as AiPlayer from "./AiPlayer.js";
import { FingerPointGame } from "./FingerPointGame.js";
import { GameRoom } from "./GameRoom.js";
import type { Player } from "./Player.js";
import { flush, makePlayer, seedRandom } from "./testSupport.js";

vi.mock("./AiPlayer.js", async () => (await import("./testSupport.js")).aiPlayerStub());
vi.mock("./anthropic.js", async () => (await import("./testSupport.js")).anthropicStub());
vi.mock("./tts.js", async () => (await import("./testSupport.js")).ttsStub());
vi.mock("./db.js", async () => (await import("./testSupport.js")).dbStub());
vi.mock("./WordPool.js", async () => (await import("./testSupport.js")).wordPoolStub());

async function setup(names = ["Ann", "Bob", "Cat", "Dan"]) {
  const players = names.map((n) => makePlayer(n));
  const game = new FingerPointGame(new Map(players.map((p) => [p.id, p])), vi.fn());
  await flush();
  const faker = players.find((p) => game.getStateForPlayer(p.id).isFaker)!;
  const state = (p: Player = players[0]) => game.getStateForPlayer(p.id);
  const active = () => players.filter((p) => !state().eliminated.includes(p.id));
  return { game, players, faker, state, active };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** Every active player points at the next active player. */
function allPick({ game, active }: Setup) {
  const live = active();
  live.forEach((p, i) => expect(game.submitPick(p.id, live[(i + 1) % live.length].id)).toBeNull());
}

function allReady({ game, active }: Setup) {
  for (const p of active()) expect(game.readyAction(p.id)).toBeNull();
}

/** Two prompt rounds, ending in the vote. */
async function toVote(g: Setup) {
  allPick(g);
  allReady(g);
  await flush();
  allPick(g);
  allReady(g);
  expect(g.state().subPhase).toBe("VOTING");
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  seedRandom(11);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("prompts", () => {
  it("exactly one faker, who sees the other prompt", async () => {
    const { players, faker, state } = await setup();
    expect(players.filter((p) => state(p).isFaker)).toEqual([faker]);
    expect(state(faker).prompt).toBe("Point at the worst driver");
    expect(state(players.find((p) => p !== faker)).prompt).toBe("Point at the best cook");
  });

  it("falls back to a fixed pair when the AI call fails", async () => {
    vi.mocked(AiPlayer.generateFingerPointPrompts).mockRejectedValueOnce(new Error("down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { players, faker, state } = await setup();
    expect(state(players.find((p) => p !== faker)).prompt).toMatch(/horror movie/);
  });
});

describe("a full game", () => {
  it("town wins by voting out the faker in the first vote", async () => {
    const g = await setup();
    const { game, players, faker } = g;
    expect(game.submitPick(players[0].id, players[0].id)).toBe("Can't point at yourself");
    allPick(g);
    expect(g.state().subPhase).toBe("DISCUSSION");
    expect(g.state().picks).toHaveLength(4);
    allReady(g);
    await flush();
    expect(g.state().promptRound).toBe(2);
    await toVoteFromRound2(g);
    for (const p of players) expect(game.castVote(p.id, faker.id)).toBeNull();
    expect(game.isGameOver()).toBe(true);
    expect(g.state().winner).toBe("TOWN");
    expect(g.state().history).toHaveLength(2);
    const awards = game.getFinalScoreAwards();
    expect(players.map((p) => awards[p.id] ?? 0)).toEqual(players.map((p) => (p === faker ? 0 : 1)));
  });

  it("the faker wins 2 points by surviving three votes; voted-out players sit out", async () => {
    const g = await setup(["Ann", "Bob", "Cat", "Dan", "Eve"]);
    const { game, faker } = g;
    for (let vote = 1; vote <= 3; vote++) {
      await toVote(g);
      const innocent = g.active().find((p) => p !== faker)!;
      for (const p of g.active()) game.castVote(p.id, innocent.id);
      if (vote < 3) {
        await flush();
        expect(g.state(innocent).eliminated).toContain(innocent.id);
        expect(game.submitPick(innocent.id, faker.id)).toBe("You've been eliminated");
      }
    }
    expect(g.state().winner).toBe("FAKER");
    expect(game.getFinalScoreAwards()).toEqual({ [faker.id]: 2 });
  });
});

/** From the start of round 2: pick, get ready, and arrive at the vote. */
async function toVoteFromRound2(g: Setup) {
  allPick(g);
  allReady(g);
  expect(g.state().subPhase).toBe("VOTING");
}

describe("a player who stops playing", () => {
  it("is auto-picked after 30 s, and the discussion and vote run out on their timers", async () => {
    const g = await setup();
    const { game, players } = g;
    const [a, b, c] = players;
    game.submitPick(a.id, b.id);
    game.submitPick(b.id, c.id);
    game.submitPick(c.id, a.id);
    vi.advanceTimersByTime(30_000);
    expect(g.state().subPhase).toBe("DISCUSSION");
    expect(g.state().picks).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(g.state().promptRound).toBe(2);
    vi.advanceTimersByTime(30_000);
    vi.advanceTimersByTime(120_000);
    expect(g.state().subPhase).toBe("VOTING");
    // Nobody votes: no elimination, on to round 3.
    await vi.advanceTimersByTimeAsync(45_000);
    expect(g.state().promptRound).toBe(3);
    expect(g.state().eliminated).toEqual([]);
  });

  it("in a room, a player who leaves stays in the game and is auto-picked", async () => {
    const room = new GameRoom("FING");
    const players = [makePlayer("Host", { host: true }), makePlayer("Ann"), makePlayer("Bob"), makePlayer("Cat")];
    for (const p of players) room.addPlayer(p);
    room.settings.mode = "FINGER_POINT";
    room.startGame();
    await flush();
    room.removePlayer(players[3].id);
    const [h, a, b] = players;
    room.fingerPointPick(h.id, a.id);
    room.fingerPointPick(a.id, b.id);
    room.fingerPointPick(b.id, h.id);
    vi.advanceTimersByTime(30_000);
    const game = (room as unknown as { fingerPointGame: FingerPointGame }).fingerPointGame;
    expect(game.getStateForPlayer(h.id).subPhase).toBe("DISCUSSION");
    expect(room.isGameInProgress()).toBe(true);
  });
});

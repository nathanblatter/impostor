// MafiaGame: a full game for each side, the doctor's save, the timers that
// carry a stalled phase forward, and a player leaving the room mid-game.
// Narration would call Claude and TTS: both are stubbed (the narration falls
// back to its fixed line, speech returns nothing), Math.random is seeded and
// the clock is fake.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GameRoom } from "./GameRoom.js";
import { MafiaGame } from "./MafiaGame.js";
import type { Player } from "./Player.js";
import { flush, makePlayer, seedRandom } from "./testSupport.js";

vi.mock("./AiPlayer.js", async () => (await import("./testSupport.js")).aiPlayerStub());
vi.mock("./anthropic.js", async () => (await import("./testSupport.js")).anthropicStub());
vi.mock("./tts.js", async () => (await import("./testSupport.js")).ttsStub());
vi.mock("./db.js", async () => (await import("./testSupport.js")).dbStub());
vi.mock("./WordPool.js", async () => (await import("./testSupport.js")).wordPoolStub());

/** How long a narration waits before moving on when there is no audio. */
const NARRATION_MS = 2000;

function setup(names = ["Ann", "Bob", "Cat", "Dan"]) {
  const players = names.map((n) => makePlayer(n));
  const broadcast = vi.fn();
  const game = new MafiaGame(new Map(players.map((p) => [p.id, p])), broadcast, vi.fn(), vi.fn());
  const byRole = (role: string) => players.filter((p) => game.getRoleForPlayer(p.id) === role);
  return {
    game,
    players,
    broadcast,
    mafia: byRole("MAFIA"),
    doctor: byRole("DOCTOR")[0],
    detective: byRole("DETECTIVE")[0],
    civilians: byRole("CIVILIAN"),
  };
}

function phase(game: MafiaGame, p: Player) {
  return game.getStateForPlayer(p.id).phase;
}

/** Let the narration's model call (stubbed) settle and its playback wait run out. */
async function narrationEnds() {
  await flush();
  await vi.advanceTimersByTimeAsync(NARRATION_MS);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  seedRandom(7);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("roles", () => {
  it.each([
    [4, 1],
    [6, 2],
    [9, 3],
  ])("%i players get %i mafia, one doctor, one detective", (n, mafiaCount) => {
    const g = setup(Array.from({ length: n }, (_, i) => `P${i}`));
    expect(g.mafia).toHaveLength(mafiaCount);
    expect(g.doctor).toBeDefined();
    expect(g.detective).toBeDefined();
    expect(g.civilians).toHaveLength(n - mafiaCount - 2);
    // Each mafia member sees the others, nobody else sees any.
    for (const m of g.mafia) expect(g.game.getStateForPlayer(m.id).fellowMafia).toHaveLength(mafiaCount - 1);
    expect(g.game.getStateForPlayer(g.doctor.id).fellowMafia).toEqual([]);
  });
});

describe("a full game", () => {
  it("town wins: a night kill, the detective's result, then the mafia is voted out", async () => {
    const { game, players, mafia, doctor, detective, civilians } = setup();
    const [m] = mafia;
    const [civ] = civilians;
    expect(phase(game, m)).toBe("NIGHT");
    expect(game.submitNightAction(civ.id, m.id)).toBe("Civilians can't act at night");
    expect(game.submitNightAction(m.id, m.id)).toBe("Can't target yourself");
    expect(game.submitNightAction(m.id, civ.id)).toBeNull();
    expect(game.submitNightAction(doctor.id, doctor.id)).toBeNull();
    expect(game.submitNightAction(detective.id, m.id)).toBeNull();

    expect(phase(game, m)).toBe("NARRATION");
    await narrationEnds();
    expect(phase(game, m)).toBe("DAY");
    expect(game.getStateForPlayer(m.id).alivePlayers).not.toContain(civ.id);
    expect(game.getStateForPlayer(detective.id).investigationResult).toBe("MAFIA");
    expect(game.getStateForPlayer(m.id).investigationResult).toBeNull();

    const alive = players.filter((p) => p !== civ);
    expect(game.readyToVoteAction(civ.id)).toBe("Dead players can't vote");
    for (const p of alive) expect(game.readyToVoteAction(p.id)).toBeNull();
    expect(phase(game, m)).toBe("DAY_VOTE");
    for (const p of alive) expect(game.castVote(p.id, m.id)).toBeNull();

    await narrationEnds(); // the vote's narration
    await narrationEnds(); // the ending narration (see "in a room" below)
    expect(game.isGameOver()).toBe(true);
    expect(game.getStateForPlayer(m.id).winner).toBe("TOWN");
    expect(game.getStateForPlayer(m.id).allRoles).toHaveLength(4);
    const awards = game.getFinalScoreAwards();
    expect(players.map((p) => awards[p.id] ?? 0)).toEqual(players.map((p) => (p === m ? 0 : 1)));
  });

  it("mafia wins once it is as large as the town, and the mafia gets 2 points", async () => {
    const { game, players, mafia, doctor, detective, civilians } = setup();
    const [m] = mafia;
    game.submitNightAction(m.id, doctor.id);
    game.submitNightAction(doctor.id, civilians[0].id);
    game.submitNightAction(detective.id, civilians[0].id);
    await narrationEnds();
    expect(phase(game, m)).toBe("DAY");

    const alive = players.filter((p) => p !== doctor);
    for (const p of alive) game.readyToVoteAction(p.id);
    for (const p of alive) game.castVote(p.id, detective.id);
    await narrationEnds();
    await narrationEnds();
    expect(game.isGameOver()).toBe(true);

    expect(game.getStateForPlayer(m.id).winner).toBe("MAFIA");
    expect(game.getFinalScoreAwards()).toEqual({ [m.id]: 2 });
  });

  it("the doctor saving the mafia's target means nobody dies", async () => {
    const { game, players, mafia, doctor, detective, civilians } = setup();
    game.submitNightAction(mafia[0].id, civilians[0].id);
    game.submitNightAction(doctor.id, civilians[0].id);
    game.submitNightAction(detective.id, civilians[0].id);
    await narrationEnds();
    expect(game.getStateForPlayer(doctor.id).alivePlayers).toHaveLength(players.length);
    expect(game.getStateForPlayer(detective.id).investigationResult).toBe("NOT MAFIA");
  });

  it("a tied day vote eliminates nobody and night falls again", async () => {
    const { game, players, mafia, doctor, detective, civilians } = setup();
    game.submitNightAction(mafia[0].id, civilians[0].id);
    game.submitNightAction(doctor.id, civilians[0].id);
    game.submitNightAction(detective.id, civilians[0].id);
    await narrationEnds();
    for (const p of players) game.readyToVoteAction(p.id);
    const [a, b, c, d] = players;
    game.castVote(a.id, c.id);
    game.castVote(b.id, c.id);
    game.castVote(c.id, d.id);
    game.castVote(d.id, d.id);
    await narrationEnds();
    expect(phase(game, a)).toBe("NIGHT");
    expect(game.getStateForPlayer(a.id).dayNumber).toBe(2);
    expect(game.getStateForPlayer(a.id).alivePlayers).toHaveLength(4);
  });
});

describe("timers carry a stalled game forward", () => {
  it("a night with no actions ends after 60 s with a random kill; the day ends after 5 min; the vote after 60 s", async () => {
    const { game, players } = setup();
    const [p] = players;
    await vi.advanceTimersByTimeAsync(60_000);
    await narrationEnds();
    expect(phase(game, p)).toBe("DAY");
    expect(game.getStateForPlayer(p.id).alivePlayers).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(phase(game, p)).toBe("DAY_VOTE");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(phase(game, p)).toBe("NARRATION");
    await narrationEnds();
    expect(phase(game, p)).toBe("NIGHT");
  });
});

describe("in a room", () => {
  function room() {
    const r = new GameRoom("MAFI");
    const host = makePlayer("Host", { host: true });
    const players = [host, makePlayer("Ann"), makePlayer("Bob"), makePlayer("Cat")];
    for (const p of players) r.addPlayer(p);
    r.settings.mode = "MAFIA";
    return { room: r, host, players };
  }

  it("needs four players", () => {
    const r = new GameRoom("MAFI");
    for (const n of ["A", "B", "C"]) r.addPlayer(makePlayer(n));
    r.settings.mode = "MAFIA";
    expect(r.startGame()).toBe("Need at least 4 players");
  });

  it("a player who leaves mid-game stays in the game's roster; the night still ends on its timer", async () => {
    const { room: r, players } = room();
    expect(r.startGame()).toBeNull();
    const game = (r as unknown as { mafiaGame: MafiaGame }).mafiaGame;
    const leaver = players[3];
    r.removePlayer(leaver.id);
    expect(game.getStateForPlayer(players[0].id).alivePlayers).toContain(leaver.id);
    await vi.advanceTimersByTimeAsync(60_000);
    await narrationEnds();
    expect(phase(game, players[0])).not.toBe("NIGHT");
    expect(r.isGameInProgress()).toBe(true);
  });

  // Current behaviour, pinned: when the game ends, the ending narration puts
  // the phase back to NARRATION for about 2 s, so for that moment the game is
  // not "over": RETURN_TO_LOBBY is refused and a leave counts as mid-game.
  it("is briefly not over while the ending narration plays", async () => {
    const { room: r, players } = room();
    r.startGame();
    const game = (r as unknown as { mafiaGame: MafiaGame }).mafiaGame;
    const role = (p: Player) => game.getRoleForPlayer(p.id);
    const m = players.find((p) => role(p) === "MAFIA")!;
    const doctor = players.find((p) => role(p) === "DOCTOR")!;
    const detective = players.find((p) => role(p) === "DETECTIVE")!;
    const civ = players.find((p) => role(p) === "CIVILIAN")!;
    r.mafiaAction(m.id, civ.id);
    r.mafiaAction(doctor.id, civ.id);
    r.mafiaAction(detective.id, m.id);
    await narrationEnds();
    for (const p of players) r.mafiaReadyToVote(p.id);
    for (const p of players) r.mafiaCastVote(p.id, m.id);
    await narrationEnds(); // the vote's narration; the game is won here

    expect(game.isGameOver()).toBe(false);
    expect(r.returnToLobby()).toBe("Cannot return to lobby now");
    await narrationEnds();
    expect(game.isGameOver()).toBe(true);
    expect(r.returnToLobby()).toBeNull();
    expect(r.phase).toBe("BONUS");
    expect(players.map((p) => r.scores.get(p.id))).toEqual(players.map((p) => (p === m ? 0 : 1)));
  });
});

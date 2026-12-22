// Shared fakes for the server tests. Not imported by any production module.
//
// Every test that builds a GameRoom or a mode class must stub the modules that
// can reach the network: ./AiPlayer.js and ./anthropic.js (the Claude API),
// ./tts.js (OpenAI speech), ./db.js (Postgres) and ./WordPool.js (Claude, and
// files on disk). vi.mock is hoisted per test file, so each file declares the
// mocks itself and takes the bodies from here, for example:
//
//   vi.mock("./AiPlayer.js", async () => (await import("./testSupport.js")).aiPlayerStub());
//
// Randomness is replaced with a seeded generator (seedRandom) so every run
// deals the same roles and numbers.
import { vi } from "vitest";
import type { WebSocket } from "ws";
import { Player } from "./Player.js";

/** A deterministic stand-in for Math.random (mulberry32). */
export function seededGenerator(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Replace Math.random with a seeded generator until vi.restoreAllMocks(). */
export function seedRandom(seed: number): void {
  vi.spyOn(Math, "random").mockImplementation(seededGenerator(seed));
}

export interface FakeSocket {
  readyState: number;
  send: ReturnType<typeof vi.fn>;
}

export function fakeSocket(): FakeSocket {
  return { readyState: 1, send: vi.fn() };
}

let nextId = 0;

/** A real Player on a fake, open socket. */
export function makePlayer(name: string, opts: { spectator?: boolean; host?: boolean } = {}): Player {
  nextId += 1;
  return new Player(
    `p${nextId}`,
    name,
    fakeSocket() as unknown as WebSocket,
    opts.host ?? false,
    opts.spectator ?? false
  );
}

/** Every message the player's socket was sent, parsed. */
export function sentTo(player: Player): { type: string; [k: string]: unknown }[] {
  const ws = player.ws as unknown as FakeSocket | null;
  if (!ws) return [];
  return ws.send.mock.calls.map((c) => JSON.parse(c[0] as string));
}

/** Fails loudly if any code path reaches for the Claude API. */
export function anthropicStub() {
  return {
    CLAUDE_MODEL: "test-model",
    hasAnthropicKey: () => false,
    getAnthropicClient: () => {
      throw new Error("The Anthropic API must not be called from tests");
    },
  };
}

/** Speech synthesis returns no audio, as it does without OPENAI_API_KEY. */
export function ttsStub() {
  return { generateSpeech: vi.fn(async () => null) };
}

/** No database: every write is dropped and every read is empty. */
export function dbStub() {
  return {
    getPool: () => null,
    initDb: async () => {},
    saveAsset: async () => {},
    getRecentAssets: async () => [],
  };
}

/** A fixed word and location, so the classic modes never touch the pool files or the model. */
export function wordPoolStub() {
  return {
    init: async () => {},
    getWord: vi.fn(() => ({ category: "Animals", word: "Giraffe" })),
    getLocation: vi.fn(() => ({
      location: "Beach",
      roles: ["Lifeguard", "Surfer", "Tourist"],
      allLocations: ["Beach", "Bank", "Casino"],
    })),
    clearRoomTracking: vi.fn(),
  };
}

/** Canned AI output for every generator the game modes call. */
export function aiPlayerStub() {
  return {
    generateDescriptor: vi.fn(async () => "tall"),
    generateDirectives: vi.fn(async () => ["Say very little"]),
    generateOddOneOutPrompts: vi.fn(async () => ({
      normalPrompt: "Name a fruit",
      oddPrompt: "Name a vegetable",
    })),
    generateOddOneOutAnswer: vi.fn(async () => "apple"),
    generateHotTakeWorstPickAndArguments: vi.fn(async () => ({ pickLetter: "A", arguments: [] })),
    generateHotTake: vi.fn(async () => ({
      question: "Best pet?",
      fakerQuestion: "Worst pet?",
      options: ["Cat", "Dog", "Fish"],
    })),
    generateFingerPointPrompts: vi.fn(async () => ({
      normalPrompt: "Point at the best cook",
      fakerPrompt: "Point at the worst driver",
    })),
    generateTouchyQuestion: vi.fn(async () => "Who would win a staring contest?"),
    generateTriggerAssignments: vi.fn(async (names: string[]) =>
      names.map((n, i) => ({ targetName: n, trigger: `trigger number${i}`, action: `action${i}` }))
    ),
    generateTriggerSuggestion: vi.fn(async () => ({ trigger: "sneezes", action: "wave" })),
    generateScaleScenario: vi.fn(async () => "Planning a surprise party"),
    generateCodenamesWords: vi.fn(async () => Array.from({ length: 25 }, (_, i) => `WORD${i}`)),
    generateCodenamesHint: vi.fn(async () => ({ word: "HINT", count: 2 })),
  };
}

/** Let pending promise callbacks (the awaited AI stubs) run, without moving the fake clock. */
export async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

// The one place the Claude model and the Anthropic client are defined. Every
// AI feature (word and hint generation, Mafia narration, ghost players, Secret
// Hitler personalities) imports both from here: to change the model, edit
// CLAUDE_MODEL.
import Anthropic from "@anthropic-ai/sdk";

export const CLAUDE_MODEL = "claude-sonnet-4-6";

let client: Anthropic | null = null;

/** The shared client, created on first use. It reads ANTHROPIC_API_KEY from the environment. */
export function getAnthropicClient(): Anthropic {
  if (!client) client = new Anthropic();
  return client;
}

/** True when an API key is configured; callers without one use their static fallbacks. */
export function hasAnthropicKey(): boolean {
  return !!process.env.ANTHROPIC_API_KEY;
}

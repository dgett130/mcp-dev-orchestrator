// Anthropic Claude API provider
// Implements LLMProvider using native fetch against the Anthropic Messages API.
// System messages are extracted and sent via the top-level `system` field, as
// required by the Anthropic API (they are NOT part of the messages array).
//
// Retry behaviour: up to MAX_RETRIES additional attempts are made on HTTP 429
// (rate limit). Delay respects the Retry-After response header when present;
// otherwise exponential back-off starting at BASE_DELAY_MS is used.
import type { LLMProvider, ChatMessage, ProviderConfig } from "../types/index.js";

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 10_000; // 10 seconds

export class AnthropicProvider implements LLMProvider {
  name = "anthropic" as const;

  async complete(messages: ChatMessage[], config: ProviderConfig): Promise<string> {
    const apiKey = config.apiKey || process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error("Anthropic API key not configured");

    // Extract system message separately (Anthropic API uses a top-level `system` field)
    const systemMsg = messages.find(m => m.role === "system");
    const chatMessages = messages.filter(m => m.role !== "system").map(m => ({
      role: m.role,
      content: m.content,
    }));

    const body: Record<string, unknown> = {
      model: config.model || "claude-sonnet-4-20250514",
      max_tokens: config.maxTokens || 4096,
      messages: chatMessages,
    };
    if (systemMsg) body.system = systemMsg.content;
    if (config.temperature !== undefined) body.temperature = config.temperature;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      const response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(body),
      });

      if (response.status === 429) {
        if (attempt === MAX_RETRIES) {
          throw new Error("Anthropic rate limit exceeded after retries");
        }
        // Honour the Retry-After header when the API provides one.
        const retryAfterHeader = response.headers.get("retry-after");
        const delayMs = retryAfterHeader
          ? parseInt(retryAfterHeader, 10) * 1000
          : BASE_DELAY_MS * Math.pow(2, attempt);
        console.error(
          `[anthropic] Rate limited (429). Retry ${attempt + 1}/${MAX_RETRIES} in ${delayMs}ms...`
        );
        await new Promise<void>(resolve => setTimeout(resolve, delayMs));
        continue;
      }

      if (!response.ok) {
        const err = await response.text();
        throw new Error(`Anthropic API error (${response.status}): ${err}`);
      }

      const data = await response.json() as { content: { type: string; text: string }[] };
      const textBlock = data.content.find(b => b.type === "text");
      if (!textBlock) throw new Error("No text content in Anthropic response");
      return textBlock.text;
    }

    // TypeScript requires an explicit return path here even though the loop
    // above always either returns or throws before exhausting retries.
    throw new Error("Anthropic: exhausted retry loop unexpectedly");
  }
}

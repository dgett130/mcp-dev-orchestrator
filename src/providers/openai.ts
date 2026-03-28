// OpenAI-compatible API provider (works with OpenAI, Ollama, and custom endpoints)
// Implements LLMProvider using native fetch against any OpenAI-compatible
// /chat/completions endpoint. The base URL is configurable, making this provider
// reusable for Ollama (http://localhost:11434/v1) and any other compatible API.
//
// Retry behaviour: up to MAX_RETRIES additional attempts are made on HTTP 429
// (rate limit). Delay respects the Retry-After response header when present;
// otherwise exponential back-off starting at BASE_DELAY_MS is used.
import type { LLMProvider, ChatMessage, ProviderConfig } from "../types/index.js";

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 10_000; // 10 seconds

export class OpenAIProvider implements LLMProvider {
  name = "openai" as const;

  async complete(messages: ChatMessage[], config: ProviderConfig): Promise<string> {
    const baseUrl = config.baseUrl || "https://api.openai.com/v1";
    const apiKey = config.apiKey || process.env.OPENAI_API_KEY || "ollama";

    const body: Record<string, unknown> = {
      model: config.model || "gpt-4o",
      messages: messages.map(m => ({ role: m.role, content: m.content })),
    };
    if (config.temperature !== undefined) body.temperature = config.temperature;
    if (config.maxTokens) body.max_tokens = config.maxTokens;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
      });

      if (response.status === 429) {
        if (attempt === MAX_RETRIES) {
          throw new Error("OpenAI rate limit exceeded after retries");
        }
        // Honour the Retry-After header when the API provides one.
        const retryAfterHeader = response.headers.get("retry-after");
        const delayMs = retryAfterHeader
          ? parseInt(retryAfterHeader, 10) * 1000
          : BASE_DELAY_MS * Math.pow(2, attempt);
        console.error(
          `[openai] Rate limited (429). Retry ${attempt + 1}/${MAX_RETRIES} in ${delayMs}ms...`
        );
        await new Promise<void>(resolve => setTimeout(resolve, delayMs));
        continue;
      }

      if (!response.ok) {
        const err = await response.text();
        throw new Error(`OpenAI API error (${response.status}): ${err}`);
      }

      const data = await response.json() as { choices: { message: { content: string } }[] };
      if (!data.choices?.[0]?.message?.content) {
        throw new Error("No content in OpenAI response");
      }
      return data.choices[0].message.content;
    }

    // TypeScript requires an explicit return path here even though the loop
    // above always either returns or throws before exhausting retries.
    throw new Error("OpenAI: exhausted retry loop unexpectedly");
  }
}

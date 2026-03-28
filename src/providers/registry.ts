// Provider registry — factory function that routes to the correct LLM provider
// Maintains a singleton cache of provider instances keyed by provider name + base URL,
// so repeated calls with the same config reuse the same object without re-allocating.
// Supported providers: anthropic, openai, ollama (OpenAI-compatible), custom.
import type { ChatMessage, ProviderConfig, LLMProvider } from "../types/index.js";
import { AnthropicProvider } from "./anthropic.js";
import { OpenAIProvider } from "./openai.js";

const providerCache = new Map<string, LLMProvider>();

function getProvider(config: ProviderConfig): LLMProvider {
  const cacheKey = `${config.name}:${config.baseUrl || "default"}`;

  let provider = providerCache.get(cacheKey);
  if (provider) return provider;

  switch (config.name) {
    case "anthropic":
      provider = new AnthropicProvider();
      break;
    case "openai":
      provider = new OpenAIProvider();
      break;
    case "ollama":
      provider = new OpenAIProvider();
      // Ollama uses OpenAI-compatible API with different base URL
      if (!config.baseUrl) {
        config.baseUrl = process.env.OLLAMA_BASE_URL || "http://localhost:11434/v1";
      }
      break;
    case "custom":
      provider = new OpenAIProvider();
      break;
    default:
      throw new Error(`Unknown provider: ${config.name}`);
  }

  providerCache.set(cacheKey, provider);
  return provider;
}

/** Main entry point for LLM completion — routes to the correct provider */
export async function llmComplete(messages: ChatMessage[], config: ProviderConfig): Promise<string> {
  const provider = getProvider(config);
  return provider.complete(messages, config);
}

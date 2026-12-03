import type { LlmProviderId } from '@superagent/shared';
import type { PricedModel } from './llm-gateway.js';

/** Uncached text input/output list prices in micro-USD per million tokens, and the context window. */
interface ListPrice { input: number; output: number; context: number }

// OpenAI: https://developers.openai.com/api/docs/models/gpt-5-mini
const OPENAI: Record<string, ListPrice> = {
  'gpt-5-mini': { input: 250_000, output: 2_000_000, context: 400_000 },
};

// Anthropic first-party list prices (https://platform.claude.com/docs/en/about-claude/pricing). Claude Haiku 5.5 costs
// more above 100K input tokens, so its higher rate is used: the budget reserves an upper bound.
const ANTHROPIC: Record<string, ListPrice> = {
  'claude-fable-5-2': { input: 8_000_000, output: 40_000_000, context: 1_000_000 },
  'claude-opus-5-5': { input: 4_000_000, output: 20_000_000, context: 1_000_000 },
  'claude-sonnet-5-5': { input: 2_000_000, output: 10_000_000, context: 1_000_000 },
  'claude-haiku-5-5': { input: 500_000, output: 2_500_000, context: 1_000_000 },
};

/** Vercel AI Gateway names a model "<provider>/<model>" with dots in the version (anthropic/claude-sonnet-5.5). */
function gatewayPrice(model: string): ListPrice | undefined {
  const [vendor, name] = model.split('/', 2);
  if (!name) return undefined;
  if (vendor === 'openai') return OPENAI[name];
  if (vendor === 'anthropic') return ANTHROPIC[name.replace(/(\d)\.(\d)/g, '$1-$2')];
  return undefined;
}

/** Platform prices and input bounds for models eligible for verification from Settings. */
export function setupModelPrice(provider: LlmProviderId, model: string): PricedModel | undefined {
  const list = provider === 'openai' ? OPENAI[model]
    : provider === 'anthropic' ? ANTHROPIC[model]
      : provider === 'vercel-gateway' ? gatewayPrice(model)
        : undefined;
  if (!list) return undefined;
  return { inputPerMTokMicroUsd: list.input, outputPerMTokMicroUsd: list.output, fullyBoundable: true, maxInputTokens: list.context };
}

/**
 * The built-in models of a provider with their prices, under the provider's own ids. They count as verified from the
 * start, so a fresh or emptied database still has usable models; a record in model_capabilities overrides one (for
 * example a model the platform suspended after a call cost more than its bound).
 */
export function builtInModels(provider: LlmProviderId): Array<{ id: string; price: PricedModel }> {
  const ids = provider === 'openai' ? Object.keys(OPENAI)
    : provider === 'anthropic' ? Object.keys(ANTHROPIC)
      : provider === 'vercel-gateway' ? [
        ...Object.keys(OPENAI).map((id) => `openai/${id}`),
        ...Object.keys(ANTHROPIC).map((id) => `anthropic/${id.replace(/(\d)-(\d)$/, '$1.$2')}`),
      ]
        : [];
  return ids.map((id) => ({ id, price: setupModelPrice(provider, id)! }));
}

/** The capability record a built-in model counts as having. */
export function builtInCapabilities(price: PricedModel) {
  return { chat: true, tools: true, structured: false, stream: false, price, source: 'built-in' };
}

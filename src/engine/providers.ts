const TIERS: Record<string, string[]> = {
  anthropic: ["anthropic"],
  openai: ["openai/flex", "openai"],
  google: ["google-ai-studio/flex", "google-ai-studio"],
};

export interface ProviderPin {
  order: string[];
  allow_fallbacks: false;
}

export function providerFor(model: string, tier?: "standard"): ProviderPin | undefined {
  const raw = TIERS[model.split("/")[0]!];
  if (!raw) return undefined;
  const order = tier === "standard" ? raw.filter((s) => !s.endsWith("/flex")) : raw;
  return order.length ? { order, allow_fallbacks: false } : undefined;
}

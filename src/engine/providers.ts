const TIERS: Record<string, string[]> = {
  anthropic: ["anthropic"],
  openai: ["openai/flex", "openai"],
  google: ["google-ai-studio/flex", "google-ai-studio"],
};

export function providerFor(model: string): { order: string[]; allow_fallbacks: false } | undefined {
  const order = TIERS[model.split("/")[0]!];
  return order ? { order, allow_fallbacks: false } : undefined;
}

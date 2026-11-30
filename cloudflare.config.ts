import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/worker/index.ts" with { type: "cf-worker" };

// Local dev only: TQ_DEV_UPSTREAM=http://localhost:<port> points the game runner at a fake OpenRouter and Jev.
const devUpstream = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.TQ_DEV_UPSTREAM;

// Owner hashes (comma-separated) allowed into /api/debug/*. A signed-in visitor
// not on the list sees their own hash in the 403 from any /api/debug/ route.
const DEBUG_OWNERS = "REDACTED_OWNER_HASH";

export default defineConfig({
  worker: {
    name: "twenty-questions",
    compatibilityDate: "2026-11-01",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint,
    domains: ["20questions.ganjoo.xyz"],
    // Off: the custom domain above is the only address.
    workersDev: false,
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api/*"],
    },
    env: {
      ASSETS: bindings.assets(),
      CAPS: bindings.durableObject({ worker: "twenty-questions", exportName: "CapsStore" }),
      GAMES: bindings.durableObject({ worker: "twenty-questions", exportName: "GameRunner" }),
      // Finished games (migrations/). Created on first deploy; the worker applies the schema itself.
      DB: bindings.d1({ name: "twenty-questions-games" }),
      VERSION: bindings.versionMetadata(),
      OPENROUTER_API_KEY: bindings.secret(),
      JEV_API_KEY: bindings.secret(),
      DEV_UPSTREAM: devUpstream ? bindings.text(devUpstream) : null,
      DEBUG_OWNERS: DEBUG_OWNERS ? bindings.text(DEBUG_OWNERS) : null,
    },
    exports: {
      CapsStore: exports.durableObject({ storage: "sqlite" }),
      GameRunner: exports.durableObject({ storage: "sqlite" }),
    },
    observability: { enabled: true },
  },
});

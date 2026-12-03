import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/worker/index.ts" with { type: "cf-worker" };

// Local dev only: TQ_DEV_UPSTREAM=http://localhost:<port> points the game runner at a fake OpenRouter and Jev.
const devUpstream = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.TQ_DEV_UPSTREAM;

export default defineConfig({
  worker: (ctx) => ({
    name: "twenty-questions",
    compatibilityDate: "2026-11-01",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint,
    domains: ["20questions.ganjoo.xyz"],
    // Off for production (the custom domain above is the only address); previewUrls gives Worker Previews HTTPS workers.dev URLs.
    workersDev: false,
    previewUrls: true,
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api/*"],
    },
    env: {
      ASSETS: bindings.assets(),
      CAPS: bindings.durableObject({ worker: "twenty-questions", exportName: "CapsStore" }),
      GAMES: bindings.durableObject({ worker: "twenty-questions", exportName: "GameRunner" }),
      // Finished games (migrations/). Created on first deploy; the worker applies the schema itself.
      // Previews use an isolated D1 database so staged games never pollute production stats or archive.
      DB: bindings.d1({ name: ctx.isPreview ? "twenty-questions-games-preview" : "twenty-questions-games" }),
      VERSION: bindings.versionMetadata(),
      OPENROUTER_API_KEY: bindings.secret(),
      JEV_API_KEY: bindings.secret(),
      DEV_UPSTREAM: devUpstream ? bindings.text(devUpstream) : null,
    },
    exports: {
      CapsStore: exports.durableObject({ storage: "sqlite" }),
      GameRunner: exports.durableObject({ storage: "sqlite" }),
    },
    observability: { enabled: true },
  }),
});

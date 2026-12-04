import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/worker/index.ts" with { type: "cf-worker" };

// Local dev only: TQ_DEV_UPSTREAM=http://localhost:<port> points the game runner at a fake OpenRouter and Jev.
const processEnv = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env;
const devUpstream = processEnv?.TQ_DEV_UPSTREAM;
// Preview deploys resolve the preview D1 database UUID by name in CI because cf@1.0.0-rc.6 omits D1 bindings without an id.
const previewD1Id = processEnv?.TQ_PREVIEW_D1_ID;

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
      // Finished games (migrations/). Created on first deploy; the worker applies the schema itself.
      // Previews use an isolated D1 database so staged games never pollute production stats or archive.
      DB: bindings.d1(
        ctx.isPreview
          ? { name: "twenty-questions-games-preview", ...(previewD1Id ? { id: previewD1Id } : {}) }
          : { name: "twenty-questions-games" },
      ),
      VERSION: bindings.versionMetadata(),
      OPENROUTER_API_KEY: bindings.secret(),
      JEV_API_KEY: bindings.secret(),
      DEV_UPSTREAM: devUpstream ? bindings.text(devUpstream) : null,
    },
    // Accessed via ctx.exports.CapsStore / ctx.exports.GameRunner so Worker Previews get isolated DO namespaces automatically.
    exports: {
      CapsStore: exports.durableObject({ storage: "sqlite" }),
      GameRunner: exports.durableObject({ storage: "sqlite" }),
    },
    observability: { enabled: true },
  }),
});

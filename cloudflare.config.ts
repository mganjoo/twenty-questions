import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/worker/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "twenty-questions",
    compatibilityDate: "2026-11-01",
    entrypoint,
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api/*"],
    },
    env: {
      ASSETS: bindings.assets(),
      CAPS: bindings.durableObject({ worker: "twenty-questions", exportName: "CapsStore" }),
      OPENROUTER_API_KEY: bindings.secret(),
      JEV_API_KEY: bindings.secret(),
    },
    exports: {
      CapsStore: exports.durableObject({ storage: "sqlite" }),
    },
    observability: { enabled: true },
  },
});

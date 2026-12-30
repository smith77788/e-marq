// @lovable.dev/vite-tanstack-config already includes the following — do NOT add them manually
// or the app will break with duplicate plugins:
//   - tanstackStart, viteReact, tailwindcss, tsConfigPaths, cloudflare (build-only),
//     componentTagger (dev-only), VITE_* env injection, @ path alias, React/TanStack dedupe,
//     error logger plugins, and sandbox detection (port/host/strictPort).
// You can pass additional config via defineConfig({ vite: { ... } }) if needed.
import { defineConfig } from "@lovable.dev/vite-tanstack-config";
import path from "node:path";

// Self-hosted builds (Railway and other Node hosts) set NITRO_PRESET, for example
// NITRO_PRESET=node-server, to get a standalone server in .output/server/index.mjs.
// Without it the build is unchanged; inside Lovable the preset is always Cloudflare.
const nitroPreset = process.env.NITRO_PRESET?.trim();

export default defineConfig({
  ...(nitroPreset ? { nitro: { preset: nitroPreset } } : {}),
  vite: {
    resolve: {
      alias: {
        "@radix-ui/react-slot": path.resolve(process.cwd(), "node_modules/@radix-ui/react-slot"),
      },
    },
    optimizeDeps: {
      include: ["@radix-ui/react-slot"],
    },
  },
});

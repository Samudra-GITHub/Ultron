import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // Process the SDK through Vite so tests can mock its `ws` dependency instead of opening real sockets.
    server: { deps: { inline: ["@google/genai"] } },
  },
});

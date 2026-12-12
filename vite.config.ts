import cloudflareLint from "@cloudflare/oxlint-config/vite-plus";
import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: {
    astro: true,
    ignorePatterns: [".agents/**", "_archive/**", "emdash-env.d.ts"],
    printWidth: 80,
    sortImports: true,
    sortPackageJson: false,
    sortTailwindcss: {
      functions: ["clsx"],
      stylesheet: "./src/css/tailwind.css",
    },
  },
  lint: {
    extends: [cloudflareLint],
    env: { ...cloudflareLint.env, astro: true, worker: true },
    ignorePatterns: [...cloudflareLint.ignorePatterns, "emdash-env.d.ts"],
    options: {
      ...cloudflareLint.options,
      denyWarnings: true,
      typeCheck: true,
    },
  },
});

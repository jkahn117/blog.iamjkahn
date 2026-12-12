/// <reference types="astro/client" />

import type { Runtime } from "@astrojs/cloudflare";

declare global {
  namespace App {
    interface Locals {
      cfContext: Runtime["cfContext"];
    }
  }
}

import type { Adapter } from "./adapter.ts";
import { boat } from "./boat/index.ts";
import { colab } from "./colab/index.ts";
import { freestyle } from "./freestyle/index.ts";
import { instabox } from "./instabox/index.ts";
import { local } from "./local/index.ts";
import { ssh } from "./ssh/index.ts";
import { vers } from "./vers/index.ts";

// The central catalog. A new adapter is one import here plus a backend deploy;
// accounts are rows in D1 and need no deploy.
export const ADAPTERS: Record<string, Adapter> = Object.fromEntries(
  [local, ssh, colab, vers, boat, freestyle, instabox].map((a) => [a.manifest.id, a]),
);

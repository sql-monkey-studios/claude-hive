// Fills hub/src/shared/core/ from core/src/shared/ (#344). The hub imports the core's shared protocol and config
// schema; the files are generated here, never committed, so the hub and the core cannot drift. Runs before install,
// build, typecheck and tests. A missing source is an error: the hub never builds against an old copy.
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const hub = join(dirname(fileURLToPath(import.meta.url)), "..");
const from = join(hub, "..", "core", "src", "shared");
const to = join(hub, "src", "shared", "core");
if (!existsSync(from)) {
  console.error(`sync-core: ${from} is missing. The hub builds from the repo root, with core/src/shared beside hub/.`);
  process.exit(1);
}
const files = readdirSync(from).filter((f) => f.endsWith(".ts"));
if (!files.length) {
  console.error(`sync-core: ${from} has no .ts files`);
  process.exit(1);
}
rmSync(to, { recursive: true, force: true });
mkdirSync(to, { recursive: true });
for (const f of files) copyFileSync(join(from, f), join(to, f));
console.log(`sync-core: ${files.join(", ")} from core/src/shared`);

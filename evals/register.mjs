// Lets `node --experimental-strip-types` load the project's TypeScript sources,
// which import each other with ".js" specifiers (NodeNext style).
import { register } from "node:module";

register(
  "data:text/javascript," +
    encodeURIComponent(`
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith(".") && specifier.endsWith(".js") && context.parentURL) {
    const url = new URL(specifier, context.parentURL);
    if (!existsSync(fileURLToPath(url))) {
      return nextResolve(specifier.slice(0, -3) + ".ts", context);
    }
  }
  return nextResolve(specifier, context);
}
`),
  import.meta.url,
);

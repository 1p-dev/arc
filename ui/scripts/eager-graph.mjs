/**
 * What a page load has to fetch before it can run: the static import closure of
 * the app's entry, and of any lazily loaded module named with --route.
 *
 * Usage: node scripts/eager-graph.mjs [--route src/pages/Index.tsx ...]
 * Prints JSON: { entry, routes: { <module>: closure }, lazy }, where a closure
 * is { files, packages }: the first-party source files in it and the npm
 * packages it imports. `lazy` lists every first-party file in the build, so a
 * check that something is absent can first prove it exists at all.
 *
 * It bundles with esbuild (which Vite already ships) with code splitting on and
 * packages left external, so it takes about half a second, and it follows the
 * same rule Vite does: a static import joins the importer's chunk graph, a
 * dynamic import() starts a new one. It runs in its own process because
 * esbuild refuses to run inside jsdom, which is where the UI's tests live
 * (src/test/eager-graph.test.ts).
 */
import { build } from "esbuild";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const uiRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const routes = [];
for (let i = 2; i < process.argv.length; i += 1) {
  if (process.argv[i] === "--route" && process.argv[i + 1]) routes.push(process.argv[(i += 1)]);
}

const result = await build({
  absWorkingDir: uiRoot,
  entryPoints: ["src/main.tsx"],
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "browser",
  outdir: join(uiRoot, "node_modules", ".eager-graph"),
  write: false,
  metafile: true,
  logLevel: "error",
  packages: "external",
  tsconfig: "tsconfig.app.json",
  jsx: "automatic",
  loader: Object.fromEntries(
    [".css", ".svg", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".ico", ".mp3", ".md", ".woff", ".woff2"].map((ext) => [ext, "empty"]),
  ),
  plugins: [
    {
      // Vite's ?raw and ?url imports name an asset, not a module.
      name: "vite-asset-queries",
      setup(pluginBuild) {
        // A worker's built URL (`./x.worker.ts?worker&url`, src/lib/module-worker.ts) is a string the page holds,
        // not code it loads: a module whose default export is that string. The worker runs in its own thread from
        // its own fetch, so it is in no page's closure, as it was not when the page started it with
        // `new Worker(new URL(...))`, which esbuild does not follow. Not external either, which would count it
        // as an npm package.
        pluginBuild.onResolve({ filter: /\?worker&url$/ }, (args) => ({
          path: relative(uiRoot, join(args.resolveDir, args.path.replace(/\?worker&url$/, ""))),
          namespace: "vite-worker-url",
        }));
        pluginBuild.onLoad({ filter: /.*/, namespace: "vite-worker-url" }, (args) => ({
          contents: `export default ${JSON.stringify(args.path)};`,
          loader: "js",
        }));
        pluginBuild.onResolve({ filter: /\?(raw|url)$/ }, (args) => ({ path: args.path, external: true }));
      },
    },
  ],
});

const outputs = result.metafile.outputs;
const outputFor = (entryPoint) => Object.keys(outputs).find((name) => outputs[name].entryPoint === entryPoint);

function closure(entryPoint) {
  const start = outputFor(entryPoint);
  if (!start) throw new Error(`${entryPoint} is not an entry or a dynamically imported module`);
  const seen = new Set([start]);
  const stack = [start];
  const packages = new Set();
  while (stack.length > 0) {
    for (const edge of outputs[stack.pop()].imports) {
      if (edge.kind !== "import-statement") continue;
      if (edge.external) {
        packages.add(edge.path);
      } else if (!seen.has(edge.path)) {
        seen.add(edge.path);
        stack.push(edge.path);
      }
    }
  }
  const files = new Set([...seen].flatMap((name) => Object.keys(outputs[name].inputs)));
  return { files: [...files].sort(), packages: [...packages].sort() };
}

const lazy = [...new Set(Object.values(outputs).flatMap((output) => Object.keys(output.inputs)))].sort();
process.stdout.write(
  JSON.stringify({
    entry: closure("src/main.tsx"),
    routes: Object.fromEntries(routes.map((route) => [route, closure(route)])),
    lazy,
  }),
);

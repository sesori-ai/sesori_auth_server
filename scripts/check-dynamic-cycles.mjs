import { build } from "esbuild";

// Oxlint checks static cycles. Use esbuild's resolved runtime imports for cycles
// that include import(), without executing modules or emitting a bundle.
const {
  metafile: { inputs },
} = await build({
  entryPoints: ["src/**/*.ts"],
  platform: "node",
  format: "esm",
  packages: "external",
  bundle: true,
  metafile: true,
  outdir: "dist",
  write: false,
});

function pathTo(file, target, visited) {
  if (file === target) {
    return [file];
  }

  if (visited.has(file)) {
    return;
  }

  visited.add(file);
  for (const dependency of inputs[file].imports) {
    if (!dependency.external) {
      const path = pathTo(dependency.path, target, visited);
      if (path) {
        return [file, ...path];
      }
    }
  }
}

for (const [file, { imports }] of Object.entries(inputs)) {
  for (const dependency of imports) {
    if (dependency.external || dependency.kind !== "dynamic-import") {
      continue;
    }

    const path = pathTo(dependency.path, file, new Set());
    if (path) {
      console.error("Circular dynamic import:", [file, ...path].join(" -> "));
      process.exitCode = 1;
    }
  }
}

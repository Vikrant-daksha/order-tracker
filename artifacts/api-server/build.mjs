import { createRequire, builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import { rm, cp, readFile } from "node:fs/promises";

globalThis.require = createRequire(import.meta.url);

const artifactDir = path.dirname(fileURLToPath(import.meta.url));

const externalPackages = [
  "*.node",
  "sharp",
  "better-sqlite3",
  "sqlite3",
  "canvas",
  "bcrypt",
  "argon2",
  "fsevents",
  "re2",
  "bufferutil",
  "utf-8-validate",
  "mongodb-client-encryption",
];

// Cloudflare Workers bundles pure-JS npm deps into dist/worker.mjs and leaves
// Node built-ins (resolved by nodejs_compat), cloudflare:* modules, and
// optional mongodb native peer packages external.
const nodeBuiltins = builtinModules.flatMap((m) => [m, `node:${m}`]);
const workerExternals = [
  "cloudflare:*",
  ...nodeBuiltins,
  "kerberos",
  "@mongodb-js/zstd",
  "snappy",
  "mongodb-client-encryption",
  "aws4",
  "@aws-sdk/credential-providers",
  "gcp-metadata",
  "socks",
];

const bannerConfig = {
  js: `import { createRequire as __bannerCrReq } from 'node:module';
import __bannerPath from 'node:path';
import __bannerUrl from 'node:url';

globalThis.require = __bannerCrReq(import.meta.url);
globalThis.__filename = __bannerUrl.fileURLToPath(import.meta.url);
globalThis.__dirname = __bannerPath.dirname(globalThis.__filename);
`,
};

async function buildAll() {
  const distDir = path.resolve(artifactDir, "dist");
  await rm(distDir, { recursive: true, force: true });

  const [adminTpl, customerTpl] = await Promise.all([
    readFile(
      path.resolve(artifactDir, "src/template/admin-appointment-received.html"),
      "utf-8",
    ),
    readFile(
      path.resolve(artifactDir, "src/template/customer-appointment-booked.html"),
      "utf-8",
    ),
  ]);

  const sharedDefine = {
    __BUNDLED_EMAIL_TEMPLATES__: JSON.stringify({
      "admin-appointment-received.html": adminTpl,
      "customer-appointment-booked.html": customerTpl,
    }),
  };

  console.log("Building standalone server -> dist/index.mjs...");
  await esbuild({
    entryPoints: [path.resolve(artifactDir, "src/index.ts")],
    platform: "node",
    bundle: true,
    format: "esm",
    outdir: distDir,
    outExtension: { ".js": ".mjs" },
    logLevel: "info",
    external: externalPackages,
    sourcemap: "linked",
    banner: bannerConfig,
    define: sharedDefine,
  });

  console.log("Building Cloudflare Worker -> dist/worker.mjs...");
  await esbuild({
    entryPoints: [path.resolve(artifactDir, "src/worker.ts")],
    platform: "node",
    target: "es2022",
    bundle: true,
    format: "esm",
    outfile: path.resolve(distDir, "worker.mjs"),
    logLevel: "info",
    external: workerExternals,
    sourcemap: "linked",
    define: sharedDefine,
  });

  console.log("Building Vercel serverless bundle -> api/index.js...");
  await esbuild({
    entryPoints: [path.resolve(artifactDir, "src/app.ts")],
    platform: "node",
    bundle: true,
    format: "esm",
    outfile: path.resolve(artifactDir, "api/index.js"),
    logLevel: "info",
    external: externalPackages,
    banner: bannerConfig,
    define: sharedDefine,
  });

  // Copy email templates to dist/template and api/template
  await cp(
    path.resolve(artifactDir, "src/template"),
    path.resolve(distDir, "template"),
    { recursive: true },
  );
  await cp(
    path.resolve(artifactDir, "src/template"),
    path.resolve(artifactDir, "api/template"),
    { recursive: true },
  );

  console.log("Build complete!");
}

buildAll().catch((err) => {
  console.error(err);
  process.exit(1);
});

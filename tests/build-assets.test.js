// Runs the real build into a temporary folder and checks that every asset the
// pages reference is in the output, the POP logo is served from the path the
// pages use, and the archived former-brand logo is never deployed.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const PUBLIC_DIR = path.join(ROOT, "public");
const ARCHIVED_LOGO = "Protein peak logo.svg";

function buildInto(outputDirectory) {
  const result = spawnSync(process.execPath, [path.join(ROOT, "scripts", "build.js")], {
    cwd: ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      BUILD_OUTPUT_DIR: outputDirectory,
      // Never bake real configuration into a test build.
      SUPABASE_URL: "",
      SUPABASE_PUBLISHABLE_KEY: "",
      VERCEL_ENV: "preview",
    },
  });
  assert.equal(result.status, 0, `build failed: ${result.stderr}`);
}

function localReferences(html) {
  const refs = [];
  for (const match of html.matchAll(/\b(?:src|href)="([^"]+)"/g)) refs.push(match[1]);
  for (const match of html.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)) refs.push(match[1]);
  return refs
    .filter((ref) => !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\$\{)/i.test(ref))
    .map((ref) => decodeURIComponent(ref.split(/[?#]/)[0]).replace(/^\.?\//, ""))
    .filter(Boolean);
}

test("the build serves every referenced asset and the POP logo at its page path", (t) => {
  const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pop-build-"));
  t.after(() => fs.rmSync(outputDirectory, { recursive: true, force: true }));
  buildInto(outputDirectory);

  for (const file of ["index.html", "admin.html", path.join("admin", "admin-entry.js")]) {
    assert.ok(fs.existsSync(path.join(outputDirectory, file)), `missing ${file}`);
  }

  const index = fs.readFileSync(path.join(outputDirectory, "index.html"), "utf8");
  const admin = fs.readFileSync(path.join(outputDirectory, "admin.html"), "utf8");
  assert.doesNotMatch(index, /["'(]\.?\/?public\//, "pages must not reference public/ paths");
  assert.equal(index.match(/src="\.\/pop-logo\.png"/g)?.length, 2, "both logo images");

  for (const [page, html] of [["index.html", index], ["admin.html", admin]]) {
    for (const ref of localReferences(html)) {
      assert.ok(
        fs.existsSync(path.join(outputDirectory, ref)),
        `${page} references ${ref}, which the build does not produce`
      );
    }
  }

  assert.deepEqual(
    fs.readFileSync(path.join(outputDirectory, "pop-logo.png")),
    fs.readFileSync(path.join(PUBLIC_DIR, "pop-logo.png")),
    "the deployed logo must be the unchanged POP logo"
  );
});

test("the archived former-brand logo is kept in the repo but never deployed", (t) => {
  assert.ok(fs.existsSync(path.join(PUBLIC_DIR, ARCHIVED_LOGO)), "archived asset must be preserved");

  const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pop-build-"));
  t.after(() => fs.rmSync(outputDirectory, { recursive: true, force: true }));
  // Simulate a copy left behind by an older build.
  fs.writeFileSync(path.join(outputDirectory, ARCHIVED_LOGO), "stale");
  buildInto(outputDirectory);

  assert.ok(!fs.existsSync(path.join(outputDirectory, ARCHIVED_LOGO)));
  for (const entry of fs.readdirSync(PUBLIC_DIR)) {
    if (entry === ARCHIVED_LOGO) continue;
    assert.ok(fs.existsSync(path.join(outputDirectory, entry)), `public/${entry} not deployed`);
  }
});

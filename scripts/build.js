const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const root = path.resolve(__dirname, "..");
const outputDirectory = path.join(root, "dist");
const publicDirectory = path.join(root, "public");

fs.mkdirSync(outputDirectory, { recursive: true });
fs.mkdirSync(path.join(outputDirectory, "admin"), { recursive: true });
fs.copyFileSync(
  path.join(root, "index.html"),
  path.join(outputDirectory, "index.html")
);
fs.copyFileSync(
  path.join(root, "admin.html"),
  path.join(outputDirectory, "admin.html")
);

for (const entry of fs.readdirSync(publicDirectory)) {
  fs.cpSync(
    path.join(publicDirectory, entry),
    path.join(outputDirectory, entry),
    { recursive: true }
  );
}

esbuild.build({
  entryPoints: [path.join(root, "src", "admin-entry.js")],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2020",
  define: {
    __SUPABASE_URL__: JSON.stringify(process.env.SUPABASE_URL || ""),
    __SUPABASE_PUBLISHABLE_KEY__: JSON.stringify(
      process.env.SUPABASE_PUBLISHABLE_KEY || ""
    ),
    // Admin password recovery is enabled for Preview/Development builds only.
    __PASSWORD_RECOVERY_ENABLED__: JSON.stringify(
      process.env.VERCEL_ENV !== "production"
    ),
  },
  outfile: path.join(outputDirectory, "admin", "admin-entry.js"),
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

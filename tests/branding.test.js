// Customer-facing pages must use the official brand name "POP Power of
// Protein" (short name "POP") and never the former project name.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const OFFICIAL_NAME = "POP Power of Protein";
const FORMER_NAME = /protein[\s_-]*peak/i;

function read(file) {
  return fs.readFileSync(path.join(ROOT, file), "utf8");
}

test("customer-facing pages never show the former brand name", () => {
  for (const file of ["index.html", "admin.html"]) {
    assert.doesNotMatch(read(file), FORMER_NAME, file);
  }
});

test("website title, description and sharing metadata use the official name", () => {
  const html = read("index.html");
  assert.match(html, /<title>POP Power of Protein \| Eat Smart · Feel Great<\/title>/);
  assert.match(html, /<meta name="description" content="POP Power of Protein serves /);
  assert.match(html, /<meta name="application-name" content="POP Power of Protein">/);
  assert.match(html, /<meta property="og:site_name" content="POP Power of Protein">/);
  assert.match(html, /<meta property="og:title" content="POP Power of Protein \|/);
  assert.match(html, /<meta name="twitter:title" content="POP Power of Protein \|/);
});

test("the official name is spelled consistently, without a dash or brackets", () => {
  const html = read("index.html");
  assert.doesNotMatch(html, /POP\s*[–—-]\s*Power of Protein/);
  assert.doesNotMatch(html, /POP \(Power of Protein\)/);
  assert.ok(html.includes(`© ${OFFICIAL_NAME}`), "footer copyright");
  assert.ok(html.includes(`alt="${OFFICIAL_NAME}"`), "logo alt text");
});

test("the WhatsApp order message starts with the official brand heading", () => {
  const html = read("index.html");
  assert.ok(
    html.includes("const message=`*New order – POP Power of Protein*\\n`"),
    "WhatsApp order heading"
  );
});

test("the admin page keeps the short POP brand", () => {
  const html = read("admin.html");
  assert.match(html, /<title>POP Admin Sign In<\/title>/);
  assert.match(html, /<h1>POP Admin<\/h1>/);
});

// The WhatsApp checkout fallback must open a chat with POP's business number
// and carry the full order. This runs the real code from index.html in a
// sandbox with the browser parts stubbed out.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
// Temporary POP business number 9019762771 with country code 91.
const POP_WHATSAPP = "919019762771";
const PLACEHOLDER = "919999999999";

const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");

function extractWhatsAppCode() {
  const constMatch = html.match(/^const WA="(\d+)";$/m);
  assert.ok(constMatch, "index.html sets the WA constant exactly once");
  const start = html.indexOf("function placeOrderOnWhatsApp(){");
  assert.ok(start >= 0, "placeOrderOnWhatsApp exists");
  const end = html.indexOf("\nfunction ", start + 1);
  return { number: constMatch[1], code: `${constMatch[0]}\n${html.slice(start, end)}` };
}

function runWhatsAppCheckout({ cart, details, uncertain = false, confirmAnswer = true }) {
  const opened = [];
  const messages = [];
  const sandbox = {
    cart,
    checkoutSubmitting: false,
    checkoutUncertain: uncertain,
    checkoutDetails: () => details,
    setCheckoutMessage: (text) => messages.push(text),
    closeAll: () => {},
    toast: () => {},
    encodeURIComponent,
    window: {
      open: (url, target) => {
        opened.push({ url, target });
        return {};
      },
      confirm: () => confirmAnswer,
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(`${extractWhatsAppCode().code}\nplaceOrderOnWhatsApp();`, sandbox);
  return { opened, messages };
}

function decodeMessage(url) {
  const parsed = new URL(url);
  return { host: parsed.host, path: parsed.pathname, text: parsed.searchParams.get("text") };
}

const SAMPLE_CART = [
  {
    productId: "fruit-fusion",
    n: "Fruit Fusion Oats",
    q: 2,
    p: 179,
    options: [
      { group: "spread", name: "Peanut butter", price: 0 },
      { group: "addons", name: "Honey", price: 15 },
      { group: "addons", name: "Chocolate Syrup", price: 15 },
    ],
  },
  { productId: "plain", n: "Classic Protein Bowl", q: 1, p: 149, options: [] },
];

const PICKUP_DETAILS = {
  name: "Test Customer",
  phone: "9876543210",
  fulfillmentType: "pickup",
  address: "",
  preferredTime: "8:30 AM",
  notes: "",
};

test("the business WhatsApp number is set once and is POP's number", () => {
  const { number } = extractWhatsAppCode();
  assert.equal(number, POP_WHATSAPP);
  assert.equal(html.match(/const WA=/g).length, 1);
  assert.ok(!html.includes(PLACEHOLDER), "placeholder number is gone");
});

test("WhatsApp checkout opens a chat with POP's business number", () => {
  const { opened } = runWhatsAppCheckout({ cart: SAMPLE_CART, details: PICKUP_DETAILS });
  assert.equal(opened.length, 1);
  const { host, path: urlPath } = decodeMessage(opened[0].url);
  assert.equal(host, "wa.me");
  assert.equal(urlPath, `/${POP_WHATSAPP}`);
  assert.equal(opened[0].target, "_blank");
});

test("WhatsApp message lists items, quantities, add-ons, totals and customer details", () => {
  const { opened } = runWhatsAppCheckout({ cart: SAMPLE_CART, details: PICKUP_DETAILS });
  const { text } = decodeMessage(opened[0].url);
  const lines = text.split("\n");
  assert.equal(lines[0], "*New order – POP Power of Protein*");
  assert.equal(
    lines[1],
    "• 2 × Fruit Fusion Oats (Peanut butter, Add-on: Honey +₹15 each, Add-on: Chocolate Syrup +₹15 each) – ₹358",
  );
  assert.equal(lines[2], "• 1 × Classic Protein Bowl – ₹149");
  assert.equal(lines[3], "*Total: ₹507*");
  assert.ok(text.includes("\nName: Test Customer\n"));
  assert.ok(text.includes("\nMobile: 9876543210\n"), "customer's own number is kept");
  assert.ok(text.includes("\nType: Pickup\n"));
  assert.ok(!text.includes("Address:"));
  assert.ok(text.includes("\nTime: 8:30 AM\n"));
  assert.ok(text.endsWith("\nNotes: -"));
});

test("WhatsApp message includes the address for home delivery", () => {
  const { opened } = runWhatsAppCheckout({
    cart: SAMPLE_CART,
    details: { ...PICKUP_DETAILS, fulfillmentType: "delivery", address: "12 Test Street", notes: "Ring bell" },
  });
  const { path: urlPath, text } = decodeMessage(opened[0].url);
  assert.equal(urlPath, `/${POP_WHATSAPP}`);
  assert.ok(text.includes("\nType: Home delivery\nAddress: 12 Test Street\n"));
  assert.ok(text.endsWith("\nNotes: Ring bell"));
});

test("WhatsApp does not open if the customer declines the duplicate-order warning", () => {
  const { opened } = runWhatsAppCheckout({
    cart: SAMPLE_CART,
    details: PICKUP_DETAILS,
    uncertain: true,
    confirmAnswer: false,
  });
  assert.equal(opened.length, 0);
});

const ADDONS = Object.freeze({
  "Dry Fruits (1 Scoop)": 1000,
  Honey: 1500,
  "Chocolate Syrup": 1500,
  "Peanut Butter": 2000,
  "Chocolate Butter": 2000,
  "Protein Powder": 2000,
  "Yoga Bar Oats": 2000,
});

const PRODUCTS = Object.freeze({
  b1: { name: "Chickpea Delight", basePricePaise: 4900, optionGroups: ["addons"] },
  b2: { name: "Nutri Fusion", basePricePaise: 5900, optionGroups: ["addons"] },
  b3: { name: "Egg Power Bowl", basePricePaise: 6900, optionGroups: ["addons"] },
  s1: { name: "Energy Bite Sandwich", basePricePaise: 7900, optionGroups: ["addons"] },
  s2: { name: "Dry Fruit Crunch Sandwich", basePricePaise: 8900, optionGroups: ["addons"] },
  o1: { name: "Peanut Banana Oats", basePricePaise: 9900, optionGroups: ["addons"] },
  o2: { name: "Royal Harvest Oat", basePricePaise: 12900, optionGroups: ["addons"] },
  o3: {
    name: "Fruit Fusion",
    basePricePaise: 10900,
    optionGroups: ["addons", "spread", "sweetener"],
  },
});

const SINGLE_OPTIONS = Object.freeze({
  spread: Object.freeze({
    "Peanut Butter": 0,
    "Chocolate Butter": 0,
  }),
  sweetener: Object.freeze({
    Honey: 0,
    "Chocolate Syrup": 0,
  }),
});

const MAX_QUANTITY = 2147483647;
const MAX_PHONE_DIGITS = 15;

class OrderValidationError extends Error {
  constructor(message, code = "INVALID_ORDER") {
    super(message);
    this.name = "OrderValidationError";
    this.code = code;
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readOptionalText(value, field, maxLength) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") {
    throw new OrderValidationError(`${field} must be a string.`);
  }
  const text = value.trim();
  if (text.length > maxLength) {
    throw new OrderValidationError(`${field} is too long.`);
  }
  return text || null;
}

function validateOptions(product, rawOptions, itemIndex) {
  const options = rawOptions === undefined ? {} : rawOptions;
  if (!isRecord(options)) {
    throw new OrderValidationError(`Item ${itemIndex} options must be an object.`);
  }

  for (const key of Object.keys(options)) {
    if (!product.optionGroups.includes(key)) {
      throw new OrderValidationError(
        `Option group "${key}" is not available for item ${itemIndex}.`,
        "INVALID_CUSTOMISATION"
      );
    }
  }

  const customisations = {};
  let unitPricePaise = product.basePricePaise;

  const addons = options.addons === undefined ? [] : options.addons;
  if (!Array.isArray(addons)) {
    throw new OrderValidationError(`Item ${itemIndex} add-ons must be an array.`);
  }
  const selectedAddons = new Set();
  for (const addon of addons) {
    if (typeof addon !== "string" || !Object.hasOwn(ADDONS, addon)) {
      throw new OrderValidationError(
        `Item ${itemIndex} contains an unavailable add-on.`,
        "INVALID_ADDON"
      );
    }
    if (selectedAddons.has(addon)) {
      throw new OrderValidationError(
        `Item ${itemIndex} contains a duplicate add-on.`,
        "INVALID_ADDON"
      );
    }
    selectedAddons.add(addon);
    unitPricePaise += ADDONS[addon];
  }
  customisations.addons = [...selectedAddons];

  for (const group of ["spread", "sweetener"]) {
    if (!product.optionGroups.includes(group)) continue;
    const choices = SINGLE_OPTIONS[group];
    const selected = options[group] === undefined
      ? Object.keys(choices)[0]
      : options[group];
    if (typeof selected !== "string" || !Object.hasOwn(choices, selected)) {
      throw new OrderValidationError(
        `Item ${itemIndex} has an unavailable ${group} choice.`,
        "INVALID_CUSTOMISATION"
      );
    }
    customisations[group] = selected;
    unitPricePaise += choices[selected];
  }

  return { customisations, unitPricePaise };
}

function buildGuestOrder(input) {
  if (!isRecord(input)) {
    throw new OrderValidationError("Request body must be an object.");
  }
  if (!isRecord(input.customer)) {
    throw new OrderValidationError("Customer details are required.");
  }
  if (!isRecord(input.fulfillment)) {
    throw new OrderValidationError("Fulfillment details are required.");
  }

  const customerName = readOptionalText(input.customer.name, "Name", 120);
  if (!customerName) throw new OrderValidationError("Name is required.");

  if (typeof input.customer.phone !== "string") {
    throw new OrderValidationError("Phone number is required.");
  }
  const customerPhone = input.customer.phone.replace(/\D/g, "");
  if (customerPhone.length < 10 || customerPhone.length > MAX_PHONE_DIGITS) {
    throw new OrderValidationError(
      "Phone number must contain between 10 and 15 digits."
    );
  }

  if (typeof input.fulfillment.type !== "string") {
    throw new OrderValidationError("Fulfillment type is required.");
  }
  const fulfillmentValue = input.fulfillment.type.trim().toLowerCase();
  const fulfillmentType =
    fulfillmentValue === "pickup" ? "pickup" :
      fulfillmentValue === "home delivery" || fulfillmentValue === "delivery"
        ? "delivery"
        : null;
  if (!fulfillmentType) {
    throw new OrderValidationError("Fulfillment type must be pickup or delivery.");
  }

  const deliveryAddress = readOptionalText(
    input.fulfillment.address,
    "Delivery address",
    1000
  );
  if (fulfillmentType === "delivery" && !deliveryAddress) {
    throw new OrderValidationError(
      "Delivery address is required for home delivery."
    );
  }
  const preferredTime = readOptionalText(
    input.fulfillment.preferredTime,
    "Preferred time",
    120
  ) || "ASAP";
  const customerNotes = readOptionalText(input.notes, "Notes", 2000);

  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new OrderValidationError("At least one order item is required.");
  }

  let subtotalPaise = 0;
  const items = input.items.map((item, index) => {
    const itemIndex = index + 1;
    if (!isRecord(item)) {
      throw new OrderValidationError(`Item ${itemIndex} must be an object.`);
    }
    if (typeof item.productId !== "string" || !Object.hasOwn(PRODUCTS, item.productId)) {
      throw new OrderValidationError(
        `Item ${itemIndex} has an unavailable product.`,
        "INVALID_PRODUCT"
      );
    }
    if (
      !Number.isSafeInteger(item.quantity) ||
      item.quantity < 1 ||
      item.quantity > MAX_QUANTITY
    ) {
      throw new OrderValidationError(
        `Item ${itemIndex} quantity must be a positive whole number.`
      );
    }

    const product = PRODUCTS[item.productId];
    const { customisations, unitPricePaise } = validateOptions(
      product,
      item.options,
      itemIndex
    );
    const lineTotalPaise = unitPricePaise * item.quantity;
    if (!Number.isSafeInteger(lineTotalPaise)) {
      throw new OrderValidationError("Order total is too large.");
    }
    subtotalPaise += lineTotalPaise;
    if (!Number.isSafeInteger(subtotalPaise)) {
      throw new OrderValidationError("Order total is too large.");
    }

    return {
      productId: item.productId,
      itemName: product.name,
      quantity: item.quantity,
      unitPricePaise,
      lineTotalPaise,
      customisations,
    };
  });

  const paymentMethod =
    fulfillmentType === "pickup" ? "cash_on_pickup" : "online";
  const paymentStatus =
    fulfillmentType === "pickup" ? "cash_due" : "pending";

  return {
    customerName,
    customerPhone,
    fulfillmentType,
    deliveryAddress: fulfillmentType === "delivery" ? deliveryAddress : null,
    preferredTime,
    customerNotes,
    paymentMethod,
    paymentStatus,
    items,
    subtotalPaise,
    totalPaise: subtotalPaise,
  };
}

module.exports = {
  ADDONS,
  MAX_QUANTITY,
  OrderValidationError,
  PRODUCTS,
  buildGuestOrder,
};

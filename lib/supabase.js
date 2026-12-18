const { createClient } = require("@supabase/supabase-js");

class SupabaseConfigurationError extends Error {
  constructor(message) {
    super(message);
    this.name = "SupabaseConfigurationError";
    this.code = "SUPABASE_CONFIGURATION_ERROR";
  }
}

function getSupabaseUrl() {
  const url = process.env.SUPABASE_URL;
  if (!url) {
    throw new SupabaseConfigurationError("SUPABASE_URL must be configured.");
  }

  try {
    const parsedUrl = new URL(url);
    const isLocalHttp =
      parsedUrl.protocol === "http:" &&
      ["localhost", "127.0.0.1"].includes(parsedUrl.hostname);
    if (parsedUrl.protocol !== "https:" && !isLocalHttp) {
      throw new Error("Unsupported protocol");
    }
  } catch {
    throw new SupabaseConfigurationError("SUPABASE_URL must be a valid HTTPS URL.");
  }

  return url;
}

function getSupabaseConfig() {
  const url = getSupabaseUrl();
  const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!publishableKey) {
    throw new SupabaseConfigurationError(
      "SUPABASE_PUBLISHABLE_KEY must be configured."
    );
  }

  return { url, publishableKey };
}

function createSupabaseClient() {
  const { url, publishableKey } = getSupabaseConfig();
  return createClient(url, publishableKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}

function createSupabaseUserClient(accessToken) {
  if (typeof accessToken !== "string" || accessToken.length === 0) {
    throw new TypeError("An access token is required.");
  }

  const { url, publishableKey } = getSupabaseConfig();
  return createClient(url, publishableKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
  });
}

module.exports = {
  SupabaseConfigurationError,
  getSupabaseUrl,
  createSupabaseClient,
  createSupabaseUserClient,
  getSupabaseConfig,
};

const {
  SupabaseConfigurationError,
  createSupabaseClient,
} = require("../lib/supabase");

module.exports = function health(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    createSupabaseClient();
    return res.status(200).json({
      status: "ok",
      supabase: "configured",
      databaseChecked: false,
    });
  } catch (error) {
    if (error instanceof SupabaseConfigurationError) {
      return res.status(503).json({
        status: "error",
        supabase: "not_configured",
      });
    }
    throw error;
  }
};

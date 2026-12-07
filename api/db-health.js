const { SupabaseConfigurationError } = require("../lib/supabase");
const { createSupabaseAdminClient } = require("../lib/supabase-admin");

module.exports = async function dbHealth(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Method not allowed" });
  }

  let supabase;
  try {
    supabase = createSupabaseAdminClient();
  } catch (error) {
    if (error instanceof SupabaseConfigurationError) {
      return res.status(503).json({
        status: "error",
        supabase: "not_configured",
        databaseChecked: false,
        error: "SUPABASE_NOT_CONFIGURED",
      });
    }

    return res.status(503).json({
      status: "error",
      supabase: "unavailable",
      databaseChecked: false,
      error: "SUPABASE_CLIENT_ERROR",
    });
  }

  try {
    const { error } = await supabase
      .from("customers")
      .select("id")
      .limit(0);

    if (error) {
      const diagnostic = {
        code: error.code,
      };
      if (error.status !== undefined) {
        diagnostic.status = error.status;
      }
      console.error("Supabase database health query failed:", diagnostic);

      return res.status(503).json({
        status: "error",
        supabase: "configured",
        databaseChecked: true,
        error: "DATABASE_CHECK_FAILED",
      });
    }

    return res.status(200).json({
      status: "ok",
      supabase: "configured",
      databaseChecked: true,
      database: "reachable",
    });
  } catch (error) {
    console.error("Supabase database health query threw:", {
      name: error instanceof Error ? error.name : "UnknownError",
    });

    return res.status(503).json({
      status: "error",
      supabase: "configured",
      databaseChecked: true,
      error: "DATABASE_CHECK_FAILED",
    });
  }
};

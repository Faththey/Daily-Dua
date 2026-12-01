
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/db-test") {
      if (!env.DB) {
        return Response.json(
          { error: "D1 database binding not found" },
          { status: 500 }
        );
      }

      try {
        const result = await env.DB
          .prepare("SELECT 1 AS connected")
          .first();

        return Response.json({
          success: true,
          database: "Connected",
          result
        });
      } catch (error) {
        return Response.json(
          { error: "Database connection failed" },
          { status: 500 }
        );
      }
    }

    return env.ASSETS.fetch(request);
  }
};

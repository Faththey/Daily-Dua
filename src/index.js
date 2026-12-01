
function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    }
  });
}

async function authorized(request, env) {
  const token = request.headers.get("Authorization") || "";
  const encoder = new TextEncoder();

  const a = new Uint8Array(await crypto.subtle.digest(
    "SHA-256", encoder.encode(token)
  ));

  const b = new Uint8Array(await crypto.subtle.digest(
    "SHA-256", encoder.encode("Bearer " + env.SYNC_SECRET)
  ));

  let difference = 0;
  for (let i = 0; i < a.length; i++) {
    difference |= a[i] ^ b[i];
  }

  return difference === 0;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/db-test") {
      try {
        const result = await env.DB
          .prepare("SELECT 1 AS connected")
          .first();

        return json({
          success: true,
          database: "Connected",
          result
        });
      } catch {
        return json({
          error: "Database connection failed"
        }, 500);
      }
    }

    if (url.pathname === "/api/items") {
      if (!env.SYNC_SECRET) {
        return json({
          error: "Sync secret not configured"
        }, 503);
      }

      if (!(await authorized(request, env))) {
        return json({ error: "Unauthorized" }, 401);
      }

      try {
        if (request.method === "GET") {
          const { results } = await env.DB.prepare(
            "SELECT * FROM dua_items ORDER BY updated_at"
          ).all();

          return json({
            success: true,
            items: results.map(row => ({
              id: row.id,
              data: JSON.parse(row.data),
              revision: row.revision,
              deleted: Boolean(row.deleted),
              updated_at: row.updated_at
            }))
          });
        }

        if (request.method === "POST") {
          const text = await request.text();

          if (text.length > 1500000) {
            return json({ error: "Record too large" }, 413);
          }

          let body;
          try {
            body = JSON.parse(text);
          } catch {
            return json({ error: "Invalid JSON" }, 400);
          }

          if (!body || typeof body !== "object") {
            return json({ error: "Invalid record" }, 400);
          }

          const { id, data, revision, deleted } = body;

          if (
            typeof id !== "string" ||
            !/^[a-zA-Z0-9_-]{1,100}$/.test(id) ||
            !Number.isSafeInteger(revision) ||
            revision < 0 ||
            typeof deleted !== "boolean"
          ) {
            return json({ error: "Invalid record" }, 400);
          }

          if (!deleted && (
            !data ||
            typeof data.name !== "string" ||
            !data.name.trim() ||
            !["AM", "PM", "GEN"].includes(data.cat) ||
            typeof data.done !== "boolean" ||
            typeof data.on !== "boolean" ||
            typeof data.img !== "string" ||
            typeof data.link !== "string" ||
            (data.img && !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(data.img)) ||
            (data.link && !/^https?:\/\//i.test(data.link))
          )) {
            return json({ error: "Invalid item data" }, 400);
          }

          const payload = JSON.stringify(
            deleted ? {} : {
              id,
              name: data.name,
              cat: data.cat,
              done: data.done,
              on: data.on,
              img: data.img,
              link: data.link,
              doneDate: typeof data.doneDate === "string"
                ? data.doneDate : ""
            }
          );

          const now = Date.now();
          let result;

          if (revision === 0) {
            result = await env.DB.prepare(`
              INSERT INTO dua_items
                (id, data, revision, deleted, updated_at)
              VALUES (?, ?, 1, ?, ?)
              ON CONFLICT(id) DO NOTHING
            `).bind(
              id, payload, deleted ? 1 : 0, now
            ).run();
          } else {
            result = await env.DB.prepare(`
              UPDATE dua_items
              SET data = ?,
                  revision = revision + 1,
                  deleted = ?,
                  updated_at = ?
              WHERE id = ? AND revision = ?
            `).bind(
              payload,
              deleted ? 1 : 0,
              now,
              id,
              revision
            ).run();
          }

          if (result.meta.changes === 0) {
            return json({
              error: "Sync conflict"
            }, 409);
          }

          return json({
            success: true,
            revision: revision + 1,
            updated_at: now
          });
        }

        return json({ error: "Method not allowed" }, 405);

      } catch {
        return json({
          error: "Database operation failed"
        }, 500);
      }
    }

    if (url.pathname.startsWith("/api/")) {
      return json({ error: "Not found" }, 404);
    }

    return env.ASSETS.fetch(request);
  }
};

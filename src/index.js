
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

    // Shared filter selections: stored in the existing D1 table, no migration needed.
    if (url.pathname === "/api/preferences") {
      if (!env.SYNC_SECRET) return json({error:"Sync secret not configured"},503);
      if (!(await authorized(request,env))) return json({error:"Unauthorized"},401);
      try {
        const id = "daily-dua-settings-v1";
        if (request.method === "GET") {
          const row = await env.DB.prepare("SELECT data,revision FROM dua_items WHERE id = ?").bind(id).first();
          return json({success:true,preferences:row ? {...JSON.parse(row.data), revision:row.revision} : null});
        }
        if (request.method === "POST") {
          const body = await request.json();
          const sel=body?.sel;
          if (!Number.isSafeInteger(body?.revision) || body.revision<0 ||
              !sel || typeof sel!=="object" || Array.isArray(sel) ||
              !["AM","PM","GEN"].every(c=>typeof sel[c]==="boolean")) {
            return json({error:"Invalid preferences"},400);
          }
          const data=JSON.stringify({sel:{AM:sel.AM,PM:sel.PM,GEN:sel.GEN}});
          const rev=body.revision, now=Date.now();
          const result=rev===0 ? await env.DB.prepare(
            "INSERT INTO dua_items (id,data,revision,deleted,updated_at) VALUES (?,?,1,0,?) ON CONFLICT(id) DO NOTHING"
          ).bind(id,data,now).run() : await env.DB.prepare(
            "UPDATE dua_items SET data=?, revision=revision+1, updated_at=? WHERE id=? AND revision=?"
          ).bind(data,now,id,rev).run();
          if (!result.meta.changes) return json({error:"Sync conflict"},409);
          return json({success:true,revision:rev+1});
        }
        return json({error:"Method not allowed"},405);
      } catch {return json({error:"Preferences operation failed"},500);}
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
            "SELECT * FROM dua_items WHERE id != 'daily-dua-settings-v1' ORDER BY updated_at"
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

          // Accept the multi-category format used by the current Daily Dua UI.
          // Existing single-category records remain readable without migration.
          let item = {};
          if (!deleted) {
            const categories = ["AM", "PM", "GEN"];
            const validImage = img => typeof img === "string" &&
              /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(img);
            const validLink = link => typeof link === "string" &&
              /^https?:\/\//i.test(link);

            if (!data || typeof data !== "object" || Array.isArray(data) ||
                typeof data.name !== "string" || !data.name.trim() ||
                typeof data.on !== "boolean" ||
                !Array.isArray(data.cats) || !data.cats.length ||
                data.cats.some(c => !categories.includes(c)) ||
                new Set(data.cats).size !== data.cats.length ||
                !data.doneMap || typeof data.doneMap !== "object" ||
                Array.isArray(data.doneMap) ||
                Object.entries(data.doneMap).some(([c, date]) =>
                  !categories.includes(c) || typeof date !== "string" ||
                  !/^\d{4}-\d{1,2}-\d{1,2}$/.test(date)) ||
                !Array.isArray(data.imgs) || !data.imgs.every(validImage) ||
                !Array.isArray(data.links) || !data.links.every(validLink) ||
                (data.ord != null && !Number.isFinite(data.ord)) ||
                (data.rems != null && (!Array.isArray(data.rems) ||
                  !data.rems.every(t => typeof t === "string" && /^\d\d:\d\d$/.test(t))))) {
              return json({ error: "Invalid item data" }, 400);
            }

            item = {
              id,
              name: data.name,
              cats: data.cats,
              doneMap: data.doneMap,
              on: data.on,
              imgs: data.imgs,
              links: data.links
            };
            if (data.ord != null) item.ord = data.ord;
            if (data.rems != null) item.rems = data.rems;
          }
          const payload = JSON.stringify(item);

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

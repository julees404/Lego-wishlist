// Lego wishlist API — one Netlify Function that handles everything under /api/*
//   GET    /api/list              public: wanted sets for the share page; with password: everything
//   PUT    /api/list              save the list (password)
//   POST   /api/login             check the password
//   PUT    /api/photo/:id         upload a photo (password)
//   GET    /api/photo/:id         show a photo (public)
//   DELETE /api/photo/:id         remove a photo (password)
//   GET    /api/brickdepot?url=…  read a brickdepot.ro set page (password)
import { getStore } from "@netlify/blobs";

export const config = { path: "/api/*" };

const data = () => getStore({ name: "wishlist", consistency: "strong" });
const photos = () => getStore({ name: "photos", consistency: "strong" });
const EMPTY = { sets: [], share: { name: "My Lego wishlist", notes: false, prio: true } };

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

function password() {
  return (globalThis.Netlify?.env?.get?.("EDIT_PASSWORD") ?? process.env.EDIT_PASSWORD ?? "").trim();
}
function isEditor(req) {
  const expected = password();
  const given = (req.headers.get("x-edit-password") || "").trim();
  if (!expected || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

export default async (req) => {
  const url = new URL(req.url);
  const parts = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean);
  const [route, id] = parts;
  const method = req.method;

  if (!password()) return json({ error: "The app isn't set up yet: add an EDIT_PASSWORD environment variable in Netlify, then redeploy." }, 500);

  try {
    // ---- login ----
    if (route === "login" && method === "POST") {
      return isEditor(req) ? json({ ok: true }) : json({ error: "Wrong password." }, 401);
    }

    // ---- list ----
    if (route === "list" && method === "GET") {
      const state = (await data().get("state", { type: "json" })) || EMPTY;
      state.share = { ...EMPTY.share, ...(state.share || {}) };
      if (isEditor(req)) return json(state);
      const sets = state.sets
        .filter((s) => !s.owned)
        .map(({ num, name, theme, pieces, priority, url, photo, notes }) => ({
          num, name, theme, pieces, url, photo,
          priority: state.share.prio ? priority : undefined,
          notes: state.share.notes ? notes : undefined,
        }));
      return json({ sets, share: state.share });
    }
    if (route === "list" && method === "PUT") {
      if (!isEditor(req)) return json({ error: "Log in to make changes." }, 401);
      const body = await req.json();
      if (!body || !Array.isArray(body.sets)) return json({ error: "That isn't a wishlist." }, 400);
      const clean = {
        sets: body.sets.slice(0, 2000).map((s) => ({
          id: String(s.id || "").slice(0, 40),
          added: Number(s.added) || Date.now(),
          owned: !!s.owned,
          num: String(s.num || "").slice(0, 20),
          name: String(s.name || "").slice(0, 200),
          theme: String(s.theme || "").slice(0, 80),
          pieces: s.pieces === "" || s.pieces == null ? "" : Number(s.pieces) || "",
          priority: ["high", "medium", "low"].includes(s.priority) ? s.priority : "medium",
          url: String(s.url || "").slice(0, 500),
          notes: String(s.notes || "").slice(0, 2000),
          photo: String(s.photo || "").startsWith("/api/photo/") || /^https:\/\//.test(s.photo || "") ? String(s.photo).slice(0, 500) : "",
        })),
        share: {
          name: String(body.share?.name || EMPTY.share.name).slice(0, 80),
          notes: !!body.share?.notes,
          prio: body.share?.prio !== false,
        },
      };
      await data().setJSON("state", clean);
      return json({ ok: true });
    }

    // ---- photos ----
    if (route === "photo" && id) {
      const key = id.replace(/[^a-zA-Z0-9_-]/g, "");
      if (method === "GET") {
        const res = await photos().getWithMetadata(key, { type: "arrayBuffer" });
        if (!res) return new Response("Not found", { status: 404 });
        return new Response(res.data, {
          headers: { "content-type": res.metadata?.type || "image/jpeg", "cache-control": "public, max-age=31536000, immutable" },
        });
      }
      if (!isEditor(req)) return json({ error: "Log in to make changes." }, 401);
      if (method === "PUT") {
        const type = req.headers.get("content-type") || "image/jpeg";
        if (!type.startsWith("image/")) return json({ error: "Photos must be images." }, 400);
        const buf = await req.arrayBuffer();
        if (buf.byteLength > 4 * 1024 * 1024) return json({ error: "That photo is too big. Use one under 4 MB." }, 413);
        await photos().set(key, buf, { metadata: { type } });
        return json({ ok: true, photo: `/api/photo/${key}` });
      }
      if (method === "DELETE") {
        await photos().delete(key);
        return json({ ok: true });
      }
    }

    // ---- Brick Depot ----
    if (route === "brickdepot" && method === "GET") {
      if (!isEditor(req)) return json({ error: "Log in to add sets." }, 401);
      const target = url.searchParams.get("url") || "";
      let page;
      try { page = new URL(target); } catch { return json({ error: "That isn't a link." }, 400); }
      if (!/(^|\.)brickdepot\.ro$/i.test(page.hostname)) return json({ error: "Only brickdepot.ro links are supported." }, 400);

      const res = await fetch(page.href, { headers: { "user-agent": "Mozilla/5.0 (Lego wishlist)", "accept-language": "ro,en;q=0.8" } });
      if (!res.ok) return json({ error: `Brick Depot answered with error ${res.status}.` }, 502);
      const html = await res.text();
      const details = parseBrickDepot(html);
      if (!details.num && !details.name) return json({ error: "That page doesn't look like a set page." }, 422);

      // Copy the set photo into our own storage so it never disappears
      details.photo = "";
      const imgUrl = findImage(html, page, details.num);
      if (imgUrl) {
        try {
          const img = await fetch(imgUrl, { headers: { "user-agent": "Mozilla/5.0 (Lego wishlist)", referer: page.href } });
          const type = img.headers.get("content-type") || "";
          if (img.ok && type.startsWith("image/")) {
            const buf = await img.arrayBuffer();
            if (buf.byteLength < 4 * 1024 * 1024) {
              const key = `bd-${details.num || "set"}-${Date.now().toString(36)}`;
              await photos().set(key, buf, { metadata: { type } });
              details.photo = `/api/photo/${key}`;
            }
          }
        } catch { /* photo is optional */ }
      }
      return json(details);
    }

    return json({ error: "Not found." }, 404);
  } catch (err) {
    console.error(err);
    return json({ error: "Something went wrong on the server. Try again in a minute." }, 500);
  }
};

// ---------- Brick Depot page reading ----------
function decode(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&nbsp;/g, " ").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&icirc;/g, "î").replace(/&Icirc;/g, "Î").replace(/&acirc;/g, "â").replace(/&Acirc;/g, "Â")
    .replace(/&amp;/g, "&");
}
function meta(html, prop) {
  const re = new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]*>`, "i");
  const tag = (html.match(re) || [])[0];
  return tag ? decode((tag.match(/content=["']([^"']*)["']/i) || [])[1] || "") : "";
}
function toText(html) {
  return decode(
    html
      .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|h\d|li|span|a|section|article|header|td|tr|strong|b|label)>/gi, "$&\n")
      .replace(/<[^>]+>/g, " ")
  )
    .split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
}
function parseBrickDepot(html) {
  const text = toText(html);
  const lines = text.split("\n");
  const num =
    (text.match(/Cod:\s*(\d{3,7})/) || html.match(/products_model=(\d{3,7})/) || [])[1] || "";

  // Theme: text right before "Cod:" ("Ideas Cod: 21375"), or the breadcrumb
  const c = lines.findIndex((l) => /Cod:\s*\d/.test(l));
  let theme = c >= 0 ? lines[c].replace(/Cod:.*$/, "").trim() : "";
  if (!theme && c > 0) theme = lines[c - 1];
  const b = lines.findIndex((l) => /^Pagina principal[ăa]$/i.test(l));
  if (!theme && b >= 0) theme = lines[b + 1] || "";
  theme = theme.replace(/^LEGO\s+/i, "").replace(/®/g, "").trim();

  // Name: the <h1>, else the page title without "LEGO <theme>" and the shop name
  let name = decode(((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
  if (!name) {
    const title = meta(html, "og:title") || decode((html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || "");
    name = title.split("|")[0].replace(/^LEGO\s+/i, "").replace(new RegExp("^" + theme.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s+", "i"), "").trim();
  }

  const pieces = Number(((text.match(/(\d[\d.,]*)\s*\n?\s*Piese\b/) || [])[1] || "").replace(/[.,]/g, "")) || "";
  return { num, name, theme, pieces };
}
function findImage(html, page, num) {
  const abs = (u) => { try { return new URL(decode(u), page).href; } catch { return ""; } };
  const og = meta(html, "og:image");
  if (og) return abs(og);
  const imgs = [...html.matchAll(/<img[^>]+(?:data-src|src)=["']([^"']+)["']/gi)].map((m) => m[1]);
  const pick = imgs.find((u) => num && u.includes(num) && /\.(jpe?g|png|webp)/i.test(u)) || imgs.find((u) => /\/images\/.+\.(jpe?g|png|webp)/i.test(u));
  return pick ? abs(pick) : "";
}


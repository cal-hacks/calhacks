// Vercel function behind /plan/<token>. Chat apps don't run JavaScript when
// they make a link preview, so this puts the plan's title and options in the
// page's head, then serves the same app as every other address. If anything
// goes wrong the page still loads, just with a plain preview.

const escape = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The app's page with a preview of `plan` (null: a general one). */
export function withPreview(html, plan, origin) {
  const title = plan
    ? { open: `${plan.title}: which works for you?`, confirmed: `It's a plan: ${plan.title}`, cancelled: `Called off: ${plan.title}` }[plan.status]
    : "A plan on Waggle";
  const won = plan?.options.find((o) => o.won);
  const text = !plan || plan.status === "cancelled"
    ? "Waggle helps friends who moved apart actually get together."
    : won ? won.label : plan.options.map((o) => o.label).join(" or ");
  const tags = [
    ["og:type", "website"], ["og:site_name", "Waggle"], ["og:title", title], ["og:description", text], ["og:image", `${origin}/icon-512.png`],
  ].map(([k, v]) => `<meta property="${k}" content="${escape(v)}" />`);
  // Only people with the link should find it.
  tags.push('<meta name="twitter:card" content="summary" />', '<meta name="robots" content="noindex" />');
  // Functions, so a "$&" in a plan isn't treated as a pattern.
  return html
    .replace(/<title>.*?<\/title>/s, () => `<title>${escape(title)}</title>`)
    .replace("</head>", () => `${tags.join("\n    ")}\n  </head>`);
}

async function planFor(token) {
  const url = process.env.VITE_SUPABASE_URL;
  const key = process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key || !/^[0-9a-f]{32}$/.test(token)) return null;
  try {
    const r = await fetch(`${url}/rest/v1/rpc/shared_plan`, {
      method: "POST",
      headers: { apikey: key, "Content-Type": "application/json" },
      body: JSON.stringify({ p_token: token }),
      signal: AbortSignal.timeout(3000),
    });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

export async function GET(request) {
  const { origin, searchParams } = new URL(request.url);
  const [page, plan] = await Promise.all([fetch(`${origin}/index.html`), planFor(searchParams.get("token") ?? "")]);
  if (!page.ok) return new Response("Try again in a moment.", { status: 502 });
  return new Response(withPreview(await page.text(), plan, origin), {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" },
  });
}

// Deno Deploy (cron needs --unstable-cron locally).
// Env: SUPABASE_URL SUPABASE_SERVICE_ROLE_KEY BASE_URL FEE_ZMW FLW_SECRET_KEY
//      FLW_WEBHOOK_HASH WA_TOKEN WA_PHONE_ID WA_APP_SECRET WA_VERIFY_TOKEN ANTHROPIC_API_KEY
// WhatsApp templates (language "en", must be approved by Meta):
//   onboarding_start: "Payment received. Reply YES to set up your shop."
//   daily_post: image header; "Today's post: {{1}} Forward it to your Status."
//   renew: "Your plan has ended. Renew here: {{1}} Daily posts resume after payment."
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const env = (k: string) => Deno.env.get(k)!;
const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));
const BASE = env("BASE_URL");
const today = () => new Date(Date.now() + 2 * 3600e3).toISOString().slice(0, 10); // Lusaka
const intl = (p: string) => {
  const d = p.replace(/\D/g, "").replace(/^0/, "260");
  return /^260\d{9}$/.test(d) ? d : null;
};
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const html = (body: string, status = 200) => new Response(
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>:root{color-scheme:light dark}body{font:1rem/1.5 system-ui;max-width:28rem;margin:auto;padding:1rem}
img{width:100%;border-radius:12px}input,select,button,a.b{font:inherit;display:block;box-sizing:border-box;width:100%;padding:.7rem;margin:.5rem 0;border-radius:8px}
input[type=checkbox]{display:inline;width:auto}a.b,button{background:#0b6b57;color:#fff;border:0;text-align:center;text-decoration:none}</style>${body}`,
  { status, headers: { "content-type": "text/html; charset=utf-8" } });

// Price is optional: parsing never throws and never returns NaN.
const NUM = String.raw`(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)`;
const PRICE = [
  String.raw`(?<![a-z0-9])(?:ZMW|K)\s?${NUM}(?![a-z0-9])`,           // K350, ZMW 350
  String.raw`(?<![a-z0-9.])${NUM}\s?(?:ZMW|K(?!\s*gold))(?![a-z0-9])`, // 350 ZMW, 350K
  String.raw`(?:\s+[-–—]|[,:@])\s*${NUM}\s*$`,                      // Dress - 350
  String.raw`(?:^|\s+)(?=\d{3}|\d,)${NUM}\s*$`,                     // Dress 350
].map((p) => new RegExp(p, "i"));

function parseCaption(caption) {
  let name = (caption ?? "").trim(), price = null;
  for (const re of PRICE) {
    const hit = name.match(re);
    if (!hit) continue;
    const value = Number(hit[1].replace(/,/g, ""));
    if (Number.isFinite(value) && value > 0) price = value;
    name = name.replace(hit[0], " ");
    break;
  }
  name = name.replace(/\s+/g, " ").replace(/^[\s,:@–—-]+|[\s,:@–—-]+$/g, "");
  return { name: name || "New Arrival", price };
}
const priceLabel = (price) => price == null ? "DM for price" : `K${price}`;

// WhatsApp
async function wa(to: string, msg: object) {
  const r = await fetch(`https://graph.facebook.com/v23.0/${env("WA_PHONE_ID")}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env("WA_TOKEN")}`, "content-type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to, ...msg }),
  });
  if (!r.ok) console.error("WhatsApp", await r.text());
  return r.ok;
}
const say = (to: string, body: string) => wa(to, { type: "text", text: { body } });
const template = (to: string, name: string, text?: string, image?: string) =>
  wa(to, { type: "template", template: { name, language: { code: "en" }, components: [
    ...(image ? [{ type: "header", parameters: [{ type: "image", image: { link: image } }] }] : []),
    ...(text ? [{ type: "body", parameters: [{ type: "text", text }] }] : []),
  ] } });

async function invite(m: any) {
  if (m.step === "start" && !m.invited && await template(m.wa, "onboarding_start"))
    await db.from("merchants").update({ invited: true }).eq("id", m.id);
}

// Subscription payment (app owner's money only)
async function subscribe(req: Request) {
  const f = await req.formData();
  const phone = intl(String(f.get("phone"))), whatsapp = intl(String(f.get("whatsapp")));
  const network = String(f.get("network")), email = String(f.get("email"));
  if (!phone || !whatsapp || !f.get("consent")) return html("Check your numbers and tick the box.", 400);
  const { data: p, error } = await db.from("payments")
    .insert({ wa: whatsapp, amount: Number(env("FEE_ZMW")) }).select().single();
  if (error) return html("Could not start. Try again.", 500);
  const r = await fetch("https://api.flutterwave.com/v3/charges?type=mobile_money_zambia", {
    method: "POST",
    headers: { Authorization: `Bearer ${env("FLW_SECRET_KEY")}`, "content-type": "application/json" },
    body: JSON.stringify({ tx_ref: p.tx_ref, amount: p.amount, currency: "ZMW",
      network, phone_number: "0" + phone.slice(3), email }),
  }).then((x) => x.json());
  const url = r.meta?.authorization?.redirect;
  return url ? Response.redirect(url, 303) : html(esc(r.message ?? "Payment did not start."), 502);
}

async function paymentWebhook(req: Request) {
  if (req.headers.get("verif-hash") !== env("FLW_WEBHOOK_HASH"))
    return new Response("unauthorized", { status: 401 });
  const { data } = await req.json();
  const v = await fetch(`https://api.flutterwave.com/v3/transactions/${Number(data?.id)}/verify`,
    { headers: { Authorization: `Bearer ${env("FLW_SECRET_KEY")}` } }).then((x) => x.json());
  const t = v.data;
  if (t?.status !== "successful" || t.currency !== "ZMW") return new Response("ignored");
  const { data: rows, error } = await db.rpc("activate",
    { p_ref: t.tx_ref, p_amount: t.amount, p_gateway: String(t.id) });
  if (error) return new Response("retry", { status: 500 });
  if (rows?.[0]) await invite(rows[0]);
  return new Response("ok");
}

// Onboarding agent: one question per step
const ask: Record<string, string> = {
  name: "What is your shop or business name?",
  sells: "What do you sell?",
  tone: "What caption style do you like? For example: friendly, classy or bold.",
  pay: "What payment details should buyers see? For example: Airtel Money 097..., name.",
  contact: "Which WhatsApp number should buyers message to order?",
  photos: "Send 3 or 4 product photos. Add a caption like: Ankara dress, 350",
};
const order = ["start", "name", "sells", "tone", "pay", "contact", "photos", "done"];

async function onMessage(msg: any) {
  const { data: m } = await db.from("merchants").select().eq("wa", msg.from).maybeSingle();
  const text: string = msg.text?.body?.trim() ?? "";
  if (!m) return say(msg.from, `Subscribe first: ${BASE}`);
  if (text.toUpperCase() === "RENEW" || new Date(m.subscription_expires_at) <= new Date())
    return say(m.wa, `Renew here: ${BASE}`);
  if (msg.type === "image" && ["photos", "done"].includes(m.step)) return addPhoto(m, msg.image);
  if (m.step === "photos" || m.step === "done") return say(m.wa, "Send a product photo with: name, price");

  const change: Record<string, unknown> = {};
  if (m.step !== "start") {
    if (!text || text.length > 200) return say(m.wa, "Please reply with a short text. " + ask[m.step]);
    if (m.step === "contact") {
      change.contact = intl(text);
      if (!change.contact) return say(m.wa, "Use a number like 0971234567.");
    } else change[m.step === "pay" ? "pay_details" : m.step] = text;
    if (m.step === "name") change.slug =
      (text.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 30) || "shop") +
      "-" + crypto.randomUUID().slice(0, 4);
  }
  change.step = order[order.indexOf(m.step) + 1];
  const { error } = await db.from("merchants").update(change).eq("id", m.id);
  if (error) throw error;
  return say(m.wa, ask[change.step as string]);
}

async function addPhoto(m: any, image: { id: string; caption?: string }) {
  const since = `${today()}T00:00:00+02:00`;
  const count = async (from?: string) => {
    let q = db.from("products").select("id", { count: "exact", head: true }).eq("merchant_id", m.id);
    if (from) q = q.gte("created_at", from);
    return (await q).count ?? 0;
  };
  if (await count(since) >= 10) return say(m.wa, "Daily limit of 10 photos reached. Send more tomorrow.");
  const auth = { headers: { Authorization: `Bearer ${env("WA_TOKEN")}` } };
  const meta = await fetch(`https://graph.facebook.com/v23.0/${image.id}`, auth).then((x) => x.json());
  const file = await fetch(meta.url, auth);
  const path = `${m.id}/${image.id}.jpg`;
  const up = await db.storage.from("photos").upload(path, await file.arrayBuffer(),
    { contentType: meta.mime_type, upsert: true });
  if (up.error) throw up.error;
  const { error } = await db.from("products").insert({ merchant_id: m.id,
    image_url: db.storage.from("photos").getPublicUrl(path).data.publicUrl,
    ...parseCaption(image.caption) });
  if (error) throw error;
  const n = await count();
  if (m.step === "photos" && n >= 3) {
    await db.from("merchants").update({ step: "done" }).eq("id", m.id);
    return say(m.wa, `Your shop is live: ${BASE}/${m.slug}`);
  }
  return say(m.wa, m.step === "done" ? "Added to your shop." : `Saved ${n} of 3.`);
}

async function whatsappWebhook(req: Request) {
  const raw = await req.text();
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env("WA_APP_SECRET")),
    { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const hex = req.headers.get("x-hub-signature-256")?.slice(7) ?? "";
  const sig = new Uint8Array((hex.match(/../g) ?? []).map((h) => parseInt(h, 16)));
  if (!await crypto.subtle.verify("HMAC", key, sig, new TextEncoder().encode(raw)))
    return new Response("unauthorized", { status: 401 });
  for (const e of JSON.parse(raw).entry ?? [])
    for (const c of e.changes ?? [])
      for (const msg of c.value.messages ?? []) {
        if ((await db.from("inbox").insert({ id: msg.id })).error) continue;
        try { await onMessage(msg); } catch (err) {
          console.error(err);
          await db.from("inbox").delete().eq("id", msg.id);
          return new Response("retry", { status: 500 });
        }
      }
  return new Response("ok");
}

// Public shop page
async function shop(slug: string) {
  const { data: m } = await db.from("merchants").select().eq("slug", slug).eq("step", "done").maybeSingle();
  if (!m) return html("Shop not found", 404);
  const { data: items } = await db.from("products").select().eq("merchant_id", m.id)
    .order("created_at", { ascending: false });
  return html(`<title>${esc(m.name)}</title><h1>${esc(m.name)}</h1><p>Pay the seller directly: ${esc(m.pay_details)}</p>` +
    (items ?? []).map((p) => `<img src="${esc(p.image_url)}" alt="${esc(p.name)}" loading="lazy">
<h2>${esc(p.name)} · ${priceLabel(p.price)}</h2><a class="b" href="https://wa.me/${m.contact}?text=${
      encodeURIComponent(`Hello, I want to order: ${p.name}`)}">Order / Pay Merchant on WhatsApp</a>`).join(""));
}

// Daily scheduler
// Strips code fences and pulls out the JSON object. Returns null if unusable.
function captionFromAI(raw: string): string | null {
  try {
    const clean = raw.replace(/```(?:json)?/gi, "");
    const data = JSON.parse(clean.slice(clean.indexOf("{"), clean.lastIndexOf("}") + 1));
    return typeof data.caption === "string" && data.caption.trim() ? data.caption.trim() : null;
  } catch {
    return null;
  }
}

async function caption(m: any, p: any) {
  let text: string | null = null, raw = "";
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: AbortSignal.timeout(20_000),
      headers: { "x-api-key": env("ANTHROPIC_API_KEY"), "anthropic-version": "2023-06-01",
        "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 300,
        system: 'Write one short WhatsApp sales caption. Do not mention a price. Invent no discounts, stock levels or claims. Return only JSON: {"caption": string}',
        messages: [{ role: "user", content: JSON.stringify({ shop: m.name, sells: m.sells,
          tone: m.tone, item: p.name, date: today() }) }] }),
    });
    raw = await res.text();
    if (res.ok) {
      raw = JSON.parse(raw).content.find((c: any) => c.type === "text").text;
      text = captionFromAI(raw);
    }
  } catch (err) {
    console.error("AI request failed", err);
  }
  if (!text) console.error("Using default caption. Raw AI response:", raw);
  // Price, payment details and link are added in code, so they are always right.
  const tail = ` ${p.name}: ${priceLabel(p.price)}. Pay: ${m.pay_details} ${BASE}/${m.slug}`;
  const lead = text ?? `New from ${m.name}!`;
  return (lead.slice(0, Math.max(0, 900 - tail.length)) + tail).replace(/\s+/g, " ");
}

async function daily() {
  const { data: all } = await db.from("merchants").select().eq("subscription_status", "active");
  for (const m of all ?? []) {
    try {
      if (new Date(m.subscription_expires_at) <= new Date()) {
        if (await template(m.wa, "renew", BASE))
          await db.from("merchants").update({ subscription_status: "expired" }).eq("id", m.id);
        continue;
      }
      await invite(m);
      if (m.step !== "done") continue;
      let { data: post } = await db.from("posts").select("*, products(image_url)")
        .eq("merchant_id", m.id).eq("day", today()).maybeSingle();
      if (post?.sent_at) continue;
      if (!post) {
        const { data: p } = await db.from("products").select().eq("merchant_id", m.id)
          .order("last_posted", { nullsFirst: true }).limit(1).single();
        const text = await caption(m, p);
        const saved = await db.from("posts").insert({ merchant_id: m.id, day: today(),
          product_id: p.id, caption: text });
        if (saved.error) continue;
        await db.from("products").update({ last_posted: today() }).eq("id", p.id);
        post = { caption: text, products: p };
      }
      if (await template(m.wa, "daily_post", post.caption, post.products.image_url))
        await db.from("posts").update({ sent_at: new Date().toISOString() })
          .eq("merchant_id", m.id).eq("day", today());
    } catch (err) { console.error(m.id, err); }
  }
}
Deno.cron("daily posts", "0 5-9 * * *", daily); // 07:00 Lusaka, retries hourly

Deno.serve({ port: Number(Deno.env.get("PORT") ?? 8000), hostname: "0.0.0.0" }, (req) => {
  const u = new URL(req.url), route = `${req.method} ${u.pathname}`;
  if (route === "POST /webhooks/subscription-payment") return paymentWebhook(req);
  if (route === "POST /subscribe") return subscribe(req);
  if (route === "POST /whatsapp") return whatsappWebhook(req);
  if (route === "GET /whatsapp")
    return u.searchParams.get("hub.verify_token") === env("WA_VERIFY_TOKEN")
      ? new Response(u.searchParams.get("hub.challenge")) : new Response("no", { status: 403 });
  if (route === "GET /") return html(`<h1>Subscribe for 30 days: K${esc(env("FEE_ZMW"))}</h1>
<form method="post" action="/subscribe"><input name="whatsapp" placeholder="Your WhatsApp number" required>
<input name="phone" placeholder="Mobile money number" required><select name="network"><option>Airtel</option><option>MTN</option><option>Zamtel</option></select>
<input name="email" type="email" placeholder="Email" required>
<label><input type="checkbox" name="consent" required> Send me setup, daily post and renewal messages on WhatsApp</label><button>Pay now</button></form>`);
  if (req.method === "GET") return shop(u.pathname.slice(1));
  return new Response("not found", { status: 404 });
});

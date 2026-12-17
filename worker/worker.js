// 每日飲食控管：照片熱量辨識的後端。
// OpenAI 金鑰（OPENAI_API_KEY）和使用密碼（ACCESS_PASSWORD）都設定在 Cloudflare 後台的 Secrets，不寫在程式裡。

const ALLOWED_ORIGINS = ["https://jenz-tseng.github.io"];
// 主要模型：可在 wrangler.toml 的 [vars] MODEL 改；呼叫失敗時退回舊模型，避免整個功能中斷
const DEFAULT_MODEL = "gpt-6-luna";
const FALLBACK_MODEL = "gpt-4o-mini"; // OpenAI 預計 2027-01-14 停用
const MAX_IMAGE_CHARS = 3_000_000; // data URL 長度上限，約 2 MB 的圖片

// 兩種請求：照片辨識（回傳品項、克數、每 100 公克營養），以及使用者改過品項後的重新計算（純文字）
const PHOTO_PROMPT = `你是台灣的營養師。附上的照片可能是一餐食物，也可能是包裝上的「營養標示」表格（或同時拍到包裝和標示）。

【照片是營養標示時】
直接讀出表格上的文字和數字，不要用估的：
- 優先用「每 100 公克」或「每 100 毫升」那一欄當作每 100 公克的數值（毫升視同公克）。
- 只有「每份」時，用每份數值 ÷ 每份公克數 × 100 換算；只有「每日參考值百分比」時，依台灣每日參考值換算（熱量 2000 大卡、蛋白質 60 g、碳水化合物 300 g、脂肪 60 g）。
- 醣類用「碳水化合物」，不是「糖」。
- name 用包裝上看得到的品名，看不到就寫「營養標示食品」。
- grams 是使用者實際吃下的量：依「使用者補充」換算，例如「吃半包」＝本包裝份數 × 每份公克數 ÷ 2、「吃 2 份」＝每份公克數 × 2、「喝 300ml」＝300。沒有補充份量時，用整包（每份公克數 × 本包裝份數）；連這也讀不到就用一份。
- 加上 "label":true；note 寫出你讀到的每份公克數、本包裝份數，以及怎麼換算出 grams。
- 字看不清楚的欄位，在 note 說明哪個數字是推估的。

【照片是一餐食物時】
辨識照片中每一樣食物，估計實際重量（公克），以及該食物以照片中烹調方式的每 100 公克營養。若有醬汁、勾芡、油炸，要算進每 100 公克的數值。使用者補充了份量（例如「飯只吃一半」）就照補充調整 grams。

若照片既不是食物也不是營養標示，items 回傳空陣列。
只回覆 JSON，格式如下，不要其他文字：
{"items":[{"name":"白飯","grams":160,"kcal100":175,"p100":5,"c100":39,"f100":0.4}],"note":"一句話說明估計的不確定處"}
grams 為公克；kcal100 為每 100 公克大卡；p100/c100/f100 為每 100 公克蛋白質、醣類、脂肪公克數；都是數字。`;
const RECALC_PROMPT = `你是台灣的營養師。以下是使用者確認過的食物名稱，請依台灣常見做法估計每一樣的每 100 公克營養。
只回覆 JSON，items 順序與名稱要和輸入完全相同，不要其他文字：
{"items":[{"name":"白飯","grams":160,"kcal100":175,"p100":5,"c100":39,"f100":0.4}]}
grams 為這個名稱常見一份的重量（名稱若寫了份量如「一碗」「兩顆」就照名稱估）。
份量可能寫成杯、毫升（ml、cc）、碗、顆等，請換算成實際公克：液體 1 ml 約 1 g；杯子容量含冰塊，正常冰時飲料約為容量的七成、少冰約八成五、去冰或熱飲以全量計；沒寫冰量的冷飲以正常冰計。
甜度（無糖、一分糖、微糖＝三分、半糖＝五分、少糖＝七分、全糖）與加料（珍珠、椰果、奶蓋等）都要反映在每 100 公克的醣類與熱量；台灣手搖飲全糖約每 700 ml 杯加 50 g 糖，幾分糖就按比例。
kcal100 為每 100 公克大卡；p100/c100/f100 為每 100 公克蛋白質、醣類、脂肪公克數；都是數字。
食物：`;

function cors(origin) {
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Access-Password",
    "Vary": "Origin",
  };
}

function json(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...cors(origin) },
  });
}

// 固定時間比對，避免從回應時間猜出密碼
function same(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
    if (request.method === "GET") return json({ ok: true, configured: !!(env.OPENAI_API_KEY && env.ACCESS_PASSWORD), model: env.MODEL || DEFAULT_MODEL }, 200, origin);
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, origin);

    if (!ALLOWED_ORIGINS.includes(origin)) return json({ error: "forbidden_origin" }, 403, origin);
    if (!env.OPENAI_API_KEY || !env.ACCESS_PASSWORD) return json({ error: "not_configured" }, 500, origin);
    if (!same(request.headers.get("X-Access-Password") || "", env.ACCESS_PASSWORD)) {
      return json({ error: "bad_password" }, 401, origin);
    }

    let body;
    try { body = await request.json(); } catch { return json({ error: "bad_request" }, 400, origin); }
    let prompt, image = null;
    if (Array.isArray(body && body.names)) {
      const names = body.names.slice(0, 20).map(n => String(n).slice(0, 40).trim()).filter(Boolean);
      if (!names.length) return json({ error: "bad_request" }, 400, origin);
      prompt = RECALC_PROMPT + JSON.stringify(names);
    } else {
      image = body && body.image;
      if (typeof image !== "string" || !/^data:image\/(jpeg|png|webp);base64,/.test(image) || image.length > MAX_IMAGE_CHARS) {
        return json({ error: "image_rejected" }, 400, origin);
      }
      const hint = typeof body.hint === "string" ? body.hint.slice(0, 200) : "";
      prompt = PHOTO_PROMPT + (hint ? `\n使用者補充：${hint}` : "");
    }

    const model = env.MODEL || DEFAULT_MODEL;
    let res = await callResponses(env, model, prompt, image);
    let out = res.status ? null : normalize(res.text);
    if (!out && res.status !== 429 && model !== FALLBACK_MODEL) {
      console.error("primary model failed", model, res.status || "bad_json", res.detail || String(res.text).slice(0, 300));
      res = await callChat(env, FALLBACK_MODEL, prompt, image);
      out = res.status ? null : normalize(res.text);
    }
    if (res.status) return json({ error: res.status === 429 ? "rate_limited" : "upstream_error" }, res.status === 429 ? 429 : 502, origin);
    if (!out) { console.error("invalid json", String(res.text).slice(0, 300)); return json({ error: "invalid_json" }, 502, origin); }
    return json({ ...out, model: res.model }, 200, origin);
  },
};

// 新版 Responses API（gpt-6 系列）
async function callResponses(env, model, prompt, image) {
  const content = [{ type: "input_text", text: prompt }];
  if (image) content.push({ type: "input_image", image_url: image, detail: "high" });
  const r = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": "Bearer " + env.OPENAI_API_KEY },
    body: JSON.stringify({
      model,
      input: [{ role: "user", content }],
      text: { format: { type: "json_object" } },
      reasoning: { effort: env.REASONING_EFFORT || "low" },
      max_output_tokens: 4000,
    }),
  });
  if (!r.ok) return { status: r.status, detail: (await r.text()).slice(0, 300) };
  const data = await r.json();
  let text = typeof data.output_text === "string" ? data.output_text : "";
  if (!text && Array.isArray(data.output)) {
    for (const o of data.output) for (const c of (o.content || [])) if (c.type === "output_text" && c.text) text += c.text;
  }
  return text ? { text, model } : { status: 502, detail: "empty_output " + (data.status || "") };
}

// 舊版 Chat Completions（備援）
async function callChat(env, model, prompt, image) {
  const content = [{ type: "text", text: prompt }];
  if (image) content.push({ type: "image_url", image_url: { url: image } });
  const r = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": "Bearer " + env.OPENAI_API_KEY },
    body: JSON.stringify({ model, max_tokens: 1200, response_format: { type: "json_object" }, messages: [{ role: "user", content }] }),
  });
  if (!r.ok) return { status: r.status, detail: (await r.text()).slice(0, 300) };
  const data = await r.json();
  return { text: data.choices[0].message.content, model };
}

// 模型偶爾回傳陣列、單一物件，或包在 ```json 裡；統一成 {items:[…], note}
function normalize(text) {
  if (typeof text !== "string") return null;
  let v;
  try { v = JSON.parse(text.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, "")); } catch { return null; }
  if (Array.isArray(v)) return { items: v };
  if (v && Array.isArray(v.items)) return v;
  if (v && v.kcal100 != null) return { items: [v] };
  const arr = v && typeof v === "object" && Object.values(v).find(Array.isArray);
  return arr ? { ...v, items: arr } : null;
}

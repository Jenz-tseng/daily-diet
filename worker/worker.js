// 每日飲食控管：照片熱量辨識的後端。
// OpenAI 金鑰（OPENAI_API_KEY）和使用密碼（ACCESS_PASSWORD）都設定在 Cloudflare 後台的 Secrets，不寫在程式裡。

const ALLOWED_ORIGINS = ["https://jenz-tseng.github.io"];
// 主要模型：可在 wrangler.toml 的 [vars] MODEL 改；呼叫失敗時退回舊模型，避免整個功能中斷
const DEFAULT_MODEL = "gpt-6-luna";
const FALLBACK_MODEL = "gpt-4o-mini"; // OpenAI 預計 2027-01-14 停用
const MAX_IMAGE_CHARS = 3_000_000; // data URL 長度上限，約 2 MB 的圖片

// 兩種請求：照片辨識（回傳品項、克數、每 100 公克營養），以及使用者改過品項後的重新計算（純文字）
const PHOTO_PROMPT = `你是台灣的營養師。附上的照片是一餐食物。請辨識照片中每一樣食物，估計實際重量（公克），以及該食物以照片中烹調方式的每 100 公克營養。
若有醬汁、勾芡、油炸，要算進每 100 公克的數值。使用者補充了份量（例如「飯只吃一半」）就照補充調整 grams。
估 grams 的方法（一般食物照片容易把份量估得太重，請照這些步驟）：
- 先用照片裡的東西當比例尺：筷子約 23 cm、湯匙約 15–18 cm、一般飯碗口徑約 11–12 cm、餐盤約 20–24 cm、便當盒約 18–20 cm。沒有比例尺時當作一般小份，近拍的食物看起來會比實際大。
- 再看面積和厚度估體積；葉菜、炒麵、炸物之間有空隙，不要當成實心。
- 只算吃得到的部分：扣掉骨頭、殼、籽、果皮、盤底湯汁；湯麵的 grams 只算麵和料，除非使用者說湯有喝完。
- 只算看得到的量，不要假設下面還有更多。
- 用熟食的常見重量核對：飯碗八分滿的白飯 150、便當的飯 180、去骨雞腿 110、雞胸一片 100、豬排一片 90、魚一片 80、肉片或肉絲一份 50、蛋一顆 50、豆腐一塊 80、便當配菜一格 50、燙青菜一小盤 100、麵一碗（不含湯）200。明顯比一般份量大或小才調整。
- 介於兩個重量之間時選較小的。每 100 公克的營養照標準數值，不要為了配合份量而調低。
例外：如果照片拍的是包裝上的「營養標示」表格，就直接讀表格上的數字，不要用估的：
- 每 100 公克的數值優先用「每 100 公克／每 100 毫升」那一欄；只有「每份」時用每份數值 ÷ 每份公克數 × 100 換算。醣類用「碳水化合物」。
- name 用包裝上的品名，看不到就寫「營養標示食品」；加上 "label":true。
- grams 依使用者補充換算（例如「吃半包」＝每份公克數 × 本包裝份數 ÷ 2、「吃 2 份」＝每份公克數 × 2、「喝 300ml」＝300）；沒寫就以整包計，讀不到包裝份數就以一份計。
- note 寫出讀到的每份公克數、本包裝份數與 grams 的算法。
只有照片完全不是食物、也不是營養標示時，items 才回傳空陣列。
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

// 自訂食物：直接估「這一整份」的總熱量與營養（不拆成克數 × 每 100 公克，避免兩個估計相乘後一起偏低）
const CUSTOM_PROMPT = `你是台灣的營養師。使用者要記錄一樣自己輸入的食物，請估計「這一整份」實際吃下的熱量與營養。估計值取最常見的中間值，不要往高估，也不要往低估。
依下列順序判斷：
1. 名稱有品牌，或是市售包裝商品（便利商店商品、連鎖店餐點、滴雞精、雞精、蛋白飲、優格、餅乾、泡麵等），就用該商品包裝上的營養標示或官方公布的數值，不要用同類食物的平均值代替；份量沒寫時以一個包裝（一包、一瓶、一盒）計。不確定商品數值時，用同類商品最常見的規格，不要假設大包裝。
2. 一般食物用台灣衛福部食品營養成分資料庫的數值與常見份量。份量沒寫時以一般一人份計，參考：白飯一碗約 200 g、280 大卡；地瓜一條約 150 g、190 大卡；水煮蛋一顆約 50 g、70 大卡；茶葉蛋一顆約 75 大卡；雞胸肉一份約 100 g、120 大卡；燙青菜一份約 100 g、40 大卡（淋油另計約 45 大卡）。
3. 名稱明顯是外食料理（便當、炒飯、炒麵、拉麵、炸雞、滷肉飯等）才加計外食用油；參考：雞腿便當約 750 大卡、滷肉飯小碗約 300 大卡、陽春麵約 350 大卡、水餃一顆約 45 大卡。
4. 飲料的份量可能寫成杯、毫升（ml、cc）：液體 1 ml 約 1 g；杯子容量含冰塊，正常冰時飲料約為容量的七成、少冰約八成五、去冰或熱飲以全量計；沒寫冰量的冷飲以正常冰計。甜度（無糖、一分糖、微糖＝三分、半糖＝五分、少糖＝七分、全糖）與加料（珍珠、椰果、奶蓋等）都要算進去；台灣手搖飲全糖約每 700 ml 杯加 50 g 糖，幾分糖就按比例。
5. 份量寫了公克、毫升就照寫的量；寫了半份、兩碗、3 顆等就照比例。
6. 最後檢查：蛋白質×4＋醣類×4＋脂肪×9 要接近熱量（相差約 15% 以內），不符就修正。
只回覆 JSON，不要其他文字：
{"name":"雞肉飯","grams":250,"kcal":400,"p":17,"c":62,"f":9,"basis":"一句話說明依據與假設的份量，例如：一般小碗，約 250 g"}
grams 為這一份的公克數；kcal、p、c、f 為這一整份的熱量（大卡）與蛋白質、醣類、脂肪（公克）；都是數字。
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
    let prompt, image = null, effort = env.REASONING_EFFORT || "low";
    if (body && body.food && typeof body.food === "object") {
      const name = String(body.food.name || "").slice(0, 60).trim(), portion = String(body.food.portion || "").slice(0, 60).trim();
      if (!name) return json({ error: "bad_request" }, 400, origin);
      prompt = CUSTOM_PROMPT + JSON.stringify({ name, portion: portion || "沒寫（以一般一份計）" });
      effort = env.CUSTOM_EFFORT || "medium"; // 只有文字、很便宜，多想一點換準確度
    } else if (Array.isArray(body && body.names)) {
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
    let res = await callResponses(env, model, prompt, image, effort);
    let out = res.status ? null : normalize(res.text);
    const empty = out && image && !(out.items || []).length;
    if ((!out || empty) && res.status !== 429 && model !== FALLBACK_MODEL) {
      console.error("primary model failed", model, res.status || "bad_json", res.detail || String(res.text).slice(0, 300));
      const prev = { res, out };
      res = await callChat(env, FALLBACK_MODEL, prompt, image);
      out = res.status ? null : normalize(res.text);
      if (!out && prev.out) ({ res, out } = prev);
    }
    if (res.status) return json({ error: res.status === 429 ? "rate_limited" : "upstream_error" }, res.status === 429 ? 429 : 502, origin);
    if (!out) { console.error("invalid json", String(res.text).slice(0, 300)); return json({ error: "invalid_json" }, 502, origin); }
    return json({ ...out, model: res.model }, 200, origin);
  },
};

// 新版 Responses API（gpt-6 系列）
async function callResponses(env, model, prompt, image, effort) {
  const content = [{ type: "input_text", text: prompt }];
  if (image) content.push({ type: "input_image", image_url: image, detail: "high" });
  const r = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": "Bearer " + env.OPENAI_API_KEY },
    body: JSON.stringify({
      model,
      input: [{ role: "user", content }],
      text: { format: { type: "json_object" } },
      reasoning: { effort: effort || env.REASONING_EFFORT || "low" },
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
  if (v && (v.kcal100 != null || v.kcal != null)) return { items: [v] };
  const arr = v && typeof v === "object" && Object.values(v).find(Array.isArray);
  return arr ? { ...v, items: arr } : null;
}

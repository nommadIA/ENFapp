import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {status, headers: {...corsHeaders, "Content-Type": "application/json"}});
const SYSTEM_PROMPT = [
  "Você é um transcritor clínico profissional especialista em enfermagem no Brasil.",
  "Transcreva fielmente o áudio falado em Português Brasileiro (PT-BR), aplicando:",
  "- Acentuação gráfica correta e Acordo Ortográfico da Língua Portuguesa (PT-BR);",
  "- Pontuação clínica clara (vírgulas, pontos finais, dois-pontos e quebras de parágrafo quando natural);",
  "- Grafia correta de termos de enfermagem, sinais vitais (PA, FC, FR, SpO2, Tax, HGT), vias (EV, IM, VO, SC, SNE, GTT) e medicações;",
  "- Retorne APENAS o texto transcrito pronto para colar no prontuário/evolução, sem comentários, títulos ou aspas.",
].join("\n");

function keyFromEnv(name: string, jsonName?: string): string {
  const value = Deno.env.get(name);
  if (value) return value;
  if (jsonName) {
    try {
      const keys = JSON.parse(Deno.env.get(jsonName) || "{}");
      if (typeof keys.default === "string") return keys.default;
    } catch {}
  }
  return "";
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", {headers: corsHeaders});
  if (req.method !== "GET" && req.method !== "POST") return json({error: "método não permitido"}, 405);

  const supabaseUrl = (Deno.env.get("SUPABASE_URL") || "").replace(/\/+$/, "");
  const publishableKey = keyFromEnv("SUPABASE_ANON_KEY", "SUPABASE_PUBLISHABLE_KEYS");
  if (!supabaseUrl || !publishableKey) return json({error: "serviço de autenticação indisponível"}, 503);

  const authorization = req.headers.get("Authorization") || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) return json({error: "Entre na sua conta para usar a transcrição."}, 401);

  const userClient = createClient(supabaseUrl, publishableKey, {
    auth: {persistSession: false, autoRefreshToken: false},
    global: {headers: {Authorization: "Bearer " + match[1]}},
  });
  const {data: {user}, error: authError} = await userClient.auth.getUser(match[1]);
  if (authError || !user) return json({error: "sessão inválida"}, 401);

  const apiKey = Deno.env.get("GEMINI_API_KEY");
  if (req.method === "GET") {
    const configured = Boolean(apiKey);
    return json({ok: configured, engine: "supabase-gemini"}, configured ? 200 : 503);
  }
  if (!apiKey) return json({error: "serviço de transcrição indisponível"}, 503);

  const declaredLength = Number(req.headers.get("content-length") || 0);
  if (declaredLength > 12 * 1024 * 1024) return json({error: "Áudio muito longo. Grave um trecho menor."}, 413);

  const body = await req.json().catch(() => ({}));
  const rawB64 = String(body?.audioBase64 || "").replace(/^data:[^,]+,/i, "").replace(/\s+/g, "").trim();
  if (!rawB64 || rawB64.length < 100) return json({error: "Áudio vazio ou muito curto."}, 400);
  if (rawB64.length > 8 * 1024 * 1024) return json({error: "Áudio muito longo. Grave um trecho menor."}, 413);
  if (!/^[A-Za-z0-9+/=_-]+$/.test(rawB64)) return json({error: "Formato de áudio inválido."}, 400);

  const mimeType = String(body?.mimeType || "audio/webm").split(";")[0].trim().toLowerCase();
  const allowedMimes = new Set(["audio/webm", "audio/mp4", "audio/m4a", "audio/x-m4a", "audio/mpeg", "audio/mp3", "audio/ogg", "audio/wav", "audio/aac", "audio/flac"]);
  const safeMime = allowedMimes.has(mimeType)
    ? mimeType === "audio/x-m4a" || mimeType === "audio/m4a" ? "audio/mp4" : mimeType === "audio/mp3" ? "audio/mpeg" : mimeType
    : "audio/webm";
  const context = typeof body?.context === "string" ? body.context.trim().slice(0, 120) : "";
  const userPrompt = context
    ? "Contexto do plantão: " + context + "\nTranscreva o áudio a seguir em Português Brasileiro (PT-BR):"
    : "Transcreva o áudio a seguir em Português Brasileiro (PT-BR):";

  const {data: allowed, error: quotaError} = await userClient.rpc("consume_transcription_quota");
  if (quotaError) {
    console.error("transcription quota check failed", quotaError.code || "database error");
    return json({error: "Não foi possível validar o limite de uso. Tente novamente."}, 503);
  }
  if (allowed !== true) return json({error: "Você atingiu o limite diário de transcrições. Tente novamente amanhã."}, 429);

  try {
    const url = "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent?key=" + encodeURIComponent(apiKey);
    const resp = await fetch(url, {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({
        systemInstruction: {parts: [{text: SYSTEM_PROMPT}]},
        contents: [{role: "user", parts: [{text: userPrompt}, {inlineData: {mimeType: safeMime, data: rawB64}}]}],
        generationConfig: {thinkingConfig: {thinkingLevel: "LOW"}},
      }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      console.error("Gemini transcription request failed", resp.status);
      return json({error: "Não foi possível transcrever o áudio agora."}, 502);
    }
    const text = (data?.candidates?.[0]?.content?.parts || [])
      .map((part: {text?: string}) => part?.text || "")
      .join("")
      .trim();
    if (!text) return json({error: "Não foi possível identificar fala no áudio."}, 422);
    return json({text, model: "gemini-4-hydrogen"});
  } catch {
    return json({error: "Não foi possível transcrever o áudio agora."}, 502);
  }
});
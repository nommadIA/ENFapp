import { serve } from "https://deno.land/std@0.224.0/http/server.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

const SYSTEM_PROMPT = [
  "Você é um transcritor clínico profissional especialista em enfermagem no Brasil.",
  "Transcreva fielmente o áudio falado em Português Brasileiro (PT-BR), aplicando:",
  "- Acentuação gráfica correta e Acordo Ortográfico da Língua Portuguesa (PT-BR);",
  "- Pontuação clínica clara (vírgulas, pontos finais, dois-pontos e quebras de parágrafo quando natural);",
  "- Grafia correta de termos de enfermagem, sinais vitais (PA, FC, FR, SpO2, Tax, HGT), vias (EV, IM, VO, SC, SNE, GTT) e medicações;",
  "- Retorne APENAS o texto transcrito pronto para colar no prontuário/evolução, sem comentários, títulos ou aspas.",
].join("\n");

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method === "GET") {
    const configured = Boolean(Deno.env.get("GEMINI_API_KEY"));
    return new Response(JSON.stringify({ ok: configured, engine: "supabase-gemini" }), {
      status: configured ? 200 : 503,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  try {
    const apiKey = Deno.env.get("GEMINI_API_KEY");
    if (!apiKey) {
      return new Response(
        JSON.stringify({ error: "GEMINI_API_KEY não configurada na Edge Function." }),
        { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    const body = await req.json().catch(() => ({}));
    const rawB64 = String(body?.audioBase64 || "").replace(/^data:[^,]+,/i, "").replace(/\s+/g, "").trim();
    const mimeType = String(body?.mimeType || "audio/webm").split(";")[0].trim().toLowerCase() || "audio/webm";
    const context = String(body?.context || "").trim();

    if (!rawB64 || rawB64.length < 100) {
      return new Response(
        JSON.stringify({ error: "Áudio vazio ou muito curto." }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    const userPrompt = context
      ? `Contexto do plantão: ${context}\nTranscreva o áudio a seguir em Português Brasileiro (PT-BR):`
      : "Transcreva o áudio a seguir em Português Brasileiro (PT-BR):";

    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent?key=${encodeURIComponent(apiKey)}`;
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [
          {
            role: "user",
            parts: [
              { text: userPrompt },
              { inlineData: { mimeType, data: rawB64 } },
            ],
          },
        ],
        generationConfig: { thinkingConfig: { thinkingLevel: "LOW" } },
      }),
    });

    const data = await resp.json().catch(() => ({}));
    if (resp.ok) {
      const text = (data?.candidates?.[0]?.content?.parts || [])
        .map((p: { text?: string }) => p?.text || "")
        .join("")
        .trim();
      return new Response(JSON.stringify({ text, model: "gemini-4-hydrogen" }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const lastErr = data?.error?.message || `HTTP ${resp.status}`;

    return new Response(JSON.stringify({ error: lastErr }), {
      status: 502,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(
      JSON.stringify({ error: err instanceof Error ? err.message : "Erro interno na transcrição." }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }
});

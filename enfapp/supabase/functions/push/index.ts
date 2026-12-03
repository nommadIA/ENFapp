import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
};
const J = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), {
    status: s,
    headers: { ...cors, "Content-Type": "application/json" },
  });
const admin = () =>
  createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
  );
const b64u = (u: Uint8Array) =>
  btoa(String.fromCharCode(...u))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const unb64u = (s: string) =>
  Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
    c.charCodeAt(0)
  );
const FIM = ["Recebido", "Cancelado"];
const TD: Record<string, [string, number]> = {
  "Diurno 12h": ["07:00", 12],
  "Noturno 12h": ["19:00", 12],
  "24h": ["07:00", 24],
  Outro: ["08:00", 6],
};
const addH = (s: string, h: number): string | null => {
  const ms = Date.parse(String(s || "").replace(" ", "T") + ":00Z");
  if (!Number.isFinite(ms) || !Number.isFinite(h)) return null;
  return new Date(ms + h * 36e5).toISOString().slice(0, 16).replace("T", " ");
};
const addMin = (s: string, m: number): string | null => {
  const ms = Date.parse(String(s || "").replace(" ", "T") + ":00Z");
  if (!Number.isFinite(ms) || !Number.isFinite(m)) return null;
  return new Date(ms + m * 60e3).toISOString().slice(0, 16).replace("T", " ");
};
const br = (d?: string) => (d ? d.split("-").reverse().join("/") : "");
const money = (v: unknown) =>
  (Number(v) || 0).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
const ALARM_VIB = [500, 180, 500, 180, 500, 180, 500];
const NOTIF_VIB = [300, 120, 300, 120, 300];

async function cfg() {
  const a = admin();
  let { data } = await a
    .from("push_config")
    .select("*")
    .eq("id", 1)
    .maybeSingle();

  if (!data) {
    const rand = crypto.getRandomValues(new Uint8Array(24));
    const secret = b64u(rand);
    await a
      .from("push_config")
      .upsert(
        {
          id: 1,
          subject: "mailto:suporte@enfapp.com.br",
          cron_secret: secret,
        },
        { onConflict: "id" }
      );
    ({ data } = await a
      .from("push_config")
      .select("*")
      .eq("id", 1)
      .maybeSingle());
  }

  if (data && (!data.public_key || !data.private_key)) {
    const k = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"]
    );
    const j = await crypto.subtle.exportKey("jwk", k.privateKey);
    const pub = new Uint8Array([4, ...unb64u(j.x!), ...unb64u(j.y!)]);
    await a
      .from("push_config")
      .update({
        public_key: b64u(pub),
        private_key: j.d!,
        subject: data.subject || "mailto:suporte@enfapp.com.br",
      })
      .eq("id", 1);
    ({ data } = await a
      .from("push_config")
      .select("*")
      .eq("id", 1)
      .maybeSingle());
  }
  return data!;
}

async function sendUser(
  c: any,
  uid: string,
  payload: Record<string, unknown>,
  opts?: { urgency?: "very-low" | "low" | "normal" | "high"; ttl?: number }
) {
  const a = admin();
  webpush.setVapidDetails(
    c.subject || "mailto:suporte@enfapp.com.br",
    c.public_key,
    c.private_key
  );
  const { data: subs } = await a
    .from("push_subscriptions")
    .select("endpoint,p256dh,auth")
    .eq("user_id", uid);

  const pushOptions = {
    TTL: opts?.ttl ?? 3600,
    urgency: opts?.urgency ?? "high",
  };

  const outcomes = await Promise.all(
    (subs ?? []).map(async (s: any) => {
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          JSON.stringify(payload),
          pushOptions
        );
        return "sent";
      } catch (e: any) {
        const sc = Number(e?.statusCode) || 0;
        if (sc === 404 || sc === 410) {
          // Corrige remoção usando endpoint (chave primária real de push_subscriptions)
          await a.from("push_subscriptions").delete().eq("endpoint", s.endpoint);
          return "expired";
        }
        console.warn("web push delivery failed", sc || "unknown", e?.message || "");
        return "retry";
      }
    })
  );
  return {
    sent: outcomes.filter((x) => x === "sent").length,
    retry: outcomes.includes("retry"),
  };
}

async function run(c: any) {
  const a = admin();
  const { data: subs } = await a
    .from("push_subscriptions")
    .select("user_id,tz");
  const users = new Map<string, string>();
  (subs ?? []).forEach((s: any) =>
    users.set(s.user_id, s.tz || "America/Sao_Paulo")
  );
  let total = 0;

  for (const [uid, tz] of users) {
    try {
    const fmt = (d: Date) => {
      try {
        return d.toLocaleString("sv-SE", { timeZone: tz }).slice(0, 16);
      } catch {
        return d
          .toLocaleString("sv-SE", { timeZone: "America/Sao_Paulo" })
          .slice(0, 16);
      }
    };
    const fmtSec = (d: Date) => {
      try {
        return d.toLocaleString("sv-SE", { timeZone: tz }).slice(0, 19);
      } catch {
        return d
          .toLocaleString("sv-SE", { timeZone: "America/Sao_Paulo" })
          .slice(0, 19);
      }
    };
    const normHms = (t: string) => {
      const p = String(t || "").trim().split(":");
      const hh = String(Math.max(0, Math.min(23, Number(p[0]) || 0))).padStart(2, "0");
      const mm = String(Math.max(0, Math.min(59, Number(p[1]) || 0))).padStart(2, "0");
      const ss = String(Math.max(0, Math.min(59, Number(p[2]) || 0))).padStart(2, "0");
      return `${hh}:${mm}:${ss}`;
    };
    const nowDate = new Date();
    const nowMs = nowDate.getTime();
    const now = fmt(nowDate);
    const nowSec = fmtSec(nowDate);
    const limite = fmt(new Date(nowMs - 48 * 3600e3));
    const lim30 = fmt(new Date(nowMs - 30 * 60e3));
    const lim30Sec = fmtSec(new Date(nowMs - 30 * 60e3));
    const lim12h = fmt(new Date(nowMs - 12 * 3600e3));

    const { data } = await a
      .from("app_data")
      .select("key,value")
      .eq("user_id", uid)
      .in("key", [
        "enf_plantoes",
        "enf_receber",
        "enf_contas",
        "enf_meds",
        "enf_medlog",
        "enf_snz",
        "enf_recAc",
        "enf_prev_ntf",
        "enf_snd_on",
      ]);

    const value = (k: string) =>
      (data ?? []).find((r: any) => r.key === k)?.value;
    const get = (k: string) =>
      Array.isArray(value(k)) ? (value(k) as any[]) : [];
    const isOff = (v: unknown) =>
      v === 0 || v === false || v === "0" || v === "false";
    const prevEnabled = !isOff(value("enf_prev_ntf"));
    const soundEnabled = !isOff(value("enf_snd_on"));

    const items: {
      ref: string;
      title: string;
      body: string;
      isAlarm?: boolean;
      extra?: Record<string, unknown>;
    }[] = [];

    const plantoes = get("enf_plantoes");

    // 1. Aviso 1 dia antes do plantão (a partir das 08:00 no fuso local)
    if (prevEnabled && now.slice(11, 16) >= "08:00") {
      const tomorrowDate = new Date(now.slice(0, 10) + "T12:00:00Z");
      tomorrowDate.setUTCDate(tomorrowDate.getUTCDate() + 1);
      const tomorrow = tomorrowDate.toISOString().slice(0, 10);
      for (const r of plantoes) {
        if (!r || !r.data || r.data !== tomorrow || r.status === "Cancelado") continue;
        const ref = `prev|${r.id || r.data + "|" + (r.pac || "")}|${r.data}`;
        items.push({
          ref,
          title: "📅 Plantão amanhã · ENFapp",
          body: `Amanhã (${br(r.data)}) você tem plantão${r.hc ? ` · ${r.hc}` : ""}${r.pac ? ` · ${r.pac}` : ""}${r.tur ? ` · ${r.tur}` : ""}${r.hini ? ` às ${r.hini}` : ""}.`,
          extra: {
            tag: `enfapp-prev-${r.data}`,
            url: `/?tab=plantoes&pdate=${r.data}`,
            kind: "shift_prev",
            renotify: false,
          },
        });
      }
    }

    // 2. Alarme 30 min antes do início do plantão
    for (const r of plantoes) {
      if (!r || !r.data || (r.status && r.status !== "Agendado")) continue;
      const d = TD[r.tur] || TD.Outro;
      const startTime = r.hini || d[0];
      const warnAt = addMin(`${r.data} ${startTime}`, -30);
      if (!warnAt || warnAt > now || warnAt < lim30) continue;
      items.push({
        ref: `ini|${r.id || r.data + "|" + (r.pac || "")}|${r.data}|${startTime}`,
        title: "⏰ Plantão começando em 30 min · ENFapp",
        body: `${[r.hc, r.pac, r.tur].filter(Boolean).join(" · ") || "Plantão"} às ${startTime}.`,
        isAlarm: true,
        extra: {
          url: `/?tab=plantoes&pdate=${r.data}`,
          kind: "shift_start",
          alarm: true,
          requireInteraction: true,
          vibrate: ALARM_VIB,
        },
      });
    }

    // 3. Recebimento individual de plantão
    for (const r of plantoes) {
      if (!r.lem || !r.rec || FIM.includes(r.status)) continue;
      const due = `${r.rec} ${r.hrl || "08:00"}`;
      if (due > now || due < limite) continue;
      items.push({
        ref: `pl|${due}|${r.data}|${r.pac}|${r.valor}`,
        title: "💰 Receber plantão · ENFapp",
        body: `Plantão de ${br(r.data)}${r.hc ? ` (${r.hc})` : ""}: ${money(r.valor)}`,
        extra: {
          url: `/?tab=plantoes&pdate=${r.data || ""}`,
          kind: "shift_pay",
        },
      });
    }

    // 4. Plantão terminou
    for (const r of plantoes) {
      if (!r || !r.data || r.nfim || (r.status && r.status !== "Agendado")) continue;
      const d = TD[r.tur] || TD.Outro;
      const h = Number(r.dur) || d[1];
      const end = addH(`${r.data} ${r.hini || d[0]}`, h);
      if (!end || end > now || end < lim12h) continue;
      items.push({
        ref: `fim|${r.id || r.data + r.pac}|${end}`,
        title: "✅ Plantão terminou · ENFapp",
        body: `Marque como realizado${r.hc ? " · " + r.hc : ""}${r.pac ? " · " + r.pac : ""}`,
        extra: {
          url: `/?tab=plantoes&pdate=${r.data}`,
          kind: "shift_end",
          requireInteraction: true,
        },
      });
    }

    // 5. Recebimento acumulado de plantões
    const ra: any = value("enf_recAc");
    if (ra && ra.lem && ra.data) {
      const due = `${ra.data} ${ra.hrl || "08:00"}`;
      if (due <= now && due >= limite) {
        let n = 0;
        let tot = 0;
        for (const r of plantoes) {
          if (!r || FIM.includes(r.status) || !r.data) continue;
          const d = TD[r.tur] || TD.Outro;
          const h = Number(r.dur) || d[1];
          const end = addH(`${r.data} ${r.hini || d[0]}`, h);
          if (
            r.status === "Realizado" ||
            r.status === "Aguardando pagamento" ||
            (end && end <= now)
          ) {
            n++;
            tot += Number(r.valor) || 0;
          }
        }
        if (n) {
          items.push({
            ref: `ra|${due}`,
            title: "💰 Dia de receber · ENFapp",
            body: `${n} plantão(ões) acumulado(s): ${money(tot)}`,
            extra: { url: "/?tab=plantoes", kind: "shift_pay" },
          });
        }
      }
    }

    // 6. Contas a pagar
    for (const r of get("enf_contas")) {
      if (!r.lem || r.pago || !r.data) continue;
      const due = `${r.data} 08:00`;
      if (due > now || due < limite) continue;
      items.push({
        ref: `ct|${due}|${r.desc}|${r.valor}`,
        title: "🧾 Conta a pagar · ENFapp",
        body: `${r.desc || "Conta"}: ${money(r.valor)}`,
        extra: { url: "/?tab=fin", kind: "bill_due" },
      });
    }

    // 7. Recebimentos previstos
    for (const r of get("enf_receber")) {
      if (!r.lem || r.pago || !r.data) continue;
      const due = `${r.data} 08:00`;
      if (due > now || due < limite) continue;
      items.push({
        ref: `rc|${due}|${r.desc}|${r.valor}`,
        title: "💵 Recebimento previsto · ENFapp",
        body: `${r.desc || r.hc || "Plantão"}: ${money(r.valor)}`,
        extra: { url: "/?tab=fin", kind: "shift_pay" },
      });
    }

    // 8. Alarmes de medicamentos (horário exato + adiados/snooze com app fechado)
    const log = get("enf_medlog");
    const snzObj =
      value("enf_snz") && typeof value("enf_snz") === "object"
        ? (value("enf_snz") as Record<string, number>)
        : {};
    const hoje = now.slice(0, 10);
    const dow = new Date(hoje + "T12:00:00Z").getUTCDay();
    for (const m of get("enf_meds")) {
      if (m.ativo === 0 || m.notif === 0) continue;
      if ((m.ini && hoje < m.ini) || (m.fim && hoje > m.fim)) continue;
      if (Array.isArray(m.dias) && m.dias.length && !m.dias.includes(dow)) continue;
      for (const t of m.times ?? []) {
        const key = `${m.id}|${hoje}|${t}`;
        if (log.some((l: any) => l.key === key)) continue;

        // Verifica alarme adiado (snooze)
        const snzAt = Number(snzObj[key]) || 0;
        if (snzAt && nowMs >= snzAt && nowMs - snzAt <= 30 * 60e3) {
          items.push({
            ref: `mdsnz|${key}|${Math.floor(snzAt / 1000)}`,
            title: "⏰ Alarme adiado · Medicamento",
            body: `${m.nome}${m.dose ? " · " + m.dose : ""}${m.pac ? " · " + m.pac : ""} (dose das ${t})`,
            isAlarm: true,
            extra: {
              kind: "med_alarm",
              alarm: true,
              medKey: key,
              requireInteraction: true,
              renotify: true,
              vibrate: ALARM_VIB,
              url: "/?med=1",
              actions: [
                { action: "taken", title: "✓ Tomei" },
                { action: "snooze", title: "⏰ Adiar 10 min" },
              ],
            },
          });
          continue;
        }

        const due = `${hoje} ${normHms(t)}`;
        if (due > nowSec || due < lim30Sec) continue;
        items.push({
          ref: `md|${key}`,
          title: "💊 Hora do medicamento · ENFapp",
          body: `${m.nome}${m.dose ? " · " + m.dose : ""}${m.pac ? " · " + m.pac : ""} (${t})`,
          isAlarm: true,
          extra: {
            kind: "med_alarm",
            alarm: true,
            medKey: key,
            requireInteraction: true,
            renotify: true,
            vibrate: ALARM_VIB,
            url: "/?med=1",
            actions: [
              { action: "taken", title: "✓ Tomei" },
              { action: "snooze", title: "⏰ Adiar 10 min" },
            ],
          },
        });
      }
    }

    // 9. Notificações do Administrador / Pagamentos (user_notifications não lidas das últimas 24h)
    const seenRefs = new Set<string>(items.map((x) => x.ref));
    const pushItem = (it: {
      ref: string;
      title: string;
      body: string;
      isAlarm?: boolean;
      extra?: Record<string, unknown>;
    }) => {
      if (seenRefs.has(it.ref)) return;
      seenRefs.add(it.ref);
      items.push(it);
    };

    try {
      const since24h = new Date(nowMs - 24 * 3600e3).toISOString();
      let unotifs: any[] | null = null;
      const qUn = await a
        .from("user_notifications")
        .select("id,title,body,kind,due_date,target_user_id,created_at")
        .eq("user_id", uid)
        .is("read_at", null)
        .gte("created_at", since24h)
        .limit(15);
      if (!qUn.error) {
        unotifs = qUn.data;
      } else {
        const qUnFb = await a
          .from("user_notifications")
          .select("id,title,body,kind,due_date,created_at")
          .eq("user_id", uid)
          .is("read_at", null)
          .gte("created_at", since24h)
          .limit(15);
        unotifs = qUnFb.data;
      }
      for (const un of unotifs ?? []) {
        const targetUid = un.target_user_id ? String(un.target_user_id) : "";
        const isAdmNew =
          un.kind === "novo_usuario" ||
          /novo usu[aá]rio/i.test(String(un.title || ""));
        const isAdm7d =
          un.kind === "fim_teste" ||
          /t[eé]rmino de 7 dias|7 dias/i.test(String(un.title || ""));
        const ref =
          isAdmNew && targetUid
            ? `adm_new|${targetUid}`
            : isAdm7d && targetUid
              ? `adm_7d|${targetUid}|${un.due_date || hoje}`
              : `un|${un.id}`;
        const url = targetUid
          ? `/?open_user=${encodeURIComponent(targetUid)}`
          : "/";
        pushItem({
          ref,
          title: un.title || "Aviso · ENFapp",
          body: un.body || "",
          extra: {
            kind: isAdmNew ? "novo_usuario" : isAdm7d ? "fim_teste" : "admin",
            tag: targetUid ? ref.replace(/[^a-zA-Z0-9_-]/g, "_") : `un_${un.id}`,
            url,
            requireInteraction: true,
            ...(targetUid
              ? { actions: [{ action: "open", title: "Ver usuário" }] }
              : {}),
          },
        });
      }
    } catch {}

    // 10. Monitor Exclusivo da Conta ADM Master com App Fechado (Novo Cadastro + Término de 7 Dias)
    try {
      const { data: myProf } = await a
        .from("profiles")
        .select("role,email")
        .eq("id", uid)
        .maybeSingle();
      if (myProf?.role === "master") {
        const diffDaysYmd = (targetYmd: string, baseYmd: string) => {
          const t1 = Date.parse(targetYmd + "T12:00:00Z");
          const t2 = Date.parse(baseYmd + "T12:00:00Z");
          if (!Number.isFinite(t1) || !Number.isFinite(t2)) return 999;
          return Math.round((t1 - t2) / 86400e3);
        };
        const addDaysYmd = (baseYmd: string, days: number) => {
          const dt = new Date(baseYmd + "T12:00:00Z");
          if (!Number.isFinite(dt.getTime())) return "";
          dt.setUTCDate(dt.getUTCDate() + days);
          return dt.toISOString().slice(0, 10);
        };
        const { data: allProfs } = await a
          .from("profiles")
          .select(
            "id,nome,email,whatsapp,plan,status,plan_expires_at,trial_started_at,created_at,role"
          )
          .neq("role", "master")
          .order("created_at", { ascending: false })
          .limit(500);

        const since60d = new Date(nowMs - 60 * 86400e3).toISOString();
        const { data: existingAdmNotifs } = await a
          .from("user_notifications")
          .select("kind,title,body,due_date,target_user_id")
          .eq("user_id", uid)
          .gte("created_at", since60d)
          .limit(250);
        const admRows = existingAdmNotifs ?? [];

        const hasAdmNotif = (
          kind: "novo_usuario" | "fim_teste",
          targetId: string,
          targetEmail: string,
          dueDate?: string
        ) =>
          admRows.some((r: any) => {
            const kOk =
              r.kind === kind ||
              (kind === "novo_usuario" &&
                /novo usu[aá]rio/i.test(String(r.title || ""))) ||
              (kind === "fim_teste" &&
                /t[eé]rmino de 7 dias|7 dias/i.test(String(r.title || "")));
            if (!kOk) return false;
            const uOk =
              (targetId && String(r.target_user_id || "") === targetId) ||
              (targetEmail &&
                String(r.body || "")
                  .toLowerCase()
                  .includes(targetEmail.toLowerCase()));
            if (!uOk) return false;
            if (kind === "fim_teste" && dueDate && r.due_date && String(r.due_date) !== dueDate) {
              return false;
            }
            return true;
          });

        const ensureAdmNotifRow = async (
          kind: "novo_usuario" | "fim_teste",
          title: string,
          bodyTxt: string,
          targetId: string,
          targetEmail: string,
          dueDate?: string
        ) => {
          if (hasAdmNotif(kind, targetId, targetEmail, dueDate)) return;
          const fbKind = kind === "novo_usuario" ? "info" : "vencimento";
          const rowBase: Record<string, unknown> = {
            user_id: uid,
            user_email: myProf.email || null,
            kind,
            title,
            body: bodyTxt,
            due_date: dueDate || null,
            target_user_id: targetId,
            created_by: uid,
          };
          const ins = await a.from("user_notifications").insert(rowBase);
          if (ins.error) {
            await a
              .from("user_notifications")
              .insert({ ...rowBase, kind: fbKind })
              .catch(() => {});
          }
          admRows.push(rowBase);
        };

        for (const u of allProfs ?? []) {
          if (!u || !u.id || u.role === "master") continue;
          const uId = String(u.id);
          const uEmail = String(u.email || "").trim();
          const uName =
            String(u.nome || "").trim() ||
            (uEmail ? uEmail.split("@")[0] : "Novo usuário");
          const uWa = u.whatsapp ? ` · WhatsApp: ${u.whatsapp}` : "";
          const createdMs = u.created_at ? Date.parse(u.created_at) : 0;
          const ageMs = createdMs ? nowMs - createdMs : -1;

          // 10A. Novo usuário cadastrado nas últimas 24h
          if (createdMs > 0 && ageMs >= 0 && ageMs <= 24 * 3600e3) {
            const ref = `adm_new|${uId}`;
            const title = `👤 Novo usuário cadastrado: ${uName}`;
            const bodyTxt = `${uName}${uEmail ? ` (${uEmail})` : ""}${uWa} acabou de se cadastrar no ENFapp.`;
            if (!seenRefs.has(ref)) {
              await ensureAdmNotifRow("novo_usuario", title, bodyTxt, uId, uEmail);
              pushItem({
                ref,
                title,
                body: bodyTxt,
                extra: {
                  kind: "novo_usuario",
                  tag: `adm_new_${uId}`,
                  url: `/?open_user=${encodeURIComponent(uId)}`,
                  requireInteraction: true,
                  actions: [{ action: "open", title: "Ver usuário" }],
                },
              });
            }
          }

          // 10B. Término de 7 dias do usuário cadastrado
          const isPaidActive =
            u.status === "ativo" &&
            !!u.plan_expires_at &&
            diffDaysYmd(String(u.plan_expires_at), hoje) > 0;
          if (isPaidActive || u.status === "bloqueado") continue;

          const hasTrial = u.status === "teste" || !!u.trial_started_at;
          if (hasTrial) {
            const endYmd =
              (u.plan_expires_at && String(u.plan_expires_at).slice(0, 10)) ||
              (u.trial_started_at
                ? addDaysYmd(String(u.trial_started_at).slice(0, 10), 7)
                : "");
            if (endYmd) {
              const left = diffDaysYmd(endYmd, hoje);
              if (left <= 0 && left >= -30) {
                const ref = `adm_7d|${uId}|${endYmd}`;
                const whenTxt =
                  left === 0
                    ? `termina hoje (${br(endYmd)})`
                    : `terminou em ${br(endYmd)} (há ${Math.abs(left)} dia(s))`;
                const title = `⏳ Término de 7 dias: ${uName}`;
                const bodyTxt = `O período de 7 dias de ${uName}${uEmail ? ` (${uEmail})` : ""}${uWa} ${whenTxt}. Toque para gerenciar a conta.`;
                if (!seenRefs.has(ref)) {
                  await ensureAdmNotifRow(
                    "fim_teste",
                    title,
                    bodyTxt,
                    uId,
                    uEmail,
                    endYmd
                  );
                  pushItem({
                    ref,
                    title,
                    body: bodyTxt,
                    extra: {
                      kind: "fim_teste",
                      tag: `adm_7d_${uId}_${endYmd}`,
                      url: `/?open_user=${encodeURIComponent(uId)}`,
                      requireInteraction: true,
                      actions: [{ action: "open", title: "Ver usuário" }],
                    },
                  });
                }
              }
            }
          } else if (createdMs > 0) {
            const ageDays = ageMs / 86400e3;
            if (ageDays >= 7 && ageDays <= 30) {
              const regYmd = String(u.created_at).slice(0, 10);
              const endYmd = addDaysYmd(regYmd, 7);
              const ref = `adm_7d|${uId}|${endYmd}`;
              const daysInt = Math.floor(ageDays);
              const title = `⏳ Término de 7 dias: ${uName}`;
              const bodyTxt = `${uName}${uEmail ? ` (${uEmail})` : ""}${uWa} completou ${daysInt} dias de cadastro (desde ${br(regYmd)}) sem plano pago ativo.`;
              if (!seenRefs.has(ref)) {
                await ensureAdmNotifRow(
                  "fim_teste",
                  title,
                  bodyTxt,
                  uId,
                  uEmail,
                  endYmd
                );
                pushItem({
                  ref,
                  title,
                  body: bodyTxt,
                  extra: {
                    kind: "fim_teste",
                    tag: `adm_7d_${uId}_${endYmd}`,
                    url: `/?open_user=${encodeURIComponent(uId)}`,
                    requireInteraction: true,
                    actions: [{ action: "open", title: "Ver usuário" }],
                  },
                });
              }
            }
          }
        }
      }
    } catch (admErr) {
      console.error("push run adm monitor error", uid, admErr);
    }

    for (const it of items) {
      const { error } = await a
        .from("push_sent")
        .insert({ user_id: uid, ref: it.ref });
      if (error) continue;
      const delivery = await sendUser(
        c,
        uid,
        {
          title: it.title,
          body: it.body,
          tag: it.ref,
          url: "/",
          silent: it.isAlarm ? false : !soundEnabled,
          renotify: !!it.isAlarm,
          timestamp: nowMs,
          vibrate: it.isAlarm ? ALARM_VIB : NOTIF_VIB,
          ...(it.extra ?? {}),
        },
        { urgency: "high", ttl: it.isAlarm ? 1800 : 3600 }
      );
      if (!delivery.sent || delivery.retry) {
        await a
          .from("push_sent")
          .delete()
          .eq("user_id", uid)
          .eq("ref", it.ref);
      }
      total += delivery.sent;
    }
    } catch (userErr) {
      console.error("push run user error", uid, userErr);
    }
  }

  await a
    .from("push_sent")
    .delete()
    .lt("sent_at", new Date(Date.now() - 30 * 864e5).toISOString());

  return { ok: true, usuarios: users.size, enviadas: total };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
  const act = new URL(req.url).searchParams.get("action") || "key";
  const c = await cfg();

  if (act === "run") {
    if (req.headers.get("x-cron-secret") !== c.cron_secret) {
      return J({ error: "proibido" }, 403);
    }
    return J(await run(c));
  }

  const sb = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
    {
      global: {
        headers: { Authorization: req.headers.get("Authorization") ?? "" },
      },
    }
  );
  const {
    data: { user },
  } = await sb.auth.getUser();
  if (!user) return J({ error: "não autenticado" }, 401);

  if (act === "key") return J({ key: c.public_key });

  if (act === "test") {
    const delivery = await sendUser(
      c,
      user.id,
      {
        title: "🔔 ENFapp · Push ativo!",
        body: "Notificações com o app fechado estão funcionando neste aparelho (Desktop PWA, Android e iPhone).",
        tag: `teste-${Date.now()}`,
        url: "/",
        silent: false,
        renotify: true,
        requireInteraction: true,
        vibrate: NOTIF_VIB,
      },
      { urgency: "high", ttl: 600 }
    );
    return J({ enviadas: delivery.sent, falhasTemporarias: delivery.retry });
  }

  if (act === "test_alarm") {
    const delivery = await sendUser(
      c,
      user.id,
      {
        title: "💊 Alarme de teste · ENFapp",
        body: "Simulação de alarme em alta prioridade com app fechado (Desktop PWA, Android e iPhone).",
        tag: `alarme-teste-${Date.now()}`,
        url: "/?med=1",
        kind: "med_alarm",
        alarm: true,
        silent: false,
        renotify: true,
        requireInteraction: true,
        vibrate: ALARM_VIB,
        actions: [{ action: "open", title: "Abrir medicamentos" }],
      },
      { urgency: "high", ttl: 600 }
    );
    return J({ enviadas: delivery.sent, falhasTemporarias: delivery.retry });
  }

  // Disparo instantâneo para o ADM Master quando um novo usuário conclui o cadastro (verificado no servidor)
  if (act === "adm_ping") {
    const a = admin();
    const { data: uProf } = await a
      .from("profiles")
      .select("id,nome,email,whatsapp,role,created_at")
      .eq("id", user.id)
      .maybeSingle();
    if (!uProf || uProf.role === "master") return J({ ok: true, enviadas: 0 });
    const createdMs = uProf.created_at ? Date.parse(uProf.created_at) : 0;
    if (!createdMs || Date.now() - createdMs > 15 * 60e3) {
      return J({ ok: true, enviadas: 0 });
    }
    const { data: masters } = await a
      .from("profiles")
      .select("id,email")
      .eq("role", "master");
    if (!masters?.length) return J({ ok: true, enviadas: 0 });

    const uName =
      String(uProf.nome || "").trim() ||
      (uProf.email ? String(uProf.email).split("@")[0] : "Novo usuário");
    const uEmail = String(uProf.email || "").trim();
    const uWa = uProf.whatsapp ? ` · WhatsApp: ${uProf.whatsapp}` : "";
    const title = `👤 Novo usuário cadastrado: ${uName}`;
    const msg = `${uName}${uEmail ? ` (${uEmail})` : ""}${uWa} acabou de se cadastrar no ENFapp.`;
    const ref = `adm_new|${uProf.id}`;
    let sent = 0;

    for (const m of masters) {
      const { error: lockErr } = await a
        .from("push_sent")
        .insert({ user_id: m.id, ref });
      if (lockErr) continue;

      const rowBase = {
        user_id: m.id,
        user_email: m.email || null,
        kind: "novo_usuario",
        title,
        body: msg,
        target_user_id: uProf.id,
        created_by: uProf.id,
      };
      const ins = await a.from("user_notifications").insert(rowBase);
      if (ins.error) {
        await a
          .from("user_notifications")
          .insert({ ...rowBase, kind: "info" })
          .catch(() => {});
      }

      const res = await sendUser(
        c,
        m.id,
        {
          title,
          body: msg,
          tag: `adm_new_${uProf.id}`,
          url: `/?open_user=${encodeURIComponent(uProf.id)}`,
          kind: "novo_usuario",
          silent: false,
          renotify: true,
          requireInteraction: true,
          vibrate: NOTIF_VIB,
          actions: [{ action: "open", title: "Ver usuário" }],
        },
        { urgency: "high", ttl: 3600 }
      );
      if (!res.sent || res.retry) {
        await a
          .from("push_sent")
          .delete()
          .eq("user_id", m.id)
          .eq("ref", ref);
      }
      sent += res.sent;
    }
    return J({ ok: true, enviadas: sent });
  }

  if (act === "claim") {
    const a = admin();
    const body = await req.json().catch(() => ({}));
    const endpoint = String(body.endpoint || "").trim();
    const p256dh = String(body.p256dh || "").trim();
    const authKey = String(body.auth || "").trim();
    const tz = String(body.tz || "America/Sao_Paulo").trim() || "America/Sao_Paulo";
    const platform = String(body.platform || "web").trim() || "web";
    const ua = String(body.user_agent || "").slice(0, 240);
    if (!endpoint || !p256dh || !authKey) {
      return J({ error: "Assinatura push incompleta." }, 400);
    }
    const baseRow = { endpoint, user_id: user.id, p256dh, auth: authKey, tz };
    let up = await a
      .from("push_subscriptions")
      .upsert(
        { ...baseRow, platform, user_agent: ua, updated_at: new Date().toISOString() },
        { onConflict: "endpoint" }
      );
    if (up.error) {
      up = await a
        .from("push_subscriptions")
        .upsert({ ...baseRow, platform, user_agent: ua }, { onConflict: "endpoint" });
    }
    if (up.error) {
      up = await a.from("push_subscriptions").upsert(baseRow, { onConflict: "endpoint" });
    }
    if (up.error) {
      console.error("[push:claim]", up.error);
      return J({ error: "Não foi possível ativar as notificações agora. Tente novamente." }, 500);
    }
    return J({ ok: true });
  }

  if (act === "notify") {
    const a = admin();
    const verifiedEmail = String(user.email || "").trim().toLowerCase();
    const isMasterEmail = verifiedEmail === "gmdesignferoz@gmail.com";
    if (!isMasterEmail) {
      const { data: prof, error: profErr } = await a
        .from("profiles")
        .select("role")
        .eq("id", user.id)
        .maybeSingle();
      if (profErr) {
        console.error("[push:notify:role]", profErr);
        return J({ error: "Não foi possível validar suas permissões agora." }, 500);
      }
      if (prof?.role !== "master") return J({ error: "sem permissão" }, 403);
    }
    const body = await req.json().catch(() => ({}));
    const rawRecipients: { id?: string; email?: string }[] = Array.isArray(body.recipients)
      ? body.recipients
      : [];
    const targetIds: string[] = Array.isArray(body.user_ids)
      ? body.user_ids.map(String)
      : body.user_id
        ? [String(body.user_id)]
        : rawRecipients.map((r) => String(r?.id || "")).filter(Boolean);
    const title = String(body.title || "ENFapp").slice(0, 160);
    const msg = String(body.body || "").slice(0, 2000);
    const pushMsg = msg.slice(0, 600);
    if (!msg) return J({ error: "mensagem vazia" }, 400);
    const safeUrl =
      typeof body.url === "string" && body.url.startsWith("/")
        ? body.url.slice(0, 240)
        : "/";
    const allowedKinds = new Set([
      "admin",
      "info",
      "plano",
      "fatura",
      "vencimento",
      "sucesso",
      "bloqueio",
      "novo_usuario",
      "fim_teste",
    ]);
    const kind =
      typeof body.kind === "string" && allowedKinds.has(body.kind)
        ? body.kind
        : "info";
    const dbKind = kind === "admin" ? "info" : kind;
    const rawAmt = body.amount;
    const amount =
      rawAmt != null && rawAmt !== "" && Number.isFinite(Number(rawAmt))
        ? Number(rawAmt)
        : null;
    const dueDate =
      typeof body.due_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.due_date.trim())
        ? body.due_date.trim()
        : null;
    const safeActions = Array.isArray(body.actions)
      ? body.actions
          .slice(0, 2)
          .filter((x: any) => x && typeof x.action === "string" && typeof x.title === "string")
          .map((x: any) => ({
            action: x.action.slice(0, 32),
            title: x.title.slice(0, 48),
          }))
      : undefined;

    let ids = [...new Set(targetIds.filter((id) => id.includes("-")))];
    const emailById = new Map<string, string>();
    rawRecipients.forEach((r) => {
      const rid = String(r?.id || "").trim();
      const rem = String(r?.email || "").trim();
      if (rid && rem) emailById.set(rid, rem);
    });

    if (body.all === true) {
      const { data: allProfs } = await a
        .from("profiles")
        .select("id,email,role")
        .neq("role", "master");
      ids = [...new Set((allProfs ?? []).map((p: any) => String(p.id)).filter((id) => id.includes("-")))];
      (allProfs ?? []).forEach((p: any) => {
        if (p?.id && p?.email) emailById.set(String(p.id), String(p.email));
      });
    } else if (ids.length && emailById.size < ids.length) {
      const { data: pRows } = await a
        .from("profiles")
        .select("id,email")
        .in("id", ids);
      (pRows ?? []).forEach((p: any) => {
        if (p?.id && p?.email && !emailById.has(String(p.id))) {
          emailById.set(String(p.id), String(p.email));
        }
      });
    }

    let saved = 0;
    if (body.save_db === true && ids.length) {
      for (const uid of ids) {
        const rowBase: Record<string, unknown> = {
          user_id: uid,
          user_email: emailById.get(uid) || null,
          kind: dbKind,
          title,
          body: msg,
          amount,
          due_date: dueDate,
          created_by: user.id,
        };
        let ins = await a.from("user_notifications").insert(rowBase);
        if (ins.error) {
          ins = await a.from("user_notifications").insert({
            user_id: uid,
            user_email: emailById.get(uid) || null,
            kind: "info",
            title,
            body: msg,
          });
        }
        if (!ins.error) saved++;
      }
    }

    let sent = 0;
    for (const uid of ids) {
      const res = await sendUser(
        c,
        uid,
        {
          title,
          body: pushMsg,
          tag:
            typeof body.tag === "string" && body.tag.trim()
              ? body.tag.trim().slice(0, 80)
              : `adm-${Date.now()}-${uid.slice(0, 6)}`,
          url: safeUrl,
          kind,
          silent: false,
          renotify: true,
          requireInteraction: true,
          vibrate: NOTIF_VIB,
          ...(safeActions?.length ? { actions: safeActions } : {}),
        },
        { urgency: "high", ttl: 3600 }
      );
      sent += res.sent;
    }
    return J({ ok: true, enviadas: sent, saved, total_targets: ids.length });
  }

  return J({ error: "ação inválida" }, 400);
  } catch (err) {
    console.error("[push:unexpected]", err);
    return J({ error: "Não foi possível concluir a operação agora. Tente novamente." }, 500);
  }
});

import 'dotenv/config';
import crypto from 'crypto';
import dns from 'dns';
import express from 'express';
import fs from 'fs';
import net from 'net';
import path from 'path';
import {fileURLToPath} from 'url';
import {GoogleGenAI, ThinkingLevel, Type} from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const isProd =
  process.env.NODE_ENV === 'production' ||
  process.env.npm_lifecycle_event === 'start';
const PORT = Number(process.env.PORT || 3000);

// Password hashing helper (salted scrypt + timing-safe verification) — never store plaintext passwords
const SCRYPT_PARAMS = {N: 16384, r: 8, p: 1, keylen: 64};

export function hashPassword(plain: string): string {
  const pwd = String(plain || '');
  if (!pwd) throw new Error('Password cannot be empty');
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto
    .scryptSync(pwd, salt, SCRYPT_PARAMS.keylen, {
      N: SCRYPT_PARAMS.N,
      r: SCRYPT_PARAMS.r,
      p: SCRYPT_PARAMS.p,
    })
    .toString('hex');
  return `scrypt$${SCRYPT_PARAMS.N}$${SCRYPT_PARAMS.r}$${SCRYPT_PARAMS.p}$${salt}$${derived}`;
}

export function verifyPassword(plain: string, stored: string): boolean {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const N = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    const salt = parts[4];
    const expectedHex = parts[5];
    if (!Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p) || !salt || !expectedHex) {
      return false;
    }
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    const derivedBuf = crypto.scryptSync(String(plain || ''), salt, expectedBuf.length, {N, r, p});
    return expectedBuf.length === derivedBuf.length && crypto.timingSafeEqual(expectedBuf, derivedBuf);
  } catch {
    return false;
  }
}

function getAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY || process.env.API_KEY;
  if (!apiKey) {
    throw new Error('Chave do serviço de reconhecimento não configurada no servidor.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

type SupabaseAuthConfig = {url: string; apiKey: string};

// Public RLS-protected Supabase project endpoint/anon key (overridable via env vars)
const DEFAULT_PUBLIC_SUPABASE_URL = 'https://crlqrglvhvgdpmvoqrgp.supabase.co';
const DEFAULT_PUBLIC_SUPABASE_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImNybHFyZ2x2aHZnZHBtdm9xcmdwIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODU1MjIxNDEsImV4cCI6MjEwMTA5ODE0MX0.E3cYdue_Ck8LJEFtT-pwip_SKXa8OWBrdwAhu6U0JIs';

function getTranscriptionSupabaseConfig(): SupabaseAuthConfig | null {
  const url =
    process.env.SUPABASE_URL ||
    process.env.VITE_SUPABASE_URL ||
    DEFAULT_PUBLIC_SUPABASE_URL;
  const apiKey =
    process.env.SUPABASE_ANON_KEY ||
    process.env.SUPABASE_PUBLISHABLE_KEY ||
    process.env.VITE_SUPABASE_ANON_KEY ||
    DEFAULT_PUBLIC_SUPABASE_ANON_KEY;
  return url && apiKey ? {url: url.replace(/\/+$/, ''), apiKey} : null;
}

type VerifiedUser = {id: string; email: string; token: string};

async function getAuthenticatedUser(
  authorization: string | undefined,
  config: SupabaseAuthConfig | null = getTranscriptionSupabaseConfig()
): Promise<VerifiedUser | null> {
  if (!config) return null;
  const match = String(authorization || '').match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  const token = match[1].trim();
  if (!token || token.length < 20) return null;
  try {
    const response = await fetch(config.url + '/auth/v1/user', {
      headers: {apikey: config.apiKey, Authorization: 'Bearer ' + token},
    });
    if (!response.ok) {
      console.warn('[auth:verify-user:status]', response.status);
      return null;
    }
    const user = (await response.json().catch(() => null)) as {id?: unknown; email?: unknown} | null;
    if (!user || typeof user.id !== 'string' || !user.id) return null;
    return {
      id: user.id,
      email: typeof user.email === 'string' ? user.email.trim().toLowerCase() : '',
      token,
    };
  } catch (err) {
    console.error('[auth:verify-user]', err);
    return null;
  }
}

const MASTER_ADMIN_EMAILS = new Set(
  ['gmdesignferoz@gmail.com', ...String(process.env.ADMIN_EMAILS || '').split(',')]
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
);

async function verifyAdminUser(
  authorization: string | undefined
): Promise<{ok: true; user: VerifiedUser; role: 'master'} | {ok: false; status: number; error: string}> {
  const config = getTranscriptionSupabaseConfig();
  if (!config) {
    return {ok: false, status: 503, error: 'Serviço de verificação indisponível no momento.'};
  }
  const user = await getAuthenticatedUser(authorization, config);
  if (!user) {
    return {ok: false, status: 401, error: 'Faça login novamente para continuar.'};
  }
  if (user.email && MASTER_ADMIN_EMAILS.has(user.email)) {
    return {ok: true, user, role: 'master'};
  }
  try {
    const resp = await fetch(
      `${config.url}/rest/v1/profiles?select=id,role&id=eq.${encodeURIComponent(user.id)}&limit=1`,
      {
        headers: {
          apikey: config.apiKey,
          Authorization: 'Bearer ' + user.token,
          Accept: 'application/json',
        },
      }
    );
    if (!resp.ok) {
      console.error('[auth:verify-admin:profiles]', resp.status);
      return {ok: false, status: 403, error: 'Acesso restrito a administradores.'};
    }
    const rows = (await resp.json().catch(() => [])) as Array<{id?: string; role?: string}>;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (row && row.id === user.id && row.role === 'master') {
      return {ok: true, user, role: 'master'};
    }
    return {ok: false, status: 403, error: 'Acesso restrito a administradores.'};
  } catch (err) {
    console.error('[auth:verify-admin]', err);
    return {ok: false, status: 500, error: 'Não foi possível verificar suas permissões agora.'};
  }
}

async function getTranscriptionUserId(authorization: string | undefined, config: SupabaseAuthConfig): Promise<string | null> {
  const user = await getAuthenticatedUser(authorization, config);
  return user ? user.id : null;
}

async function consumeTranscriptionQuota(config: SupabaseAuthConfig, authorization: string): Promise<boolean | null> {
  const response = await fetch(config.url + '/rest/v1/rpc/consume_transcription_quota', {
    method: 'POST',
    headers: {apikey: config.apiKey, Authorization: authorization, 'Content-Type': 'application/json'},
    body: '{}',
  });
  if (!response.ok) return null;
  return (await response.json()) === true;
}

function isSafeBrandLogoValue(v: unknown): string {
  if (typeof v !== 'string') return '';
  const s = v.trim().slice(0, 800_000);
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (/^data:image\/(?:svg\+xml|png|jpeg|jpg|webp|gif|avif|x-icon|vnd\.microsoft\.icon);base64,[a-zA-Z0-9+/=\s]+$/i.test(s)) {
    return s;
  }
  return '';
}

function sanitizeSafeExternalUrl(raw: unknown, max = 200): string {
  const s = typeof raw === 'string' ? raw.trim().slice(0, max) : '';
  if (!s) return '';
  if (/^(?:javascript|data|vbscript|file):/i.test(s)) return '';
  return s;
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({limit: '12mb'}));
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=()');
    next();
  });

  // Lightweight in-memory sliding-window rate limiter for costly AI/write endpoints
  const rateBuckets = new Map<string, {count: number; resetAt: number}>();
  const checkRateLimit = (bucketKey: string, maxReq: number, windowMs: number): boolean => {
    const now = Date.now();
    if (rateBuckets.size > 4000) {
      for (const [k, v] of rateBuckets) {
        if (v.resetAt <= now) rateBuckets.delete(k);
      }
    }
    const entry = rateBuckets.get(bucketKey);
    if (!entry || entry.resetAt <= now) {
      rateBuckets.set(bucketKey, {count: 1, resetAt: now + windowMs});
      return true;
    }
    if (entry.count >= maxReq) return false;
    entry.count++;
    return true;
  };
  const enforceApiRate = (
    req: express.Request,
    res: express.Response,
    routeId: string,
    userId: string,
    maxReq: number,
    windowMs: number
  ): boolean => {
    const key = `${routeId}:${userId || req.ip || 'anon'}`;
    if (!checkRateLimit(key, maxReq, windowMs)) {
      res.status(429).json({error: 'Muitas solicitações em sequência. Aguarde alguns segundos e tente novamente.'});
      return false;
    }
    return true;
  };

  // CORS para chamadas /api/* vindas do APK Android (Capacitor https://localhost), PWA ou APP_URL
  const appOrigin = (() => {
    try {
      return process.env.APP_URL ? new URL(process.env.APP_URL).origin : '';
    } catch {
      return '';
    }
  })();
  app.use('/api', (req, res, next) => {
    const origin = String(req.headers.origin || '');
    const allowedOrigin =
      /^https?:\/\/localhost(?::\d+)?$/i.test(origin) ||
      /^capacitor:\/\/localhost$/i.test(origin) ||
      /^ionic:\/\/localhost$/i.test(origin) ||
      (appOrigin && origin === appOrigin);
    if (allowedOrigin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,apikey');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ok: true, status: 'ready'});
  });

  // Verificação server-side de permissão ADM (valida JWT no Supabase Auth + role='master' na tabela profiles)
  app.get('/api/admin/verify', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const check = await verifyAdminUser(req.headers.authorization);
    if (!check.ok) {
      res.status(check.status).json({ok: false, isAdmin: false, error: check.error});
      return;
    }
    res.json({ok: true, isAdmin: true, userId: check.user.id, role: check.role});
  });

  // Headers obrigatórios de PWA e Android App Links (Windows, Android, iOS)
  app.use((req, res, next) => {
    if (req.path === '/manifest.webmanifest') {
      res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    } else if (req.path === '/sw.js') {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Service-Worker-Allowed', '/');
    } else if (req.path === '/.well-known/assetlinks.json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
    }
    next();
  });

  const brandFile = path.resolve(__dirname, 'brand-logos.json');
  app.get('/api/brand-logos', (_req, res) => {
    try {
      if (fs.existsSync(brandFile)) {
        const d = JSON.parse(fs.readFileSync(brandFile, 'utf-8'));
        res.json({
          appDark: typeof d.appDark === 'string' ? d.appDark : (typeof d.appSvg === 'string' ? d.appSvg : ''),
          appDarkWide: d.appDark ? !!d.appDarkWide : !!d.appWide,
          appLight: typeof d.appLight === 'string' ? d.appLight : '',
          appLightWide: !!d.appLightWide,
          devDark: typeof d.devDark === 'string' ? d.devDark : (typeof d.devSvg === 'string' ? d.devSvg : ''),
          devLight: typeof d.devLight === 'string' ? d.devLight : '',
          favDark: typeof d.favDark === 'string' ? d.favDark : '',
          favLight: typeof d.favLight === 'string' ? d.favLight : '',
          homeDark: typeof d.homeDark === 'string' ? d.homeDark : '',
          homeDarkWide: !!d.homeDarkWide,
          homeLight: typeof d.homeLight === 'string' ? d.homeLight : '',
          homeLightWide: !!d.homeLightWide,
        });
        return;
      }
    } catch {}
    res.json({
      appDark: '',
      appDarkWide: false,
      appLight: '',
      appLightWide: false,
      devDark: '',
      devLight: '',
      favDark: '',
      favLight: '',
      homeDark: '',
      homeDarkWide: false,
      homeLight: '',
      homeLightWide: false,
    });
  });

  app.post('/api/brand-logos', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const adminCheck = await verifyAdminUser(req.headers.authorization);
    if (!adminCheck.ok) {
      res.status(adminCheck.status).json({error: adminCheck.error});
      return;
    }
    try {
      const b = req.body || {};
      const payload = {
        appDark: isSafeBrandLogoValue(b.appDark || b.appSvg),
        appDarkWide: !!(b.appDark ? b.appDarkWide : b.appWide),
        appLight: isSafeBrandLogoValue(b.appLight),
        appLightWide: !!b.appLightWide,
        devDark: isSafeBrandLogoValue(b.devDark || b.devSvg),
        devLight: isSafeBrandLogoValue(b.devLight),
        favDark: isSafeBrandLogoValue(b.favDark),
        favLight: isSafeBrandLogoValue(b.favLight),
        homeDark: isSafeBrandLogoValue(b.homeDark),
        homeDarkWide: !!b.homeDarkWide,
        homeLight: isSafeBrandLogoValue(b.homeLight),
        homeLightWide: !!b.homeLightWide,
      };
      fs.writeFileSync(brandFile, JSON.stringify(payload), 'utf-8');
      res.json({ok: true});
    } catch (err: unknown) {
      console.error('[brand-logos]', err);
      res.status(500).json({error: 'Não foi possível salvar os logotipos agora. Tente novamente.'});
    }
  });

  // Helpers para parsing seguro de preços BRL e validação de URL pública
  const parseBrlPrice = (val: unknown): number | null => {
    if (typeof val === 'number') {
      return Number.isFinite(val) && val >= 0 ? Number(val.toFixed(2)) : null;
    }
    if (typeof val === 'string') {
      const cleaned = val
        .replace(/R\$/gi, '')
        .replace(/[^\d.,-]/g, '')
        .trim();
      if (!cleaned) return null;
      let normalized = cleaned;
      if (cleaned.includes(',') && cleaned.includes('.')) {
        normalized =
          cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.')
            ? cleaned.replace(/\./g, '').replace(',', '.')
            : cleaned.replace(/,/g, '');
      } else if (cleaned.includes(',')) {
        normalized = cleaned.replace(',', '.');
      }
      const num = Number.parseFloat(normalized);
      return Number.isFinite(num) && num >= 0 ? Number(num.toFixed(2)) : null;
    }
    return null;
  };

  const isPrivateOrReservedIp = (rawIp: string): boolean => {
    const ip = rawIp.replace(/^\[|\]$/g, '').trim().toLowerCase();
    if (!ip) return true;
    // IPv4-mapped IPv6 (e.g., ::ffff:127.0.0.1 or ::ffff:7f00:1)
    if (ip.startsWith('::ffff:')) {
      const mapped = ip.slice(7);
      if (net.isIPv4(mapped)) return isPrivateOrReservedIp(mapped);
      const hexParts = mapped.split(':');
      if (hexParts.length === 2) {
        const hi = parseInt(hexParts[0], 16);
        const lo = parseInt(hexParts[1], 16);
        if (Number.isFinite(hi) && Number.isFinite(lo)) {
          return isPrivateOrReservedIp(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
        }
      }
      return true;
    }
    if (net.isIPv4(ip)) {
      const oct = ip.split('.').map(Number);
      if (oct.length !== 4 || oct.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
      const [a, b] = oct;
      return (
        a === 0 ||
        a === 10 ||
        a === 127 ||
        (a === 100 && b >= 64 && b <= 127) || // CGNAT 100.64.0.0/10
        (a === 169 && b === 254) || // Link-local / Cloud metadata
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 192 && b === 0 && oct[2] === 0) ||
        (a === 198 && (b === 18 || b === 19)) || // Benchmarking
        a >= 224 // Multicast / Reserved
      );
    }
    if (net.isIPv6(ip)) {
      return (
        ip === '::' ||
        ip === '::1' ||
        /^0*:0*:0*:0*:0*:0*:0*:[01]$/.test(ip) ||
        /^f[cd]/i.test(ip) || // ULA fc00::/7
        /^fe[89ab]/i.test(ip) || // Link-local fe80::/10
        /^ff/i.test(ip) // Multicast
      );
    }
    return false;
  };

  const isSafePublicHttpUrl = (raw: string): URL | null => {
    try {
      const u = new URL(raw);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      if (u.username || u.password) return null;
      const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      if (
        !host ||
        host === 'localhost' ||
        host.endsWith('.localhost') ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        host.endsWith('.arpa') ||
        isPrivateOrReservedIp(host)
      ) {
        return null;
      }
      // Reject purely numeric/hex/octal obfuscated IPv4 hostnames
      if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) return null;
      return u;
    } catch {
      return null;
    }
  };

  const assertHostResolvesPublic = async (urlObj: URL): Promise<boolean> => {
    try {
      const host = urlObj.hostname.replace(/^\[|\]$/g, '');
      if (net.isIP(host)) return !isPrivateOrReservedIp(host);
      const records = await dns.promises.lookup(host, {all: true, verbatim: true});
      if (!records.length) return false;
      return records.every((r) => !isPrivateOrReservedIp(r.address));
    } catch {
      return false;
    }
  };

  const fetchPublicTextSafe = async (initialUrl: URL, maxBytes = 60000): Promise<string> => {
    let currentUrl: URL = initialUrl;
    for (let hop = 0; hop < 4; hop++) {
      if (!(await assertHostResolvesPublic(currentUrl))) return '';
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5500);
      try {
        const r = await fetch(currentUrl.toString(), {
          signal: ctrl.signal,
          redirect: 'manual',
          headers: {
            'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36',
            Accept: 'text/html,application/json,text/plain,*/*',
          },
        });
        if (r.status >= 300 && r.status < 400) {
          const loc = r.headers.get('location');
          if (!loc) return '';
          const nextUrl = isSafePublicHttpUrl(new URL(loc, currentUrl).toString());
          if (!nextUrl) return '';
          currentUrl = nextUrl;
          continue;
        }
        if (!r.ok) return '';
        const ct = String(r.headers.get('content-type') || '').toLowerCase();
        if (ct && !/(?:text\/|application\/(?:json|xhtml\+xml|xml))/.test(ct)) return '';
        const text = await r.text();
        return text.slice(0, maxBytes);
      } finally {
        clearTimeout(timer);
      }
    }
    return '';
  };

  const parseJsonLoose = <T,>(raw: string, fallback: T): T => {
    const t = String(raw || '').trim();
    if (!t) return fallback;
    try {
      return JSON.parse(t) as T;
    } catch {
      const m = t.match(/\{[\s\S]*\}/);
      if (m) {
        try {
          return JSON.parse(m[0]) as T;
        } catch {
          return fallback;
        }
      }
      return fallback;
    }
  };

  // API: Câmera Inteligente do Mercado — analisa foto do produto OU etiqueta de preço de gôndola
  app.post('/api/scan-product', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const authUser = await getAuthenticatedUser(req.headers.authorization);
      if (!authUser) {
        res.status(401).json({error: 'Entre na sua conta para usar a câmera inteligente.'});
        return;
      }
      if (!enforceApiRate(req, res, 'scan-product', authUser.id, 20, 60_000)) return;
      const {imageBase64, mimeType} = req.body || {};
      if (!imageBase64 || typeof imageBase64 !== 'string') {
        res.status(400).json({error: 'Imagem do produto não recebida.'});
        return;
      }

      const cleanBase64 = imageBase64.replace(/^data:[^,]+,/i, '').replace(/\s+/g, '').trim();
      if (cleanBase64.length < 40) {
        res.status(400).json({error: 'Imagem inválida ou vazia. Capture novamente.'});
        return;
      }
      const safeMime =
        typeof mimeType === 'string' && mimeType.startsWith('image/')
          ? mimeType.split(';')[0].trim().toLowerCase()
          : 'image/jpeg';

      const ai = getAiClient();
      const prompt =
        'Você é um especialista em reconhecimento de produtos de supermercado e farmácia no Brasil. ' +
        'Analise a imagem enviada, que pode ser: (A) foto direta da embalagem/produto, (B) foto de etiqueta de preço de gôndola/prateleira, ou (C) foto contendo embalagem + etiqueta ou código de barras/QR. ' +
        'Retorne JSON com: ' +
        '1) "nome": nome completo e claro do produto em português do Brasil (incluindo marca, tipo e peso/volume se visíveis; se for etiqueta abreviada como "ARROZ T JOAO TP1 5KG", expanda para "Arroz Tipo 1 Tio João 5kg"); ' +
        '2) "preco": número decimal do preço unitário em reais (ex.: 24.90) se houver preço legível na etiqueta/embalagem (priorize preço promocional/varejo da unidade, ignore preço por kg/litro de referência quando houver o preço da unidade). Se NÃO houver preço legível, retorne -1; ' +
        '3) "quantidade": inteiro >= 1 (padrão 1, ou número de unidades se houver vários itens idênticos ou pack explícito); ' +
        '4) "origem": "etiqueta" se veio de etiqueta de preço/gôndola, "embalagem" se veio da foto do produto, ou "misto" se ambos aparecem; ' +
        '5) "detalhes": resumo curto útil em até 80 caracteres (marca, peso, preço detectado ou código visível). ' +
        'Se a imagem não mostrar nenhum produto ou etiqueta identificável, retorne "nome": "".';

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: safeMime,
                data: cleanBase64,
              },
            },
            {text: prompt},
          ],
        },
        config: {
          thinkingConfig: {thinkingLevel: ThinkingLevel.LOW},
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              nome: {
                type: Type.STRING,
                description: 'Nome do produto em português com marca e peso/volume se visíveis.',
              },
              preco: {
                type: Type.NUMBER,
                description: 'Preço unitário em BRL se legível na foto, ou -1 se não houver preço visível.',
              },
              quantidade: {
                type: Type.INTEGER,
                description: 'Quantidade detectada, padrão 1.',
              },
              origem: {
                type: Type.STRING,
                description: 'Origem da leitura: etiqueta, embalagem ou misto.',
              },
              detalhes: {
                type: Type.STRING,
                description: 'Breve detalhe ou marca/peso identificado.',
              },
            },
            required: ['nome', 'preco', 'quantidade'],
          },
        },
      });

      const parsed = parseJsonLoose<{
        nome?: string;
        preco?: number | string | null;
        quantidade?: number;
        origem?: string;
        detalhes?: string;
      }>(response.text || '{}', {});

      const nome = String(parsed.nome || '').trim();
      const rawPreco = parseBrlPrice(parsed.preco);
      const preco = rawPreco !== null && rawPreco > 0 ? rawPreco : null;
      const quantidade =
        typeof parsed.quantidade === 'number' && Number.isFinite(parsed.quantidade) && parsed.quantidade >= 1
          ? Math.min(999, Math.round(parsed.quantidade))
          : 1;
      const origem = ['etiqueta', 'embalagem', 'misto'].includes(String(parsed.origem || '').toLowerCase())
        ? String(parsed.origem).toLowerCase()
        : 'embalagem';
      const detalhes = String(parsed.detalhes || '').trim();

      if (!nome) {
        res.status(422).json({
          error:
            'Não foi possível identificar o produto nesta foto. Aproxime a embalagem ou a etiqueta de preço com boa iluminação.',
        });
        return;
      }

      res.json({nome, preco, quantidade, origem, detalhes});
    } catch (err: unknown) {
      const msg =
        err instanceof Error ? err.message : 'Erro ao analisar a imagem do produto.';
      console.error('[scan-product]', msg);
      res.status(500).json({error: 'Não foi possível analisar a imagem do produto agora. Tente novamente.'});
    }
  });

  // API: Leitor de QR Code & Código de Barras — resolve produto via EAN/GTIN, texto estruturado, JSON ou URL/NFC-e
  app.post('/api/resolve-code', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const authUser = await getAuthenticatedUser(req.headers.authorization);
      if (!authUser) {
        res.status(401).json({error: 'Entre na sua conta para consultar produtos por código.'});
        return;
      }
      if (!enforceApiRate(req, res, 'resolve-code', authUser.id, 30, 60_000)) return;
      const rawCode = String(req.body?.code || '').trim().slice(0, 2000);
      const format = String(req.body?.format || '').trim().toLowerCase();
      if (!rawCode) {
        res.status(400).json({error: 'Código ou QR Code vazio.'});
        return;
      }

      // 1) QR Code em formato JSON (ex.: {"nome":"Arroz 5kg","preco":28.9,"qtd":1})
      if (rawCode.startsWith('{') && rawCode.endsWith('}')) {
        const obj = parseJsonLoose<Record<string, unknown>>(rawCode, {});
        const nome = String(obj.nome || obj.produto || obj.name || obj.product || obj.descricao || '').trim();
        const preco = parseBrlPrice(obj.preco ?? obj.valor ?? obj.price ?? obj.unitPrice);
        const qtdRaw = Number(obj.qtd ?? obj.quantidade ?? obj.qty ?? 1);
        const quantidade = Number.isFinite(qtdRaw) && qtdRaw >= 1 ? Math.round(qtdRaw) : 1;
        if (nome) {
          res.json({
            found: true,
            kind: 'qr_json',
            code: rawCode,
            nome,
            preco,
            quantidade,
            detalhes: 'Dados lidos diretamente do QR Code',
          });
          return;
        }
      }

      // 2) Código de barras numérico EAN-8 / EAN-13 / UPC / GTIN-14 (ou GS1 QR contendo (01)GTIN)
      const gs1Match = rawCode.match(/\(01\)(\d{8,14})/) || rawCode.match(/^01(\d{14})/);
      const digitsOnly = rawCode.replace(/\s+/g, '');
      const eanCode = gs1Match
        ? gs1Match[1].replace(/^0+(?=\d{13}$)/, '')
        : /^\d{8,14}$/.test(digitsOnly)
          ? digitsOnly
          : '';

      if (eanCode) {
        const endpoints = [
          `https://br.openfoodfacts.org/api/v2/product/${eanCode}.json?fields=product_name,product_name_pt,brands,quantity,generic_name_pt`,
          `https://world.openfoodfacts.org/api/v2/product/${eanCode}.json?fields=product_name,product_name_pt,brands,quantity`,
        ];
        for (const url of endpoints) {
          try {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 5000);
            const r = await fetch(url, {
              signal: ctrl.signal,
              headers: {'User-Agent': 'ENFapp/1.0 (Mercado Inteligente)'},
            });
            clearTimeout(timer);
            if (!r.ok) continue;
            const j = (await r.json().catch(() => null)) as {
              status?: number;
              product?: {
                product_name?: string;
                product_name_pt?: string;
                generic_name_pt?: string;
                brands?: string;
                quantity?: string;
              };
            } | null;
            if (j && j.status === 1 && j.product) {
              const baseName = (j.product.product_name_pt || j.product.product_name || j.product.generic_name_pt || '').trim();
              const brand = (j.product.brands || '').split(',')[0].trim();
              const qty = (j.product.quantity || '').trim();
              const parts = [baseName];
              if (brand && !baseName.toLowerCase().includes(brand.toLowerCase())) parts.push(brand);
              if (qty && !baseName.toLowerCase().includes(qty.toLowerCase())) parts.push(qty);
              const nome = parts.filter(Boolean).join(' ').trim();
              if (nome) {
                res.json({
                  found: true,
                  kind: 'barcode',
                  code: eanCode,
                  nome,
                  preco: null,
                  quantidade: 1,
                  detalhes: `Código ${eanCode} identificado`,
                });
                return;
              }
            }
          } catch {
            // tenta próximo endpoint
          }
        }
        res.json({
          found: false,
          kind: 'barcode',
          code: eanCode,
          nome: '',
          preco: null,
          quantidade: 1,
          detalhes: `Código ${eanCode} lido. Informe nome e preço para memorizar.`,
        });
        return;
      }

      // 3) QR Code com URL pública (página de produto, etiqueta digital ou NFC-e/SAT)
      const pubUrl = isSafePublicHttpUrl(rawCode);
      if (pubUrl) {
        let pageText = '';
        try {
          const rawHtml = await fetchPublicTextSafe(pubUrl, 60000);
          if (rawHtml) {
            pageText = rawHtml
              .replace(/<script[\s\S]*?<\/script>/gi, ' ')
              .replace(/<style[\s\S]*?<\/style>/gi, ' ')
              .replace(/<[^>]+>/g, ' ')
              .replace(/&nbsp;/gi, ' ')
              .replace(/&amp;/gi, '&')
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 7500);
          }
        } catch {
          pageText = '';
        }

        // Usa Gemini server-side para extrair produto(s) da página/NFC-e ou da própria URL
        try {
          const ai = getAiClient();
          const extractPrompt = pageText
            ? 'Analise o conteúdo extraído de um QR Code de produto ou cupom fiscal (NFC-e/SAT) no Brasil. ' +
              'Extraia o produto principal (nome, preco, quantidade) OU, se for um cupom fiscal com vários produtos, preencha o array "itens" (até 25 itens) com nome limpo, preço unitário em BRL e quantidade. ' +
              'URL: ' + pubUrl.toString() + '\nConteúdo:\n' + pageText
            : 'Analise esta URL lida de um QR Code de produto de mercado. Se a URL contiver nome de produto, marca ou preço nos parâmetros/caminho, extraia nome e preco; caso contrário retorne nome vazio. URL: ' +
              pubUrl.toString();

          const aiResp = await ai.models.generateContent({
            model: 'gemini-4-hydrogen',
            contents: extractPrompt,
            config: {
              thinkingConfig: {thinkingLevel: ThinkingLevel.LOW},
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  nome: {type: Type.STRING},
                  preco: {type: Type.NUMBER},
                  quantidade: {type: Type.INTEGER},
                  detalhes: {type: Type.STRING},
                  itens: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        nome: {type: Type.STRING},
                        preco: {type: Type.NUMBER},
                        quantidade: {type: Type.INTEGER},
                      },
                      required: ['nome', 'preco', 'quantidade'],
                    },
                  },
                },
                required: ['nome'],
              },
            },
          });

          const parsed = parseJsonLoose<{
            nome?: string;
            preco?: number | string;
            quantidade?: number;
            detalhes?: string;
            itens?: Array<{nome?: string; preco?: number | string; quantidade?: number}>;
          }>(aiResp.text || '{}', {});

          const itens = Array.isArray(parsed.itens)
            ? parsed.itens
                .map(it => ({
                  nome: String(it.nome || '').trim(),
                  preco: parseBrlPrice(it.preco) ?? 0,
                  quantidade:
                    typeof it.quantidade === 'number' && it.quantidade >= 1 ? Math.round(it.quantidade) : 1,
                }))
                .filter(it => it.nome.length > 0)
            : [];

          if (itens.length > 1) {
            res.json({
              found: true,
              kind: 'qr_receipt',
              code: rawCode,
              nome: itens[0].nome,
              preco: itens[0].preco > 0 ? itens[0].preco : null,
              quantidade: itens[0].quantidade,
              itens,
              detalhes: `${itens.length} produtos encontrados no QR Code`,
            });
            return;
          }

          const single = itens.length === 1 ? itens[0] : null;
          const nome = (single?.nome || String(parsed.nome || '')).trim();
          const pVal = single ? single.preco : parseBrlPrice(parsed.preco);
          const preco = pVal !== null && pVal > 0 ? pVal : null;
          const quantidade = single?.quantidade || (parsed.quantidade && parsed.quantidade >= 1 ? Math.round(parsed.quantidade) : 1);
          if (nome) {
            res.json({
              found: true,
              kind: 'qr_url',
              code: rawCode,
              nome,
              preco,
              quantidade,
              detalhes: String(parsed.detalhes || '').trim() || `Produto identificado via QR Code (${pubUrl.hostname})`,
            });
            return;
          }
        } catch (aiErr) {
          console.error('[resolve-code:url]', aiErr instanceof Error ? aiErr.message : aiErr);
        }

        // Fallback amigável a partir do slug da URL
        const slug = decodeURIComponent(pubUrl.pathname.split('/').filter(Boolean).pop() || '')
          .replace(/\.[a-z0-9]{2,5}$/i, '')
          .replace(/[-_]+/g, ' ')
          .trim();
        res.json({
          found: Boolean(slug && /[a-zA-ZÀ-ú]{3}/.test(slug)),
          kind: 'qr_url',
          code: rawCode,
          nome: /[a-zA-ZÀ-ú]{3}/.test(slug) ? slug : '',
          preco: null,
          quantidade: 1,
          detalhes: `QR Code lido (${pubUrl.hostname}). Confira ou informe os dados do produto.`,
        });
        return;
      }

      // 4) QR Code em texto livre ou delimitado (ex.: "Arroz 5kg|28,90|1", "Leite 1L - R$ 5,49")
      let nome = '';
      let preco: number | null = null;
      let quantidade = 1;

      if (/[|;\n]/.test(rawCode)) {
        const parts = rawCode
          .split(/[|;\n]+/)
          .map(s => s.trim())
          .filter(Boolean);
        for (const part of parts) {
          const kv = part.match(/^(?:nome|produto|item|desc(?:ricao)?)\s*[:=]\s*(.+)$/i);
          if (kv) {
            nome = kv[1].trim();
            continue;
          }
          const kp = part.match(/^(?:preco|preço|valor|price)\s*[:=]\s*(.+)$/i);
          if (kp) {
            preco = parseBrlPrice(kp[1]);
            continue;
          }
          const kq = part.match(/^(?:qtd|quant(?:idade)?|qty)\s*[:=]\s*(\d+)/i);
          if (kq) {
            quantidade = Math.max(1, parseInt(kq[1], 10) || 1);
            continue;
          }
          if (!nome && /[a-zA-ZÀ-ú]/.test(part) && !/^R\$\s*[\d.,]+$/i.test(part)) {
            nome = part;
          } else if (preco === null && /^(?:R\$\s*)?\d+(?:[.,]\d{1,2})?$/i.test(part)) {
            preco = parseBrlPrice(part);
          } else if (/^\d{1,3}$/.test(part) && quantidade === 1 && preco !== null) {
            quantidade = Math.max(1, parseInt(part, 10) || 1);
          }
        }
      } else {
        let txt = rawCode;
        const pm = txt.match(/R\$\s*(\d+(?:[.,]\d{1,2})?)/i) || txt.match(/\b(\d+[.,]\d{2})\b/);
        if (pm) {
          preco = parseBrlPrice(pm[1]);
          txt = txt.replace(pm[0], ' ');
        }
        const qm = txt.match(/\b(\d+)\s*(?:x|un|unid|unidades?)\b/i);
        if (qm) {
          quantidade = Math.max(1, parseInt(qm[1], 10) || 1);
          txt = txt.replace(qm[0], ' ');
        }
        nome = txt.replace(/[-–—]+/g, ' ').replace(/\s+/g, ' ').trim();
      }

      res.json({
        found: Boolean(nome),
        kind: format.includes('qr') ? 'qr_text' : 'code_text',
        code: rawCode,
        nome,
        preco,
        quantidade,
        detalhes: nome ? 'Produto preenchido pelo QR Code' : 'Código lido. Complete os campos abaixo.',
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Erro ao interpretar o código.';
      console.error('[resolve-code]', msg);
      res.status(500).json({error: 'Não foi possível ler os dados deste código agora.'});
    }
  });

  // API: Transcrição autenticada, com cota diária compartilhada com a Edge Function.
  app.get('/api/transcribe-audio', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const config = getTranscriptionSupabaseConfig();
    if (!config) { res.status(503).json({ok: false, engine: 'disabled'}); return; }
    try {
      const userId = await getTranscriptionUserId(req.headers.authorization, config);
      if (!userId) { res.status(401).json({error: 'Entre na sua conta para usar a transcrição.'}); return; }
      const ready = Boolean(process.env.GEMINI_API_KEY || process.env.API_KEY);
      res.status(ready ? 200 : 503).json({ok: ready, engine: 'gemini'});
    } catch {
      res.status(503).json({ok: false, error: 'Não foi possível validar a sessão agora.'});
    }
  });

  app.post('/api/transcribe-audio', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const config = getTranscriptionSupabaseConfig();
      if (!config) { res.status(503).json({error: 'Transcrição indisponível neste servidor.'}); return; }
      const authorization = req.headers.authorization || '';
      const userId = await getTranscriptionUserId(authorization, config);
      if (!userId) { res.status(401).json({error: 'Entre na sua conta para usar a transcrição.'}); return; }
      if (!enforceApiRate(req, res, 'transcribe-audio', userId, 12, 60_000)) return;
      if (!(process.env.GEMINI_API_KEY || process.env.API_KEY)) {
        res.status(503).json({error: 'Transcrição indisponível neste servidor.'}); return;
      }

      const {audioBase64, mimeType, context} = req.body || {};
      if (!audioBase64 || typeof audioBase64 !== 'string') {
        res.status(400).json({error: 'Áudio não recebido para transcrição.'}); return;
      }
      const cleanBase64 = audioBase64.replace(/^data:[^,]+,/i, '').replace(/\s+/g, '').trim();
      if (!cleanBase64 || cleanBase64.length < 64) {
        res.status(400).json({error: 'Áudio muito curto. Fale um pouco mais perto do microfone.'}); return;
      }
      if (cleanBase64.length > 8 * 1024 * 1024) {
        res.status(413).json({error: 'O áudio é muito longo. Grave um trecho menor.'}); return;
      }
      if (!/^[A-Za-z0-9+/=_-]+$/.test(cleanBase64)) {
        res.status(400).json({error: 'Formato de áudio inválido. Tente gravar novamente.'}); return;
      }

      const dataMimeMatch = /^data:([^;,]+)/i.exec(audioBase64);
      const rawMime = (typeof mimeType === 'string' && mimeType.trim() ? mimeType : dataMimeMatch?.[1] || '')
        .split(';')[0].trim().toLowerCase();
      const allowedMimes = new Set(['audio/webm','audio/mp4','audio/m4a','audio/x-m4a','audio/mpeg','audio/mp3','audio/ogg','audio/wav','audio/aac','audio/flac']);
      const safeMime = allowedMimes.has(rawMime)
        ? rawMime === 'audio/x-m4a' || rawMime === 'audio/m4a' ? 'audio/mp4' : rawMime === 'audio/mp3' ? 'audio/mpeg' : rawMime
        : 'audio/webm';
      const quotaResponse = await consumeTranscriptionQuota(config, authorization);
      if (quotaResponse === null) {
        res.status(503).json({error: 'Não foi possível validar o limite de uso. Tente novamente.'}); return;
      }
      if (!quotaResponse) {
        res.status(429).json({error: 'Você atingiu o limite diário de transcrições. Tente novamente amanhã.'}); return;
      }

      const ctxHint = typeof context === 'string' && context.trim() ? ' Contexto: ' + context.trim().slice(0, 120) + '.' : '';
      const promptText = 'Transcreva integralmente este áudio falado em português do Brasil (pt-BR) por um profissional de enfermagem.' + ctxHint + ' Aplique rigorosamente a norma ortográfica brasileira vigente, com todos os acentos gráficos, cedilha, crase, pontuação natural (vírgulas, pontos finais, dois-pontos e parágrafos quando apropriado) e grafia correta de termos clínicos e de enfermagem (ex.: PA, FC, FR, SpO2, Tax, HGT, glicemia, decúbito, curativo, administração, medicação, diurese, evacuação, paciente orientado, eupneico, afebril).' + ' Não invente informações que não foram ditas. Se não houver fala audível, retorne uma string vazia.' + ' Retorne APENAS o texto final transcrito, sem títulos, sem aspas, sem prefixos e sem comentários.';
      const ai = getAiClient();
      const parts = [{inlineData: {mimeType: safeMime, data: cleanBase64}}, {text: promptText}];
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error('Tempo limite excedido na transcrição.')), 20000);
      });
      const response = await Promise.race([
        ai.models.generateContent({model: 'gemini-4-hydrogen', contents: {parts}, config: {thinkingConfig: {thinkingLevel: ThinkingLevel.LOW}}}),
        timeoutPromise,
      ]).finally(() => { if (timeoutHandle) clearTimeout(timeoutHandle); });
      let rawText = typeof response.text === 'string' ? response.text : '';
      if (!rawText && Array.isArray(response.candidates)) {
        rawText = response.candidates.flatMap((c) => c?.content?.parts || []).map((p) => typeof p?.text === 'string' ? p.text : '').join(' ');
      }
      const text = rawText.replace(/^['“”\s]+|['“”\s]+$/g, '').trim();
      if (!text) { res.status(422).json({error: 'Não foi possível identificar fala no áudio. Tente gravar um trecho mais claro.'}); return; }
      res.json({text});
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Erro ao transcrever o áudio.';
      console.error('[transcribe-audio]', msg);
      const isTimeout = /tempo limite/i.test(msg);
      res.status(isTimeout ? 504 : 500).json({error: isTimeout ? 'A transcrição demorou mais que o esperado. Tente gravar um trecho menor ou tente novamente.' : 'Não foi possível transcrever o áudio agora. Verifique sua conexão e tente gravar novamente.'});
    }
  });
  // ===== Minha Bio — Link Público Persistente (/api/bio/publish, /api/bio/:slug, /b/:slug) =====
  const biosFile = path.resolve(__dirname, 'public-bios.json');
  type PublicBioRecord = {
    slug: string;
    ownerId?: string;
    nome: string;
    cargo: string;
    coren: string;
    cidade: string;
    disp: string;
    bio: string;
    whatsapp: string;
    tel: string;
    email: string;
    instagram: string;
    linkedin: string;
    facebook: string;
    tiktok: string;
    site: string;
    accent: string;
    avatar: string;
    updatedAt: number;
  };

  const toPublicBioView = (rec: PublicBioRecord): Omit<PublicBioRecord, 'ownerId'> => {
    const {ownerId: _omit, ...pub} = rec;
    return pub;
  };

  const readBiosStore = (): Record<string, PublicBioRecord> => {
    try {
      if (fs.existsSync(biosFile)) {
        const parsed = JSON.parse(fs.readFileSync(biosFile, 'utf-8'));
        if (parsed && typeof parsed === 'object') return parsed as Record<string, PublicBioRecord>;
      }
    } catch (err) {
      console.error('[bio:read-store]', err);
    }
    return {};
  };

  const writeBiosStore = (store: Record<string, PublicBioRecord>) => {
    fs.writeFileSync(biosFile, JSON.stringify(store), 'utf-8');
  };

  const sanitizeBioSlug = (raw: string): string => {
    const base = String(raw || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48);
    return base || 'profissional-enfapp';
  };

  const escHtmlAttr = (v: string): string =>
    String(v || '')
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

  const injectBioIntoHtml = (html: string, bio: PublicBioRecord | null): string => {
    if (!bio) return html;
    const pubBio = toPublicBioView(bio);
    const title = `${pubBio.nome || 'Cartão Digital'} · ${pubBio.cargo || 'Profissional de Enfermagem'}`;
    const desc =
      pubBio.bio?.slice(0, 150) ||
      [pubBio.cargo, pubBio.coren ? `COREN ${pubBio.coren}` : '', pubBio.cidade].filter(Boolean).join(' · ') ||
      'Cartão de Visita Digital profissional criado no ENFapp.';
    const safeJson = JSON.stringify(pubBio).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
    let out = html
      .replace(/<title>[\s\S]*?<\/title>/i, `<title>${escHtmlAttr(title)}</title>`)
      .replace(
        /<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i,
        `<meta name="description" content="${escHtmlAttr(desc)}">`
      )
      .replace(
        /<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/i,
        `<meta property="og:title" content="${escHtmlAttr(title)}">`
      )
      .replace(
        /<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/i,
        `<meta property="og:description" content="${escHtmlAttr(desc)}">`
      );
    const bootTag = `<script>window.__ENF_PUBLIC_BIO__=${safeJson};</script>`;
    if (out.includes('</head>')) {
      out = out.replace('</head>', `${bootTag}\n</head>`);
    } else {
      out = bootTag + out;
    }
    return out;
  };

  app.post('/api/bio/publish', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const authUser = await getAuthenticatedUser(req.headers.authorization);
      if (!authUser) {
        res.status(401).json({error: 'Entre na sua conta para publicar seu cartão digital.'});
        return;
      }
      if (!enforceApiRate(req, res, 'bio-publish', authUser.id, 15, 60_000)) return;
      const b = req.body || {};
      const clip = (v: unknown, max = 240) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
      const nome = clip(b.nome, 100);
      const rawSlug = clip(b.slug, 64) || nome;
      const slug = sanitizeBioSlug(rawSlug);
      const store = readBiosStore();
      const existing = store[slug];
      if (existing && existing.ownerId && existing.ownerId !== authUser.id) {
        const adminCheck = await verifyAdminUser(req.headers.authorization);
        if (!adminCheck.ok) {
          res.status(403).json({error: 'Este endereço já está em uso por outro profissional. Escolha outro link.'});
          return;
        }
      }
      const rawAvatar = typeof b.avatar === 'string' ? b.avatar.trim() : '';
      const safeAvatar =
        /^data:image\/(?:png|jpeg|jpg|webp);base64,[a-zA-Z0-9+/=]+$/i.test(rawAvatar) && rawAvatar.length <= 360_000
          ? rawAvatar
          : '';
      const rawAcc = clip(b.accent, 24);
      const accent = /^#[0-9a-fA-F]{3,8}$/.test(rawAcc) ? rawAcc : '#adff2f';

      const record: PublicBioRecord = {
        slug,
        ownerId: existing?.ownerId || authUser.id,
        nome,
        cargo: clip(b.cargo, 120),
        coren: clip(b.coren, 48),
        cidade: clip(b.cidade, 80),
        disp: clip(b.disp, 90),
        bio: clip(b.bio, 800),
        whatsapp: clip(b.whatsapp, 32),
        tel: clip(b.tel, 32),
        email: clip(b.email, 120),
        instagram: sanitizeSafeExternalUrl(b.instagram, 160),
        linkedin: sanitizeSafeExternalUrl(b.linkedin, 180),
        facebook: sanitizeSafeExternalUrl(b.facebook, 180),
        tiktok: sanitizeSafeExternalUrl(b.tiktok, 160),
        site: sanitizeSafeExternalUrl(b.site, 200),
        accent,
        avatar: safeAvatar,
        updatedAt: Date.now(),
      };

      store[slug] = record;
      writeBiosStore(store);
      res.json({ok: true, slug, path: `/b/${slug}`});
    } catch (err: unknown) {
      console.error('[bio:publish]', err);
      res.status(500).json({error: 'Não foi possível publicar seu cartão digital agora. Tente novamente.'});
    }
  });

  app.get('/api/bio/:slug', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const slug = sanitizeBioSlug(req.params.slug || '');
    const store = readBiosStore();
    const record = store[slug];
    if (!record) {
      res.status(404).json({error: 'Cartão digital não encontrado.'});
      return;
    }
    res.json({ok: true, bio: toPublicBioView(record)});
  });

  // OAuth callback route (works in both dev and production)
  app.get(['/auth/callback', '/auth/callback/'], (_req, res) => {
    const candidates = [
      path.resolve(__dirname, 'dist/auth/callback/index.html'),
      path.resolve(__dirname, 'public/auth/callback/index.html'),
    ];
    for (const file of candidates) {
      if (fs.existsSync(file)) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.send(fs.readFileSync(file, 'utf-8'));
        return;
      }
    }
    res.status(404).send('Callback não encontrado.');
  });

  // Disable HMR client script to prevent WebSocket errors behind proxy
  app.get('/@vite/client', (_req, res) => {
    res.setHeader('Content-Type', 'application/javascript');
    res.send('/* HMR disabled */\n');
  });

  if (!isProd) {
    const viteReady = (async () => {
      const {createServer: createViteServer} = await import('vite');
      return createViteServer({
        server: {middlewareMode: true, hmr: false},
        appType: 'spa',
      });
    })();
    viteReady.catch((err) => {
      console.error('[vite:init]', err);
    });

    app.get(['/b/:slug', '/b/:slug/'], async (req, res, next) => {
      try {
        const vite = await viteReady;
        const slug = sanitizeBioSlug(req.params.slug || '');
        const store = readBiosStore();
        const record = store[slug] || null;
        const rawHtml = fs.readFileSync(path.resolve(__dirname, 'index.html'), 'utf-8');
        const transformed = await vite.transformIndexHtml(req.originalUrl, rawHtml);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.send(injectBioIntoHtml(transformed, record));
      } catch (err) {
        next(err);
      }
    });
    app.use('/api', (_req, res) => {
      res.status(404).json({error: 'Rota de API não encontrada.'});
    });
    app.use(async (req, res, next) => {
      try {
        const vite = await viteReady;
        vite.middlewares(req, res, next);
      } catch (err) {
        next(err);
      }
    });
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.get(['/b/:slug', '/b/:slug/'], (req, res) => {
      const slug = sanitizeBioSlug(req.params.slug || '');
      const store = readBiosStore();
      const record = store[slug] || null;
      const rawHtml = fs.readFileSync(path.resolve(distDir, 'index.html'), 'utf-8');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.send(injectBioIntoHtml(rawHtml, record));
    });
    app.use('/api', (_req, res) => {
      res.status(404).json({error: 'Rota de API não encontrada.'});
    });
    app.use(
      express.static(distDir, {
        index: false,
        setHeaders(res, filePath) {
          if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          } else if (filePath.endsWith('sw.js') || filePath.endsWith('index.html')) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          }
        },
      })
    );
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  // Global error handler: log full technical details on server, return only a simple message to clients
  app.use((err: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error('[server:error]', req.method, req.originalUrl, err);
    if (res.headersSent) return;
    if (req.path.startsWith('/api')) {
      res.status(500).json({error: 'Ocorreu um erro interno. Tente novamente em instantes.'});
      return;
    }
    res.status(500).type('text/plain; charset=utf-8').send('Ocorreu um erro interno. Tente novamente em instantes.');
  });

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`ENFapp server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});

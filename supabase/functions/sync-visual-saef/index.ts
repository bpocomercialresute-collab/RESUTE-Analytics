// Supabase Edge Function `sync-visual-saef`: imports one company's Visual SAEF
// sales (/relacaovendaitem) into `vendas`.
//
// Caller contract. Only the Analytics secure proxy (api/secure-proxy.js) calls
// this function. The proxy authenticates the user, checks that a super_admin
// or an admin of that company asked for the sync, and forwards the request
// with the service-role key. The function therefore accepts exactly that key
// and nothing else: the anon key and user tokens get 403 even though the
// gateway's legacy JWT check lets them through. There is no CORS, because no
// browser calls the function directly.
//
// Data contract. Rows are mapped the same way as the admin console sync
// (SYNC_ADAPTERS.visual_saef in js/auth.js): ISO dates, numeric quantity and
// value, `origem = 'api'`, and an `id_externo` that is unique per import. The
// import replaces the company's `origem = 'api'` rows in the synced period:
// new rows are written first, old ones are deleted only after every new row
// is in, and a failed write removes the partial new rows, so a failure never
// leaves the period empty or doubled.
//
// Logs carry counts, periods and HTTP status codes only: never tokens,
// credentials, response bodies or sales rows.
//
// The file has no remote imports so it can be unit tested in Node
// (tests/sync-visual-saef.test.js) with fake fetch and env.

type Env = { get(name: string): string | undefined };
type Deps = { fetch: typeof fetch; env: Env; now?: () => number };
type Row = Record<string, unknown>;

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_PERIOD_DAYS = 366;
const INSERT_BATCH = 300;
const REQUEST_TIMEOUT_MS = 30_000;
// The function's wall-clock limit is 150 s; stop reading SAEF early enough to
// leave time for the writes, so a slow API fails before anything is written.
const FETCH_BUDGET_MS = 90_000;
const TIME_ZONE = 'America/Sao_Paulo';

export class SyncError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function log(message: string) {
  console.log(`[sync-visual-saef] ${message}`);
}

// Constant-time comparison so the response time does not reveal how much of
// a guessed key matched.
function sameSecret(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  let diff = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

export function isServiceRoleCaller(req: Request, serviceKey: string | undefined): boolean {
  if (!serviceKey) return false;
  const header = req.headers.get('authorization') || '';
  const match = header.match(/^Bearer\s+(\S+)$/i);
  return !!match && sameSecret(match[1], serviceKey);
}

// ── Dates ────────────────────────────────────────────────────────────────

function isRealDate(y: number, m: number, d: number): boolean {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

function parseIsoDay(value: unknown): Date | null {
  const s = String(value ?? '');
  if (!ISO_DATE_RE.test(s)) return null;
  const [y, m, d] = s.split('-').map(Number);
  return isRealDate(y, m, d) ? new Date(Date.UTC(y, m - 1, d)) : null;
}

function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function saefDay(d: Date): string {
  return String(d.getUTCDate()).padStart(2, '0') + String(d.getUTCMonth() + 1).padStart(2, '0') + d.getUTCFullYear();
}

export function todayInBrazil(nowMs: number): Date {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(nowMs));
  return parseIsoDay(parts) as Date;
}

// Same rules as _cvData in js/auth.js: Excel serials, ISO and dd/mm/yyyy;
// an impossible date (31/02) becomes null instead of failing the whole batch.
export function toIsoDate(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const s = String(value).trim();
  if (/^\d+(?:[.,]\d+)?$/.test(s)) {
    const serial = Number(s.replace(',', '.'));
    if (serial > 0 && serial < 100000) {
      return new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86400000).toISOString().slice(0, 10);
    }
  }
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return isRealDate(+iso[1], +iso[2], +iso[3]) ? iso[0] : null;
  const br = s.match(/^(\d{2})[/-](\d{2})[/-](\d{4})/);
  if (br) return isRealDate(+br[3], +br[2], +br[1]) ? `${br[3]}-${br[2]}-${br[1]}` : null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

// Calendar months inside [start, end]: the Visual SAEF API rejects long ranges,
// so the admin console sync also reads one month per request.
export function monthWindows(start: Date, end: Date): Array<[Date, Date]> {
  const windows: Array<[Date, Date]> = [];
  let cur = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
  while (cur <= end) {
    const monthEnd = new Date(Date.UTC(cur.getUTCFullYear(), cur.getUTCMonth() + 1, 0));
    windows.push([cur < start ? start : cur, monthEnd > end ? end : monthEnd]);
    cur = new Date(Date.UTC(cur.getUTCFullYear(), cur.getUTCMonth() + 1, 1));
  }
  return windows;
}

// ── Numbers (parseSmartNumber and _comercialNumeroApi in js/) ─────────────

function parseSmartNumber(value: unknown): number {
  if (value === null || value === undefined || value === '') return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  let raw = String(value).trim();
  if (!raw) return 0;
  let negative = /^\(.*\)$/.test(raw);
  raw = raw.replace(/[()]/g, '').replace(/[−–—]/g, '-');
  if (raw.indexOf('-') !== -1) negative = true;
  raw = raw.replace(/R\$/gi, '').replace(/\s+/g, '').replace(/[^\d,.-]/g, '').replace(/-/g, '');
  const hasComma = raw.indexOf(',') >= 0;
  const hasDot = raw.indexOf('.') >= 0;
  if (hasComma && hasDot) {
    raw = raw.lastIndexOf(',') > raw.lastIndexOf('.') ? raw.replace(/\./g, '').replace(',', '.') : raw.replace(/,/g, '');
  } else if (hasComma) {
    const parts = raw.split(',');
    const thousands = parts.length > 2 && parts.slice(1).every((p) => p.length === 3);
    raw = thousands ? parts.join('') : parts.slice(0, -1).join('') + '.' + parts[parts.length - 1];
  } else if (hasDot) {
    const parts = raw.split('.');
    const tail = parts[parts.length - 1] || '';
    raw = parts.length > 2 || tail.length === 3 ? raw.replace(/\./g, '') : raw;
  }
  const num = Number(raw);
  if (!Number.isFinite(num)) return 0;
  return negative ? -Math.abs(num) : num;
}

export function apiNumber(value: unknown): number {
  if (value === null || value === undefined || value === '') return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const text = String(value).trim();
  if (!text) return 0;
  // In JSON a single dot is the decimal separator.
  if (text.indexOf(',') < 0 && /^-?\d+(?:\.\d+)?$/.test(text)) {
    const n = Number(text);
    return Number.isFinite(n) ? n : 0;
  }
  return parseSmartNumber(text);
}

// ── Mapping (SYNC_ADAPTERS.visual_saef in js/auth.js) ──────────────────────

function pick(item: Row, keys: string[]): unknown {
  const lower: Row = {};
  for (const k of Object.keys(item)) lower[k.toLowerCase().replace(/[\s_-]/g, '')] = item[k];
  for (const k of keys) {
    const v = lower[k.toLowerCase().replace(/[\s_-]/g, '')];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return null;
}

const text = (item: Row, keys: string[]) => String(pick(item, keys) ?? '');
const PEDIDO = ['numeropedido', 'numpedido', 'pedido', 'cdpedido', 'nrpedido'];
const PRODUTO = ['descricaoitem', 'descitem', 'produto', 'descricao', 'descricaoproduto', 'nmproduto'];
const DT_SAIDA = ['datafaturamento', 'dataatendimento', 'datasaida', 'dtsaida', 'datavenda'];

export function mapSales(lista: Row[], empresaId: string, empresaNome: string, importId: string): Row[] {
  const used = new Set<string>();
  return lista.map((item, idx) => {
    const pedidoBase = String(pick(item, [...PEDIDO, 'idvenda', 'codigo']) ?? '').trim();
    const itemBase = String(pick(item, ['iditem', 'codigoitem', 'seq', 'cditem', 'nritem', 'item']) ?? '').trim();
    const altBase = String(pick(item, ['id', 'chave']) ?? '').trim();
    const produtoBase = text(item, PRODUTO).trim();
    const dataBase = toIsoDate(pick(item, DT_SAIDA)) ?? '';
    let baseId = [pedidoBase || altBase || 'api', itemBase, dataBase, produtoBase || String(idx + 1)]
      .filter(Boolean)
      .join('_')
      .replace(/[^\w.-]+/g, '_');
    if (!baseId) baseId = `api_${idx}`;
    let finalId = baseId;
    for (let n = 2; used.has(finalId); n += 1) finalId = `${baseId}__${n}`;
    used.add(finalId);
    return {
      empresa_id: empresaId,
      origem: 'api',
      id_externo: `${importId}${String(idx).padStart(8, '0')}_${finalId}`,
      num_pedido: text(item, PEDIDO),
      produto: text(item, PRODUTO),
      qtd: apiNumber(pick(item, ['quantidadevenda', 'quantidade', 'qtd', 'qtde'])) || 0,
      dt_emissao: toIsoDate(pick(item, ['dataemissao', 'dtemissao', 'emissao'])),
      dt_saida: toIsoDate(pick(item, DT_SAIDA)),
      valor: apiNumber(pick(item, ['valortotal', 'valor', 'vltotal', 'totalitem', 'vlitem', 'valoritem'])) || 0,
      vendedor: text(item, ['nomevendedor', 'vendedor', 'representante', 'nomerepresentante']),
      industria: text(item, ['industria', 'fabricante', 'fornecedor', 'marca']),
      cliente: text(item, ['nomecliente', 'cliente', 'razaosocial']),
      grupo: text(item, ['nomadacategoria', 'nomedacategoria', 'grupocategoria', 'grupo', 'categoria']),
      uf: text(item, ['uf', 'estado', 'ufcliente', 'siglaestado']),
      cidade: text(item, ['cidade', 'municipio', 'nomecidade']),
      empresa_nome: empresaNome,
    };
  });
}

// ── Visual SAEF endpoints (normalizeVisualSaefBaseUrl in the proxy) ─────────

export function visualSaefBase(apiUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(String(apiUrl || '').trim());
  } catch {
    throw new SyncError(422, 'URL da API Visual Saef invalida para esta empresa.');
  }
  if (parsed.protocol !== 'https:') throw new SyncError(422, 'A URL da API Visual Saef precisa usar https.');
  parsed.hash = '';
  parsed.search = '';
  if (/^\/(?:scalar|swagger)(?:\/|$)/i.test(parsed.pathname) || /^\/api\/v1(?:\/|$)/i.test(parsed.pathname)) {
    parsed.pathname = '/';
  }
  return parsed;
}

export function visualSaefRoutes(base: URL): { login: string; vendas: string } {
  // api-vmtre still serves the legacy routes; every other host uses /api/v1.
  return /(^|\.)api-vmtre\.visualsaef\.com$/i.test(base.hostname)
    ? { login: '/login', vendas: '/relacaovendaitem' }
    : { login: '/api/v1/login', vendas: '/api/v1/relacaovendaitem' };
}

function endpoint(base: URL, path: string, params: Record<string, string>): string {
  const url = new URL(base.toString().replace(/\/$/, '') + path);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url.toString();
}

// ── HTTP helpers ─────────────────────────────────────────────────────────

async function timedFetch(deps: Deps, url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await deps.fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function restClient(deps: Deps, supabaseUrl: string, serviceKey: string) {
  const base = supabaseUrl.replace(/\/+$/, '') + '/rest/v1/';
  const headers = (extra: Record<string, string> = {}) => ({
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    Accept: 'application/json',
    ...extra,
  });
  return {
    async select(path: string): Promise<Row[]> {
      const r = await timedFetch(deps, base + path, { method: 'GET', headers: headers() });
      if (!r.ok) throw new SyncError(502, `Falha ao ler ${path.split('?')[0]}: HTTP ${r.status}.`);
      const data = await r.json();
      return Array.isArray(data) ? data : [];
    },
    async write(method: string, path: string, body?: unknown, prefer = 'return=minimal'): Promise<Response> {
      return timedFetch(deps, base + path, {
        method,
        headers: headers({ 'Content-Type': 'application/json', Prefer: prefer }),
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    },
  };
}

// ── Handler ──────────────────────────────────────────────────────────────

export async function handleSync(req: Request, deps: Deps): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204 });
  if (req.method !== 'POST') return reply(405, { erro: 'Metodo nao permitido.' });

  const supabaseUrl = deps.env.get('SUPABASE_URL');
  const serviceKey = deps.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !serviceKey) return reply(500, { erro: 'Funcao sem configuracao do Supabase.' });
  if (!isServiceRoleCaller(req, serviceKey)) return reply(403, { erro: 'Chamada permitida apenas pelo proxy do Analytics.' });

  const now = deps.now ?? Date.now;
  const startedAt = now();
  let empresaId = '';
  try {
    const body = (await req.json().catch(() => null)) as Row | null;
    empresaId = String(body?.empresa_id ?? '').trim();
    if (!UUID_RE.test(empresaId)) throw new SyncError(400, 'empresa_id invalido.');

    const db = restClient(deps, supabaseUrl, serviceKey);
    const id = encodeURIComponent(empresaId);

    const configs = await db.select(`api_config?empresa_id=eq.${id}&ativo=eq.true&select=api_url,api_user,api_pass,sistema&limit=2`);
    if (configs.length === 0) throw new SyncError(404, 'Integracao nao encontrada ou inativa para esta empresa.');
    if (configs.length > 1) throw new SyncError(409, 'Mais de uma integracao ativa para esta empresa.');
    const cfg = configs[0];
    const sistema = String(cfg.sistema || 'visual_saef').toLowerCase();
    if (sistema !== 'visual_saef') throw new SyncError(422, 'Sistema da integracao nao suportado por esta funcao.');
    const clientId = String(cfg.api_user ?? '');
    const clientSecret = String(cfg.api_pass ?? '');
    if (!clientId || !clientSecret) throw new SyncError(422, 'Credenciais da API nao configuradas para esta empresa.');
    const base = visualSaefBase(String(cfg.api_url ?? ''));
    const routes = visualSaefRoutes(base);

    const empresas = await db.select(`empresas?id=eq.${id}&select=nome&limit=1`);
    const empresaNome = String(empresas[0]?.nome ?? '');

    // Period: explicit data_inicio/data_fim, or from the last synced day
    // (re-read, since it may have been partial) up to today in Brazil.
    const today = todayInBrazil(startedAt);
    let start: Date | null;
    let end: Date | null;
    if (body?.data_inicio !== undefined || body?.data_fim !== undefined) {
      start = parseIsoDay(body?.data_inicio);
      end = parseIsoDay(body?.data_fim ?? isoDay(today));
      if (!start || !end) throw new SyncError(400, 'data_inicio e data_fim devem estar no formato AAAA-MM-DD.');
    } else {
      const logs = await db.select(`sync_log?empresa_id=eq.${id}&select=ultima_data&order=ultima_sync.desc.nullslast&limit=1`);
      const last = parseIsoDay(String(logs[0]?.ultima_data ?? '').slice(0, 10));
      start = last && last <= today ? last : new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
      end = today;
    }
    if (start > end) throw new SyncError(400, 'data_inicio posterior a data_fim.');
    if ((end.getTime() - start.getTime()) / 86400000 >= MAX_PERIOD_DAYS) {
      throw new SyncError(400, `Periodo maior que ${MAX_PERIOD_DAYS} dias.`);
    }
    const periodo = `${isoDay(start)} a ${isoDay(end)}`;

    // Login (the Visual SAEF API takes the credentials as query parameters).
    const loginResp = await timedFetch(deps, endpoint(base, routes.login, { client_id: clientId, client_secret: clientSecret }), {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!loginResp.ok) throw new SyncError(502, `Login na API Visual Saef falhou: HTTP ${loginResp.status}.`);
    const loginData = (await loginResp.json().catch(() => ({}))) as Row;
    const token = loginData.token || loginData.Token || loginData.access_token || loginData.accessToken;
    if (typeof token !== 'string' || !token) throw new SyncError(502, 'A API Visual Saef nao retornou token.');

    const lista: Row[] = [];
    for (const [from, to] of monthWindows(start, end)) {
      if (now() - startedAt > FETCH_BUDGET_MS) throw new SyncError(504, 'Tempo esgotado ao buscar vendas; use um periodo menor.');
      const r = await timedFetch(deps, endpoint(base, routes.vendas, { DataInicio: saefDay(from), DataTermino: saefDay(to) }), {
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
      });
      if (!r.ok) throw new SyncError(502, `Busca de vendas falhou: HTTP ${r.status} (${isoDay(from)} a ${isoDay(to)}).`);
      const raw = await r.json();
      const items = Array.isArray(raw) ? raw : (raw?.data ?? raw?.itens ?? raw?.items ?? raw?.result ?? raw?.dados ?? raw?.registros ?? []);
      if (!Array.isArray(items)) throw new SyncError(502, 'Resposta de vendas da API Visual Saef em formato inesperado.');
      for (const item of items) if (item && typeof item === 'object') lista.push(item as Row);
    }

    if (lista.length === 0) {
      // An empty answer never deletes what is already stored.
      await recordSync(db, empresaId, end, 0, `Sem dados de ${periodo}`);
      log(`empresa=${empresaId} periodo=${periodo} itens=0`);
      return reply(200, { sucesso: true, novos: 0, total_api: 0, periodo, mensagem: 'Sem dados no periodo.' });
    }

    const importId = `api_${startedAt}_`;
    const registros = mapSales(lista, empresaId, empresaNome, importId);
    const newRows = `vendas?empresa_id=eq.${id}&id_externo=like.${encodeURIComponent(importId)}*`;

    try {
      for (let i = 0; i < registros.length; i += INSERT_BATCH) {
        const r = await db.write('POST', 'vendas', registros.slice(i, i + INSERT_BATCH));
        if (!r.ok) throw new SyncError(502, `Falha ao gravar vendas: HTTP ${r.status}.`);
      }
      const old = await db.write(
        'DELETE',
        `vendas?empresa_id=eq.${id}&origem=eq.api&dt_saida=gte.${isoDay(start)}&dt_saida=lte.${isoDay(end)}&id_externo=not.like.${encodeURIComponent(importId)}*`,
      );
      if (!old.ok) throw new SyncError(502, `Falha ao substituir vendas antigas: HTTP ${old.status}.`);
    } catch (err) {
      const cleanup = await db.write('DELETE', newRows).catch(() => null);
      log(`empresa=${empresaId} periodo=${periodo} gravacao falhou; limpeza ${cleanup?.ok ? 'ok' : 'falhou'}`);
      throw err;
    }

    await recordSync(db, empresaId, end, registros.length, `${registros.length} registros de ${periodo}`);
    log(`empresa=${empresaId} periodo=${periodo} itens=${lista.length} gravados=${registros.length} ms=${now() - startedAt}`);
    return reply(200, {
      sucesso: true,
      novos: registros.length,
      total_api: lista.length,
      periodo,
      mensagem: `${registros.length} registros importados com sucesso.`,
    });
  } catch (err) {
    const timedOut = (err as { name?: string } | null)?.name === 'AbortError';
    const status = err instanceof SyncError ? err.status : timedOut ? 504 : 500;
    const message = err instanceof SyncError
      ? err.message
      : timedOut ? 'Tempo esgotado aguardando uma resposta externa.' : 'Erro interno na sincronizacao.';
    // Only our own messages reach the log and the caller; raw errors can
    // carry URLs with credentials or fragments of upstream responses.
    console.error(`[sync-visual-saef] empresa=${empresaId || '-'} status=${status} ${message}`);
    return reply(status, { erro: message });
  }
}

async function recordSync(db: ReturnType<typeof restClient>, empresaId: string, end: Date, total: number, mensagem: string) {
  const r = await db.write(
    'POST',
    'sync_log?on_conflict=empresa_id',
    { empresa_id: empresaId, ultima_sync: new Date().toISOString(), ultima_data: isoDay(end), total_registros: total, status: 'ok', mensagem },
    'resolution=merge-duplicates,return=minimal',
  );
  if (!r.ok) log(`empresa=${empresaId} sync_log nao atualizado: HTTP ${r.status}`);
}

declare const Deno: { serve(handler: (req: Request) => Promise<Response>): unknown; env: Env } | undefined;

if (typeof Deno !== 'undefined') {
  Deno.serve((req) => handleSync(req, { fetch, env: Deno.env }));
}

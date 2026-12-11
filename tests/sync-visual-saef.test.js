const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');

const FUNCTION_FILE = path.resolve(__dirname, '../supabase/functions/sync-visual-saef/index.ts');
// Fake credentials generated per run, so no literal looks like a secret.
const SERVICE_KEY = `service-${randomUUID()}`;
const ANON_KEY = `anon-${randomUUID()}`;
const EMPRESA = '11111111-1111-4111-8111-111111111111';
const SECRET = `client-${randomUUID()}`;
const SAEF_TOKEN = `token-${randomUUID()}`;
// 2026-12-11 15:00 in Brazil.
const NOW = Date.UTC(2026, 11, 11, 18, 0, 0);

let mod;
test.before(async () => {
  mod = await import(pathToFileURL(FUNCTION_FILE).href);
});

function env(values = {}) {
  const all = { SUPABASE_URL: 'https://db.example.test', SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY, ...values };
  return { get: (name) => all[name] };
}

function request(body, { method = 'POST', key = SERVICE_KEY } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = `Bearer ${key}`;
  return new Request('https://fn.example.test/functions/v1/sync-visual-saef', {
    method,
    headers,
    body: method === 'POST' || method === 'PUT' ? JSON.stringify(body) : undefined,
  });
}

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const SALE_NOV = {
  numeroPedido: 501,
  codigoItem: 'P-1',
  codigoPermanente: 'CP1',
  descricaoItem: 'Vassoura Luxo',
  quantidadeVenda: '12',
  valorTotal: '1.234,56',
  dataEmissao: '27/11/2026',
  dataFaturamento: '28/11/2026',
  nomeCliente: 'Cliente Sigiloso Ltda',
  nomeVendedor: 'Vendedor A',
  uf: 'SP',
};

// A fake network: Supabase REST at db.example.test and Visual SAEF at
// saef.example.test (or api-vmtre for the legacy routes).
function fakeNetwork(overrides = {}) {
  const calls = [];
  const state = {
    configs: [{ api_url: 'https://saef.example.test/api/v1', api_user: 'client-id', api_pass: SECRET, sistema: 'visual_saef' }],
    lastSync: [{ ultima_data: '2026-11-28' }],
    salesByWindow: { '28112026': [SALE_NOV, { ...SALE_NOV, codigoItem: 'P-2', descricaoItem: 'Rodo', valorTotal: 10 }], '01122026': [] },
    ...overrides,
  };
  const fetchFn = async (url, init = {}) => {
    const u = new URL(url);
    const call = { url: u, method: init.method || 'GET', headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    if (u.hostname === 'db.example.test') {
      const table = u.pathname.replace('/rest/v1/', '');
      if (table === 'api_config') return json(200, state.configs);
      if (table === 'empresas') return json(200, [{ nome: 'Varremaster' }]);
      if (table === 'sync_log' && call.method === 'GET') return json(200, state.lastSync);
      if (table === 'sync_log') return new Response(null, { status: 201 });
      if (table === 'vendas' && call.method === 'POST') return new Response(null, { status: state.insertStatus || 201 });
      if (table === 'vendas' && call.method === 'DELETE') return new Response(null, { status: state.deleteStatus || 204 });
    }
    if (u.pathname.endsWith('/login')) {
      if (state.loginStatus) return new Response('detalhe interno com segredo', { status: state.loginStatus });
      return json(200, { token: SAEF_TOKEN });
    }
    if (u.pathname.endsWith('/relacaovendaitem')) {
      return json(200, state.salesByWindow[u.searchParams.get('DataInicio')] || []);
    }
    throw new Error(`unexpected ${call.method} ${url}`);
  };
  return { calls, state, fetch: fetchFn };
}

async function run(net, body = { empresa_id: EMPRESA }, opts = {}) {
  const logs = [];
  const orig = { log: console.log, error: console.error };
  console.log = (...a) => logs.push(a.join(' '));
  console.error = (...a) => logs.push(a.join(' '));
  try {
    const res = await mod.handleSync(request(body, opts), { fetch: net.fetch, env: opts.env || env(), now: () => NOW });
    const text = await res.text();
    return { res, body: text ? JSON.parse(text) : null, logs: logs.join('\n') };
  } finally {
    console.log = orig.log;
    console.error = orig.error;
  }
}

const vendasCalls = (net) => net.calls.filter((c) => c.url.pathname === '/rest/v1/vendas');

test('only the service-role key is accepted; anon and user tokens are refused before any I/O', async () => {
  for (const key of [ANON_KEY, 'user-jwt', null, SERVICE_KEY + 'x']) {
    const net = fakeNetwork();
    const { res, body } = await run(net, { empresa_id: EMPRESA }, { key });
    assert.equal(res.status, 403, String(key));
    assert.match(body.erro, /proxy do Analytics/);
    assert.equal(net.calls.length, 0);
  }
});

test('no CORS: preflight gets 204 without allow headers, other methods get 405', async () => {
  const pre = await mod.handleSync(request(null, { method: 'OPTIONS' }), { fetch: () => assert.fail(), env: env() });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), null);
  const get = await mod.handleSync(request(null, { method: 'GET' }), { fetch: () => assert.fail(), env: env() });
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('access-control-allow-origin'), null);
});

test('missing Supabase settings fail closed', async () => {
  const net = fakeNetwork();
  const { res } = await run(net, { empresa_id: EMPRESA }, { env: env({ SUPABASE_SERVICE_ROLE_KEY: undefined }) });
  assert.equal(res.status, 500);
  assert.equal(net.calls.length, 0);
});

test('empresa_id must be a UUID', async () => {
  for (const empresa_id of ['', 'abc', `${EMPRESA}&id=neq.x`]) {
    const net = fakeNetwork();
    const { res } = await run(net, { empresa_id });
    assert.equal(res.status, 400);
    assert.equal(net.calls.length, 0);
  }
});

test('imports from the last synced day, month by month, writing new rows before deleting old ones', async () => {
  const net = fakeNetwork();
  const { res, body, logs } = await run(net);
  assert.equal(res.status, 200);
  assert.deepEqual(body, { sucesso: true, novos: 2, total_api: 2, periodo: '2026-11-28 a 2026-12-11', mensagem: '2 registros importados com sucesso.' });

  const saef = net.calls.filter((c) => c.url.hostname === 'saef.example.test');
  assert.deepEqual(saef.map((c) => c.url.pathname), ['/api/v1/login', '/api/v1/relacaovendaitem', '/api/v1/relacaovendaitem']);
  assert.equal(saef[0].url.searchParams.get('client_secret'), SECRET);
  assert.deepEqual(saef.slice(1).map((c) => [c.url.searchParams.get('DataInicio'), c.url.searchParams.get('DataTermino')]), [
    ['28112026', '30112026'],
    ['01122026', '11122026'],
  ]);
  assert.equal(saef[1].headers.Authorization, `Bearer ${SAEF_TOKEN}`);

  const writes = vendasCalls(net);
  assert.deepEqual(writes.map((c) => c.method), ['POST', 'DELETE']);
  const [row, row2] = writes[0].body;
  assert.equal(row.origem, 'api');
  assert.equal(row.empresa_id, EMPRESA);
  assert.equal(row.produto, 'Vassoura Luxo');
  assert.equal(row.num_pedido, '501');
  assert.equal(row.qtd, 12);
  assert.equal(row.valor, 1234.56);
  assert.equal(row.dt_emissao, '2026-11-27');
  assert.equal(row.dt_saida, '2026-11-28');
  assert.equal(row.cliente, 'Cliente Sigiloso Ltda');
  assert.equal(row.empresa_nome, 'Varremaster');
  assert.match(row.id_externo, new RegExp(`^api_${NOW}_00000000_501_P-1_2026-11-28_Vassoura_Luxo$`));
  assert.notEqual(row.id_externo, row2.id_externo);

  const del = writes[1].url;
  assert.deepEqual(del.searchParams.getAll('dt_saida'), ['gte.2026-11-28', 'lte.2026-12-11']);
  assert.equal(del.searchParams.get('origem'), 'eq.api');
  assert.equal(del.searchParams.get('id_externo'), `not.like.api_${NOW}_*`);
  for (const c of net.calls.filter((c) => c.url.hostname === 'db.example.test')) {
    assert.equal(c.headers.Authorization, `Bearer ${SERVICE_KEY}`);
  }

  const syncLog = net.calls.find((c) => c.url.pathname === '/rest/v1/sync_log' && c.method === 'POST');
  assert.equal(syncLog.url.searchParams.get('on_conflict'), 'empresa_id');
  assert.equal(syncLog.body.ultima_data, '2026-12-11');
  assert.equal(syncLog.body.total_registros, 2);

  for (const secret of [SECRET, SAEF_TOKEN, 'Cliente Sigiloso', 'Vassoura', 'client-id', SERVICE_KEY]) {
    assert.equal(logs.includes(secret), false, `log leaked ${secret}`);
  }
});

test('legacy api-vmtre host uses the legacy routes; first sync starts on the first day of the month', async () => {
  const net = fakeNetwork({
    configs: [{ api_url: 'https://api-vmtre.visualsaef.com/swagger/index.html', api_user: 'id', api_pass: SECRET, sistema: null }],
    lastSync: [],
    salesByWindow: { '01122026': [SALE_NOV] },
  });
  const { res, body } = await run(net);
  assert.equal(res.status, 200);
  assert.equal(body.periodo, '2026-12-01 a 2026-12-11');
  const saef = net.calls.filter((c) => c.url.hostname === 'api-vmtre.visualsaef.com');
  assert.deepEqual(saef.map((c) => c.url.pathname), ['/login', '/relacaovendaitem']);
});

test('explicit period is validated and capped', async () => {
  let r = await run(fakeNetwork(), { empresa_id: EMPRESA, data_inicio: '2026-12-10', data_fim: '2026-12-01' });
  assert.equal(r.res.status, 400);
  r = await run(fakeNetwork(), { empresa_id: EMPRESA, data_inicio: '2025-01-01', data_fim: '2026-12-01' });
  assert.equal(r.res.status, 400);
  assert.match(r.body.erro, /366 dias/);
  r = await run(fakeNetwork(), { empresa_id: EMPRESA, data_inicio: '31/12/2026' });
  assert.equal(r.res.status, 400);
  const net = fakeNetwork();
  r = await run(net, { empresa_id: EMPRESA, data_inicio: '2026-11-01', data_fim: '2026-11-30' });
  assert.equal(r.res.status, 200);
  assert.equal(r.body.periodo, '2026-11-01 a 2026-11-30');
  assert.equal(net.calls.some((c) => c.url.pathname === '/rest/v1/sync_log' && c.method === 'GET'), false);
});

test('a failed insert removes the partial new rows and keeps the old ones', async () => {
  const net = fakeNetwork({ insertStatus: 400 });
  const { res, body } = await run(net);
  assert.equal(res.status, 502);
  assert.equal(body.erro, 'Falha ao gravar vendas: HTTP 400.');
  const writes = vendasCalls(net);
  assert.deepEqual(writes.map((c) => c.method), ['POST', 'DELETE']);
  assert.equal(writes[1].url.searchParams.get('id_externo'), `like.api_${NOW}_*`);
  assert.equal(writes[1].url.searchParams.get('origem'), null);
  assert.equal(net.calls.some((c) => c.url.pathname === '/rest/v1/sync_log' && c.method === 'POST'), false);
});

test('a failed replace of old rows also rolls back the new rows', async () => {
  const net = fakeNetwork({ deleteStatus: 500 });
  const { res } = await run(net);
  assert.equal(res.status, 502);
  const writes = vendasCalls(net);
  assert.deepEqual(writes.map((c) => c.method), ['POST', 'DELETE', 'DELETE']);
  assert.equal(writes[2].url.searchParams.get('id_externo'), `like.api_${NOW}_*`);
});

test('an empty SAEF answer deletes nothing', async () => {
  const net = fakeNetwork({ salesByWindow: {} });
  const { res, body } = await run(net);
  assert.equal(res.status, 200);
  assert.equal(body.novos, 0);
  assert.equal(vendasCalls(net).length, 0);
});

test('SAEF failures report the status only, never the upstream body', async () => {
  const net = fakeNetwork({ loginStatus: 401 });
  const { res, body, logs } = await run(net);
  assert.equal(res.status, 502);
  assert.equal(body.erro, 'Login na API Visual Saef falhou: HTTP 401.');
  assert.equal(JSON.stringify(body).includes('segredo'), false);
  assert.equal(logs.includes('segredo'), false);
  assert.equal(vendasCalls(net).length, 0);
});

test('integration checks: none, ambiguous, unsupported, no credentials, non-https URL', async () => {
  const cfg = { api_url: 'https://saef.example.test', api_user: 'id', api_pass: SECRET, sistema: 'visual_saef' };
  const cases = [
    [[], 404],
    [[cfg, cfg], 409],
    [[{ ...cfg, sistema: 'bling' }], 422],
    [[{ ...cfg, api_pass: '' }], 422],
    [[{ ...cfg, api_url: 'http://saef.example.test' }], 422],
    [[{ ...cfg, api_url: 'not a url' }], 422],
  ];
  for (const [configs, status] of cases) {
    const net = fakeNetwork({ configs });
    const { res } = await run(net);
    assert.equal(res.status, status, JSON.stringify(configs));
    assert.equal(net.calls.some((c) => c.url.hostname !== 'db.example.test'), false);
  }
});

test('unexpected errors return a generic message', async () => {
  const net = fakeNetwork();
  const failing = async (url, init) => {
    if (String(url).includes('/relacaovendaitem')) throw new Error(`boom ${url}`);
    return net.fetch(url, init);
  };
  const { res, body, logs } = await run({ ...net, fetch: failing });
  assert.equal(res.status, 500);
  assert.equal(body.erro, 'Erro interno na sincronizacao.');
  assert.equal(logs.includes('boom'), false);
});

test('a request that times out returns 504 and writes nothing', async () => {
  const net = fakeNetwork();
  const slow = async (url, init) => {
    if (String(url).includes('/relacaovendaitem')) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    return net.fetch(url, init);
  };
  const { res, body } = await run({ ...net, fetch: slow });
  assert.equal(res.status, 504);
  assert.equal(body.erro, 'Tempo esgotado aguardando uma resposta externa.');
  assert.equal(vendasCalls(net).length, 0);
});

test('date and number helpers match the admin console sync rules', () => {
  assert.equal(mod.toIsoDate('28/11/2026'), '2026-11-28');
  assert.equal(mod.toIsoDate('2026-11-28T10:00:00'), '2026-11-28');
  assert.equal(mod.toIsoDate('31/02/2026'), null);
  assert.equal(mod.toIsoDate('46000'), '2025-12-09');
  assert.equal(mod.toIsoDate(''), null);
  assert.equal(mod.apiNumber('12.5'), 12.5);
  assert.equal(mod.apiNumber('1.234,56'), 1234.56);
  assert.equal(mod.apiNumber('(10,00)'), -10);
  assert.equal(mod.apiNumber(null), 0);
  assert.equal(mod.todayInBrazil(Date.UTC(2026, 11, 12, 1, 0)).toISOString().slice(0, 10), '2026-12-11');
  assert.deepEqual(
    mod.monthWindows(new Date(Date.UTC(2026, 0, 15)), new Date(Date.UTC(2026, 2, 3))).map(([a, b]) => [a.toISOString().slice(0, 10), b.toISOString().slice(0, 10)]),
    [['2026-01-15', '2026-01-31'], ['2026-02-01', '2026-02-28'], ['2026-03-01', '2026-03-03']],
  );
});

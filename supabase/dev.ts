// A stand-in for the Supabase project on your own machine: `npm run dev`.
//
// It speaks just enough of Supabase's sign-in, database, storage and live-update APIs
// for our apps and agents, on top of a real Postgres running in this process,
// with the real migration and the demo cast. Everything is in memory, so a
// restart starts over. It's for development only: the keys below are public.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { db, start, type Who } from './test/db.ts';

const PORT = Number(process.env.PORT ?? 54321);
const HOST = process.env.HOST ?? '127.0.0.1'; // HOST=0.0.0.0 lets phones on your network in
const SECRET_KEY = 'sb_secret_local';
const JWT_SECRET = randomBytes(32);
const HOUR = 3600;

class Refused extends Error {
  status: number;
  body: Record<string, unknown>;
  constructor(status: number, body: Record<string, unknown>) {
    super(String(body.message ?? body.msg));
    this.status = status;
    this.body = body;
  }
}

// ---------- tokens ----------

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const signature = (text: string) => createHmac('sha256', JWT_SECRET).update(text).digest('base64url');

function sign(uid: string): string {
  const now = Math.floor(Date.now() / 1000);
  const text = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: uid, role: 'authenticated', aud: 'authenticated', iat: now, exp: now + HOUR })}`;
  return `${text}.${signature(text)}`;
}

function whoIs(token: string | undefined): Who {
  if (!token || token.startsWith('sb_publishable_')) return { role: 'anon' };
  if (token === SECRET_KEY) return { role: 'service_role' };
  const [head, body, sig] = token.split('.');
  const claims = sig && signature(`${head}.${body}`) === sig ? JSON.parse(Buffer.from(body, 'base64url').toString()) : null;
  if (!claims || claims.exp * 1000 < Date.now()) throw new Refused(401, { code: 'PGRST301', message: 'JWT invalid or expired' });
  return { role: 'authenticated', uid: claims.sub };
}

function caller(req: IncomingMessage): Who {
  const bearer = req.headers.authorization?.replace(/^Bearer /, '');
  return whoIs(bearer ?? (req.headers.apikey as string | undefined));
}

// ---------- sign-in (/auth/v1) ----------

interface Account { id: string; email: string; password: string; meta: object; created: string }
const accounts = new Map<string, Account>(); // by email
const refreshTokens = new Map<string, Account>();

const userOf = (a: Account) => ({
  id: a.id, aud: 'authenticated', role: 'authenticated', email: a.email, created_at: a.created,
  app_metadata: { provider: 'email', providers: ['email'] }, user_metadata: a.meta, identities: [],
});

function session(a: Account) {
  const refresh_token = randomBytes(16).toString('hex');
  refreshTokens.set(refresh_token, a);
  return {
    access_token: sign(a.id), token_type: 'bearer', expires_in: HOUR,
    expires_at: Math.floor(Date.now() / 1000) + HOUR, refresh_token, user: userOf(a),
  };
}

const exists = async (a?: Account) => !!a && (await db.query('select 1 from auth.users where id = $1', [a.id])).rows.length > 0;

async function auth(path: string, url: URL, req: IncomingMessage, body: any) {
  if (path === 'signup') {
    if (await exists(accounts.get(body.email))) throw new Refused(422, { error_code: 'user_already_exists', msg: 'User already registered' });
    if (!body.email?.includes('@') || (body.password ?? '').length < 6) {
      throw new Refused(422, { error_code: 'weak_password', msg: 'Needs an email and a password of at least 6 characters.' });
    }
    const a: Account = { id: randomUUID(), email: body.email, password: body.password, meta: body.data ?? {}, created: new Date().toISOString() };
    await db.query('insert into auth.users (id, email) values ($1, $2)', [a.id, a.email]);
    accounts.set(a.email, a);
    return session(a);
  }
  if (path === 'token' && url.searchParams.get('grant_type') === 'password') {
    const a = accounts.get(body.email);
    if (!a || a.password !== body.password || !(await exists(a))) {
      throw new Refused(400, { error_code: 'invalid_credentials', msg: 'Invalid login credentials' });
    }
    return session(a);
  }
  if (path === 'token' && url.searchParams.get('grant_type') === 'refresh_token') {
    const a = refreshTokens.get(body.refresh_token);
    if (!a || !(await exists(a))) throw new Refused(400, { error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' });
    refreshTokens.delete(body.refresh_token);
    return session(a);
  }
  if (path === 'user') {
    const a = [...accounts.values()].find(x => x.id === caller(req).uid);
    if (!a || !(await exists(a))) throw new Refused(403, { error_code: 'user_not_found', msg: 'User not found' });
    return userOf(a);
  }
  if (path === 'logout') return undefined;
  throw new Refused(404, { msg: `The local stand-in has no /auth/v1/${path}. Sign in with email and password.` });
}

// ---------- database (/rest/v1) ----------

/** Runs one query as `who` and returns its single text column, parsed. */
async function asJson(who: Who, sql: string, params: unknown[]) {
  try {
    return await db.transaction(async tx => {
      const claims = JSON.stringify({ role: who.role, ...(who.uid && { sub: who.uid }) });
      await tx.query("select set_config('request.jwt.claims', $1, true), set_config('role', $2, true)", [claims, who.role]);
      const [row] = (await tx.query<{ out: string | null }>(sql, params)).rows;
      return row?.out == null ? null : JSON.parse(row.out);
    });
  } catch (e) {
    const { code, message } = e as { code?: string; message: string };
    const status = code === '42501' ? (who.role === 'anon' ? 401 : 403) : code?.startsWith('42') ? 404 : 400;
    throw new Refused(status, { code, message, details: null, hint: null });
  }
}

const name = (raw: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(raw)) throw new Refused(400, { code: 'PGRST100', message: `Unsupported name: ${raw}` });
  return `"${raw}"`;
};
const COMPARE: Record<string, string> = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' };

async function select(who: Who, table: string, query: URLSearchParams) {
  const params: unknown[] = [];
  const where: string[] = [];
  let columns = '*', order = '', limit = 1000, offset = 0;
  for (const [key, value] of query) {
    if (key === 'select') columns = value === '*' ? '*' : value.split(',').map(name).join(', ');
    else if (key === 'limit') limit = Math.min(Number(value), 1000);
    else if (key === 'offset') offset = Number(value);
    else if (key === 'order') {
      order = ` order by ${value.split(',').map(o => { const [c, dir] = o.split('.'); return `${name(c)} ${dir === 'desc' ? 'desc' : 'asc'}`; }).join(', ')}`;
    } else {
      const [, op, rest] = /^(\w+)\.(.*)$/s.exec(value) ?? [];
      if (!COMPARE[op]) throw new Refused(400, { code: 'PGRST100', message: `Unsupported filter: ${key}=${value}` });
      params.push(rest);
      where.push(`${name(key)}::text::${rest.match(/^-?\d+$/) ? 'bigint' : 'text'} ${COMPARE[op]} $${params.length}`);
    }
  }
  const sql = `select ${columns} from public.${name(table)}${where.length ? ` where ${where.join(' and ')}` : ''}${order} limit ${limit} offset ${offset}`;
  return asJson(who, `select coalesce(json_agg(t), '[]')::text as out from (${sql}) t`, params);
}

async function rpc(who: Who, action: string, args: Record<string, unknown>) {
  const [fn] = (await db.query<{ list: boolean; nothing: boolean }>(
    `select proretset as list, prorettype = 'void'::regtype as nothing from pg_proc where proname = $1 and pronamespace = 'public'::regnamespace`,
    [action],
  )).rows;
  if (!fn) throw new Refused(404, { code: 'PGRST202', message: `Could not find the function public.${action}` });
  const call = `public.${name(action)}(${Object.keys(args).map((k, i) => `${name(k)} => $${i + 1}`).join(', ')})`;
  const sql = fn.list ? `select coalesce(json_agg(t), '[]')::text as out from ${call} t`
    : fn.nothing ? `select null::text as out from (select ${call}) t`
    : `select to_json(${call})::text as out`;
  const out = await asJson(who, sql, Object.values(args));
  return fn.nothing ? undefined : out;
}

// ---------- photos (/storage/v1) ----------

const files = new Map<string, Buffer>();

/** The database's own rules on storage.objects decide who may add and see files. */
async function storage(method: string, path: string, who: Who, body: Buffer): Promise<Buffer | object> {
  const [, bucket, name] = /^object\/(?:authenticated\/)?([^/]+)\/?(.*)$/.exec(path) ?? [];
  const key = `${bucket}/${name}`;
  if (method === 'POST' && name) {
    await asJson(who, 'insert into storage.objects (bucket_id, name, owner_id, metadata) values ($1, $2, $3, $4)',
      [bucket, name, who.uid ?? null, JSON.stringify({ size: body.length })]);
    files.set(key, body);
    return { Id: key, Key: key };
  }
  if (method === 'GET' && name) {
    const found = await asJson(who, 'select to_json(name)::text as out from storage.objects where bucket_id = $1 and name = $2', [bucket, name]);
    if (!found || !files.has(key)) throw new Refused(400, { statusCode: '404', error: 'not_found', message: 'Object not found' });
    return files.get(key)!;
  }
  if (method === 'DELETE' && who.role === 'service_role') {
    const { prefixes } = JSON.parse(String(body)) as { prefixes: string[] };
    await db.query('delete from storage.objects where bucket_id = $1 and name = any ($2)', [bucket, prefixes]);
    for (const p of prefixes) files.delete(`${bucket}/${p}`);
    return prefixes.map(p => ({ name: p }));
  }
  throw new Refused(404, { message: `The local stand-in doesn't do ${method} /storage/v1/${path}` });
}

// ---------- live updates (/realtime/v1) ----------

const joined = new Map<WebSocket, Set<string>>();

/** The database's own rule on realtime.messages decides who may listen to a channel. */
async function mayListen(who: Who, topic: string): Promise<boolean> {
  let allowed = false;
  await db.transaction(async tx => {
    await tx.query("insert into realtime.messages (topic, event, payload, private) values ($1, 'probe', '{}', true)", [topic]);
    await tx.query("select set_config('realtime.topic', $1, true), set_config('request.jwt.claims', $2, true), set_config('role', $3, true)",
      [topic, JSON.stringify({ role: who.role, sub: who.uid }), who.role]);
    allowed = (await tx.query('select 1 from realtime.messages limit 1')).rows.length > 0;
    await tx.rollback();
  }).catch(() => {});
  return allowed;
}

function onSocket(ws: WebSocket) {
  joined.set(ws, new Set());
  ws.on('close', () => joined.delete(ws));
  ws.on('message', async raw => {
    const [joinRef, ref, topic, event, payload] = JSON.parse(String(raw));
    const reply = (status: 'ok' | 'error', response: object = {}) => ws.send(JSON.stringify([joinRef, ref, topic, 'phx_reply', { status, response }]));
    if (event === 'phx_join') {
      let who: Who = { role: 'anon' };
      try { who = whoIs(payload.access_token); } catch { /* expired: refused below */ }
      if (!payload.config?.private || !(await mayListen(who, topic.replace(/^realtime:/, '')))) {
        return reply('error', { reason: 'Unauthorized: You do not have permissions to read from this Channel topic' });
      }
      joined.get(ws)?.add(topic);
      return reply('ok', { postgres_changes: [] });
    }
    if (event === 'phx_leave') joined.get(ws)?.delete(topic);
    if (event === 'phx_leave' || event === 'heartbeat') reply('ok');
  });
}

function broadcast(json: string) {
  const { topic, event, payload } = JSON.parse(json);
  const text = JSON.stringify([null, null, `realtime:${topic}`, 'broadcast', { type: 'broadcast', event, payload }]);
  for (const [ws, topics] of joined) if (topics.has(`realtime:${topic}`)) ws.send(text);
}

// ---------- serving ----------

await start();
await db.exec(`
  select public.seed_demo();
  create function realtime.dev_notify() returns trigger language plpgsql security definer as $$
  begin
    perform pg_notify('changed', json_build_object('topic', new.topic, 'event', new.event, 'payload', new.payload)::text);
    return null;
  end $$;
  create trigger dev_notify after insert on realtime.messages for each row execute function realtime.dev_notify();
`);
await db.listen('changed', broadcast);

const server = createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] ?? '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return res.end();
  let status = 200;
  let out: unknown;
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url!, 'http://localhost');
    const [, service, , ...rest] = url.pathname.split('/');
    const body = service !== 'storage' && raw.length ? JSON.parse(String(raw)) : {};
    if (service === 'storage') out = await storage(req.method!, rest.join('/'), caller(req), raw);
    else if (service === 'auth') out = await auth(rest.join('/'), url, req, body);
    else if (service === 'rest' && rest[0] === 'rpc') out = await rpc(caller(req), rest[1], body);
    else if (service === 'rest' && req.method === 'GET') out = await select(caller(req), rest[0], url.searchParams);
    else throw new Refused(404, { message: `The local stand-in doesn't do ${req.method} ${url.pathname}` });
    if (out === undefined) status = 204;
  } catch (e) {
    if (!(e instanceof Refused)) console.error(e);
    status = e instanceof Refused ? e.status : 500;
    out = e instanceof Refused ? e.body : { message: String(e) };
  }
  if (Buffer.isBuffer(out)) {
    res.writeHead(200, { 'Content-Type': 'image/jpeg' });
    return res.end(out);
  }
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(out === undefined ? undefined : JSON.stringify(out));
});
new WebSocketServer({ server }).on('connection', onSocket);
server.listen(PORT, HOST, () => {
  console.log(`Local Supabase stand-in on http://${HOST}:${PORT} (in memory, demo cast loaded)`);
  console.log(`Agents: SUPABASE_URL=http://localhost:${PORT} SUPABASE_SECRET_KEY=${SECRET_KEY}`);
});

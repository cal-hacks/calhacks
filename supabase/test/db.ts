// A real Postgres in-process, with the migration and demo data applied, and
// helpers to act as a signed-in person, the agent service, or nobody.
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

export type Who = { role: 'anon' | 'authenticated' | 'service_role'; uid?: string };
export type Row = Record<string, any>;
export const agent: Who = { role: 'service_role' };
export const signedOut: Who = { role: 'anon' };

export const db = new PGlite();

export async function start() {
  await db.exec(read('./stub.sql'));
  const dir = new URL('../migrations/', import.meta.url);
  for (const file of readdirSync(dir).sort()) await db.exec(read(`../migrations/${file}`));
  await db.exec(read('../demo.sql'));
}

/** Runs one query the way Supabase's API would for `who`. */
export function as(who: Who, sql: string, params: unknown[] = []): Promise<Row[]> {
  return db.transaction(async tx => {
    const claims = JSON.stringify({ role: who.role, ...(who.uid && { sub: who.uid }) });
    await tx.query("select set_config('request.jwt.claims', $1, true), set_config('role', $2, true)", [claims, who.role]);
    return (await tx.query<Row>(sql, params)).rows;
  });
}

/** Calls an action: call(maya, 'send_message', { group_id, text }). */
export async function call(who: Who, action: string, args: Row = {}) {
  const names = Object.keys(args);
  const list = names.map((n, i) => `p_${n} => $${i + 1}`).join(', ');
  const values = names.map(n => (['options', 'blocks', 'goals', 'logs'].includes(n) ? JSON.stringify(args[n]) : args[n]));
  const [row] = await as(who, `select * from public.${action}(${list})`, values);
  return row?.[action];
}

/** Reads a table with no permission checks. */
export const all = async (sql: string, params: unknown[] = []) => (await db.query<Row>(sql, params)).rows;

export async function newLogin(): Promise<Who> {
  const uid = randomUUID();
  await db.query('insert into auth.users (id) values ($1)', [uid]);
  return { role: 'authenticated', uid };
}

export async function signUp(username: string): Promise<{ who: Who; id: number }> {
  const who = await newLogin();
  const id = await call(who, 'register', { username, name: username, city: 'Oakland, CA', timezone: 'America/Los_Angeles', avatar: '🐝' });
  return { who, id };
}

/** Turns a cast member into a real signed-in person. */
export async function claim(username: string): Promise<{ who: Who; id: number }> {
  const who = await newLogin();
  const [f] = await all('update friend set user_id = $1, is_cast = false where username = $2 returning id', [who.uid, username]);
  return { who, id: f.id };
}

export const today = () => new Date().toISOString().slice(0, 10);

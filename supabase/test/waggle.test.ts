import { beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { agent, all, as, call, claim, db, newLogin, signUp, signedOut, start, today, type Who } from './db.ts';

type Person = { who: Who; id: number };
let riley: Person, maya: Person, sam: Person, jordan: Person;
let group: number;

const idOf = async (username: string) => (await all('select id from friend where username = $1', [username]))[0].id as number;
const dm = async (a: number, b: number) => (await all('select app.direct_chat($1, $2) as id', [a, b]))[0].id as number;
const seen = (p: Person, table: string) => as(p.who, `select * from ${table} order by 1`);
const befriend = async (a: Person, b: Person) => {
  await call(a.who, 'send_friend_request', { to_id: b.id });
  await call(b.who, 'accept_friend_request', { from_id: a.id });
};

beforeAll(start);
beforeEach(async () => {
  await call(agent, 'reset_demo');
  await call(agent, 'seed_demo');
  riley = await claim('demo');
  maya = await claim('maya_runs');
  sam = await claim('sam_l');
  jordan = await claim('jordanp');
  group = (await all('select id from friend_group where not is_direct'))[0].id;
});

describe('privacy', () => {
  test('every table has row level security', async () => {
    const open = await all("select relname from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and not relrowsecurity");
    expect(open).toEqual([]);
  });

  test('signed-out callers can read and call nothing', async () => {
    for (const { tablename } of await all("select tablename from pg_tables where schemaname = 'public'")) {
      await expect(as(signedOut, `select * from public.${tablename}`), tablename).rejects.toThrow(/permission denied/);
    }
    const open = await all("select proname from pg_proc where pronamespace = 'public'::regnamespace and has_function_privilege('anon', oid, 'execute')");
    expect(open).toEqual([]);
    const helpers = await all("select proname from pg_proc where pronamespace = 'app'::regnamespace and has_function_privilege('anon', oid, 'execute')");
    expect(helpers).toEqual([]);
  });

  test('people can only call the actions meant for them, and no table can be written directly', async () => {
    const open = await all("select proname from pg_proc where pronamespace = 'public'::regnamespace and has_function_privilege('authenticated', oid, 'execute')");
    const names = open.map(f => f.proname);
    for (const only of ['confirm_plan', 'propose_plan', 'post_feed_item', 'add_stat', 'add_photo', 'set_free_blocks', 'post_nudge', 'put_secret',
      'log_agent_event', 'cast_send_message', 'cast_react', 'agent_pulse', 'post_goal_win', 'reset_demo', 'seed_demo']) {
      expect(names).not.toContain(only);
    }
    const writable = await all(`select tablename from pg_tables where schemaname = 'public'
      and has_table_privilege('authenticated', 'public.' || tablename, 'insert, update, delete, truncate')`);
    expect(writable).toEqual([]);
    const helpers = await all("select proname from pg_proc where pronamespace = 'app'::regnamespace and has_function_privilege('authenticated', oid, 'execute') order by 1");
    expect(helpers.map(f => f.proname)).toEqual(['me', 'my_groups']);
  });

  test('data only the agent service needs is hidden from everyone else', async () => {
    for (const t of ['stat', 'photo', 'photo_location', 'free_block', 'checkin', 'ingest_token', 'secret', 'reminder_hidden']) {
      await expect(seen(maya, t), t).rejects.toThrow(/permission denied/);
    }
  });

  test('a signed-in stranger sees no goals, chats, plans, votes or activity', async () => {
    const item = (await all('select id from feed_item where group_id = $1', [group]))[0].id;
    await call(sam.who, 'toggle_reaction', { feed_item_id: item, emoji: '💀' });
    const plan = await call(agent, 'propose_plan', { group_id: group, title: 'Dinner', options: [{ label: 'Tacos' }] });
    const [opt] = await all('select id from plan_option where plan_id = $1', [plan]);
    await call(maya.who, 'vote_plan', { plan_id: plan, option_id: opt.id });
    await call(agent, 'log_agent_event', { kind: 'think', actor_friend_id: maya.id, target_friend_id: 0, group_id: group, text: 'secret', detail: '' });
    const nina = await signUp('nina');
    for (const t of ['goal', 'friend_group', 'membership', 'feed_item', 'reaction', 'plan', 'plan_option', 'plan_vote', 'agent_event', 'friendship', 'nudge']) {
      expect(await seen(nina, t), t).toEqual([]);
    }
    for (const t of ['feed_item', 'reaction', 'plan', 'plan_option', 'plan_vote', 'agent_event']) {
      expect((await seen(sam, t)).length, t).toBeGreaterThan(0);
    }
  });

  test('goals, consent and settings are only your own', async () => {
    for (const t of ['goal', 'consent', 'friend_settings']) {
      expect(new Set((await seen(maya, t)).map(r => r.friend_id)), t).toEqual(new Set([maya.id]));
    }
    expect(await seen(maya, 'friend')).toMatchObject([{ id: maya.id }]);
  });

  test('where someone lives is only for friends; people who haven’t joined see nobody', async () => {
    const nina = await signUp('nina');
    const find = async (p: Person, id: number) => (await as(p.who, 'select * from people()')).find(f => f.id === id);
    expect(await find(nina, maya.id)).toMatchObject({ username: 'maya_runs', city: '', timezone: '' });
    expect(await find(sam, maya.id)).toMatchObject({ city: 'Austin, TX', timezone: 'America/Chicago' });
    await call(nina.who, 'send_friend_request', { to_id: maya.id }); // asking isn't enough
    expect(await find(nina, maya.id)).toMatchObject({ city: '' });
    expect(await as(await newLogin(), 'select * from people()')).toEqual([]);
  });

  test('agent events with no chat are only for who they’re about', async () => {
    await call(agent, 'log_agent_event', { kind: 'think', actor_friend_id: maya.id, target_friend_id: 0, group_id: 0, text: 'kept private', detail: '' });
    expect(await seen(maya, 'agent_event')).toHaveLength(1);
    expect(await seen(sam, 'agent_event')).toHaveLength(0);
  });

  test('you can only listen to your own live channel', async () => {
    const listen = (p: Person, topic: string) => db.transaction(async tx => {
      await tx.query("select set_config('realtime.topic', $1, true), set_config('request.jwt.claims', $2, true), set_config('role', 'authenticated', true)",
        [topic, JSON.stringify({ role: 'authenticated', sub: p.who.uid })]);
      return (await tx.query('select 1 from realtime.messages limit 1')).rows.length;
    });
    expect(await listen(maya, `friend:${maya.id}`)).toBe(1);
    expect(await listen(maya, `friend:${sam.id}`)).toBe(0);
  });
});

describe('live updates', () => {
  const heard = async (action: () => Promise<unknown>) => {
    await db.exec('truncate realtime.messages');
    await action();
    return (await all('select distinct topic, payload from realtime.messages order by 1')).map(m => `${m.topic} ${m.payload.what}`);
  };

  test('a 1:1 message reaches just those two, and never carries its text', async () => {
    const chat = await dm(maya.id, sam.id);
    const lines = await heard(() => call(maya.who, 'send_message', { group_id: chat, text: 'top secret' }));
    expect(lines.sort()).toEqual([`friend:${maya.id} feed`, `friend:${sam.id} feed`].sort());
    expect(JSON.stringify(await all('select * from realtime.messages'))).not.toContain('top secret');
    expect((await all('select bool_and(private) as private from realtime.messages'))[0].private).toBe(true);
  });

  test('goal progress is only announced to its owner', async () => {
    const [goal] = await seen(maya, 'goal');
    expect(await heard(() => call(maya.who, 'update_goal_progress', { goal_id: goal.id, progress: 2 }))).toEqual([`friend:${maya.id} me`]);
  });

  test('the agent’s pulse moves when something it cares about changes, and not otherwise', async () => {
    const pulse = () => call(agent, 'agent_pulse');
    const before = await pulse();
    await call(maya.who, 'set_consent', { source: 'photos', share_level: 'off' });
    expect(await pulse()).toBe(before);
    await call(maya.who, 'send_message', { group_id: group, text: 'hi' });
    expect(await pulse()).toBeGreaterThan(before);
  });
});

describe('signing up', () => {
  test('usernames are cleaned, checked and unique; everything starts off', async () => {
    const who = await newLogin();
    const register = (w: Who, username: string) => call(w, 'register', { username, name: 'Nina', city: '', timezone: 'UTC', avatar: '' });
    await expect(register(who, 'no spaces')).rejects.toThrow(/3–24/);
    await expect(register(who, '@Maya_Runs')).rejects.toThrow(/taken/);
    const id = await register(who, '@Nina.B');
    expect(await seen({ who, id }, 'friend')).toMatchObject([{ username: 'nina.b', onboarded: false }]);
    expect((await seen({ who, id }, 'consent')).map(c => c.share_level)).toEqual(Array(5).fill('off'));
    await expect(register(who, 'again')).rejects.toThrow(/already joined/);
    await call(who, 'complete_onboarding');
    await call(who, 'update_profile', { name: 'Nina B', city: 'Reno', timezone: 'UTC', avatar: '🦊' });
    expect(await seen({ who, id }, 'friend')).toMatchObject([{ onboarded: true, name: 'Nina B', city: 'Reno' }]);
    await expect(call(who, 'set_username', { username: 'sam_l' })).rejects.toThrow(/taken/);
  });

  test('actions need a profile first', async () => {
    await expect(call(await newLogin(), 'send_message', { group_id: group, text: 'hi' })).rejects.toThrow(/finish signing up/);
  });

  test('you can’t act for someone else', async () => {
    await expect(call(maya.who, 'add_checkin', { friend_id: sam.id, text: 'hi' })).rejects.toThrow(/your own data/);
    await expect(call(maya.who, 'delete_account', { friend_id: sam.id })).rejects.toThrow(/your own data/);
    await call(maya.who, 'add_checkin', { friend_id: maya.id, text: 'ran 5 miles' });
    await call(agent, 'add_checkin', { friend_id: maya.id, text: 'told my agent' });
    expect((await all('select source from checkin order by id')).map(c => c.source)).toEqual(['app', 'asi_one']);
  });
});

describe('consent and settings', () => {
  test('stats and photos from a source that is off are rejected', async () => {
    const stat = (friend_id: number, type: string) =>
      call(agent, 'add_stat', { friend_id, type, value: '{"hours":3}', recorded_at: new Date().toISOString(), source: 'upload' });
    await expect(stat(maya.id, 'screen_time')).rejects.toThrow(/screen_time is off/);
    await expect(stat(maya.id, 'steps')).rejects.toThrow(/health is off/);
    await stat(sam.id, 'screen_time');
    await expect(call(agent, 'add_photo', { friend_id: jordan.id, place_name: 'x', taken_at: new Date().toISOString(), obscurity_score: 0.5, caption: '', lat: 0, lng: 0 })).rejects.toThrow(/photo/);
    await call(sam.who, 'set_consent', { source: 'calendar', share_level: 'off' });
    await expect(call(agent, 'set_free_blocks', { friend_id: sam.id, blocks: [] })).rejects.toThrow(/calendar is off/);
  });

  test('free time is replaced, and must run forwards', async () => {
    const [a, b] = ['2027-01-01T18:00:00Z', '2027-01-01T20:00:00Z'];
    await expect(call(agent, 'set_free_blocks', { friend_id: sam.id, blocks: [{ start: b, end: a }] })).rejects.toThrow(/before it starts/);
    await call(agent, 'set_free_blocks', { friend_id: sam.id, blocks: [{ start: a, end: b }] });
    expect(await all('select 1 from free_block where friend_id = $1', [sam.id])).toHaveLength(1);
  });

  test('at most two trusted friends, who must be friends', async () => {
    const set = (trusted: number[]) => call(maya.who, 'set_friend_settings', { roast_ok: true, check_on_me: true, trusted_friend_ids: trusted, nudge_preview: true });
    await expect(set([sam.id, jordan.id, riley.id])).rejects.toThrow(/at most 2/);
    await expect(set([await idOf('alexr')])).rejects.toThrow(/not your friend/);
    await expect(set([maya.id])).rejects.toThrow(/your own trusted/);
    await set([sam.id, jordan.id]);
    expect(await seen(maya, 'friend_settings')).toMatchObject([{ roast_ok: true, nudge_preview: true }]);
  });

  test('ingest tokens are SHA-256 hashes, replaced when set again', async () => {
    await expect(call(maya.who, 'set_ingest_token', { token_hash: 'secret' })).rejects.toThrow(/64 lowercase hex/);
    await call(maya.who, 'set_ingest_token', { token_hash: 'a'.repeat(64) });
    await call(maya.who, 'set_ingest_token', { token_hash: 'b'.repeat(64) });
    expect(await all('select token_hash from ingest_token')).toEqual([{ token_hash: 'b'.repeat(64) }]);
    await call(maya.who, 'clear_ingest_token');
    expect(await all('select * from ingest_token')).toEqual([]);
  });

  test('goals finish at their target, and only their owner changes them', async () => {
    const id = await call(maya.who, 'set_goal', { description: 'Swim', target: 2 });
    await expect(call(sam.who, 'update_goal_progress', { goal_id: id, progress: 2 })).rejects.toThrow(/your own goals/);
    await expect(call(sam.who, 'delete_goal', { goal_id: id })).rejects.toThrow(/no such goal/);
    await call(maya.who, 'update_goal_progress', { goal_id: id, progress: 2 });
    expect((await all('select status from goal where id = $1', [id]))[0].status).toBe('done');
    await call(maya.who, 'delete_goal', { goal_id: id });
    await expect(call(maya.who, 'set_goal', { description: 'x', target: 0 })).rejects.toThrow(/positive/);
  });
});

describe('goal wins', () => {
  const progress = (id: number, n: number) => call(maya.who, 'update_goal_progress', { goal_id: id, progress: n });
  const postWin = (id: number) => call(agent, 'post_goal_win', { goal_id: id, text: 'Maya did it 🎯' });
  const goal = async (id: number) => (await all('select status, won_at from goal where id = $1', [id]))[0];
  const posts = async () => (await all("select group_id from feed_item where kind = 'goal_hit' and friend_id = $1", [maya.id])).length;
  const chats = async () => (await all('select 1 from membership where friend_id = $1', [maya.id])).length;
  const oldGoal = async () => {
    const id = await call(maya.who, 'set_goal', { description: 'Swim', target: 2 });
    await all("update goal set created_at = now() - interval '1 day' where id = $1 returning id", [id]);
    return id as number;
  };

  test('a win waits until it is posted, and is posted once', async () => {
    const id = await oldGoal();
    await progress(id, 2);
    expect((await goal(id)).won_at).not.toBeNull();
    expect(await postWin(id)).toBe(await chats());
    expect(await postWin(id)).toBe(0);
    expect(await posts()).toBe(await chats());
  });

  test('undoing and redoing a celebrated goal the same day is not a second win', async () => {
    const id = await oldGoal();
    await progress(id, 2);
    await postWin(id);
    await progress(id, 1);
    await progress(id, 2);
    expect(await goal(id)).toEqual({ status: 'done', won_at: null });
    // Another day, it's a new period's win.
    await all('update goal set celebrated_on = celebrated_on - 1 where id = $1 returning id', [id]);
    await progress(id, 0);
    await progress(id, 2);
    expect((await goal(id)).won_at).not.toBeNull();
  });

  test('a correction withdraws a waiting win, but a new period does not', async () => {
    const id = await oldGoal();
    await progress(id, 2);
    await progress(id, 1);
    expect((await goal(id)).won_at).toBeNull();
    await progress(id, 2);
    await all("update goal set won_at = won_at - interval '2 days' where id = $1 returning id", [id]);
    await progress(id, 0);
    expect((await goal(id)).won_at).not.toBeNull();
  });

  test('a goal added already reached is not news', async () => {
    const id = (await call(maya.who, 'set_goal', { description: 'Swim', target: 2 })) as number;
    await progress(id, 2);
    expect(await goal(id)).toEqual({ status: 'done', won_at: null });
  });

  test('an unknown time zone still works', async () => {
    const id = await oldGoal();
    await all("update friend set timezone = '' where id = $1 returning id", [maya.id]);
    await progress(id, 2);
    expect(await postWin(id)).toBeGreaterThan(0);
  });
});

describe('chats', () => {
  test('messages and reactions', async () => {
    await call(maya.who, 'send_message', { group_id: group, text: '  we should catch up ' });
    const msg = (await seen(sam, 'feed_item')).at(-1)!;
    expect(msg).toMatchObject({ kind: 'message', created_by: 'friend', friend_id: maya.id, text: 'we should catch up' });
    const count = async () => (await all('select 1 from reaction where feed_item_id = $1', [msg.id])).length;
    await call(sam.who, 'toggle_reaction', { feed_item_id: msg.id, emoji: '🙌' });
    expect(await count()).toBe(1);
    await call(sam.who, 'toggle_reaction', { feed_item_id: msg.id, emoji: '🙌' });
    expect(await count()).toBe(0);
    await expect(call(maya.who, 'send_message', { group_id: group, text: ' ' })).rejects.toThrow(/empty/);
    await expect(call(maya.who, 'send_message', { group_id: group, text: 'x'.repeat(501) })).rejects.toThrow(/over 500/);
    await expect(call(maya.who, 'send_message', { group_id: await dm(maya.id, sam.id), text: 'x', reply_to_id: msg.id })).rejects.toThrow(/reply target/);
  });

  test('one agent highlight per friend per chat per local day; goal wins always get through', async () => {
    const post = (kind: string, local_date: string, chat = group) =>
      call(agent, 'post_feed_item', { group_id: chat, friend_id: jordan.id, kind, text: 'nice', local_date });
    await post('highlight', today());
    await expect(post('highlight', today())).rejects.toThrow(/already posted/);
    await post('goal_hit', today());
    await post('goal_hit', today());
    await expect(post('goal_hit', '2020-01-01')).rejects.toThrow(/not today/);
    await post('highlight', today(), await dm(jordan.id, maya.id)); // the 1:1 has its own limit
  });

  test('roasts need roast_ok', async () => {
    const roast = (friend_id: number) => call(agent, 'post_feed_item', { group_id: group, friend_id, kind: 'roast', text: 'night owl 🦉', local_date: today() });
    await expect(roast(jordan.id)).rejects.toThrow(/roasts/);
    await roast(sam.id);
  });

  test('a request becomes a friendship and a 1:1 chat when accepted', async () => {
    const nina = await signUp('nina');
    const omar = await signUp('omar');
    await call(nina.who, 'send_friend_request', { to_id: omar.id });
    await expect(call(nina.who, 'send_friend_request', { to_id: omar.id })).rejects.toThrow(/already sent/);
    expect(await seen(nina, 'friend_group')).toEqual([]);
    expect(await seen(omar, 'friendship')).toMatchObject([{ from_id: nina.id, to_id: omar.id, status: 'pending' }]);
    await expect(call(nina.who, 'accept_friend_request', { from_id: omar.id })).rejects.toThrow(/no request/);
    await call(omar.who, 'accept_friend_request', { from_id: nina.id });
    const [chat] = await seen(nina, 'friend_group');
    await call(omar.who, 'send_message', { group_id: chat.id, text: 'hey!' });
    expect((await seen(nina, 'feed_item')).map(f => f.text)).toEqual(['hey!']);
    // Unfriending closes the chat; declining a request is the same call.
    await call(omar.who, 'remove_friend', { friend_id: nina.id });
    await expect(call(nina.who, 'send_message', { group_id: chat.id, text: 'hello?' })).rejects.toThrow(/not in this group/);
    await call(nina.who, 'send_friend_request', { to_id: omar.id });
    await call(omar.who, 'remove_friend', { friend_id: nina.id });
    expect(await seen(nina, 'friendship')).toEqual([]);
  });

  test('asking someone who already asked you accepts', async () => {
    const nina = await signUp('nina');
    const omar = await signUp('omar');
    await call(nina.who, 'send_friend_request', { to_id: omar.id });
    await call(omar.who, 'send_friend_request', { to_id: nina.id });
    expect(await seen(nina, 'friendship')).toMatchObject([{ status: 'accepted' }]);
  });

  test('strangers cannot message, react in or join a chat', async () => {
    const nina = await signUp('nina');
    const omar = await signUp('omar');
    const [item] = await all('select id from feed_item where group_id = $1', [group]);
    await expect(call(nina.who, 'send_message', { group_id: group, text: 'hi' })).rejects.toThrow(/not in this group/);
    await expect(call(nina.who, 'toggle_reaction', { feed_item_id: item.id, emoji: '👀' })).rejects.toThrow(/no such item/);
    await expect(call(maya.who, 'add_group_member', { group_id: group, friend_id: nina.id })).rejects.toThrow(/only add your friends/);
    await expect(call(nina.who, 'create_group', { name: 'Us', friend_ids: [omar.id] })).rejects.toThrow(/not your friend/);
  });

  test('groups grow with friends; the last one out closes it', async () => {
    const nina = await signUp('nina');
    const omar = await signUp('omar');
    await befriend(nina, omar);
    const id = await call(nina.who, 'create_group', { name: 'Weekend', friend_ids: [omar.id] });
    await befriend(maya, nina);
    await expect(call(omar.who, 'add_group_member', { group_id: id, friend_id: maya.id })).rejects.toThrow(/only add your friends/);
    await call(nina.who, 'add_group_member', { group_id: id, friend_id: maya.id });
    await expect(call(nina.who, 'add_group_member', { group_id: id, friend_id: maya.id })).rejects.toThrow(/already in/);
    await expect(call(nina.who, 'add_group_member', { group_id: await dm(nina.id, omar.id), friend_id: maya.id })).rejects.toThrow(/1:1/);
    await expect(call(nina.who, 'leave_group', { group_id: await dm(nina.id, omar.id) })).rejects.toThrow(/no such group/);
    for (const p of [omar, maya, nina]) await call(p.who, 'leave_group', { group_id: id });
    expect(await all('select * from friend_group where id = $1', [id])).toEqual([]);
  });
});

describe('plans', () => {
  const propose = async (options: unknown[] = [{ label: 'Tacos', detail: 'El Farolito', startsAt: '2027-01-02T02:00:00Z' }, { label: 'Ramen' }]) => {
    const id = await call(agent, 'propose_plan', { group_id: group, title: 'Dinner', options });
    return { id, options: (await all('select * from plan_option where plan_id = $1 order by id', [id])) };
  };
  const status = async (id: number) => (await all('select status, confirmed_option_id from plan where id = $1', [id]))[0];

  test('a strict majority confirms; votes can change', async () => {
    const { id, options: [tacos, ramen] } = await propose();
    expect(tacos.starts_at).toBeInstanceOf(Date);
    expect((await seen(maya, 'feed_item')).at(-1)).toMatchObject({ kind: 'plan_proposal', text: 'Dinner' });
    const vote = (p: Person, option_id: number) => call(p.who, 'vote_plan', { plan_id: id, option_id });
    await vote(maya, ramen.id);
    await vote(maya, tacos.id);
    await vote(sam, tacos.id);
    expect((await status(id)).status).toBe('open'); // 2 of 5
    await call(agent, 'vote_plan', { plan_id: id, option_id: tacos.id, friend_id: jordan.id });
    expect(await status(id)).toEqual({ status: 'confirmed', confirmed_option_id: tacos.id });
    await expect(vote(riley, ramen.id)).rejects.toThrow(/plan is confirmed/);
  });

  test('1–3 options; only the chat votes or cancels', async () => {
    await expect(propose([])).rejects.toThrow(/1–3/);
    await expect(propose([1, 2, 3, 4].map(n => ({ label: `${n}` })))).rejects.toThrow(/1–3/);
    const { id, options } = await propose();
    const nina = await signUp('nina');
    await expect(call(nina.who, 'vote_plan', { plan_id: id, option_id: options[0].id })).rejects.toThrow(/not in this plan/);
    await expect(call(nina.who, 'cancel_plan', { plan_id: id })).rejects.toThrow(/not in this plan/);
    await call(sam.who, 'cancel_plan', { plan_id: id });
    await expect(call(agent, 'confirm_plan', { plan_id: id, option_id: options[0].id })).rejects.toThrow(/cancelled/);
  });
});

describe('check-on-me nudges', () => {
  const nudge = (about: number, to: number, text = 'Might be a good time to say hi.') =>
    call(agent, 'post_nudge', { about_friend_id: about, to_friend_id: to, text });

  test('need opt-in, a trusted recipient, and no numbers', async () => {
    await expect(nudge(sam.id, maya.id)).rejects.toThrow(/check-on-me/);
    await expect(nudge(maya.id, jordan.id)).rejects.toThrow(/trusted/);
    await expect(nudge(maya.id, sam.id, 'Maya slept 4 hours')).rejects.toThrow(/numbers/);
  });

  test('preview, approve, and private delivery', async () => {
    await nudge(maya.id, sam.id);
    const [n] = await seen(maya, 'nudge');
    expect(n.status).toBe('pending_preview');
    expect(await seen(sam, 'nudge')).toEqual([]);
    await expect(call(sam.who, 'review_nudge', { nudge_id: n.id, approve: true })).rejects.toThrow(/no such/);
    await call(maya.who, 'review_nudge', { nudge_id: n.id, approve: true });
    expect(await seen(sam, 'nudge')).toHaveLength(1);
    expect(await seen(jordan, 'nudge')).toEqual([]);
    await expect(call(maya.who, 'review_nudge', { nudge_id: n.id, approve: false })).rejects.toThrow(/already reviewed/);
  });
});

describe('the demo cast', () => {
  test('accept at once and say hi; the agent speaks only as them', async () => {
    const alex = await idOf('alexr');
    await call(riley.who, 'send_friend_request', { to_id: alex });
    const chat = await dm(riley.id, alex);
    expect(await all('select friend_id, text from feed_item where group_id = $1', [chat])).toMatchObject([{ friend_id: alex, text: expect.stringMatching(/climbing/) }]);
    await call(agent, 'cast_send_message', { friend_id: alex, group_id: chat, text: 'this weekend?' });
    const msg = (await seen(riley, 'feed_item')).at(-1)!;
    expect(msg).toMatchObject({ friend_id: alex, created_by: 'friend' });
    for (let i = 0; i < 2; i++) await call(agent, 'cast_react', { friend_id: alex, feed_item_id: msg.id, emoji: '🧗' });
    expect(await all('select * from reaction')).toHaveLength(1);
    await expect(call(agent, 'cast_send_message', { friend_id: riley.id, group_id: chat, text: 'hi' })).rejects.toThrow(/only the demo cast/);
    await expect(call(agent, 'cast_send_message', { friend_id: alex, group_id: group, text: 'hi' })).rejects.toThrow(/not in this chat/);
  });

  test('agent events keep the newest 300', async () => {
    const log = (text: string, kind = 'request') => call(agent, 'log_agent_event', { kind, actor_friend_id: 0, target_friend_id: 0, group_id: group, text, detail: '' });
    await expect(log('x', 'gossip')).rejects.toThrow(/kind/);
    for (let i = 0; i < 305; i++) await log(`event ${i}`);
    const rows = await all('select text from agent_event order by id');
    expect([rows.length, rows[0].text, rows.at(-1)!.text]).toEqual([300, 'event 5', 'event 304']);
  });
});

describe('deleting an account', () => {
  const leavesNoTrace = async (remove: (nina: Person) => Promise<unknown>) => {
    const count = async (): Promise<Record<string, number>> => {
      const out: Record<string, number> = {};
      for (const { tablename: t } of await all("select tablename from pg_tables where schemaname = 'public'")) {
        out[t] = (await all(`select count(*)::int as n from ${t}`))[0].n;
      }
      return { ...out, logins: (await all('select count(*)::int as n from auth.users'))[0].n };
    };
    const before = await count();
    const nina = await signUp('nina');
    await befriend(maya, nina);
    const runners = await call(nina.who, 'create_group', { name: 'Runners', friend_ids: [maya.id] });
    await call(nina.who, 'send_message', { group_id: runners, text: 'hi maya' });
    await call(maya.who, 'send_message', { group_id: runners, text: 'hi nina' });
    await call(nina.who, 'create_group', { name: 'Just me soon', friend_ids: [maya.id] }).then(id => call(maya.who, 'leave_group', { group_id: id }));
    await call(nina.who, 'set_goal', { description: 'Run', target: 3 });
    await call(nina.who, 'set_ingest_token', { token_hash: 'c'.repeat(64) });
    await call(agent, 'log_agent_event', { kind: 'think', actor_friend_id: nina.id, target_friend_id: 0, group_id: 0, text: 'x', detail: '' });
    await call(maya.who, 'set_friend_settings', { roast_ok: false, check_on_me: true, trusted_friend_ids: [nina.id, sam.id], nudge_preview: true });
    await remove(nina);
    // Maya keeps the group and her own message.
    expect(await count()).toEqual({ ...before, friend_group: before.friend_group + 1, membership: before.membership + 1, feed_item: before.feed_item + 1 });
    expect((await seen(maya, 'friend_settings'))[0].trusted_friend_ids).toEqual([sam.id]);
  };

  test('removes the person and everything tied to them, and nothing else', () => leavesNoTrace(nina => call(nina.who, 'delete_account')));
  test('several people who trust each other can go at once', async () => {
    const people = [await signUp('one'), await signUp('two'), await signUp('three')];
    for (const p of people) await befriend(riley, p);
    for (const [a, b] of [[0, 1], [0, 2], [1, 2]]) await befriend(people[a], people[b]);
    for (const p of people) {
      const trusted = people.filter(x => x !== p).map(x => x.id);
      await call(p.who, 'set_friend_settings', { roast_ok: false, check_on_me: true, trusted_friend_ids: trusted, nudge_preview: true });
    }
    await db.query('delete from friend where id = any ($1)', [people.map(p => p.id)]);
    expect(await all('select friend_id from friend_settings where friend_id = any ($1)', [people.map(p => p.id)])).toEqual([]);
  });

  test('so does deleting their sign-in from the dashboard', () => leavesNoTrace(nina => all('delete from auth.users where id = $1', [nina.who.uid])));
});

describe('birthday and holiday reminders', () => {
  /** A date `days` from today where Maya and Sam's friends live. */
  const inDays = async (days: number, who: Person) =>
    (await all(`select d::text as day, extract(month from d)::int as month, extract(day from d)::int as dom
      from (select app.local_day($1, now()) + $2::int as d) t`, [who.id, days]))[0];
  const birthday = async (p: Person, days: number, seenBy: Person) => {
    const d = await inDays(days, seenBy);
    await call(p.who, 'set_birthday', { month: d.month, day: d.dom });
    return d.day as string;
  };
  const reminders = (p: Person) => as(p.who, 'select *, day::text as day from my_reminders()');
  const keys = async (p: Person) => (await reminders(p)).map(r => r.key);

  beforeEach(() => db.exec('delete from reminder_settings; delete from reminder_hidden'));

  test('friends get a heads-up from a week before, and again on the day', async () => {
    const day = await birthday(maya, 7, sam);
    expect(await reminders(sam)).toMatchObject([
      { key: `birthday:${maya.id}:${day}:soon`, kind: 'birthday', day, days_away: 7, friend_id: maya.id, name: 'Maya Chen' }]);
    await birthday(maya, 8, sam);
    expect(await reminders(sam)).toEqual([]);
    const today = await birthday(maya, 0, sam);
    expect(await keys(sam)).toEqual([`birthday:${maya.id}:${today}:today`]);
    await birthday(maya, -1, sam);
    expect(await reminders(sam)).toEqual([]);
  });

  test('only friends hear about it, and nobody can look a birthday up', async () => {
    await birthday(maya, 3, sam);
    const nina = await signUp('nina');
    await call(nina.who, 'send_friend_request', { to_id: maya.id }); // asking isn't enough
    expect(await reminders(nina)).toEqual([]);
    expect(await reminders(maya)).toEqual([]); // no reminder of your own
    await call(maya.who, 'accept_friend_request', { from_id: nina.id });
    expect(await reminders(nina)).toHaveLength(1);
    await call(nina.who, 'remove_friend', { friend_id: maya.id });
    expect(await reminders(nina)).toEqual([]);
    expect(await seen(sam, 'reminder_settings')).toEqual([]);
    expect(await seen(maya, 'reminder_settings')).toHaveLength(1);
    expect(await as(await newLogin(), 'select * from my_reminders()')).toEqual([]);
  });

  test('removing it, or turning birthdays off, stops the reminders', async () => {
    await birthday(maya, 3, sam);
    await call(sam.who, 'set_reminders', { birthdays: false, holidays: [] });
    expect(await reminders(sam)).toEqual([]);
    expect(await reminders(jordan)).toHaveLength(1);
    await call(maya.who, 'set_birthday', { month: null, day: null });
    expect(await reminders(jordan)).toEqual([]);
  });

  test('changing settings keeps your birthday, and the other way round', async () => {
    await call(maya.who, 'set_reminders', { birthdays: false, holidays: ['diwali'] });
    await call(maya.who, 'set_birthday', { month: 2, day: 29 });
    await call(maya.who, 'set_reminders', { birthdays: false, holidays: ['holi', 'nonsense', 'diwali', 'holi'] });
    expect(await seen(maya, 'reminder_settings')).toEqual([
      { friend_id: maya.id, birth_month: 2, birth_day: 29, birthdays: false, holidays: ['holi', 'diwali'] }]);
  });

  test('refuses days that don’t exist', async () => {
    for (const [month, day] of [[2, 30], [13, 1], [4, 31], [0, 1]]) {
      await expect(call(maya.who, 'set_birthday', { month, day })).rejects.toThrow(/isn’t in the calendar/);
    }
    await expect(call(maya.who, 'set_birthday', { month: 5, day: null })).rejects.toThrow(/both/);
  });

  test('birthdays roll over the new year, and Feb 29 falls on the 28th in other years', async () => {
    const next = async (m: number, d: number, today: string) =>
      (await all('select app.next_birthday($1, $2, $3)::text as d', [m, d, today]))[0].d;
    expect(await next(1, 2, '2026-12-29')).toBe('2027-01-02');
    expect(await next(12, 29, '2026-12-29')).toBe('2026-12-29');
    expect(await next(2, 29, '2027-02-01')).toBe('2027-02-28');
    expect(await next(2, 29, '2028-02-01')).toBe('2028-02-29');
    expect(await next(12, 31, '2027-01-01')).toBe('2027-12-31');
  });

  test('holidays are only the ones you picked, and only you know', async () => {
    const soon = (await inDays(2, sam)).day;
    await db.query("insert into holiday_date values ('diwali', $1), ('easter', $1) on conflict do nothing", [soon]);
    expect(await reminders(sam)).toEqual([]);
    await call(sam.who, 'set_reminders', { birthdays: true, holidays: ['diwali'] });
    expect(await reminders(sam)).toMatchObject([{ kind: 'holiday', name: 'Diwali', day: soon, approximate: true }]);
    expect(await reminders(maya)).toEqual([]);
    expect(await seen(maya, 'reminder_settings')).toEqual([]);
    await db.query('delete from holiday_date where day = $1', [soon]);
  });

  test('putting one away hides just that one, for just you', async () => {
    await birthday(maya, 3, sam);
    const [key] = await keys(sam);
    await call(sam.who, 'hide_reminder', { key });
    await call(sam.who, 'hide_reminder', { key: 'made up' });
    expect(await reminders(sam)).toEqual([]);
    expect(await reminders(jordan)).toHaveLength(1);
    expect(await all('select key from reminder_hidden')).toEqual([{ key }]);
    await birthday(maya, 0, sam);
    expect(await reminders(sam)).toHaveLength(1);
  });

  test('friends’ apps hear about a new birthday, but not about your holidays', async () => {
    const heard = async (action: () => Promise<unknown>) => {
      await db.exec('truncate realtime.messages');
      await action();
      return (await all("select distinct topic from realtime.messages where payload ->> 'what' = 'reminders'")).map(m => m.topic);
    };
    expect(await heard(() => call(maya.who, 'set_reminders', { birthdays: true, holidays: ['holi'] }))).toEqual([`friend:${maya.id}`]);
    const topics = await heard(() => call(maya.who, 'set_birthday', { month: 5, day: 1 }));
    expect(topics).toContain(`friend:${sam.id}`);
    expect(topics).toContain(`friend:${maya.id}`);
  });

  test('every holiday has a date in each of the next years, and Thanksgiving is a fourth Thursday', async () => {
    const gaps = await all(`select h.key, y from holiday h cross join generate_series(2027, 2029) y
      where (select count(*) from holiday_date d where d.holiday_key = h.key and extract(year from d.day) = y) <> 1`);
    expect(gaps).toEqual([]);
    const days = await all("select day::text from holiday_date where holiday_key = 'thanksgiving' order by 1 limit 4");
    expect(days.map(d => d.day)).toEqual(['2026-11-26', '2027-11-25', '2028-11-23', '2029-11-22']);
  });
});

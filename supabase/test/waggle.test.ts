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

  test('signed-out callers can read nothing, and call only the shared plan page', async () => {
    for (const { tablename } of await all("select tablename from pg_tables where schemaname = 'public'")) {
      await expect(as(signedOut, `select * from public.${tablename}`), tablename).rejects.toThrow(/permission denied/);
    }
    const open = await all("select proname from pg_proc where pronamespace = 'public'::regnamespace and has_function_privilege('anon', oid, 'execute') order by 1");
    expect(open.map(f => f.proname)).toEqual(['shared_plan', 'vote_shared_plan']);
    const helpers = await all("select proname from pg_proc where pronamespace = 'app'::regnamespace and has_function_privilege('anon', oid, 'execute')");
    expect(helpers).toEqual([]);
  });

  test('people can only call the actions meant for them, and no table can be written directly', async () => {
    const open = await all("select proname from pg_proc where pronamespace = 'public'::regnamespace and has_function_privilege('authenticated', oid, 'execute')");
    const names = open.map(f => f.proname);
    for (const only of ['confirm_plan', 'propose_plan', 'post_feed_item', 'add_stat', 'add_photo', 'set_free_blocks', 'post_nudge', 'put_secret',
      'log_agent_event', 'cast_send_message', 'cast_react', 'agent_pulse', 'post_goal_win', 'claim_pushes', 'finish_pushes', 'keep_vapid_key', 'shared_in_chat', 'post_recaps', 'plan_context', 'log_claude_call', 'photos_to_delete', 'reset_demo', 'seed_demo']) {
      expect(names).not.toContain(only);
    }
    const writable = await all(`select tablename from pg_tables where schemaname = 'public'
      and has_table_privilege('authenticated', 'public.' || tablename, 'insert, update, delete, truncate')`);
    expect(writable).toEqual([]);
    const helpers = await all("select proname from pg_proc where pronamespace = 'app'::regnamespace and has_function_privilege('authenticated', oid, 'execute') order by 1");
    expect(helpers.map(f => f.proname)).toEqual(['can_add_photo', 'can_see_photo', 'me', 'my_blocks', 'my_groups']);
  });

  test('data only the agent service needs is hidden from everyone else', async () => {
    for (const t of ['stat', 'photo', 'photo_location', 'free_block', 'checkin', 'ingest_token', 'secret', 'held_post', 'reminder_hidden', 'block', 'report']) {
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

describe('sharing per friend', () => {
  const EVERYTHING = ['checkins', 'goals', 'availability', 'places', 'fitness', 'screen_time'];
  const share = (p: Person, friends: Person[], frequency: string, shares = EVERYTHING) =>
    call(p.who, 'set_sharing', { friend_ids: friends.map(f => f.id), frequency, shares });
  const post = (chat: number, category: string | null, kind = 'highlight', about = maya) =>
    call(agent, 'post_feed_item', { group_id: chat, friend_id: about.id, kind, text: `${kind} ${category}`, local_date: today(), category });
  const agentPosts = async (p: Person) => (await seen(p, 'feed_item')).filter(f => f.created_by === 'agent' && f.friend_id === maya.id);
  const winGoal = async (description = 'Swim') => {
    const id = await call(maya.who, 'set_goal', { description, target: 2 });
    await all("update goal set created_at = now() - interval '1 day' where id = $1 returning id", [id]);
    await call(maya.who, 'update_goal_progress', { goal_id: id, progress: 2 });
    return id as number;
  };
  // Sunday evening after next, wherever anyone lives.
  const nextWeek = () => new Date(Date.now() + 8 * 86_400_000).toISOString();

  test('a hidden goal never reaches that friend, but others get it in their 1:1s', async () => {
    const id = await winGoal();
    await call(maya.who, 'set_goal_sharing', { goal_id: id, friend_id: sam.id, share: false });
    await call(agent, 'post_goal_win', { goal_id: id, text: 'Maya swam 🎯' });
    expect(await agentPosts(sam)).toEqual([]);
    expect((await agentPosts(jordan)).map(f => f.group_id)).toEqual([await dm(maya.id, jordan.id)]);
    // Another goal is still shared with everyone.
    await call(agent, 'post_goal_win', { goal_id: await winGoal('Read'), text: 'Maya read 📚' });
    expect((await agentPosts(sam)).map(f => f.text)).toEqual(['Maya read 📚', 'Maya read 📚']);
  });

  test('turning goals off, or pausing, hides them all', async () => {
    await share(maya, [sam], 'now', ['checkins']);
    await share(maya, [jordan], 'paused');
    await call(agent, 'post_goal_win', { goal_id: await winGoal(), text: 'x' });
    expect(await agentPosts(sam)).toEqual([]);
    expect(await agentPosts(jordan)).toEqual([]);
    expect(await agentPosts(riley)).toHaveLength(1);
  });

  test('every kind of post is checked, and must say what it shares', async () => {
    await share(maya, [sam], 'now', []);
    const chat = await dm(maya.id, sam.id);
    await all('update friend_settings set roast_ok = true where friend_id = $1 returning 1', [maya.id]);
    for (const c of ['checkins', 'fitness', 'screen_time']) await expect(post(chat, c), c).rejects.toThrow(/not shared with everyone/);
    for (const kind of ['goal_hit', 'obscure_place', 'roast']) await expect(post(chat, 'checkins', kind), kind).rejects.toThrow(/not shared with everyone/);
    await expect(post(chat, null)).rejects.toThrow(/say what/);
    await share(maya, [sam], 'now', ['fitness']);
    await expect(post(chat, 'checkins')).rejects.toThrow(/not shared/);
    expect(await post(chat, 'fitness')).toBe(true);
  });

  test('new friends hear check-ins and goals, nothing more sensitive', async () => {
    const nina = await signUp('nina');
    const omar = await signUp('omar');
    await befriend(nina, omar);
    const chat = await dm(nina.id, omar.id);
    for (const c of ['fitness', 'screen_time', 'places']) await expect(post(chat, c, 'highlight', nina), c).rejects.toThrow(/not shared/);
    expect(await post(chat, 'checkins', 'highlight', nina)).toBe(true);
    // The same goes for someone in a group who isn't a friend.
    await befriend(maya, nina);
    const trio = await call(nina.who, 'create_group', { name: 'Trio', friend_ids: [omar.id, maya.id] });
    await expect(post(trio, 'fitness')).rejects.toThrow(/not shared/);
    expect(await post(trio, 'checkins')).toBe(true);
  });

  test('plans only use what everyone in that chat may know', async () => {
    const id = await call(maya.who, 'set_goal', { description: 'Surprise party', target: 1 });
    const other = (await all('select id from goal where friend_id = $1 and id <> $2', [maya.id, id])).map(g => g.id);
    const shared = (chat: number) => call(agent, 'shared_in_chat', { group_id: chat, friend_id: maya.id });
    await share(maya, [sam], 'weekly', ['goals', 'checkins']);
    await call(maya.who, 'set_goal_sharing', { goal_id: id, friend_id: sam.id, share: false });
    expect(await shared(group)).toEqual({ checkins: true, availability: false, goal_ids: other });
    expect(await shared(await dm(maya.id, jordan.id))).toEqual({ checkins: true, availability: true, goal_ids: [...other, id] });
    await share(maya, [sam], 'paused');
    expect(await shared(group)).toEqual({ checkins: false, availability: false, goal_ids: [] });
  });

  test('weekly friends get one recap, after Sunday evening', async () => {
    await share(maya, [sam], 'weekly');
    const chat = await dm(maya.id, sam.id);
    expect(await post(chat, 'checkins')).toBe(false);
    expect(await post(chat, 'fitness')).toBe(false); // the daily limit is for posts, not recaps
    const goal = await winGoal();
    await call(agent, 'post_goal_win', { goal_id: goal, text: 'Maya swam 🎯' });
    expect(await agentPosts(sam)).toEqual([]);
    expect(await agentPosts(jordan)).toHaveLength(1); // her own 1:1 isn't slowed down
    await all("update held_post set created_at = now() - interval '1 minute' returning id");
    expect(await call(agent, 'post_recaps', { now: nextWeek() })).toBe(2); // the 1:1 and the group
    const [recap] = (await agentPosts(sam)).filter(f => f.group_id === chat);
    expect(recap).toMatchObject({ kind: 'highlight', text: 'Maya’s week:\n• highlight checkins\n• highlight fitness\n• Maya swam 🎯' });
    expect(await call(agent, 'post_recaps', { now: nextWeek() })).toBe(0);
  });

  test('something hidden before the recap is left out of it', async () => {
    await share(maya, [sam], 'weekly');
    const chat = await dm(maya.id, sam.id);
    const goal = await winGoal();
    await call(agent, 'post_goal_win', { goal_id: goal, text: 'secret' });
    await post(chat, 'checkins');
    await call(maya.who, 'set_goal_sharing', { goal_id: goal, friend_id: sam.id, share: false });
    await call(agent, 'post_recaps', { now: nextWeek() });
    expect((await agentPosts(sam)).map(f => f.text)).toEqual(['Maya’s week:\n• highlight checkins']);
    expect(await all('select 1 from held_post')).toEqual([]);
  });

  test('recaps are due from Sunday 6 PM where the friend lives', async () => {
    const last = async (now: string) => (await all('select app.last_recap($1, $2) as at', [maya.id, now]))[0].at.toISOString(); // Austin, UTC-6
    expect(await last('2027-01-03T23:59:00Z')).toBe('2026-12-28T00:00:00.000Z');
    expect(await last('2027-01-04T00:00:00Z')).toBe('2027-01-04T00:00:00.000Z');
    expect(await last('2027-01-08T12:00:00Z')).toBe('2027-01-04T00:00:00.000Z');
    await all("update friend set timezone = '' where id = $1 returning id", [maya.id]);
    expect(await last('2027-01-08T12:00:00Z')).toBe('2027-01-03T18:00:00.000Z');
  });

  test('rules are secret, and only for your own friends and goals', async () => {
    await db.exec('truncate realtime.messages');
    await share(maya, [sam], 'paused', []);
    expect((await all('select distinct topic from realtime.messages')).map(m => m.topic)).toEqual([`friend:${maya.id}`]);
    const goal = (await seen(maya, 'goal'))[0].id;
    await call(maya.who, 'set_goal_sharing', { goal_id: goal, friend_id: sam.id, share: false });
    expect(await seen(maya, 'hidden_goal')).toEqual([{ goal_id: goal, friend_id: sam.id }]);
    expect(await seen(sam, 'hidden_goal')).toEqual([]);
    expect((await seen(sam, 'sharing')).filter(r => r.owner_id !== sam.id)).toEqual([]);
    const nina = await signUp('nina');
    await expect(share(maya, [nina], 'now')).rejects.toThrow(/not your friend/);
    await expect(share(maya, [sam], 'hourly')).rejects.toThrow(/frequency/);
    await expect(share(maya, [sam], 'now', ['diary'])).rejects.toThrow(/unknown thing/);
    await expect(call(sam.who, 'set_goal_sharing', { goal_id: goal, friend_id: jordan.id, share: false })).rejects.toThrow(/no such goal/);
    await expect(call(sam.who, 'rename_goal', { goal_id: goal, description: 'x' })).rejects.toThrow(/no such goal/);
  });

  test('renaming a goal or unfriending someone never shows them more', async () => {
    const goal = await winGoal();
    await call(maya.who, 'set_goal_sharing', { goal_id: goal, friend_id: sam.id, share: false });
    await call(maya.who, 'rename_goal', { goal_id: goal, description: 'Swim more' });
    await share(maya, [jordan], 'paused');
    await call(maya.who, 'remove_friend', { friend_id: jordan.id });
    await call(maya.who, 'remove_friend', { friend_id: sam.id });
    await call(agent, 'post_goal_win', { goal_id: goal, text: 'x' });
    expect(await agentPosts(sam)).toEqual([]); // still in the group with her
    expect(await agentPosts(jordan)).toEqual([]);
    await expect(post(group, 'checkins')).rejects.toThrow(/not shared/);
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
      call(agent, 'post_feed_item', { group_id: chat, friend_id: jordan.id, kind, text: 'nice', local_date, category: 'checkins' });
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

describe('invite links', () => {
  const invite = (p: Person, group_id: number | null = null) => call(p.who, 'create_invite', { group_id });
  const accept = (p: Person, token: string) => call(p.who, 'accept_invite', { token });
  const see = (p: Person, token: string) => call(p.who, 'see_invite', { token });

  test('one link makes you friends and puts you in the group', async () => {
    const nina = await signUp('nina');
    const token = await invite(maya, group);
    expect(await see(nina, token)).toMatchObject({ name: 'Maya Chen', mine: false, joined: false, people: 5 });
    expect(await seen(nina, 'membership')).toEqual([]); // looking isn't joining
    expect(await accept(nina, token)).toBe(group);
    expect(await seen(nina, 'friendship')).toMatchObject([{ from_id: maya.id, to_id: nina.id, status: 'accepted' }]);
    expect(await dm(maya.id, nina.id)).toBeTruthy();
    expect(await see(nina, token)).toMatchObject({ joined: true });
    expect(await accept(nina, token)).toBe(group); // tapping it twice is fine
    expect((await all('select uses from app.invite where token = $1', [token]))[0].uses).toBe(1);
  });

  test('without a group it opens the 1:1, and settles a request that was waiting', async () => {
    const nina = await signUp('nina');
    await call(nina.who, 'send_friend_request', { to_id: maya.id });
    const token = await invite(maya);
    expect(await see(nina, token)).toMatchObject({ group_name: null, people: null });
    expect(await accept(nina, token)).toBe(await dm(maya.id, nina.id));
    expect(await seen(nina, 'friendship')).toMatchObject([{ status: 'accepted' }]);
    await expect(accept(maya, token)).rejects.toThrow(/your own/);
  });

  test('sharing again gives the same link; an expired one never comes back', async () => {
    const nina = await signUp('nina');
    const token = await invite(maya);
    expect(await invite(maya)).toBe(token);
    expect(await invite(maya, group)).not.toBe(token);
    await all("update app.invite set expires_at = now() - interval '1 minute' where token = $1", [token]);
    expect(await see(nina, token)).toBeNull();
    await expect(accept(nina, token)).rejects.toThrow(/no longer works/);
    expect(await invite(maya)).not.toBe(token);
  });

  test('links stop when turned off, when the inviter leaves the group, or after 20 people', async () => {
    const nina = await signUp('nina');
    const off = await invite(maya);
    await call(maya.who, 'stop_invites');
    await expect(accept(nina, off)).rejects.toThrow(/no longer works/);
    const left = await invite(sam, group);
    await call(sam.who, 'leave_group', { group_id: group });
    await expect(accept(nina, left)).rejects.toThrow(/no longer works/);
    const busy = await invite(jordan);
    await all('update app.invite set uses = 19 where token = $1', [busy]);
    await accept(nina, busy);
    await expect(accept(await signUp('omar'), busy)).rejects.toThrow(/no longer works/);
  });

  test('someone unfriended or declined can’t come back through an old link', async () => {
    const nina = await signUp('nina');
    const token = await invite(maya);
    await accept(nina, token);
    await call(maya.who, 'remove_friend', { friend_id: nina.id });
    await expect(accept(nina, token)).rejects.toThrow(/no longer works/);
    const again = await invite(maya);
    await call(nina.who, 'send_friend_request', { to_id: maya.id });
    await call(maya.who, 'remove_friend', { friend_id: nina.id });
    await expect(accept(nina, again)).rejects.toThrow(/no longer works/);
    // Taking back your own request leaves everyone's links alone.
    const kept = await invite(nina);
    await call(nina.who, 'send_friend_request', { to_id: maya.id });
    await call(nina.who, 'remove_friend', { friend_id: maya.id });
    expect(await see(maya, kept)).not.toBeNull();
  });

  test('only for groups you’re in, never 1:1s, full groups or people without an account', async () => {
    const nina = await signUp('nina');
    await expect(invite(nina, group)).rejects.toThrow(/not in this group/);
    await expect(invite(maya, await dm(maya.id, sam.id))).rejects.toThrow(/1:1/);
    const token = await invite(maya, group);
    await expect(as(signedOut, `select public.see_invite('${token}')`)).rejects.toThrow(/permission denied/);
    await expect(accept({ who: await newLogin(), id: 0 }, token)).rejects.toThrow(/finish signing up/);
    for (let n = 0; n < 15; n++) {
      const p = await signUp(`extra${n}`);
      await all('insert into membership (group_id, friend_id) values ($1, $2)', [group, p.id]);
    }
    await expect(accept(nina, token)).rejects.toThrow(/up to 20/);
    expect(await seen(nina, 'friendship')).toEqual([]);
  });
});

test('the coordinator can leave a note for the whole chat', async () => {
  await call(agent, 'post_feed_item', { group_id: group, friend_id: 0, kind: 'note', text: 'No time suits everyone' });
  expect((await seen(maya, 'feed_item')).at(-1)).toMatchObject({ kind: 'note', friend_id: 0, created_by: 'agent' });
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

describe('maybe, and another time', () => {
  const soon = () => new Date(Math.floor(Date.now() / 60_000) * 60_000 + 3 * 86_400_000);
  let id: number, a: number, b: number;
  beforeEach(async () => {
    id = await call(agent, 'propose_plan', { group_id: group, title: 'Dinner', options: [
      { label: 'Tacos · Sat Jan 2, 6:00 PM PST', detail: "Mission St · Everyone's free for 3h+; after Sam's deadlines", startsAt: new Date(Date.now() + 86_400_000).toISOString(), mapLink: 'https://maps.example.com/' },
      { label: 'Ramen' }] });
    [a, b] = (await all('select id from plan_option where plan_id = $1 order by id', [id])).map(o => o.id);
  });
  const maybes = async (p: Person) => (await as(p.who, 'select option_id, friend_id from plan_maybe order by 1, 2'));

  test('a maybe shows but never counts, and swaps with a vote', async () => {
    for (const p of [maya, sam, jordan]) await call(p.who, 'maybe_option', { option_id: a, maybe: true });
    expect(await maybes(sam)).toHaveLength(3);
    expect((await all('select status from plan where id = $1', [id]))[0].status).toBe('open');
    await call(maya.who, 'vote_plan', { plan_id: id, option_id: a });
    expect((await maybes(sam)).map(m => m.friend_id)).toEqual([sam.id, jordan.id]);
    await call(maya.who, 'maybe_option', { option_id: a, maybe: true });
    expect(await all('select * from plan_vote where plan_id = $1', [id])).toEqual([]);
    await call(maya.who, 'maybe_option', { option_id: a, maybe: false });
    expect((await maybes(sam)).map(m => m.friend_id)).toEqual([sam.id, jordan.id]);
  });

  test('another time becomes an option with your vote, and the chat hears', async () => {
    const at = soon();
    const added = await call(sam.who, 'suggest_time', { option_id: a, starts_at: at.toISOString() });
    const o = (await seen(maya, 'plan_option')).find(x => x.id === added)!;
    expect(o.label).toMatch(/^Tacos · \w{3} \w{3} \d{1,2}, \d{1,2}:\d\d [AP]M \w+/);
    expect(o).toMatchObject({ detail: 'Mission St', suggested_by: sam.id, map_link: 'https://maps.example.com/' });
    expect(new Date(o.starts_at)).toEqual(at);
    expect(await all('select friend_id, option_id from plan_vote where plan_id = $1', [id])).toEqual([{ friend_id: sam.id, option_id: added }]);
    expect((await seen(maya, 'feed_item')).at(-1)).toMatchObject({ friend_id: sam.id, kind: 'message', text: expect.stringMatching(/^How about .* for Tacos\?/) });
    await expect(call(maya.who, 'suggest_time', { option_id: a, starts_at: at.toISOString() })).rejects.toThrow(/already an option/);
    await call(sam.who, 'suggest_time', { option_id: b, starts_at: at.toISOString() });
    await expect(call(sam.who, 'suggest_time', { option_id: b, starts_at: new Date(+at + 3600_000).toISOString() })).rejects.toThrow(/already suggested 2/);
  });

  test('only for people in the chat, times ahead and open plans', async () => {
    const nina = await signUp('nina');
    const at = soon().toISOString();
    await expect(call(nina.who, 'suggest_time', { option_id: a, starts_at: at })).rejects.toThrow(/no such option/);
    await expect(call(nina.who, 'maybe_option', { option_id: a, maybe: true })).rejects.toThrow(/no such option/);
    await call(sam.who, 'maybe_option', { option_id: a, maybe: true });
    expect(await maybes(nina)).toEqual([]);
    await expect(call(sam.who, 'suggest_time', { option_id: a, starts_at: '2020-01-01T00:00:00Z' })).rejects.toThrow(/passed/);
    await expect(call(sam.who, 'suggest_time', { option_id: a, starts_at: '2099-01-01T00:00:00Z' })).rejects.toThrow(/60 days/);
    await call(maya.who, 'cancel_plan', { plan_id: id });
    await expect(call(sam.who, 'suggest_time', { option_id: a, starts_at: at })).rejects.toThrow(/cancelled/);
    await expect(call(sam.who, 'maybe_option', { option_id: a, maybe: true })).rejects.toThrow(/cancelled/);
  });
});

describe('a plan anyone can vote on', () => {
  const key = (n: number) => String(n).padStart(32, '0');
  const open = (token: string, guest = '', who: Who = signedOut) => call(who, 'shared_plan', { token, guest });
  const vote = (token: string, n: number, option_id: number, name = `Guest ${n}`, who: Who = signedOut) =>
    call(who, 'vote_shared_plan', { token, guest: key(n), name, option_id });
  const make = async (p: Person = maya) => {
    const id = await call(agent, 'propose_plan', { group_id: group, title: 'Dinner', options: [
      { label: 'Tacos', detail: "Maya and Sam can celebrate Sam's exams. · About $10–15 each · Everyone's free for 3h+; after Jordan's deadlines",
        startsAt: '2027-01-02T02:00:00Z', link: 'https://tacos.example/book', mapLink: 'https://maps.example/?q=tacos' },
      { label: 'Ramen', detail: "Jordan's favorite. · Free · Evening or weekend, not checked against calendars" }] });
    const [a, b] = (await all('select id from plan_option where plan_id = $1 order by id', [id])).map(o => o.id);
    return { id, a, b, token: await call(p.who, 'share_plan', { plan_id: id }) };
  };
  const status = async (id: number) => (await all('select status from plan where id = $1', [id]))[0].status;

  test('shows the plan and nothing about the chat or anyone’s calendar', async () => {
    const { token, a, id } = await make();
    await call(sam.who, 'vote_plan', { plan_id: id, option_id: a });
    const page = await open(token);
    expect(page).toEqual({ title: 'Dinner', status: 'open', from: 'Maya', chat: null, my_option: null, my_name: null, options: [
      { id: a, label: 'Tacos', detail: 'About $10–15 each', starts_at: expect.stringContaining('2027-01-02'), won: false, votes: 1,
        link: 'https://tacos.example/book', map_link: 'https://maps.example/?q=tacos' },
      { id: expect.any(Number), label: 'Ramen', detail: 'Free', starts_at: null, won: false, votes: 0, link: '', map_link: '' }] });
    expect((await open(token, '', maya.who)).chat).toBe(group);
    expect(await open(key(1))).toBeNull();
  });

  test('a guest votes with just a name, and can change it', async () => {
    const { token, a, b, id } = await make();
    await vote(token, 1, a, ' Lee ');
    await vote(token, 1, b, 'Lee');
    expect(await open(token, key(1))).toMatchObject({ my_option: b, my_name: 'Lee', options: [{ votes: 0 }, { votes: 1 }] });
    expect(await open(token, key(2))).toMatchObject({ my_option: null });
    expect(await as(sam.who, 'select plan_id, option_id, name from guest_vote')).toEqual([{ plan_id: id, option_id: b, name: 'Lee' }]);
    await expect(as(sam.who, 'select guest from guest_vote')).rejects.toThrow(/permission denied/);
    expect(await as((await signUp('nina')).who, 'select id from guest_vote')).toEqual([]);
    await expect(vote(token, 1, b, '  ')).rejects.toThrow(/name/);
    await expect(vote(token, 1, 0)).rejects.toThrow(/no such option/);
    await expect(vote(token, 1, a, 'Sam', sam.who)).rejects.toThrow(/in the chat/);
  });

  test('guests count, but can’t lock in a plan the chat isn’t for', async () => {
    const members = (await all('select count(*)::int as n from membership where group_id = $1', [group]))[0].n;
    expect(members).toBe(5);
    const { token, a, id } = await make();
    await call(maya.who, 'vote_plan', { plan_id: id, option_id: a });
    for (let n = 1; n <= 8; n++) await vote(token, n, a);
    expect(await status(id)).toBe('open'); // 9 of 13, but only one of the chat
    await call(sam.who, 'vote_plan', { plan_id: id, option_id: a });
    expect(await status(id)).toBe('open');
    await call(jordan.who, 'vote_plan', { plan_id: id, option_id: a });
    expect(await status(id)).toBe('confirmed');
    expect((await open(token)).options[0]).toMatchObject({ won: true, votes: 11 });
    await expect(vote(token, 9, a)).rejects.toThrow(/confirmed/);
  });

  test('guests who disagree raise the bar', async () => {
    const { token, a, b, id } = await make();
    for (let n = 1; n <= 2; n++) await vote(token, n, b);
    for (const p of [maya, sam, jordan]) await call(p.who, 'vote_plan', { plan_id: id, option_id: a });
    expect(await status(id)).toBe('open'); // 3 of 7
    await vote(token, 1, a);
    expect(await status(id)).toBe('confirmed'); // 4 of 7
  });

  test('links are the chat’s to share, expire, and stop if the sharer leaves', async () => {
    const nina = await signUp('nina');
    const { token, a, id } = await make();
    await expect(call(nina.who, 'share_plan', { plan_id: id })).rejects.toThrow(/no such plan/);
    expect(await call(sam.who, 'share_plan', { plan_id: id })).toBe(token);
    await call(sam.who, 'leave_group', { group_id: group });
    expect(await open(token)).toBeNull();
    expect(await call(maya.who, 'share_plan', { plan_id: id })).toBe(token);
    await all('update app.plan_link set expires_at = now()');
    expect(await open(token)).toBeNull();
    await expect(vote(token, 1, a)).rejects.toThrow(/no longer works/);
    expect(await call(maya.who, 'share_plan', { plan_id: id })).not.toBe(token);
    await call(maya.who, 'cancel_plan', { plan_id: id });
    await expect(call(maya.who, 'share_plan', { plan_id: id })).rejects.toThrow(/cancelled/);
  });

  test('the chat hears about a guest’s vote, and a plan takes 30 guests', async () => {
    const { token, a, id } = await make();
    await all('delete from realtime.messages');
    await vote(token, 1, a);
    expect((await all("select distinct payload ->> 'what' as what from realtime.messages")).map(r => r.what)).toEqual(['plans']);
    await all("insert into guest_vote (plan_id, option_id, name, guest) select $1, $2, 'x', 'g' || n from generate_series(1, 29) n", [id, a]);
    await expect(vote(token, 2, a)).rejects.toThrow(/all the guests/);
    await vote(token, 1, a); // someone who already voted still can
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

describe('blocking and reporting', () => {
  const block = (a: Person, b: Person) => call(a.who, 'block_person', { friend_id: b.id });
  const sees = async (a: Person, b: Person) => (await as(a.who, 'select id from public.people()')).some(p => p.id === b.id);

  test('ends the friendship and 1:1, and neither can find or add the other', async () => {
    const nina = await signUp('nina');
    const omar = await signUp('omar');
    await befriend(nina, omar);
    const link = await call(omar.who, 'create_invite', { group_id: null });
    await block(nina, omar);
    expect(await seen(omar, 'friendship')).toEqual([]);
    expect(await seen(omar, 'friend_group')).toEqual([]);
    expect(await sees(nina, omar)).toBe(false);
    expect(await sees(omar, nina)).toBe(false);
    await expect(call(omar.who, 'send_friend_request', { to_id: nina.id })).rejects.toThrow(/can’t add this person/);
    await expect(call(nina.who, 'send_friend_request', { to_id: omar.id })).rejects.toThrow(/Unblock them/);
    for (const [from, to] of [[omar, nina], [nina, omar]]) {
      const token = await call(from.who, 'create_invite', { group_id: null });
      await expect(call(to.who, 'accept_invite', { token })).rejects.toThrow(/no longer works/);
    }
    expect(link).toBeTruthy();
    expect(await as(nina.who, 'select username from public.my_blocks()')).toEqual([{ username: 'omar' }]);
    expect(await as(omar.who, 'select username from public.my_blocks()')).toEqual([]);
    await call(nina.who, 'unblock_person', { friend_id: omar.id });
    expect(await seen(nina, 'friendship')).toEqual([]);
    await befriend(omar, nina);
  });

  test('in a shared group, you stop seeing them and your agent stops posting about you', async () => {
    await call(maya.who, 'send_message', { group_id: group, text: 'before' });
    await block(sam, maya);
    await call(maya.who, 'send_message', { group_id: group, text: 'after' });
    await call(sam.who, 'send_message', { group_id: group, text: 'from sam' });
    expect((await seen(sam, 'feed_item')).filter(f => f.friend_id === maya.id)).toEqual([]);
    expect((await seen(jordan, 'feed_item')).map(f => f.text)).toEqual(expect.arrayContaining(['before', 'after']));
    expect((await seen(maya, 'feed_item')).map(f => f.text)).toContain('from sam');
    expect(await sees(sam, maya)).toBe(true); // still named in the group
    await expect(call(agent, 'post_feed_item', { group_id: group, friend_id: sam.id, kind: 'highlight', text: 'x', local_date: today(), category: 'checkins' }))
      .rejects.toThrow(/not shared with everyone/);
  });

  test('reports are kept for whoever runs Waggle, with the message', async () => {
    await call(maya.who, 'send_message', { group_id: group, text: 'something mean' });
    const [item] = await all("select id from feed_item where text = 'something mean'");
    await call(sam.who, 'report_person', { friend_id: maya.id, reason: 'harassment', note: ' hi ', feed_item_id: item.id });
    expect(await all('select about_id, reason, note, message from report')).toEqual([{ about_id: maya.id, reason: 'harassment', note: 'hi', message: 'something mean' }]);
    const nina = await signUp('nina');
    await expect(call(nina.who, 'report_person', { friend_id: maya.id, reason: 'spam', feed_item_id: item.id })).rejects.toThrow(/no such message/);
    await expect(call(sam.who, 'report_person', { friend_id: jordan.id, reason: 'spam', feed_item_id: item.id })).rejects.toThrow(/no such message/);
    await expect(call(sam.who, 'report_person', { friend_id: maya.id, reason: 'boring' })).rejects.toThrow(/pick a reason/);
    await call(nina.who, 'report_person', { friend_id: maya.id, reason: 'spam' });
  });

  test('messages and requests have limits', async () => {
    await all(`insert into feed_item (group_id, friend_id, kind, text, created_by) select $1, $2, 'message', 'x', 'friend' from generate_series(1, 30)`, [group, maya.id]);
    await expect(call(maya.who, 'send_message', { group_id: group, text: 'one more' })).rejects.toThrow(/very fast/);
    await call(sam.who, 'send_message', { group_id: group, text: 'fine' });
    const nina = await signUp('nina');
    for (let n = 0; n < 30; n++) await call(nina.who, 'send_friend_request', { to_id: (await signUp(`many${n}`)).id });
    await expect(call(nina.who, 'send_friend_request', { to_id: maya.id })).rejects.toThrow(/lot of requests/);
  });
});

describe('plan ideas', () => {
  const context = (g = group) => call(agent, 'plan_context', { group_id: g });

  test('a budget is only for its owner; planning gets the lowest, without whose it is', async () => {
    expect((await context()).budget).toBeNull();
    await call(maya.who, 'set_budget', { dollars: 60 });
    await call(sam.who, 'set_budget', { dollars: 15 });
    expect(await context()).toEqual({ budget: 15, interests: '', dietary: '', avoid: '', travel_miles: 20 });
    expect((await context(await dm(maya.id, jordan.id))).budget).toBe(60); // Sam isn't in that chat
    expect(await call(sam.who, 'my_budget')).toBe(15);
    expect(await call(jordan.who, 'my_budget')).toBeNull();
    await expect(call(maya.who, 'plan_context', { group_id: group })).rejects.toThrow(/permission denied/);
    for (const who of [maya.who, agent]) await expect(as(who, 'select * from app.budget')).rejects.toThrow(/permission denied/);
    await call(sam.who, 'set_budget', { dollars: 0 });
    expect((await context()).budget).toBe(0);
    await call(sam.who, 'set_budget', { dollars: null });
    expect((await context()).budget).toBe(60);
    await expect(call(sam.who, 'set_budget', { dollars: -1 })).rejects.toThrow(/between/);
  });

  test('changing a budget tells nobody', async () => {
    await db.exec('truncate realtime.messages');
    await call(sam.who, 'set_budget', { dollars: 15 });
    expect(await all('select * from realtime.messages')).toEqual([]);
  });

  test('a budget goes with its owner', async () => {
    const nina = await signUp('nina');
    await call(nina.who, 'set_budget', { dollars: 5 });
    await call(nina.who, 'delete_account');
    expect(await all('select * from app.budget where friend_id = $1', [nina.id])).toEqual([]);
  });

  test('anyone in a chat can see and change what it likes, and nobody else', async () => {
    const set = (p: Person, more = {}) => call(p.who, 'set_group_preferences',
      { group_id: group, interests: ' climbing ', dietary: 'vegetarian', avoid: 'loud bars', travel_miles: 50, ...more });
    await set(maya);
    expect(await seen(sam, 'group_preferences')).toEqual([{ group_id: group, interests: 'climbing', dietary: 'vegetarian', avoid: 'loud bars', travel_miles: 50 }]);
    await set(sam, { interests: 'films' });
    expect(await context()).toMatchObject({ interests: 'films', travel_miles: 50 });
    const nina = await signUp('nina');
    expect(await seen(nina, 'group_preferences')).toEqual([]);
    await expect(set(nina)).rejects.toThrow(/not in this group/);
    await expect(set(maya, { avoid: 'x'.repeat(201) })).rejects.toThrow(/200/);
    await expect(set(maya, { travel_miles: 7 })).rejects.toThrow(/miles/);
  });

  test('options can carry links, which must be https', async () => {
    const propose = (option: object) => call(agent, 'propose_plan', { group_id: group, title: 'Dinner', options: [{ label: 'Tacos', ...option }] });
    const plan = await propose({ link: 'https://example.com/book', mapLink: 'https://maps.example.com/?q=tacos' });
    expect((await seen(sam, 'plan_option')).find(o => o.plan_id === plan)).toMatchObject({ link: 'https://example.com/book', map_link: 'https://maps.example.com/?q=tacos' });
    await expect(propose({ link: 'javascript:alert(1)' })).rejects.toThrow(/link/);
    const plain = await propose({});
    expect((await seen(sam, 'plan_option')).find(o => o.plan_id === plain)).toMatchObject({ link: '', map_link: '' });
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

describe('did you go?', () => {
  const past = async (ago: string) => {
    const id = await call(agent, 'propose_plan', { group_id: group, title: 'Dinner', options: [{ label: 'Tacos', startsAt: '2027-01-02T02:00:00Z' }] });
    const [o] = await all('select id from plan_option where plan_id = $1', [id]);
    await call(agent, 'confirm_plan', { plan_id: id, option_id: o.id });
    await all('update plan_option set starts_at = now() - $1::interval where id = $2', [ago, o.id]);
    return id as number;
  };
  const asked = async (p: Person) => (await as(p.who, 'select * from public.plans_to_check()')).map(r => r.plan_id);

  test('asked from the next day for a week, until you answer', async () => {
    const yesterday = await past('30 hours');
    await past('9 days');
    await past('-1 hours');
    expect(await asked(maya)).toEqual([yesterday]);
    expect(await asked(await signUp('nina'))).toEqual([]);
    await call(maya.who, 'answer_plan', { plan_id: yesterday, went: true });
    await call(sam.who, 'answer_plan', { plan_id: yesterday, went: null }); // rather not say
    expect(await asked(maya)).toEqual([]);
    expect(await asked(sam)).toEqual([]);
    expect(await asked(jordan)).toEqual([yesterday]);
  });

  test('only plans that locked in and started, in your chats; answers are private', async () => {
    const done = await past('30 hours');
    await expect(call(maya.who, 'answer_plan', { plan_id: await past('-1 hours'), went: true })).rejects.toThrow(/no such plan/);
    await expect(call((await signUp('nina')).who, 'answer_plan', { plan_id: done, went: true })).rejects.toThrow(/no such plan/);
    await call(maya.who, 'answer_plan', { plan_id: done, went: false });
    await expect(as(sam.who, 'select * from plan_outcome')).rejects.toThrow(/permission denied/);
  });
});

describe('notifications', () => {
  const key = 'B' + 'a'.repeat(86);
  const allowPush = (p: Person) => call(p.who, 'save_push_device',
    { endpoint: `https://web.push.apple.com/${p.id}`, p256dh: key, auth: 'b'.repeat(22) });
  const settings = { messages: true, plans: true, wins: true, requests: true, quiet: false, quiet_from: 22, quiet_to: 8 };
  type Push = { ids: number[]; title: string; body: string; url: string; tag: string; devices: { endpoint: string }[] };
  /** What's due, as if `wait` had passed since it was queued. */
  const claim = async (wait = '1 minute') => {
    await db.query(`update app.push set created_at = created_at - $1::interval, send_after = send_after - $1::interval, leased_until = null where sent_at is null`, [wait]);
    return (await call(agent, 'claim_pushes')) as Push[];
  };
  const to = (pushes: Push[], p: Person) => pushes.filter(x => x.devices.some(d => d.endpoint.endsWith(`/${p.id}`)));
  const finish = (pushes: Push[]) => call(agent, 'finish_pushes', { sent: pushes.flatMap(p => p.ids), gone: [] });
  const propose = async (startsAt?: string) => {
    const plan = (await call(agent, 'propose_plan', { group_id: group, title: 'Secret dinner', options: [{ label: 'Tacos', startsAt }, { label: 'Ramen' }] })) as number;
    const [option] = await all('select id from plan_option where plan_id = $1 order by id', [plan]);
    return { plan, option: option.id as number };
  };
  const everyone = () => [riley, maya, sam, jordan];

  beforeEach(async () => {
    await db.exec('truncate app.push, app.push_device, app.push_settings, app.push_chat');
    for (const p of everyone()) {
      await allowPush(p);
      await call(p.who, 'set_notifications', settings);
    }
  });

  test('a message reaches everyone else in the chat, without quoting it', async () => {
    await call(maya.who, 'send_message', { group_id: group, text: 'my secret' });
    const pushes = await claim();
    expect(to(pushes, maya)).toEqual([]);
    expect(to(pushes, sam)).toMatchObject([{ body: 'New message from Maya', url: `/group?chat=${group}` }]);
    expect(JSON.stringify(pushes)).not.toContain('my secret');
  });

  test('a busy chat is one notification, then quiet for a few minutes', async () => {
    for (const text of ['one', 'two']) await call(maya.who, 'send_message', { group_id: group, text });
    await call(jordan.who, 'send_message', { group_id: group, text: 'three' });
    const first = await claim();
    expect(to(first, sam)).toMatchObject([{ body: '3 new messages' }]);
    await finish(first);
    await call(maya.who, 'send_message', { group_id: group, text: 'four' });
    expect(to(await claim(), sam)).toEqual([]);
    await db.query("update app.push set sent_at = sent_at - interval '6 minutes' where sent_at is not null");
    expect(to(await claim(), sam)).toMatchObject([{ body: 'New message from Maya' }]);
  });

  test('someone reading the chat isn’t told about it', async () => {
    await call(maya.who, 'send_message', { group_id: group, text: 'hi' });
    await db.query("update app.push set created_at = created_at - interval '1 second'");
    await call(sam.who, 'saw_chat', { group_id: group });
    // Not claim(): moving created_at back is what's being tested.
    await db.query("update app.push set send_after = now()");
    const pushes = (await call(agent, 'claim_pushes')) as Push[];
    expect(to(pushes, sam)).toEqual([]);
    expect(to(pushes, jordan)).toHaveLength(1);
  });

  test('turning off a type, muting a chat, leaving, or having no device means silence', async () => {
    await call(riley.who, 'set_notifications', { ...settings, messages: false });
    await call(sam.who, 'mute_chat', { group_id: group, muted: true });
    await call(jordan.who, 'remove_push_device', { endpoint: `https://web.push.apple.com/${jordan.id}` });
    await call(maya.who, 'send_message', { group_id: group, text: 'hi' });
    expect(await claim()).toEqual([]);
    await call(sam.who, 'mute_chat', { group_id: group, muted: false });
    await call(maya.who, 'send_message', { group_id: group, text: 'hi' });
    await call(sam.who, 'leave_group', { group_id: group });
    expect(await claim()).toEqual([]);
  });

  test('quiet hours hold notifications until morning', async () => {
    const hour = Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: 'America/Los_Angeles' }).format());
    await db.query("update friend set timezone = 'America/Los_Angeles' where id = $1", [sam.id]);
    await call(sam.who, 'set_notifications', { ...settings, quiet: true, quiet_from: hour, quiet_to: (hour + 2) % 24 });
    await call(maya.who, 'send_message', { group_id: group, text: 'late' });
    expect(to(await claim(), sam)).toEqual([]);
    await call(sam.who, 'set_notifications', { ...settings, quiet: true, quiet_from: (hour + 2) % 24, quiet_to: (hour + 4) % 24 });
    expect(to(await claim(), sam)).toHaveLength(1);
  });

  test('a plan: new, your vote decides, locked in, tomorrow', async () => {
    const { plan, option } = await propose(new Date(Date.now() + 5 * 86400e3).toISOString());
    const fresh = await claim();
    for (const p of everyone()) expect(to(fresh, p), 'new').toMatchObject([{ tag: `plan-${plan}`, url: `/group?chat=${group}` }]);
    expect(JSON.stringify(fresh)).not.toMatch(/Secret dinner|Tacos/);
    await finish(fresh);

    await call(maya.who, 'vote_plan', { plan_id: plan, option_id: option });
    expect(await claim(), 'one of four votes decides nothing').toEqual([]);
    await call(sam.who, 'vote_plan', { plan_id: plan, option_id: option });
    const deciding = await claim();
    expect(to(deciding, riley)).toMatchObject([{ body: 'Your vote could lock in the plan.' }]);
    expect(to(deciding, jordan)).toHaveLength(1);
    expect([...to(deciding, maya), ...to(deciding, sam)]).toEqual([]);
    await finish(deciding);

    await call(riley.who, 'vote_plan', { plan_id: plan, option_id: option });
    const locked = await claim();
    for (const p of [maya, sam, jordan]) expect(to(locked, p)).toMatchObject([{ body: expect.stringContaining('It’s a plan!') }]);
    expect(to(locked, riley), 'cast the deciding vote').toEqual([]);
    await finish(locked);

    expect(await claim('2 days'), 'too early').toEqual([]);
    const [{ hour }] = await all(`select distinct extract(hour from (send_after + interval '2 days 4 minutes') at time zone f.timezone)::int as hour
      from app.push p join friend f on f.id = p.friend_id where p.type = 'plan_tomorrow' and f.id = $1`, [maya.id]);
    expect(hour).toBe(18);
    await db.query("update app.push set send_after = now() where sent_at is null and type = 'plan_tomorrow'");
    const reminders = await claim('0');
    for (const p of everyone()) expect(to(reminders, p)).toMatchObject([{ body: 'Your plan is tomorrow. Tap for the details.' }]);
  }, 20_000);

  test('the morning after, everyone who hasn’t answered is asked if they went', async () => {
    const { plan, option } = await propose(new Date(Date.now() + 5 * 86400e3).toISOString());
    await call(agent, 'confirm_plan', { plan_id: plan, option_id: option });
    const [asked] = await all(`select extract(hour from send_after at time zone f.timezone)::int as hour,
      (send_after at time zone f.timezone)::date - (o.starts_at at time zone f.timezone)::date as days
      from app.push p join friend f on f.id = p.friend_id join plan_option o on o.id = $2 where p.type = 'plan_after' and f.id = $1`, [maya.id, option]);
    expect(asked).toEqual({ hour: 11, days: 1 });
    await all("update plan_option set starts_at = now() - interval '1 day' where id = $1", [option]);
    await call(sam.who, 'answer_plan', { plan_id: plan, went: true });
    await all("delete from app.push where type <> 'plan_after'");
    await all('update app.push set send_after = now()');
    const pushes = await claim('0');
    expect(to(pushes, maya)).toMatchObject([{ body: 'Did your plan happen? Tap to say.', url: '/' }]);
    expect(to(pushes, sam)).toEqual([]);
    expect(JSON.stringify(pushes)).not.toMatch(/Secret dinner|Tacos/);
  });

  test('plans that no longer need you are dropped', async () => {
    const a = await propose();
    await call(maya.who, 'vote_plan', { plan_id: a.plan, option_id: a.option });
    expect(to(await claim(), maya)).toEqual([]);
    await call(maya.who, 'cancel_plan', { plan_id: a.plan });
    expect(await claim()).toEqual([]);
  });

  test('a win shared to several chats is told once, and never to its owner', async () => {
    const goal = await call(maya.who, 'set_goal', { description: 'Run 20 miles', target: 20 });
    await db.query("update goal set created_at = now() - interval '1 hour' where id = $1", [goal]);
    await call(maya.who, 'update_goal_progress', { goal_id: goal, progress: 20 });
    expect(await call(agent, 'post_goal_win', { goal_id: goal, text: 'Maya ran 20 miles' })).toBeGreaterThan(1);
    const pushes = await claim();
    expect(to(pushes, riley)).toMatchObject([{ title: 'Maya shared a win' }]);
    expect(to(pushes, maya)).toEqual([]);
    expect(JSON.stringify(pushes)).not.toContain('20 miles');
  });

  test('a win hidden from someone, or held for a recap, doesn’t notify them', async () => {
    const goal = await call(maya.who, 'set_goal', { description: 'Run 30 miles', target: 30 });
    await db.query("update goal set created_at = now() - interval '1 hour' where id = $1", [goal]);
    await call(maya.who, 'set_goal_sharing', { goal_id: goal, friend_id: sam.id, share: false });
    await call(maya.who, 'set_sharing', { friend_ids: [jordan.id], frequency: 'weekly', shares: ['goals'] });
    await call(maya.who, 'update_goal_progress', { goal_id: goal, progress: 30 });
    await call(agent, 'post_goal_win', { goal_id: goal, text: 'Maya ran 30 miles' });
    const pushes = await claim();
    expect(to(pushes, riley)).toMatchObject([{ title: 'Maya shared a win' }]);
    expect([...to(pushes, sam), ...to(pushes, jordan)]).toEqual([]);
    await finish(pushes);
    await call(agent, 'post_recaps', { now: new Date(Date.now() + 8 * 86400e3).toISOString() });
    const recap = await claim();
    expect(to(recap, jordan)).toMatchObject([{ title: 'Maya shared a win' }]);
    expect(to(recap, sam)).toEqual([]);
  });

  test('someone you blocked never sets one off', async () => {
    await call(sam.who, 'block_person', { friend_id: maya.id });
    await call(maya.who, 'send_message', { group_id: group, text: 'hey' });
    const pushes = await claim();
    expect(to(pushes, sam)).toEqual([]);
    expect(to(pushes, jordan)).toHaveLength(1);
  });

  test('a friend request, unless it was already answered', async () => {
    const nina = await signUp('nina');
    const omar = await signUp('omar');
    await allowPush(nina);
    await call(nina.who, 'set_notifications', settings);
    await call(omar.who, 'send_friend_request', { to_id: nina.id });
    const pushes = await claim();
    expect(to(pushes, nina)).toMatchObject([{ title: 'omar wants to be friends', url: '/friends' }]);
    await call(nina.who, 'accept_friend_request', { from_id: omar.id });
    expect(await claim()).toEqual([]);
  });

  test('something being sent isn’t claimed twice, but is retried if nothing is heard back', async () => {
    await call(maya.who, 'send_message', { group_id: group, text: 'hi' });
    await db.query('update app.push set send_after = now()');
    expect(await call(agent, 'claim_pushes')).toHaveLength(3);
    expect(await call(agent, 'claim_pushes')).toEqual([]);
    await db.query("update app.push set leased_until = now() - interval '1 second'");
    expect(await call(agent, 'claim_pushes')).toHaveLength(3);
  });

  test('devices: only real push services, one owner at a time, forgotten when gone', async () => {
    const device = { p256dh: key, auth: 'b'.repeat(22) };
    for (const endpoint of ['http://web.push.apple.com/x', 'https://evil.com/x', 'https://evil.com/.push.apple.com/', 'https://a@evil.com#.push.apple.com/', 'https://fcm.googleapis.com:99/x', 'https://fcm.googleapis.com.evil.com/']) {
      await expect(call(sam.who, 'save_push_device', { endpoint, ...device }), endpoint).rejects.toThrow(/supported/);
    }
    const mayas = `https://web.push.apple.com/${maya.id}`;
    await call(sam.who, 'remove_push_device', { endpoint: mayas });
    expect(await all('select 1 from app.push_device where endpoint = $1', [mayas]), 'not Sam’s to remove').toHaveLength(1);
    await call(sam.who, 'save_push_device', { endpoint: mayas, ...device });
    expect(await all('select friend_id from app.push_device where endpoint = $1', [mayas])).toEqual([{ friend_id: sam.id }]);
    await call(agent, 'finish_pushes', { sent: [], gone: [mayas] });
    expect(await all('select 1 from app.push_device where endpoint = $1', [mayas])).toEqual([]);
  });

  test('settings start on, with quiet nights, and people can’t read the queue', async () => {
    const nina = await signUp('nina');
    expect(await call(nina.who, 'notifications')).toEqual({ messages: true, plans: true, wins: true, requests: true, quiet: true, quiet_from: 22, quiet_to: 8, muted: [] });
    for (const t of ['push', 'push_device', 'push_settings', 'push_chat']) {
      await expect(as(sam.who, `select * from app.${t}`), t).rejects.toThrow(/permission denied/);
    }
  });

  test('the first signing key is kept', async () => {
    expect(await call(agent, 'keep_vapid_key', { value: 'a' })).toBe('a');
    expect(await call(agent, 'keep_vapid_key', { value: 'b' })).toBe('a');
    await db.query("delete from secret where key = 'vapid_key'");
  });
});

describe('nudges to get in touch', () => {
  const nudges = (p: Person) => as(p.who, 'select kind, friend_id, group_id, label, day::text as day, key from my_nudges()');
  const kinds = async (p: Person) => (await nudges(p)).map(n => n.kind);
  const find = () => call(agent, 'find_nudges');
  /** Moves everything that happened between people `days` into the past. */
  const age = async (days: number) => {
    for (const t of ['feed_item', 'friendship', 'checkin']) await db.query(`update public.${t} set created_at = created_at - make_interval(days => $1)`, [days]);
    await db.query('update public.friend_settings set check_since = check_since - make_interval(days => $1)', [days]);
  };
  const checkOn = (p: Person, trusted: number[], nudge_preview: boolean) =>
    call(p.who, 'set_friend_settings', { roast_ok: false, check_on_me: true, trusted_friend_ids: trusted, nudge_preview });
  let nina: Person, omar: Person;
  beforeEach(async () => {
    await db.exec("update public.friend_settings set check_on_me = false; delete from public.goal_log");
    nina = await signUp('nina');
    omar = await signUp('omar');
    await befriend(nina, omar);
  });

  test('one friend a week you haven’t talked to, until you do', async () => {
    const pat = await signUp('pat');
    await befriend(nina, pat);
    await find();
    expect(await nudges(nina)).toEqual([]);
    await age(30);
    await db.query('update public.friendship set created_at = created_at - interval \'1 day\' where to_id = $1 or from_id = $1', [pat.id]);
    await find();
    await find();
    expect(await nudges(nina)).toMatchObject([{ kind: 'quiet', friend_id: pat.id }]);
    expect(await nudges(omar)).toMatchObject([{ kind: 'quiet', friend_id: nina.id }]);
    await call(nina.who, 'send_message', { group_id: await dm(nina.id, pat.id), text: 'hey' });
    expect(await nudges(nina)).toEqual([]);
    await find();
    expect(await nudges(nina)).toEqual([]); // Omar waits for next week
    await db.exec("update app.quiet_pick set picked_at = picked_at - interval '8 days'");
    await find();
    expect(await nudges(nina)).toMatchObject([{ kind: 'quiet', friend_id: omar.id }]);
    await call(nina.who, 'hide_nudge', { key: (await nudges(nina))[0].key });
    expect(await nudges(nina)).toEqual([]);
    await expect(call(nina.who, 'find_nudges')).rejects.toThrow(/permission denied/);
  });

  test('it can be turned off, and a group counts only if you both wrote', async () => {
    const both = await call(nina.who, 'create_group', { name: 'Both', friend_ids: [omar.id] });
    await age(30);
    await call(nina.who, 'send_message', { group_id: both, text: 'anyone?' });
    await find();
    expect(await kinds(nina)).toEqual(['quiet']);
    await call(nina.who, 'set_nudges', { quiet: false, friendversaries: true });
    expect(await nudges(nina)).toEqual([]);
    await call(nina.who, 'set_nudges', { quiet: true, friendversaries: true });
    await call(omar.who, 'send_message', { group_id: both, text: 'me!' });
    expect(await nudges(nina)).toEqual([]);
  });

  test('friendversaries and plans from a year ago, for three days', async () => {
    const chat = await dm(nina.id, omar.id);
    const plan = await call(agent, 'propose_plan', { group_id: chat, title: 'Dinner', options: [{ label: 'Tacos · Sat' }] });
    const [o] = await all('select id from plan_option where plan_id = $1', [plan]);
    await call(agent, 'confirm_plan', { plan_id: plan, option_id: o.id });
    const ago = async (days: number) => {
      await db.query("update public.friendship set created_at = now() - interval '1 year' - make_interval(days => $1) where $2 in (from_id, to_id)", [days, nina.id]);
      await db.query("update public.plan_option set starts_at = now() - interval '1 year' - make_interval(days => $1) where id = $2", [days, o.id]);
    };
    await ago(0);
    expect(await nudges(nina)).toMatchObject([{ kind: 'friendversary', friend_id: omar.id }, { kind: 'memory', group_id: chat, label: 'Tacos · Sat' }]);
    await ago(2);
    expect(await kinds(nina)).toEqual(['friendversary', 'memory']);
    await call(omar.who, 'set_nudges', { quiet: true, friendversaries: false });
    expect(await nudges(omar)).toEqual([]);
    await ago(4);
    expect(await nudges(nina)).toEqual([]);
    await ago(-2);
    expect(await nudges(nina)).toEqual([]);
  });

  test('check on me asks first, then tells only the friends picked', async () => {
    await call(nina.who, 'set_nudges', { quiet: false, friendversaries: false });
    await call(omar.who, 'set_nudges', { quiet: false, friendversaries: false });
    await checkOn(nina, [omar.id], true);
    await find();
    expect(await nudges(nina)).toEqual([]); // a week from when it was turned on
    await age(8);
    await find();
    await find();
    expect(await nudges(nina)).toMatchObject([{ kind: 'check_me', label: 'omar' }]);
    expect(await nudges(omar)).toEqual([]);
    await call(nina.who, 'answer_check', { yes: true });
    expect(await nudges(nina)).toEqual([]);
    expect(await nudges(omar)).toMatchObject([{ kind: 'check_on', friend_id: nina.id }]);
    await call(nina.who, 'send_message', { group_id: await dm(nina.id, omar.id), text: 'back!' });
    expect(await nudges(omar)).toEqual([]);
  });

  test('check on me: no means nobody hears, and it’s off unless you turn it on', async () => {
    await call(omar.who, 'set_nudges', { quiet: false, friendversaries: false });
    await age(8);
    await find();
    expect(await all('select * from nudge')).toEqual([]);
    await checkOn(nina, [omar.id], true);
    await age(8);
    await find();
    await call(nina.who, 'answer_check', { yes: false });
    expect(await nudges(omar)).toEqual([]);
    await find();
    expect(await all("select * from nudge where status <> 'vetoed'")).toEqual([]);
  });

  test('check on me notifies whoever has to act', async () => {
    for (const p of [nina, omar]) {
      await call(p.who, 'set_nudges', { quiet: false, friendversaries: false });
      await all('insert into app.push_settings (friend_id, quiet) values ($1, false)', [p.id]);
      await all("insert into app.push_device (friend_id, endpoint, p256dh, auth) values ($1, $2, 'k', 'a')", [p.id, `https://web.push.apple.com/${p.id}`]);
    }
    const claim = async () => {
      const out = (await call(agent, 'claim_pushes')) as { ids: number[]; title: string; url: string; tag: string }[];
      await call(agent, 'finish_pushes', { sent: out.flatMap(p => p.ids), gone: [] });
      return out.map(({ title, url, tag }) => ({ title, url, tag }));
    };
    await claim();
    await checkOn(nina, [omar.id], true);
    await age(8);
    await find();
    expect(await claim()).toEqual([{ title: 'Want a friend to check in?', url: '/', tag: 'check_me' }]);
    await call(nina.who, 'answer_check', { yes: true });
    expect(await claim()).toEqual([{ title: 'nina might like to hear from you', url: '/', tag: 'check_on' }]);
  });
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
    expect(await seen(maya, 'reminder_settings')).toMatchObject([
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

describe('goals saved to the account', () => {
  const goal = (id: string, more = {}) => ({
    id, title: 'Swim', category: 'fitness', period: 'weekly', target: 2, unit: 'times', direction: 'atLeast',
    trackBy: 'manual', shareWithFriends: true, archived: false, createdAt: 1_790_000_000_123, ...more,
  });
  const log = (id: string, goalId: string, more = {}) =>
    ({ id, goalId, amount: 1, date: today(), source: 'manual', createdAt: 1_790_000_100_456, ...more });
  const sync = (p: Person, args = {}) => call(p.who, 'sync_goals', { today: today(), ...args });
  const shared = async (p: Person, title = 'Swim') => (await all('select * from goal where friend_id = $1 and description = $2', [p.id, title]));
  const age = (id: number) => all("update goal set created_at = now() - interval '1 day' where id = $1 returning id", [id]);

  test('a device’s goals and history come back exactly, on any device', async () => {
    const goals = [goal('g1', { place: 'YMCA' }), goal('g2', { title: 'Screen time', direction: 'atMost', shareWithFriends: false, createdAt: 1_790_000_000_999 })];
    const logs = [log('l1', 'g1', { note: 'cold' }), log('l2', 'g2', { amount: 0, date: '2025-02-03', createdAt: 1_790_000_100_999 })];
    const saved = { merged: {}, goals, logs };
    expect(await sync(maya, { first: true, goals, logs })).toEqual(saved);
    expect(await sync(maya, { first: true, goals, logs })).toEqual(saved); // sent twice
    expect(await sync(maya)).toEqual(saved);
    expect((await sync(sam)).goals).toEqual([]);
  });

  test('nobody else can read them, not even the agents', async () => {
    await sync(maya, { first: true, goals: [goal('g1', { shareWithFriends: false })], logs: [log('l1', 'g1')] });
    for (const t of ['my_goal', 'goal_log']) {
      expect(await seen(maya, t), t).toHaveLength(1);
      expect(await seen(sam, t), t).toEqual([]);
      await expect(as(agent, `select * from ${t}`), t).rejects.toThrow(/permission denied/);
    }
    expect(await shared(maya)).toEqual([]);
    await expect(sync({ who: agent, id: 0 })).rejects.toThrow(/permission denied/);
  });

  test('the same goal made on two devices becomes one, with both histories', async () => {
    await sync(maya, { first: true, goals: [goal('g1')], logs: [log('l1', 'g1')] });
    for (let i = 0; i < 2; i++) {
      const out = await sync(maya, { first: true, goals: [goal('gX', { title: 'swim', target: 9 }), goal('gY', { period: 'daily' })], logs: [log('lX', 'gX')] });
      expect(out.merged).toEqual({ gX: 'g1' });
      expect(out.goals.map((g: any) => [g.id, g.target])).toEqual([['g1', 2], ['gY', 2]]);
      expect(out.logs.map((l: any) => [l.id, l.goalId])).toEqual([['l1', 'g1'], ['lX', 'g1']]);
    }
  });

  test('a first sync overwrites nothing, and sample history isn’t doubled', async () => {
    await sync(maya, { first: true, goals: [goal('s')], logs: [log('seed0', 's', { source: 'seed' })] });
    await sync(maya, { goals: [goal('s', { title: 'Swim far' })] });
    const out = await sync(maya, { first: true, goals: [goal('s')], logs: [log('seed0', 's', { source: 'seed', amount: 5 }), log('seed1', 's', { source: 'seed' }), log('mine', 's')] });
    expect(out.goals[0].title).toBe('Swim far');
    expect(out.logs.map((l: any) => [l.id, l.amount])).toEqual([['mine', 1], ['seed0', 1]]);
  });

  test('deleting takes the history and the shared goal; late history for it is dropped', async () => {
    await sync(maya, { goals: [goal('g1')], logs: [log('l1', 'g1')] });
    expect(await shared(maya)).toMatchObject([{ progress: 1 }]);
    await sync(maya, { gone_goals: ['g1'] });
    expect(await sync(maya, { logs: [log('l2', 'g1')] })).toEqual({ merged: {}, goals: [], logs: [] });
    expect(await shared(maya)).toEqual([]);
    expect(await all('select * from goal_log')).toEqual([]);
  });

  test('carrying over keeps the shared goal and who it’s hidden from, also when renamed', async () => {
    const id = await call(maya.who, 'set_goal', { description: 'Swim', target: 2 });
    await call(maya.who, 'set_goal_sharing', { goal_id: id, friend_id: sam.id, share: false });
    await sync(maya, { first: true, goals: [goal('g1')] });
    await sync(maya, { goals: [goal('g1', { title: 'Swim more', target: 3 })] });
    expect(await shared(maya, 'Swim more')).toMatchObject([{ id, target: 3 }]);
    expect(await shared(maya)).toEqual([]);
    expect(await seen(maya, 'hidden_goal')).toEqual([{ goal_id: id, friend_id: sam.id }]);
    await sync(maya, { goals: [goal('g1', { title: 'Swim more', shareWithFriends: false })] });
    expect(await shared(maya, 'Swim more')).toEqual([]);
  });

  test('two devices reach a goal together: one win, and a device with old news doesn’t undo it', async () => {
    await sync(maya, { goals: [goal('g1')] });
    const [{ id }] = await shared(maya);
    await age(id);
    await sync(maya, { logs: [log('phone', 'g1')] });
    expect((await shared(maya))[0]).toMatchObject({ progress: 1, status: 'active', won_at: null });
    await sync(maya, { logs: [log('laptop', 'g1')] });
    expect((await shared(maya))[0].won_at).not.toBeNull();
    await call(agent, 'post_goal_win', { goal_id: id, text: 'Maya swam 🎯' });
    await sync(maya);
    expect((await shared(maya))[0]).toMatchObject({ progress: 2, status: 'done', won_at: null });
  });

  test('a new period starts over, so the goal can be won again', async () => {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    await sync(maya, { today: yesterday, goals: [goal('g1', { period: 'daily', target: 1 })], logs: [log('l1', 'g1', { date: yesterday })] });
    const [{ id, status }] = await shared(maya);
    expect(status).toBe('done');
    await age(id);
    await sync(maya, { logs: [log('l2', 'g1')] });
    expect((await shared(maya))[0]).toMatchObject({ progress: 1, status: 'done' });
    expect((await shared(maya))[0].won_at).not.toBeNull();
  });

  test('periods are the app’s: weeks from Monday, then month and year', async () => {
    const day = new Date(today() + 'T12:00Z');
    const iso = (d: Date) => d.toISOString().slice(0, 10);
    const monday = new Date(day.getTime() - ((day.getUTCDay() + 6) % 7) * 86_400_000);
    const first = { weekly: iso(monday), monthly: today().slice(0, 8) + '01', yearly: today().slice(0, 5) + '01-01' };
    for (const [period, start] of Object.entries(first)) {
      const before = iso(new Date(Date.parse(start + 'T12:00Z') - 86_400_000));
      await sync(maya, { goals: [goal(period, { title: period, period, target: 99 })],
        logs: [log(`${period}1`, period, { date: start }), log(`${period}2`, period, { date: before, amount: 50 })] });
      expect((await shared(maya, period))[0].progress, period).toBe(1);
    }
  });

  test('moving the target isn’t a win', async () => {
    await sync(maya, { goals: [goal('g1')], logs: [log('l1', 'g1')] });
    await age((await shared(maya))[0].id);
    await sync(maya, { goals: [goal('g1', { target: 1 })] });
    expect((await shared(maya))[0]).toMatchObject({ target: 1, status: 'done', won_at: null });
  });

  test('other devices hear about a change, and only a change', async () => {
    const heard = async (args = {}) => {
      await db.exec('truncate realtime.messages');
      await sync(maya, args);
      return (await all("select topic from realtime.messages where payload ->> 'what' = 'goals'")).map(m => m.topic);
    };
    expect(await heard({ goals: [goal('g1')] })).toEqual([`friend:${maya.id}`]);
    expect(await heard()).toEqual([]);
  });

  test('deleting the account deletes them', async () => {
    await sync(maya, { goals: [goal('g1')], logs: [log('l1', 'g1')] });
    await call(maya.who, 'delete_account');
    expect([...(await all('select id from my_goal')), ...(await all('select id from goal_log'))]).toEqual([]);
  });
});

describe('what Claude costs', () => {
  const spent = { purpose: 'plan', model: 'claude-opus-5-5', input_tokens: 9000, output_tokens: 800, cache_read_tokens: 0, cache_write_tokens: 0, searches: 3, cost_usd: 0.082 };

  test('calls add up by day and purpose, and unknown costs are counted apart', async () => {
    await call(agent, 'log_claude_call', spent);
    await call(agent, 'log_claude_call', { ...spent, cost_usd: 0.1 });
    await call(agent, 'log_claude_call', { ...spent, searches: 0, cost_usd: null });
    const [row] = await all('select * from app.claude_costs');
    expect(row).toMatchObject({ purpose: 'plan', calls: 3, unknown_cost: 1, searches: 6, cost_usd: '0.1820' });
    await expect(as(maya.who, 'select * from app.claude_costs')).rejects.toThrow(/permission denied/);
    await expect(call(maya.who, 'log_claude_call', spent)).rejects.toThrow(/permission denied/);
  });

  test('the coordinator can leave a chat a note, and it notifies nobody', async () => {
    const before = await all('select count(*)::int as n from app.push');
    await call(agent, 'post_feed_item', { group_id: group, friend_id: 0, kind: 'note', text: "I've reached my limit" });
    expect((await seen(maya, 'feed_item')).at(-1)).toMatchObject({ kind: 'note', friend_id: 0, created_by: 'agent' });
    expect(await all('select count(*)::int as n from app.push')).toEqual(before);
  });
});

describe('photos in chats', () => {
  const upload = (p: Person, name: string, size = 200_000) =>
    as(p.who, "insert into storage.objects (bucket_id, name, owner_id, metadata) values ('chat-photos', $1, $2, $3)", [name, p.who.uid, { size }]);
  const files = async (who: Who) => (await as(who, "select name from storage.objects where bucket_id = 'chat-photos'")).map(o => o.name);
  const send = async (p: Person, chat: number, text = '') => {
    const photo: string = await call(p.who, 'start_photo', { group_id: chat });
    await upload(p, photo);
    await call(p.who, 'send_photo', { photo, width: 1600, height: 1200, text });
    const [item] = await all('select * from feed_item where photo = $1', [photo]);
    return { photo, item };
  };
  const age = () => all("update storage.objects set created_at = now() - interval '2 hours'");
  const unused = async () => (await call(agent, 'photos_to_delete')) as string[];

  beforeEach(() => all('delete from storage.objects'));

  test('the bucket is private and takes only small JPEGs', async () => {
    const [b] = await all("select * from storage.buckets where id = 'chat-photos'");
    expect(b).toMatchObject({ public: false, file_size_limit: 2097152, allowed_mime_types: ['image/jpeg'] });
  });

  test('only people in the chat can see the file', async () => {
    const nina = await signUp('nina_photo');
    const { photo, item } = await send(maya, group, ' The view! ');
    expect(item).toMatchObject({ group_id: group, friend_id: maya.id, kind: 'message', text: 'The view!', photo_width: 1600, photo_height: 1200 });
    expect(await files(maya.who)).toEqual([photo]);
    expect(await files(sam.who)).toEqual([photo]);
    expect(await files(nina.who)).toEqual([]);
    expect(await files(signedOut)).toEqual([]);
    await call(sam.who, 'leave_group', { group_id: group });
    expect(await files(sam.who)).toEqual([]);
  });

  test('a photo in a 1:1 stays between the two', async () => {
    const { photo } = await send(maya, await dm(maya.id, riley.id));
    expect(await files(riley.who)).toEqual([photo]);
    expect(await files(sam.who)).toEqual([]);
  });

  test('an uploaded file is seen by nobody until it is sent', async () => {
    const photo: string = await call(maya.who, 'start_photo', { group_id: group });
    await upload(maya, photo);
    expect(await files(sam.who)).toEqual([]);
  });

  test('files go only in your own chats, under our names, and are never changed or removed directly', async () => {
    const nina = await signUp('nina_photo2');
    await expect(call(nina.who, 'start_photo', { group_id: group })).rejects.toThrow(/not in this group/);
    const good = `${group}/${'a'.repeat(32)}.jpg`;
    await expect(upload(nina, good)).rejects.toThrow(/row-level security/);
    for (const bad of [`${group}/me.jpg`, `${group}/${'a'.repeat(32)}.html`, `x/${'a'.repeat(32)}.jpg`, `${group}/x/${'a'.repeat(32)}.jpg`]) {
      await expect(upload(maya, bad), bad).rejects.toThrow(/row-level security/);
    }
    await expect(as(maya.who, "insert into storage.objects (bucket_id, name) values ('other', $1)", [good])).rejects.toThrow();
    const { photo } = await send(maya, group);
    await as(maya.who, "update storage.objects set name = 'x'");
    await as(maya.who, 'delete from storage.objects');
    expect(await files(maya.who)).toEqual([photo]);
  });

  test('you can only send a file you uploaded, once', async () => {
    const photo: string = await call(maya.who, 'start_photo', { group_id: group });
    const args = { photo, width: 10, height: 10 };
    await expect(call(maya.who, 'send_photo', args)).rejects.toThrow(/didn’t finish uploading/);
    await upload(maya, photo);
    await expect(call(sam.who, 'send_photo', args)).rejects.toThrow(/didn’t finish uploading/);
    await expect(call(maya.who, 'send_photo', { ...args, width: 0 })).rejects.toThrow(/no size/);
    await call(maya.who, 'send_photo', args);
    await expect(call(maya.who, 'send_photo', args)).rejects.toThrow(/already sent/);
  });

  test('there is a daily limit, and a stop before storage is full', async () => {
    await all(`insert into storage.objects (bucket_id, name, owner_id, metadata) select 'chat-photos', n::text, $1, '{"size": 1000}' from generate_series(1, 50) n`, [maya.who.uid]);
    await expect(call(maya.who, 'start_photo', { group_id: group })).rejects.toThrow(/50 photos/);
    await expect(upload(maya, `${group}/${'b'.repeat(32)}.jpg`)).rejects.toThrow(/row-level security/);
    await call(sam.who, 'start_photo', { group_id: group });
    await all(`update storage.objects set metadata = '{"size": 20000000}'`);
    await expect(call(sam.who, 'start_photo', { group_id: group })).rejects.toThrow(/no room/);
  });

  test('blocking hides their photos', async () => {
    const { photo } = await send(maya, group);
    await call(sam.who, 'block_person', { friend_id: maya.id });
    expect(await files(sam.who)).toEqual([]);
    expect(await files(jordan.who)).toEqual([photo]);
  });

  test('taking a photo back hides it at once, then the file goes', async () => {
    const { photo, item } = await send(maya, group);
    await age();
    expect(await unused()).toEqual([]);
    await expect(call(sam.who, 'delete_photo', { feed_item_id: item.id })).rejects.toThrow(/no such photo/);
    await call(maya.who, 'delete_photo', { feed_item_id: item.id });
    expect(await files(sam.who)).toEqual([]);
    expect(await unused()).toEqual([photo]);
  });

  test('only photos can be taken back', async () => {
    await call(maya.who, 'send_message', { group_id: group, text: 'just words' });
    const [m] = await all("select id from feed_item where text = 'just words'");
    await expect(call(maya.who, 'delete_photo', { feed_item_id: m.id })).rejects.toThrow(/no such photo/);
  });

  test('a report keeps the photo, even if it is taken back', async () => {
    const { photo, item } = await send(maya, group);
    await call(sam.who, 'report_person', { friend_id: maya.id, reason: 'inappropriate', feed_item_id: item.id });
    expect((await all('select photo, message from report order by id desc limit 1'))[0]).toEqual({ photo, message: '' });
    await call(maya.who, 'delete_photo', { feed_item_id: item.id });
    await age();
    expect(await unused()).toEqual([]);
    await call(maya.who, 'delete_account');
    expect(await unused()).toEqual([photo]);
  });

  test('files from a deleted account, or never sent, are cleaned up after an hour', async () => {
    const { photo } = await send(maya, group);
    const never: string = await call(sam.who, 'start_photo', { group_id: group });
    await upload(sam, never);
    await call(maya.who, 'delete_account');
    expect(await unused()).toEqual([]);
    await age();
    expect((await unused()).sort()).toEqual([never, photo].sort());
  });

  test('a photo notifies like a message, minding mutes, and does not say what it is', async () => {
    const device = (p: Person, n: string) => all('insert into app.push_device (friend_id, endpoint, p256dh, auth) values ($1, $2, $2, $2)', [p.id, n]);
    await all('delete from app.push');
    await device(sam, 'photo-sam');
    await device(jordan, 'photo-jordan');
    await all('insert into app.push_settings (friend_id, quiet) values ($1, false), ($2, false) on conflict (friend_id) do update set quiet = false', [sam.id, jordan.id]);
    await call(jordan.who, 'mute_chat', { group_id: group, muted: true });
    await send(maya, group, 'secret caption');
    await all("update app.push set send_after = now() - interval '1 second'");
    const due = await call(agent, 'claim_pushes');
    expect(due).toHaveLength(1);
    expect(due[0].body).toMatch(/^New message from /);
    expect(JSON.stringify(due)).not.toMatch(/secret|photo\b.*jpg/);
  });
});

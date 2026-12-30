-- Photos in chats.
--
-- The files are in a private Storage bucket, `chat-photos`, named
-- <chat id>/<random>.jpg. There are no public or signed links: every download
-- carries the person's own sign-in, and can_see_photo() decides. The apps
-- shrink photos and drop their location before uploading.
--
-- To send one: start_photo() gives the file name, the app uploads the file,
-- and send_photo() posts it. Files nobody can see any more are found by
-- photos_to_delete() and deleted by the agent service, because Supabase only
-- lets its Storage API delete files.

-- ============================ tables ============================

-- '' and 0 when a message has no photo. A photo's `text` is its caption, or ''.
alter table public.feed_item
  add column photo text not null default '',
  add column photo_width int not null default 0,
  add column photo_height int not null default 0;
create unique index feed_item_photo on public.feed_item (photo) where photo <> '';

-- The reported message's photo. The file is kept for as long as the report is.
alter table public.report add column photo text not null default '';
create index report_photo on public.report (photo) where photo <> '';

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('chat-photos', 'chat-photos', false, 2097152, array['image/jpeg'])
  on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

-- ============================ helpers ============================

-- The chat a file name belongs to, or null if it isn't one of our names.
create function app.photo_chat(p_name text) returns bigint language sql immutable set search_path = '' as $$
  select case when p_name ~ '^[1-9][0-9]{0,17}/[0-9a-f]{32}\.jpg$' then split_part(p_name, '/', 1)::bigint end;
$$;

-- Why someone can't add a photo to a chat now, or null if they can.
create function app.photo_problem(p_group_id bigint) returns text language plpgsql stable security definer set search_path = '' as $$
declare v bigint := app.me();
begin
  if v is null or p_group_id is null or not app.is_member(p_group_id, v) then return 'you are not in this group'; end if;
  if (select count(*) from storage.objects where bucket_id = 'chat-photos' and owner_id = (select auth.uid())::text
        and created_at > now() - interval '1 day') >= 50 then
    return 'that’s 50 photos in one day. Try again tomorrow';
  end if;
  -- Supabase's free plan holds 1 GB, and going over can restrict the whole
  -- project, chats included. Raise this on a bigger plan.
  if (select coalesce(sum((metadata ->> 'size')::bigint), 0) from storage.objects where bucket_id = 'chat-photos') > 900000000 then
    return 'there’s no room for more photos right now';
  end if;
  return null;
end $$;

create function app.can_add_photo(p_name text) returns boolean language sql stable security definer set search_path = '' as $$
  select app.photo_chat(p_name) is not null and app.photo_problem(app.photo_chat(p_name)) is null;
$$;

-- The same rules as reading the message it's in.
create function app.can_see_photo(p_name text) returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.feed_item f
    where f.photo = p_name and p_name <> '' and app.is_member(f.group_id, app.me())
      and f.friend_id not in (select app.my_blocks()));
$$;

create policy "add photos to chats you're in" on storage.objects for insert to authenticated
  with check (bucket_id = 'chat-photos' and app.can_add_photo(name));
create policy "see photos in your chats" on storage.objects for select to authenticated
  using (bucket_id = 'chat-photos' and app.can_see_photo(name));

-- ============================ actions ============================

-- The name to upload a photo under.
create function public.start_photo(p_group_id bigint) returns text language plpgsql security definer set search_path = '' as $$
declare problem text;
begin
  perform app.caller();
  problem := app.photo_problem(p_group_id);
  if problem is not null then perform app.fail(problem); end if;
  return p_group_id || '/' || replace(gen_random_uuid()::text, '-', '') || '.jpg';
end $$;

-- Posts an uploaded photo to its chat. Like any message, it sets off the
-- chat's usual notification, which doesn't say what was sent.
create function public.send_photo(p_photo text, p_width int, p_height int, p_text text default '') returns void language plpgsql security definer set search_path = '' as $$
declare
  v bigint := app.caller();
  chat bigint := app.photo_chat(p_photo);
begin
  if chat is null or not app.is_member(chat, v) then perform app.fail('you are not in this group'); end if;
  if not coalesce(p_width between 1 and 10000 and p_height between 1 and 10000, false) then perform app.fail('that photo has no size'); end if;
  if (select count(*) from public.feed_item where friend_id = v and kind = 'message' and created_at > now() - interval '1 minute') >= 30 then
    perform app.fail('you’re sending messages very fast. Wait a moment');
  end if;
  if not exists (select 1 from storage.objects where bucket_id = 'chat-photos' and name = p_photo and owner_id = (select auth.uid())::text) then
    perform app.fail('that photo didn’t finish uploading. Try again');
  end if;
  insert into public.feed_item (group_id, friend_id, kind, text, created_by, photo, photo_width, photo_height)
    values (chat, v, 'message', case when btrim(coalesce(p_text, ''), E' \t\r\n') = '' then '' else app.clean(p_text) end,
            'friend', p_photo, p_width, p_height);
exception when unique_violation then
  perform app.fail('you already sent that photo');
end $$;

-- Takes back a photo you sent, with its caption and reactions.
create function public.delete_photo(p_feed_item_id bigint) returns void language plpgsql security definer set search_path = '' as $$
begin
  delete from public.feed_item where id = p_feed_item_id and friend_id = app.caller() and created_by = 'friend' and photo <> '';
  if not found then perform app.fail('no such photo'); end if;
end $$;

-- As before, plus the message's photo.
create or replace function public.report_person(p_friend_id bigint, p_reason text, p_note text default '', p_feed_item_id bigint default 0) returns void language plpgsql security definer set search_path = '' as $$
declare
  v bigint := app.caller();
  said text := '';
  pic text := '';
begin
  perform app.need_friend(p_friend_id);
  if p_friend_id = v then perform app.fail('you cannot report yourself'); end if;
  if p_reason is null or p_reason not in ('harassment', 'spam', 'inappropriate', 'impersonation', 'safety', 'other') then perform app.fail('pick a reason'); end if;
  if char_length(coalesce(p_note, '')) > 1000 then perform app.fail('that note is over 1000 characters'); end if;
  if (select count(*) from public.report where reporter_id = v and created_at > now() - interval '1 day') >= 20 then
    perform app.fail('that’s a lot of reports for one day. Try again tomorrow');
  end if;
  if coalesce(p_feed_item_id, 0) <> 0 then
    select f.text, f.photo into said, pic from public.feed_item f
      where f.id = p_feed_item_id and f.friend_id = p_friend_id and f.kind = 'message' and app.is_member(f.group_id, v);
    if said is null then perform app.fail('no such message'); end if;
  end if;
  insert into public.report (reporter_id, about_id, reason, note, message, photo)
    values (v, p_friend_id, p_reason, btrim(coalesce(p_note, '')), said, pic);
end $$;

-- ============================ agent service only ============================

-- Files in no message and no report: taken back, from a deleted chat or
-- account, or uploaded but never sent (hence the hour's wait).
create function public.photos_to_delete() returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(name), '[]') from (
    select o.name from storage.objects o
    where o.bucket_id = 'chat-photos' and o.created_at < now() - interval '1 hour'
      and not exists (select 1 from public.feed_item f where f.photo = o.name and f.photo <> '')
      and not exists (select 1 from public.report r where r.photo = o.name and r.photo <> '')
    limit 500) gone;
$$;

-- ============================ permissions ============================

revoke all on function
  app.photo_chat(text), app.photo_problem(bigint), app.can_add_photo(text), app.can_see_photo(text),
  public.start_photo(bigint), public.send_photo(text, int, int, text), public.delete_photo(bigint), public.photos_to_delete()
from public, anon, authenticated;
grant execute on function app.can_add_photo(text), app.can_see_photo(text) to authenticated; -- used by the policies
grant execute on function public.start_photo(bigint), public.send_photo(text, int, int, text), public.delete_photo(bigint) to authenticated;
grant execute on function public.photos_to_delete() to service_role;

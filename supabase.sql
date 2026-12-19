-- ============================================================
-- MAFIA — By Khaled | إصلاح قاعدة البيانات (Supabase)
-- الصق هذا الملف كاملاً في: Supabase Dashboard > SQL Editor
-- ثم اضغط Run مرة واحدة.
-- ============================================================

-- 0) إزالة الدوال القديمة
drop function if exists public.mafia_create_room(text, text);
drop function if exists public.mafia_join_room(text, text, text);
drop function if exists public.mafia_room_state(text, text);
drop function if exists public.mafia_start_game(text, text, jsonb);
drop function if exists public.mafia_reveal_role(text, text);
drop function if exists public.mafia_hide_role(text, text);
drop function if exists public.mafia_set_phase(text, text, text);
drop function if exists public.mafia_eliminate_player(text, text, uuid);
drop function if exists public.mafia_code();
drop function if exists public.mafia_hash(text);

-- 1) إعادة إنشاء الجداول بشكل نظيف
-- ملاحظة: هذا يحذف أي غرف قديمة (الإنشاء كان يفشل فلا توجد غرف مهمة).
drop table if exists public.mafia_roles cascade;
drop table if exists public.mafia_players cascade;
drop table if exists public.mafia_rooms cascade;

create table public.mafia_rooms (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  status text not null default 'lobby'
    check (status in ('lobby', 'roles', 'night', 'day', 'ended')),
  host_token_hash text not null,
  created_at timestamptz not null default now()
);

create table public.mafia_players (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.mafia_rooms(id) on delete cascade,
  name text not null,
  token_hash text not null,
  is_host boolean not null default false,
  alive boolean not null default true,
  revealed boolean not null default false,
  joined_at timestamptz not null default now(),
  unique (room_id, name)
);

create table public.mafia_roles (
  player_id uuid primary key references public.mafia_players(id) on delete cascade,
  room_id uuid not null references public.mafia_rooms(id) on delete cascade,
  role jsonb not null
);

create index mafia_players_room_idx on public.mafia_players(room_id);
create index mafia_roles_room_idx on public.mafia_roles(room_id);

-- 2) حماية الجداول: لا وصول مباشر من المتصفح، فقط عبر الدوال
alter table public.mafia_rooms enable row level security;
alter table public.mafia_players enable row level security;
alter table public.mafia_roles enable row level security;

revoke all on public.mafia_rooms, public.mafia_players, public.mafia_roles
  from public, anon, authenticated;

grant usage on schema public to anon, authenticated;

-- 3) دوال مساعدة (تستخدم دوال PostgreSQL المدمجة، بدون أي إضافات)

-- بصمة آمنة للرمز السري (SHA-256)
create or replace function public.mafia_hash(p_token text)
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(sha256(convert_to(coalesce(p_token, ''), 'UTF8')), 'hex');
$$;

-- توليد كود غرفة من 6 أحرف/أرقام
create or replace function public.mafia_code()
returns text
language sql
volatile
set search_path = ''
as $$
  select upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
$$;

-- 4) دالة إنشاء الغرفة
create or replace function public.mafia_create_room(p_name text, p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_name text := trim(coalesce(p_name, ''));
  v_code text;
  v_hash text;
  r public.mafia_rooms;
  p public.mafia_players;
begin
  if length(v_name) < 1 or length(v_name) > 20 then
    raise exception 'اسم المضيف غير صالح';
  end if;

  if p_token is null or length(p_token) < 8 then
    raise exception 'جلسة غير صالحة';
  end if;

  v_hash := public.mafia_hash(p_token);

  loop
    v_code := public.mafia_code();
    exit when not exists (select 1 from public.mafia_rooms where code = v_code);
  end loop;

  insert into public.mafia_rooms (code, host_token_hash)
  values (v_code, v_hash)
  returning * into r;

  insert into public.mafia_players (room_id, name, token_hash, is_host)
  values (r.id, v_name, v_hash, true)
  returning * into p;

  return jsonb_build_object('code', r.code, 'player_id', p.id);
end;
$$;

-- 5) دالة الانضمام للغرفة
create or replace function public.mafia_join_room(p_code text, p_name text, p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_name text := trim(coalesce(p_name, ''));
  v_hash text;
  r public.mafia_rooms;
  p public.mafia_players;
begin
  select * into r from public.mafia_rooms
  where code = upper(trim(coalesce(p_code, '')));

  if not found then
    raise exception 'كود الغرفة غير صحيح';
  end if;

  if r.status <> 'lobby' then
    raise exception 'اللعبة بدأت بالفعل';
  end if;

  if length(v_name) < 1 or length(v_name) > 20 then
    raise exception 'الاسم غير صالح';
  end if;

  if p_token is null or length(p_token) < 8 then
    raise exception 'جلسة غير صالحة';
  end if;

  if (select count(*) from public.mafia_players where room_id = r.id and not is_host) >= 30 then
    raise exception 'الغرفة ممتلئة';
  end if;

  v_hash := public.mafia_hash(p_token);

  insert into public.mafia_players (room_id, name, token_hash)
  values (r.id, v_name, v_hash)
  returning * into p;

  return jsonb_build_object('player_id', p.id);
exception
  when unique_violation then
    raise exception 'هذا الاسم مستخدم في الغرفة';
end;
$$;

-- 6) دالة جلب حالة الغرفة
create or replace function public.mafia_room_state(p_code text, p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r public.mafia_rooms;
  me public.mafia_players;
  result jsonb;
  is_host_user boolean;
begin
  select * into r from public.mafia_rooms
  where code = upper(trim(coalesce(p_code, '')));

  if not found then
    raise exception 'الغرفة غير موجودة';
  end if;

  select * into me from public.mafia_players
  where room_id = r.id and token_hash = public.mafia_hash(p_token);

  if not found then
    raise exception 'جلسة اللاعب غير صالحة';
  end if;

  is_host_user := me.is_host;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', p.id,
    'name', p.name,
    'is_host', p.is_host,
    'alive', p.alive,
    'revealed', p.revealed,
    'role', case
      when p.is_host then null
      when is_host_user or not p.alive or (p.id = me.id and p.revealed)
        then coalesce(ro.role, 'null'::jsonb)
      else null
    end
  ) order by p.joined_at, p.id), '[]'::jsonb)
  into result
  from public.mafia_players p
  left join public.mafia_roles ro on ro.player_id = p.id
  where p.room_id = r.id;

  return jsonb_build_object(
    'code', r.code,
    'status', r.status,
    'players', result,
    'is_host', is_host_user,
    'my_player_id', me.id
  );
end;
$$;

-- 7) دالة بدء اللعبة وتوزيع الأدوار
create or replace function public.mafia_start_game(p_code text, p_token text, p_roles jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r public.mafia_rooms;
  n integer;
  pool jsonb[] := array[]::jsonb[];
  role_item jsonb;
  v_count integer;
  idx integer;
  j integer;
  tmp jsonb;
  p record;
begin
  select * into r from public.mafia_rooms
  where code = upper(trim(coalesce(p_code, '')))
  for update;

  if not found then
    raise exception 'الغرفة غير موجودة';
  end if;

  if not exists (
    select 1 from public.mafia_players
    where room_id = r.id and is_host and token_hash = public.mafia_hash(p_token)
  ) then
    raise exception 'فقط المضيف يستطيع بدء اللعبة';
  end if;

  if r.status <> 'lobby' then
    raise exception 'اللعبة بدأت';
  end if;

  if p_roles is null or jsonb_typeof(p_roles) <> 'array' then
    raise exception 'إعدادات الأدوار غير صالحة';
  end if;

  select count(*) into n from public.mafia_players where room_id = r.id and not is_host;

  if n < 1 then
    raise exception 'لا يوجد لاعبون في الغرفة';
  end if;

  for role_item in select value from jsonb_array_elements(p_roles) loop
    v_count := coalesce((role_item ->> 'count')::int, 0);

    if v_count < 0 or v_count > 30 then
      raise exception 'عدد الأدوار غير صالح';
    end if;

    for idx in 1..v_count loop
      pool := array_append(pool, role_item);
    end loop;
  end loop;

  if cardinality(pool) <> n then
    raise exception 'مجموع البطاقات يجب أن يساوي عدد اللاعبين';
  end if;

  delete from public.mafia_roles where room_id = r.id;

  -- خلط عشوائي (Fisher-Yates)
  for idx in 1..(n - 1) loop
    j := idx + floor(random() * (n - idx + 1))::int;
    tmp := pool[idx];
    pool[idx] := pool[j];
    pool[j] := tmp;
  end loop;

  idx := 1;
  for p in
    select * from public.mafia_players
    where room_id = r.id and not is_host
    order by joined_at, id
  loop
    insert into public.mafia_roles (player_id, room_id, role)
    values (p.id, r.id, pool[idx]);

    update public.mafia_players
    set alive = true, revealed = false
    where id = p.id;

    idx := idx + 1;
  end loop;

  update public.mafia_rooms set status = 'roles' where id = r.id;

  return jsonb_build_object('ok', true);
end;
$$;

-- 8) كشف البطاقة وإخفاؤها
create or replace function public.mafia_reveal_role(p_code text, p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r public.mafia_rooms;
  p public.mafia_players;
begin
  select * into r from public.mafia_rooms
  where code = upper(trim(coalesce(p_code, '')));

  if not found then
    raise exception 'الغرفة غير موجودة';
  end if;

  select * into p from public.mafia_players
  where room_id = r.id and token_hash = public.mafia_hash(p_token);

  if not found then
    raise exception 'جلسة غير صالحة';
  end if;

  update public.mafia_players set revealed = true where id = p.id;

  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.mafia_hide_role(p_code text, p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r public.mafia_rooms;
  p public.mafia_players;
begin
  select * into r from public.mafia_rooms
  where code = upper(trim(coalesce(p_code, '')));

  if not found then
    raise exception 'الغرفة غير موجودة';
  end if;

  select * into p from public.mafia_players
  where room_id = r.id and token_hash = public.mafia_hash(p_token);

  if not found then
    raise exception 'جلسة غير صالحة';
  end if;

  update public.mafia_players set revealed = false where id = p.id;

  return jsonb_build_object('ok', true);
end;
$$;

-- 9) تغيير مرحلة اللعبة (المضيف فقط)
create or replace function public.mafia_set_phase(p_code text, p_token text, p_phase text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r public.mafia_rooms;
begin
  select * into r from public.mafia_rooms
  where code = upper(trim(coalesce(p_code, '')));

  if not found then
    raise exception 'الغرفة غير موجودة';
  end if;

  if not exists (
    select 1 from public.mafia_players
    where room_id = r.id and is_host and token_hash = public.mafia_hash(p_token)
  ) then
    raise exception 'صلاحية المضيف مطلوبة';
  end if;

  if p_phase is null or p_phase not in ('night', 'day', 'ended') then
    raise exception 'مرحلة غير صالحة';
  end if;

  update public.mafia_rooms set status = p_phase where id = r.id;

  return jsonb_build_object('ok', true);
end;
$$;

-- 10) إخراج لاعب (المضيف فقط)
create or replace function public.mafia_eliminate_player(p_code text, p_token text, p_player_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r public.mafia_rooms;
begin
  select * into r from public.mafia_rooms
  where code = upper(trim(coalesce(p_code, '')));

  if not found then
    raise exception 'الغرفة غير موجودة';
  end if;

  if not exists (
    select 1 from public.mafia_players
    where room_id = r.id and is_host and token_hash = public.mafia_hash(p_token)
  ) then
    raise exception 'صلاحية المضيف مطلوبة';
  end if;

  update public.mafia_players
  set alive = false, revealed = true
  where id = p_player_id and room_id = r.id and not is_host;

  if not found then
    raise exception 'اللاعب غير موجود';
  end if;

  return jsonb_build_object('ok', true);
end;
$$;

-- 10.5) مغادرة الغرفة (المضيف يغادر = تنغلق الغرفة)
create or replace function public.mafia_leave_room(p_code text, p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r public.mafia_rooms;
  p public.mafia_players;
begin
  select * into r from public.mafia_rooms
  where code = upper(trim(coalesce(p_code, '')));

  if not found then
    return jsonb_build_object('ok', true);
  end if;

  select * into p from public.mafia_players
  where room_id = r.id and token_hash = public.mafia_hash(p_token);

  if not found then
    return jsonb_build_object('ok', true);
  end if;

  if p.is_host then
    delete from public.mafia_rooms where id = r.id;
  else
    delete from public.mafia_players where id = p.id;
  end if;

  return jsonb_build_object('ok', true);
end;
$$;

-- 10.6) إعادة بدء اللعبة (المضيف فقط)
create or replace function public.mafia_reset_game(p_code text, p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r public.mafia_rooms;
begin
  select * into r from public.mafia_rooms
  where code = upper(trim(coalesce(p_code, '')));

  if not found then
    raise exception 'الغرفة غير موجودة';
  end if;

  if not exists (
    select 1 from public.mafia_players
    where room_id = r.id
      and is_host
      and token_hash = public.mafia_hash(p_token)
  ) then
    raise exception 'فقط المضيف يستطيع إعادة بدء اللعبة';
  end if;

  update public.mafia_rooms set status = 'lobby' where id = r.id;
  delete from public.mafia_roles where room_id = r.id;
  update public.mafia_players set alive = true, revealed = false where room_id = r.id;

  return jsonb_build_object('ok', true);
end;
$$;

-- 11) الصلاحيات: المتصفح ينفذ الدوال العامة فقط
revoke all on function public.mafia_hash(text) from public, anon, authenticated;
revoke all on function public.mafia_code() from public, anon, authenticated;

revoke all on function
  public.mafia_create_room(text, text),
  public.mafia_join_room(text, text, text),
  public.mafia_room_state(text, text),
  public.mafia_start_game(text, text, jsonb),
  public.mafia_reveal_role(text, text),
  public.mafia_hide_role(text, text),
  public.mafia_set_phase(text, text, text),
  public.mafia_eliminate_player(text, text, uuid),
  public.mafia_leave_room(text, text),
  public.mafia_reset_game(text, text)
from public;

grant execute on function
  public.mafia_create_room(text, text),
  public.mafia_join_room(text, text, text),
  public.mafia_room_state(text, text),
  public.mafia_start_game(text, text, jsonb),
  public.mafia_reveal_role(text, text),
  public.mafia_hide_role(text, text),
  public.mafia_set_phase(text, text, text),
  public.mafia_eliminate_player(text, text, uuid),
  public.mafia_leave_room(text, text),
  public.mafia_reset_game(text, text)
to anon, authenticated;

-- إجبار Supabase على تحديث تعريف الدوال
notify pgrst, 'reload schema';

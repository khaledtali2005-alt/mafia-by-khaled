-- MAFIA — By Khaled | Supabase setup
-- Run the entire file in Supabase Dashboard > SQL Editor.
create extension if not exists pgcrypto;

create table if not exists public.mafia_rooms (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  status text not null default 'lobby' check (status in ('lobby','roles','night','day','ended')),
  host_token_hash text not null,
  created_at timestamptz not null default now()
);
create table if not exists public.mafia_players (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.mafia_rooms(id) on delete cascade,
  name text not null,
  token_hash text not null,
  is_host boolean not null default false,
  alive boolean not null default true,
  revealed boolean not null default false,
  joined_at timestamptz not null default now(),
  unique(room_id, name)
);
create table if not exists public.mafia_roles (
  player_id uuid primary key references public.mafia_players(id) on delete cascade,
  room_id uuid not null references public.mafia_rooms(id) on delete cascade,
  role jsonb not null
);
create index if not exists mafia_players_room_idx on public.mafia_players(room_id);
create index if not exists mafia_roles_room_idx on public.mafia_roles(room_id);

-- All game data is accessed through these SECURITY DEFINER functions.
alter table public.mafia_rooms enable row level security;
alter table public.mafia_players enable row level security;
alter table public.mafia_roles enable row level security;
revoke all on public.mafia_rooms, public.mafia_players, public.mafia_roles from anon, authenticated;

create or replace function public.mafia_code() returns text language plpgsql as $$
declare v text;
begin
  loop
    v := upper(substr(encode(gen_random_bytes(5),'hex'),1,6));
    exit when not exists(select 1 from public.mafia_rooms where code=v);
  end loop;
  return v;
end; $$;

create or replace function public.mafia_create_room(p_name text,p_token text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare r public.mafia_rooms; p public.mafia_players;
begin
  if length(trim(coalesce(p_name,'')))<1 or length(p_name)>20 then raise exception 'اسم المضيف غير صالح'; end if;
  insert into mafia_rooms(code,host_token_hash) values(mafia_code(),encode(digest(p_token,'sha256'),'hex')) returning * into r;
  insert into mafia_players(room_id,name,token_hash,is_host) values(r.id,trim(p_name),encode(digest(p_token,'sha256'),'hex'),true) returning * into p;
  return jsonb_build_object('code',r.code,'player_id',p.id);
end; $$;

create or replace function public.mafia_join_room(p_code text,p_name text,p_token text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare r public.mafia_rooms; p public.mafia_players;
begin
  select * into r from mafia_rooms where code=upper(trim(p_code));
  if not found then raise exception 'كود الغرفة غير صحيح'; end if;
  if r.status<>'lobby' then raise exception 'اللعبة بدأت بالفعل'; end if;
  if length(trim(coalesce(p_name,'')))<1 or length(p_name)>20 then raise exception 'الاسم غير صالح'; end if;
  if (select count(*) from mafia_players where room_id=r.id)>=30 then raise exception 'الغرفة ممتلئة'; end if;
  insert into mafia_players(room_id,name,token_hash) values(r.id,trim(p_name),encode(digest(p_token,'sha256'),'hex')) returning * into p;
  return jsonb_build_object('player_id',p.id);
exception when unique_violation then raise exception 'هذا الاسم مستخدم في الغرفة';
end; $$;

create or replace function public.mafia_room_state(p_code text,p_token text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare r public.mafia_rooms; me public.mafia_players; result jsonb; is_host_user boolean;
begin
  select * into r from mafia_rooms where code=upper(trim(p_code));
  if not found then raise exception 'الغرفة غير موجودة'; end if;
  select * into me from mafia_players where room_id=r.id and token_hash=encode(digest(p_token,'sha256'),'hex');
  if not found then raise exception 'جلسة اللاعب غير صالحة'; end if;
  is_host_user := me.is_host;
  select coalesce(jsonb_agg(jsonb_build_object(
    'id',p.id,'name',p.name,'is_host',p.is_host,'alive',p.alive,
    'revealed',p.revealed,
    -- has_role يخبر الواجهة أن للاعب بطاقة تنتظر الكشف، دون إرسال الدور نفسه
    'has_role', ro.role is not null,
    'role',case when is_host_user or (not p.alive) or (p.id=me.id and p.revealed) then coalesce(ro.role,'null'::jsonb) else null end
  ) order by p.joined_at),'[]'::jsonb) into result
  from mafia_players p left join mafia_roles ro on ro.player_id=p.id where p.room_id=r.id;
  return jsonb_build_object('code',r.code,'status',r.status,'players',result,'is_host',is_host_user,'my_player_id',me.id);
end; $$;

create or replace function public.mafia_start_game(p_code text,p_token text,p_roles jsonb)
returns jsonb language plpgsql security definer set search_path=public as $$
declare r public.mafia_rooms; h public.mafia_players; p record; role_item jsonb; pool jsonb[]; idx integer; n integer;
begin
  select * into r from mafia_rooms where code=upper(trim(p_code)) for update;
  select * into h from mafia_players where room_id=r.id and is_host and token_hash=encode(digest(p_token,'sha256'),'hex');
  if not found then raise exception 'فقط المضيف يستطيع بدء اللعبة'; end if;
  if r.status<>'lobby' then raise exception 'اللعبة بدأت'; end if;
  if jsonb_typeof(p_roles)<>'array' then raise exception 'إعدادات الأدوار غير صالحة'; end if;
  select count(*) into n from mafia_players where room_id=r.id;
  pool := array[]::jsonb[];
  for role_item in select value from jsonb_array_elements(p_roles) loop
    if coalesce((role_item->>'count')::int,0)<0 or coalesce((role_item->>'count')::int,0)>30 then raise exception 'عدد الأدوار غير صالح'; end if;
    for idx in 1..coalesce((role_item->>'count')::int,0) loop pool := array_append(pool,role_item); end loop;
  end loop;
  if cardinality(pool)<>n then raise exception 'مجموع البطاقات يجب أن يساوي عدد اللاعبين'; end if;
  delete from mafia_roles where room_id=r.id;
  -- Fisher-Yates shuffle
  for idx in reverse cardinality(pool)..2 loop
    declare j integer; tmp jsonb;
    begin j:=1+floor(random()*idx)::int; tmp:=pool[idx];pool[idx]:=pool[j];pool[j]:=tmp; end;
  end loop;
  idx:=1;
  for p in select * from mafia_players where room_id=r.id order by joined_at loop
    insert into mafia_roles(player_id,room_id,role) values(p.id,r.id,pool[idx]);
    update mafia_players set alive=true,revealed=false where id=p.id;
    idx:=idx+1;
  end loop;
  update mafia_rooms set status='roles' where id=r.id;
  return jsonb_build_object('ok',true);
end; $$;

create or replace function public.mafia_reveal_role(p_code text,p_token text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare r public.mafia_rooms; p public.mafia_players;
begin
 select * into r from mafia_rooms where code=upper(trim(p_code));
 select * into p from mafia_players where room_id=r.id and token_hash=encode(digest(p_token,'sha256'),'hex');
 if not found then raise exception 'جلسة غير صالحة'; end if;
 update mafia_players set revealed=true where id=p.id;
 return jsonb_build_object('ok',true);
end; $$;
create or replace function public.mafia_hide_role(p_code text,p_token text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare r public.mafia_rooms; p public.mafia_players;
begin
 select * into r from mafia_rooms where code=upper(trim(p_code));
 select * into p from mafia_players where room_id=r.id and token_hash=encode(digest(p_token,'sha256'),'hex');
 if not found then raise exception 'جلسة غير صالحة'; end if;
 update mafia_players set revealed=false where id=p.id;
 return jsonb_build_object('ok',true);
end; $$;

create or replace function public.mafia_set_phase(p_code text,p_token text,p_phase text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare r public.mafia_rooms;
begin
 select * into r from mafia_rooms where code=upper(trim(p_code));
 if not exists(select 1 from mafia_players where room_id=r.id and is_host and token_hash=encode(digest(p_token,'sha256'),'hex')) then raise exception 'صلاحية المضيف مطلوبة'; end if;
 if p_phase not in ('night','day','ended') then raise exception 'مرحلة غير صالحة'; end if;
 update mafia_rooms set status=p_phase where id=r.id;
 return jsonb_build_object('ok',true);
end; $$;

create or replace function public.mafia_eliminate_player(p_code text,p_token text,p_player_id uuid)
returns jsonb language plpgsql security definer set search_path=public as $$
declare r public.mafia_rooms;
begin
 select * into r from mafia_rooms where code=upper(trim(p_code));
 if not exists(select 1 from mafia_players where room_id=r.id and is_host and token_hash=encode(digest(p_token,'sha256'),'hex')) then raise exception 'صلاحية المضيف مطلوبة'; end if;
 update mafia_players set alive=false,revealed=true where id=p_player_id and room_id=r.id;
 if not found then raise exception 'اللاعب غير موجود'; end if;
 return jsonb_build_object('ok',true);
end; $$;

create or replace function public.mafia_leave_room(p_code text,p_token text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare r public.mafia_rooms; me public.mafia_players; next_host public.mafia_players; remaining integer;
begin
  select * into r from mafia_rooms where code=upper(trim(p_code)) for update;
  if not found then return jsonb_build_object('ok',true,'room_deleted',false); end if;
  select * into me from mafia_players where room_id=r.id and token_hash=encode(digest(p_token,'sha256'),'hex');
  if not found then return jsonb_build_object('ok',true,'room_deleted',false); end if;
  delete from mafia_players where id=me.id;  -- دوره يُحذف معه تلقائيًا (cascade)
  select count(*) into remaining from mafia_players where room_id=r.id;
  if remaining=0 then
    delete from mafia_rooms where id=r.id;
    return jsonb_build_object('ok',true,'room_deleted',true);
  end if;
  if me.is_host then
    select * into next_host from mafia_players where room_id=r.id order by joined_at, id limit 1;
    update mafia_players set is_host=true where id=next_host.id;
    update mafia_rooms set host_token_hash=next_host.token_hash where id=r.id;
    return jsonb_build_object('ok',true,'room_deleted',false,'new_host_id',next_host.id);
  end if;
  return jsonb_build_object('ok',true,'room_deleted',false);
end; $$;

create or replace function public.mafia_restart_game(p_code text,p_token text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare r public.mafia_rooms;
begin
  select * into r from mafia_rooms where code=upper(trim(p_code)) for update;
  if not found then raise exception 'الغرفة غير موجودة'; end if;
  if not exists(select 1 from mafia_players where room_id=r.id and is_host and token_hash=encode(digest(p_token,'sha256'),'hex')) then raise exception 'صلاحية المضيف مطلوبة'; end if;
  delete from mafia_roles where room_id=r.id;
  update mafia_players set alive=true, revealed=false where room_id=r.id;
  update mafia_rooms set status='lobby' where id=r.id;
  return jsonb_build_object('ok',true);
end; $$;

revoke all on function public.mafia_create_room(text,text),public.mafia_join_room(text,text,text),public.mafia_room_state(text,text),public.mafia_start_game(text,text,jsonb),public.mafia_reveal_role(text,text),public.mafia_hide_role(text,text),public.mafia_set_phase(text,text,text),public.mafia_eliminate_player(text,text,uuid),public.mafia_leave_room(text,text),public.mafia_restart_game(text,text) from public;
grant execute on function public.mafia_create_room(text,text),public.mafia_join_room(text,text,text),public.mafia_room_state(text,text),public.mafia_start_game(text,text,jsonb),public.mafia_reveal_role(text,text),public.mafia_hide_role(text,text),public.mafia_set_phase(text,text,text),public.mafia_eliminate_player(text,text,uuid),public.mafia_leave_room(text,text),public.mafia_restart_game(text,text) to anon, authenticated;

-- ============================================================
-- إصلاح موقع لعبة المافيا — By Khaled
-- شغّل هذا الملف مرة واحدة في:
--   Supabase Dashboard > SQL Editor > New query > الصق كل الملف > Run
-- آمن على قاعدة موجودة: لا يحذف أي غرف أو لاعبين، فقط يحدّث
-- دالة حالة الغرفة ويضيف دالّتي المغادرة وإعادة البدء.
-- تشغيله أكثر من مرة لا يضر.
-- ============================================================

-- 1) حالة الغرفة: إضافة has_role حتى تظهر بطاقة الكشف للاعب
--    قبل أن يصله دوره (الدور نفسه يبقى سريًا حتى يكبس البطاقة)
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

-- 2) مغادرة الغرفة: حذف اللاعب فعليًا، ونقل المضيفية لأقدم
--    لاعب باقٍ إذا غادر المضيف، وحذف الغرفة إذا فرغت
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

-- 3) إعادة بدء اللعبة (للمضيف فقط): رجوع لشاشة الانتظار
--    بنفس الكود ونفس اللاعبين، وحذف الأدوار القديمة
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

revoke all on function public.mafia_room_state(text,text),public.mafia_leave_room(text,text),public.mafia_restart_game(text,text) from public;
grant execute on function public.mafia_room_state(text,text),public.mafia_leave_room(text,text),public.mafia_restart_game(text,text) to anon, authenticated;

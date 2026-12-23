-- 071: the server decides the bookkeeping columns on new sessions and messages.
--
-- 052 protects sessions on UPDATE, but nothing checked the INSERT.
-- accepted_at defaults to now(), so a seeker calling the API directly could
-- open an already-accepted chat with a listener who never agreed, or insert a
-- session that was already 'ended' and unlock feedback, thank-you notes and
-- favorites for someone they never spoke to.
--
-- messages had the same gap: a client could choose created_at (which decides
-- the 5-minute edit window, the inactivity cleanup and transcript order), and
-- the 2,000-character limit was only enforced on edits.
--
-- Values are overwritten rather than rejected, so an already-open app that
-- sends one of these columns keeps working. The service role is exempt
-- (auth.uid() is null).

begin;

create or replace function public.validate_session_participants()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  creator uuid := auth.uid();
  counterpart_available boolean;
  counterpart_requesting boolean;
begin
  if creator is null then
    return new;
  end if;

  if creator <> new.listener_id and creator <> new.seeker_id then
    raise exception 'You can only create sessions you take part in';
  end if;

  if new.listener_id = new.seeker_id then
    raise exception 'You cannot start a session with yourself';
  end if;

  if exists (
    select 1 from public.user_mutes
    where (muter_id = new.listener_id and muted_id = new.seeker_id)
       or (muter_id = new.seeker_id and muted_id = new.listener_id)
  ) then
    raise exception 'This session cannot be started between these two people';
  end if;

  if public.is_user_blocked(new.listener_id) or public.is_user_blocked(new.seeker_id) then
    raise exception 'This session cannot be started — one of the participants is currently restricted';
  end if;

  if creator = new.seeker_id then
    select (role_state = 'available' or always_available is true)
      into counterpart_available
      from profiles where id = new.listener_id;

    if counterpart_available is not true then
      raise exception 'That listener is not available right now';
    end if;
  else
    select (role_state = 'requesting')
      into counterpart_requesting
      from profiles where id = new.seeker_id;

    if counterpart_requesting is not true then
      raise exception 'That person is no longer waiting for support';
    end if;
  end if;

  -- New in 071. A listener connecting is itself the acceptance; a seeker's
  -- request always starts pending.
  new.status := 'active';
  new.created_at := now();
  new.ended_at := null;
  new.crisis_flagged_at := null;
  new.direct_connect_notified_at := null;
  new.accepted_at := case when creator = new.listener_id then now() else null end;

  return new;
end;
$function$;

create or replace function public.guard_message_insert()
returns trigger
language plpgsql
set search_path to 'public'
as $function$
begin
  if auth.uid() is null then
    return new;
  end if;

  new.created_at := now();
  new.read_at := null;
  new.edited_at := null;

  -- Same limits as restrict_message_update() (062).
  new.content := btrim(new.content, E' \t\r\n');
  if coalesce(new.content, '') = '' then
    raise exception 'A message cannot be empty';
  end if;
  if char_length(new.content) > 2000 then
    raise exception 'A message can be at most 2000 characters';
  end if;

  return new;
end;
$function$;

-- Default privileges grant EXECUTE to anon and authenticated directly (#37).
revoke execute on function public.guard_message_insert() from public, anon, authenticated;

drop trigger if exists guard_message_insert on public.messages;
create trigger guard_message_insert
  before insert on public.messages
  for each row execute function public.guard_message_insert();

commit;

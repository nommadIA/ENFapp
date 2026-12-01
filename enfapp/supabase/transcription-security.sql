-- Correções aditivas de segurança do ENFapp; podem ser aplicadas mais de uma vez.
create table if not exists public.transcription_usage (
  user_id uuid primary key references auth.users(id) on delete cascade,
  usage_date date not null,
  request_count integer not null default 0 check (request_count between 0 and 30),
  updated_at timestamptz not null default now()
);
alter table public.transcription_usage enable row level security;
revoke all on table public.transcription_usage from public, anon, authenticated;

create or replace function public.consume_transcription_quota()
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_user_id uuid := auth.uid();
  v_today date := (pg_catalog.now() at time zone 'America/Sao_Paulo')::date;
  v_allowed boolean := false;
begin
  if v_user_id is null then
    raise exception using errcode = '28000', message = 'autenticacao obrigatoria';
  end if;

  insert into public.transcription_usage as current_usage (user_id, usage_date, request_count, updated_at)
  values (v_user_id, v_today, 1, pg_catalog.now())
  on conflict (user_id) do update
    set usage_date = excluded.usage_date,
        request_count = case
          when current_usage.usage_date <> excluded.usage_date then 1
          else current_usage.request_count + 1
        end,
        updated_at = pg_catalog.now()
    where current_usage.usage_date <> excluded.usage_date
       or current_usage.request_count < 30
  returning true into v_allowed;

  return coalesce(v_allowed, false);
end;
$function$;
revoke all on function public.consume_transcription_quota() from public, anon;
grant execute on function public.consume_transcription_quota() to authenticated;

create or replace function public.enfapp_update_timestamp()
returns trigger
language plpgsql
set search_path = pg_catalog
as $function$
begin
  new.updated_at := pg_catalog.now();
  return new;
end;
$function$;
revoke all on function public.enfapp_update_timestamp() from public, anon, authenticated;

do $revoke_trigger_execution$
declare
  v_function regprocedure;
begin
  foreach v_function in array array[
    to_regprocedure('public.rls_auto_enable()'),
    to_regprocedure('public.trg_notify_master_new_user()'),
    to_regprocedure('public.trg_profiles_auto_trial()')
  ] loop
    if v_function is not null then
      execute format('revoke execute on function %s from public, anon, authenticated', v_function);
    end if;
  end loop;
end;
$revoke_trigger_execution$;
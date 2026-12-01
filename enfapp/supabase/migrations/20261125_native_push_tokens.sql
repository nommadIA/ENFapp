-- ENFapp: migração para notificações push nativas (FCM / Capacitor)
-- IMPORTANTE: Revise este arquivo antes de aplicar no SQL Editor do Supabase.
-- Preserva integralmente `public.push_subscriptions` (Web Push / PWA).

create table if not exists public.device_push_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  token text not null unique,
  platform text not null default 'android' check (platform in ('android', 'ios', 'web')),
  device_name text,
  app_version text,
  tz text not null default 'America/Sao_Paulo',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_device_push_tokens_user_id
  on public.device_push_tokens (user_id);

create index if not exists idx_device_push_tokens_user_platform
  on public.device_push_tokens (user_id, platform);

alter table public.device_push_tokens enable row level security;

drop policy if exists "push_tokens dono" on public.device_push_tokens;
create policy "push_tokens dono"
  on public.device_push_tokens
  for all
  to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

revoke all on public.device_push_tokens from anon;
grant select, insert, update, delete on public.device_push_tokens to authenticated;
grant all on public.device_push_tokens to service_role;

create or replace function public.claim_native_push(
  p_token text,
  p_platform text default 'android',
  p_tz text default 'America/Sao_Paulo',
  p_device_name text default null,
  p_app_version text default null
) returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_token text := pg_catalog.btrim(coalesce(p_token, ''));
  v_platform text := pg_catalog.lower(pg_catalog.btrim(coalesce(p_platform, 'android')));
  v_tz text := coalesce(nullif(pg_catalog.btrim(p_tz), ''), 'America/Sao_Paulo');
  v_rows integer := 0;
begin
  if v_uid is null then
    raise exception 'nao autenticado';
  end if;
  if pg_catalog.length(v_token) < 16 then
    raise exception 'token push invalido';
  end if;
  if v_platform not in ('android', 'ios', 'web') then
    raise exception 'plataforma invalida';
  end if;

  begin
    insert into public.device_push_tokens (
      user_id, token, platform, device_name, app_version, tz, updated_at
    )
    values (
      v_uid,
      v_token,
      v_platform,
      nullif(pg_catalog.btrim(p_device_name), ''),
      nullif(pg_catalog.btrim(p_app_version), ''),
      v_tz,
      pg_catalog.now()
    )
    on conflict (token) do update set
      platform = excluded.platform,
      device_name = coalesce(excluded.device_name, public.device_push_tokens.device_name),
      app_version = coalesce(excluded.app_version, public.device_push_tokens.app_version),
      tz = excluded.tz,
      updated_at = pg_catalog.now()
    where public.device_push_tokens.user_id = v_uid;

    get diagnostics v_rows = row_count;
  exception
    when insufficient_privilege then
      v_rows := 0;
  end;

  if v_rows = 0 then
    raise exception 'Este token de notificacao ja esta vinculado a outra conta. Saia da conta anterior corretamente antes de registrar este aparelho na nova conta.';
  end if;
end
$$;

revoke execute on function public.claim_native_push(text, text, text, text, text) from public, anon;
grant execute on function public.claim_native_push(text, text, text, text, text) to authenticated;

create or replace function public.remove_native_push(
  p_token text
) returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_token text := pg_catalog.btrim(coalesce(p_token, ''));
begin
  if v_uid is null then
    raise exception 'nao autenticado';
  end if;
  if v_token = '' then
    return;
  end if;

  delete from public.device_push_tokens
  where token = v_token and user_id = v_uid;
end
$$;

revoke execute on function public.remove_native_push(text) from public, anon;
grant execute on function public.remove_native_push(text) to authenticated;

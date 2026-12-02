-- ENFapp: esquema do banco (Supabase). Seguro para rodar em projeto novo ou existente no SQL Editor.
create table if not exists public.app_data (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  key text not null, value jsonb, updated_at timestamptz default now(),
  primary key (user_id, key));
alter table public.app_data enable row level security;
drop policy if exists "dono le" on public.app_data;
create policy "dono le" on public.app_data for select using (auth.uid() = user_id);
drop policy if exists "dono insere" on public.app_data;
create policy "dono insere" on public.app_data for insert with check (auth.uid() = user_id);
drop policy if exists "dono atualiza" on public.app_data;
create policy "dono atualiza" on public.app_data for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "dono apaga" on public.app_data;
create policy "dono apaga" on public.app_data for delete using (auth.uid() = user_id);
do $$ begin
  alter publication supabase_realtime add table public.app_data;
exception when duplicate_object then null; end $$;

-- Arquivos (pastas por usuario: <uid>/documentos, assinaturas, produtividade)
insert into storage.buckets (id, name, public, file_size_limit) values ('enfapp','enfapp',false,10485760) on conflict (id) do nothing;
drop policy if exists "enfapp le" on storage.objects;
create policy "enfapp le" on storage.objects for select to authenticated using (bucket_id='enfapp' and (storage.foldername(name))[1]=auth.uid()::text);
drop policy if exists "enfapp envia" on storage.objects;
create policy "enfapp envia" on storage.objects for insert to authenticated with check (bucket_id='enfapp' and (storage.foldername(name))[1]=auth.uid()::text);
drop policy if exists "enfapp atualiza" on storage.objects;
create policy "enfapp atualiza" on storage.objects for update to authenticated using (bucket_id='enfapp' and (storage.foldername(name))[1]=auth.uid()::text);
drop policy if exists "enfapp apaga" on storage.objects;
create policy "enfapp apaga" on storage.objects for delete to authenticated using (bucket_id='enfapp' and (storage.foldername(name))[1]=auth.uid()::text);

-- Perfis, planos, controle de acesso e conta master (troque o e-mail master abaixo)
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text, nome text, avatar text, whatsapp text,
  plan text not null default 'basico' check (plan in ('basico','profissional','premium')),
  status text not null default 'ativo' check (status in ('ativo','teste','vencido','bloqueado')),
  plan_expires_at date,
  admin_notes text,
  trial_started_at timestamptz,
  plan_source_order_id uuid,
  role text not null default 'user' check (role in ('user','master')),
  created_at timestamptz default now(),
  updated_at timestamptz default now());
alter table public.profiles add column if not exists whatsapp text;
alter table public.profiles add column if not exists status text not null default 'ativo';
alter table public.profiles add column if not exists plan_expires_at date;
alter table public.profiles add column if not exists admin_notes text;
alter table public.profiles add column if not exists trial_started_at timestamptz;
alter table public.profiles add column if not exists plan_source_order_id uuid;
alter table public.profiles add column if not exists auto_renew boolean not null default false;
alter table public.profiles add column if not exists subscription_id text;
alter table public.profiles add column if not exists updated_at timestamptz default now();
update public.profiles set trial_started_at = coalesce(plan_expires_at::timestamptz, created_at, now())
  where status = 'teste' and trial_started_at is null;
alter table public.profiles enable row level security;
create or replace function public.is_master() returns boolean language sql stable security definer set search_path=public as
$$ select exists (select 1 from public.profiles where id = auth.uid() and role = 'master') $$;
revoke execute on function public.is_master() from public, anon;
grant execute on function public.is_master() to authenticated;
drop policy if exists "perfil le" on public.profiles;
create policy "perfil le" on public.profiles for select to authenticated using (id = auth.uid() or public.is_master());
drop policy if exists "perfil atualiza" on public.profiles;
create policy "perfil atualiza" on public.profiles for update to authenticated using (id = auth.uid() or public.is_master()) with check (id = auth.uid() or public.is_master());
revoke update on public.profiles from authenticated, anon;
grant update (nome, avatar, whatsapp) on public.profiles to authenticated;
create or replace function public.handle_new_user() returns trigger language plpgsql security definer set search_path=public as $$
declare m boolean := lower(new.email) = 'gmdesignferoz@gmail.com';
begin
  insert into public.profiles (id,email,nome,avatar,whatsapp,role,plan,status)
  values (new.id,new.email,
    coalesce(new.raw_user_meta_data->>'nome',new.raw_user_meta_data->>'full_name',new.raw_user_meta_data->>'name',split_part(new.email,'@',1)),
    coalesce(new.raw_user_meta_data->>'avatar_url',new.raw_user_meta_data->>'picture'),
    new.raw_user_meta_data->>'whatsapp',
    case when m then 'master' else 'user' end, case when m then 'premium' else 'basico' end, 'ativo')
  on conflict (id) do nothing;
  return new;
end $$;
revoke execute on function public.handle_new_user() from public, anon, authenticated;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users for each row execute function public.handle_new_user();
create or replace function public.set_plan(p_id uuid, p_plan text) returns void language plpgsql security definer set search_path=public as $$
begin
  if not public.is_master() then raise exception 'sem permissao'; end if;
  if p_plan not in ('basico','profissional','premium') then raise exception 'plano invalido'; end if;
  update public.profiles set plan = p_plan, updated_at = now() where id = p_id and role <> 'master';
end $$;
revoke execute on function public.set_plan(uuid,text) from public, anon;
grant execute on function public.set_plan(uuid,text) to authenticated;

-- Configurações globais, Logos Oficiais, GIFs dos Planos e Imagens dos Cards Iniciais (ADM Master salva e todos os usuários visualizam)
create table if not exists public.app_config (
  key text primary key,
  value jsonb not null default '{}'::jsonb,
  updated_by uuid default auth.uid(),
  updated_at timestamptz not null default now()
);
alter table public.app_config enable row level security;
drop policy if exists "app_config logos publico" on public.app_config;
create policy "app_config logos publico" on public.app_config for select to anon, authenticated
  using (key in ('brand_logos', 'plan_card_visuals', 'home_kpi_visuals', 'checkout_visuals', 'shift_card_visuals', 'relatorio_banner_visual', 'produtividade_banner_visual', 'financeiro_banner_visual', 'app_release'));
drop policy if exists "app_config planos auth" on public.app_config;
create policy "app_config planos auth" on public.app_config for select to authenticated
  using (key in ('plans_config', 'plan_card_visuals', 'home_kpi_visuals', 'checkout_visuals', 'shift_card_visuals', 'relatorio_banner_visual', 'produtividade_banner_visual', 'financeiro_banner_visual', 'app_release') or public.is_master());
drop policy if exists "app_config master insere" on public.app_config;
create policy "app_config master insere" on public.app_config for insert to authenticated with check (public.is_master());
drop policy if exists "app_config master atualiza" on public.app_config;
create policy "app_config master atualiza" on public.app_config for update to authenticated using (public.is_master()) with check (public.is_master());
drop policy if exists "app_config master apaga" on public.app_config;
create policy "app_config master apaga" on public.app_config for delete to authenticated using (public.is_master());
grant select on public.app_config to anon, authenticated;
grant insert, update, delete on public.app_config to authenticated;
insert into public.app_config (key, value)
values ('home_kpi_visuals', '{"receber":{"img":"","pos":"center center"},"recebido":{"img":"","pos":"center center"},"abertos":{"img":"","pos":"center center"},"contas":{"img":"","pos":"center center"}}'::jsonb)
on conflict (key) do nothing;
insert into public.app_config (key, value)
values ('checkout_visuals', '{"banner":"","mpLogo":""}'::jsonb)
on conflict (key) do nothing;
insert into public.app_config (key, value)
values ('shift_card_visuals', '{"std":{"img":"","pos":"center center"},"extra":{"img":"","pos":"center center"}}'::jsonb)
on conflict (key) do nothing;
insert into public.app_config (key, value)
values ('relatorio_banner_visual', '{"img":""}'::jsonb)
on conflict (key) do nothing;
insert into public.app_config (key, value)
values ('produtividade_banner_visual', '{"img":""}'::jsonb)
on conflict (key) do nothing;
insert into public.app_config (key, value)
values ('financeiro_banner_visual', '{"img":""}'::jsonb)
on conflict (key) do nothing;
do $$ begin
  alter publication supabase_realtime add table public.app_config;
exception when duplicate_object then null; end $$;

-- Atualizações do App (histórico de versões + alerta em tempo real)
create table if not exists public.app_releases (
  id uuid primary key default gen_random_uuid(),
  version text not null unique,
  title text not null default 'Nova atualização disponível',
  notes text not null default '',
  force_update boolean not null default false,
  active boolean not null default true,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
alter table public.app_releases enable row level security;
drop policy if exists "app_releases leitura publica" on public.app_releases;
create policy "app_releases leitura publica" on public.app_releases for select to anon, authenticated using (active = true or public.is_master());
drop policy if exists "app_releases master grava" on public.app_releases;
create policy "app_releases master grava" on public.app_releases for all to authenticated using (public.is_master()) with check (public.is_master());
grant select on public.app_releases to anon, authenticated;
grant insert, update, delete on public.app_releases to authenticated;
do $$ begin
  alter publication supabase_realtime add table public.app_releases;
exception when duplicate_object then null; end $$;

-- Limites e valores por plano (Relatorios, Produtividade e Precos configurados pelo Master)
create table if not exists public.plan_limits (
  plan text primary key check (plan in ('basico','profissional','premium')),
  rel int, fichas int,
  price_monthly numeric(10,2) not null default 0,
  price_annual numeric(10,2) not null default 0,
  trial_days int not null default 7,
  badge text,
  subtitle text,
  pix_key text,
  admin_whatsapp text,
  admin_name text,
  card_link_monthly text,
  card_link_annual text,
  card_installments text,
  card_link_default text);
alter table public.plan_limits add column if not exists price_monthly numeric(10,2) not null default 0;
alter table public.plan_limits add column if not exists price_annual numeric(10,2) not null default 0;
alter table public.plan_limits add column if not exists trial_days int not null default 7;
alter table public.plan_limits add column if not exists badge text;
alter table public.plan_limits add column if not exists subtitle text;
alter table public.plan_limits add column if not exists pix_key text;
alter table public.plan_limits add column if not exists admin_whatsapp text;
alter table public.plan_limits add column if not exists admin_name text;
alter table public.plan_limits add column if not exists card_link_monthly text;
alter table public.plan_limits add column if not exists card_link_annual text;
alter table public.plan_limits add column if not exists card_installments text;
alter table public.plan_limits add column if not exists card_link_default text;
insert into public.plan_limits (plan, rel, fichas, price_monthly, price_annual, trial_days, badge, subtitle) values
  ('basico',10,5,19.90,199.00,7,'Essencial','Ideal para organizar seus plantões e documentos'),
  ('profissional',50,20,34.90,349.00,7,'Mais escolhido','Mais relatórios e produtividade para quem faz vários plantões'),
  ('premium',null,null,49.90,499.00,7,'VIP · Tudo liberado','Acesso ilimitado, Mercado completo e backup na nuvem')
on conflict (plan) do nothing;

-- Compras avulsas (Checkout Pro) e Assinaturas recorrentes no cartão (Preapproval)
create table if not exists public.payment_orders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  plan text not null check (plan in ('basico','profissional','premium')),
  cycle text not null check (cycle in ('mensal','anual')),
  billing_mode text not null default 'avulso' check (billing_mode in ('avulso','recorrente')),
  amount numeric(10,2) not null check (amount > 0),
  currency text not null default 'BRL' check (currency = 'BRL'),
  status text not null default 'pending' check (status in ('pending','approved','rejected','cancelled','refunded','charged_back','in_process')),
  preference_id text unique,
  preapproval_id text unique,
  payment_id text unique,
  payment_status text,
  status_detail text,
  paid_at timestamptz,
  expires_at date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.payment_orders add column if not exists billing_mode text not null default 'avulso';
alter table public.payment_orders add column if not exists preapproval_id text;
alter table public.payment_orders enable row level security;
drop policy if exists "pedido le dono" on public.payment_orders;
create policy "pedido le dono" on public.payment_orders for select to authenticated using (user_id = auth.uid() or public.is_master());
revoke all on public.payment_orders from anon, authenticated;
grant select on public.payment_orders to authenticated;
grant all on public.payment_orders to service_role;
alter table public.plan_limits enable row level security;
drop policy if exists "limites le" on public.plan_limits;
create policy "limites le" on public.plan_limits for select to authenticated using (true);
drop policy if exists "limites master atualiza" on public.plan_limits;
create policy "limites master atualiza" on public.plan_limits for update to authenticated using (public.is_master()) with check (public.is_master());
revoke all on public.plan_limits from anon;
revoke insert, delete on public.plan_limits from authenticated;

-- Notificacoes do administrador para os usuarios (fatura, vencimento, mudanca de plano, bloqueio, alertas ADM)
create table if not exists public.user_notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade,
  user_email text,
  kind text not null default 'info' check (kind in ('info','plano','fatura','vencimento','sucesso','bloqueio','novo_usuario','fim_teste')),
  title text not null,
  body text not null,
  amount numeric(10,2),
  due_date date,
  read_at timestamptz,
  target_user_id uuid,
  created_by uuid default auth.uid(),
  created_at timestamptz default now());
alter table public.user_notifications add column if not exists target_user_id uuid;
alter table public.user_notifications drop constraint if exists user_notifications_kind_check;
alter table public.user_notifications add constraint user_notifications_kind_check
  check (kind in ('info','plano','fatura','vencimento','sucesso','bloqueio','novo_usuario','fim_teste'));
alter table public.user_notifications enable row level security;
drop policy if exists "notifs le" on public.user_notifications;
create policy "notifs le" on public.user_notifications for select to authenticated using (user_id = auth.uid() or public.is_master());
drop policy if exists "notifs dono marca lida" on public.user_notifications;
create policy "notifs dono marca lida" on public.user_notifications for update to authenticated using (user_id = auth.uid() or public.is_master()) with check (user_id = auth.uid() or public.is_master());
drop policy if exists "notifs master cria" on public.user_notifications;
create policy "notifs master cria" on public.user_notifications for insert to authenticated with check (public.is_master() or user_id = auth.uid());
drop policy if exists "notifs master apaga" on public.user_notifications;
create policy "notifs master apaga" on public.user_notifications for delete to authenticated using (public.is_master());
do $$ begin
  alter publication supabase_realtime add table public.user_notifications;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.profiles;
exception when duplicate_object then null; end $$;

-- Gatilho exclusivo da conta ADM Master: ao cadastrar novo usuário, grava alerta e dispara Web Push imediato (app fechado)
create or replace function public.notify_master_new_user() returns trigger language plpgsql security definer set search_path=public as $$
declare m_id uuid; m_em text; u_nm text;
begin
  if coalesce(new.role,'user') = 'master' then return new; end if;
  u_nm := coalesce(nullif(trim(new.nome),''), split_part(coalesce(new.email,''),'@',1), 'Novo usuário');
  for m_id, m_em in select id, email from public.profiles where role = 'master' loop
    insert into public.user_notifications (user_id, user_email, kind, title, body, target_user_id, created_by)
    values (
      m_id,
      m_em,
      'novo_usuario',
      'Novo usuário cadastrado: ' || u_nm,
      u_nm || ' (' || coalesce(new.email,'—') || ')' || case when coalesce(trim(new.whatsapp),'') <> '' then ' · WhatsApp: ' || trim(new.whatsapp) else '' end || ' acabou de se cadastrar no ENFapp.',
      new.id,
      new.id
    );
  end loop;
  begin
    perform public.trigger_enfapp_push_run();
  exception when others then null;
  end;
  return new;
end $$;
revoke execute on function public.notify_master_new_user() from public, anon, authenticated;
drop trigger if exists trg_notify_master_new_user on public.profiles;
create trigger trg_notify_master_new_user after insert on public.profiles for each row execute function public.notify_master_new_user();

-- RPC do Master: alterar plano, status (ativo/teste/vencido/bloqueado), validade, whatsapp e notificar
create or replace function public.admin_manage_user(
  p_id uuid, p_plan text, p_status text, p_expires date default null,
  p_whatsapp text default null, p_notes text default null,
  p_notif_title text default null, p_notif_body text default null, p_notif_kind text default 'plano',
  p_amount numeric default null
) returns void language plpgsql security definer set search_path=public as $$
declare u_email text;
begin
  if not public.is_master() then raise exception 'sem permissao'; end if;
  if p_plan not in ('basico','profissional','premium') then raise exception 'plano invalido'; end if;
  if p_status not in ('ativo','teste','vencido','bloqueado') then raise exception 'status invalido'; end if;
  update public.profiles
    set plan = p_plan, status = p_status, plan_expires_at = p_expires, plan_source_order_id = null,
        whatsapp = coalesce(p_whatsapp, whatsapp), admin_notes = p_notes, updated_at = now()
    where id = p_id and role <> 'master'
    returning email into u_email;
  if p_notif_title is not null and p_notif_body is not null then
    insert into public.user_notifications (user_id, user_email, kind, title, body, amount, due_date, created_by)
    values (p_id, u_email, coalesce(p_notif_kind,'plano'), p_notif_title, p_notif_body, p_amount, p_expires, auth.uid());
  end if;
end $$;
revoke execute on function public.admin_manage_user(uuid,text,text,date,text,text,text,text,text,numeric) from public, anon;
grant execute on function public.admin_manage_user(uuid,text,text,date,text,text,text,text,text,numeric) to authenticated;

-- RPC do Master: excluir conta de usuário comum (não permite excluir conta master)
create or replace function public.admin_delete_user(p_id uuid) returns void language plpgsql security definer set search_path=public,auth as $$
declare r text;
begin
  if not public.is_master() then raise exception 'sem permissao'; end if;
  if p_id = auth.uid() then raise exception 'nao e possivel excluir a propria conta master'; end if;
  select role into r from public.profiles where id = p_id;
  if r = 'master' then raise exception 'nao e possivel excluir conta master'; end if;
  delete from public.push_subscriptions where user_id = p_id;
  delete from public.user_notifications where user_id = p_id;
  delete from public.app_data where user_id = p_id;
  delete from public.profiles where id = p_id;
  delete from auth.users where id = p_id;
end $$;
revoke execute on function public.admin_delete_user(uuid) from public, anon;
grant execute on function public.admin_delete_user(uuid) to authenticated;

-- RPC exclusivo do backend para sincronizar pagamentos verificados no Mercado Pago.
create or replace function public.apply_mercadopago_payment(
  p_order_id uuid, p_payment_id text, p_payment_status text,
  p_amount numeric, p_currency text, p_status_detail text default null
) returns void language plpgsql security definer set search_path=public as $$
declare o public.payment_orders%rowtype; exp date; pl_name text; is_rec boolean;
begin
  if p_payment_status not in ('approved','pending','in_process','rejected','cancelled','refunded','charged_back') then
    raise exception 'status de pagamento invalido';
  end if;
  if p_payment_id is null or length(p_payment_id) = 0 then raise exception 'id do pagamento ausente'; end if;
  select * into o from public.payment_orders where id = p_order_id for update;
  if not found then raise exception 'pedido nao encontrado'; end if;
  is_rec := coalesce(o.billing_mode, 'avulso') = 'recorrente';

  if p_payment_status = 'approved' then
    if p_amount is distinct from o.amount or p_currency is distinct from o.currency then
      raise exception 'valor ou moeda do pagamento nao confere';
    end if;
    if o.status = 'approved' and o.payment_id = p_payment_id then return; end if;
    if o.status = 'approved' and not is_rec then raise exception 'pedido ja aprovado com outro pagamento'; end if;
    exp := current_date + case when o.cycle = 'anual' then 365 else 30 end;
    pl_name := case o.plan when 'basico' then 'Básico' when 'profissional' then 'Profissional' else 'Premium' end;
    update public.profiles set plan = o.plan, status = 'ativo', plan_expires_at = exp,
      plan_source_order_id = o.id, auto_renew = is_rec,
      subscription_id = case when is_rec then coalesce(o.preapproval_id, subscription_id) else null end,
      updated_at = now() where id = o.user_id and role <> 'master';
    if not found then raise exception 'perfil do comprador nao encontrado'; end if;
    update public.payment_orders set status = 'approved', payment_id = p_payment_id,
      payment_status = p_payment_status, status_detail = p_status_detail,
      paid_at = coalesce(paid_at, now()), expires_at = exp, updated_at = now() where id = o.id;
    insert into public.user_notifications (user_id, kind, title, body, amount, due_date, created_by)
    values (o.user_id, 'sucesso',
      case when is_rec then 'Assinatura renovada' else 'Pagamento aprovado' end,
      'Seu pagamento foi confirmado pelo Mercado Pago. O plano ' || pl_name ||
      ' está ativo até ' || to_char(exp,'DD/MM/YYYY') ||
      case when is_rec then ' (renovação automática no cartão).' else '.' end,
      o.amount, exp, o.user_id);
  else
    update public.payment_orders set
      status = case when p_payment_status = 'in_process' then 'in_process' else p_payment_status end,
      payment_id = coalesce(payment_id, p_payment_id), payment_status = p_payment_status,
      status_detail = p_status_detail, updated_at = now()
      where id = o.id and status <> 'approved';
    if p_payment_status in ('refunded','charged_back') then
      update public.payment_orders set status = p_payment_status, payment_status = p_payment_status,
        status_detail = p_status_detail, updated_at = now() where id = o.id;
      update public.profiles set plan = 'basico', status = 'vencido', auto_renew = false,
        plan_expires_at = current_date - 1, plan_source_order_id = null, updated_at = now()
        where id = o.user_id and plan_source_order_id = o.id;
    end if;
  end if;
end $$;
revoke execute on function public.apply_mercadopago_payment(uuid,text,text,numeric,text,text) from public, anon, authenticated;
grant execute on function public.apply_mercadopago_payment(uuid,text,text,numeric,text,text) to service_role;

-- RPC exclusivo do backend para sincronizar assinaturas recorrentes (cartão de crédito) do Mercado Pago.
create or replace function public.apply_mercadopago_subscription(
  p_order_id uuid, p_preapproval_id text, p_sub_status text
) returns void language plpgsql security definer set search_path=public as $$
declare o public.payment_orders%rowtype; exp date; pl_name text;
begin
  select * into o from public.payment_orders where id = p_order_id for update;
  if not found then raise exception 'pedido nao encontrado'; end if;
  pl_name := case o.plan when 'basico' then 'Básico' when 'profissional' then 'Profissional' else 'Premium' end;

  if p_sub_status = 'authorized' then
    exp := current_date + case when o.cycle = 'anual' then 365 else 30 end;
    update public.profiles set plan = o.plan, status = 'ativo', plan_expires_at = exp,
      plan_source_order_id = o.id, auto_renew = true, subscription_id = p_preapproval_id,
      updated_at = now() where id = o.user_id and role <> 'master';
    update public.payment_orders set status = 'approved', billing_mode = 'recorrente',
      preapproval_id = coalesce(preapproval_id, p_preapproval_id),
      payment_status = p_sub_status, paid_at = coalesce(paid_at, now()),
      expires_at = exp, updated_at = now() where id = o.id;
    insert into public.user_notifications (user_id, kind, title, body, amount, due_date, created_by)
    values (o.user_id, 'sucesso', 'Assinatura automática ativada',
      'Sua renovação automática no cartão para o plano ' || pl_name ||
      ' foi confirmada no Mercado Pago. Próximo ciclo até ' || to_char(exp,'DD/MM/YYYY') || '.',
      o.amount, exp, o.user_id);
  elsif p_sub_status in ('cancelled','paused') then
    update public.payment_orders set
      status = case when status = 'approved' then status else 'cancelled' end,
      payment_status = p_sub_status, updated_at = now() where id = o.id;
    update public.profiles set auto_renew = false, updated_at = now()
      where id = o.user_id and subscription_id = p_preapproval_id;
  end if;
end $$;
revoke execute on function public.apply_mercadopago_subscription(uuid,text,text) from public, anon, authenticated;
grant execute on function public.apply_mercadopago_subscription(uuid,text,text) to service_role;

-- RPC do usuário: somente teste gratuito. Planos pagos são liberados pelo webhook.
create or replace function public.user_change_plan(p_plan text, p_cycle text default 'mensal', p_trial boolean default false) returns void language plpgsql security definer set search_path=public as $$
declare st text; days int; exp date; pl_name text; started timestamptz;
begin
  if p_plan not in ('basico','profissional','premium') then raise exception 'plano invalido'; end if;
  if p_cycle not in ('mensal','anual') then raise exception 'ciclo invalido'; end if;
  if not p_trial then raise exception 'pagamento precisa ser aprovado pelo Mercado Pago'; end if;
  select status, trial_started_at into st, started from public.profiles where id = auth.uid();
  if st = 'bloqueado' then raise exception 'conta bloqueada'; end if;
  if started is not null then raise exception 'teste gratuito ja utilizado'; end if;
  select coalesce(trial_days, 7) into days from public.plan_limits where plan = p_plan;
  exp := current_date + days;
  update public.profiles
    set plan = p_plan, status = 'teste', plan_expires_at = exp,
        trial_started_at = now(), plan_source_order_id = null, updated_at = now()
    where id = auth.uid() and role <> 'master';
  pl_name := case p_plan when 'basico' then 'Básico' when 'profissional' then 'Profissional' else 'Premium' end;
  insert into public.user_notifications (user_id, kind, title, body, due_date, created_by)
  values (auth.uid(), 'plano',
    'Período de teste ativado',
    'Seu plano agora é ' || pl_name || ' (teste gratuito) com validade até ' || to_char(exp,'DD/MM/YYYY') || '.',
    exp, auth.uid());
end $$;
revoke execute on function public.user_change_plan(text,text,boolean) from public, anon;
grant execute on function public.user_change_plan(text,text,boolean) to authenticated;

create or replace function public.check_limits() returns trigger language plpgsql security definer set search_path=public as $$
declare pl text; rl text; lim int; n int; o int;
begin
  if new.key not in ('enf_rel','enf_fichas') or jsonb_typeof(new.value) <> 'array' then return new; end if;
  select plan, role into pl, rl from public.profiles where id = new.user_id;
  if rl = 'master' or pl is null then return new; end if;
  select case when new.key='enf_rel' then rel else fichas end into lim from public.plan_limits where plan = pl;
  if lim is null then return new; end if;
  n := jsonb_array_length(new.value);
  o := case when tg_op='UPDATE' and jsonb_typeof(old.value)='array' then jsonb_array_length(old.value) else 0 end;
  if n > lim and n > o then raise exception 'limite do plano atingido'; end if;
  return new;
end $$;
revoke execute on function public.check_limits() from public, anon, authenticated;
drop trigger if exists app_data_limites on public.app_data;
create trigger app_data_limites before insert or update on public.app_data for each row execute function public.check_limits();

-- Notificacoes Push e Alarmes com App Fechado (Web Push VAPID + Windows/PWA/Android)
create table if not exists public.push_config (
  id int primary key default 1 check (id = 1),
  subject text not null default 'mailto:suporte@enfapp.com.br',
  public_key text,
  private_key text,
  cron_secret text not null default (md5(random()::text || clock_timestamp()::text) || md5(clock_timestamp()::text || random()::text)),
  updated_at timestamptz not null default now()
);
alter table public.push_config enable row level security;
revoke all on public.push_config from anon, authenticated;
grant all on public.push_config to service_role;
insert into public.push_config (id, subject)
values (1, 'mailto:suporte@enfapp.com.br')
on conflict (id) do nothing;

create table if not exists public.push_sent (
  user_id uuid not null references auth.users(id) on delete cascade,
  ref text not null,
  sent_at timestamptz not null default now(),
  primary key (user_id, ref)
);
create index if not exists push_sent_sent_at_idx on public.push_sent (sent_at);
alter table public.push_sent enable row level security;
revoke all on public.push_sent from anon, authenticated;
grant all on public.push_sent to service_role;

create table if not exists public.push_subscriptions (
  endpoint text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  p256dh text not null,
  auth text not null,
  tz text default 'America/Sao_Paulo',
  platform text default 'web',
  user_agent text,
  updated_at timestamptz default now()
);
alter table public.push_subscriptions add column if not exists platform text default 'web';
alter table public.push_subscriptions add column if not exists user_agent text;
alter table public.push_subscriptions add column if not exists updated_at timestamptz default now();
create index if not exists push_subscriptions_user_idx on public.push_subscriptions (user_id);
alter table public.push_subscriptions enable row level security;
drop policy if exists "push dono" on public.push_subscriptions;
create policy "push dono" on public.push_subscriptions for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

drop function if exists public.claim_push(text,text,text,text);
create or replace function public.claim_push(
  p_endpoint text,
  p_p256dh text,
  p_auth text,
  p_tz text default 'America/Sao_Paulo',
  p_platform text default null,
  p_ua text default null
) returns void language plpgsql security definer set search_path=public as $$
begin
  if auth.uid() is null then raise exception 'nao autenticado'; end if;
  insert into public.push_subscriptions (endpoint, user_id, p256dh, auth, tz, platform, user_agent, updated_at)
  values (
    p_endpoint,
    auth.uid(),
    p_p256dh,
    p_auth,
    coalesce(nullif(p_tz, ''), 'America/Sao_Paulo'),
    coalesce(nullif(p_platform, ''), 'web'),
    left(coalesce(p_ua, ''), 240),
    now()
  )
  on conflict (endpoint) do update set
    user_id = auth.uid(),
    p256dh = excluded.p256dh,
    auth = excluded.auth,
    tz = excluded.tz,
    platform = coalesce(excluded.platform, public.push_subscriptions.platform),
    user_agent = coalesce(excluded.user_agent, public.push_subscriptions.user_agent),
    updated_at = now();
end $$;
revoke execute on function public.claim_push(text,text,text,text,text,text) from public, anon;
grant execute on function public.claim_push(text,text,text,text,text,text) to authenticated;

-- Agendador automático (pg_cron + pg_net): dispara alarmes e notificações a cada 1 minuto mesmo com o app fechado
create extension if not exists pg_cron with schema extensions;
create extension if not exists pg_net with schema extensions;

create or replace function public.trigger_enfapp_push_run() returns void language plpgsql security definer set search_path=public,extensions as $$
declare
  v_secret text;
begin
  select cron_secret into v_secret from public.push_config where id = 1;
  if v_secret is null then return; end if;
  perform net.http_post(
    url := 'https://crlqrglvhvgdpmvoqrgp.supabase.co/functions/v1/push?action=run',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', v_secret
    ),
    body := '{}'::jsonb
  );
end $$;
revoke execute on function public.trigger_enfapp_push_run() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from cron.job where jobname = 'enfapp-push-every-minute') then
    perform cron.unschedule('enfapp-push-every-minute');
  end if;
  perform cron.schedule(
    'enfapp-push-every-minute',
    '* * * * *',
    $cron$select public.trigger_enfapp_push_run();$cron$
  );
end $$;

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

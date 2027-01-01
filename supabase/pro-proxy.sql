-- LearnHarness「理阶 Pro」后端数据库部分（2026-12-29，契约 v1；2027-01-01 新增 ASR 语音次数）
--
-- 内容：pro_plans / pro_entitlements / pro_usage / pro_global_usage /
--       pro_redemption_codes / pro_access_tokens 六张表 + RLS + RPC（含 consume_pro_asr_quota）。
-- 设计边界：
--   * 全部表启用 RLS；只给 service_role 授权（Edge Function 使用）。anon / authenticated 无任何权限，
--     客户端不直连这些表，只通过 pro-account / pro-llm 两个 Edge Function 访问。
--   * 所有 RPC 均为 security definer + 固定 search_path，且只授予 service_role。
--   * 不保存对话正文；usage 只存 token 计数。Pro 访问令牌只存 SHA-256 hex，明文只在客户端。
--   * 不触碰现有 free_llm_usage / consume_free_llm_quota / profiles / sync_records 等免费与同步对象。
--   * 幂等：可重复执行；不 drop 表、不清空数据。初始 pro_monthly 行用 on conflict do nothing，
--     后续校准请直接 update pro_plans（无需重跑本文件）。
--
-- 记账口径（与 docs/pro-tier.md 一致）：
--   pro_usage.input_tokens     = 上游 usage.prompt_tokens（含缓存命中 + 未命中，用于输入额度）
--   pro_usage.output_tokens    = 上游 usage.completion_tokens（含思考 reasoning_tokens）
--   pro_usage.cached_tokens    = 上游 usage.prompt_cache_hit_tokens（仅展示，不重复计入额度）
--   pro_usage.requests         = 已接受的 Pro 请求数（chat 正常返回/中断；ASR 通过校验并消耗语音次数后，
--                                即使上游失败也计 1。鉴权失败/额度拒绝/无效请求不计）
--   pro_usage.asr_requests     = 本周期已接受的 Pro 语音识别请求数（每 30 天上限由 Edge 传入，默认 300）
--   pro_global_usage.month     = 北京时间 YYYY-MM

-- ---------------------------------------------------------------------------
-- 表
-- ---------------------------------------------------------------------------

create table if not exists public.pro_plans (
  plan text primary key,
  name text not null,
  input_limit bigint not null check (input_limit >= 0),
  output_limit bigint not null check (output_limit >= 0),
  request_limit integer not null check (request_limit >= 0),
  price_cny numeric(10, 2) not null default 0 check (price_cny >= 0),
  active boolean not null default true,
  updated_at timestamptz not null default now()
);

-- 初始内测额度/价格为待实测校准值；客户端通过 pro-account 读取，不硬编码。
insert into public.pro_plans (plan, name, input_limit, output_limit, request_limit, price_cny, active)
values ('pro_monthly', '理阶 Pro（月）', 2000000, 300000, 1500, 29.00, true)
on conflict (plan) do nothing;

create table if not exists public.pro_entitlements (
  user_id uuid primary key references auth.users (id) on delete cascade,
  plan text not null references public.pro_plans (plan),
  active_until timestamptz not null,
  period_started_at timestamptz not null,
  period_ends_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.pro_usage (
  user_id uuid not null references auth.users (id) on delete cascade,
  period_started_at timestamptz not null,
  input_tokens bigint not null default 0 check (input_tokens >= 0),
  output_tokens bigint not null default 0 check (output_tokens >= 0),
  cached_tokens bigint not null default 0 check (cached_tokens >= 0),
  requests integer not null default 0 check (requests >= 0),
  asr_requests integer not null default 0 constraint pro_usage_asr_requests_nonneg check (asr_requests >= 0),
  updated_at timestamptz not null default now(),
  primary key (user_id, period_started_at)
);

-- 已有项目增量迁移（2027-01-01）：补齐 asr_requests 列与命名检查约束；与 pro-asr-quota.sql 等价。
alter table public.pro_usage add column if not exists asr_requests integer not null default 0;

do $$
begin
  if not exists (
    select 1
      from pg_constraint
     where conrelid = 'public.pro_usage'::regclass
       and conname = 'pro_usage_asr_requests_nonneg'
  ) then
    alter table public.pro_usage
      add constraint pro_usage_asr_requests_nonneg check (asr_requests >= 0);
  end if;
end
$$;

create table if not exists public.pro_global_usage (
  month text primary key check (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  input_tokens bigint not null default 0 check (input_tokens >= 0),
  output_tokens bigint not null default 0 check (output_tokens >= 0),
  cached_tokens bigint not null default 0 check (cached_tokens >= 0),
  requests integer not null default 0 check (requests >= 0),
  updated_at timestamptz not null default now()
);

create table if not exists public.pro_redemption_codes (
  code text primary key check (code = upper(code) and code !~ '\s' and length(code) between 6 and 64),
  plan_days integer not null default 30 check (plan_days > 0),
  max_redemptions integer not null default 1 check (max_redemptions > 0),
  redeemed_count integer not null default 0 check (redeemed_count >= 0 and redeemed_count <= max_redemptions),
  expires_at timestamptz,
  note text,
  created_at timestamptz not null default now()
);

create table if not exists public.pro_access_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

-- 每个用户未撤销令牌的查询/计数（最多 10 个）。
create index if not exists pro_access_tokens_active_user_idx
  on public.pro_access_tokens (user_id) where revoked_at is null;

-- 便于按用户查看用量（非必需）。
create index if not exists pro_usage_user_idx on public.pro_usage (user_id, period_started_at desc);

-- ---------------------------------------------------------------------------
-- RLS 与权限：仅 service_role 可读写；anon / authenticated 无权限
-- （service_role 在 Supabase 中具有 BYPASSRLS；表上不建任何 anon/authenticated 策略）
-- ---------------------------------------------------------------------------

alter table public.pro_plans enable row level security;
alter table public.pro_entitlements enable row level security;
alter table public.pro_usage enable row level security;
alter table public.pro_global_usage enable row level security;
alter table public.pro_redemption_codes enable row level security;
alter table public.pro_access_tokens enable row level security;

revoke all on table public.pro_plans from public, anon, authenticated;
revoke all on table public.pro_entitlements from public, anon, authenticated;
revoke all on table public.pro_usage from public, anon, authenticated;
revoke all on table public.pro_global_usage from public, anon, authenticated;
revoke all on table public.pro_redemption_codes from public, anon, authenticated;
revoke all on table public.pro_access_tokens from public, anon, authenticated;

grant select, insert, update, delete on table public.pro_plans to service_role;
grant select, insert, update, delete on table public.pro_entitlements to service_role;
grant select, insert, update, delete on table public.pro_usage to service_role;
grant select, insert, update, delete on table public.pro_global_usage to service_role;
grant select, insert, update, delete on table public.pro_redemption_codes to service_role;
grant select, insert, update, delete on table public.pro_access_tokens to service_role;

-- ---------------------------------------------------------------------------
-- RPC：get_pro_status(p_user) —— 两个 Edge Function 共用的状态读取
--   active 仅当存在 entitlement 且 active_until > now()。
--   无 entitlement 或已过期：active=false，usage 归零、remaining=limits、时间为 null；
--   有 entitlement 时沿用其 plan 的名称/价格/额度（过期亦同），否则回落到 pro_monthly。
-- ---------------------------------------------------------------------------

create or replace function public.get_pro_status(p_user uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := now();
  v_ent public.pro_entitlements%rowtype;
  v_plan_row public.pro_plans%rowtype;
  v_usage_row public.pro_usage%rowtype;
  v_active boolean := false;
  v_plan text := 'pro_monthly';
  v_plan_name text := '理阶 Pro（月）';
  v_price numeric := 29.00;
  v_in_limit bigint := 2000000;
  v_out_limit bigint := 300000;
  v_req_limit integer := 1500;
  v_in_used bigint := 0;
  v_out_used bigint := 0;
  v_cached bigint := 0;
  v_req integer := 0;
  v_has_token boolean := false;
  v_until_iso text := null;
  v_until_ms bigint := null;
  v_start_iso text := null;
  v_start_ms bigint := null;
  v_end_iso text := null;
  v_end_ms bigint := null;
begin
  if p_user is null then
    raise exception 'get_pro_status: p_user is required' using errcode = '22023';
  end if;

  select * into v_ent from public.pro_entitlements where user_id = p_user;
  if found then
    v_active := v_ent.active_until > v_now;
    v_plan := v_ent.plan;
  end if;

  select * into v_plan_row from public.pro_plans where plan = v_plan;
  if not found then
    select * into v_plan_row from public.pro_plans where plan = 'pro_monthly';
  end if;
  if found then
    v_plan_name := v_plan_row.name;
    v_price := v_plan_row.price_cny;
    v_in_limit := v_plan_row.input_limit;
    v_out_limit := v_plan_row.output_limit;
    v_req_limit := v_plan_row.request_limit;
  end if;

  if v_active then
    select * into v_usage_row from public.pro_usage where user_id = p_user and period_started_at = v_ent.period_started_at;
    if found then
      v_in_used := v_usage_row.input_tokens;
      v_out_used := v_usage_row.output_tokens;
      v_cached := v_usage_row.cached_tokens;
      v_req := v_usage_row.requests;
    end if;
    -- 关键：periodStart 必须保留微秒精度（与 pro_usage.period_started_at 主键值完全一致）。
    -- 2026-12-29 实测踩坑：若这里截断到毫秒，Edge Function 把 periodStart 原样回传给
    -- record_pro_usage 时会生成一条新的周期行（毫秒值 ≠ 微秒值），状态接口按 entitlement 的
    -- period_started_at 读取用量就会一直显示 0。故 ISO 用 US（微秒），ms 用向下取整保持一致。
    -- （epoch ms 仍是客户端首选字段；ISO 的 6 位小数是合法 ISO-8601，Java/Kotlin/JS Date 均可解析。）
    v_until_iso := to_char(v_ent.active_until at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"+00:00"');
    v_until_ms := floor(extract(epoch from v_ent.active_until) * 1000)::bigint;
    v_start_iso := to_char(v_ent.period_started_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"+00:00"');
    v_start_ms := floor(extract(epoch from v_ent.period_started_at) * 1000)::bigint;
    v_end_iso := to_char(v_ent.period_ends_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"+00:00"');
    v_end_ms := floor(extract(epoch from v_ent.period_ends_at) * 1000)::bigint;
  end if;

  select exists (
    select 1 from public.pro_access_tokens where user_id = p_user and revoked_at is null
  ) into v_has_token;

  return jsonb_build_object(
    'active', v_active,
    'plan', v_plan,
    'planName', v_plan_name,
    'priceCny', v_price,
    'activeUntil', v_until_iso,
    'activeUntilMs', v_until_ms,
    'periodStart', v_start_iso,
    'periodStartMs', v_start_ms,
    'periodEnd', v_end_iso,
    'periodEndMs', v_end_ms,
    'limits', jsonb_build_object(
      'inputTokens', v_in_limit,
      'outputTokens', v_out_limit,
      'requests', v_req_limit
    ),
    'usage', jsonb_build_object(
      'inputTokens', v_in_used,
      'outputTokens', v_out_used,
      'cachedTokens', v_cached,
      'requests', v_req
    ),
    'remaining', jsonb_build_object(
      'inputTokens', greatest(0, v_in_limit - v_in_used),
      'outputTokens', greatest(0, v_out_limit - v_out_used),
      'requests', greatest(0, v_req_limit - v_req)
    ),
    'hasToken', v_has_token
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- RPC：redeem_pro_code(p_user, p_code) —— 原子兑换
--   成功：{"ok":true,"days":N,"active_until":"...","period_started_at":"...","period_ends_at":"..."}
--   失败：{"ok":false,"error":"invalid"|"expired"|"already_used"}
--   首次/过期后再兑换：开新 30 天周期；有效期内再兑换：顺延周期与有效期，当前用量周期不变。
-- ---------------------------------------------------------------------------

create or replace function public.redeem_pro_code(p_user uuid, p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := now();
  v_code text;
  v_row public.pro_redemption_codes%rowtype;
  v_ent public.pro_entitlements%rowtype;
  v_days integer;
  v_plan text := 'pro_monthly';
  v_period_start timestamptz;
  v_period_end timestamptz;
  v_active_until timestamptz;
begin
  if p_user is null then
    return jsonb_build_object('ok', false, 'error', 'invalid');
  end if;

  v_code := upper(regexp_replace(coalesce(p_code, ''), '\s+', '', 'g'));
  if v_code = '' or length(v_code) > 64 then
    return jsonb_build_object('ok', false, 'error', 'invalid');
  end if;

  -- 锁码行，保证并发兑换只有一次成功。
  select * into v_row from public.pro_redemption_codes where code = v_code for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'invalid');
  end if;
  if v_row.expires_at is not null and v_row.expires_at <= v_now then
    return jsonb_build_object('ok', false, 'error', 'expired');
  end if;
  if v_row.redeemed_count >= v_row.max_redemptions then
    return jsonb_build_object('ok', false, 'error', 'already_used');
  end if;
  v_days := greatest(1, coalesce(v_row.plan_days, 30));

  -- 计划解析：优先 pro_monthly，其次任一启用的计划；没有计划行则拒绝且不消耗兑换码。
  if not exists (select 1 from public.pro_plans where plan = v_plan) then
    select plan into v_plan from public.pro_plans where active order by plan limit 1;
    if v_plan is null then
      return jsonb_build_object('ok', false, 'error', 'invalid');
    end if;
  end if;

  update public.pro_redemption_codes
     set redeemed_count = redeemed_count + 1
   where code = v_code;

  select * into v_ent from public.pro_entitlements where user_id = p_user for update;
  if found then
    if v_ent.active_until > v_now then
      -- 有效期内续期：周期起点不变，周期结束与有效期同时顺延。
      v_plan := v_ent.plan;
      v_period_start := v_ent.period_started_at;
      v_period_end := v_ent.period_ends_at + make_interval(days => v_days);
      v_active_until := v_ent.active_until + make_interval(days => v_days);
      update public.pro_entitlements
         set active_until = v_active_until,
             period_ends_at = v_period_end,
             updated_at = v_now
       where user_id = p_user;
    else
      -- 已过期：重新开一个周期。
      v_period_start := v_now;
      v_period_end := v_now + make_interval(days => v_days);
      v_active_until := v_period_end;
      update public.pro_entitlements
         set plan = v_plan,
             active_until = v_active_until,
             period_started_at = v_period_start,
             period_ends_at = v_period_end,
             updated_at = v_now
       where user_id = p_user;
    end if;
  else
    v_period_start := v_now;
    v_period_end := v_now + make_interval(days => v_days);
    v_active_until := v_period_end;
    insert into public.pro_entitlements (user_id, plan, active_until, period_started_at, period_ends_at)
    values (p_user, v_plan, v_active_until, v_period_start, v_period_end);
  end if;

  -- 确保当前周期的用量行存在（已有则保留累计）。
  insert into public.pro_usage (user_id, period_started_at)
  values (p_user, v_period_start)
  on conflict (user_id, period_started_at) do nothing;

  -- 与 get_pro_status 一致：保留微秒精度，便于调用方把 period_started_at 原样回传给 record_pro_usage。
  return jsonb_build_object(
    'ok', true,
    'days', v_days,
    'active_until', to_char(v_active_until at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"+00:00"'),
    'period_started_at', to_char(v_period_start at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"+00:00"'),
    'period_ends_at', to_char(v_period_end at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"+00:00"')
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- RPC：record_pro_usage(...) —— 原子累加用户周期用量与全局月用量（北京时间 YYYY-MM）
--   参数必须非负；p_requests 为本次计费请求数（成功请求 1）。
-- ---------------------------------------------------------------------------

create or replace function public.record_pro_usage(
  p_user uuid,
  p_period_started_at timestamptz,
  p_input bigint,
  p_output bigint,
  p_cached bigint,
  p_requests integer,
  p_month text
) returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_user is null or p_period_started_at is null then
    raise exception 'record_pro_usage: p_user and p_period_started_at are required' using errcode = '22023';
  end if;
  if p_input is null or p_output is null or p_cached is null or p_requests is null
     or p_input < 0 or p_output < 0 or p_cached < 0 or p_requests < 0 then
    raise exception 'record_pro_usage: token counts and requests must be non-negative' using errcode = '22023';
  end if;
  if p_month is null or p_month !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' then
    raise exception 'record_pro_usage: p_month must be YYYY-MM' using errcode = '22023';
  end if;

  insert into public.pro_usage (user_id, period_started_at, input_tokens, output_tokens, cached_tokens, requests, updated_at)
  values (p_user, p_period_started_at, p_input, p_output, p_cached, p_requests, now())
  on conflict (user_id, period_started_at) do update
    set input_tokens = public.pro_usage.input_tokens + excluded.input_tokens,
        output_tokens = public.pro_usage.output_tokens + excluded.output_tokens,
        cached_tokens = public.pro_usage.cached_tokens + excluded.cached_tokens,
        requests = public.pro_usage.requests + excluded.requests,
        updated_at = now();

  insert into public.pro_global_usage (month, input_tokens, output_tokens, cached_tokens, requests, updated_at)
  values (p_month, p_input, p_output, p_cached, p_requests, now())
  on conflict (month) do update
    set input_tokens = public.pro_global_usage.input_tokens + excluded.input_tokens,
        output_tokens = public.pro_global_usage.output_tokens + excluded.output_tokens,
        cached_tokens = public.pro_global_usage.cached_tokens + excluded.cached_tokens,
        requests = public.pro_global_usage.requests + excluded.requests,
        updated_at = now();
end;
$$;

-- ---------------------------------------------------------------------------
-- RPC：consume_pro_asr_quota(p_user, p_period_started_at, p_limit) —— 原子消耗 1 次语音识别
--   先确保周期用量行存在，再对行加锁（select ... for update），仅当 asr_requests < p_limit 时 +1。
--   成功：{"ok":true,"used":N,"limit":L,"remaining":L-N}
--   用尽：{"ok":false,"used":N,"limit":L,"remaining":0}
--   并发：同一 (user_id, period_started_at) 行锁串行化，配额不会被并发突破。
--   不修改 tokens/requests；requests 由 record_pro_usage 单独 +1（ASR 已接受请求记 1 次）。
-- ---------------------------------------------------------------------------

create or replace function public.consume_pro_asr_quota(
  p_user uuid,
  p_period_started_at timestamptz,
  p_limit integer
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_used integer;
  v_limit integer := p_limit;
begin
  if p_user is null or p_period_started_at is null then
    raise exception 'consume_pro_asr_quota: p_user and p_period_started_at are required' using errcode = '22023';
  end if;
  if p_limit is null or p_limit < 0 then
    raise exception 'consume_pro_asr_quota: p_limit must be >= 0' using errcode = '22023';
  end if;

  insert into public.pro_usage (user_id, period_started_at, asr_requests)
  values (p_user, p_period_started_at, 0)
  on conflict (user_id, period_started_at) do nothing;

  select asr_requests into v_used
    from public.pro_usage
   where user_id = p_user and period_started_at = p_period_started_at
   for update;

  if v_used < v_limit then
    update public.pro_usage
       set asr_requests = asr_requests + 1,
           updated_at = now()
     where user_id = p_user and period_started_at = p_period_started_at
    returning asr_requests into v_used;
    return jsonb_build_object(
      'ok', true,
      'used', v_used,
      'limit', v_limit,
      'remaining', greatest(0, v_limit - v_used)
    );
  end if;

  return jsonb_build_object('ok', false, 'used', v_used, 'limit', v_limit, 'remaining', 0);
end;
$$;

-- ---------------------------------------------------------------------------
-- RPC：issue_pro_token(p_user, p_token_hash) —— 插入令牌并只保留最新 10 个未撤销
--   （旧 token 默认继续有效；第 11 个起自动撤销最旧的未撤销 token）
-- ---------------------------------------------------------------------------

create or replace function public.issue_pro_token(p_user uuid, p_token_hash text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
  v_revoked integer := 0;
begin
  if p_user is null or p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'issue_pro_token: invalid arguments' using errcode = '22023';
  end if;

  insert into public.pro_access_tokens (user_id, token_hash)
  values (p_user, p_token_hash)
  on conflict (token_hash) do nothing
  returning id into v_id;
  if v_id is null then
    raise exception 'issue_pro_token: token hash already exists' using errcode = '23505';
  end if;

  with ranked as (
    select id, row_number() over (order by created_at desc, id desc) as rn
      from public.pro_access_tokens
     where user_id = p_user and revoked_at is null
  )
  update public.pro_access_tokens t
     set revoked_at = now()
    from ranked r
   where t.id = r.id and r.rn > 10;
  get diagnostics v_revoked = row_count;

  return jsonb_build_object('ok', true, 'id', v_id, 'revoked', v_revoked);
end;
$$;

-- ---------------------------------------------------------------------------
-- RPC：authenticate_pro_token(p_token_hash) —— 校验未撤销令牌并更新 last_used_at
-- ---------------------------------------------------------------------------

create or replace function public.authenticate_pro_token(p_token_hash text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('ok', false);
  end if;

  update public.pro_access_tokens
     set last_used_at = now()
   where token_hash = p_token_hash
     and revoked_at is null
  returning user_id into v_user;

  if v_user is null then
    return jsonb_build_object('ok', false);
  end if;
  return jsonb_build_object('ok', true, 'userId', v_user);
end;
$$;

-- ---------------------------------------------------------------------------
-- RPC：get_pro_global_status(p_month) —— 当月全局用量（无行时返回 0）
-- ---------------------------------------------------------------------------

create or replace function public.get_pro_global_status(p_month text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.pro_global_usage%rowtype;
begin
  if p_month is null or p_month !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' then
    return jsonb_build_object('month', p_month, 'inputTokens', 0, 'outputTokens', 0, 'cachedTokens', 0, 'requests', 0);
  end if;
  select * into v_row from public.pro_global_usage where month = p_month;
  if not found then
    return jsonb_build_object('month', p_month, 'inputTokens', 0, 'outputTokens', 0, 'cachedTokens', 0, 'requests', 0);
  end if;
  return jsonb_build_object(
    'month', p_month,
    'inputTokens', v_row.input_tokens,
    'outputTokens', v_row.output_tokens,
    'cachedTokens', v_row.cached_tokens,
    'requests', v_row.requests
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 函数权限：仅 service_role 可执行
-- ---------------------------------------------------------------------------

revoke all on function public.get_pro_status(uuid) from public, anon, authenticated;
grant execute on function public.get_pro_status(uuid) to service_role;

revoke all on function public.redeem_pro_code(uuid, text) from public, anon, authenticated;
grant execute on function public.redeem_pro_code(uuid, text) to service_role;

revoke all on function public.record_pro_usage(uuid, timestamptz, bigint, bigint, bigint, integer, text) from public, anon, authenticated;
grant execute on function public.record_pro_usage(uuid, timestamptz, bigint, bigint, bigint, integer, text) to service_role;

revoke all on function public.consume_pro_asr_quota(uuid, timestamptz, integer) from public, anon, authenticated;
grant execute on function public.consume_pro_asr_quota(uuid, timestamptz, integer) to service_role;

revoke all on function public.issue_pro_token(uuid, text) from public, anon, authenticated;
grant execute on function public.issue_pro_token(uuid, text) to service_role;

revoke all on function public.authenticate_pro_token(text) from public, anon, authenticated;
grant execute on function public.authenticate_pro_token(text) to service_role;

revoke all on function public.get_pro_global_status(text) from public, anon, authenticated;
grant execute on function public.get_pro_global_status(text) to service_role;

comment on table public.pro_plans is 'Lijie Pro plan definitions (limits/price); service_role only';
comment on table public.pro_entitlements is 'Lijie Pro per-user entitlement and 30-day rolling period';
comment on table public.pro_usage is 'Lijie Pro per-user per-period usage counters; input_tokens includes cached tokens; asr_requests counts accepted ASR requests';
comment on column public.pro_usage.asr_requests is 'Accepted Lijie Pro ASR requests in this entitlement period (0..PRO_ASR_PERIOD_LIMIT); service_role only';
comment on table public.pro_global_usage is 'Lijie Pro publisher-wide monthly usage counters (Beijing month YYYY-MM)';
comment on table public.pro_redemption_codes is 'Lijie Pro internal-beta redemption codes (single-use, normalized uppercase)';
comment on table public.pro_access_tokens is 'Lijie Pro client access tokens; SHA-256 hex only, plaintext never stored';
comment on function public.get_pro_status(uuid) is 'Lijie Pro status JSON for pro-account/pro-llm; service_role only';
comment on function public.redeem_pro_code(uuid, text) is 'Atomically redeem a Lijie Pro code and start/extend entitlement; service_role only';
comment on function public.record_pro_usage(uuid, timestamptz, bigint, bigint, bigint, integer, text) is 'Atomically add user+global usage counters; service_role only';
comment on function public.consume_pro_asr_quota(uuid, timestamptz, integer) is 'Atomically consume one Lijie Pro ASR request for the period (row lock; limit enforced in SQL); service_role only';
comment on function public.issue_pro_token(uuid, text) is 'Insert hashed Pro token and revoke oldest beyond 10 active; service_role only';
comment on function public.authenticate_pro_token(text) is 'Resolve active Pro token hash and touch last_used_at; service_role only';
comment on function public.get_pro_global_status(text) is 'Read monthly global Pro usage counters; service_role only';

-- 让 PostgREST 立即看到新表/新函数。
notify pgrst, 'reload schema';

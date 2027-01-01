-- LearnHarness「理阶 Pro」语音识别（ASR）次数迁移（2027-01-01）
--
-- 用途：在已有 Pro 项目上增量启用「每 30 天最多 N 次语音识别」计数（N 由 Edge 环境变量
--       PRO_ASR_PERIOD_LIMIT 决定，默认 300；默认值不写入数据库）。
-- 内容：
--   1) public.pro_usage 新增 asr_requests integer not null default 0（非负检查约束）；
--   2) 新 RPC public.consume_pro_asr_quota(p_user, p_period_started_at, p_limit)；
--   3) 仅授予 service_role（revoke public/anon/authenticated），固定 search_path；
--   4) 列/函数注释与 PostgREST schema 刷新。
-- 不变量：
--   * 幂等、可重复执行；只增列/建/替换函数，不 drop 表、不清空数据、不修改既有
--     tokens/requests 计数，也不触碰 pro_plans / pro_entitlements / free-llm 对象。
--   * get_pro_status 返回结构保持不变（不向客户端暴露剩余语音次数）。
--   * 同文件内容已并入 supabase/pro-proxy.sql（保证全量建库与增量迁移等价）。
--
-- 应用方式（仓库外 pro-admin.mjs，不打印凭据）：
--   node F:\Study\qingxue-work\free-llm\pro-admin.mjs sql F:\Study\learnharness\supabase\pro-asr-quota.sql

-- 1) 列与检查约束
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

-- 2) 原子消耗：行锁 + asr_requests < p_limit 时 +1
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

-- 3) 权限：仅 service_role（Edge Function 通过 service_role 调用）
revoke all on function public.consume_pro_asr_quota(uuid, timestamptz, integer) from public, anon, authenticated;
grant execute on function public.consume_pro_asr_quota(uuid, timestamptz, integer) to service_role;

-- 4) 注释与 schema 刷新
comment on column public.pro_usage.asr_requests is 'Accepted Lijie Pro ASR requests in this entitlement period (0..PRO_ASR_PERIOD_LIMIT); service_role only';
comment on function public.consume_pro_asr_quota(uuid, timestamptz, integer) is 'Atomically consume one Lijie Pro ASR request for the period (row lock; limit enforced in SQL); service_role only';
comment on table public.pro_usage is 'Lijie Pro per-user per-period usage counters; input_tokens includes cached tokens; asr_requests counts accepted ASR requests';

notify pgrst, 'reload schema';

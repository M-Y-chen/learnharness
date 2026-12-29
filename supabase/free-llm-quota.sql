-- LearnHarness 免费体验模型限额（2026-12-29）
-- 只保存加盐哈希 bucket 与计数；不保存原始安装 ID / IP / 对话内容。
-- 只有 service_role（Edge Function）可读写；客户端 anon/authenticated 无权限。

create table if not exists public.free_llm_usage (
  bucket text primary key,
  day date not null,
  count integer not null default 0,
  updated_at timestamptz not null default now()
);

create index if not exists free_llm_usage_day_idx on public.free_llm_usage (day);

alter table public.free_llm_usage enable row level security;
revoke all on table public.free_llm_usage from anon, authenticated;
grant all on table public.free_llm_usage to service_role;

create or replace function public.consume_free_llm_quota(
  p_day date,
  p_device text,
  p_ip text,
  p_device_limit integer,
  p_ip_limit integer,
  p_global_limit integer
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_device int;
  v_ip int;
  v_global int;
  v_device_bucket text := 'd:' || p_device || ':' || p_day::text;
  v_ip_bucket text := 'ip:' || p_ip || ':' || p_day::text;
  v_global_bucket text := 'g:' || p_day::text;
begin
  if p_day is null or p_device is null or p_ip is null
     or p_device_limit is null or p_ip_limit is null or p_global_limit is null
     or p_device_limit < 1 or p_ip_limit < 1 or p_global_limit < 1 then
    return jsonb_build_object('allowed', false, 'scope', 'invalid');
  end if;

  -- 机会式清理 7 天前计数，限制长期数据量。
  delete from public.free_llm_usage where day < p_day - 7;

  insert into public.free_llm_usage (bucket, day, count, updated_at)
  values (v_device_bucket, p_day, 1, now())
  on conflict (bucket) do update
    set count = public.free_llm_usage.count + 1, updated_at = now()
    where public.free_llm_usage.count < p_device_limit
  returning count into v_device;
  if v_device is null then
    return jsonb_build_object('allowed', false, 'scope', 'device', 'deviceLimit', p_device_limit);
  end if;

  insert into public.free_llm_usage (bucket, day, count, updated_at)
  values (v_ip_bucket, p_day, 1, now())
  on conflict (bucket) do update
    set count = public.free_llm_usage.count + 1, updated_at = now()
    where public.free_llm_usage.count < p_ip_limit
  returning count into v_ip;
  if v_ip is null then
    return jsonb_build_object('allowed', false, 'scope', 'ip', 'ipLimit', p_ip_limit);
  end if;

  insert into public.free_llm_usage (bucket, day, count, updated_at)
  values (v_global_bucket, p_day, 1, now())
  on conflict (bucket) do update
    set count = public.free_llm_usage.count + 1, updated_at = now()
    where public.free_llm_usage.count < p_global_limit
  returning count into v_global;
  if v_global is null then
    return jsonb_build_object('allowed', false, 'scope', 'global', 'globalLimit', p_global_limit);
  end if;

  return jsonb_build_object(
    'allowed', true,
    'device', v_device,
    'ip', v_ip,
    'global', v_global,
    'deviceLimit', p_device_limit,
    'ipLimit', p_ip_limit,
    'globalLimit', p_global_limit
  );
end;
$$;

revoke all on function public.consume_free_llm_quota(date, text, text, integer, integer, integer) from public, anon, authenticated;
grant execute on function public.consume_free_llm_quota(date, text, text, integer, integer, integer) to service_role;

comment on table public.free_llm_usage is 'LearnHarness free LLM anonymous daily quota counters (hashed buckets only; 7-day cleanup)';
comment on function public.consume_free_llm_quota is 'Atomically consume free LLM daily quota for device/IP/global buckets; service_role only';

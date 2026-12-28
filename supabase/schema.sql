-- ============================================================================
-- LearnHarness 非官方二创版 — 账号云同步后端 schema (v1)
-- ============================================================================
-- 用法：Supabase 控制台 → SQL Editor → New query → 全文粘贴本文件 → Run。
-- 本文件可重复执行（幂等）；重复执行不会清空数据。
--
-- 面向：你自己 / 少数朋友的 Supabase 免费档项目。客户端只需要
--   Project URL + publishable/anon key；绝不需要、也不要提供任何服务端特权密钥
--   或数据库密码。
--
-- 内容：
--   1. public.profiles      账号资料（昵称等），每个 auth 用户一行
--   2. public.sync_records  同步记录（LWW：client_updated_at 较新者胜）
--   3. RLS 策略             每个用户只能读写自己的行
--   4. 触发器               注册自动建 profile；server_updated_at/updated_at 统一 now()
--   5. RPC push_sync_records 批量 LWW upsert，返回输入键对应的当前行
--   6. 索引与权限           authenticated 最小权限；anon/public 无权限
--
-- 不包含、也永远不要放进客户端或本文件的东西：任何服务端特权密钥、数据库密码。
-- 本文件只使用 anon / authenticated 两个公开角色，不授予任何服务端特权角色。
--
-- 时间约定：client_updated_at 必须是带时区的 ISO-8601 字符串，推荐 UTC：
--   2026-12-27T15:04:05.123Z  或  2026-12-27T23:04:05.123+08:00
-- 服务端按“时刻”比较；相等时来者覆盖（>=）。
-- ============================================================================


-- ----------------------------------------------------------------------------
-- 0. 前置检查：必需的角色/schema 由 Supabase 提供
-- ----------------------------------------------------------------------------
-- anon / authenticated 是 Supabase 内置角色；auth.users / auth.uid() 来自
-- Supabase Auth。若这里报 role "anon" does not exist，说明不是 Supabase 项目
-- 的 SQL Editor（或项目异常），请回到 docs/account-sync-setup.md 重新创建项目。

do $$
begin
	if not exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
		raise exception 'role "anon" does not exist — run this file in a Supabase project SQL Editor';
	end if;
	if not exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
		raise exception 'role "authenticated" does not exist — run this file in a Supabase project SQL Editor';
	end if;
	if to_regclass('auth.users') is null then
		raise exception 'auth.users does not exist — run this file in a Supabase project SQL Editor';
	end if;
end
$$;


-- ----------------------------------------------------------------------------
-- 1. public.profiles — 账号资料
-- ----------------------------------------------------------------------------
create table if not exists public.profiles (
	id uuid primary key references auth.users (id) on delete cascade,
	email text,
	display_name text not null default '',
	created_at timestamptz not null default pg_catalog.now(),
	updated_at timestamptz not null default pg_catalog.now()
);

comment on table public.profiles is
	'LearnHarness 非官方二创版账号资料：每个 auth.users 一行，由 on_auth_user_created 触发器自动创建。用户只能读写自己的行。';
comment on column public.profiles.id is '与 auth.users.id 相同；RLS 以 auth.uid() 绑定。';
comment on column public.profiles.email is '注册时的邮箱快照（展示用）；权威邮箱以 /auth/v1/user 为准。';
comment on column public.profiles.display_name is '昵称；注册时取 raw_user_meta_data.display_name，缺省取邮箱 @ 前部分。';
comment on column public.profiles.updated_at is '由 profiles_before_write 触发器统一写为 now()。';

-- 兼容“表已存在但由更早草案创建”的情况：补齐可能缺失的列（幂等）。
alter table public.profiles add column if not exists email text;
alter table public.profiles add column if not exists display_name text not null default '';
alter table public.profiles add column if not exists created_at timestamptz not null default pg_catalog.now();
alter table public.profiles add column if not exists updated_at timestamptz not null default pg_catalog.now();


-- ----------------------------------------------------------------------------
-- 2. public.sync_records — 同步记录（每个用户、每个集合、每个 record_id 一行）
-- ----------------------------------------------------------------------------
create table if not exists public.sync_records (
	user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
	collection text not null,
	record_id text not null,
	payload jsonb,
	deleted boolean not null default false,
	client_updated_at timestamptz not null,
	server_updated_at timestamptz not null default pg_catalog.now(),
	constraint sync_records_pkey primary key (user_id, collection, record_id),
	constraint sync_records_collection_check check (
		pg_catalog.char_length(collection) between 1 and 100
		and pg_catalog.btrim(collection) <> ''
	),
	constraint sync_records_record_id_check check (
		pg_catalog.char_length(record_id) between 1 and 512
		and pg_catalog.btrim(record_id) <> ''
	),
	constraint sync_records_tombstone_payload_check check (
		(deleted = true and payload is null)
		or (deleted = false and payload is not null)
	)
);

comment on table public.sync_records is
	'LearnHarness 非官方二创版同步记录：按 (user_id, collection, record_id) 唯一；LWW 以 client_updated_at 比较，服务端时间只用于诊断。删除用 deleted=true 的 tombstone，不物理删除。';
comment on column public.sync_records.user_id is '记录所属用户；默认 auth.uid()，RLS 强制 user_id = auth.uid()。';
comment on column public.sync_records.collection is '同步集合：desktop.chat / desktop.settings / desktop.graph / android.session / android.note / android.settings / shared.conversation / account.secrets 等。';
comment on column public.sync_records.record_id is '集合内记录 id：chat.id / session.id / note.id / settings / 相对路径 / canonical id 等。';
comment on column public.sync_records.payload is '记录内容（JSON）；tombstone 时强制为 NULL。';
comment on column public.sync_records.deleted is 'tombstone 标记；删除记录时由客户端置 true。';
comment on column public.sync_records.client_updated_at is '客户端记录更新时间（LWW 比较依据）；必须带时区的 ISO-8601 字符串。';
comment on column public.sync_records.server_updated_at is '服务端写入时间；由触发器强制 now()，客户端不要依赖它做 LWW。';

-- 兼容“表已存在但由更早草案创建”的情况：补齐可能缺失的列（幂等）。
alter table public.sync_records add column if not exists payload jsonb;
alter table public.sync_records add column if not exists deleted boolean not null default false;
alter table public.sync_records add column if not exists client_updated_at timestamptz;
alter table public.sync_records add column if not exists server_updated_at timestamptz not null default pg_catalog.now();

-- 补约束（仅在缺失时添加；重复执行不会重复添加）。
do $$
begin
	if not exists (
		select 1 from pg_catalog.pg_constraint
		where conname = 'sync_records_collection_check'
			and conrelid = 'public.sync_records'::regclass
	) then
		alter table public.sync_records
			add constraint sync_records_collection_check check (
				pg_catalog.char_length(collection) between 1 and 100
				and pg_catalog.btrim(collection) <> ''
			);
	end if;
	if not exists (
		select 1 from pg_catalog.pg_constraint
		where conname = 'sync_records_record_id_check'
			and conrelid = 'public.sync_records'::regclass
	) then
		alter table public.sync_records
			add constraint sync_records_record_id_check check (
				pg_catalog.char_length(record_id) between 1 and 512
				and pg_catalog.btrim(record_id) <> ''
			);
	end if;
	if not exists (
		select 1 from pg_catalog.pg_constraint
		where conname = 'sync_records_tombstone_payload_check'
			and conrelid = 'public.sync_records'::regclass
	) then
		alter table public.sync_records
			add constraint sync_records_tombstone_payload_check check (
				(deleted = true and payload is null)
				or (deleted = false and payload is not null)
			);
	end if;
end
$$;


-- ----------------------------------------------------------------------------
-- 3. 索引
-- ----------------------------------------------------------------------------
-- 拉取按 (user_id, collection) 过滤；主键已覆盖 (user_id, collection, record_id)。
create index if not exists sync_records_user_collection_idx
	on public.sync_records (user_id, collection);


-- ----------------------------------------------------------------------------
-- 4. 触发器
-- ----------------------------------------------------------------------------

-- 4.1 新用户注册 → 自动建 profile
--     SECURITY DEFINER：以脚本执行者（Supabase SQL Editor 的 postgres）身份写入，
--     不受 profiles 的 RLS 限制；固定 search_path 防注入；只做这一件事。
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_email text;
	v_display_name text;
begin
	v_email := new.email;
	v_display_name := pg_catalog.btrim(coalesce(new.raw_user_meta_data ->> 'display_name', ''));
	if v_display_name = '' then
		v_display_name := pg_catalog.split_part(coalesce(v_email, ''), '@', 1);
	end if;
	-- 只做长度保护（与客户端昵称上限一致：100 字符），不改变正常输入。
	v_display_name := pg_catalog.left(v_display_name, 100);

	insert into public.profiles (id, email, display_name)
	values (new.id, v_email, v_display_name)
	on conflict (id) do nothing;

	return new;
end;
$$;

comment on function public.handle_new_user() is
	'after insert on auth.users：自动创建 public.profiles 行；昵称取 raw_user_meta_data.display_name，缺省取邮箱 @ 前部分。SECURITY DEFINER，固定 search_path。';

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
	after insert on auth.users
	for each row
	execute function public.handle_new_user();


-- 4.2 profiles：更新时强制 updated_at=now()，并冻结 id/created_at（客户端不能篡改）。
create or replace function public.profiles_before_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
	if tg_op = 'UPDATE' then
		new.id := old.id;
		new.created_at := old.created_at;
	end if;
	new.updated_at := pg_catalog.now();
	return new;
end;
$$;

comment on function public.profiles_before_write() is
	'BEFORE INSERT OR UPDATE on public.profiles：updated_at=now()；更新时冻结 id 与 created_at。';

drop trigger if exists profiles_before_write on public.profiles;
create trigger profiles_before_write
	before insert or update on public.profiles
	for each row
	execute function public.profiles_before_write();


-- 4.3 sync_records：统一 server_updated_at=now()；规范化 tombstone（deleted=true ⇒ payload=NULL）；
--     INSERT 时若未显式给 user_id，则回落到 auth.uid()（与列默认值一致）。
--     注意：该触发器不实现 LWW；LWW 由 push_sync_records 的 ON CONFLICT ... WHERE 完成。
--     直接写表不是受支持的写路径（见 docs/account-sync-architecture.md）。
create or replace function public.sync_records_before_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
	if tg_op = 'INSERT' then
		new.user_id := coalesce(new.user_id, auth.uid());
	end if;
	if new.deleted then
		new.payload := null;
	end if;
	new.server_updated_at := pg_catalog.now();
	return new;
end;
$$;

comment on function public.sync_records_before_write() is
	'BEFORE INSERT OR UPDATE on public.sync_records：server_updated_at=now()；deleted=true 时 payload=NULL；INSERT 时 user_id 缺省回落 auth.uid()。';

drop trigger if exists sync_records_before_write on public.sync_records;
create trigger sync_records_before_write
	before insert or update on public.sync_records
	for each row
	execute function public.sync_records_before_write();


-- ----------------------------------------------------------------------------
-- 5. RPC：public.push_sync_records(p_records jsonb)
-- ----------------------------------------------------------------------------
-- 输入：p_records = [{ collection, record_id, payload, deleted, client_updated_at }, ...]
--   - 必须已登录（auth.uid() 非空）。
--   - 单次最多 500 条；重复键按数组顺序逐条 LWW。
--   - collection: 非空字符串，≤100 字符；record_id: 非空字符串，≤512 字符。
--   - deleted 缺省/ null 视为 false；true 时 payload 被忽略并强制为 NULL。
--   - deleted=false 时 payload 必须存在且不为 JSON null。
--   - client_updated_at: 带时区的 ISO-8601 字符串（推荐 Z），不接受 infinity。
-- 规则（LWW）：
--   - 新记录：插入。
--   - 冲突：仅当 excluded.client_updated_at >= 现有 client_updated_at 才覆盖
--     payload / deleted / client_updated_at / server_updated_at。
--     （相等时来者覆盖；较旧的推送被拒绝，保留远端较新行。）
-- 返回：本次输入键（去重后）对应的当前行，按 collection, record_id 排序；
--   包含“因远端较新而被拒绝”的键所保留的远端行。客户端应以返回值/后续拉取为准。
-- 权限：SECURITY INVOKER（以调用者 authenticated 身份执行，受 RLS 约束）；
--   仅 authenticated 可执行；anon/public 已撤销 EXECUTE。
-- 原子性：单次调用是一个语句；任何一条校验失败则整批回滚（客户端修正后重试）。
-- ----------------------------------------------------------------------------
create or replace function public.push_sync_records(p_records jsonb)
returns setof public.sync_records
language plpgsql
security invoker
set search_path = ''
as $$
declare
	v_uid uuid := auth.uid();
	v_count integer;
	v_index integer;
	v_rec jsonb;
	v_collection text;
	v_record_id text;
	v_payload jsonb;
	v_deleted boolean;
	v_client_updated_at timestamptz;
	v_label text;
begin
	if v_uid is null then
		raise exception 'not_authenticated: sign in before pushing sync records'
			using errcode = '28000';
	end if;

	if p_records is null or pg_catalog.jsonb_typeof(p_records) <> 'array' then
		raise exception 'invalid_argument: p_records must be a JSON array'
			using errcode = '22023';
	end if;

	v_count := pg_catalog.jsonb_array_length(p_records);
	if v_count = 0 then
		return;
	end if;
	if v_count > 500 then
		raise exception 'invalid_argument: too many records in one push (% > 500); split into batches of at most 500', v_count
			using errcode = '22023';
	end if;

	for v_index in 0 .. (v_count - 1) loop
		v_rec := p_records -> v_index;
		v_label := 'p_records[' || v_index || ']';

		if pg_catalog.jsonb_typeof(v_rec) <> 'object' then
			raise exception 'invalid_argument: % must be a JSON object', v_label
				using errcode = '22023';
		end if;

		-- collection
		if not (v_rec ? 'collection') or pg_catalog.jsonb_typeof(v_rec -> 'collection') <> 'string' then
			raise exception 'invalid_argument: %.collection must be a non-empty string', v_label
				using errcode = '22023';
		end if;
		v_collection := v_rec ->> 'collection';
		if pg_catalog.char_length(pg_catalog.btrim(v_collection)) = 0 then
			raise exception 'invalid_argument: %.collection must be a non-empty string', v_label
				using errcode = '22023';
		end if;
		if pg_catalog.char_length(v_collection) > 100 then
			raise exception 'invalid_argument: %.collection is too long (max 100 characters)', v_label
				using errcode = '22023';
		end if;

		-- record_id
		if not (v_rec ? 'record_id') or pg_catalog.jsonb_typeof(v_rec -> 'record_id') <> 'string' then
			raise exception 'invalid_argument: %.record_id must be a non-empty string', v_label
				using errcode = '22023';
		end if;
		v_record_id := v_rec ->> 'record_id';
		if pg_catalog.char_length(pg_catalog.btrim(v_record_id)) = 0 then
			raise exception 'invalid_argument: %.record_id must be a non-empty string', v_label
				using errcode = '22023';
		end if;
		if pg_catalog.char_length(v_record_id) > 512 then
			raise exception 'invalid_argument: %.record_id is too long (max 512 characters)', v_label
				using errcode = '22023';
		end if;

		-- deleted
		if not (v_rec ? 'deleted') or pg_catalog.jsonb_typeof(v_rec -> 'deleted') = 'null' then
			v_deleted := false;
		elsif pg_catalog.jsonb_typeof(v_rec -> 'deleted') = 'boolean' then
			v_deleted := (v_rec ->> 'deleted')::boolean;
		else
			raise exception 'invalid_argument: %.deleted must be a boolean', v_label
				using errcode = '22023';
		end if;

		-- payload
		if v_deleted then
			v_payload := null;
		else
			if not (v_rec ? 'payload') or pg_catalog.jsonb_typeof(v_rec -> 'payload') = 'null' then
				raise exception 'invalid_argument: %.payload is required when deleted is false', v_label
					using errcode = '22023';
			end if;
			v_payload := v_rec -> 'payload';
		end if;

		-- client_updated_at：要求带时区的 ISO-8601，避免依赖数据库时区
		if not (v_rec ? 'client_updated_at') or pg_catalog.jsonb_typeof(v_rec -> 'client_updated_at') <> 'string' then
			raise exception 'invalid_argument: %.client_updated_at must be an ISO-8601 timestamp string with timezone (e.g. 2026-12-27T15:04:05.123Z)', v_label
				using errcode = '22023';
		end if;
		if (v_rec ->> 'client_updated_at') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?(Z|[+-][0-9]{2}:[0-9]{2})$' then
			raise exception 'invalid_argument: %.client_updated_at must be an ISO-8601 timestamp string with timezone (e.g. 2026-12-27T15:04:05.123Z)', v_label
				using errcode = '22023';
		end if;
		begin
			v_client_updated_at := (v_rec ->> 'client_updated_at')::timestamptz;
		exception when others then
			raise exception 'invalid_argument: %.client_updated_at is not a valid timestamp', v_label
				using errcode = '22023';
		end;
		if v_client_updated_at = 'infinity'::timestamptz or v_client_updated_at = '-infinity'::timestamptz then
			raise exception 'invalid_argument: %.client_updated_at must be a finite timestamp', v_label
				using errcode = '22023';
		end if;

		-- LWW upsert：新纪录插入；冲突时只有来者不旧于现有才覆盖。
		insert into public.sync_records as sr (
			user_id, collection, record_id, payload, deleted, client_updated_at, server_updated_at
		)
		values (
			v_uid, v_collection, v_record_id, v_payload, v_deleted, v_client_updated_at, pg_catalog.now()
		)
		on conflict (user_id, collection, record_id) do update
			set payload = excluded.payload,
				deleted = excluded.deleted,
				client_updated_at = excluded.client_updated_at,
				server_updated_at = pg_catalog.now()
			where excluded.client_updated_at >= sr.client_updated_at;
	end loop;

	-- 返回本次输入键（去重）对应的当前行；包含被 LWW 拒绝而保留的远端较新行。
	return query
	select s.*
	from public.sync_records s
	join (
		select distinct
			elem.value ->> 'collection' as collection,
			elem.value ->> 'record_id' as record_id
		from pg_catalog.jsonb_array_elements(p_records) as elem (value)
	) k
		on k.collection = s.collection
		and k.record_id = s.record_id
	where s.user_id = v_uid
	order by s.collection, s.record_id;
end;
$$;

comment on function public.push_sync_records(jsonb) is
	'批量同步推送：对每条记录按 client_updated_at 做 LWW upsert（相等时来者覆盖），返回本次输入键对应的当前行（含被拒绝而保留的远端较新行）。仅 authenticated 可执行；单次最多 500 条。';


-- ----------------------------------------------------------------------------
-- 6. 行级安全（RLS）
-- ----------------------------------------------------------------------------
alter table public.profiles enable row level security;
alter table public.sync_records enable row level security;

-- 6.1 profiles：只能 select / insert / update 自己的行；不授予 delete。
drop policy if exists "profiles_select_own" on public.profiles;
create policy "profiles_select_own"
	on public.profiles
	for select
	to authenticated
	using (id = (select auth.uid()));

drop policy if exists "profiles_insert_own" on public.profiles;
create policy "profiles_insert_own"
	on public.profiles
	for insert
	to authenticated
	with check (id = (select auth.uid()));

drop policy if exists "profiles_update_own" on public.profiles;
create policy "profiles_update_own"
	on public.profiles
	for update
	to authenticated
	using (id = (select auth.uid()))
	with check (id = (select auth.uid()));

-- 6.2 sync_records：只能 select / insert / update 自己的行；不授予 delete，也不建 delete 策略。
drop policy if exists "sync_records_select_own" on public.sync_records;
create policy "sync_records_select_own"
	on public.sync_records
	for select
	to authenticated
	using (user_id = (select auth.uid()));

drop policy if exists "sync_records_insert_own" on public.sync_records;
create policy "sync_records_insert_own"
	on public.sync_records
	for insert
	to authenticated
	with check (user_id = (select auth.uid()));

drop policy if exists "sync_records_update_own" on public.sync_records;
create policy "sync_records_update_own"
	on public.sync_records
	for update
	to authenticated
	using (user_id = (select auth.uid()))
	with check (user_id = (select auth.uid()));


-- ----------------------------------------------------------------------------
-- 7. 权限（最小权限；幂等）
-- ----------------------------------------------------------------------------
-- 先收回 public/anon/authenticated 在两张表上的全部权限，再只授予需要的。
-- （Supabase 默认会给 anon/authenticated 授 ALL，这里显式收紧；不触碰任何
--  服务端特权角色的权限，本文件也不依赖它们。）
revoke all on table public.profiles from public, anon, authenticated;
revoke all on table public.sync_records from public, anon, authenticated;

grant select, insert, update on table public.profiles to authenticated;
grant select, insert, update on table public.sync_records to authenticated;
-- 注意：没有 delete / truncate / references / trigger 权限。
-- 删除记录 = 推送 deleted=true 的 tombstone；删除账号由 Supabase Auth 触发级联。

-- RPC：只有已登录用户（authenticated）可执行；anon / public 不可。
revoke all on function public.push_sync_records(jsonb) from public, anon, authenticated;
grant execute on function public.push_sync_records(jsonb) to authenticated;

-- 触发器函数只由触发器内部调用，不给任何客户端角色 EXECUTE。
revoke all on function public.handle_new_user() from public, anon, authenticated;
revoke all on function public.profiles_before_write() from public, anon, authenticated;
revoke all on function public.sync_records_before_write() from public, anon, authenticated;

grant usage on schema public to authenticated;

-- 让 PostgREST 尽快刷新 schema 缓存（新函数/表生效）。
notify pgrst, 'reload schema';


-- ============================================================================
-- 完成。验证建议（SQL Editor 里可执行）：
--   select tablename, rowsecurity from pg_tables where schemaname='public'
--     and tablename in ('profiles','sync_records');            -- 两行都应 true
--   select policyname, cmd, roles from pg_policies
--     where schemaname='public' and tablename in ('profiles','sync_records');
--   select proname, prosecdef from pg_proc
--     where pronamespace='public'::regnamespace and proname like '%sync%' or proname='handle_new_user';
--   select has_table_privilege('authenticated','public.sync_records','SELECT') as can_select,
--          has_table_privilege('authenticated','public.sync_records','DELETE') as can_delete,  -- true, false
--          has_function_privilege('anon','public.push_sync_records(jsonb)','EXECUTE') as anon_can_push; -- false
-- 完整 RLS / LWW 自动化测试见 supabase/tests/；手工 A/B 账号验证见 docs/account-sync-setup.md。
-- ============================================================================

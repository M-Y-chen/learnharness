# LearnHarness 非官方二创版 账号云同步：创建你自己的 Supabase 项目（非技术版）

> 适用：你想用「LearnHarness 非官方二创版」的账号登录与云同步，自己注册并持有一个 Supabase 项目；面向你自己和少数朋友使用。
> 预计用时：15–25 分钟。不需要写代码，只需要复制/粘贴两样东西和一段 SQL。
> Supabase 控制台是英文界面，且会不定期改版；本文按 **2026-12** 的界面撰写，按钮名称/位置可能略有变化，按含义找到对应项即可。

## 先看这三件事（安全提醒）

1. **你只需要把这两样东西交给帮你构建/安装应用的人（或填进应用的配置）**：
   - **Project URL**：形如 `https://abcdefghijklm.supabase.co`（公开地址）
   - **Publishable key**：形如 `sb_publishable_xxxxxxxx...`（公开密钥；旧项目也可以用它下面的 **anon** key）
2. **绝对不要提供、复制、截图或发到聊天群里的**：
   - `sb_secret_...`（Secret key）
   - `service_role` key（旧版的长串 `eyJ...`）
   - 数据库密码（Database password）
   - 你的 Supabase 登录密码
   这些是「管理员钥匙」，拿到的人可以绕过所有保护读取/修改所有人的云端数据。应用只需要上面的 **URL + publishable/anon key**，永远不需要管理员钥匙。
3. **publishable/anon key 本来就会写进应用里，可以被别人看到**，它不是秘密；真正保护每个人数据的是我们安装的 RLS（行级安全）规则。**不要关闭 RLS，也不要把表改成公开**。

> 云端会保存：会话内容（学习记录）、非敏感设置、桌面知识图谱文本、云端只读会话、昵称/邮箱；**API Key 只保存端到端加密后的密文**（口令只在你/朋友的设备上，不发送到 Supabase）。因为项目是你自己的，**你作为项目所有者**在 Supabase 后台能看到除 API Key 明文以外的云端数据；请只邀请你信任的朋友使用同一个项目（或让他们各自建项目）。

---

## 第 1 步：注册 Supabase 并创建项目

1. 打开 <https://supabase.com/dashboard>，用 GitHub 账号或邮箱注册/登录 Supabase。
2. 点击 **New project**（新项目）。
   - **Organization**：没有就按提示新建一个（名字随意）。
   - **Project name**：例如 `qingxue`（随意）。
   - **Database password**：点 **Generate a password** 生成一个强密码，**立刻保存到你的密码管理器**。这个密码只有你（管理员）需要，**不要发给应用、不要发给朋友、不要发到聊天里**。以后用 Supabase CLI 导出备份时才可能用到。
   - **Region（地区）**：Supabase 没有中国大陆节点。给中国大陆用户使用，建议选离你/朋友较近的：
     - **Southeast Asia (Singapore)** — 新加坡 `ap-southeast-1`（华南/华东常见选择）
     - **Northeast Asia (Tokyo)** — 东京 `ap-northeast-1`（北方常见选择）
     - 以创建页面实际可选地区为准；**创建后地区不能直接改**，想换地区需要新建项目并迁移数据。
   - **Pricing plan**：选 **Free**（免费档）。
3. 点 **Create new project**，等待 1–2 分钟完成初始化。
4. 免费档说明（官方 2026-12 信息，可能变化，以 [定价页](https://supabase.com/pricing) 为准）：
   - 最多 **2 个活跃的免费项目**；**500 MB 数据库**；**50,000 月活用户**；共享 CPU / 500 MB 内存；没有中国大陆地区。
   - **7 天低活跃会被暂停**（打开 Dashboard 或应用有真实请求通常算活跃）。暂停后数据保留，在 Dashboard 选中项目点 **Resume project** 即可恢复；**暂停后 1 年内可恢复**。
   - 免费档**没有自动每日备份**；重要数据请依赖本机数据（本二创版是本地优先），并定期手动导出（见「常见问题」）。如需自动备份/不暂停，可升级 Pro（约 $25/月起）。

> 早期只给自己和几个朋友用，Free 档足够；等数据量变大或需要稳定在线再考虑升级。

---

## 第 2 步：复制 Project URL 和 Publishable key

在项目 Dashboard 中：

### 2.1 Project URL（项目地址）

- 最方便：点 Dashboard 顶部的 **Connect** 按钮，弹窗里能直接看到 **Project URL** 和 **API key(s)**（不同版本弹窗内容略有不同）。
- 或左侧 **Integrations → Data API**（旧版界面：**Project Settings → Data API**）→ 复制 **Project URL**，形如 `https://<一串字母>.supabase.co`。
- 如果看到的是 `https://<ref>.supabase.co/rest/v1/`，去掉末尾的 `/rest/v1/`，应用只需要 `https://<ref>.supabase.co`。

### 2.2 Publishable key（公开密钥）

1. 左侧 **Settings → API Keys**（设置 → API 密钥）。
2. 选择 **Publishable and secret API keys** 标签页，复制 **Publishable key**，形如 `sb_publishable_...`。
   - 较老的项目若还没有这类 key，会出现 **Create new API keys** 按钮：点它创建即可（会同时生成 publishable 和 secret 两把；**只要复制 publishable**）。
   - 也可以切到 **Legacy API keys** 标签页，复制 **anon** key（长串 `eyJ...`）。应用两种都支持；优先用 publishable。
3. 复制时注意：**不要**复制同一页面里的 **Secret key**（`sb_secret_...`）或旧版的 `service_role`。
4. 把 **Project URL** 和 **Publishable key** 放到安全的地方（密码管理器/加密笔记），稍后交给构建者或填入应用配置。**不要**把 Secret key 或数据库密码一起交出去。

> 说明：Publishable/anon key 权限很低，只按 RLS 访问数据；即使泄露，别人也无法读取你的账号数据（除非他们知道某个账号的邮箱+密码）。如果以后想轮换，在 Settings → API Keys 里禁用旧 key/创建新 key，并更新应用构建即可。

---

## 第 3 步：关闭邮件验证（Confirm email），保持允许注册

本二创版本期面向你自己和少数朋友：注册后**不需要点邮件验证链接**，直接登录。也因此**不需要配置发邮件服务**。

1. 左侧进入 **Authentication → Sign In / Providers**（旧版：**Authentication → Providers**）。
2. 找到 **Email** 提供方并展开：
   - 确认 **Enable email provider**（启用邮箱登录）处于 **开启** 状态。
   - 把 **Confirm email**（确认邮箱）开关 **关闭（OFF）**。
   - 确认 **Allow new users to sign up**（允许新用户注册）处于 **开启** 状态。这个开关可能就在 Email 面板里，也可能在 **Authentication → User Signups / Settings** 等相邻位置；不同版本位置略有差异，找到同名开关即可。
   - 如果看到 **Secure email change** 之类的其他选项可以不动；不要开启需要发邮件的验证/魔法链接流程。
3. 点击 **Save**（保存）。

**判断是否成功**：在应用里注册一个新账号，如果注册后直接进入已登录状态，就是成功了。如果应用提示「请检查邮箱/账号未验证」，说明 Confirm email 还开着，回到本步关闭并保存后重试（已注册但未验证的测试账号可到 **Authentication → Users** 里删除后重新注册，或手动确认）。

> 若你在界面里找不到 Confirm email：它一定在 **Authentication → Sign In / Providers → Email**（某些旧版在 **Authentication → Providers → Email** 或 **Project Settings → Authentication**）。可用 Dashboard 顶部搜索框搜 `Confirm email`。

---

## 第 4 步：执行数据库脚本（一次性）

这一步会在项目里创建同步所需的表、权限和安全规则。

1. 左侧进入 **Database → SQL Editor**（旧版：**SQL Editor**）。
2. 点 **New query**（新建查询）。
3. 用文本编辑器打开仓库里的 [`supabase/schema.sql`](../supabase/schema.sql)（或向构建者索要这个文件），**全选 → 复制 → 粘贴**到 SQL Editor。
   - 文件很长、包含中文注释，这是正常的；请确保**从头到尾完整粘贴**（不要只复制一半）。
4. 点 **Run**（运行，或按 Ctrl+Enter）。
5. 看到 **Success. No rows returned** 即成功。脚本末尾会刷新接口缓存，稍等几秒即可使用。

**说明与注意**：
- 这段 SQL 是**幂等**的：以后升级版本时**可以放心重复执行**，不会清空已有数据，也不会重复创建规则；应用升级若要求重跑，直接再粘贴运行一次即可。
- 请在**正确项目的 SQL Editor** 里执行；不要用其他数据库客户端以奇怪的身份执行。若报错 `role "anon" does not exist` / `auth.users does not exist`，通常是不在项目的 SQL Editor 或项目还没初始化好。
- 脚本里**不包含任何密钥**，也不引用管理员角色；它只允许已登录用户读写**自己**的行。

### 自检（可选，在 SQL Editor 新建查询运行）

```sql
-- 1) 两张表都应开启 RLS：期望两行都是 true
select tablename, rowsecurity
from pg_tables
where schemaname = 'public' and tablename in ('profiles', 'sync_records');

-- 2) 应有 6 条安全策略（profiles 3 条 + sync_records 3 条）
select count(*) as policy_count
from pg_policies
where schemaname = 'public' and tablename in ('profiles', 'sync_records');

-- 3) 期望：true / false / false
select has_table_privilege('authenticated','public.sync_records','SELECT') as logged_in_can_read,
       has_table_privilege('authenticated','public.sync_records','DELETE') as logged_in_can_delete,
       has_function_privilege('anon','public.push_sync_records(jsonb)','EXECUTE') as anonymous_can_push;
```

更完整的技术校验见 [`supabase/README.md`](../supabase/README.md) 与 [`docs/account-sync-architecture.md`](../docs/account-sync-architecture.md)。

---

## 第 5 步：用两个测试账号验收

准备两个测试邮箱。关闭 Confirm email 后邮箱**不需要真实收信**，但仍要格式合法；推荐用你自己的邮箱加别名，避免占用别人邮箱，例如：
- 账号 A：`你的邮箱+qingxue-a@…`（如 Gmail 的 `+` 别名）
- 账号 B：`你的邮箱+qingxue-b@…`
- 如果邮箱服务不支持 `+`，也可用 `qingxue-test-a@example.com` / `qingxue-test-b@example.com`（`example.com` 是保留示例域名，确认邮件关闭时仅作为账号名使用）。

密码请设置得强一些（至少 8 位，字母+数字/符号；具体下限以 Supabase 项目设置为准，默认最低 6 位），**不要与 Supabase 管理员密码相同**，也不要写进聊天/截图。

### 5.1 最少验收（单机/两机均可）

登录应用（需要构建时已内置你第 2 步的 URL + publishable key）：

1. **注册 A**：应用内「账号与同步」→ 注册 → 填邮箱、密码、昵称。应直接登录成功，显示昵称。
2. **同步 A**：点「立即同步」或等待自动同步，状态应显示成功与最后同步时间。
3. **写入数据**：在 A 里新建/修改一个会话、保存一次模型设置、记一条知识要点（按你使用的端），再同步一次。
4. **检查云端有数据**（可选，SQL Editor）：
   ```sql
   select collection, count(*) as rows
   from public.sync_records
   group by collection
   order by collection;
   ```
   应能看到如 `desktop.chat`、`desktop.settings`、`android.session`、`android.note`、`shared.conversation` 等集合有行（取决于你操作的端与内容）。
5. **注册 B（隔离测试）**：
   - 推荐用**第二台设备**（或另一个 Windows 用户/另一部手机）安装同一应用，注册账号 B。
   - B 的「云端会话」应为空，B 看不到 A 的会话/设置/要点。
   - 若在同一台设备切换账号：应用会要求确认清理/隔离 A 的本机缓存；确认后 B 才同步，**B 的云端绝不能出现 A 的数据**。
6. **换设备恢复 A**：在另一台设备登录 A（或卸载重装后登录 A）→ 同步后应恢复 A 的会话/设置/要点/云端会话；新设备的默认设置不应覆盖 A 云端已有设置。
7. **删除传播**：在 A 删除一个会话并同步 → 另一台登录 A 的设备同步后，该会话从云端会话列表消失；A 原生会话也按本机逻辑删除。
8. **API Key 同步（可选）**：
   - A 设置「同步口令」（与登录密码不同，记牢）→ 填入一个 API Key 并保存 → 同步。
   - 第二台设备登录 A → 应显示 Key 已锁定 → 输入同步口令解锁 → 能读出同一把 Key。
   - 输入错误口令 → 应提示口令不正确，不破坏本地/云端数据。
   - 可选：在第二台设备新增一个 Key（合并写入）→ 回到第一台同步，仍可用之前的缓存或重新输入口令解锁看到新 Key。
   - 「重设同步口令」会生成新口令：旧设备会提示需要新口令/锁定；旧密文不可恢复，但其他数据不受影响。
9. **清理测试账号**：验收完可到 Supabase **Authentication → Users** 删除 A/B 测试账号（会级联删除它们在云端的资料与同步数据；本机数据不受影响，可自行在应用里清理/卸载）。**正式账号不要误删。**

### 5.2 给技术同事的自动验收（可选）

如果帮你构建/维护应用的同事在，可以让其运行真实项目 E2E 脚本（只使用你的 URL + publishable/anon key，不需要管理员钥匙）：

```powershell
$env:SUPABASE_URL = "https://<你的项目>.supabase.co"
$env:SUPABASE_ANON_KEY = "<publishable 或 legacy anon key>"
node supabase/tests/e2e-real.mjs
```

脚本会自动注册两个一次性测试账号（邮箱形如 `qx-e2e-...@example.com`），验证账号隔离、LWW 同步规则、删除墓碑、越权拒绝等，结束后打印这两个测试邮箱，请到 **Authentication → Users** 删除。详细说明见 [`supabase/README.md`](../supabase/README.md)。

> 注意：E2E 脚本运行时会创建测试账号，记得按输出清理；不要把 URL/key 写进任何提交的文件或公开日志。

---

## 第 6 步：把配置交给应用（如何让朋友用）

- **构建/发布应用的人**需要：Project URL + Publishable（或 legacy anon）key。把这两项通过私密方式发给他，用于构建时内置到 Windows 安装包/便携版和 Android APK。**不要发 Secret key/数据库密码。**
- **朋友不需要注册 Supabase**：他们安装你发布的应用后，在应用内用邮箱+密码+昵称注册即可；他们的数据存在你的项目里。请提前告诉他们：这是你和朋友共用的小范围项目，项目所有者（你）在后台可见云端数据（API Key 除外，只有密文），请只邀请信任的人。
- 如果你以后不想让新朋友注册：在 **Authentication → Sign In / Providers → Email** 关闭 **Allow new users to sign up**；已有用户仍能登录。
- 你的应用已内置 URL/key；**发布后不要随意在 Dashboard 禁用/轮换 key**，否则旧版本应用会连不上（需要更新应用构建或重新内置新 key）。轮换 key 的正确流程：在 Settings → API Keys 新建/禁用 → 重新构建发布应用。

---

## 常见问题

### 1）应用提示「请检查邮箱 / 邮箱未验证 / 无法登录」

Confirm email 还开着。回到第 3 步：**Authentication → Sign In / Providers → Email → 关闭 Confirm email → Save**。已注册但未验证的账号：到 **Authentication → Users** 删除后重新注册（或在该用户菜单里手动确认/重置）。

### 2）注册报「Signups not allowed」/ 403

**Allow new users to sign up** 被关闭了。到 Authentication 相关设置重新开启（第 3 步）。若只是暂时不想让人注册，可只在维护时关闭。

### 3）应用提示「邮箱已注册」/ 登录报「邮箱或密码不正确」

- 已注册：直接登录，或换一个邮箱/别名注册。
- 密码错：注意大小写与输入法；本期不提供应用内「忘记密码」自助流程。请项目管理员（你）到 **Authentication → Users** 找到该用户，使用用户菜单里的重置/恢复入口（不同版本名称略有差异，如 Reset password / Send password recovery）。
  - 若项目没有配置邮件服务而收不到重置邮件，可由技术同事在 **SQL Editor** 直接为该用户设置一个新密码（管理员操作，`extensions.crypt`/`gen_salt` 为 Supabase 默认自带的 pgcrypto），再把临时密码私下告诉对方，让对方登录后尽快在应用里改成自己记得的密码：
    ```sql
    -- 仅管理员在 SQL Editor 执行；把邮箱和临时密码替换成实际值。
    update auth.users
       set encrypted_password = extensions.crypt('临时新密码-请替换', extensions.gen_salt('bf', 10))
     where email = 'user@example.com';
    ```
    若不确定，最稳妥的是删除该用户后让其重新注册（**删除用户会清空其云端数据**，本机数据不受影响）。
- 连续尝试过多可能被限流（429）：等几分钟再试。

### 4）项目被暂停了（应用同步失败，提示连不上/无法访问）

免费档 7 天低活跃会被暂停。打开 <https://supabase.com/dashboard>，选中项目 → **Resume project**，等几分钟恢复。**暂停后 1 年内可恢复**；恢复后数据仍在。恢复后回到应用点「立即同步」即可。暂停期间本机数据不受影响。

### 5）云端数据怎么备份？会不会丢？

- 本二创版是**本地优先**：本机数据始终是主副本；云同步是为了换机/多端与只读会话。
- 免费档**没有自动每日备份**；如数据重要，建议：
  - 定期在 **Table Editor** 查看/导出数据（或让技术同事用 Supabase CLI `supabase db dump` 导出）；
  - 或升级 Pro 获得自动备份；
  - 保留好本机数据目录/设备，不要随意卸载清数据。
- 删除账号/删除项目会删除云端数据（删除用户会级联删除其同步记录）；本机数据不会自动删除。

### 6）`Project URL` 或 key 复制错了怎么办？

- URL 必须是 `https://<ref>.supabase.co` 形式（去掉 `/rest/v1/` 等后缀）。
- Publishable key 是 `sb_publishable_...` 短串；legacy anon 是 `eyJ...` 长串。确认没有少复制字符、没有多复制空格。
- 不要用 `sb_secret_...`/`service_role` 当客户端配置——即使它「能用」，也会让密钥暴露在客户端，绝对不可接受。若曾误发/误提交，立即到 **Settings → API Keys** 禁用并重建，同时更新应用。

### 7）可以给朋友各自建项目吗？

可以。每个人用自己的 Supabase 账号建项目、执行同一份 `schema.sql`，把各自的 URL + publishable key 填进各自使用的构建即可（不同构建/配置）。面向少数朋友时共用你的项目更省事。

### 8）免费额度不够了怎么办？

免费档 500 MB 数据库、7 天低活跃暂停。会话内容（尤其带图片快照的桌面会话）或知识图谱较大时可能接近上限。可选：清理旧数据/导出备份后删除、升级 Pro，或让朋友各自用自己的项目。应用会在同步失败时提示并保留本机数据。

### 9）我发现某个 Secret key / 数据库密码泄露了

立即处理：
1. **Settings → API Keys**：禁用/删除泄露的 secret key（`sb_secret_...`）或旧版 `service_role` key，创建新的；如只是 publishable 泄露通常无需恐慌（它本就在客户端里），想轮换也可以。
2. 数据库密码：在 **Project Settings → Database** 里重置数据库密码。
3. 检查 Authentication → Users 是否有陌生账号；必要时禁用注册/删除陌生用户。
4. 如怀疑数据被大量读取，查看项目日志并考虑停用/重建项目（并更新应用配置）。
5. **不要**在公开渠道贴出 Secret key/数据库密码/连接串；截图前确认已遮住。

### 10）以后想换地区/换项目/停用同步

- 换地区：新建一个项目（选新地区）→ 执行 `schema.sql` → 重新关闭 Confirm email → 把应用的 URL/key 换成新项目（重新构建）→ 用户重新注册/登录（旧项目数据可导出后迁移，或依赖本机数据重新同步）。**旧账号不会自动迁移到新项目**。
- 停用同步：删除项目或停用 key 即可；用户本机仍可离线使用；应用会显示同步失败但不会丢本地数据。

---

## 附：给技术同事的接入清单

- 客户端配置：桌面 `NEXT_PUBLIC_SUPABASE_URL` + `NEXT_PUBLIC_SUPABASE_ANON_KEY`（或 `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`）；安卓 `SUPABASE_URL` + `SUPABASE_ANON_KEY` → `BuildConfig`。发布构建必须内置，运行时/装机后不依赖终端环境变量。
- 契约/集合/加密信封/RLS 测试矩阵：`docs/account-sync-architecture.md`
- 后端说明与验证：`supabase/README.md`；本地契约测试：`cd supabase/tests && npm install && npm test`（PGlite，无需真实项目，当前 97 项通过）。
- 真实项目 E2E：`node supabase/tests/e2e-real.mjs`（env 只给 `SUPABASE_URL` + `SUPABASE_ANON_KEY`/`SUPABASE_PUBLISHABLE_KEY`）。
- 管理员操作（仅你本人）：删除账号在 Authentication → Users；重置密码同上；导出数据用 Table Editor/SQL/CLI；不要关闭 RLS、不要给 anon/authenticated 增授删除权限、不要把管理员密钥放进应用。

> 参考（外部，可能变化）：[Supabase API keys](https://supabase.com/docs/guides/getting-started/api-keys)、[Auth 通用配置](https://supabase.com/docs/guides/auth/general-configuration)、[免费项目暂停](https://supabase.com/docs/guides/platform/free-project-pausing)、[定价](https://supabase.com/pricing)。

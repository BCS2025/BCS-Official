-- =============================================================================
-- 付款安全強化（搭配綠界信用卡上線）
-- 日期：2026-12-29
--
-- 執行方式：整個檔案的內容貼到 Supabase → SQL Editor → Run。
--   - 變更都包在同一個交易（begin … commit）裡：任何一行失敗，全部不會生效，資料庫維持原狀。
--   - 可以重複執行。
--   - 只調整「權限規則」與「訂單編號不可重複」的索引，不會新增、修改或刪除任何訂單資料。
--   - 執行完成後，下方會直接列出一張檢查結果表；每一項都應該是 ✅。出現 ❌ 或 ⚠️ 時，
--     請把那張結果表貼回來，不要自行修改規則。
--
-- 為什麼需要：
--   1. 訂單是客人的瀏覽器直接寫進資料庫的。原本的規則是 with check (true)，
--      也就是「任何欄位都能寫」——外人可以直接新增一張 payment_status = 'paid' 的訂單。
--   2. 訂單編號若重複，付款與物流可能對應到別人的訂單。
--   3. 後台「通知失敗」頁讀不到資料（原規則擋掉所有人的讀取，包含登入的管理員）。
--   4. 優惠碼使用次數的函式任何人都能呼叫，可被拿來把有次數上限的優惠碼灌爆。
-- =============================================================================

begin;

-- -----------------------------------------------------------------------------
-- 1. orders：公開新增訂單時，訂單編號格式要正確，付款／出貨相關欄位必須是初始值
--    （這些欄位之後只由後端 API 以 service_role、或登入的管理員修改）
-- -----------------------------------------------------------------------------
drop policy if exists "Public Insert Only" on public.orders;

create policy "Public Insert Only" on public.orders
  for insert to anon, authenticated
  with check (
    order_id ~ '^ORD-[0-9]{6}$'
    and status = 'pending'
    and payment_status = 'pending'
    and payment_method in ('bank_transfer', 'line_pay', 'credit_card')
    and payment_ref is null
    and paid_at is null
    and shipped_at is null
    and completed_at is null
    and cancelled_at is null
    and logistics_id is null
    and logistics_status is null
    and coalesce(admin_notes, '') = ''
    and total_amount >= 0
  );

-- 訂單編號不可重複：資料庫會拒絕撞號，官網下單流程遇到時會自動換一個新編號重送。
-- 若目前已經有重複的編號，這一步會自動略過（不影響其他項目），並在最後的結果表標示出來。
do $$
begin
  if not exists (select 1 from public.orders group by order_id having count(*) > 1) then
    create unique index if not exists orders_order_id_key on public.orders (order_id);
  end if;
end
$$;

-- -----------------------------------------------------------------------------
-- 2. notification_failures：
--    a. 登入的管理員可以讀取與刪除（後台「通知失敗」頁、金流異常紀錄才看得到）
--    b. 前台仍可寫入通知失敗紀錄，但不可冒用後端專用的分類
--       （ecpay_ / linepay_ / payment_ / logistics_ 開頭的是金流、物流異常，只有後端能寫）
--
--    前提：本資料庫所有後台規則（orders、registrations、products…）都是
--    「登入的帳號＝管理員」，這裡沿用同一個模型。它只有在 Supabase Auth「關閉公開註冊」時才安全
--    （Dashboard → Authentication → Sign In / Providers →「Allow new users to sign up」關閉；
--     2026-12-29 已查證正式專案為關閉），而且 Authentication → Users 裡只能有自己人的帳號
--    （執行後的結果表會列出來）。日後若要開放註冊或加入第三方登入，
--    必須先把這些規則改成只認管理員名單，否則任何註冊的人都能讀寫全部訂單。
-- -----------------------------------------------------------------------------
drop policy if exists "admin_can_read" on public.notification_failures;
create policy "admin_can_read" on public.notification_failures
  for select to authenticated
  using (true);

drop policy if exists "admin_can_delete" on public.notification_failures;
create policy "admin_can_delete" on public.notification_failures
  for delete to authenticated
  using (true);

drop policy if exists "anon_can_insert" on public.notification_failures;
create policy "anon_can_insert" on public.notification_failures
  for insert
  with check (context !~ '^(ecpay_|linepay_|payment_|logistics_)');

grant select, delete on table public.notification_failures to authenticated;

-- -----------------------------------------------------------------------------
-- 3. increment_coupon_usage：收回公開呼叫權限
--    （目前網站沒有任何地方呼叫它；保留給後端 service_role 日後使用）
-- -----------------------------------------------------------------------------
do $$
begin
  if exists (
    select 1
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'increment_coupon_usage'
  ) then
    execute 'revoke execute on function public.increment_coupon_usage(text) from public, anon, authenticated';
    execute 'grant execute on function public.increment_coupon_usage(text) to service_role';
  end if;
end
$$;

commit;

-- =============================================================================
-- 檢查結果（唯讀查詢；每一項都應該是 ✅，第 7 項請自行確認都是自己人的帳號）
-- =============================================================================
select "檢查項目", "結果"
from (
  select 1 as n, '1. 外人新增訂單時，付款與出貨欄位只能是初始值' as "檢查項目",
    case when exists (
      select 1 from pg_policies
      where schemaname = 'public' and tablename = 'orders' and policyname = 'Public Insert Only'
        and with_check like '%payment_ref IS NULL%' and with_check like '%ORD-%'
    ) then '✅ 完成' else '❌ 沒有生效' end as "結果"

  union all
  select 2, '2. 訂單表的權限控管（RLS）已啟用，且沒有其他規則讓外人寫入訂單',
    case
      when not (select relrowsecurity from pg_class where oid = 'public.orders'::regclass) then '❌ RLS 沒有啟用'
      when exists (
        select 1 from pg_policies
        where schemaname = 'public' and tablename = 'orders' and permissive = 'PERMISSIVE'
          and policyname <> 'Public Insert Only' and cmd in ('INSERT', 'UPDATE', 'DELETE', 'ALL')
          and roles && array['anon', 'public']::name[]
          and coalesce(qual, '') || coalesce(with_check, '') not like '%service_role%'
      ) then '❌ 還有其他規則：' || (
        select string_agg(policyname, '、' order by policyname) from pg_policies
        where schemaname = 'public' and tablename = 'orders' and permissive = 'PERMISSIVE'
          and policyname <> 'Public Insert Only' and cmd in ('INSERT', 'UPDATE', 'DELETE', 'ALL')
          and roles && array['anon', 'public']::name[]
          and coalesce(qual, '') || coalesce(with_check, '') not like '%service_role%'
      )
      else '✅ 正常'
    end

  union all
  select 3, '3. 外人讀不到任何訂單',
    case when exists (
      select 1 from pg_policies
      where schemaname = 'public' and tablename = 'orders' and permissive = 'PERMISSIVE'
        and cmd in ('SELECT', 'ALL') and roles && array['anon', 'public']::name[]
        and coalesce(qual, '') <> 'false' and coalesce(qual, '') not like '%service_role%'
    ) then '❌ 有規則允許外人讀取訂單' else '✅ 正常' end

  union all
  select 4, '4. 訂單編號不可重複',
    case
      when exists (
        select 1 from pg_indexes
        where schemaname = 'public' and tablename = 'orders' and indexdef ~* '^create unique index .*\(order_id\)$'
      ) then '✅ 完成'
      else '⚠️ 目前已有重複的訂單編號：' || coalesce((
        select string_agg(order_id, '、') from (
          select order_id from public.orders group by order_id having count(*) > 1 order by order_id limit 10
        ) as duplicated
      ), '（查無重複，請重新執行一次）')
    end

  union all
  select 5, '5. 後台看得到「通知失敗與金流異常」紀錄，外人不能冒用金流分類',
    case when (
      select count(*) from pg_policies
      where schemaname = 'public' and tablename = 'notification_failures'
        and (policyname in ('admin_can_read', 'admin_can_delete')
          or (policyname = 'anon_can_insert' and with_check like '%ecpay\_%'))
    ) = 3 then '✅ 完成' else '❌ 沒有生效' end

  union all
  select 6, '6. 外人不能呼叫優惠碼計次函式',
    case when exists (
      select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'increment_coupon_usage'
        and has_function_privilege('anon', p.oid, 'EXECUTE')
    ) then '❌ 沒有生效' else '✅ 完成' end

  union all
  select 7, '7. 可以登入後台的帳號（應該都是自己人）',
    coalesce((select string_agg(email, '、' order by email) from auth.users), '（沒有帳號）')
) as checks
order by n;

-- =============================================================================
-- 還原（萬一下單出現「new row violates row-level security policy」再用；
--       只會放寬訂單新增規則，其他項目不受影響）
-- =============================================================================
-- begin;
-- drop policy if exists "Public Insert Only" on public.orders;
-- create policy "Public Insert Only" on public.orders
--   for insert to anon, authenticated with check (true);
-- commit;

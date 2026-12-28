-- =============================================================================
-- 公開結帳只能建立「待付款」訂單
-- 日期：2026-12-28
-- 背景：開放信用卡後，付款狀態一律由後端（service_role）在確認綠界通知後寫入，
--       前台新增訂單時不應帶有任何已付款、已出貨或物流單的欄位。
-- 執行方式：Supabase → SQL Editor → 貼上 → Run（可重複執行）
-- 影響：現有結帳流程送出的內容完全符合這些條件，不受影響。
-- =============================================================================

drop policy if exists "Public Insert Only" on orders;

create policy "Public Insert Only" on orders
  for insert to anon, authenticated
  with check (
    status = 'pending'
    and payment_status = 'pending'
    and payment_ref is null
    and paid_at is null
    and shipped_at is null
    and completed_at is null
    and logistics_id is null
  );

-- 驗證：應看到上面的條件
-- select policyname, cmd, with_check from pg_policies where tablename = 'orders';

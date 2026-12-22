-- =============================================================================
-- 市集現場點單（12/25 珍優聖誕公益市集）
-- 日期：2026-12-23
-- 用途：攤位平板送單 → 工作室電腦即時收單、改狀態。
-- 安全：兩張表都開 RLS 且「不開任何 policy」，訪客(anon)無法直接讀寫；
--       只能透過下面的 SECURITY DEFINER 函式，並且要帶正確 PIN。
--       PIN 只存 bcrypt 雜湊。
--
-- 執行方式：貼到 Supabase → SQL Editor → Run。
-- 執行後務必設定 PIN（檔案最下方的「設定 PIN」區塊，把 XXXXXX 換成你自己的數字）。
-- =============================================================================

create extension if not exists pgcrypto with schema extensions;

create table if not exists market_orders (
  id                uuid primary key,                 -- 平板產生（重送不會重複）
  event             text not null,
  ticket            text not null,                    -- 取件號碼，例如 A-012
  device            text,                             -- 平板代號 A/B/C
  customer_label    text,                             -- 選填：取件稱呼
  items             jsonb not null,
  total             int  not null check (total >= 0),
  pay_method        text,
  status            text not null default 'new'
                    check (status in ('new','making','done','delivered','cancelled')),
  note              text,
  client_created_at timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index if not exists market_orders_event_updated on market_orders (event, updated_at);

create table if not exists market_config (
  role     text primary key check (role in ('booth','studio')),
  pin_hash text not null
);

alter table market_orders enable row level security;
alter table market_config enable row level security;
revoke all on market_orders from anon, authenticated;
revoke all on market_config from anon, authenticated;

-- ---------------------------------------------------------------------------
-- PIN 檢查（studio 的 PIN 也能當 booth 用）
-- ---------------------------------------------------------------------------
create or replace function market_pin_ok(p_role text, p_pin text) returns boolean
language sql stable security definer set search_path = public, extensions as $$
  select exists (
    select 1 from market_config c
     where (c.role = p_role or (p_role = 'booth' and c.role = 'studio'))
       and c.pin_hash = extensions.crypt(coalesce(p_pin, ''), c.pin_hash)
  );
$$;

create or replace function market_check_pin(p_role text, p_pin text) returns boolean
language plpgsql stable security definer set search_path = public, extensions as $$
begin
  if p_role not in ('booth','studio') then return false; end if;
  return market_pin_ok(p_role, p_pin);
end;
$$;

-- ---------------------------------------------------------------------------
-- 攤位送單（同一個 id 重送只會存一次）
-- ---------------------------------------------------------------------------
create or replace function market_submit_order(p_pin text, p_order jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public, extensions as $$
declare
  v_items jsonb := p_order->'items';
  v_sum   int := 0;
  v_it    jsonb;
  v_row   market_orders;
begin
  if not market_pin_ok('booth', p_pin) then
    raise exception 'PIN 錯誤' using errcode = '28000';
  end if;
  if jsonb_typeof(v_items) <> 'array' or jsonb_array_length(v_items) = 0 or jsonb_array_length(v_items) > 40 then
    raise exception '訂單品項不正確';
  end if;
  if length(p_order::text) > 20000 then
    raise exception '訂單內容過長';
  end if;
  for v_it in select * from jsonb_array_elements(v_items) loop
    if coalesce((v_it->>'qty')::int, 0) < 1 or coalesce((v_it->>'qty')::int, 0) > 50
       or coalesce((v_it->>'unitPrice')::int, -1) < 0 or coalesce((v_it->>'unitPrice')::int, -1) > 5000 then
      raise exception '品項數量或單價不正確';
    end if;
    v_sum := v_sum + (v_it->>'qty')::int * (v_it->>'unitPrice')::int;
  end loop;
  if v_sum <> (p_order->>'total')::int then
    raise exception '金額不一致';
  end if;

  insert into market_orders (id, event, ticket, device, customer_label, items, total, pay_method, note, client_created_at)
  values (
    (p_order->>'id')::uuid,
    left(p_order->>'event', 60),
    left(p_order->>'ticket', 20),
    left(p_order->>'device', 10),
    nullif(left(btrim(coalesce(p_order->>'customerLabel', '')), 40), ''),
    v_items,
    v_sum,
    left(p_order->>'payMethod', 20),
    nullif(left(btrim(coalesce(p_order->>'note', '')), 200), ''),
    (p_order->>'createdAt')::timestamptz
  )
  on conflict (id) do nothing;

  select * into v_row from market_orders where id = (p_order->>'id')::uuid;
  return jsonb_build_object('id', v_row.id, 'ticket', v_row.ticket, 'status', v_row.status, 'created_at', v_row.created_at);
end;
$$;

-- 攤位查自己送出的單目前狀態
create or replace function market_booth_status(p_pin text, p_ids uuid[])
returns table (id uuid, status text, updated_at timestamptz)
language plpgsql stable security definer set search_path = public, extensions as $$
begin
  if not market_pin_ok('booth', p_pin) then
    raise exception 'PIN 錯誤' using errcode = '28000';
  end if;
  return query select o.id, o.status, o.updated_at from market_orders o
   where o.id = any(p_ids[1:200]);
end;
$$;

-- ---------------------------------------------------------------------------
-- 工作室：列出訂單（p_since 之後有變動的），改狀態
-- ---------------------------------------------------------------------------
create or replace function market_list_orders(p_pin text, p_event text, p_since timestamptz default null)
returns setof market_orders
language plpgsql stable security definer set search_path = public, extensions as $$
begin
  if not market_pin_ok('studio', p_pin) then
    raise exception 'PIN 錯誤' using errcode = '28000';
  end if;
  return query select * from market_orders o
   where o.event = p_event and (p_since is null or o.updated_at > p_since)
   order by o.created_at
   limit 1000;
end;
$$;

create or replace function market_set_status(p_pin text, p_id uuid, p_status text) returns market_orders
language plpgsql volatile security definer set search_path = public, extensions as $$
declare v_row market_orders;
begin
  if not market_pin_ok('studio', p_pin) then
    raise exception 'PIN 錯誤' using errcode = '28000';
  end if;
  update market_orders set status = p_status, updated_at = clock_timestamp()
   where id = p_id returning * into v_row;
  return v_row;
end;
$$;

revoke all on function market_pin_ok(text, text) from public, anon, authenticated;
revoke all on function market_check_pin(text, text) from public;
revoke all on function market_submit_order(text, jsonb) from public;
revoke all on function market_booth_status(text, uuid[]) from public;
revoke all on function market_list_orders(text, text, timestamptz) from public;
revoke all on function market_set_status(text, uuid, text) from public;
grant execute on function market_check_pin(text, text) to anon, authenticated;
grant execute on function market_submit_order(text, jsonb) to anon, authenticated;
grant execute on function market_booth_status(text, uuid[]) to anon, authenticated;
grant execute on function market_list_orders(text, text, timestamptz) to anon, authenticated;
grant execute on function market_set_status(text, uuid, text) to anon, authenticated;

-- =============================================================================
-- 設定 PIN（把 XXXXXX / YYYYYY 換成你自己的數字，建議 6 位以上，兩組不同）
--   booth  = 攤位平板用；studio = 工作室電腦用（studio 的 PIN 在平板也能用）
-- =============================================================================
-- insert into market_config (role, pin_hash) values
--   ('booth',  extensions.crypt('XXXXXX', extensions.gen_salt('bf'))),
--   ('studio', extensions.crypt('YYYYYY', extensions.gen_salt('bf')))
-- on conflict (role) do update set pin_hash = excluded.pin_hash;

-- 活動結束後若要清除資料：
-- delete from market_orders where event = '2026-12-25-jenyo';

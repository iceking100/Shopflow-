-- Safe to run again and again. WARNING: it DELETES all data in these tables.
begin;

drop table if exists inbox;
drop table if exists posts;
drop table if exists products;
drop table if exists payments;
-- activate() returns merchants rows, so it must go before that table.
drop function if exists activate(uuid, numeric, text);
drop table if exists merchants;

-- Fresh Supabase project. Also create a PUBLIC storage bucket named "photos".
create table merchants (
  id uuid primary key default gen_random_uuid(),
  wa text unique not null,                 -- 2609XXXXXXXX
  slug text unique,
  name text, sells text, tone text, pay_details text, contact text,
  step text not null default 'start',
  invited boolean not null default false,
  subscription_status text not null default 'active'
    check (subscription_status in ('active','expired')),
  subscription_expires_at timestamptz not null
);
create table payments (
  tx_ref uuid primary key default gen_random_uuid(),
  wa text not null,
  amount numeric not null,
  gateway_id text,
  paid_at timestamptz,
  created_at timestamptz not null default now()
);
create table products (
  id uuid primary key default gen_random_uuid(),
  merchant_id uuid not null references merchants on delete cascade,
  image_url text not null,
  name text not null,
  price numeric,
  created_at timestamptz not null default now(),
  last_posted date,
  unique (merchant_id, id)
);
create table posts (
  merchant_id uuid not null,
  day date not null,
  product_id uuid not null,
  caption text not null,
  sent_at timestamptz,
  primary key (merchant_id, day),
  foreign key (merchant_id, product_id) references products (merchant_id, id)
);
create table inbox (id text primary key);  -- stops duplicate WhatsApp events

-- Server only: RLS on with no policies blocks the public API keys.
alter table merchants enable row level security;
alter table payments enable row level security;
alter table products enable row level security;
alter table posts enable row level security;
alter table inbox enable row level security;

-- Atomic and safe to repeat. Early renewals keep their remaining days.
create function activate(p_ref uuid, p_amount numeric, p_gateway text)
returns setof merchants language sql as $$
  with p as (
    update payments set paid_at = now(), gateway_id = p_gateway
    where tx_ref = p_ref and paid_at is null and p_amount >= amount
    returning wa)
  insert into merchants as m (wa, subscription_expires_at)
  select wa, now() + interval '30 days' from p
  on conflict (wa) do update set subscription_status = 'active',
    subscription_expires_at =
      greatest(m.subscription_expires_at, now()) + interval '30 days'
  returning *;
$$;
revoke execute on function activate from public, anon, authenticated;

-- Required since Supabase stopped granting new tables automatically (2026).
grant usage on schema public to service_role;
grant select, insert, update, delete on merchants, payments, products, posts, inbox to service_role;
grant execute on function activate to service_role;

commit;

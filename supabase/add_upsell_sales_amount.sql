-- Illuminate — upsell sales amount per staff.
-- Run in Supabase SQL Editor (safe to re-run).
-- The sale that earned the upsell (e.g. package price) is tracked next to
-- the upsell incentive so each staff's total upsell sales can be reported.
-- Per-staff values also live in client_session_slots.staff_shares
-- (upsellSalesAmount); this column is the slot total.

alter table public.client_session_slots
  add column if not exists upsell_sales_amount numeric(12,2) not null default 0;

comment on column public.client_session_slots.upsell_sales_amount is
  'Total upsell sales ₱ for this visit (sum of staff_shares upsellSalesAmount).';

-- Per-staff upsell sales ride on the upsell payout's sales_amount.
comment on column public.incentive_payouts.sales_amount is
  'For upsell payouts: the sale amount that earned this staff upsell.';

-- Illuminate — split service commission and upsell across up to 3 staff on one visit.
-- Run in Supabase SQL Editor (safe to re-run).

alter table public.client_session_slots
  add column if not exists staff_shares jsonb not null default '[]'::jsonb;

comment on column public.client_session_slots.staff_shares is
  'Staff who share this visit. Each item: staffName, incentiveAmount, upsellSalesAmount, upsellAmount.';

alter table public.incentive_payouts
  add column if not exists customer_name text;

alter table public.incentive_payouts
  add column if not exists service_name text;

comment on column public.incentive_payouts.customer_name is
  'Client this incentive came from, when known.';
comment on column public.incentive_payouts.service_name is
  'Service this incentive came from, when known.';

-- One payout per staff per type per visit (2–3 staff can share).
drop index if exists public.incentive_payouts_session_slot_uidx;
drop index if exists public.incentive_payouts_session_slot_type_uidx;
create unique index if not exists incentive_payouts_session_slot_type_staff_uidx
  on public.incentive_payouts (session_slot_id, incentive_type, staff_name)
  where session_slot_id is not null;

-- Reception can correct a finished-session draft after a split changes.
drop policy if exists "clinic_update_session_incentive_payouts" on public.incentive_payouts;
create policy "clinic_update_session_incentive_payouts"
  on public.incentive_payouts for update to authenticated
  using (
    public.is_hr_access()
    or (
      source = 'session_finished'
      and public.current_app_role() in ('Owner', 'Admin', 'Receptionist', 'Staff')
    )
  )
  with check (
    public.is_hr_access()
    or (
      source = 'session_finished'
      and public.current_app_role() in ('Owner', 'Admin', 'Receptionist', 'Staff')
    )
  );

drop policy if exists "clinic_delete_session_incentive_drafts" on public.incentive_payouts;
create policy "clinic_delete_session_incentive_drafts"
  on public.incentive_payouts for delete to authenticated
  using (
    public.is_hr_access()
    or (
      source = 'session_finished'
      and status = 'draft'
      and public.current_app_role() in ('Owner', 'Admin', 'Receptionist', 'Staff')
    )
  );

import { useEffect, useMemo, useState } from 'react'
import { CalendarDays, Plus, Trash2, X } from 'lucide-react'
import { CareNotesPanel } from './CareNotesPanel'
import { MembershipBadge } from './MembershipBadge'
import { StaffAssignField } from './StaffAssignField'
import { StatusMessage } from './StatusMessage'
import { useAuth } from '../context/AuthContext'
import { useBranch } from '../context/BranchContext'
import {
  loadExtraIssuesBySlotIds,
  upsertSessionExtraSupplies,
  type InventoryItemOpt,
} from '../lib/inventoryIssues'
import { syncSessionSlotAppointment } from '../lib/sessionAppointments'
import { supabase } from '../lib/supabase'
import { formatCurrency, inventoryCatalogBranchOrFilter, isUuid } from '../lib/utils'
import './SessionScheduleModal.css'

type ProfileOption = { id: string; full_name: string; role?: string }

type ExtraSupplyLine = { itemId: string; qty: string; notes: string }

function emptyExtraLine(): ExtraSupplyLine {
  return { itemId: '', qty: '1', notes: '' }
}

export type SessionPackageForModal = {
  id: string
  customer_id: string | null
  customer_name: string
  service_id?: string | null
  service_name: string
  total_sessions: number
  sessions_used: number
  package_amount: number
  discount_amount: number
  sold_on: string
  next_session_date: string | null
  sale_receipt_no: string | null
  doctor_notes: string | null
  administered_by: string | null
  consult_by: string | null
  sales_by: string | null
  status: 'active' | 'completed' | 'cancelled'
  branch_id?: string | null
}

export type SessionSlotStatus = 'pending' | 'scheduled' | 'finished' | 'cancelled' | 'no_show'

type StaffShare = {
  staffName: string
  incentiveAmount: string
  upsellSalesAmount: string
  upsellAmount: string
}

type SlotDraft = {
  id: string | null
  sessionNumber: number
  scheduledDate: string
  scheduledTime: string
  status: SessionSlotStatus
  notes: string
  /** Up to 3 staff. Service commission and upsell can be split. */
  shares: StaffShare[]
  /** Optional extras beyond service BOM; only saved when status is finished. */
  extraSupplies: ExtraSupplyLine[]
}

type MembershipInfo = {
  membership: string
  membershipExpiresAt: string | null
} | null

type Props = {
  pkg: SessionPackageForModal
  membership?: MembershipInfo
  open: boolean
  onClose: () => void
  onSaved: (message: string) => void
  onSaveDoctorNotes: (notes: string) => Promise<void>
  savingNotes?: boolean
}

const STATUS_OPTIONS: { value: SessionSlotStatus; label: string }[] = [
  { value: 'pending', label: 'Pending' },
  { value: 'scheduled', label: 'Scheduled' },
  { value: 'finished', label: 'Finished' },
  { value: 'cancelled', label: 'Cancelled' },
  { value: 'no_show', label: 'No show' },
]

function emptyShare(staffName = ''): StaffShare {
  return { staffName, incentiveAmount: '', upsellSalesAmount: '', upsellAmount: '' }
}

function moneyField(value: number) {
  return value > 0 ? String(value) : ''
}

function sharesFromRow(
  raw: unknown,
  handledBy: string,
  incentive: number,
  upsell: number,
  upsellSales = 0,
): StaffShare[] {
  if (Array.isArray(raw)) {
    const parsed = raw
      .map((item) => {
        const row = item as {
          staffName?: string
          staff_name?: string
          incentiveAmount?: number | string
          incentive_amount?: number | string
          upsellSalesAmount?: number | string
          upsell_sales_amount?: number | string
          upsellAmount?: number | string
          upsell_amount?: number | string
        }
        const staffName = String(row.staffName || row.staff_name || '').trim()
        const inc = Number(row.incentiveAmount ?? row.incentive_amount ?? 0)
        const upSales = Number(row.upsellSalesAmount ?? row.upsell_sales_amount ?? 0)
        const up = Number(row.upsellAmount ?? row.upsell_amount ?? 0)
        return {
          staffName,
          incentiveAmount: moneyField(inc),
          upsellSalesAmount: moneyField(upSales),
          upsellAmount: moneyField(up),
        }
      })
      .filter((share) => share.staffName)
      .slice(0, 3)
    if (parsed.length) return parsed
  }
  return [
    {
      staffName: handledBy,
      incentiveAmount: moneyField(incentive),
      upsellSalesAmount: moneyField(upsellSales),
      upsellAmount: moneyField(upsell),
    },
  ]
}

function namedShares(shares: StaffShare[]) {
  const seen = new Set<string>()
  const out: { name: string; incentive: number; upsellSales: number; upsell: number }[] = []
  for (const share of shares) {
    const name = share.staffName.trim()
    if (!name) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      name,
      incentive: Math.max(0, Number(share.incentiveAmount) || 0),
      upsellSales: Math.max(0, Number(share.upsellSalesAmount) || 0),
      upsell: Math.max(0, Number(share.upsellAmount) || 0),
    })
    if (out.length === 3) break
  }
  return out
}

function emptySlots(total: number, used: number, defaultHandler = ''): SlotDraft[] {
  return Array.from({ length: Math.max(1, total) }, (_, i) => {
    const n = i + 1
    return {
      id: null,
      sessionNumber: n,
      scheduledDate: '',
      scheduledTime: '',
      status: n <= used ? ('finished' as const) : ('pending' as const),
      notes: '',
      shares: [emptyShare(defaultHandler)],
      extraSupplies: [],
    }
  })
}

export function SessionScheduleModal({
  pkg,
  membership,
  open,
  onClose,
  onSaved,
  onSaveDoctorNotes,
  savingNotes,
}: Props) {
  const { user } = useAuth()
  const { branchId } = useBranch()
  const [slots, setSlots] = useState<SlotDraft[]>([])
  const [profiles, setProfiles] = useState<ProfileOption[]>([])
  const [inventoryItems, setInventoryItems] = useState<InventoryItemOpt[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    let cancelled = false

    async function load() {
      setLoading(true)
      setError('')

      let itemQ = supabase
        .from('inventory_items')
        .select('id, name, sku, stock, unit')
        .is('deleted_at', null)
        .order('name')
      const itemBranchOr = inventoryCatalogBranchOrFilter(branchId)
      if (itemBranchOr) itemQ = itemQ.or(itemBranchOr)

      const slotSelect =
        'id, session_number, scheduled_date, scheduled_time, status, notes, handled_by, incentive_amount, upsell_amount, staff_shares'
      const slotWithShares = await supabase
        .from('client_session_slots')
        .select(slotSelect)
        .eq('package_id', pkg.id)
        .order('session_number')
      const slotQuery = slotWithShares.error?.message.includes('staff_shares')
        ? await supabase
            .from('client_session_slots')
            .select(
              'id, session_number, scheduled_date, scheduled_time, status, notes, handled_by, incentive_amount, upsell_amount',
            )
            .eq('package_id', pkg.id)
            .order('session_number')
        : slotWithShares

      const [{ data: profileRows }, { data: itemRows }] = await Promise.all([
        supabase
          .from('profiles')
          .select('id, full_name, role')
          .in('role', ['Owner', 'Admin', 'Receptionist', 'Staff', 'Inventory', 'HR'])
          .order('full_name'),
        itemQ,
      ])
      const data = slotQuery.data
      const err = slotQuery.error

      if (cancelled) return

      setProfiles((profileRows as ProfileOption[] | null) ?? [])
      setInventoryItems((itemRows as InventoryItemOpt[] | null) ?? [])
      const defaultHandler = pkg.administered_by?.trim() || ''

      if (err) {
        if (err.message.includes('upsell_amount')) {
          setError(`${err.message} — run supabase/add_manual_session_upsell.sql in Supabase.`)
        } else if (err.message.includes('handled_by') || err.message.includes('incentive_amount')) {
          setError(
            `${err.message} — run supabase/add_session_staff_incentives.sql in Supabase.`,
          )
        } else if (
          err.message.includes('client_session_slots') ||
          err.message.includes('schema cache')
        ) {
          setError(`${err.message} — run supabase/add_client_session_slots.sql in Supabase.`)
        } else {
          setError(err.message)
        }
        setSlots(emptySlots(pkg.total_sessions, pkg.sessions_used, defaultHandler))
      } else if (!data?.length) {
        setSlots(emptySlots(pkg.total_sessions, pkg.sessions_used, defaultHandler))
      } else {
        const byNum = new Map(data.map((row) => [row.session_number as number, row]))
        const total = Math.max(pkg.total_sessions, data.length)
        const slotIds = data.map((row) => String((row as { id?: string }).id || '')).filter(Boolean)
        const extrasBySlot = await loadExtraIssuesBySlotIds(slotIds)
        if (cancelled) return

        setSlots(
          Array.from({ length: total }, (_, i) => {
            const n = i + 1
            const row = byNum.get(n) as
              | {
                  id?: string
                  scheduled_date?: string
                  scheduled_time?: string
                  status?: string
                  notes?: string
                  handled_by?: string | null
                  incentive_amount?: number | null
                  upsell_amount?: number | null
                  staff_shares?: unknown
                }
              | undefined
            const timeRaw = row?.scheduled_time ? String(row.scheduled_time) : ''
            const incentive = Number(row?.incentive_amount ?? 0)
            const upsell = Number(row?.upsell_amount ?? 0)
            const slotId = row?.id ?? null
            const loadedExtras = slotId ? extrasBySlot[slotId] ?? [] : []
            return {
              id: slotId,
              sessionNumber: n,
              scheduledDate: row?.scheduled_date ? String(row.scheduled_date).slice(0, 10) : '',
              scheduledTime: timeRaw ? timeRaw.slice(0, 5) : '',
              status:
                (row?.status as SessionSlotStatus) ||
                (n <= pkg.sessions_used ? 'finished' : 'pending'),
              notes: row?.notes ?? '',
              shares: sharesFromRow(
                row?.staff_shares,
                (row?.handled_by as string) || (row ? '' : defaultHandler),
                incentive,
                upsell,
              ),
              extraSupplies: loadedExtras.map((l) => ({
                itemId: l.inventory_item_id,
                qty: String(l.qty),
                notes: l.notes ?? '',
              })),
            }
          }),
        )
      }
      setLoading(false)
    }

    void load()
    return () => {
      cancelled = true
    }
  }, [open, pkg.id, pkg.total_sessions, pkg.sessions_used, pkg.administered_by, branchId])

  const finishedCount = useMemo(
    () => slots.filter((s) => s.status === 'finished').length,
    [slots],
  )
  const scheduledCount = useMemo(
    () => slots.filter((s) => s.status === 'scheduled' || (s.status === 'pending' && s.scheduledDate)).length,
    [slots],
  )
  const left = Math.max(0, pkg.total_sessions - finishedCount)

  function updateSlot(sessionNumber: number, patch: Partial<SlotDraft>) {
    setSlots((prev) =>
      prev.map((slot) => (slot.sessionNumber === sessionNumber ? { ...slot, ...patch } : slot)),
    )
  }

  function updateExtraLine(
    sessionNumber: number,
    index: number,
    patch: Partial<ExtraSupplyLine>,
  ) {
    setSlots((prev) =>
      prev.map((slot) => {
        if (slot.sessionNumber !== sessionNumber) return slot
        const extraSupplies = slot.extraSupplies.map((line, i) =>
          i === index ? { ...line, ...patch } : line,
        )
        return { ...slot, extraSupplies }
      }),
    )
  }

  function addExtraLine(sessionNumber: number) {
    setSlots((prev) =>
      prev.map((slot) =>
        slot.sessionNumber === sessionNumber
          ? { ...slot, extraSupplies: [...slot.extraSupplies, emptyExtraLine()] }
          : slot,
      ),
    )
  }

  function updateShare(sessionNumber: number, index: number, patch: Partial<StaffShare>) {
    setSlots((prev) =>
      prev.map((slot) => {
        if (slot.sessionNumber !== sessionNumber) return slot
        const shares = slot.shares.map((share, i) => (i === index ? { ...share, ...patch } : share))
        return { ...slot, shares }
      }),
    )
  }

  function addShare(sessionNumber: number) {
    setSlots((prev) =>
      prev.map((slot) =>
        slot.sessionNumber === sessionNumber && slot.shares.length < 3
          ? { ...slot, shares: [...slot.shares, emptyShare()] }
          : slot,
      ),
    )
  }

  function removeShare(sessionNumber: number, index: number) {
    setSlots((prev) =>
      prev.map((slot) => {
        if (slot.sessionNumber !== sessionNumber) return slot
        const shares = slot.shares.filter((_, i) => i !== index)
        return { ...slot, shares: shares.length ? shares : [emptyShare()] }
      }),
    )
  }

  function removeExtraLine(sessionNumber: number, index: number) {
    setSlots((prev) =>
      prev.map((slot) =>
        slot.sessionNumber === sessionNumber
          ? {
              ...slot,
              extraSupplies: slot.extraSupplies.filter((_, i) => i !== index),
            }
          : slot,
      ),
    )
  }

  async function saveAll() {
    setSaving(true)
    setError('')

    const missingStaff = slots.find(
      (slot) => slot.status === 'finished' && namedShares(slot.shares).length === 0,
    )
    if (missingStaff) {
      setSaving(false)
      setError(`Session ${missingStaff.sessionNumber} is Finished and needs at least one staff.`)
      return
    }

    const payload = slots.map((slot) => {
      const people = namedShares(slot.shares)
      return {
        // Always send id — some production tables lack gen_random_uuid() default on id
        id: slot.id || crypto.randomUUID(),
        package_id: pkg.id,
        session_number: slot.sessionNumber,
        scheduled_date: slot.scheduledDate || null,
        scheduled_time: slot.scheduledTime ? `${slot.scheduledTime}:00` : null,
        status: slot.status,
        notes: slot.notes.trim() || null,
        handled_by: people[0]?.name || null,
        incentive_amount: people.reduce((sum, person) => sum + person.incentive, 0),
        upsell_sales_amount: people.reduce((sum, person) => sum + person.upsellSales, 0),
        upsell_amount: people.reduce((sum, person) => sum + person.upsell, 0),
        staff_shares: people.map((person) => ({
          staffName: person.name,
          incentiveAmount: person.incentive,
          upsellSalesAmount: person.upsellSales,
          upsellAmount: person.upsell,
        })),
        updated_at: new Date().toISOString(),
      }
    })

    let { data: upserted, error: upsertErr } = await supabase
      .from('client_session_slots')
      .upsert(payload, { onConflict: 'package_id,session_number' })
      .select('id, session_number, handled_by, incentive_amount, status, scheduled_date')

    if (upsertErr?.message.includes('staff_shares') || upsertErr?.message.includes('upsell_sales_amount')) {
      const withoutShares = payload.map(
        ({ staff_shares: _shares, upsell_sales_amount: _sales, ...row }) => row,
      )
      ;({ data: upserted, error: upsertErr } = await supabase
        .from('client_session_slots')
        .upsert(withoutShares, { onConflict: 'package_id,session_number' })
        .select('id, session_number, handled_by, incentive_amount, status, scheduled_date'))
    }

    if (upsertErr) {
      setSaving(false)
      setError(
        upsertErr.message.includes('upsell_sales_amount')
          ? `${upsertErr.message} — run supabase/add_upsell_sales_amount.sql in Supabase.`
          : upsertErr.message.includes('upsell_amount')
            ? `${upsertErr.message} — run supabase/add_manual_session_upsell.sql in Supabase.`
          : upsertErr.message.includes('handled_by') || upsertErr.message.includes('incentive_amount')
            ? `${upsertErr.message} — run supabase/add_session_staff_incentives.sql in Supabase.`
          : upsertErr.message.includes('client_session_slots') ||
              upsertErr.message.includes('schema cache')
            ? `${upsertErr.message} — run supabase/add_client_session_slots.sql in Supabase.`
            : upsertErr.message,
      )
      return
    }

    const slotsByNumber = new Map(
      ((upserted as { id: string; session_number: number }[] | null) ?? []).map((row) => [
        row.session_number,
        row.id,
      ]),
    )
    setSlots((prev) =>
      prev.map((slot) => ({
        ...slot,
        id: slotsByNumber.get(slot.sessionNumber) || slot.id,
      })),
    )

    const nextDate =
      slots
        .filter((s) => s.status !== 'finished' && s.status !== 'cancelled' && s.scheduledDate)
        .map((s) => s.scheduledDate)
        .sort()[0] ?? null

    const allDone = finishedCount >= pkg.total_sessions
    const { error: pkgErr } = await supabase
      .from('client_session_packages')
      .update({
        sessions_used: finishedCount,
        next_session_date: nextDate,
        status: allDone ? 'completed' : pkg.status === 'cancelled' ? 'cancelled' : 'active',
        updated_at: new Date().toISOString(),
      })
      .eq('id', pkg.id)

    if (pkgErr) {
      setSaving(false)
      setError(pkgErr.message)
      return
    }

    let customerPhone: string | null = null
    let customerEmail: string | null = null
    if (pkg.customer_id && isUuid(pkg.customer_id)) {
      const { data: cust } = await supabase
        .from('customers')
        .select('phone, email')
        .eq('id', pkg.customer_id)
        .maybeSingle()
      customerPhone = (cust as { phone?: string } | null)?.phone ?? null
      customerEmail = (cust as { email?: string } | null)?.email ?? null
    }

    const deductNotes: string[] = []
    const finishedCountSaved = slots.filter((s) => s.status === 'finished').length
    if (finishedCountSaved > 0) {
      deductNotes.push(
        `${finishedCountSaved} finished session(s): linked supplies auto-deduct from inventory (once each).`,
      )
    }

    const issueBranch =
      pkg.branch_id && isUuid(pkg.branch_id)
        ? pkg.branch_id
        : isUuid(branchId)
          ? branchId
          : null

    try {
      for (const slot of slots) {
        const slotId = slotsByNumber.get(slot.sessionNumber) || slot.id
        const handler =
          namedShares(slot.shares)[0]?.name || pkg.administered_by?.trim() || null
        await syncSessionSlotAppointment({
          packageId: pkg.id,
          sessionNumber: slot.sessionNumber,
          customerName: pkg.customer_name,
          serviceName: pkg.service_name,
          staffName: handler,
          scheduledDate: slot.scheduledDate || null,
          scheduledTime: slot.scheduledTime || null,
          status: slot.status,
          notes: slot.notes.trim() || null,
          branchId: pkg.branch_id ?? null,
          customerPhone,
          customerEmail,
        })

        const people = namedShares(slot.shares)
        const saleTotal = Math.max(
          0,
          Number(pkg.package_amount || 0) - Number(pkg.discount_amount || 0),
        )
        if (slot.status === 'finished' && slotId && people.length) {
          const visitDate = slot.scheduledDate || new Date().toISOString().slice(0, 10)
          const kept = new Set<string>()
          for (const person of people) {
            const profileId = profiles.find((p) => p.full_name === person.name)?.id ?? null
            const drafts: {
              type: 'service_commission' | 'upsell'
              amount: number
              sales: number
              label: string
            }[] = []
            if (person.incentive > 0) {
              drafts.push({
                type: 'service_commission',
                amount: person.incentive,
                sales: saleTotal,
                label: 'service incentive',
              })
            }
            if (person.upsell > 0) {
              drafts.push({
                type: 'upsell',
                amount: person.upsell,
                // Entered upsell sales per staff; fall back to package total for old rows.
                sales: person.upsellSales > 0 ? person.upsellSales : saleTotal,
                label: 'upsell incentive',
              })
            }
            for (const draft of drafts) {
              kept.add(`${draft.type}:${person.name.toLowerCase()}`)
              const payout = {
                branch_id: issueBranch,
                profile_id: profileId,
                staff_name: person.name,
                incentive_type: draft.type,
                period_start: visitDate,
                period_end: visitDate,
                sales_amount: draft.sales,
                computed_amount: draft.amount,
                adjustment: 0,
                final_amount: draft.amount,
                source: 'session_finished' as const,
                notes: `${pkg.service_name} · Session ${slot.sessionNumber} · ${pkg.customer_name}`,
                customer_name: pkg.customer_name,
                service_name: pkg.service_name,
                session_slot_id: slotId,
                created_by: user?.id && isUuid(user.id) ? user.id : null,
              }
              const { data: existingInc } = await supabase
                .from('incentive_payouts')
                .select('id')
                .eq('session_slot_id', slotId)
                .eq('incentive_type', draft.type)
                .eq('staff_name', person.name)
                .maybeSingle()
              let incErr = existingInc?.id
                ? (
                    await supabase.from('incentive_payouts').update(payout).eq('id', existingInc.id)
                  ).error
                : (await supabase.from('incentive_payouts').insert({ ...payout, status: 'draft' }))
                    .error
              if (incErr?.message.includes('customer_name') || incErr?.message.includes('service_name')) {
                const { customer_name: _client, service_name: _service, ...legacy } = payout
                incErr = existingInc?.id
                  ? (await supabase.from('incentive_payouts').update(legacy).eq('id', existingInc.id))
                      .error
                  : (
                      await supabase
                        .from('incentive_payouts')
                        .insert({ ...legacy, status: 'draft' })
                    ).error
              }
              if (incErr) {
                deductNotes.push(
                  `Session ${slot.sessionNumber}: ${draft.label} for ${person.name} not saved — run supabase/add_session_staff_splits.sql (${incErr.message})`,
                )
              } else {
                deductNotes.push(
                  `Session ${slot.sessionNumber}: ₱${draft.amount.toLocaleString('en-PH')} ${draft.label} draft for ${person.name}`,
                )
              }
            }
          }

          const { data: prior } = await supabase
            .from('incentive_payouts')
            .select('id, staff_name, incentive_type, status')
            .eq('session_slot_id', slotId)
            .eq('source', 'session_finished')
          for (const row of (prior as
            | { id: string; staff_name: string; incentive_type: string; status: string }[]
            | null) ?? []) {
            const key = `${row.incentive_type}:${String(row.staff_name || '').trim().toLowerCase()}`
            if (row.status === 'draft' && !kept.has(key)) {
              await supabase.from('incentive_payouts').delete().eq('id', row.id)
            }
          }
        }

        // Optional extra supplies (beyond BOM) — Finished only; clear if status changed away
        if (slotId && isUuid(slotId)) {
          const visitDate = slot.scheduledDate || new Date().toISOString().slice(0, 10)
          const lines =
            slot.status === 'finished'
              ? slot.extraSupplies
                  .map((l) => ({
                    inventory_item_id: l.itemId,
                    qty: Math.max(0, Number(l.qty) || 0),
                    notes: l.notes.trim() || null,
                  }))
                  .filter((l) => l.inventory_item_id && l.qty > 0)
              : []

          const hadExtrasDraft = slot.extraSupplies.some(
            (l) => l.itemId && Math.max(0, Number(l.qty) || 0) > 0,
          )
          if (slot.status === 'finished' || hadExtrasDraft) {
            const extrasResult = await upsertSessionExtraSupplies({
              sessionSlotId: slotId,
              branchId: issueBranch,
              issuedAt: visitDate,
              reason: `Session ${slot.sessionNumber} · ${pkg.service_name} · ${pkg.customer_name}`,
              notes: 'Extra supplies from Client Sessions',
              issuedBy: user?.name ?? handler,
              createdBy: user?.id ?? null,
              lines,
            })
            if (extrasResult.ok === false) {
              setSaving(false)
              setError(`Session ${slot.sessionNumber}: ${extrasResult.error}`)
              return
            }
            if (lines.length > 0) {
              deductNotes.push(
                `Session ${slot.sessionNumber}: ${lines.length} extra supply line(s) logged.`,
              )
            }
          }
        }
      }
    } catch (syncErr) {
      setSaving(false)
      setError(syncErr instanceof Error ? syncErr.message : 'Could not sync session to calendar.')
      return
    }

    setSaving(false)

    const base = `Saved ${slots.length} sessions for ${pkg.customer_name} · ${finishedCount} finished · ${left} left.`
    const uniqueNotes = [...new Set(deductNotes)]
    onSaved(uniqueNotes.length ? `${base}\n${uniqueNotes.join('\n')}` : base)
    onClose()
  }

  if (!open) return null

  return (
    <div
      className="confirm-modal-overlay ssm-overlay"
      role="presentation"
      onClick={() => {
        if (!saving) onClose()
      }}
    >
      <div
        className="confirm-modal ssm-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="session-schedule-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ssm-head">
          <div className="ssm-head-copy">
            <p className="confirm-modal-kicker">Client sessions</p>
            <h2 id="session-schedule-title" className="confirm-modal-title">
              Schedule {pkg.customer_name}
            </h2>
            <div className="ssm-head-meta">
              {membership ? (
                <MembershipBadge
                  membership={membership.membership}
                  expiresAt={membership.membershipExpiresAt}
                  showExpiry
                />
              ) : null}
              <span>{pkg.service_name}</span>
              {pkg.sale_receipt_no ? <span>{pkg.sale_receipt_no}</span> : null}
            </div>
          </div>
          <button
            className="btn-icon"
            type="button"
            aria-label="Close"
            disabled={saving}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <div className="ssm-body">
          {error ? <StatusMessage type="error">{error}</StatusMessage> : null}

          <div className="ssm-summary">
            <div>
              <span>Sessions</span>
              <strong>
                {left} left · {finishedCount}/{pkg.total_sessions} finished
              </strong>
            </div>
            <div>
              <span>Package</span>
              <strong>{formatCurrency(pkg.package_amount)}</strong>
            </div>
            <div>
              <span>Sold on</span>
              <strong>{pkg.sold_on}</strong>
            </div>
            <div>
              <span>Planned</span>
              <strong>{scheduledCount} dated</strong>
            </div>
          </div>

          <p className="ssm-hint">
            Set a date for each visit and mark status as Pending, Scheduled, or Finished. Saving
            updates remaining sessions. When you mark <strong>Finished</strong>, linked BOM supplies
            deduct automatically (once per session). You can also add optional{' '}
            <strong>extra supplies</strong> on that visit.
          </p>

          {loading ? (
            <p className="ssm-loading">Loading session slots…</p>
          ) : (
            <div className="ssm-slot-list">
              {slots.map((slot) => (
                <article
                  key={slot.sessionNumber}
                  className={`ssm-slot-card is-${slot.status}`}
                >
                  <div className="ssm-slot-num">
                    <CalendarDays size={16} aria-hidden />
                    <span>Session {slot.sessionNumber}</span>
                  </div>
                  <div className="ssm-slot-grid">
                    <div className="field">
                      <label htmlFor={`slot-date-${slot.sessionNumber}`}>Date</label>
                      <input
                        id={`slot-date-${slot.sessionNumber}`}
                        className="input"
                        type="date"
                        value={slot.scheduledDate}
                        disabled={saving}
                        onChange={(e) => {
                          const date = e.target.value
                          updateSlot(slot.sessionNumber, {
                            scheduledDate: date,
                            status:
                              date && slot.status === 'pending' ? 'scheduled' : slot.status,
                          })
                        }}
                      />
                    </div>
                    <div className="field">
                      <label htmlFor={`slot-time-${slot.sessionNumber}`}>Time</label>
                      <input
                        id={`slot-time-${slot.sessionNumber}`}
                        className="input"
                        type="time"
                        value={slot.scheduledTime}
                        disabled={saving}
                        onChange={(e) =>
                          updateSlot(slot.sessionNumber, { scheduledTime: e.target.value })
                        }
                      />
                    </div>
                    <div className="field">
                      <label htmlFor={`slot-status-${slot.sessionNumber}`}>Status</label>
                      <select
                        id={`slot-status-${slot.sessionNumber}`}
                        className="select"
                        value={slot.status}
                        disabled={saving}
                        onChange={(e) =>
                          updateSlot(slot.sessionNumber, {
                            status: e.target.value as SessionSlotStatus,
                          })
                        }
                      >
                        {STATUS_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="field ssm-slot-notes">
                      <label htmlFor={`slot-notes-${slot.sessionNumber}`}>Notes</label>
                      <input
                        id={`slot-notes-${slot.sessionNumber}`}
                        className="input"
                        value={slot.notes}
                        disabled={saving}
                        placeholder="Optional"
                        onChange={(e) =>
                          updateSlot(slot.sessionNumber, { notes: e.target.value })
                        }
                      />
                    </div>
                    <div className="ssm-slot-staff">
                      <div className="ssm-share-head">
                        <strong>Staff on this visit</strong>
                        <span>
                          Up to 3. Service commission and upsell can be split. Upsell sales amount is
                          the sale that earned that staff&apos;s upsell.
                        </span>
                      </div>
                      {slot.shares.map((share, index) => (
                        <div className="ssm-share-row" key={`${slot.sessionNumber}-share-${index}`}>
                          <StaffAssignField
                            compact
                            label={index === 0 ? 'Staff' : `Staff ${index + 1}`}
                            value={share.staffName}
                            profiles={profiles}
                            required={slot.status === 'finished' && index === 0}
                            onChange={(value) =>
                              updateShare(slot.sessionNumber, index, { staffName: value })
                            }
                          />
                          <div className="field">
                            <label htmlFor={`slot-incentive-${slot.sessionNumber}-${index}`}>
                              Service commission ₱
                            </label>
                            <input
                              id={`slot-incentive-${slot.sessionNumber}-${index}`}
                              className="input"
                              type="number"
                              min={0}
                              step="0.01"
                              disabled={saving}
                              placeholder="0"
                              value={share.incentiveAmount}
                              onChange={(e) =>
                                updateShare(slot.sessionNumber, index, {
                                  incentiveAmount: e.target.value,
                                })
                              }
                            />
                          </div>
                          <div className="field">
                            <label htmlFor={`slot-upsell-sales-${slot.sessionNumber}-${index}`}>
                              Upsell sales amount ₱
                            </label>
                            <input
                              id={`slot-upsell-sales-${slot.sessionNumber}-${index}`}
                              className="input"
                              type="number"
                              min={0}
                              step="0.01"
                              disabled={saving}
                              placeholder="0"
                              value={share.upsellSalesAmount}
                              onChange={(e) =>
                                updateShare(slot.sessionNumber, index, {
                                  upsellSalesAmount: e.target.value,
                                })
                              }
                            />
                          </div>
                          <div className="field">
                            <label htmlFor={`slot-upsell-${slot.sessionNumber}-${index}`}>
                              Upsell incentive ₱
                            </label>
                            <input
                              id={`slot-upsell-${slot.sessionNumber}-${index}`}
                              className="input"
                              type="number"
                              min={0}
                              step="0.01"
                              disabled={saving}
                              placeholder="0"
                              value={share.upsellAmount}
                              onChange={(e) =>
                                updateShare(slot.sessionNumber, index, {
                                  upsellAmount: e.target.value,
                                })
                              }
                            />
                          </div>
                          {slot.shares.length > 1 ? (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm ssm-share-remove"
                              disabled={saving}
                              onClick={() => removeShare(slot.sessionNumber, index)}
                            >
                              <Trash2 size={14} />
                            </button>
                          ) : (
                            <span />
                          )}
                        </div>
                      ))}
                      {slot.shares.length < 3 ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          disabled={saving}
                          onClick={() => addShare(slot.sessionNumber)}
                        >
                          <Plus size={14} style={{ marginRight: 6 }} />
                          Add staff
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {slot.status === 'finished' ? (
                    <div className="ssm-extras">
                      <div className="ssm-extras-head">
                        <strong>Extra supplies used (optional)</strong>
                        <span>Beyond linked BOM — logged like Stock Assessment issues</span>
                      </div>
                      {slot.extraSupplies.length === 0 ? (
                        <p className="ssm-extras-empty">No extra items. Add a line if needed.</p>
                      ) : (
                        <div className="ssm-extras-lines">
                          {slot.extraSupplies.map((line, index) => (
                            <div className="ssm-extras-row" key={`${slot.sessionNumber}-x-${index}`}>
                              <div className="field">
                                <label htmlFor={`slot-extra-item-${slot.sessionNumber}-${index}`}>
                                  Item
                                </label>
                                <select
                                  id={`slot-extra-item-${slot.sessionNumber}-${index}`}
                                  className="select"
                                  value={line.itemId}
                                  disabled={saving}
                                  onChange={(e) =>
                                    updateExtraLine(slot.sessionNumber, index, {
                                      itemId: e.target.value,
                                    })
                                  }
                                >
                                  <option value="">Select</option>
                                  {inventoryItems.map((item) => (
                                    <option key={item.id} value={item.id}>
                                      {item.name}
                                      {item.sku ? ` · ${item.sku}` : ''} (on hand {item.stock}{' '}
                                      {item.unit || 'pc'})
                                    </option>
                                  ))}
                                </select>
                              </div>
                              <div className="field ssm-extras-qty">
                                <label htmlFor={`slot-extra-qty-${slot.sessionNumber}-${index}`}>
                                  Qty
                                </label>
                                <input
                                  id={`slot-extra-qty-${slot.sessionNumber}-${index}`}
                                  className="input"
                                  type="number"
                                  min={1}
                                  step={1}
                                  disabled={saving}
                                  value={line.qty}
                                  onChange={(e) =>
                                    updateExtraLine(slot.sessionNumber, index, {
                                      qty: e.target.value,
                                    })
                                  }
                                />
                              </div>
                              <div className="field">
                                <label htmlFor={`slot-extra-note-${slot.sessionNumber}-${index}`}>
                                  Line note
                                </label>
                                <input
                                  id={`slot-extra-note-${slot.sessionNumber}-${index}`}
                                  className="input"
                                  disabled={saving}
                                  placeholder="Optional"
                                  value={line.notes}
                                  onChange={(e) =>
                                    updateExtraLine(slot.sessionNumber, index, {
                                      notes: e.target.value,
                                    })
                                  }
                                />
                              </div>
                              <button
                                type="button"
                                className="btn-secondary ssm-extras-remove"
                                disabled={saving}
                                onClick={() => removeExtraLine(slot.sessionNumber, index)}
                              >
                                <Trash2 size={14} aria-hidden />
                                Remove
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                      <button
                        type="button"
                        className="btn-secondary ssm-extras-add"
                        disabled={saving || inventoryItems.length === 0}
                        onClick={() => addExtraLine(slot.sessionNumber)}
                      >
                        <Plus size={14} aria-hidden />
                        Add line
                      </button>
                      {inventoryItems.length === 0 ? (
                        <p className="ssm-extras-empty">
                          No catalog items for this branch. Add items in Stock catalog first.
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                </article>
              ))}
            </div>
          )}

          <div className="ssm-staff">
            <div>
              <span>Administered by</span>
              <strong>{pkg.administered_by || '—'}</strong>
            </div>
            <div>
              <span>Consult by</span>
              <strong>{pkg.consult_by || '—'}</strong>
            </div>
            <div>
              <span>Sales by</span>
              <strong>{pkg.sales_by || '—'}</strong>
            </div>
            <div>
              <span>Discount</span>
              <strong>{formatCurrency(pkg.discount_amount || 0)}</strong>
            </div>
          </div>

          <CareNotesPanel
            customerId={pkg.customer_id}
            sessionPackageId={pkg.id}
            doctorNotes={pkg.doctor_notes ?? ''}
            savingNotes={Boolean(savingNotes)}
            compact
            onSaveDoctorNotes={onSaveDoctorNotes}
          />
        </div>

        <div className="ssm-foot">
          <button className="btn btn-ghost" type="button" disabled={saving} onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn btn-primary"
            type="button"
            disabled={saving || loading}
            onClick={() => void saveAll()}
          >
            {saving ? 'Saving…' : `Save schedule (${slots.length})`}
          </button>
        </div>
      </div>
    </div>
  )
}

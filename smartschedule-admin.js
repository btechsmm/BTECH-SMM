/**
 * BTECH SMM — SmartSchedule administration (admin section)
 * ----------------------------------------------------------------
 * Lives INSIDE the existing admin page: same auth gate, same panel/table/badge/
 * modal components, and it reuses the loyalty-admin modal + rpc helpers. It is
 * hidden unless the server confirms the caller is an administrator (every
 * smartschedule_admin_* function re-checks is_admin()); hiding is a courtesy,
 * never the security boundary. All writes go through audited RPCs.
 *
 * Mounts into [data-smartschedule-admin] if the page has it, otherwise creates
 * its own panel before #settings-section and adds a nav link, so admin.html
 * needs no edit. No provider cost is ever shown outside this admin panel.
 */
import { formatCurrency, formatNumber, escapeHtml, showToast } from "./utils.js";
import { openModal, rpc, field } from "./loyalty-admin.js";

const TABS = [
  ["overview", "Overview"], ["queue", "Approval queue"], ["batches", "Batches"], ["finance", "Financial overview"],
  ["risk", "Profitability & risk"], ["settings", "Scheduling settings"], ["services", "Eligible services"], ["audit", "Audit history"],
];
const st = { tab: "overview", filter: "pending_approval", plan: null, ov: null };
let root = null;
const $ = (s, r = root) => r.querySelector(s);
const esc = escapeHtml;
const kes = (n) => formatCurrency(Number(n || 0));
const NAIROBI = new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Nairobi", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
const dt = (v) => (v ? NAIROBI.format(new Date(v)).replace(",", "") + " EAT" : "—");   // always Africa/Nairobi, whatever the admin's device timezone
const pct = (v) => (v == null ? "—" : `${Number(v).toFixed(1)}%`);
const STATUS_LABEL = { pending_approval: "Awaiting approval", approved: "Approved", paused: "Paused", completed: "Completed", rejected: "Rejected", cancelled: "Cancelled", withdrawn: "Withdrawn",
  scheduled: "Scheduled", claimed: "Sending", submitted: "Sent", failed: "Failed", uncertain: "Uncertain", refunded: "Refunded" };

function statusBadge(s) {
  const cls = ["approved", "completed", "submitted"].includes(s) ? "completed" : ["rejected", "cancelled", "failed", "uncertain", "withdrawn", "refunded"].includes(s) ? "cancelled" : "pending";
  return `<span class="badge badge--status badge--${cls}">${esc(STATUS_LABEL[s] || s)}</span>`;
}
function riskBadge(r) {
  if (!r || !r.class) return `<span class="muted">—</span>`;
  const cls = r.class === "PROFITABLE" ? "badge badge--success" : r.class === "MARGINAL" ? "badge badge--status badge--pending" : "badge badge--status badge--cancelled";
  return `<span class="${cls}" title="${esc(r.reason || "")}">${esc(r.class)}</span>`;
}
const kpi = (label, value, sub = "") => `<div class="stat-card adash-kpi"><div class="stat-card__label">${esc(label)}</div><div class="stat-card__value">${value}</div>${sub ? `<p class="adash-kpi__sub">${sub}</p>` : ""}</div>`;
// Adds data-label to every cell so the existing responsive table-cards show column names on phones.
const labelRow = (row, head) => { let i = 0; return row.replace(/<td(?=[ >])/g, () => `<td data-label="${esc(head[i++] || "")}"`); };
const tableWrap = (head, rows, empty) => rows.length
  ? `<div class="table-card"><table class="data-table"><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => labelRow(r, head)).join("")}</tbody></table></div>`
  : `<div class="empty-state empty-state--compact"><p>${esc(empty)}</p></div>`;
const nairobiInput = (iso) => { // datetime-local value in Africa/Nairobi
  const d = new Date(new Date(iso).getTime() + 3 * 3600 * 1000);
  return d.toISOString().slice(0, 16);
};
const fromNairobi = (v) => new Date(`${v}:00+03:00`).toISOString();

/* --------------------------------- shell --------------------------------- */
export async function initSmartScheduleAdmin() {
  try { st.ov = await rpc("smartschedule_admin_overview"); }
  catch (e) {                       // not an administrator, or the module is not installed yet: show nothing at all
    if (!/not authori[sz]ed|permission denied|does not exist|could not find/i.test(e.message || "")) console.warn("SmartSchedule admin unavailable:", e.message);
    return;
  }
  mount();
  shell();
  await show(st.tab);
}

function mount() {
  root = document.querySelector("[data-smartschedule-admin]");
  if (!root) {
    const panel = document.createElement("div");
    panel.id = "smartschedule-section";
    panel.className = "panel";
    panel.style.marginBottom = "var(--sp-8)";
    panel.innerHTML = `<div class="panel__head"><h3>SmartSchedule</h3></div><div data-smartschedule-admin></div>`;
    const anchor = document.getElementById("settings-section");
    if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(panel, anchor); else (document.querySelector("main .container") || document.body).appendChild(panel);
    root = panel.querySelector("[data-smartschedule-admin]");
  }
  const nav = document.querySelector(".admin-nav");
  if (nav && !nav.querySelector('a[href="#smartschedule-section"]')) {
    const a = document.createElement("a");
    a.href = "#smartschedule-section"; a.textContent = "SmartSchedule";
    const settingsLink = nav.querySelector('a[href="#settings-section"]');
    nav.insertBefore(a, settingsLink || null);
  }
}

function shell() {
  root.innerHTML = `
    <style>.ss-wrap{display:block;font-size:1rem;overflow-wrap:anywhere;white-space:normal}.ss-strip{display:flex;flex-wrap:nowrap;overflow-x:auto;max-width:100%;-webkit-overflow-scrolling:touch}.ss-strip button{flex:none;white-space:nowrap}</style>
    <div class="panel__body panel__body--padded">
      <div class="adash-seg ss-strip" role="group" aria-label="SmartSchedule sections" style="margin-bottom:var(--sp-4)" data-ss-tabs>
        ${TABS.map(([k, l]) => `<button type="button" data-ss-tab="${k}" aria-pressed="${k === st.tab}">${esc(l)}</button>`).join("")}
      </div>
      <div data-ss-body><div class="skeleton" style="height:140px"></div></div>
    </div>`;
  root.addEventListener("click", onClick);
  $("[data-ss-tabs]").addEventListener("click", (e) => {
    const b = e.target.closest("[data-ss-tab]"); if (b) { st.plan = null; show(b.dataset.ssTab); }
  });
}

async function show(tab) {
  st.tab = tab;
  root.querySelectorAll("[data-ss-tab]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.ssTab === tab)));
  const body = $("[data-ss-body]");
  body.innerHTML = `<div class="skeleton" style="height:140px"></div>`;
  try {
    const fn = { overview, queue, batches, finance, risk, settings, services, audit }[tab];
    body.innerHTML = await fn();
  } catch (e) {
    body.innerHTML = `<div class="empty-state empty-state--compact"><p>Could not load this section: ${esc(e.message)}</p></div>`;
  }
}
const refresh = () => show(st.tab);

/* -------------------------------- sections -------------------------------- */
async function overview() {
  const o = st.ov = await rpc("smartschedule_admin_overview");
  const ps = o.plans_by_status || {}, bs = o.batches_by_status || {};
  return `
    <div class="${o.enabled ? "form-hint" : "form-error"}" style="margin-bottom:var(--sp-4)" data-ss-switch>
      SmartSchedule is <strong>${o.enabled ? "ON" : "OFF"}</strong> for customers · ${formatNumber(o.eligible_services)} eligible service(s).
      ${o.enabled ? "" : "Customers cannot see or use it."}
    </div>
    <div class="adash-kpis">
      ${kpi("Awaiting approval", formatNumber(o.pending_approval), o.oldest_pending_at ? `Oldest: ${esc(dt(o.oldest_pending_at))}` : "Nothing waiting")}
      ${kpi("Approved / running", formatNumber(ps.approved || 0), `${formatNumber(ps.paused || 0)} paused`)}
      ${kpi("Next batch", esc(o.next_batch_at ? dt(o.next_batch_at) : "—"), `${formatNumber(bs.scheduled || 0)} scheduled batches`)}
      ${kpi("Needs review", formatNumber(o.needs_review), "Failed, uncertain or held batches")}
      ${kpi("Charged (all plans)", kes(o.charged_total), `${formatNumber(o.plans_last_7d)} new plans in 7 days`)}
      ${kpi("Loss overrides active", formatNumber(o.loss_overrides_active), "Plans accepted below safe margin")}
    </div>
    <h4 style="margin:var(--sp-6) 0 var(--sp-2)">Plans by status</h4>
    ${tableWrap(["Status", "Plans"], Object.entries(ps).map(([k, v]) => `<tr><td>${statusBadge(k)}</td><td>${formatNumber(v)}</td></tr>`), "No plans yet.")}`;
}

async function queue() {
  if (st.plan) return planDetail();
  const f = st.filter;
  const plans = await rpc("smartschedule_admin_plans", { p_status: f, p_limit: 100, p_offset: 0 });
  const filters = [["pending_approval", "Awaiting approval"], ["approved", "Approved"], ["paused", "Paused"], ["cancelled", "Cancelled"], ["rejected", "Rejected"], ["all", "All"]];
  return `
    <div class="adash-seg ss-strip" role="group" aria-label="Filter plans" style="margin-bottom:var(--sp-3)">
      ${filters.map(([k, l]) => `<button type="button" data-ss-filter="${k}" aria-pressed="${k === f}">${l}</button>`).join("")}
    </div>
    ${tableWrap(["Submitted", "Customer", "Service", "Quantity", "Amount", "Batches", "Risk", "Status", ""],
      (plans || []).map((p) => `<tr>
        <td>${esc(dt(p.created_at))}</td><td>${esc(p.customer_email || "—")}</td><td>${esc(p.service_name || p.service_id)}</td>
        <td>${formatNumber(p.total_quantity)}</td><td>${kes(p.amount)}</td>
        <td>${p.batches_done}/${p.batch_count}</td><td>${riskBadge(p.risk)}${p.loss_override ? ` <span class="badge badge--accent" title="${esc(p.loss_override_reason || "")}">override</span>` : ""}</td>
        <td>${statusBadge(p.status)}</td>
        <td><button type="button" class="btn btn--secondary btn--sm" data-ss-open="${esc(p.id)}">Review</button></td></tr>`),
      f === "pending_approval" ? "No schedules are waiting for approval." : "No schedules match this filter.")}`;
}

async function planDetail() {
  const d = await rpc("smartschedule_admin_plan_detail", { p_plan_id: st.plan });
  const p = d.plan, r = d.risk || {};
  const open = ["pending_approval", "approved", "paused"].includes(p.status);
  const balanced = Number(d.ledger_debit_sum) === Number(p.amount);
  const actions = [];
  if (p.status === "pending_approval") actions.push(["approve", "Approve", "btn--primary"], ["reject", "Reject & refund", "btn--secondary"]);
  if (p.status === "approved") actions.push(["pause", "Pause plan", "btn--secondary"], ["cancel", "Cancel & refund unsent", "btn--secondary"]);
  if (p.status === "paused") actions.push(["resume", "Resume plan", "btn--primary"], ["cancel", "Cancel & refund unsent", "btn--secondary"]);
  if (open) actions.push([p.loss_override ? "override_off" : "override_on", p.loss_override ? "Remove loss override" : "Loss override…", "btn--secondary"]);
  return `
    <p><button type="button" class="btn btn--secondary btn--sm" data-ss-back>← Back to list</button></p>
    <div class="adash-kpis" style="margin:var(--sp-3) 0">
      ${kpi("Customer", `<span class="ss-wrap">${esc(p.customer_email || "—")}</span>`, esc(p.customer_name || ""))}
      ${kpi("Service", `<span class="ss-wrap">${esc(p.service_name || p.service_id)}</span>`, `${formatNumber(p.total_quantity)} units → <span class="muted">${esc(p.target)}</span>`)}
      ${kpi("Paid by customer", kes(p.amount), `Status: ${statusBadge(p.status)}`)}
      ${kpi("Risk", riskBadge(r), esc(r.reason || ""))}
      ${kpi("Estimated provider cost", r.live_cost == null ? "—" : kes(r.live_cost), `Open batches revenue ${kes(r.open_revenue)} · margin ${pct(r.margin_pct)}`)}
    </div>
    ${p.loss_override ? `<p class="form-hint">Loss override active: “${esc(p.loss_override_reason || "")}” (${esc(dt(p.loss_override_at))})</p>` : ""}
    <div style="display:flex;gap:var(--sp-2);flex-wrap:wrap;margin:var(--sp-3) 0">
      ${actions.map(([a, l, c]) => `<button type="button" class="btn ${c} btn--sm" data-ss-plan-action="${a}">${esc(l)}</button>`).join("")}
    </div>
    <h4>Batches</h4>
    ${tableWrap(["#", "Scheduled (Nairobi)", "Quantity", "Amount", "Status", "Order", ""],
      d.batches.map((b) => `<tr><td>${b.seq}</td><td>${esc(dt(b.run_at))}</td><td>${formatNumber(b.quantity)}</td><td>${kes(b.amount)}</td>
        <td>${statusBadge(b.status)}${b.last_error ? `<div class="muted" style="font-size:var(--fs-xs)">${esc(b.last_error)}</div>` : ""}</td>
        <td>${b.order_exists ? esc(b.order_id) : "<span class=\"muted\">not created</span>"}</td>
        <td>${batchButtons(b, open)}</td></tr>`), "No batches.")}
    <h4 style="margin-top:var(--sp-4)">Financial evidence</h4>
    <p class="${balanced ? "form-hint" : "form-error"}">${balanced ? "Ledger balanced" : "LEDGER MISMATCH"}: split wallet rows total ${kes(d.ledger_debit_sum)} vs. plan ${kes(p.amount)}${Number(d.ledger_refund_sum) ? ` · refunded ${kes(d.ledger_refund_sum)}` : ""}.
      Each batch order is matched to its own wallet row of the same user and amount (reconciliation check R09).</p>
    ${tableWrap(["Reference", "Type", "Amount", "Balance after", "When"],
      d.ledger.map((l) => `<tr><td>${esc(l.reference)}</td><td>${esc(l.type)}</td><td>${kes(l.amount)}</td><td>${kes(l.balance_after)}</td><td>${esc(dt(l.created_at))}</td></tr>`), "No ledger rows.")}`;
}
function batchButtons(b, open) {
  if (!open) return "";
  const out = [];
  if (b.status === "scheduled") out.push(["hold", "Hold"]);
  if (b.status === "paused") out.push(["release", "Release"]);
  if (["scheduled", "paused"].includes(b.status)) out.push(["reschedule", "Reschedule"], ["cancel_refund", "Refund"]);
  return out.map(([a, l]) => `<button type="button" class="btn btn--secondary btn--sm" data-ss-batch="${a}" data-id="${esc(b.id)}" data-run="${esc(b.run_at)}" data-seq="${b.seq}">${l}</button>`).join(" ");
}

async function batches() {
  const list = await rpc("smartschedule_admin_batches", { p_status: null, p_limit: 200 });
  return `<p class="form-hint">Open and problem batches across all plans, soonest first. Open a plan to hold, reschedule or refund individual batches.</p>` +
    tableWrap(["When (Nairobi)", "Customer", "Service", "Batch", "Quantity", "Amount", "Status", ""],
      (list || []).map((b) => `<tr><td>${esc(dt(b.run_at))}</td><td>${esc(b.customer_email || "—")}</td><td>${esc(b.service_name || "")}</td><td>${b.seq}/${b.of}</td>
        <td>${formatNumber(b.quantity)}</td><td>${kes(b.amount)}</td><td>${statusBadge(b.status)}${b.last_error ? `<div class="muted" style="font-size:var(--fs-xs)">${esc(b.last_error)}</div>` : ""}</td>
        <td><button type="button" class="btn btn--secondary btn--sm" data-ss-open="${esc(b.plan_id)}" data-ss-goto-queue>Open plan</button></td></tr>`), "No open batches.");
}

async function finance() {
  const f = await rpc("smartschedule_admin_finance", {});
  const bad = Number(f.ledger_mismatched_plans) > 0 || Number(f.r09_flags_batch_orders) > 0 || Number(f.r10_flags_schedule_customers) > 0;
  return `
    <p class="form-hint">Last 30 days. Customers are charged when they submit; revenue is recognised when each batch becomes an order. The difference is money held for future batches.</p>
    <div class="adash-kpis">
      ${kpi("Charged to customers", kes(f.charged), "Plan payments (wallet)")}
      ${kpi("Prepaid, not yet executed", kes(f.prepaid_not_yet_executed), "Held for batches still to run")}
      ${kpi("Recognised revenue", kes(f.recognised_revenue), "Batches that became orders")}
      ${kpi("Provider cost recorded", kes(f.provider_cost_recorded), f.orders_without_cost ? `${f.orders_without_cost} order(s) without cost yet` : (Number(f.recognised_revenue) > 0 && !Number(f.provider_cost_recorded) ? "No provider costs recorded yet" : "All recorded"))}
      ${kpi("Refunded to wallets", kes(f.refunded), "Unsent batches only")}
      ${kpi("Estimated cost, open plans", kes(f.est_cost_open_plans), "Based on cost at submission")}
    </div>
    <p class="${bad ? "form-error" : "form-hint"}" style="margin-top:var(--sp-3)">Integrity: ${bad ? "ATTENTION — " : "OK — "}${f.ledger_mismatched_plans} plan(s) with unbalanced ledger · ${f.r09_flags_batch_orders ?? "n/a"} R09 flag(s) on batch orders · ${f.r10_flags_schedule_customers ?? "n/a"} R10 flag(s) for scheduling customers.</p>
    <h4 style="margin:var(--sp-4) 0 var(--sp-2)">By service</h4>
    ${tableWrap(["Service", "Plans", "Charged"], (f.by_service || []).map((s) => `<tr><td>${esc(s.service_name)}</td><td>${formatNumber(s.plans)}</td><td>${kes(s.charged)}</td></tr>`), "No plans in this period.")}`;
}

async function risk() {
  const r = await rpc("smartschedule_admin_risk", {});
  return `
    <p class="form-hint">Live risk uses today's provider cost against each plan's still-open batches. POTENTIAL LOSS plans cannot be approved without a written loss override.</p>
    ${tableWrap(["Plan", "Customer", "Service", "Open revenue", "Est. cost", "Margin", "Risk", "Status", ""],
      (r.plans || []).map((p) => `<tr><td>${esc(dt(p.created_at))}</td><td>${esc(p.customer_email || "—")}</td><td>${esc(p.service_name || "")}</td>
        <td>${kes(p.risk?.open_revenue)}</td><td>${p.risk?.live_cost == null ? "—" : kes(p.risk.live_cost)}</td><td>${pct(p.risk?.margin_pct)}</td>
        <td>${riskBadge(p.risk)}${p.loss_override ? ` <span class="badge badge--accent">override</span>` : ""}</td><td>${statusBadge(p.status)}</td>
        <td><button type="button" class="btn btn--secondary btn--sm" data-ss-open="${esc(p.id)}" data-ss-goto-queue>Open</button></td></tr>`), "No open plans to assess.")}
    <h4 style="margin:var(--sp-4) 0 var(--sp-2)">Failed, uncertain or held batches</h4>
    ${tableWrap(["When", "Batch", "Amount", "Status", "Reason", ""],
      (r.failed_batches || []).map((b) => `<tr><td>${esc(dt(b.run_at))}</td><td>#${b.seq}</td><td>${kes(b.amount)}</td><td>${statusBadge(b.status)}</td><td>${esc(b.error || "—")}</td>
        <td><button type="button" class="btn btn--secondary btn--sm" data-ss-open="${esc(b.plan_id)}" data-ss-goto-queue>Open plan</button></td></tr>`), "Nothing needs review.")}`;
}

async function settings() {
  const d = await rpc("smartschedule_admin_get_settings", {});
  const s = d.settings;
  const num = (k, label, hint, min = 0, step = 1) => field(label, `<input name="${k}" type="number" min="${min}" step="${step}" value="${esc(s[k])}" required>`, hint);
  return `
    <form data-ss-settings novalidate>
      <div class="${s.enabled ? "form-hint" : "form-error"}" style="margin-bottom:var(--sp-3)">Global switch is currently <strong>${s.enabled ? "ON" : "OFF"}</strong>. Customers see SmartSchedule only while it is ON <em>and</em> a service is enabled below.</div>
      <div class="checkbox-row"><label><input type="checkbox" name="enabled" ${s.enabled ? "checked" : ""}> Enable SmartSchedule for customers</label></div>
      <div class="loyalty-admin-grid">
        ${num("markup_multiplier", "Price multiplier", "Provider cost × this (standard orders stay at the normal price). Minimum 1.", 1, 0.01)}
        ${num("min_batch_quantity", "Minimum batch size", "Or the service minimum, whichever is higher.", 1)}
        ${num("min_interval_minutes", "Minimum gap between batches (minutes)", "Not below 30.", 30)}
        ${num("max_horizon_days", "Furthest day ahead", "Days from now (1–60).", 1)}
        ${num("max_batches_per_plan", "Maximum batches per plan", "2–50.", 2)}
        ${num("max_pending_per_user", "Waiting plans per customer", "Limits plans awaiting approval.", 1)}
        ${num("grace_minutes", "Missed-batch grace (minutes)", "Batches later than this are held for review, never sent late.", 5)}
        ${field("Delivery window starts (Nairobi)", `<input name="window_start" type="time" value="${esc(String(s.window_start).slice(0, 5))}" required>`)}
        ${field("Delivery window ends (Nairobi)", `<input name="window_end" type="time" value="${esc(String(s.window_end).slice(0, 5))}" required>`)}
        ${num("risk_marginal_pct", "MARGINAL below margin %", "Plans under this margin are flagged.", 0, 0.5)}
        ${num("risk_loss_pct", "POTENTIAL LOSS below margin %", "Needs a written override to approve.", 0, 0.5)}
      </div>
      <p class="form-error" data-ss-settings-error role="alert"></p>
      <button type="submit" class="btn btn--primary btn--sm">Save settings</button>
    </form>`;
}

async function services() {
  const list = await rpc("smartschedule_admin_service_candidates", {});
  return `
    <p class="form-hint">Only services priced in KES from the provider, and not unit-priced, can be enabled. Nothing is enabled by default. Cost and margin here are for administrators only.</p>
    ${tableWrap(["Service", "Standard price /1000", "Provider cost /1000", "SmartSchedule price /1000", "Margin", "Min batch", "SmartSchedule"],
      (list || []).map((s) => `<tr><td>${esc(s.name)}<div class="muted" style="font-size:var(--fs-xs)">${esc(s.platform || "")}</div></td>
        <td>${kes(s.standard_price)}</td><td>${s.cost_per_1000 == null ? "—" : kes(s.cost_per_1000)}</td><td>${s.smart_price == null ? "—" : kes(s.smart_price)}</td><td>${pct(s.margin_pct)}</td>
        <td>${s.min_batch_quantity ?? "default"}</td>
        <td>${s.eligible ? `<label class="checkbox-row"><input type="checkbox" data-ss-svc="${esc(s.service_id)}" ${s.enabled ? "checked" : ""}> ${s.enabled ? "Enabled" : "Off"}</label>` : `<span class="muted" title="No KES provider cost">Not eligible</span>`}</td></tr>`),
      "No services available.")}`;
}

async function audit() {
  const rows = await rpc("smartschedule_admin_audit", { p_limit: 200, p_offset: 0, p_plan_id: null });
  return `<p class="form-hint">Every administrator action and system event, newest first. This history is append-only.</p>` +
    tableWrap(["When", "Who", "Action", "Target", "Reason / detail"],
      (rows || []).map((a) => `<tr><td>${esc(dt(a.at))}</td><td>${esc(a.actor_email || (a.source === "event" ? "system / customer" : "—"))}</td>
        <td>${esc(String(a.action).replace(/^smartschedule_/, "").replace(/_/g, " "))}</td><td>${esc(a.target_type || "")} ${esc(String(a.target_id || "").slice(0, 8))}</td>
        <td>${esc(a.reason || "")}</td></tr>`), "No activity recorded yet.");
}

/* -------------------------------- actions -------------------------------- */
const reasonField = (required, hint) => field(required ? "Reason (required)" : "Reason (optional)", `<textarea name="reason" rows="2" ${required ? "required minlength=\"10\"" : ""}></textarea>`, hint);
const done = (msg) => { showToast(msg, "success"); return refresh(); };

function planAction(action) {
  const id = st.plan;
  const simple = {
    approve: ["Approve this schedule?", "Approve", false, "Batches will start at their scheduled times."],
    reject: ["Reject and refund this schedule?", "Reject & refund", true, "The full amount returns to the customer's wallet once. The customer will see this reason, so keep it polite and free of internal or provider details."],
    pause: ["Pause this schedule?", "Pause", false, "Unsent batches are held until you resume."],
    resume: ["Resume this schedule?", "Resume", false, ""],
    cancel: ["Cancel and refund unsent batches?", "Cancel & refund", true, "Only batches not yet sent are refunded. Sent batches are not touched."],
  };
  if (action === "override_on") {
    return openModal({ title: "Authorise loss override", submitLabel: "Record override", fieldsHtml: reasonField(true, "Explain why a plan below the safe margin is acceptable. Recorded with your name and the time."),
      onSubmit: async (v) => { await rpc("smartschedule_admin_loss_override", { p_plan_id: id, p_allow: true, p_reason: v.reason }); await done("Loss override recorded."); } });
  }
  if (action === "override_off") {
    return openModal({ title: "Remove loss override", submitLabel: "Remove", fieldsHtml: reasonField(false),
      onSubmit: async (v) => { await rpc("smartschedule_admin_loss_override", { p_plan_id: id, p_allow: false, p_reason: v.reason || null }); await done("Loss override removed."); } });
  }
  const [title, label, needReason, hint] = simple[action];
  openModal({ title, submitLabel: label, fieldsHtml: reasonField(needReason, hint),
    onSubmit: async (v) => { await rpc("smartschedule_admin_decide", { p_plan_id: id, p_action: action, p_reason: v.reason || null }); await done(`Schedule ${action === "approve" ? "approved" : action === "reject" ? "rejected" : action === "pause" ? "paused" : action === "resume" ? "resumed" : "cancelled"}.`); } });
}

function batchAction(btn) {
  const id = btn.dataset.id, a = btn.dataset.ssBatch;
  if (a === "reschedule") {
    return openModal({ title: `Reschedule batch ${btn.dataset.seq}`, submitLabel: "Reschedule",
      fieldsHtml: field("New time (Nairobi)", `<input name="run_at" type="datetime-local" value="${esc(nairobiInput(btn.dataset.run))}" required>`, "Must respect the delivery window and gaps between batches.") + reasonField(false),
      onSubmit: async (v) => { await rpc("smartschedule_admin_batch_action", { p_batch_id: id, p_action: "reschedule", p_reason: v.reason || null, p_run_at: fromNairobi(v.run_at) }); await done("Batch rescheduled."); } });
  }
  const labels = { hold: "Hold this batch?", release: "Release this batch?", cancel_refund: "Refund this batch to the customer's wallet?" };
  openModal({ title: labels[a], submitLabel: { hold: "Hold", release: "Release", cancel_refund: "Refund" }[a], fieldsHtml: reasonField(a === "cancel_refund", a === "cancel_refund" ? "Credited once. Only unsent batches can be refunded." : ""),
    onSubmit: async (v) => { await rpc("smartschedule_admin_batch_action", { p_batch_id: id, p_action: a, p_reason: v.reason || null }); await done("Done."); } });
}

async function onClick(e) {
  const t = e.target;
  const open = t.closest("[data-ss-open]");
  if (open) { st.plan = open.dataset.ssOpen; if (open.hasAttribute("data-ss-goto-queue")) { st.tab = "queue"; root.querySelectorAll("[data-ss-tab]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.ssTab === "queue"))); } return void show("queue"); }
  if (t.closest("[data-ss-back]")) { st.plan = null; return void show("queue"); }
  const fl = t.closest("[data-ss-filter]"); if (fl) { st.filter = fl.dataset.ssFilter; return void show("queue"); }
  const pa = t.closest("[data-ss-plan-action]"); if (pa) return planAction(pa.dataset.ssPlanAction);
  const ba = t.closest("[data-ss-batch]"); if (ba) return batchAction(ba);
  const sv = t.closest("[data-ss-svc]");
  if (sv) {
    const on = sv.checked; sv.disabled = true;
    try { await rpc("smartschedule_admin_set_service", { p_service_id: sv.dataset.ssSvc, p_enabled: on, p_min_batch: null }); showToast(on ? "Service enabled for SmartSchedule." : "Service turned off.", "success"); }
    catch (err) { sv.checked = !on; showToast(err.message, "error"); }
    sv.disabled = false; return void refresh();
  }
}

root_submit();
function root_submit() {
  document.addEventListener("submit", async (e) => {
    const f = e.target.closest && e.target.closest("[data-ss-settings]");
    if (!f || !root || !root.contains(f)) return;
    e.preventDefault();
    const err = f.querySelector("[data-ss-settings-error]"); err.textContent = "";
    const fd = new FormData(f), p = { enabled: fd.get("enabled") === "on" };
    for (const [k, v] of fd.entries()) if (k !== "enabled") p[k] = k.startsWith("window_") ? v : Number(v);
    if (p.enabled && !window.confirm("Turn SmartSchedule ON for customers? They will only see services you have enabled.")) return;
    try { await rpc("smartschedule_admin_set_settings", { p_settings: p }); showToast("Settings saved.", "success"); await refresh(); }
    catch (ex) { err.textContent = ex.message; }
  });
}

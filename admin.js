/**
 * BTECH SMM — Admin Module (Supabase — Phase 2A)
 * ----------------------------------------------------------------
 * Backed by real cross-user data, so this checks the signed-in
 * user's `role` (from the `profiles` table) before rendering
 * anything. RLS also independently blocks a non-admin from reading
 * other users' orders/profiles even if this client-side check were
 * bypassed — this check exists for a clean UI message, not as the
 * security boundary itself. The "Admin" nav link is also now hidden
 * for non-admins (see navigation.js) so the panel isn't advertised
 * to accounts that can't use it — but that's a UX nicety on top of,
 * not instead of, the RLS + role check enforcement here.
 *
 * The Users section reads every row from `profiles` live — the
 * `profiles_select_admin` RLS policy in schema.sql is what actually
 * allows an admin account to see rows other than their own; this
 * module doesn't grant that itself.
 *
 * To make your own account an admin, run in the Supabase SQL editor:
 *   update public.profiles set role = 'admin' where email = 'you@example.com';
 */

import { supabase } from "./supabase.js";
import { AuthService } from "./auth.js";
import { ServicesService, ServicesData } from "./services.js";
import { initLoyaltyAdmin } from "./loyalty-admin.js";
import { initAmbassadorAdmin } from "./ambassador-admin.js";
import { initAdminDashboard } from "./admin-dashboard.js";
import { formatCurrency, formatNumber, formatDate, formatDateTime, escapeHtml, setText, debounce, setButtonLoading, showToast, generateId, friendlyError } from "./utils.js";

const STATUS_LABEL = { pending: "Pending", processing: "Processing", completed: "Completed", cancelled: "Cancelled" };
const PAYMENT_LABEL = { unpaid: "Awaiting payment", paid: "Paid", refunded: "Refunded" };

let _users = [];

function renderRestricted() {
  const main = document.querySelector("#main .container");
  if (!main) return;
  main.innerHTML = `
    <div class="empty-state">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M12 3l7 3v6c0 4.5-3 8-7 9-4-1-7-4.5-7-9V6l7-3z"/></svg>
      <h3>Admin access required</h3>
      <p>Your account doesn't have admin access. Contact an existing admin if you believe this is a mistake.</p>
      <a href="dashboard" class="btn btn--primary">Back to dashboard</a>
    </div>`;
}

function userInitials(name, email) {
  const source = (name || "").trim() || (email || "U");
  return source
    .split(" ")
    .map((p) => p[0])
    .filter(Boolean)
    .slice(0, 2)
    .join("")
    .toUpperCase();
}

function renderUsersTable(rows) {
  const body = document.querySelector("[data-admin-users-body]");
  const empty = document.querySelector("[data-admin-users-empty]");
  const table = body?.closest("table");
  if (!body) return;

  if (rows.length === 0) {
    if (table) table.hidden = true;
    if (empty) empty.hidden = false;
    return;
  }
  if (table) table.hidden = false;
  if (empty) empty.hidden = true;

  body.innerHTML = rows
    .map(
      (u) => `<tr>
        <td data-label="User">
          <div style="display:flex;align-items:center;gap:var(--sp-2)">
            <span class="avatar" style="width:28px;height:28px;font-size:var(--fs-xs)">${userInitials(u.name, u.email)}</span>
            <span>${escapeHtml(u.name || "—")}</span>
          </div>
        </td>
        <td data-label="Email">${escapeHtml(u.email)}</td>
        <td data-label="Role"><span class="badge ${u.role === "admin" ? "badge--accent" : ""}">${u.role === "admin" ? "Admin" : "Customer"}</span></td>
        <td data-label="Joined">${formatDate(u.created_at)}</td>
      </tr>`
    )
    .join("");
}

function initUsersSearch() {
  const input = document.querySelector("[data-users-search]");
  if (!input || input.dataset.wired) return;
  input.dataset.wired = "true";
  input.addEventListener(
    "input",
    debounce(() => {
      const query = input.value.trim().toLowerCase();
      const filtered = !query
        ? _users
        : _users.filter((u) => (u.name || "").toLowerCase().includes(query) || (u.email || "").toLowerCase().includes(query));
      renderUsersTable(filtered);
    }, 200)
  );
}

function requestStatusBadge(status) {
  const cls = status === "approved" ? "completed" : status === "rejected" ? "cancelled" : "pending";
  const label = status === "approved" ? "Approved" : status === "rejected" ? "Rejected" : "Pending";
  return `<span class="badge badge--status badge--${cls}">${label}</span>`;
}

function renderRequestActionCell(id, isPending) {
  if (!isPending) return "—";
  return `
    <div style="display:flex;gap:6px;flex-wrap:wrap">
      <button type="button" class="btn btn--secondary btn--sm" data-review-approve="${id}">Approve</button>
      <button type="button" class="btn btn--secondary btn--sm" data-review-reject="${id}">Reject</button>
    </div>`;
}

async function loadCancellations(profileById) {
  const body = document.querySelector("[data-admin-cancellations-body]");
  const empty = document.querySelector("[data-admin-cancellations-empty]");
  const { data, error } = await supabase.from("order_cancellations").select("*").order("requested_at", { ascending: false });
  const rows = error ? [] : data || [];

  setText("[data-admin-cancellations-count]", String(rows.filter((r) => r.status === "pending").length));

  if (!body) return;
  const table = body.closest("table");
  if (rows.length === 0) {
    if (table) table.hidden = true;
    if (empty) empty.hidden = false;
    return;
  }
  if (table) table.hidden = false;
  if (empty) empty.hidden = true;

  body.innerHTML = rows
    .map(
      (r) => `<tr data-cancellation-row="${r.id}">
        <td data-label="Order ID">${escapeHtml(r.order_id)}</td>
        <td data-label="Customer">${escapeHtml(profileById.get(r.user_id)?.email || "—")}</td>
        <td data-label="Reason">${escapeHtml(r.reason || "—")}</td>
        <td data-label="Requested">${formatDateTime(r.requested_at)}</td>
        <td data-label="Status">${requestStatusBadge(r.status)}</td>
        <td data-label="Action">${renderRequestActionCell(r.id, r.status === "pending")}</td>
      </tr>`
    )
    .join("");

  body.querySelectorAll("[data-review-approve]").forEach((btn) =>
    btn.addEventListener("click", () => reviewCancellation(btn.dataset.reviewApprove, true))
  );
  body.querySelectorAll("[data-review-reject]").forEach((btn) =>
    btn.addEventListener("click", () => reviewCancellation(btn.dataset.reviewReject, false))
  );
}

async function reviewCancellation(requestId, approve) {
  let note = "";
  if (!approve) {
    note = window.prompt("Optional reason for rejecting this cancellation request:") || "";
  }
  const { error } = await supabase.rpc("review_cancellation_request", { p_request_id: requestId, p_approve: approve, p_admin_note: note });
  if (error) {
    alert(error.message || "Something went wrong. Please try again.");
    return;
  }
  await initAdminPage();
}

async function loadRefunds(profileById) {
  const body = document.querySelector("[data-admin-refunds-body]");
  const empty = document.querySelector("[data-admin-refunds-empty]");
  const { data, error } = await supabase.from("refund_requests").select("*").order("requested_at", { ascending: false });
  const rows = error ? [] : data || [];

  setText("[data-admin-refunds-count]", String(rows.filter((r) => r.status === "pending").length));

  if (!body) return;
  const table = body.closest("table");
  if (rows.length === 0) {
    if (table) table.hidden = true;
    if (empty) empty.hidden = false;
    return;
  }
  if (table) table.hidden = false;
  if (empty) empty.hidden = true;

  body.innerHTML = rows
    .map(
      (r) => `<tr data-refund-row="${r.id}">
        <td data-label="Order ID">${escapeHtml(r.order_id)}</td>
        <td data-label="Customer">${escapeHtml(profileById.get(r.user_id)?.email || "—")}</td>
        <td data-label="Amount">${formatCurrency(Number(r.amount))}</td>
        <td data-label="Reason">${escapeHtml(r.reason || "—")}</td>
        <td data-label="Requested">${formatDateTime(r.requested_at)}</td>
        <td data-label="Status">${requestStatusBadge(r.status)}</td>
        <td data-label="Action">${renderRequestActionCell(r.id, r.status === "pending")}</td>
      </tr>`
    )
    .join("");

  body.querySelectorAll("[data-review-approve]").forEach((btn) =>
    btn.addEventListener("click", () => reviewRefund(btn.dataset.reviewApprove, true))
  );
  body.querySelectorAll("[data-review-reject]").forEach((btn) =>
    btn.addEventListener("click", () => reviewRefund(btn.dataset.reviewReject, false))
  );
}

async function reviewRefund(requestId, approve) {
  let note = "";
  if (!approve) {
    note = window.prompt("Optional reason for rejecting this refund request:") || "";
  }
  const { error } = await supabase.rpc("review_refund_request", { p_request_id: requestId, p_approve: approve, p_admin_note: note });
  if (error) {
    alert(error.message || "Something went wrong. Please try again.");
    return;
  }
  await initAdminPage();
}

const PROVIDER_NAME = "Delix Gains";

function fmtDateTimeOrDash(iso) {
  return iso ? formatDateTime(iso) : "—";
}

async function invokeProvider(action, extra = {}) {
  const { data, error } = await supabase.functions.invoke("delix-provider", { body: { action, ...extra } });

  // Every expected outcome (success or handled failure) now comes back as
  // HTTP 200 with { ok, ... } — see the Edge Function's router comment for
  // why. So `error` here should only ever fire for a genuine network-level
  // failure: function not deployed, wrong name, CORS blocked, DNS/fetch
  // failure. Surface real diagnostic detail for that case instead of a
  // single generic string, since that's exactly the class of failure that
  // needs a human to actually look at devtools.
  if (error) {
    console.error("[provider] network-level invoke failure:", error);
    const detail = error?.message || error?.name || "no further detail available";
    throw new Error(
      `Could not reach the provider function (${detail}). Check that "delix-provider" is deployed under that exact name, and check the browser Network tab / Supabase Edge Function logs for more.`
    );
  }

  if (!data?.ok) {
    throw new Error(data?.error || "The provider function returned an unexpected response.");
  }

  return data;
}

function setProviderMessage(text, isError = false) {
  const el = document.querySelector("[data-provider-message]");
  if (!el) return;
  el.textContent = text || "";
  el.style.color = isError ? "var(--color-error)" : "";
}

async function loadProviderMappings() {
  const body = document.querySelector("[data-provider-mappings-body]");
  const empty = document.querySelector("[data-provider-mappings-empty]");
  if (!body) return;

  const { data: provider } = await supabase.from("providers").select("id, active").eq("name", PROVIDER_NAME).single();
  if (!provider) {
    setProviderMessage(`No "${PROVIDER_NAME}" provider row found — run migration_delix_provider.sql.`, true);
    return;
  }

  const { data: mappings } = await supabase
    .from("provider_services")
    .select("*, services(name)")
    .eq("provider_id", provider.id)
    .not("service_id", "is", null)
    .order("last_provider_sync", { ascending: false });

  const rows = mappings || [];
  const table = body.closest("table");

  // Server-computed purchasability per service (migration_delix_order_safety.sql). If the migration is not applied yet
  // this simply returns nothing and the table behaves exactly as before.
  const avail = new Map();
  let availRows = [];
  try {
    const { data: a, error: aerr } = await supabase.rpc("admin_service_availability");
    if (!aerr && Array.isArray(a)) { availRows = a; a.forEach((x) => avail.set(String(x.service_id), x)); }
  } catch (_e) { /* optional */ }
  renderUnpurchasable(table, availRows);
  loadCatalogueTools().catch(() => {});
  // Delivery-speed labels (migration_service_speed.sql). Optional: without it the control simply does not appear.
  const pinned = new Set(); let pinAvailable = false;
  try {
    const { data: pfd, error: pferr } = await supabase.rpc("admin_price_follow_get");
    if (!pferr && pfd) { pinAvailable = true; (pfd.pinned || []).forEach((id) => pinned.add(String(id))); }
  } catch (_e) { /* optional */ }
  const speedMap = new Map();
  try {
    const { data: sp, error: sperr } = await supabase.rpc("admin_service_speeds");
    if (!sperr && Array.isArray(sp)) sp.forEach((x) => speedMap.set(String(x.service_id), x));
  } catch (_e) { /* optional */ }

  if (rows.length === 0) {
    if (table) table.hidden = true;
    if (empty) empty.hidden = false;
    return;
  }
  if (table) table.hidden = false;
  if (empty) empty.hidden = true;

  body.innerHTML = rows
    .map((m) => {
      const av = avail.get(String(m.service_id));
      const code = av?.status?.code;
      // "OK" means the server verified this mapping against the last successful Delix catalogue and it is purchasable,
      // not merely that a record exists. Temporary problems are labelled separately from confirmed removal.
      const syncBadge = av
        ? code === "ok" || code === "internal"
          ? `<span class="badge badge--status badge--completed">OK · verified</span>`
          : code === "removed_from_provider"
            ? `<span class="badge badge--status badge--cancelled">Not found on provider</span>`
            : code === "unverified" || code === "stale"
              ? `<span class="badge badge--status badge--pending">Needs verification</span>`
              : `<span class="badge badge--status badge--cancelled">Blocked</span>`
        : m.provider_sync_ok === true
          ? `<span class="badge badge--status badge--completed">OK</span>`
          : m.provider_sync_ok === false
            ? `<span class="badge badge--status badge--cancelled">Not found on provider</span>`
            : `<span class="badge badge--status badge--pending">Not yet synced</span>`;
      const reason = av && av.status && av.status.purchasable === false && av.status.reason ? `<div class="muted" style="font-size:.8rem;margin-top:4px;max-width:280px">${escapeHtml(av.status.reason)}</div>` : "";
      const spd = speedMap.get(String(m.service_id));
      const visToggle = spd ? `<label class="muted" style="display:flex;gap:6px;align-items:center;font-size:.8rem;margin-top:6px">Speed label
        <select data-speed-set="${escapeHtml(String(m.service_id))}" style="font-size:.8rem">
          ${[["auto", spd.measured_tier ? `Auto (measured: ${spd.measured_tier})` : "Auto (no data: none shown)"], ["fast", "Fast"], ["normal", "Normal"], ["slow", "Slow"], ["none", "Hide label"]].map(([v, t]) => `<option value="${v}" ${(spd.override || "auto") === v ? "selected" : ""}>${escapeHtml(t)}</option>`).join("")}
        </select></label>` : "";
      const pin = pinAvailable ? `<label class="muted" style="display:flex;gap:6px;align-items:center;font-size:.8rem;margin-top:6px"><input type="checkbox" data-price-pin="${escapeHtml(String(m.service_id))}" ${pinned.has(String(m.service_id)) ? "checked" : ""}> Pin price (never auto-change)</label>` : "";
      return `<tr>
        <td data-label="BTECH Service">${escapeHtml(m.services?.name || m.service_id)}</td>
        <td data-label="Delix Service ID">${escapeHtml(m.provider_service_ref)}</td>
        <td data-label="Provider Name">${escapeHtml(m.provider_name || "—")}</td>
        <td data-label="Delix rate (KES)">${m.provider_rate != null ? "KSh " + Number(m.provider_rate).toFixed(4).replace(/\.?0+$/, "") : "—"}</td>
        <td data-label="Refill / Cancel">${m.provider_refill ? "✓" : "✕"} / ${m.provider_cancel ? "✓" : "✕"}</td>
        <td data-label="Status">${syncBadge}${reason}${visToggle}${pin}</td>
        <td data-label="Last Synced">${fmtDateTimeOrDash(m.last_provider_sync)}</td>
        <td data-label="">
          <div style="display:flex;gap:6px">
            <button type="button" class="btn btn--secondary btn--sm" data-edit-mapping="${m.id}" data-current-ref="${escapeHtml(m.provider_service_ref)}">Edit</button>
            <button type="button" class="btn btn--secondary btn--sm" data-unmap="${m.id}">Unmap</button>
          </div>
        </td>
      </tr>`;
    })
    .join("");

  body.querySelectorAll("[data-price-pin]").forEach((cb) =>
    cb.addEventListener("change", async () => {
      const { error } = await supabase.rpc("admin_price_follow_pin", { p_service_id: cb.dataset.pricePin, p_pinned: cb.checked });
      if (error) { cb.checked = !cb.checked; setProviderMessage(error.message, true); return; }
      setProviderMessage(cb.checked ? "Price pinned: automatic price follow will not change this service." : "Price unpinned: it now follows the Delix rate.");
    })
  );
  body.querySelectorAll("[data-speed-set]").forEach((sel) =>
    sel.addEventListener("change", async () => {
      const { error } = await supabase.rpc("admin_set_service_speed", { p_service_id: sel.dataset.speedSet, p_tier: sel.value });
      if (error) { setProviderMessage(error.message, true); return; }
      setProviderMessage(sel.value === "auto" ? "Speed label set to automatic (from Delix's measured average)." : "Speed label saved. Syncs never overwrite it.");
    })
  );


  body.querySelectorAll("[data-edit-mapping]").forEach((btn) =>
    btn.addEventListener("click", async () => {
      const next = window.prompt("New Delix service ID for this mapping:", btn.dataset.currentRef);
      if (!next || next.trim() === "" || next.trim() === btn.dataset.currentRef) return;
      try {
        await invokeProvider("update-mapping", { mapping_id: btn.dataset.editMapping, provider_service_ref: next.trim() });
        await Promise.all([loadProviderMappings(), loadProviderCatalogue()]);
        setProviderMessage("Mapping updated. Click Sync Services to pull its live rate/details.");
      } catch (err) {
        setProviderMessage(err.message, true);
      }
    })
  );

  body.querySelectorAll("[data-unmap]").forEach((btn) =>
    btn.addEventListener("click", async () => {
      if (!confirm("Unmap this BTECH service from Delix Gains? The catalogue entry itself is kept, just unlinked.")) return;
      try {
        await invokeProvider("unmap-service", { mapping_id: btn.dataset.unmap });
        await Promise.all([loadProviderMappings(), loadProviderCatalogue()]);
      } catch (err) {
        setProviderMessage(err.message, true);
      }
    })
  );
}

/** Active services that cannot currently be purchased (unmapped, removed at Delix, unverified, ...), with the reason. */
function renderUnpurchasable(table, availRows) {
  if (!table) return;
  let box = document.querySelector("[data-unpurchasable]");
  if (!box) {
    box = document.createElement("div");
    box.setAttribute("data-unpurchasable", "");
    box.style.marginTop = "1rem";
    table.insertAdjacentElement("afterend", box);
  }
  const bad = (availRows || []).filter((x) => x.active && x.status && x.status.purchasable === false);
  if (!availRows || availRows.length === 0) { box.innerHTML = ""; return; }
  if (bad.length === 0) { box.innerHTML = `<p class="muted" style="font-size:.9rem">All active services have a verified fulfilment route.</p>`; return; }
  box.innerHTML = `<h4 style="margin:0 0 .5rem">Not purchasable right now (${bad.length})</h4>
    <ul style="margin:0;padding-left:1.1rem;font-size:.88rem">${bad.map((x) => `<li><strong>${escapeHtml(x.name || x.service_id)}</strong> — ${escapeHtml(x.status.reason || x.status.code)}<em>(hidden from customers)</em> <span class="badge badge--status badge--${STATE_TONE[x.state] || "pending"}">${escapeHtml(String(x.state || "").replace(/_/g, " "))}</span></li>`).join("")}</ul>`;
}

/* ---------------- Catalogue auto-sync tools (admin only; all rules are enforced in the database) ------------------ */
const fmtKes = (v) => (v == null ? "—" : "KSh " + Number(v).toFixed(4).replace(/\.?0+$/, ""));
const STATE_TONE = { AVAILABLE: "completed", UNAVAILABLE: "cancelled", PENDING_VERIFICATION: "pending", PROVIDER_ERROR: "cancelled", DISABLED_BY_ADMIN: "cancelled", NEEDS_REVIEW: "pending" };
const CAT_TONE = { UP_TO_DATE: "completed", SYNCHRONISING: "pending", STALE: "pending", SYNC_FAILED: "cancelled" };
const HEALTH_TONE = { HEALTHY: "completed", DEGRADED: "pending", OFFLINE: "cancelled", AUTHENTICATION_ERROR: "cancelled", UNKNOWN: "pending" };

async function loadCatalogueTools() {
  let box = document.querySelector("[data-catalogue-tools]");
  const table = document.querySelector("[data-provider-mappings-body]")?.closest("table");
  if (!box) {
    if (!table) return;
    box = document.createElement("div");
    box.setAttribute("data-catalogue-tools", "");
    box.style.marginTop = "1.25rem";
    (document.querySelector("[data-unpurchasable]") || table).insertAdjacentElement("afterend", box);
    box.addEventListener("click", onCatalogueToolsClick);
    box.addEventListener("change", onCatalogueToolsChange);
  }
  const safe = async (name, args) => { try { const { data, error } = await supabase.rpc(name, args); return error ? null : data; } catch (_e) { return null; } };
  const [review, history, cfg0, health, cstat, spdCfg, pf] = await Promise.all([
    safe("admin_catalogue_review"), safe("admin_catalogue_sync_history", { p_limit: 5 }), safe("admin_catalogue_sync_config_get"), safe("admin_provider_health"), safe("admin_catalogue_status"), safe("admin_speed_settings_get"), safe("admin_price_follow_get"),
  ]);
  const cfg = cfg0 || (await safe("admin_catalogue_sync_settings_get"));
  const cfgMin = cfg ? Number(cfg.interval_minutes) || (Number(cfg.interval_hours) || 6) * 60 : 15;
  if (review === null && history === null) { box.innerHTML = ""; return; } // migration not applied yet
  const hs = health && health.status;
  const healthHtml = health ? `<p style="margin:0 0 .75rem"><strong>Provider connection:</strong> <span class="badge badge--status badge--${HEALTH_TONE[hs] || "pending"}">${escapeHtml(String(hs).replace("_", " "))}</span> <span class="muted" style="font-size:.85rem">${escapeHtml(health.why || "")} Last success: ${fmtDateTimeOrDash(health.last_success)} · last catalogue sync: ${fmtDateTimeOrDash(health.last_successful_sync)} · last availability check: ${fmtDateTimeOrDash(health.last_availability_check)} · last order sent: ${fmtDateTimeOrDash(health.last_successful_order)}${health.latency_ms != null ? " · response " + Math.round(Number(health.latency_ms)) + " ms" : ""}</span></p>` : "";
  const st = cstat && cstat.states ? cstat.states : null;
  const catHtml = cstat ? `<p style="margin:0 0 .75rem"><strong>Catalogue:</strong> <span class="badge badge--status badge--${CAT_TONE[cstat.catalogue] || "pending"}">${escapeHtml(String(cstat.catalogue).replace(/_/g, " "))}</span> <span class="muted" style="font-size:.85rem">Last successful sync: ${fmtDateTimeOrDash(cstat.last_successful_sync)}${st ? " · " + Number(st.AVAILABLE || 0) + " available · " + Number(st.UNAVAILABLE || 0) + " unavailable · " + Number(st.PENDING_VERIFICATION || 0) + " pending · " + Number(st.PROVIDER_ERROR || 0) + " provider error · " + Number(st.NEEDS_REVIEW || 0) + " needs review · " + Number(st.DISABLED_BY_ADMIN || 0) + " disabled by admin" : ""}</span>${(cstat.latest_errors || []).length ? `<br><span class="muted" style="font-size:.8rem">Latest sync problems: ${cstat.latest_errors.map((e) => fmtDateTimeOrDash(e.at) + " " + escapeHtml(e.code || e.status)).join(" · ")}</span>` : ""}</p>` : "";
  const rev = (review || []).map((r) => `<tr data-review-row="${escapeHtml(r.provider_ref)}">
      <td data-label="Provider service">${escapeHtml(r.name || "—")}<div class="muted" style="font-size:.78rem">#${escapeHtml(r.provider_ref)} · ${escapeHtml(r.provider_category || "")}${r.provider_type ? " · " + escapeHtml(r.provider_type) : ""}</div></td>
      <td data-label="Why">${escapeHtml(r.reason || "")}</td>
      <td data-label="Cost → price">${fmtKes(r.provider_cost)} → ${r.suggested_price != null ? fmtKes(r.suggested_price) : "—"}</td>
      <td data-label=""><div style="display:flex;gap:6px"><button type="button" class="btn btn--secondary btn--sm" data-review-approve="${escapeHtml(r.provider_ref)}" data-platform="${escapeHtml(r.platform || "")}" data-category="${escapeHtml(r.category || "")}" data-name="${escapeHtml(r.name || "")}">Publish…</button><button type="button" class="btn btn--secondary btn--sm" data-review-dismiss="${escapeHtml(r.provider_ref)}">Dismiss</button></div></td></tr>`).join("");
  const hist = (history || []).map((h) => `<tr><td data-label="Started">${fmtDateTimeOrDash(h.started_at)}</td><td data-label="Run">${escapeHtml(h.trigger)}</td><td data-label="Result"><span class="badge badge--status badge--${h.status === "success" ? "completed" : h.status === "running" ? "pending" : "cancelled"}">${escapeHtml(h.status)}</span>${h.error_code ? ` <span class="muted">${escapeHtml(h.error_code)}</span>` : ""}</td>
      <td data-label="Counts" class="muted" style="font-size:.85rem">${h.retrieved ?? "—"} received · ${h.imported ?? 0} imported · ${h.updated ?? 0} updated · ${h.unchanged ?? 0} unchanged · ${h.skipped ?? 0} skipped · ${h.needs_review ?? 0} review · ${h.unavailable ?? 0} unavailable · ${h.errors ?? 0} errors</td></tr>`).join("");
  box.innerHTML = `${healthHtml}${catHtml}
    <details ${review && review.length ? "open" : ""} style="margin-bottom:.75rem"><summary><strong>Needs review (${(review || []).length})</strong> <span class="muted">services the sync would not publish automatically</span></summary>
      ${rev ? `<div class="table-card"><table class="data-table"><thead><tr><th>Provider service</th><th>Why</th><th>Cost → price (+30%)</th><th></th></tr></thead><tbody>${rev}</tbody></table></div>` : `<p class="muted">Nothing is waiting for review.</p>`}</details>
    <details style="margin-bottom:.75rem"><summary><strong>Sync history</strong></summary>
      ${hist ? `<div class="table-card"><table class="data-table"><thead><tr><th>Started</th><th>Run</th><th>Result</th><th>Counts</th></tr></thead><tbody>${hist}</tbody></table></div>` : `<p class="muted">No syncs recorded yet.</p>`}</details>
    ${pf ? `<details open style="margin-bottom:.75rem"><summary><strong>Automatic price follow</strong> ${Number(pf.below_cost_now) > 0 ? `<span class="badge badge--status badge--cancelled">${Number(pf.below_cost_now)} selling below cost</span>` : `<span class="badge badge--status badge--completed">no loss-making services</span>`}</summary>
      <div style="display:flex;flex-wrap:wrap;gap:.75rem;align-items:center;margin:.5rem 0">
        <label><input type="checkbox" data-pf-enabled ${pf.enabled ? "checked" : ""}> Keep prices at Delix rate +</label>
        <label><input type="number" min="0" max="500" step="1" value="${Number(pf.margin_percent)}" data-pf-margin style="width:4.5rem"> %</label>
        <button type="button" class="btn btn--secondary btn--sm" data-pf-save>Save</button>
        <span class="muted" style="font-size:.8rem">Runs after every successful sync. Prices below target are raised. Auto-set prices follow Delix down as well. A price you set higher by hand is never lowered. Use "Pin price" on a mapping row to exclude a service.</span></div>
      <p class="muted" style="margin:.25rem 0">${Number(pf.below_target_now)} service(s) currently below target. Changing the percentage raises every price that falls below the new target on the next sync.</p>
      ${(pf.held || []).length ? `<div style="margin:.5rem 0"><strong>Held for your approval</strong> <span class="muted" style="font-size:.8rem">(Delix price moved unusually far; nothing was changed)</span>
        ${pf.held.map((h) => `<div style="display:flex;gap:.5rem;align-items:center;flex-wrap:wrap;margin:.25rem 0;font-size:.85rem">${escapeHtml(h.name)}: Ksh ${Number(h.old_price)} → ${Number(h.proposed_price)} (Delix rate ${h.previous_rate != null ? Number(h.previous_rate) + " → " : ""}${Number(h.new_rate)}) <button type="button" class="btn btn--primary btn--sm" data-pf-apply="${escapeHtml(String(h.service_id))}">Apply</button></div>`).join("")}</div>` : ""}
      ${(pf.recent || []).length ? `<details><summary class="muted" style="font-size:.85rem">Recent automatic price changes</summary><div style="font-size:.8rem;margin-top:.25rem">${pf.recent.map((c) => `<div>${fmtDateTimeOrDash(c.at)} · ${escapeHtml(c.name)}: Ksh ${Number(c.old_price)} → ${Number(c.new_price)} <span class="muted">(${escapeHtml(String(c.reason).replace(/_/g, " "))}; Delix rate ${c.new_rate != null ? Number(c.new_rate) : "?"})</span></div>`).join("")}</div></details>` : ""}
    </details>` : ""}
    ${spdCfg ? `<details style="margin-bottom:.75rem"><summary><strong>Delivery speed labels</strong></summary>
      <div style="display:flex;flex-wrap:wrap;gap:.75rem;align-items:center;margin:.5rem 0">
        <label>Fast = up to <input type="number" min="1" value="${Number(spdCfg.fast_max_minutes)}" data-speed-fast style="width:5rem"> min per 1,000</label>
        <label>Slow = more than <input type="number" min="2" value="${Number(spdCfg.slow_min_minutes)}" data-speed-slow style="width:5rem"> min per 1,000</label>
        <button type="button" class="btn btn--secondary btn--sm" data-speed-save>Save</button>
        <span class="muted" style="font-size:.8rem">Labels come from the provider's measured average delivery time. Services without a measurement show no label unless you set one on the mapping row.</span></div></details>` : ""}
    <details style="margin-bottom:.75rem"><summary><strong>Automatic sync &amp; pricing</strong></summary>
      <div style="display:flex;flex-wrap:wrap;gap:.75rem;align-items:center;margin:.5rem 0">
        <label style="display:flex;gap:6px;align-items:center"><input type="checkbox" data-sync-enabled ${cfg && cfg.enabled ? "checked" : ""}> Scheduled sync enabled</label>
        <label>every <input type="number" min="5" max="10080" value="${cfgMin}" data-sync-interval style="width:5rem"> minutes (minimum 5)</label>
        <button type="button" class="btn btn--secondary btn--sm" data-sync-save>Save</button>
        <span class="muted" style="font-size:.8rem">A schedule also needs the CATALOGUE_AUTOSYNC secret and a scheduler call (see the migration notes). Manual sync always works.</span></div>
      <div style="display:flex;flex-wrap:wrap;gap:.5rem;align-items:center;margin:.75rem 0 .25rem">
        <strong>Bulk price:</strong>
        <select data-bulk-scope><option value="new">Imported services never hand-edited</option><option value="platform">A platform</option><option value="category">A platform + category</option></select>
        <input data-bulk-platform placeholder="platform e.g. instagram" style="width:11rem"><input data-bulk-category placeholder="category (optional)" style="width:11rem">
        <label>cost + <input type="number" min="0" max="500" value="30" data-bulk-percent style="width:4rem"> %</label>
        <label style="display:flex;gap:6px;align-items:center"><input type="checkbox" data-bulk-manual> also overwrite hand-edited prices</label>
        <button type="button" class="btn btn--secondary btn--sm" data-bulk-preview>Preview</button>
        <button type="button" class="btn btn--primary btn--sm" data-bulk-apply disabled>Apply</button></div>
      <div class="muted" data-bulk-result style="font-size:.85rem"></div></details>`;
}

function bulkArgs(box, dry) {
  const scope = box.querySelector("[data-bulk-scope]").value;
  return { p_scope: scope, p_service_ids: null, p_platform: box.querySelector("[data-bulk-platform]").value.trim().toLowerCase() || null,
    p_category: box.querySelector("[data-bulk-category]").value.trim() || null, p_percent: Number(box.querySelector("[data-bulk-percent]").value),
    p_include_manual: box.querySelector("[data-bulk-manual]").checked, p_dry_run: dry };
}

async function onCatalogueToolsClick(e) {
  const box = e.currentTarget;
  const t = e.target.closest("button");
  if (!t) return;
  try {
    if (t.hasAttribute("data-review-approve")) {
      const platform = (window.prompt("Platform id (facebook, instagram, tiktok, youtube, whatsapp or x):", t.dataset.platform || "") || "").trim().toLowerCase();
      if (!platform) return;
      const category = (window.prompt("Category id (lowercase, dashes), e.g. instagram-followers:", t.dataset.category || `${platform}-`) || "").trim().toLowerCase();
      if (!category) return;
      const name = (window.prompt("Service name shown to customers (provider name is never shown):", t.dataset.name || "") || "").trim();
      const { data, error } = await supabase.rpc("admin_catalogue_review_approve", { p_ref: t.dataset.reviewApprove, p_platform: platform, p_category: category, p_name: name || null });
      if (error || !data?.ok) throw new Error(error?.message || `Not published (${data?.reason || "unknown"}).`);
      showToast("Service published at cost + 30%.", "success");
      _adminServices = await loadAdminServices(); renderAdminServicesTable();
    } else if (t.hasAttribute("data-review-dismiss")) {
      if (!confirm("Dismiss this provider service? It will not be offered for import again.")) return;
      const { data, error } = await supabase.rpc("admin_catalogue_review_dismiss", { p_ref: t.dataset.reviewDismiss });
      if (error || !data?.ok) throw new Error(error?.message || "Could not dismiss.");
    } else if (t.hasAttribute("data-sync-save")) {
      const { error } = await supabase.rpc("admin_catalogue_sync_config", { p_enabled: box.querySelector("[data-sync-enabled]").checked, p_interval_minutes: Number(box.querySelector("[data-sync-interval]").value) });
      if (error) throw new Error(error.message);
      showToast("Sync settings saved.", "success");
    } else if (t.hasAttribute("data-pf-save")) {
      const { error } = await supabase.rpc("admin_price_follow_config", { p_enabled: box.querySelector("[data-pf-enabled]").checked, p_margin: Number(box.querySelector("[data-pf-margin]").value) });
      if (error) throw new Error(error.message);
      showToast("Automatic price follow saved. It applies from the next sync.", "success");
    } else if (t.hasAttribute("data-pf-apply")) {
      const { data, error } = await supabase.rpc("admin_price_follow_apply", { p_service_id: t.dataset.pfApply });
      if (error || !data?.ok) throw new Error(error?.message || `Not applied (${data?.reason || "unknown"}).`);
      showToast(`Price set to Ksh ${data.price}.`, "success");
      _adminServices = await loadAdminServices(); renderAdminServicesTable();
    } else if (t.hasAttribute("data-speed-save")) {
      const { error } = await supabase.rpc("admin_speed_settings", { p_fast_max_minutes: Number(box.querySelector("[data-speed-fast]").value), p_slow_min_minutes: Number(box.querySelector("[data-speed-slow]").value) });
      if (error) throw new Error(error.message);
      showToast("Speed thresholds saved.", "success");
    } else if (t.hasAttribute("data-bulk-preview")) {
      const { data, error } = await supabase.rpc("admin_catalogue_reprice", bulkArgs(box, true));
      if (error) throw new Error(error.message);
      box.querySelector("[data-bulk-result]").textContent = `${data.would_change} service(s) would change, ${data.skipped_hand_edited} hand-edited kept, ${data.skipped_no_single_cost} without a single provider cost skipped.` + (data.sample?.length ? " e.g. " + data.sample.map((x) => `${x.name}: ${x.old} → ${x.new}`).join("; ") : "");
      box.querySelector("[data-bulk-apply]").disabled = data.would_change === 0;
      return;
    } else if (t.hasAttribute("data-bulk-apply")) {
      if (!confirm("Apply this price change now? Each change is recorded in the audit log.")) return;
      const { data, error } = await supabase.rpc("admin_catalogue_reprice", bulkArgs(box, false));
      if (error) throw new Error(error.message);
      showToast(`${data.would_change} price(s) updated.`, "success");
      _adminServices = await loadAdminServices(); renderAdminServicesTable();
    } else return;
    await loadCatalogueTools();
  } catch (err) {
    showToast(err.message || "Something went wrong.", "error", 6000);
  }
}
function onCatalogueToolsChange(e) {
  // Any change to the bulk-pricing inputs invalidates the previewed numbers: preview again before applying.
  if (e.target.closest("[data-bulk-scope],[data-bulk-platform],[data-bulk-category],[data-bulk-percent],[data-bulk-manual]")) {
    const b = e.currentTarget.querySelector("[data-bulk-apply]"); if (b) b.disabled = true;
  }
}

function populateMapServiceSelect(services) {
  const select = document.querySelector("#map-service-select");
  if (!select) return;
  select.innerHTML = services.map((s) => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join("");
}

const CONNECTION_STATUS_LABEL = {
  connected: "Connected",
  unavailable: "Provider unavailable",
  invalid_credentials: "Invalid provider credentials",
  timeout: "Timed out",
  config_missing: "Configuration missing",
};

function renderProviderStatus(result) {
  const label = result.connected ? "Connected" : CONNECTION_STATUS_LABEL[result.status] || "Failed";
  setText("[data-provider-connection]", label);
  setText("[data-provider-services-status]", result.servicesOk ? `Retrieved (${result.servicesCount})` : "Failed");
  setText("[data-provider-balance-value]", result.balance ? `${Number(result.balance.balance).toFixed(2)} ${result.balance.currency}` : "—");
  setText("[data-provider-checked-at]", fmtDateTimeOrDash(result.checkedAt));
  if (result.error) setProviderMessage(result.error, true);
  else setProviderMessage("");
}

async function loadProviderStoredStatus() {
  const { data } = await supabase.from("site_settings").select("value, updated_at").eq("key", "delix_connection_status").single();
  if (data?.value) {
    renderProviderStatus({ ...data.value, checkedAt: data.value.checked_at || data.updated_at });
  }
}

const CATALOGUE_PAGE_SIZE = 20;
let _cataloguePage = 0;
let _catalogueSearch = "";

async function loadProviderCatalogue() {
  const body = document.querySelector("[data-provider-catalogue-body]");
  const empty = document.querySelector("[data-provider-catalogue-empty]");
  const pageLabel = document.querySelector("[data-catalogue-page-label]");
  if (!body) return;

  const { data: provider } = await supabase.from("providers").select("id").eq("name", PROVIDER_NAME).single();
  if (!provider) return;

  let query = supabase
    .from("provider_services")
    .select("*, services(name)", { count: "exact" })
    .eq("provider_id", provider.id);

  if (_catalogueSearch.trim()) {
    const q = _catalogueSearch.trim();
    query = query.or(`provider_name.ilike.%${q}%,provider_category.ilike.%${q}%,provider_service_ref.ilike.%${q}%`);
  }

  const from = _cataloguePage * CATALOGUE_PAGE_SIZE;
  const to = from + CATALOGUE_PAGE_SIZE - 1;
  const { data: rows, count, error } = await query.order("provider_name", { ascending: true }).range(from, to);

  const table = body.closest("table");
  if (error || !rows || rows.length === 0) {
    if (table) table.hidden = true;
    if (empty) {
      empty.hidden = false;
      empty.querySelector("p").textContent = _catalogueSearch.trim()
        ? "No catalogue services match your search."
        : "No provider catalogue yet — click Sync Services to import it from Delix.";
    }
    if (pageLabel) pageLabel.textContent = "";
    return;
  }
  if (table) table.hidden = false;
  if (empty) empty.hidden = true;

  body.innerHTML = rows
    .map((r) => {
      const mappedLabel = r.services?.name
        ? `<span class="badge badge--status badge--completed">${escapeHtml(r.services.name)}</span>`
        : `<span class="badge badge--status badge--pending">Not mapped</span>`;
      const availLabel = r.provider_sync_ok === false ? `<span class="badge badge--status badge--cancelled">Unavailable</span>` : "";
      return `<tr>
        <td data-label="Delix ID">${escapeHtml(r.provider_service_ref)}</td>
        <td data-label="Name"><span class="truncate">${escapeHtml(r.provider_name || "—")}</span></td>
        <td data-label="Category"><span class="truncate">${escapeHtml(r.provider_category || "—")}</span></td>
        <td data-label="Delix rate (KES)">${r.provider_rate != null ? "KSh " + Number(r.provider_rate).toFixed(4).replace(/\.?0+$/, "") : "—"}</td>
        <td data-label="Min–Max">${r.provider_min ?? "—"}–${r.provider_max ?? "—"}</td>
        <td data-label="Mapped">${mappedLabel} ${availLabel}</td>
        <td data-label="">${r.service_id
          ? ""
          : `<button type="button" class="btn btn--secondary btn--sm" data-catalogue-map="${r.provider_service_ref}">Map…</button>`
        }</td>
      </tr>`;
    })
    .join("");

  const totalPages = Math.max(1, Math.ceil((count || 0) / CATALOGUE_PAGE_SIZE));
  if (pageLabel) pageLabel.textContent = `Page ${_cataloguePage + 1} of ${totalPages} (${count} total)`;
  document.querySelector("[data-catalogue-prev]")?.toggleAttribute("disabled", _cataloguePage === 0);
  document.querySelector("[data-catalogue-next]")?.toggleAttribute("disabled", _cataloguePage + 1 >= totalPages);

  body.querySelectorAll("[data-catalogue-map]").forEach((btn) =>
    btn.addEventListener("click", async () => {
      const select = document.querySelector("#map-service-select");
      const btechServiceId = select?.value;
      if (!btechServiceId) {
        setProviderMessage("Choose a BTECH service in the Map Service form below first, then click Map… again.", true);
        return;
      }
      try {
        await invokeProvider("map-service", { service_id: btechServiceId, provider_service_ref: btn.dataset.catalogueMap });
        setProviderMessage("Mapped.");
        await Promise.all([loadProviderMappings(), loadProviderCatalogue()]);
      } catch (err) {
        setProviderMessage(err.message, true);
      }
    })
  );
}

function initProviderCatalogueControls() {
  const searchInput = document.querySelector("[data-catalogue-search]");
  searchInput?.addEventListener(
    "input",
    debounce(() => {
      _catalogueSearch = searchInput.value;
      _cataloguePage = 0;
      loadProviderCatalogue();
    }, 250)
  );
  document.querySelector("[data-catalogue-prev]")?.addEventListener("click", () => {
    if (_cataloguePage > 0) {
      _cataloguePage--;
      loadProviderCatalogue();
    }
  });
  document.querySelector("[data-catalogue-next]")?.addEventListener("click", () => {
    _cataloguePage++;
    loadProviderCatalogue();
  });
}

function initProviderSection(services) {
  populateMapServiceSelect(services);
  loadProviderMappings();
  loadProviderStoredStatus();
  loadProviderCatalogue();
  initProviderCatalogueControls();

  document.querySelector("[data-provider-test]")?.addEventListener("click", async (e) => {
    setButtonLoading(e.currentTarget, true, "Testing…");
    setProviderMessage("");
    try {
      const result = await invokeProvider("test-connection");
      renderProviderStatus(result);
    } catch (err) {
      setProviderMessage(err.message, true);
    }
    setButtonLoading(e.currentTarget, false);
  });

  document.querySelector("[data-provider-balance]")?.addEventListener("click", async (e) => {
    setButtonLoading(e.currentTarget, true, "Checking…");
    setProviderMessage("");
    try {
      const { balance, checkedAt } = await invokeProvider("check-balance");
      setText("[data-provider-balance-value]", `${Number(balance.balance).toFixed(2)} ${balance.currency}`);
      setText("[data-provider-checked-at]", fmtDateTimeOrDash(checkedAt));
    } catch (err) {
      setProviderMessage(err.message, true);
    }
    setButtonLoading(e.currentTarget, false);
  });

  const syncBtn = document.querySelector("[data-provider-sync]");
  if (syncBtn) syncBtn.textContent = "Sync Provider Services";
  syncBtn?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    if (btn.disabled) return;   // one sync at a time (the server also refuses a second concurrent one)
    setButtonLoading(btn, true, "Syncing…");
    setProviderMessage("");
    try {
      const result = await invokeProvider("sync-catalogue");
      if (result.suspicious) {
        setProviderMessage(`${result.note} (Received ${result.received}.) No mappings or availability flags were changed.`, true);
        await loadProviderMappings();
        return;
      }
      setProviderMessage(
        `Received ${result.received} service(s) from Delix — ${result.created} new, ${result.updated} updated, ${result.unchanged} unchanged, ` +
        `${result.unavailable} no longer offered${result.failed ? `, ${result.failed} failed to save` : ""}. ` +
        `Catalogue: ${result.imported ?? 0} new service(s) imported, ${result.needs_review ?? 0} need review, ${result.skipped ?? 0} not for BTECH platforms.`
      );
      await loadProviderMappings();
      await loadProviderCatalogue();
      _adminServices = await loadAdminServices();
      renderAdminServicesTable();
    } catch (err) {
      setProviderMessage(err.message, true);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  document.querySelector("[data-provider-map-form]")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const submitBtn = form.querySelector("[type=submit]");
    const service_id = form.querySelector("#map-service-select").value;
    const provider_service_ref = form.querySelector("#map-provider-ref").value.trim();
    if (!provider_service_ref) {
      setProviderMessage("Type a Delix service ID, or use \"Map…\" directly from the catalogue table above.", true);
      return;
    }
    setButtonLoading(submitBtn, true, "Mapping…");
    setProviderMessage("");
    try {
      await invokeProvider("map-service", { service_id, provider_service_ref });
      form.reset();
      await Promise.all([loadProviderMappings(), loadProviderCatalogue()]);
      setProviderMessage("Mapped. Click Sync Services to pull its live rate/details.");
    } catch (err) {
      setProviderMessage(err.message, true);
    }
    setButtonLoading(submitBtn, false);
  });
}

export async function initAdminPage() {
  const user = AuthService.getCurrentUser();
  if (!user || user.role !== "admin") {
    renderRestricted();
    return;
  }

  await ServicesService.preload();
  const services = ServicesService.list();

  const [{ data: orders }, { data: tickets }, { data: profiles, error: profilesError }] = await Promise.all([
    supabase.from("orders").select("*").order("created_at", { ascending: false }),
    supabase.from("support_tickets").select("id").in("status", ["open", "in_progress", "awaiting_customer"]),
    supabase.from("profiles").select("*").order("created_at", { ascending: false }),
  ]);

  const orderList = orders || [];
  // Revenue only counts orders that have actually been paid for. Until
  // M-Pesa (Phase 5) is connected, every order is created with
  // payment_status = 'unpaid', so this will correctly read KSh 0 rather
  // than inventing revenue out of unpaid orders.
  const revenue = orderList.filter((o) => o.payment_status === "paid").reduce((sum, o) => sum + Number(o.amount), 0);
  const pending = orderList.filter((o) => o.status === "pending").length;
  const completed = orderList.filter((o) => o.status === "completed").length;

  _users = profiles || [];
  const profileById = new Map(_users.map((p) => [p.id, p]));

  setText("[data-admin-users]", String(_users.length));
  setText("[data-admin-orders]", String(orderList.length));
  setText("[data-admin-revenue]", formatCurrency(revenue));
  setText("[data-admin-pending]", String(pending));
  setText("[data-admin-completed]", String(completed));
  setText("[data-admin-services]", String(services.length));
  setText("[data-admin-tickets]", String((tickets || []).length));

  const errorBox = document.querySelector("[data-admin-users-error]");
  if (profilesError) {
    console.error("Unable to load users:", profilesError.message || profilesError);
    document.querySelector("[data-admin-users-body]")?.closest("table")?.setAttribute("hidden", "");
    document.querySelector("[data-admin-users-empty]")?.setAttribute("hidden", "");
    if (errorBox) errorBox.hidden = false;
  } else {
    if (errorBox) errorBox.hidden = true;
    renderUsersTable(_users);
    initUsersSearch();
  }

  initAdminDashboard({ orders: orderList, profiles: _users }).catch((err) => console.error("Admin dashboard analytics failed:", err));

  await Promise.all([loadCancellations(profileById), loadRefunds(profileById)]);
  initProviderSection(services);

  const ordersBody = document.querySelector("[data-admin-orders-body]");
  if (ordersBody) {
    ordersBody.innerHTML = orderList
      .slice(0, 8)
      .map((o) => {
        const service = services.find((s) => s.id === o.service_id);
        const paymentStatus = o.payment_status || "unpaid";
        const paymentCls = paymentStatus === "paid" ? "completed" : paymentStatus === "refunded" ? "cancelled" : "pending";
        const cust = profileById.get(o.user_id);
        return `<tr>
          <td data-label="Order ID">${o.id}</td>
          <td data-label="Customer">${escapeHtml(cust?.name || cust?.email || "—")}</td>
          <td data-label="Service">${escapeHtml(service?.name || "—")}</td>
          <td data-label="Amount">${formatCurrency(Number(o.amount))}</td>
          <td data-label="Payment"><span class="badge badge--status badge--${paymentCls}">${PAYMENT_LABEL[paymentStatus] || paymentStatus}</span></td>
          <td data-label="Status"><span class="badge badge--status badge--${o.status}">${STATUS_LABEL[o.status]}</span></td>
          <td data-label="Provider">${o.provider_status ? `<span class="badge">${escapeHtml(o.provider_status)}</span>` : "—"}</td>
          <td data-label="Date">${formatDateTime(o.created_at)}</td>
        </tr>`;
      })
      .join("");
  }

  await initServicesManagement();
  // Independent panels: one failing to load must not take the other down.
  await Promise.all([
    initLoyaltyAdmin().catch((err) => console.error("Loyalty admin failed to load:", err)),
    import("./support-admin.js").then((m) => m.initSupportAdmin()).catch((err) => {
      console.error("Support admin failed to load:", err);
      const box = document.querySelector("[data-support-admin]");
      if (box) box.innerHTML = `<div class="panel__body panel__body--padded"><p class="muted">Unable to load Customer Service &amp; Support right now. Please refresh and try again.</p></div>`;
    }),
    // SmartSchedule: hidden unless the server confirms an administrator; failures stay silent.
    import("./smartschedule-admin.js").then((m) => m.initSmartScheduleAdmin()).catch((err) => console.warn("SmartSchedule admin unavailable:", err && err.message)),
    // Cyber Defense: hidden unless the server confirms a security administrator; failures stay silent.
    import("./cyber-defense.js").then((m) => m.initCyberDefense()).catch((err) => console.warn("Cyber Defense unavailable:", err && err.message)),
    initAmbassadorAdmin().catch((err) => {
      console.error("Ambassador admin failed to load:", err);
      const box = document.querySelector("[data-ambassador-admin]");
      if (box) box.innerHTML = `<div class="panel__body panel__body--padded"><p class="muted">Unable to load Ambassador Management right now. Please refresh and try again.</p></div>`;
    }),
  ]);
}

let _adminServices = [];
let _adminServicesSearch = "";

async function loadAdminServices() {
  const { data, error } = await supabase
    .from("services")
    .select("*, provider_services(provider_rate, provider_currency, provider_name, provider_service_ref)")
    .order("display_order", { ascending: true })
    .order("name", { ascending: true });
  if (error) {
    console.error("Unable to load services for admin:", error.message || error);
    return [];
  }
  // Admin-only pricing facts (provider cost, margin, imported/hand-edited price). Optional: without the migration the list
  // simply shows what it showed before.
  try {
    const { data: pr, error: perr } = await supabase.rpc("admin_service_pricing");
    if (!perr && Array.isArray(pr)) {
      const m = new Map(pr.map((x) => [String(x.service_id), x]));
      (data || []).forEach((s) => { s._pricing = m.get(String(s.id)) || null; });
    }
  } catch (_e) { /* optional */ }
  return data || [];
}

function renderAdminServicesTable() {
  const body = document.querySelector("[data-admin-services-body]");
  const empty = document.querySelector("[data-admin-services-empty]");
  if (!body) return;

  const q = _adminServicesSearch.trim().toLowerCase();
  const filtered = !q ? _adminServices : _adminServices.filter((s) => s.name.toLowerCase().includes(q) || s.category.toLowerCase().includes(q) || s.platform.toLowerCase().includes(q));

  const table = body.closest("table");
  if (filtered.length === 0) {
    if (table) table.hidden = true;
    if (empty) empty.hidden = false;
    return;
  }
  if (table) table.hidden = false;
  if (empty) empty.hidden = true;

  body.innerHTML = filtered
    .map((s) => {
      const mapping = Array.isArray(s.provider_services) ? s.provider_services[0] : s.provider_services;
      const providerLabel = mapping
        ? `${escapeHtml(mapping.provider_name || "Delix #" + mapping.provider_service_ref)}`
        : `<span class="muted">Not mapped</span>`;
      // Delix rates are Kenyan shillings (owner-confirmed), so they are shown as KSh and never converted.
      const providerCost = mapping?.provider_rate != null ? `KSh ${Number(mapping.provider_rate).toFixed(4).replace(/\.?0+$/, "")}` : "—";
      const pf = s._pricing;
      const margin = pf && pf.margin_pct != null ? `${pf.margin_pct}%` : "—";
      const flags = pf ? `${pf.imported ? `<span class="badge badge--status badge--pending" title="Created by the catalogue sync">Imported</span> ` : ""}${pf.provider_ref ? `<span class="badge badge--status ${pf.sync_ok === true ? "badge--completed" : pf.sync_ok === false ? "badge--cancelled" : "badge--pending"}" title="Last provider check: ${pf.last_sync ? escapeHtml(formatDateTime(pf.last_sync)) : "never"}">${pf.sync_ok === true ? "Synced" : pf.sync_ok === false ? "Not on provider" : "Unverified"}</span> ` : ""}${pf.price_mode === "manual" ? `<span class="muted" style="font-size:.75rem" title="Price was set by an admin and is never changed by a sync">manual price</span>` : ""}` : "";
      return `<tr data-service-row="${s.id}">
        <td data-label="Service">
          <div style="display:flex;align-items:center;gap:6px">
            <span class="platform-tag platform-tag--${s.platform}">${ServicesData.platformIcon(s.platform)}${ServicesData.platformLabel(s.platform)}</span>
          </div>
          <div style="margin-top:4px;font-weight:600">${escapeHtml(s.name)}</div>
        </td>
        <td data-label="Provider mapping">${providerLabel}${flags ? `<div style="margin-top:4px">${flags}</div>` : ""}</td>
        <td data-label="Provider cost">${providerCost}</td>
        <td data-label="BTECH price">${formatCurrency(s.price_per_1000)}</td>
        <td data-label="Margin">${margin}</td>
        <td data-label="Min–Max">${formatNumber(s.min_quantity)}–${formatNumber(s.max_quantity)}</td>
        <td data-label="Active">${s.active ? `<span class="badge badge--completed">Yes</span>` : `<span class="badge badge--cancelled">No</span>`}</td>
        <td data-label="Visible">${s.visible ? `<span class="badge badge--completed">Yes</span>` : `<span class="badge badge--cancelled">No</span>`}</td>
        <td data-label=""><button type="button" class="btn btn--secondary btn--sm" data-edit-service="${s.id}">Edit</button></td>
      </tr>`;
    })
    .join("");

  body.querySelectorAll("[data-edit-service]").forEach((btn) =>
    btn.addEventListener("click", () => openServiceModal(_adminServices.find((s) => s.id === btn.dataset.editService)))
  );
}

function populateServiceSelectOptions() {
  const platformList = document.querySelector("#svc-platform-options");
  const categoryList = document.querySelector("#svc-category-options");
  // Suggest both the original known set AND whatever platforms/categories
  // are actually in use right now — so admin can pick an existing one for
  // consistency, or freely type a brand-new one (e.g. "Comments", "Live
  // Views", "Spotify") with zero code change, per the brief's explicit
  // "don't hard-code the hierarchy" requirement.
  const knownPlatforms = new Set(ServicesData.PLATFORMS.map((p) => p.id));
  const knownCategories = new Set(ServicesData.CATEGORIES.map((c) => c.id));
  _adminServices.forEach((s) => {
    knownPlatforms.add(s.platform);
    knownCategories.add(s.category);
  });
  if (platformList) platformList.innerHTML = Array.from(knownPlatforms).map((p) => `<option value="${escapeHtml(p)}">`).join("");
  if (categoryList) categoryList.innerHTML = Array.from(knownCategories).map((c) => `<option value="${escapeHtml(c)}">`).join("");
}

function openServiceModal(service) {
  const modal = document.querySelector("[data-service-modal]");
  const form = document.querySelector("[data-service-form]");
  const title = document.querySelector("[data-service-modal-title]");
  if (!modal || !form) return;
  form.reset();
  form.querySelector("[data-form-error]").textContent = "";

  if (service) {
    title.textContent = "Edit Service";
    form.querySelector("[name=id]").value = service.id;
    form.querySelector("[name=name]").value = service.name;
    form.querySelector("[name=description]").value = service.description || "";
    form.querySelector("[name=platform]").value = service.platform;
    form.querySelector("[name=category]").value = service.category;
    form.querySelector("[name=price_per_1000]").value = service.price_per_1000;
    form.querySelector("[name=display_order]").value = service.display_order ?? 0;
    form.querySelector("[name=min_quantity]").value = service.min_quantity;
    form.querySelector("[name=max_quantity]").value = service.max_quantity;
    form.querySelector("[name=active]").checked = !!service.active;
    form.querySelector("[name=visible]").checked = !!service.visible;
    form.querySelector("[name=featured]").checked = !!service.featured;
    form.querySelector("[name=refill_enabled]").checked = !!service.refill_enabled;
    form.querySelector("[name=cancel_enabled]").checked = !!service.cancel_enabled;
  } else {
    title.textContent = "Add Service";
    form.querySelector("[name=id]").value = "";
  }
  modal.hidden = false;
}

async function initServicesManagement() {
  _adminServices = await loadAdminServices();
  populateServiceSelectOptions();
  renderAdminServicesTable();

  document.querySelector("[data-admin-services-search]")?.addEventListener(
    "input",
    debounce((e) => {
      _adminServicesSearch = e.target.value;
      renderAdminServicesTable();
    }, 200)
  );

  const modal = document.querySelector("[data-service-modal]");
  document.querySelector("[data-add-service]")?.addEventListener("click", () => openServiceModal(null));
  document.querySelectorAll("[data-service-modal-close]").forEach((b) => b.addEventListener("click", () => (modal.hidden = true)));

  document.querySelector("[data-service-form]")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const errorBox = form.querySelector("[data-form-error]");
    const submitBtn = form.querySelector("[type=submit]");
    errorBox.textContent = "";

    const id = form.querySelector("[name=id]").value;
    const name = form.querySelector("[name=name]").value.trim();
    const price = Number(form.querySelector("[name=price_per_1000]").value);
    const min = Number(form.querySelector("[name=min_quantity]").value);
    const max = Number(form.querySelector("[name=max_quantity]").value);

    if (name.length < 2) return void (errorBox.textContent = "Please enter a service name.");
    if (!Number.isFinite(price) || price <= 0) return void (errorBox.textContent = "Price must be a positive number.");
    if (!Number.isFinite(min) || min <= 0) return void (errorBox.textContent = "Minimum quantity must be a positive number.");
    if (!Number.isFinite(max) || max < min) return void (errorBox.textContent = "Maximum quantity must be greater than or equal to the minimum.");

    const payload = {
      name,
      description: form.querySelector("[name=description]").value.trim(),
      platform: form.querySelector("[name=platform]").value,
      category: form.querySelector("[name=category]").value,
      price_per_1000: price,
      min_quantity: min,
      max_quantity: max,
      display_order: Number(form.querySelector("[name=display_order]").value) || 0,
      active: form.querySelector("[name=active]").checked,
      visible: form.querySelector("[name=visible]").checked,
      featured: form.querySelector("[name=featured]").checked,
      refill_enabled: form.querySelector("[name=refill_enabled]").checked,
      cancel_enabled: form.querySelector("[name=cancel_enabled]").checked,
    };

    setButtonLoading(submitBtn, true, "Saving…");
    // Client-side checks above are for a fast/clear message only — the
    // actual enforcement is the services_price_positive / services_min_positive
    // / services_max_gte_min CHECK constraints in Postgres and the
    // services_write_admin RLS policy, both of which apply no matter how
    // this request is made.
    const { error } = id
      ? await supabase.from("services").update(payload).eq("id", id)
      : await supabase.from("services").insert({ id: generateId("svc"), ...payload });
    setButtonLoading(submitBtn, false);

    if (error) {
      errorBox.textContent = friendlyError("generic");
      console.error("Service save failed:", error);
      return;
    }

    modal.hidden = true;
    _adminServices = await loadAdminServices();
    populateServiceSelectOptions();
    renderAdminServicesTable();
    showToast(id ? "Service updated." : "Service created.", "success");
  });
}

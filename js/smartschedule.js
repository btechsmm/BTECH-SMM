/**
 * BTECH SMM — SmartSchedule (customer side)
 * ----------------------------------------------------------------
 * Lets a customer split one order into several batches delivered at times they
 * choose, paying the whole plan once from their wallet. Every plan is reviewed
 * by BTECH before it starts.
 *
 * Isolation: this module never touches the normal order form or its submit
 * path. It adds its own card next to it and talks only to the `smartschedule`
 * Edge Function. If the feature is off, the service is not enabled, the user
 * is signed out, or anything fails, it renders NOTHING (silently).
 *
 * Display-only rules: every price, limit and window shown here is recomputed
 * by the server when the plan is quoted and again when it is submitted. Nothing
 * here decides money. Customers never see provider names or costs.
 */
import { supabase } from "./supabase.js";
import { findService } from "./services.js";
import { formatCurrency, formatNumber, escapeHtml, generateId, showToast, setButtonLoading, isValidUrl } from "./utils.js";
import { fetchWalletBalance } from "./wallet-pay.js";

const OFF = 3 * 3600e3; // Africa/Nairobi is UTC+3, no daylight saving
const FMT = new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Nairobi", weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });
const fmtTime = (v) => FMT.format(new Date(v)).replace(",", "") + " EAT";
const inputVal = (ms) => new Date(ms + OFF).toISOString().slice(0, 16);
const fromInput = (v) => Date.parse(`${v}:00+03:00`);
const parts = (ms) => { const d = new Date(ms + OFF); return { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate(), min: d.getUTCHours() * 60 + d.getUTCMinutes() }; };
const atLocal = (y, m, d, min) => Date.UTC(y, m, d, 0, min) - OFF;
const toMin = (hhmm) => { const [h, m] = String(hhmm).split(":").map(Number); return h * 60 + m; };
const esc = escapeHtml;

const PLAN_LABEL = { pending_approval: "Waiting for approval", approved: "Approved", paused: "Paused", completed: "Completed", rejected: "Not approved", cancelled: "Cancelled", withdrawn: "Withdrawn" };
const BATCH_LABEL = { scheduled: "Scheduled", paused: "On hold", claimed: "Starting", submitted: "Sent", failed: "Being checked", uncertain: "Being checked", cancelled: "Cancelled", refunded: "Refunded" };

/** One call path for every action. Throws Error(customer-safe message). */
async function call(action, body = {}) {
  let res;
  try {
    const { data } = await supabase.functions.invoke("smartschedule", { body: { action, ...body } });
    res = data;
  } catch { res = null; }
  if (!res || typeof res !== "object") {
    const e = new Error("Could not reach SmartSchedule. Please check your connection and try again.");
    e.code = "network";
    throw e;
  }
  if (!res.ok) { const e = new Error(res.message || "Something went wrong. Please try again."); e.code = res.code; throw e; }
  return res;
}

let styled = false;
function addStyles() {
  if (styled) return; styled = true;
  const s = document.createElement("style");
  s.textContent = `
  .ss-card{grid-column:1/-1}
  .ss-head{display:flex;align-items:center;gap:var(--sp-3);flex-wrap:wrap}
  .ss-head h3{margin:0}
  .ss-pill{font-size:var(--fs-xs);font-weight:700;letter-spacing:.04em;text-transform:uppercase;padding:2px 10px;border-radius:var(--radius-full);background:var(--soft-blue);color:var(--color-primary)}
  .ss-grid{display:grid;gap:var(--sp-4);grid-template-columns:repeat(auto-fit,minmax(200px,1fr));margin:var(--sp-4) 0}
  .ss-rows{display:grid;gap:var(--sp-2);margin:var(--sp-3) 0}
  .ss-row{display:grid;grid-template-columns:2rem 1fr 1.6fr auto;gap:var(--sp-2);align-items:center;padding:var(--sp-2);border:1px solid var(--border-color);border-radius:var(--radius-md);background:var(--surface-sunken)}
  .ss-row__n{font-weight:700;color:var(--text-secondary);text-align:center}
  .ss-row input{width:100%;min-width:0;font-family:inherit;font-size:var(--fs-base);padding:9px 12px;border-radius:var(--radius-sm);border:1px solid var(--border-strong);background:var(--surface-card);color:var(--text-primary)}
  .ss-row input:focus{outline:none;border-color:var(--brand-blue,#1677E8);box-shadow:0 0 0 3px rgba(22,119,232,.15)}
  .ss-row__amt{font-size:var(--fs-sm);color:var(--text-secondary);white-space:nowrap}
  .ss-summary{display:flex;justify-content:space-between;align-items:center;gap:var(--sp-3);flex-wrap:wrap;padding:var(--sp-4);border-radius:var(--radius-md);background:var(--surface-sunken);margin:var(--sp-3) 0}
  .ss-summary strong{font-size:var(--fs-xl)}
  .ss-note{font-size:var(--fs-sm);color:var(--text-secondary)}
  .ss-plan{border:1px solid var(--border-color);border-radius:var(--radius-md);padding:var(--sp-4);margin-bottom:var(--sp-3);background:var(--surface-card)}
  .ss-plan__top{display:flex;justify-content:space-between;gap:var(--sp-3);flex-wrap:wrap;align-items:flex-start}
  .ss-plan__top h4{margin:0 0 2px}
  .ss-batches{width:100%;border-collapse:collapse;margin-top:var(--sp-3);font-size:var(--fs-sm)}
  .ss-batches th,.ss-batches td{text-align:left;padding:6px 8px;border-top:1px solid var(--border-color)}
  .ss-batches th{color:var(--text-secondary);font-weight:600;font-size:var(--fs-xs);text-transform:uppercase;letter-spacing:.04em}
  @media (max-width:640px){
    .ss-row{grid-template-columns:1.6rem 1fr;}
    .ss-row input[type=datetime-local]{grid-column:1/-1}
    .ss-row__amt{grid-column:1/-1}
  }`;
  document.head.appendChild(s);
}

/* --------------------------- schedule generator --------------------------- */
function buildSlots(startMs, n, gapMin, ws, we) {
  const fit = (ms) => {
    const p = parts(ms);
    if (p.min < ws) return atLocal(p.y, p.m, p.d, ws);
    if (p.min > we) return atLocal(p.y, p.m, p.d + 1, ws);
    return ms;
  };
  const out = []; let t = fit(startMs);
  for (let i = 0; i < n; i++) { out.push(t); t = fit(t + gapMin * 60000); }
  return out;
}
const splitQty = (total, n) => Array.from({ length: n }, (_, i) => Math.floor(total / n) + (i < total % n ? 1 : 0));

/* ---------------------------- order-page card ----------------------------- */
export async function mountSmartSchedule({ service } = {}) {
  try {
    if (!service || service.unit) return;
    const orderForm = document.querySelector("[data-order-form]");
    if (!orderForm || document.querySelector("[data-smart-schedule]")) return;
    const { config } = await call("config");
    if (!config?.enabled) return;
    const svc = (config.services || []).find((s) => s.service_id === service.id);
    if (!svc) return;

    addStyles();
    const card = document.createElement("section");
    card.className = "card ss-card";
    card.setAttribute("data-smart-schedule", "");
    orderForm.parentElement.appendChild(card);
    new SmartScheduleCard(card, service, svc, config, orderForm);
    await mountMySchedules({ after: card });
  } catch (e) {
    if (e && e.code !== "network") console.debug("SmartSchedule unavailable:", e.message);
  }
}

class SmartScheduleCard {
  constructor(el, service, svc, cfg, orderForm) {
    Object.assign(this, { el, service, svc, cfg, orderForm });
    this.open = false; this.rows = []; this.quote = null; this.balance = null; this.key = null; this.busy = false; this.seq = 0;
    this.render();
    el.addEventListener("click", (e) => this.onClick(e));
    el.addEventListener("input", (e) => this.onInput(e));
  }

  intro() {
    return `<div class="ss-head"><h3>SmartSchedule</h3><span class="ss-pill">Premium</span></div>
      <p class="muted" style="margin:var(--sp-2) 0 var(--sp-3)">Spread this order over several batches at times you choose — gradual delivery looks more natural. You pay once now, and BTECH reviews your plan before it starts.</p>
      <p class="ss-note">SmartSchedule price: <strong>${formatCurrency(this.svc.price_per_1000)}</strong> per 1,000 (the standard order above is unchanged).</p>`;
  }

  render() {
    if (!this.open) {
      this.el.innerHTML = `${this.intro()}<button type="button" class="btn btn--secondary" style="margin-top:var(--sp-3)" data-ss-open>Set up a schedule</button>`;
      return;
    }
    const svc = this.svc, cfg = this.cfg;
    const minQ = svc.min_batch_quantity, maxB = cfg.max_batches;
    const gaps = [30, 60, 120, 180, 360, 720, 1440].filter((g) => g >= cfg.min_interval_minutes);
    const defStart = (() => { const t = Date.now() + 2 * 3600e3; return inputVal(Math.ceil(t / 900e3) * 900e3); })();
    this.el.innerHTML = `${this.intro()}
      <p class="form-error" data-ss-error role="alert"></p>
      <div class="ss-grid">
        <div class="form-field"><label for="ss-target">Target URL</label><input id="ss-target" type="url" data-ss-target placeholder="https://…" value="${esc(this.orderForm.querySelector("[name=target]")?.value || "")}" /></div>
        <div class="form-field"><label for="ss-qty">Total quantity</label><input id="ss-qty" type="number" data-ss-qty min="${minQ * 2}" max="${svc.max_quantity * 2}" value="${Math.max(minQ * 3, this.service.min)}" /><span class="form-hint">At least ${formatNumber(minQ)} per batch.</span></div>
        <div class="form-field"><label for="ss-n">Number of batches</label><select id="ss-n" data-ss-n>${Array.from({ length: maxB - 1 }, (_, i) => i + 2).map((n) => `<option value="${n}" ${n === 3 ? "selected" : ""}>${n} batches</option>`).join("")}</select></div>
        <div class="form-field"><label for="ss-start">First batch (Nairobi time)</label><input id="ss-start" type="datetime-local" data-ss-start value="${defStart}" /></div>
        <div class="form-field"><label for="ss-gap">Gap between batches</label><select id="ss-gap" data-ss-gap>${gaps.map((g) => `<option value="${g}" ${g === 120 || (g === gaps[0] && !gaps.includes(120)) ? "selected" : ""}>${g < 60 ? g + " minutes" : g === 60 ? "1 hour" : g < 1440 ? g / 60 + " hours" : "1 day"}</option>`).join("")}</select></div>
      </div>
      <p class="ss-note">Batches run between ${esc(cfg.window_start)} and ${esc(cfg.window_end)} (Nairobi time), up to ${cfg.max_horizon_days} days ahead.</p>
      <button type="button" class="btn btn--secondary btn--sm" data-ss-generate>Build schedule</button>
      <div data-ss-rows></div>
      <div data-ss-summary></div>`;
    this.generate();
  }

  q(sel) { return this.el.querySelector(sel); }
  err(msg) { const b = this.q("[data-ss-error]"); if (b) b.textContent = msg || ""; }

  generate() {
    const total = parseInt(this.q("[data-ss-qty]").value, 10) || 0;
    const n = parseInt(this.q("[data-ss-n]").value, 10);
    const start = fromInput(this.q("[data-ss-start]").value);
    const gap = parseInt(this.q("[data-ss-gap]").value, 10);
    if (!total || Number.isNaN(start)) { this.err("Enter a quantity and a start time."); return; }
    if (total < this.svc.min_batch_quantity * n) { this.err(`${n} batches need at least ${formatNumber(this.svc.min_batch_quantity * n)} units in total (${formatNumber(this.svc.min_batch_quantity)} per batch). Add more units or use fewer batches.`); this.rows = []; this.quote = null; this.q("[data-ss-rows]").innerHTML = ""; this.q("[data-ss-summary]").innerHTML = ""; return; }
    this.err("");
    const qs = splitQty(total, n);
    const ts = buildSlots(start, n, gap, toMin(this.cfg.window_start), toMin(this.cfg.window_end));
    this.rows = qs.map((quantity, i) => ({ quantity, run_at: ts[i] }));
    this.key = null;
    this.drawRows();
    this.requote();
  }

  drawRows() {
    this.q("[data-ss-rows]").innerHTML = `<div class="ss-rows">${this.rows.map((r, i) => `
      <div class="ss-row" data-ss-row="${i}">
        <span class="ss-row__n">${i + 1}</span>
        <input type="number" data-ss-rq min="1" value="${r.quantity}" aria-label="Batch ${i + 1} quantity" />
        <input type="datetime-local" data-ss-rt value="${inputVal(r.run_at)}" aria-label="Batch ${i + 1} time" />
        <span class="ss-row__amt" data-ss-ra>${this.quote ? formatCurrency(this.quote.batches[i]?.amount) : ""}</span>
      </div>`).join("")}</div>`;
  }

  async requote() {
    const ticket = ++this.seq;
    this.quote = null; this.drawSummary("loading");
    try {
      const [{ quote }, bal] = await Promise.all([
        call("quote", { service_id: this.service.id, batches: this.rows.map((r) => ({ quantity: r.quantity, run_at: new Date(r.run_at).toISOString() })) }),
        this.balance === null ? fetchWalletBalance() : Promise.resolve(this.balance),
      ]);
      if (ticket !== this.seq) return;
      this.quote = quote; this.balance = bal;
      this.err("");
      this.el.querySelectorAll("[data-ss-ra]").forEach((s, i) => { s.textContent = formatCurrency(quote.batches[i]?.amount); });
      this.drawSummary("ok");
    } catch (e) {
      if (ticket !== this.seq) return;
      this.drawSummary("error", e.message);
    }
  }

  drawSummary(state, message = "") {
    const box = this.q("[data-ss-summary]"); if (!box) return;
    if (state === "loading") { box.innerHTML = `<div class="ss-summary"><span class="ss-note">Checking your schedule…</span></div>`; return; }
    if (state === "error") { box.innerHTML = `<p class="form-error" role="alert">${esc(message)}</p>`; return; }
    const q = this.quote, bal = this.balance;
    const enough = bal !== null && bal >= q.amount;
    box.innerHTML = `
      <div class="ss-summary">
        <div><span class="ss-note">${formatNumber(q.total_quantity)} units in ${q.batches.length} batches</span><br /><strong>${formatCurrency(q.amount)}</strong> <span class="ss-note">charged once, now</span></div>
        <div class="ss-note" style="text-align:right">Wallet: ${bal === null ? "unavailable" : formatCurrency(bal)}<br />${bal === null ? "" : enough ? `Remaining after payment: ${formatCurrency(bal - q.amount)}` : `<strong style="color:var(--color-error)">Short by ${formatCurrency(q.amount - bal)}</strong> — <a href="wallet">top up your wallet</a>`}</div>
      </div>
      <p class="ss-note">After you pay, your plan waits for BTECH approval. If it is not approved, or you withdraw it while it is waiting, the full amount returns to your wallet. Batches already sent cannot be refunded.</p>
      <button type="button" class="btn btn--primary btn--block btn--lg" data-ss-submit ${enough ? "" : "disabled"}>${enough ? `Pay ${formatCurrency(q.amount)} and send for approval` : "Wallet balance is not enough"}</button>`;
  }

  onInput(e) {
    const row = e.target.closest("[data-ss-row]");
    if (row) {
      const i = Number(row.dataset.ssRow);
      if (e.target.matches("[data-ss-rq]")) this.rows[i].quantity = parseInt(e.target.value, 10) || 0;
      if (e.target.matches("[data-ss-rt]")) { const v = fromInput(e.target.value); if (!Number.isNaN(v)) this.rows[i].run_at = v; }
      this.key = null; clearTimeout(this.t); this.t = setTimeout(() => this.requote(), 450);
      return;
    }
    if (e.target.matches("[data-ss-target]")) this.key = null;
    if (e.target.matches("[data-ss-qty],[data-ss-n],[data-ss-gap],[data-ss-start]")) { clearTimeout(this.tg); this.tg = setTimeout(() => this.generate(), 500); }
  }

  async onClick(e) {
    if (e.target.closest("[data-ss-open]")) { this.open = true; this.render(); return; }
    if (e.target.closest("[data-ss-generate]")) { this.generate(); return; }
    const btn = e.target.closest("[data-ss-submit]");
    if (!btn || this.busy) return;
    const target = this.q("[data-ss-target]").value.trim();
    if (!target || !isValidUrl(target)) { this.err("Enter the link this schedule applies to (it must start with https://)."); this.q("[data-ss-target]").focus(); return; }
    this.err(""); this.busy = true; setButtonLoading(btn, true);
    // Same key while retrying the same plan, so a repeat after a network drop can never charge twice.
    this.key = this.key || generateId("ss").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 60).padEnd(8, "0");
    try {
      const res = await call("submit", {
        service_id: this.service.id, target, idempotency_key: this.key,
        batches: this.rows.map((r) => ({ quantity: r.quantity, run_at: new Date(r.run_at).toISOString() })),
      });
      window.dispatchEvent(new CustomEvent("btech:wallet-updated"));
      this.el.innerHTML = `${this.intro()}
        <div class="ss-summary" style="margin-top:var(--sp-4)"><div><strong>Schedule sent for approval</strong><br /><span class="ss-note">${formatCurrency(res.plan.amount)} was taken from your wallet. You will be notified when BTECH reviews it.</span></div></div>`;
      showToast("Schedule submitted for approval.", "success", 5000);
      await refreshMySchedules();
    } catch (ex) {
      if (ex.code !== "network") this.key = null; // server rejected: nothing was charged
      this.err(ex.message);
      this.busy = false; setButtonLoading(btn, false);
      if (ex.code === "insufficient_balance") { this.balance = null; this.requote(); }
      return;
    }
    this.busy = false;
  }
}

/* ------------------------------ My schedules ------------------------------ */
let plansHost = null;
export async function mountMySchedules({ after = null, before = null } = {}) {
  try {
    addStyles();
    const host = document.createElement("section");
    host.setAttribute("data-my-schedules", "");
    host.hidden = true;
    if (after) after.insertAdjacentElement("afterend", host);
    else if (before) before.insertAdjacentElement("beforebegin", host);
    else return;
    host.className = "card ss-card";
    host.addEventListener("click", onPlansClick);
    plansHost = host;
    await refreshMySchedules();
  } catch (e) { console.debug("SmartSchedule plans unavailable:", e && e.message); }
}

async function refreshMySchedules() {
  const host = plansHost || document.querySelector("[data-my-schedules]");
  if (!host) return;
  try {
    const { plans } = await call("plans");
    if (!plans || !plans.length) { host.hidden = true; host.innerHTML = ""; return; }
    host.hidden = false;
    host.innerHTML = `<div class="ss-head"><h3>My schedules</h3></div><div style="margin-top:var(--sp-3)">${plans.map(planHtml).join("")}</div>`;
  } catch { host.hidden = true; }
}

function planHtml(p) {
  const svc = findService(p.service_id);
  const cls = ["approved", "completed"].includes(p.status) ? "badge--completed" : ["rejected", "cancelled", "withdrawn"].includes(p.status) ? "badge--cancelled" : "badge--pending";
  const refundNote = ["rejected", "withdrawn"].includes(p.status) ? `<p class="ss-note">The full amount was returned to your wallet.</p>`
    : p.status === "cancelled" ? `<p class="ss-note">Batches that had not started were returned to your wallet.</p>` : "";
  return `<article class="ss-plan">
    <div class="ss-plan__top">
      <div><h4>${esc(svc ? svc.name : "SmartSchedule plan")}</h4><span class="ss-note">${formatNumber(p.total_quantity)} units · ${formatCurrency(p.amount)} paid · ${esc(p.target)}</span></div>
      <span class="badge badge--status ${cls}">${esc(PLAN_LABEL[p.status] || p.status)}</span>
    </div>
    ${p.status === "rejected" && p.decision_reason ? `<p class="ss-note">Reason from BTECH: ${esc(p.decision_reason)}</p>` : ""}
    ${refundNote}
    <table class="ss-batches"><thead><tr><th>#</th><th>When (Nairobi)</th><th>Units</th><th>Status</th></tr></thead><tbody>
      ${p.batches.map((b) => `<tr><td>${b.seq}</td><td>${esc(fmtTime(b.run_at))}</td><td>${formatNumber(b.quantity)}</td><td>${esc(BATCH_LABEL[b.status] || b.status)}${b.order_id ? ` · <a href="order-details?id=${encodeURIComponent(b.order_id)}">view order</a>` : ""}</td></tr>`).join("")}
    </tbody></table>
    ${p.status === "pending_approval" ? `<button type="button" class="btn btn--secondary btn--sm" style="margin-top:var(--sp-3)" data-ss-withdraw="${esc(p.id)}">Withdraw and refund</button>` : ""}
  </article>`;
}

async function onPlansClick(e) {
  const b = e.target.closest("[data-ss-withdraw]"); if (!b) return;
  if (!window.confirm("Withdraw this schedule? The full amount will be returned to your wallet.")) return;
  setButtonLoading(b, true);
  try {
    await call("withdraw", { plan_id: b.dataset.ssWithdraw });
    window.dispatchEvent(new CustomEvent("btech:wallet-updated"));
    showToast("Schedule withdrawn. Your wallet was refunded.", "success");
    await refreshMySchedules();
  } catch (ex) { showToast(ex.message, "error"); setButtonLoading(b, false); }
}

/** Orders list page: show the customer's plans above the filters (renders nothing if there are none). */
export async function mountMySchedulesOnOrdersPage() {
  const anchor = document.querySelector(".filters-bar");
  if (anchor) await mountMySchedules({ before: anchor });
}

const SEEN_STORAGE_KEY = "wheelhouse_worklog_seen_v1";
const POLL_MS = 15000;

const state = {
  data: null,
  digestMode: "unread", // 'unread' | 'all'
  digestKind: "all",    // 'all' | 'call' | 'risk' | 'pivot' | 'issue' | 'skip'
  digestExpanded: false,
  scoreTab: "worker",   // 'worker' | 'model'
  seenKeys: loadSeenKeys(),
  paneSource: null,
  paneSeat: null,
  paneTab: "live",
  txLoadedFor: null, // "<seat>|<session>" currently rendered in the Transcript tab
  txReq: 0,
  shotGroup: null,
  shotIndex: 0,
  toastTimer: null,
  blockedSig: null,
  pendingReplies: new Set(),
  blockedPointerDown: false,
};

function loadSeenKeys() {
  try {
    const raw = localStorage.getItem(SEEN_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return new Set(parsed);
    if (parsed && Array.isArray(parsed.keys)) return new Set(parsed.keys);
  } catch {
    // Ignore storage errors
  }
  return new Set();
}

function saveSeenKeys() {
  try {
    const arr = Array.from(state.seenKeys).slice(-600);
    localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify({ keys: arr, savedAt: Date.now() }));
  } catch {
    // Ignore storage errors
  }
}

function csrfToken() {
  return document.querySelector('meta[name="wheelhouse-token"]')?.getAttribute("content") || "";
}

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatAge(min) {
  if (min === null || min === undefined) return "never";
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const hrs = Math.floor(min / 60);
  if (hrs < 48) return `${hrs}h ${min % 60}m ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function classPill(cls) {
  if (!cls) return "";
  const map = { opus: "pill-sky", sonnet: "pill-violet", haiku: "pill-muted" };
  return `<span class="pill ${map[cls] || "pill-muted"}">${esc(cls)}</span>`;
}

function kindPill(kind) {
  const map = {
    call: "pill-sky",
    risk: "pill-danger",
    pivot: "pill-warn",
    issue: "pill-orange",
    skip: "pill-muted",
  };
  return `<span class="pill ${map[kind] || "pill-muted"}">${esc(kind)}</span>`;
}

function showToast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 3200);
}

// ---- Render: Castellan Top Bar ----

function renderCastellan(cast) {
  const wd = document.getElementById("watchdog-pill");
  if (cast.watchdog_up) {
    wd.className = "pill pill-ok";
    wd.innerHTML = `<span class="dot dot-ok"></span>watchdog up`;
  } else {
    wd.className = "pill pill-danger";
    wd.innerHTML = `<span class="dot dot-danger"></span>watchdog DOWN`;
  }

  // Deploy status
  const deployEl = document.getElementById("deploy-chip");
  const dep = cast.deploy || {};
  let depHtml = `<span class="telem-label">Deploy (main)</span>`;
  if (dep.pending) {
    depHtml += `<span class="telem-val muted">checking gh…</span>`;
  } else if (!dep.ok) {
    depHtml += `<span class="telem-val" style="color:#fca5a5" title="${esc(dep.error || "")}">gh error</span>`;
  } else if (!dep.latest) {
    depHtml += `<span class="telem-val muted">no runs</span>`;
  } else {
    const r = dep.latest;
    const sha = (r.headSha || "").slice(0, 7);
    let dotCls = "dot-muted";
    let label = r.status || "unknown";
    if (r.status === "completed") {
      if (r.conclusion === "success") {
        dotCls = "dot-ok";
        label = "green";
      } else {
        dotCls = "dot-danger";
        label = r.conclusion || "failed";
      }
    } else if (r.status === "in_progress" || r.status === "queued") {
      dotCls = "dot-warn";
      label = r.status.replace("_", " ");
    }
    depHtml += `<a class="telem-val deploy-link mono" href="${esc(r.url || "#")}" target="_blank" rel="noopener" title="${esc(r.displayTitle || "")}">
      <span class="dot ${dotCls}"></span>${esc(label)} · ${esc(sha)}
    </a>`;
  }
  deployEl.innerHTML = depHtml;

  // Quota bars
  const qBars = document.getElementById("quota-bars");
  const q = cast.quota || {};
  if (!q.available || !q.windows?.length) {
    qBars.innerHTML = `<span class="telem-val muted">no usage.json</span>`;
  } else {
    qBars.innerHTML = q.windows
      .map((w) => {
        const pct = Math.max(0, Math.min(100, w.used_pct || 0));
        const lvl = pct >= 90 ? "danger" : pct >= 70 ? "warn" : "";
        return `<div class="quota-meter" title="${esc(w.label)} resets ${esc(w.resets_label)} (as of ${q.age_min ?? "?"}m ago)">
          <div class="quota-meter-head">
            <span>${esc(w.label)} ${Math.round(pct)}%</span>
            <span class="muted">${esc(w.resets_label)}</span>
          </div>
          <div class="bar-track"><div class="bar-fill ${lvl}" style="width:${pct}%"></div></div>
        </div>`;
      })
      .join("");
  }

  // Token burn
  const burn = cast.burn || {};
  const burnVal = document.getElementById("burn-val");
  burnVal.textContent = `Today ${burn.today_output_fmt || "0"} out · ${burn.today_cache_read_fmt || "0"} rd  |  1h ${burn.last_hour_output_fmt || "0"} out`;

  // Alerts
  const alertsBar = document.getElementById("alerts-bar");
  const alerts = cast.alerts || [];
  if (!alerts.length) {
    alertsBar.hidden = true;
    alertsBar.innerHTML = "";
  } else {
    alertsBar.hidden = false;
    alertsBar.innerHTML = alerts
      .map((a) => `<span class="alert-pill ${esc(a.level)}">${esc(a.text)}</span>`)
      .join("");
  }
}

// ---- Render: Action-Needed Blocked Cards ----

function snapshotOpenDetails(root = document) {
  const open = new Set();
  root.querySelectorAll("details.ticket-details[data-details-key][open]").forEach((el) => {
    open.add(el.dataset.detailsKey);
  });
  return open;
}

function renderBlockedFollowup(t) {
  const items = t.reply_followup;
  if (!items?.length) return "";
  const hasAnswer = items.length > 1;
  const rows = items
    .map((e) => {
      const isMilind = e.who.toLowerCase() === "milind";
      return `<div class="blocked-followup-item ${isMilind ? "from-milind" : "from-answer"}">
        <div class="blocked-followup-meta">
          <span class="thread-who">${esc(e.who)}</span>
          <span class="muted mono">${esc(e.date)}</span>
        </div>
        <div class="thread-text">${esc(e.text)}</div>
      </div>`;
    })
    .join("");
  return `<div class="blocked-followup" data-blocked-followup="${esc(t.id)}">
    <div class="blocked-followup-head">
      <span class="dot ${hasAnswer ? "dot-sky" : "dot-ok"}"></span>
      <span>${hasAnswer ? "Returned with answer" : "Your latest reply"}</span>
    </div>
    <div class="blocked-followup-list">${rows}</div>
  </div>`;
}

function renderBlocked(tickets, openDetails = snapshotOpenDetails(), { force = false } = {}) {
  const sec = document.getElementById("blocked-section");
  const list = document.getElementById("blocked-list");
  const badge = document.getElementById("blocked-count");

  if (!tickets.length) {
    state.blockedSig = "[]";
    sec.hidden = true;
    list.innerHTML = "";
    return;
  }

  const sig = JSON.stringify(tickets);
  if (!force && sig === state.blockedSig) {
    sec.hidden = false;
    badge.textContent = String(tickets.length);
    return;
  }
  state.blockedSig = sig;

  // Preserve in-progress reply drafts across refreshes
  const drafts = {};
  list.querySelectorAll("textarea[data-ticket-reply]").forEach((ta) => {
    drafts[ta.dataset.ticketReply] = ta.value;
  });

  sec.hidden = false;
  badge.textContent = String(tickets.length);

  list.innerHTML = tickets
    .map((t) => {
      const q = t.question || "Blocked — see Thread below.";
      const specHtml = t.spec
        ? `<div class="blocked-spec"><div class="sub-label">Spec</div><pre class="prose-pre">${esc(t.spec)}</pre></div>`
        : "";
      const rec = t.recommendation
        ? `<div class="blocked-rec"><strong>Mayor recommendation:</strong> ${esc(t.recommendation)}</div>`
        : "";
      const followupHtml = renderBlockedFollowup(t);
      const hasAnswer = (t.reply_followup?.length || 0) > 1;
      const draftVal = drafts[t.id] || "";
      return `<article class="card card-blocked" data-blocked-id="${esc(t.id)}">
        <div class="card-head">
          <div class="card-title-row">
            <span class="ticket-id mono">#${esc(t.id)}</span>
            <span class="ticket-title">${esc(t.title)}</span>
          </div>
          <div class="card-badges">
            ${classPill(t.class)}
            ${hasAnswer ? `<span class="pill pill-sky">answered</span>` : ""}
            <span class="pill pill-warn">blocked</span>
          </div>
        </div>
        ${specHtml}
        <div class="blocked-question">${esc(q)}</div>
        ${rec}
        ${followupHtml}
        <form class="reply-form" data-reply-form="${esc(t.id)}">
          <div class="reply-row">
            <textarea
              class="text-area"
              rows="2"
              data-ticket-reply="${esc(t.id)}"
              placeholder="Reply as milind (moves #${esc(t.id)} → ready/)…"
              required
            >${esc(draftVal)}</textarea>
            <button class="btn-primary" type="submit">Reply → Ready</button>
          </div>
          <div class="form-error" data-reply-error="${esc(t.id)}" hidden></div>
        </form>
        ${renderTicketDetails(t, { open: openDetails.has(t.id), omitSpec: Boolean(t.spec) })}
      </article>`;
    })
    .join("");

  list.querySelectorAll("form[data-reply-form]").forEach((form) => {
    form.addEventListener("submit", handleBlockedReply);
  });
}

async function handleBlockedReply(ev) {
  ev.preventDefault();
  const form = ev.currentTarget;
  const id = form.dataset.replyForm;
  if (state.pendingReplies.has(id)) return;
  const ta = form.querySelector("textarea");
  const btn = form.querySelector("button[type=submit]");
  const errEl = form.querySelector(`[data-reply-error="${id}"]`);
  const reply = ta.value.trim();
  if (!reply) {
    errEl.textContent = "Enter a reply before submitting.";
    errEl.hidden = false;
    ta.focus();
    return;
  }

  errEl.hidden = true;
  state.pendingReplies.add(id);
  btn.disabled = true;
  btn.textContent = "Sending…";

  try {
    const res = await fetch(`./api/tickets/${encodeURIComponent(id)}/reply`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Wheelhouse-Token": csrfToken() },
      body: JSON.stringify({ reply }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(body.error || `HTTP ${res.status}`);
    }
    ta.value = "";
    btn.textContent = "Saved ✓";
    showToast(`Reply saved — #${id} moved to ready/`);
    state.pendingReplies.delete(id);
    if (state.pendingReplies.size === 0) {
      await refreshOverview({ forceBlocked: true });
    }
  } catch (err) {
    state.pendingReplies.delete(id);
    errEl.textContent = err.message || "Failed to send reply";
    errEl.hidden = false;
    btn.disabled = false;
    btn.textContent = "Reply → Ready";
  }
}

function shortModelLabel(model) {
  if (!model) return "";
  if (/neon/i.test(model)) return "neon";
  return model;
}

function modelPill(model, cls) {
  const label = shortModelLabel(model) || cls;
  if (!label) return "";
  const map = { opus: "pill-sky", sonnet: "pill-violet", haiku: "pill-muted" };
  const title = model && model !== label ? `${model} (${cls} class)` : `${cls} class`;
  return `<span class="pill ${map[cls] || "pill-muted"}" title="${esc(title)}">${esc(label)}</span>`;
}

// ---- Render: Crew Rolodex ----

function renderCrew(crew) {
  const container = document.getElementById("crew-list");
  container.innerHTML = crew
    .map((m) => {
      const stateCls = m.stale ? "is-stale" : m.awake ? "is-awake" : "";
      const dotCls = m.stale ? "dot-danger" : m.awake ? "dot-ok" : "dot-muted";
      const statusBadge = m.stale
        ? `<span class="pill pill-danger">STALE ${m.age_min}m</span>`
        : m.awake
          ? `<span class="pill pill-ok">awake</span>`
          : `<span class="pill pill-muted">asleep</span>`;
      const runnerBadge =
        m.runner === "agy"
          ? `<span class="pill pill-sky">agy</span>`
          : `<span class="pill pill-violet">${esc(m.runner)}</span>`;
      const activeLine = m.active_ticket
        ? `<div class="crew-ticket mono">${m.active_ticket.id === "queue" ? esc(m.active_ticket.title) : `#${esc(m.active_ticket.id)} ${esc(m.active_ticket.title)}`}</div>`
        : `<div class="crew-ticket muted">${m.awake ? "idle" : m.has_notes ? "tap for notes.md" : "sleeping"}</div>`;
      return `<button class="crew-card ${stateCls}" type="button" data-seat="${esc(m.name)}">
        <div class="crew-top">
          <span class="crew-name"><span class="dot ${dotCls}"></span>${esc(m.name)}</span>
          ${statusBadge}
        </div>
        <div class="crew-meta">
          ${modelPill(m.model, m.class)}
          ${runnerBadge}
        </div>
        ${activeLine}
        <div class="crew-foot">
          <span>${m.age_min !== null && m.age_min !== undefined ? `active ${formatAge(m.age_min)}` : "no sessions yet"}</span>
          <span>${m.awake ? "live ▸" : "notes ▸"}</span>
        </div>
      </button>`;
    })
    .join("");

  container.querySelectorAll("button[data-seat]").forEach((btn) => {
    btn.addEventListener("click", () => openPaneModal(btn.dataset.seat));
  });
}

// ---- Render: Ticket Details Accordion ----

function renderTicketDetails(t, { open = false, omitSpec = false } = {}) {
  const parts = [];
  if (t.spec && !omitSpec) {
    parts.push(`<div><div class="sub-label">Spec</div><pre class="prose-pre">${esc(t.spec)}</pre></div>`);
  }
  if (t.acceptance) {
    parts.push(`<div><div class="sub-label">Acceptance</div><pre class="prose-pre">${esc(t.acceptance)}</pre></div>`);
  }
  if (t.worklog?.length) {
    const wlHtml = t.worklog
      .map(
        (w) =>
          `<div class="thread-item">${kindPill(w.kind)} <span class="thread-who">${esc(w.who)}</span><span class="muted">${esc(w.date)}</span><div class="thread-text">${esc(w.text)}</div></div>`
      )
      .join("");
    parts.push(`<div><div class="sub-label">Work log (${t.worklog.length})</div><div class="thread-list">${wlHtml}</div></div>`);
  }
  if (t.thread?.length) {
    const thHtml = t.thread
      .map(
        (e) =>
          `<div class="thread-item ${e.who.toLowerCase() === "milind" ? "from-milind" : ""}"><span class="thread-who">${esc(e.who)}</span><span class="muted">${esc(e.date)}</span><div class="thread-text">${esc(e.text)}</div></div>`
      )
      .join("");
    parts.push(`<div><div class="sub-label">Thread (${t.thread.length})</div><div class="thread-list">${thHtml}</div></div>`);
  }
  if (!parts.length) return "";
  return `<details class="ticket-details" data-details-key="${esc(t.id)}"${open ? " open" : ""}>
    <summary>Details (${t.thread?.length || 0} thread · ${t.worklog?.length || 0} log)</summary>
    <div class="ticket-body-grid">${parts.join("")}</div>
  </details>`;
}

function renderInlineShots(t) {
  if (!t.shots?.length) return "";
  return `<div class="inline-thumbs">
    ${t.shots
      .map(
        (s, idx) =>
          `<button class="inline-thumb-btn" type="button" data-open-shot-ticket="${esc(t.id)}" data-open-shot-idx="${idx}" title="${esc(s.name)}">
            <img src="${esc(s.url)}" alt="${esc(s.label)}" loading="lazy">
          </button>`
      )
      .join("")}
  </div>`;
}

function renderTouches(touches) {
  if (!touches?.length) return "";
  return `<div class="touches-row">${touches.map((x) => `<span class="touch-chip">${esc(x)}</span>`).join("")}</div>`;
}

// ---- Render: Queue View ----

function renderQueue(tickets, counts, openDetails = snapshotOpenDetails()) {
  // Compact queue count pills
  const qc = document.getElementById("queue-counts");
  const pillOrder = [
    ["doing", "doing", "pill-ok"],
    ["review", "review", "pill-sky"],
    ["ready", "ready", "pill-muted"],
    ["inbox", "inbox", "pill-violet"],
    ["blocked", "blocked", "pill-warn"],
  ];
  qc.innerHTML = pillOrder
    .filter(([k]) => (counts[k] || 0) > 0)
    .map(([k, lbl, cls]) => `<span class="pill ${cls}">${counts[k]} ${lbl}</span>`)
    .join("");

  // Review
  const revGroup = document.getElementById("group-review");
  const revList = document.getElementById("list-review");
  document.getElementById("count-review").textContent = String(tickets.review.length);
  revGroup.hidden = !tickets.review.length;
  revList.innerHTML = tickets.review
    .map(
      (t) => `<article class="card card-review">
        <div class="card-head">
          <div class="card-title-row">
            <span class="ticket-id mono">#${esc(t.id)}</span>
            <span class="ticket-title">${esc(t.title)}</span>
          </div>
          <div class="card-badges">
            ${classPill(t.class)}
            ${t.assignee ? `<span class="pill pill-muted mono">@${esc(t.assignee)}</span>` : ""}
          </div>
        </div>
        ${t.diff_stat ? `<div><div class="sub-label">git diff --stat main...t/${esc(t.id)}</div><pre class="diff-block">${esc(t.diff_stat)}</pre></div>` : ""}
        ${t.merge_out ? `<div><div class="sub-label" style="color:#fca5a5">merge-${esc(t.id)}.out</div><pre class="merge-out-block">${esc(t.merge_out)}</pre></div>` : ""}
        ${renderInlineShots(t)}
        ${renderTicketDetails(t, { open: openDetails.has(t.id) })}
      </article>`
    )
    .join("");

  // Doing
  const doingGroup = document.getElementById("group-doing");
  const doingList = document.getElementById("list-doing");
  document.getElementById("count-doing").textContent = String(tickets.doing.length);
  doingGroup.hidden = !tickets.doing.length;
  doingList.innerHTML = tickets.doing
    .map(
      (t) => `<article class="card">
        <div class="card-head">
          <div class="card-title-row">
            <span class="ticket-id mono">#${esc(t.id)}</span>
            <span class="ticket-title">${esc(t.title)}</span>
          </div>
          <div class="card-badges">
            ${classPill(t.class)}
            ${t.assignee ? `<span class="pill pill-ok mono">@${esc(t.assignee)}</span>` : ""}
            ${t.elapsed_min !== null && t.elapsed_min !== undefined ? `<span class="pill pill-muted mono">${t.elapsed_min}m</span>` : ""}
          </div>
        </div>
        ${renderTouches(t.touches)}
        ${renderInlineShots(t)}
        ${renderTicketDetails(t, { open: openDetails.has(t.id) })}
      </article>`
    )
    .join("");

  // Ready
  const readyGroup = document.getElementById("group-ready");
  const readyList = document.getElementById("list-ready");
  document.getElementById("count-ready").textContent = String(tickets.ready.length);
  readyGroup.hidden = !tickets.ready.length;
  readyList.innerHTML = tickets.ready
    .map((t) => {
      let waitBadge = `<span class="pill pill-ok">claimable</span>`;
      if (t.waiting_on?.length) {
        waitBadge = `<span class="pill pill-warn">waiting on ${t.waiting_on.map((d) => `#${d}`).join(", ")}</span>`;
      } else if (t.overlaps?.length) {
        waitBadge = `<span class="pill pill-orange">overlaps ${t.overlaps.map((d) => `#${d}`).join(", ")}</span>`;
      }
      return `<article class="card">
        <div class="card-head">
          <div class="card-title-row">
            <span class="ticket-id mono">#${esc(t.id)}</span>
            <span class="ticket-title">${esc(t.title)}</span>
          </div>
          <div class="card-badges">
            ${classPill(t.class)}
            ${waitBadge}
          </div>
        </div>
        ${renderTouches(t.touches)}
        ${renderTicketDetails(t, { open: openDetails.has(t.id) })}
      </article>`;
    })
    .join("");

  // Inbox
  const inboxGroup = document.getElementById("group-inbox");
  const inboxList = document.getElementById("list-inbox");
  document.getElementById("count-inbox").textContent = String(tickets.inbox.length);
  inboxGroup.hidden = !tickets.inbox.length;
  inboxList.innerHTML = tickets.inbox
    .map(
      (t) => `<article class="card">
        <div class="card-head">
          <div class="card-title-row">
            <span class="ticket-id mono">#${esc(t.id)}</span>
            <span class="ticket-title">${esc(t.title)}</span>
          </div>
          <span class="pill pill-violet">awaiting triage</span>
        </div>
        ${renderTicketDetails(t, { open: openDetails.has(t.id) })}
      </article>`
    )
    .join("");

  // Draft
  const draftGroup = document.getElementById("group-draft");
  const draftList = document.getElementById("list-draft");
  document.getElementById("count-draft").textContent = String(tickets.draft.length);
  draftGroup.hidden = !tickets.draft.length;
  draftList.innerHTML = tickets.draft
    .map(
      (t) => `<article class="card">
        <div class="card-head">
          <div class="card-title-row">
            <span class="ticket-id mono">#${esc(t.id)}</span>
            <span class="ticket-title">${esc(t.title)}</span>
          </div>
          <div class="card-badges">
            ${classPill(t.class)}
            <span class="pill pill-muted">draft</span>
          </div>
        </div>
        ${renderTicketDetails(t, { open: openDetails.has(t.id) })}
      </article>`
    )
    .join("");

  const activeTotal =
    tickets.review.length +
    tickets.doing.length +
    tickets.ready.length +
    tickets.inbox.length +
    tickets.blocked.length;
  document.getElementById("empty-active-queue").hidden = activeTotal > 0;

  // Done (collapsible)
  document.getElementById("count-done").textContent = String(tickets.done.length);
  const doneList = document.getElementById("list-done");
  doneList.innerHTML = tickets.done
    .map((t) => {
      const shotBtn = t.shots?.length
        ? `<button class="chip-btn" type="button" data-open-shot-ticket="${esc(t.id)}" data-open-shot-idx="0">${t.shots.length} shot${t.shots.length === 1 ? "" : "s"}</button>`
        : "";
      return `<article class="done-card">
        <div class="card-head">
          <div class="card-title-row">
            <span class="ticket-id mono">#${esc(t.id)}</span>
            <span class="ticket-title">${esc(t.title)}</span>
          </div>
          <div class="card-badges">
            ${t.merged_sha ? `<span class="pill pill-muted mono">${esc(t.merged_sha)}</span>` : ""}
            ${t.merged_lines ? `<span class="pill pill-muted mono">+${t.merged_lines}L</span>` : ""}
            ${t.assignee ? `<span class="pill pill-muted mono">@${esc(t.assignee)}</span>` : ""}
            ${shotBtn}
          </div>
        </div>
        ${renderTicketDetails(t, { open: openDetails.has(t.id) })}
      </article>`;
    })
    .join("");

  bindShotTriggers(document.getElementById("queue-section"));
}

// ---- Render: Screenshot Gallery Strip ----

function renderGallery(gallery) {
  const sec = document.getElementById("gallery-section");
  const strip = document.getElementById("gallery-strip");
  if (!gallery?.length) {
    sec.hidden = true;
    strip.innerHTML = "";
    return;
  }
  sec.hidden = false;
  strip.innerHTML = gallery
    .map((g) => {
      const first = g.shots[0];
      const stateCls = g.state === "review" ? "pill-sky" : "pill-muted";
      return `<button class="gallery-card" type="button" data-open-shot-ticket="${esc(g.ticket_id)}" data-open-shot-idx="0">
        <img class="gallery-thumb" src="${esc(first.url)}" alt="${esc(first.label)}" loading="lazy">
        <div class="gallery-card-meta">
          <div class="gallery-card-top">
            <span class="ticket-id mono">#${esc(g.ticket_id)}</span>
            <span class="pill ${stateCls}">${esc(g.state)} · ${g.shots.length}</span>
          </div>
          <span class="gallery-card-title">${esc(g.title)}</span>
        </div>
      </button>`;
    })
    .join("");

  bindShotTriggers(strip);
}

function bindShotTriggers(root) {
  root.querySelectorAll("[data-open-shot-ticket]").forEach((el) => {
    el.addEventListener("click", () => {
      const tid = el.dataset.openShotTicket;
      const idx = Number(el.dataset.openShotIdx || "0");
      openShotModalByTicket(tid, idx);
    });
  });
}

// ---- Render: Unread Work Log Digest ----

function renderDigest(items) {
  const unreadCount = items.filter((x) => !state.seenKeys.has(x.key)).length;
  const badge = document.getElementById("unread-badge");
  if (unreadCount > 0) {
    badge.hidden = false;
    badge.textContent = `${unreadCount} new`;
  } else {
    badge.hidden = true;
  }

  document.getElementById("digest-mode-unread").classList.toggle("active", state.digestMode === "unread");
  document.getElementById("digest-mode-all").classList.toggle("active", state.digestMode === "all");

  let filtered = items;
  if (state.digestMode === "unread") {
    filtered = filtered.filter((x) => !state.seenKeys.has(x.key));
  }
  if (state.digestKind !== "all") {
    filtered = filtered.filter((x) => x.kind === state.digestKind);
  }

  const list = document.getElementById("digest-list");
  if (!filtered.length) {
    list.innerHTML = `<div class="empty-queue">${
      state.digestMode === "unread"
        ? "All work log calls caught up. Switch to <strong>All</strong> to browse history."
        : "No work log entries match this filter."
    }</div>`;
    return;
  }

  const limit = state.digestExpanded ? 80 : 10;
  const shown = filtered.slice(0, limit);
  const moreCount = filtered.length - shown.length;

  list.innerHTML =
    shown
      .map((item) => {
        const unread = !state.seenKeys.has(item.key);
        return `<article class="digest-item ${unread ? "is-unread" : ""}">
          <div class="digest-meta">
            ${kindPill(item.kind)}
            <span class="ticket-id mono">#${esc(item.ticket_id)}</span>
            <span class="mono" style="color:var(--ink-2)">${esc(item.who)}</span>
            <span>${esc(item.date)}</span>
            <span class="pill pill-muted">${esc(item.ticket_state)}</span>
          </div>
          <div class="digest-text">${esc(item.text)}</div>
        </article>`;
      })
      .join("") +
    (moreCount > 0
      ? `<button class="btn-ghost" id="digest-show-more" type="button">Show ${moreCount} more</button>`
      : state.digestExpanded && filtered.length > 10
        ? `<button class="btn-ghost" id="digest-show-less" type="button">Show fewer</button>`
        : "");

  const moreBtn = document.getElementById("digest-show-more");
  if (moreBtn) {
    moreBtn.addEventListener("click", () => {
      state.digestExpanded = true;
      renderDigest(items);
    });
  }
  const lessBtn = document.getElementById("digest-show-less");
  if (lessBtn) {
    lessBtn.addEventListener("click", () => {
      state.digestExpanded = false;
      renderDigest(items);
    });
  }
}

// ---- Render: Compact Worker/Model Scorecard ----

function renderScorecard(scorecard) {
  document.getElementById("score-tab-worker").classList.toggle("active", state.scoreTab === "worker");
  document.getElementById("score-tab-model").classList.toggle("active", state.scoreTab === "model");

  const rows = state.scoreTab === "worker" ? scorecard.by_worker || [] : scorecard.by_model || [];
  const wrap = document.getElementById("scorecard-wrap");
  if (!rows.length) {
    wrap.innerHTML = `<div class="empty-queue" style="border:none">No factory history events yet.</div>`;
    return;
  }

  const bodyRows = rows
    .map((r) => {
      const firstTry = r.first_try_pct !== null && r.first_try_pct !== undefined ? `${r.first_try_pct}%` : "—";
      const firstCls = r.first_try_pct >= 80 ? "good" : r.first_try_pct !== null && r.first_try_pct < 50 ? "bad" : "";
      const med = r.median_min !== null && r.median_min !== undefined ? `${r.median_min}m` : "—";
      const wlTotal = Object.values(r.worklog || {}).reduce((a, b) => a + b, 0);
      const subModel = state.scoreTab === "worker" && r.model ? `<div class="muted mono" style="font-size:10px">${esc(r.model)}</div>` : "";
      return `<tr>
        <td><strong class="mono">${esc(r.name)}</strong>${subModel}</td>
        <td class="num">${r.claims}</td>
        <td class="num">${r.merged}</td>
        <td class="num ${firstCls}">${firstTry}</td>
        <td class="num ${r.bounced > 0 ? "bad" : ""}">${r.bounced}</td>
        <td class="num ${r.merge_failed > 0 ? "bad" : ""}">${r.merge_failed}</td>
        <td class="num">${r.escalated}</td>
        <td class="num">${med}</td>
        <td class="num">${r.lines}</td>
        <td class="num">${wlTotal}</td>
        <td class="num">${esc(r.tokens?.output_fmt || "0")} / ${esc(r.tokens?.cache_read_fmt || "0")}</td>
      </tr>`;
    })
    .join("");

  wrap.innerHTML = `<table class="score-table">
    <thead>
      <tr>
        <th>${state.scoreTab === "worker" ? "Worker" : "Model"}</th>
        <th>Claim</th>
        <th>Merge</th>
        <th>1st-try</th>
        <th>Bounce</th>
        <th>MFail</th>
        <th>Escal</th>
        <th>Med</th>
        <th>Lines</th>
        <th>Log</th>
        <th>Out / Rd</th>
      </tr>
    </thead>
    <tbody>${bodyRows}</tbody>
  </table>`;
}

// ---- Background scroll lock (while any modal is open) ----

const MODAL_IDS = ["pane-modal", "idea-modal", "shot-modal"];
let lockedScrollY = null;

// Pin body with position: fixed at -scrollY so iOS Safari can't rubber-band
// the page behind a modal; restore the exact offset once every modal is closed.
function syncScrollLock() {
  const anyOpen = MODAL_IDS.some((id) => !document.getElementById(id).hidden);
  const body = document.body;
  if (anyOpen && lockedScrollY === null) {
    lockedScrollY = window.scrollY;
    body.style.top = `-${lockedScrollY}px`;
    body.classList.add("scroll-locked");
  } else if (!anyOpen && lockedScrollY !== null) {
    const y = lockedScrollY;
    lockedScrollY = null;
    body.classList.remove("scroll-locked");
    body.style.top = "";
    window.scrollTo(0, y);
  }
}

// ---- Live Tmux Pane SSE Modal ----

const AUTOSCROLL_SLACK_PX = 24;

// Follow the user's scrolling: leaving the bottom turns Auto-scroll off,
// coming back to it turns it on. Programmatic scrolls land at the bottom,
// so they never switch it off.
function onPaneLiveScroll(e) {
  const wrap = e.currentTarget;
  if (wrap.hidden) return;
  const fromBottom = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight;
  document.getElementById("pane-autoscroll").checked = fromBottom <= AUTOSCROLL_SLACK_PX;
}

function openPaneModal(seat) {
  closePaneModal();
  state.paneSeat = seat;
  state.paneTab = "live";
  state.txLoadedFor = null;
  document.getElementById("tx-session").innerHTML = "";
  document.getElementById("tx-list").innerHTML = "";

  const modal = document.getElementById("pane-modal");
  const title = document.getElementById("pane-title");
  const pill = document.getElementById("pane-status-pill");
  const term = document.getElementById("pane-terminal");
  const notes = document.getElementById("pane-notes");

  title.textContent = seat;
  pill.className = "pill pill-muted";
  pill.textContent = "connecting…";
  term.textContent = "Connecting to read-only pane stream…";
  notes.textContent = "Loading notebook…";
  document.getElementById("pane-autoscroll").checked = true;
  setPaneTab("live");
  modal.hidden = false;
  syncScrollLock();

  const es = new EventSource(`./api/tmux/${encodeURIComponent(seat)}/stream`);
  state.paneSource = es;

  es.addEventListener("pane", (ev) => {
    const payload = JSON.parse(ev.data);
    pill.className = "pill pill-ok";
    pill.innerHTML = `<span class="dot dot-ok"></span>LIVE`;
    term.innerHTML = payload.html || "<span class='muted'>(empty pane)</span>";
    notes.textContent = payload.notes_md || "(no notes.md yet)";
    if (state.paneTab === "live" && document.getElementById("pane-autoscroll").checked) {
      const wrap = document.getElementById("pane-live-wrap");
      wrap.scrollTop = wrap.scrollHeight;
    }
  });

  es.addEventListener("asleep", (ev) => {
    const payload = JSON.parse(ev.data);
    pill.className = "pill pill-muted";
    pill.textContent = "ASLEEP";
    notes.textContent = payload.notes_md || "(seat is asleep and has no notes.md yet)";
    term.innerHTML = `<span class="muted">${esc(seat)} is asleep (no live tmux window). Showing notes.md — watching in case it wakes…</span>`;
    if (state.paneTab === "live") setPaneTab("notes");
  });

  es.onerror = () => {
    if (state.paneSource === es) {
      pill.className = "pill pill-warn";
      pill.textContent = "reconnecting…";
    }
  };
}

function setPaneTab(tab) {
  state.paneTab = tab;
  document.getElementById("pane-tab-live").classList.toggle("active", tab === "live");
  document.getElementById("pane-tab-notes").classList.toggle("active", tab === "notes");
  document.getElementById("pane-tab-transcript").classList.toggle("active", tab === "transcript");
  document.getElementById("pane-live-wrap").hidden = tab !== "live";
  document.getElementById("pane-notes-wrap").hidden = tab !== "notes";
  document.getElementById("pane-transcript-wrap").hidden = tab !== "transcript";
  document.getElementById("pane-meta").hidden = tab !== "live";
  if (tab === "transcript" && !state.txLoadedFor) loadTranscript();
}

// ---- Transcript tab (recent sessions of the seat, read from events.jsonl) ----

function txTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function txSessionLabel(s) {
  const tickets = s.tickets && s.tickets.length ? ` · ${s.tickets.join(", ")}` : "";
  return `${txTime(s.ts)} · ${s.model || s.runner || "?"}${tickets}`;
}

function txClipNote(clipped) {
  return clipped ? `<div class="tx-clip muted">… truncated</div>` : "";
}

function txEntryHtml(e) {
  const time = `<span class="tx-time">${esc(txTime(e.ts))}</span>`;
  if (e.kind === "tool") {
    const status = e.output === null ? `<span class="tx-pending">no result</span>` : e.is_error ? `<span class="tx-err">error</span>` : "";
    const input = e.input ? `<div class="tx-label">input</div><pre class="tx-pre">${esc(e.input)}</pre>${txClipNote(e.input_clipped)}` : "";
    const output = e.output !== null
      ? `<div class="tx-label">output</div><pre class="tx-pre${e.is_error ? " tx-pre-err" : ""}">${esc(e.output || "(empty)")}</pre>${txClipNote(e.output_clipped)}`
      : "";
    return `<details class="tx-tool${e.is_error ? " is-error" : ""}">
      <summary><span class="tx-tool-name mono">${esc(e.name)}</span><span class="tx-tool-sum">${esc(e.summary)}</span>${status}</summary>
      <div class="tx-tool-body">${input}${output}</div>
    </details>`;
  }
  const labels = { user: "prompt", assistant: "", thinking: "thinking", system: "system", result: "result" };
  const text = `<div class="tx-text">${esc(e.text)}</div>${txClipNote(e.clipped)}`;
  if (e.kind === "assistant") {
    return `<div class="tx-msg tx-assistant">${text}${time}</div>`;
  }
  const open = e.kind === "user" && (e.text || "").length < 400 ? " open" : "";
  return `<details class="tx-msg tx-${esc(e.kind)}"${open}>
    <summary><span class="tx-kind">${esc(labels[e.kind] || e.kind)}</span><span class="tx-peek">${esc((e.text || "").slice(0, 140))}</span>${time}</summary>
    ${text}
  </details>`;
}

async function loadTranscript(session) {
  const seat = state.paneSeat;
  if (!seat) return;
  const list = document.getElementById("tx-list");
  const select = document.getElementById("tx-session");
  const req = ++state.txReq;
  list.innerHTML = `<div class="muted tx-empty">Loading transcript…</div>`;
  const qs = session ? `?session=${encodeURIComponent(session)}` : "";
  let data;
  try {
    const res = await fetch(`./api/transcript/${encodeURIComponent(seat)}${qs}`, { cache: "no-store" });
    data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  } catch (err) {
    if (req === state.txReq) list.innerHTML = `<div class="tx-empty tx-err">Couldn't load transcript: ${esc(err.message)}</div>`;
    return;
  }
  if (req !== state.txReq || seat !== state.paneSeat) return;
  state.txLoadedFor = `${seat}|${data.session || ""}`;

  select.innerHTML = data.sessions
    .map((s) => `<option value="${esc(s.session)}"${s.session === data.session ? " selected" : ""}>${esc(txSessionLabel(s))}</option>`)
    .join("");
  select.disabled = data.sessions.length === 0;

  if (!data.sessions.length) {
    list.innerHTML = `<div class="muted tx-empty">No recorded sessions for ${esc(seat)}.</div>`;
    return;
  }
  if (data.error) {
    list.innerHTML = `<div class="muted tx-empty">${esc(data.error)}</div>`;
    return;
  }
  const head = data.omitted ? `<div class="muted tx-empty">${data.omitted} earlier entries not shown.</div>` : "";
  const body = data.entries.length ? data.entries.map(txEntryHtml).join("") : `<div class="muted tx-empty">Transcript is empty.</div>`;
  list.innerHTML = head + body;
  const wrap = document.getElementById("pane-transcript-wrap");
  wrap.scrollTop = wrap.scrollHeight;
}

function closePaneModal() {
  if (state.paneSource) {
    state.paneSource.close();
    state.paneSource = null;
  }
  state.paneSeat = null;
  document.getElementById("pane-modal").hidden = true;
  syncScrollLock();
}

// ---- Swipeable Screenshot Lightbox ----

function openShotModalByTicket(ticketId, index = 0) {
  if (!state.data) return;
  let group = (state.data.gallery || []).find((g) => g.ticket_id === ticketId);
  if (!group) {
    for (const list of Object.values(state.data.tickets || {})) {
      const found = list.find((t) => t.id === ticketId && t.shots?.length);
      if (found) {
        group = { ticket_id: found.id, title: found.title, state: found.state, shots: found.shots };
        break;
      }
    }
  }
  if (!group || !group.shots.length) return;
  state.shotGroup = group;
  state.shotIndex = Math.max(0, Math.min(index, group.shots.length - 1));
  renderLightbox();
  document.getElementById("shot-modal").hidden = false;
  syncScrollLock();
}

function renderLightbox() {
  const g = state.shotGroup;
  if (!g) return;
  const shot = g.shots[state.shotIndex];
  document.getElementById("shot-ticket-id").textContent = `#${g.ticket_id}`;
  document.getElementById("shot-title").textContent = g.title;
  const img = document.getElementById("shot-img");
  img.src = shot.url;
  img.alt = shot.label;
  document.getElementById("shot-open-raw").href = shot.url;
  document.getElementById("shot-filename").textContent = shot.name;
  document.getElementById("shot-counter").textContent = `${state.shotIndex + 1} / ${g.shots.length}`;
  document.getElementById("shot-prev").disabled = state.shotIndex === 0;
  document.getElementById("shot-next").disabled = state.shotIndex === g.shots.length - 1;

  const thumbs = document.getElementById("shot-thumbs");
  thumbs.innerHTML = g.shots
    .map(
      (s, i) =>
        `<button class="shot-pill ${i === state.shotIndex ? "active" : ""}" type="button" data-shot-jump="${i}">${esc(s.label)}</button>`
    )
    .join("");
  thumbs.querySelectorAll("[data-shot-jump]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.shotIndex = Number(btn.dataset.shotJump);
      renderLightbox();
    });
  });
}

function stepShot(delta) {
  if (!state.shotGroup) return;
  const next = state.shotIndex + delta;
  if (next >= 0 && next < state.shotGroup.shots.length) {
    state.shotIndex = next;
    renderLightbox();
  }
}

function closeShotModal() {
  document.getElementById("shot-modal").hidden = true;
  state.shotGroup = null;
  syncScrollLock();
}

// ---- + New Idea Drawer ----

function openIdeaModal() {
  document.getElementById("idea-error").hidden = true;
  document.getElementById("idea-modal").hidden = false;
  syncScrollLock();
  setTimeout(() => document.getElementById("idea-input-title").focus(), 40);
}

function closeIdeaModal() {
  document.getElementById("idea-modal").hidden = true;
  syncScrollLock();
}

async function handleIdeaSubmit(ev) {
  ev.preventDefault();
  const titleEl = document.getElementById("idea-input-title");
  const bodyEl = document.getElementById("idea-input-body");
  const errEl = document.getElementById("idea-error");
  const btn = document.getElementById("idea-submit");

  const title = titleEl.value.trim();
  const body = bodyEl.value.trim();
  if (!title) return;

  errEl.hidden = true;
  btn.disabled = true;
  btn.textContent = "Filing…";

  try {
    const res = await fetch("./api/tickets/new", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Wheelhouse-Token": csrfToken() },
      body: JSON.stringify({ title, body }),
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(out.error || `HTTP ${res.status}`);
    }
    titleEl.value = "";
    bodyEl.value = "";
    closeIdeaModal();
    showToast(`Filed #${out.ticket_id} to inbox/ (mayor woken)`);
    await refreshOverview();
  } catch (err) {
    errEl.textContent = err.message || "Failed to file ticket";
    errEl.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = "Submit to Inbox";
  }
}

// ---- Data Fetching & Polling ----

async function refreshOverview({ manual = false, forceBlocked = false } = {}) {
  const btn = document.getElementById("refresh-btn");
  if (manual) btn.classList.add("spinning");
  try {
    const res = await fetch("./api/overview", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.data = data;

    const openDetails = snapshotOpenDetails();
    renderCastellan(data.castellan);
    const skipBlocked =
      state.pendingReplies.size > 0 ||
      (!forceBlocked && !manual && isInteractingWithBlocked());
    if (!skipBlocked) {
      renderBlocked(data.tickets.blocked || [], openDetails, { force: forceBlocked });
    }
    renderCrew(data.crew || []);
    renderQueue(data.tickets, data.counts || {}, openDetails);
    renderGallery(data.gallery || []);
    renderDigest(data.worklog_digest || []);
    renderScorecard(data.scorecard || {});

    const ts = data.generated_at ? new Date(data.generated_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "";
    document.getElementById("updated-at").textContent = `Updated ${ts}`;
  } catch (err) {
    document.getElementById("updated-at").textContent = `Sync error: ${err.message}`;
  } finally {
    if (manual) setTimeout(() => btn.classList.remove("spinning"), 300);
  }
}

function isInteractingWithBlocked() {
  if (state.pendingReplies.size > 0 || state.blockedPointerDown) return true;
  const list = document.getElementById("blocked-list");
  if (!list) return false;
  const active = document.activeElement;
  if (active && list.contains(active) && active.closest("form[data-reply-form]")) {
    return true;
  }
  for (const ta of list.querySelectorAll("textarea[data-ticket-reply]")) {
    if (ta.value.trim().length > 0) return true;
  }
  return false;
}

// ---- Event Wiring ----

function init() {
  document.getElementById("refresh-btn").addEventListener("click", () => refreshOverview({ manual: true }));
  document.getElementById("new-idea-btn").addEventListener("click", openIdeaModal);
  document.getElementById("idea-close").addEventListener("click", closeIdeaModal);
  document.getElementById("idea-cancel").addEventListener("click", closeIdeaModal);
  document.getElementById("idea-form").addEventListener("submit", handleIdeaSubmit);

  document.getElementById("pane-close").addEventListener("click", closePaneModal);
  document.getElementById("pane-tab-live").addEventListener("click", () => setPaneTab("live"));
  document.getElementById("pane-tab-notes").addEventListener("click", () => setPaneTab("notes"));
  document.getElementById("pane-tab-transcript").addEventListener("click", () => setPaneTab("transcript"));
  document.getElementById("tx-session").addEventListener("change", (e) => loadTranscript(e.target.value));
  document.getElementById("tx-reload").addEventListener("click", () => loadTranscript(document.getElementById("tx-session").value || undefined));
  document.getElementById("pane-live-wrap").addEventListener("scroll", onPaneLiveScroll, { passive: true });

  document.getElementById("shot-close").addEventListener("click", closeShotModal);
  document.getElementById("shot-prev").addEventListener("click", () => stepShot(-1));
  document.getElementById("shot-next").addEventListener("click", () => stepShot(1));

  // Backdrop clicks
  document.getElementById("pane-modal").addEventListener("click", (e) => {
    if (e.target === e.currentTarget) closePaneModal();
  });
  document.getElementById("idea-modal").addEventListener("click", (e) => {
    if (e.target === e.currentTarget) closeIdeaModal();
  });
  document.getElementById("shot-modal").addEventListener("click", (e) => {
    if (e.target === e.currentTarget) closeShotModal();
  });

  // Touch swipe on lightbox stage
  let touchStartX = null;
  let touchStartY = null;
  const stage = document.getElementById("shot-stage");
  stage.addEventListener("touchstart", (e) => {
    if (e.touches.length === 1) {
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
    }
  }, { passive: true });
  stage.addEventListener("touchend", (e) => {
    if (touchStartX === null || !e.changedTouches.length) return;
    const dx = e.changedTouches[0].clientX - touchStartX;
    const dy = e.changedTouches[0].clientY - touchStartY;
    touchStartX = null;
    touchStartY = null;
    if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.2) {
      stepShot(dx < 0 ? 1 : -1);
    }
  }, { passive: true });

  // Keyboard shortcuts for modals
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!document.getElementById("shot-modal").hidden) closeShotModal();
      else if (!document.getElementById("pane-modal").hidden) closePaneModal();
      else if (!document.getElementById("idea-modal").hidden) closeIdeaModal();
    } else if (!document.getElementById("shot-modal").hidden) {
      if (e.key === "ArrowLeft") stepShot(-1);
      else if (e.key === "ArrowRight") stepShot(1);
    }
  });

  // Digest controls
  document.getElementById("digest-mode-unread").addEventListener("click", () => {
    state.digestMode = "unread";
    if (state.data) renderDigest(state.data.worklog_digest || []);
  });
  document.getElementById("digest-mode-all").addEventListener("click", () => {
    state.digestMode = "all";
    if (state.data) renderDigest(state.data.worklog_digest || []);
  });
  document.getElementById("mark-read-btn").addEventListener("click", () => {
    if (!state.data) return;
    for (const item of state.data.worklog_digest || []) {
      state.seenKeys.add(item.key);
    }
    saveSeenKeys();
    renderDigest(state.data.worklog_digest || []);
    showToast("Marked all work log entries as read");
  });
  document.getElementById("kind-filters").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-kind]");
    if (!btn) return;
    state.digestKind = btn.dataset.kind;
    document.querySelectorAll("#kind-filters button[data-kind]").forEach((b) => {
      b.classList.toggle("active", b === btn);
    });
    if (state.data) renderDigest(state.data.worklog_digest || []);
  });

  // Scorecard tabs
  document.getElementById("score-tab-worker").addEventListener("click", () => {
    state.scoreTab = "worker";
    if (state.data) renderScorecard(state.data.scorecard || {});
  });
  document.getElementById("score-tab-model").addEventListener("click", () => {
    state.scoreTab = "model";
    if (state.data) renderScorecard(state.data.scorecard || {});
  });

  // Guard against background polls replacing reply DOM mid-press
  const blockedList = document.getElementById("blocked-list");
  blockedList.addEventListener("pointerdown", () => {
    state.blockedPointerDown = true;
  });
  window.addEventListener("pointerup", () => {
    state.blockedPointerDown = false;
  });
  window.addEventListener("pointercancel", () => {
    state.blockedPointerDown = false;
  });

  refreshOverview();
  setInterval(() => {
    if (document.visibilityState === "visible") {
      refreshOverview();
    }
  }, POLL_MS);
}

init();

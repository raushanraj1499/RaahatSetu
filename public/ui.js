export function getDriveId() {
  try {
    const value = new URLSearchParams(window.location.search).get("drive");
    return value && /^[a-z0-9][a-z0-9-]{1,39}$/.test(value.trim()) ? value.trim() : "";
  } catch {
    return "";
  }
}

export function driveQuerySuffix(driveId = getDriveId()) {
  return driveId ? `?drive=${encodeURIComponent(driveId)}` : "";
}

export function withDrive(path, driveId = getDriveId()) {
  if (!driveId || path === "/admin") return path;
  return `${path}${driveQuerySuffix(driveId)}`;
}

export function mountNav(activePath) {
  const nav = document.createElement("nav");
  nav.className = "site-nav";
  nav.setAttribute("aria-label", "Primary navigation");

  const inner = document.createElement("div");
  inner.className = "site-nav-inner";

  const brand = document.createElement("a");
  brand.className = "brand";
  brand.href = withDrive("/");
  const mark = document.createElement("span");
  mark.className = "brand-mark";
  mark.textContent = "R";
  const brandText = document.createElement("span");
  brandText.textContent = "RaahatSetu";
  brand.append(mark, brandText);

  const links = document.createElement("div");
  links.className = "nav-links";
  const items = [
    ["/", "Home"],
    ["/donor", "Donor"],
    ["/mediator", "Mediator"],
    ["/desk", "NGO desk"],
    ["/admin", "Admin"],
  ];
  const linkEls = [];
  for (const [href, label] of items) {
    const a = document.createElement("a");
    a.dataset.basePath = href;
    a.href = withDrive(href);
    a.textContent = label;
    if (activePath === href) {
      a.setAttribute("aria-current", "page");
    }
    links.append(a);
    linkEls.push(a);
  }

  const right = document.createElement("div");
  right.className = "nav-right";
  const livePill = document.createElement("span");
  livePill.className = "live-pill";
  livePill.id = "live-sync-pill";
  livePill.dataset.state = "live";
  const dot = document.createElement("span");
  dot.className = "live-dot";
  const pillText = document.createElement("span");
  pillText.textContent = "Live";
  livePill.append(dot, pillText);
  right.append(livePill);

  inner.append(brand, links, right);
  nav.append(inner);
  document.body.prepend(nav);

  let toastStack = document.getElementById("toast-stack");
  if (!toastStack) {
    toastStack = document.createElement("div");
    toastStack.id = "toast-stack";
    toastStack.className = "toast-stack";
    toastStack.setAttribute("aria-live", "polite");
    document.body.append(toastStack);
  }

  function updateNavDrive(driveId) {
    brand.href = withDrive("/", driveId);
    for (const a of linkEls) {
      a.href = withDrive(a.dataset.basePath, driveId);
    }
  }

  return { livePill, right, updateNavDrive };
}

export function showToast(kind, title, detail = "", timeoutMs = 4200) {
  let stack = document.getElementById("toast-stack");
  if (!stack) {
    stack = document.createElement("div");
    stack.id = "toast-stack";
    stack.className = "toast-stack";
    document.body.append(stack);
  }
  const toast = document.createElement("div");
  toast.className = "toast";
  toast.dataset.kind = kind || "info";
  const strong = document.createElement("strong");
  strong.textContent = title;
  toast.append(strong);
  if (detail) {
    const span = document.createElement("span");
    span.textContent = detail;
    toast.append(span);
  }
  stack.append(toast);
  setTimeout(() => {
    toast.remove();
  }, timeoutMs);
}

export function formatTime(isoOrDate) {
  const date = isoOrDate ? new Date(isoOrDate) : new Date();
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function renderTimeline(container, activity = []) {
  container.replaceChildren();
  if (!Array.isArray(activity) || activity.length === 0) {
    const empty = document.createElement("li");
    const text = document.createElement("span");
    text.className = "meta";
    text.textContent = "No relay activity recorded yet.";
    empty.append(text);
    container.append(empty);
    return;
  }
  for (const entry of activity) {
    const li = document.createElement("li");
    const msg = document.createElement("span");
    msg.textContent = entry.summary || entry.type || "Update";
    const time = document.createElement("span");
    time.className = "timeline-time";
    time.textContent = formatTime(entry.at);
    li.append(msg, time);
    container.append(li);
  }
}

export function createLiveSync({ onUpdate, statusEl, driveId = getDriveId(), subscribeSse = true, showVersion, intervalMs = 3500 }) {
  let currentDriveId = driveId || "";
  let lastVersion = null;
  let stopped = false;
  let es = null;
  let timer = null;
  let pendingTrigger = false;

  const isOperatorPage = typeof showVersion === "boolean"
    ? showVersion
    : ["/mediator", "/desk", "/admin"].some((p) => window.location.pathname.startsWith(p));

  function setStatus(state, label, titleText = "") {
    if (!statusEl) return;
    statusEl.dataset.state = state;
    if (titleText) statusEl.title = titleText;
    const textEl = statusEl.querySelector("span:last-child");
    if (textEl) textEl.textContent = label;
  }

  function formatLiveStatus(version) {
    if (typeof version !== "number") {
      return { label: "Live", title: "Real-time sync active" };
    }
    const title = `Real-time sync active (State revision v${version})`;
    return {
      label: isOperatorPage ? `Live · v${version}` : "Live",
      title,
    };
  }

  async function trigger(reason) {
    if (stopped || pendingTrigger) return;
    pendingTrigger = true;
    try {
      await onUpdate(reason);
    } finally {
      pendingTrigger = false;
    }
  }

  function setKnownVersion(version) {
    if (typeof version === "number") {
      lastVersion = version;
      const { label, title } = formatLiveStatus(version);
      setStatus("live", label, title);
    }
  }

  function connectSse() {
    es?.close();
    es = null;
    if (stopped || !subscribeSse || typeof EventSource === "undefined") return;
    try {
      es = new EventSource(`/events${driveQuerySuffix(currentDriveId)}`);
      es.addEventListener("connected", () => {
        const { label, title } = formatLiveStatus(lastVersion);
        setStatus("live", label, title);
      });
      es.addEventListener("drive-updated", () => {
        trigger("sse");
      });
      es.onerror = () => {
        setStatus("reconnecting", "Syncing…", "Reconnecting live sync");
      };
    } catch {
      // Fall back to pulse polling seamlessly.
    }
  }

  function setDriveId(nextDriveId) {
    const clean = nextDriveId || "";
    if (clean === currentDriveId) return;
    currentDriveId = clean;
    lastVersion = null;
    connectSse();
  }

  async function checkPulse() {
    if (stopped || !subscribeSse || document.visibilityState === "hidden") return;
    try {
      const res = await fetch(`/pulse${driveQuerySuffix(currentDriveId)}`, { cache: "no-store" });
      if (!res.ok) return;
      const pulse = await res.json();
      if (typeof pulse.version === "number") {
        const changed = lastVersion !== null && pulse.version !== lastVersion;
        lastVersion = pulse.version;
        const { label, title } = formatLiveStatus(pulse.version);
        setStatus("live", label, title);
        if (changed) {
          await trigger("pulse");
        }
      }
    } catch {
      setStatus("reconnecting", "Offline…", "Connection interrupted");
    }
  }

  if (subscribeSse) {
    connectSse();
    timer = setInterval(checkPulse, intervalMs);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") checkPulse();
    });
  } else {
    setStatus("live", "Protected");
  }

  return {
    setKnownVersion,
    setDriveId,
    stop() {
      stopped = true;
      es?.close();
      if (timer) clearInterval(timer);
    },
  };
}

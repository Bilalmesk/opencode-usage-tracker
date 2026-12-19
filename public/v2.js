/* V2 mission-control shell: views, overview, theme, command palette. */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const VIEWS = ["overview", "live", "free", "go", "providers", "history", "insights", "console"];
  const VIEW_LABELS = {
    overview: "Overview",
    live: "Live control room",
    free: "Free tier",
    go: "Go plan",
    providers: "Providers",
    history: "History",
    insights: "Insights",
    console: "Console",
  };
  const INSIGHT_TABS = ["turns", "latency", "cache", "context", "activity"];
  const KIND_COLORS = {
    free: "#8b5cf6",
    go: "#f59e0b",
    zen: "#ec4899",
    external: "#3b82f6",
  };
  const state = {
    view: "overview",
    range: 14,
    theme: "dark",
    data: null,
    commandIndex: 0,
    commands: [],
    live: {
      lastPayloadAt: 0,
      syncAt: 0,
      lastSeenT: null,
      hideSessions: true,
      rules: null,
      alerts: [],
      cooldowns: {},
      readAt: 0,
      notify: false,
      alertSignature: "",
    },
    insights: {
      tab: "turns",
      hideNames: true,
      peak: { showCountdown: false, alwaysShow: false },
    },
  };

  function readLocal(key, fallback) {
    try {
      const value = localStorage.getItem(key);
      return value == null ? fallback : value;
    } catch {
      return fallback;
    }
  }

  function writeLocal(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      /* private mode */
    }
  }

  const fmtInt = (v) => new Intl.NumberFormat().format(Math.round(Number(v) || 0));
  const fmtCompact = (v) =>
    new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(
      Number(v) || 0,
    );
  const fmtUsd = (v) => {
    const x = Number(v) || 0;
    if (x === 0) return "$0.00";
    if (x >= 1000) return "$" + new Intl.NumberFormat().format(Math.round(x));
    return "$" + (x >= 10 ? x.toFixed(2) : x.toFixed(3));
  };
  const fmtPct = (v) => {
    const x = Number(v);
    return Number.isFinite(x) ? `${x.toFixed(1)}%` : "–";
  };
  const fmtDuration = (ms) => {
    if (!Number.isFinite(ms) || ms <= 0) return "now";
    const total = Math.floor(ms / 1000);
    const d = Math.floor(total / 86400);
    const h = Math.floor((total % 86400) / 3600);
    const m = Math.floor((total % 3600) / 60);
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
  };
  const theme = () => document.documentElement.dataset.theme || "dark";
  const isLight = () => theme() === "light";
  const axisColor = () => (isLight() ? "#6b7280" : "#6b7488");
  const gridColor = () => (isLight() ? "rgba(17,24,39,0.08)" : "rgba(255,255,255,0.06)");

  const escapeText = (value) =>
    String(value == null ? "" : value).replace(
      /[&<>"']/g,
      (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char],
    );

  /** Display-only sanitizer for labels that come from the local database. */
  const clean = (value, limit = 160) => {
    const api = window.ocSanitize;
    const text = api ? api.sanitizeLine(value, limit) : String(value == null ? "" : value);
    return text || "";
  };

  /** Human model name; the dashboard script owns the richer version. */
  const prettyModel = (id) => {
    if (!id) return "Unknown model";
    if (typeof window.prettyModel === "function") return window.prettyModel(id);
    return String(id)
      .replace(/-free$/i, " Free")
      .replace(/-/g, " ")
      .replace(/\b\w/g, (char) => char.toUpperCase());
  };

  function node(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text != null) el.textContent = text;
    return el;
  }

  function providerColor(provider) {
    if (window.ocProviderColor) return window.ocProviderColor(provider);
    return KIND_COLORS[provider && provider.kind] || "#8b5cf6";
  }

  /* ---------------- Theme ---------------- */

  function setTheme(next) {
    state.theme = next === "light" ? "light" : "dark";
    document.documentElement.dataset.theme = state.theme;
    try {
      localStorage.setItem("oc-tracker-theme", state.theme);
    } catch {
      /* private mode */
    }
    const label = $("v2ThemeLabel");
    if (label) label.textContent = state.theme === "dark" ? "Light mode" : "Dark mode";
    const reload = window.ocLoad || window.load;
    if (reload && state.data) reload(false);
  }

  function initTheme() {
    let saved = null;
    try {
      saved = localStorage.getItem("oc-tracker-theme");
    } catch {
      /* ignore */
    }
    // The tracker's identity is dark by default; light is an explicit choice.
    const preferred = saved || "dark";
    document.documentElement.dataset.theme = preferred === "light" ? "light" : "dark";
    state.theme = preferred === "light" ? "light" : "dark";
    const label = $("v2ThemeLabel");
    if (label) label.textContent = state.theme === "dark" ? "Light mode" : "Dark mode";
  }

  /* ---------------- Views ---------------- */

  function availableViews() {
    const views = new Set(["overview", "live", "free", "history", "insights", "console"]);
    if (state.data && state.data.go && state.data.go.detected) views.add("go");
    if (state.data && state.data.all && state.data.all.detected) {
      const all = state.data.all;
      if ((all.providerCount || 0) > 1 || (all.kinds || []).some((kind) => kind !== "free")) {
        views.add("providers");
      }
    }
    return views;
  }

  function setView(view, { updateHash = true } = {}) {
    if (!VIEWS.includes(view)) view = "overview";
    if (state.data && !availableViews().has(view)) view = "overview";
    state.view = view;

    document.querySelectorAll(".v2-main [data-view]").forEach((el) => {
      el.classList.toggle("v2-view-off", el.dataset.view !== view);
    });

    for (const button of document.querySelectorAll(".v2-nav [data-view]")) {
      const active = button.dataset.view === view;
      button.classList.toggle("active", active);
      button.setAttribute("aria-current", active ? "page" : "false");
    }
    const crumb = $("v2Crumb");
    if (crumb) crumb.textContent = VIEW_LABELS[view] || "Overview";
    document.title = `${VIEW_LABELS[view] || "Overview"} · OpenCode Usage`;
    document.body.classList.remove("v2-nav-open");
    const menu = $("v2MenuBtn");
    if (menu) menu.setAttribute("aria-expanded", "false");

    if (updateHash) {
      const hash = `#/${view}`;
      if (location.hash !== hash) history.replaceState(null, "", hash);
    }
    if (view === "overview" && state.data) renderOverview(state.data);
    if (view === "live" && state.data) renderLive(state.data);
    if (view === "insights" && state.data) renderInsights(state.data);
  }

  function initView() {
    const forButtons = () => {
      document.querySelectorAll(".v2-nav [data-view]").forEach((button) => {
        button.addEventListener("click", () => setView(button.dataset.view));
      });
    };
    forButtons();

    document.addEventListener("click", (event) => {
      const jump = event.target.closest("[data-view-jump]");
      if (!jump) return;
      setView(jump.dataset.viewJump);
      if (jump.dataset.scroll) {
        const target = $(jump.dataset.scroll);
        if (target) {
          setTimeout(() => target.scrollIntoView({ behavior: "smooth", block: "start" }), 60);
        }
      }
    });

    const fromHash = () => {
      const match = location.hash.match(/^#\/([a-z]+)$/);
      return match && VIEWS.includes(match[1]) ? match[1] : "overview";
    };
    window.addEventListener("hashchange", () => setView(fromHash(), { updateHash: false }));
    setView(fromHash(), { updateHash: false });
  }

  function initMobileNav() {
    const menu = $("v2MenuBtn");
    const backdrop = $("v2Backdrop");
    const close = () => {
      document.body.classList.remove("v2-nav-open");
      if (menu) menu.setAttribute("aria-expanded", "false");
    };
    if (menu) {
      menu.addEventListener("click", () => {
        const open = !document.body.classList.contains("v2-nav-open");
        document.body.classList.toggle("v2-nav-open", open);
        menu.setAttribute("aria-expanded", String(open));
      });
    }
    if (backdrop) backdrop.addEventListener("click", close);
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") close();
    });
  }

  /* ---------------- Command palette ---------------- */

  function buildCommands() {
    const commands = VIEWS.filter((view) => availableViews().has(view)).map((view) => ({
      label: `Go to ${VIEW_LABELS[view]}`,
      hint: view,
      run: () => setView(view),
    }));
    commands.push(
      {
        label: "Refresh usage data",
        hint: "reload",
        run: () => {
          const reload = window.ocLoad || window.load;
          if (reload) reload(true);
        },
      },
      {
        label: "Sync Console now",
        hint: "console",
        run: () => {
          setView("console");
          const button = $("consoleSyncBtn");
          if (button) button.click();
        },
      },
      {
        label: `Switch to ${state.theme === "dark" ? "light" : "dark"} mode`,
        hint: "theme",
        run: () => setTheme(state.theme === "dark" ? "light" : "dark"),
      },
      {
        label: "Open notifications",
        hint: "alerts",
        run: () => {
          setView("live");
          openLiveAlerts();
        },
      },
      {
        label: state.live.hideSessions ? "Show session names in Live" : "Hide session names in Live",
        hint: "privacy",
        run: () => {
          state.live.hideSessions = !state.live.hideSessions;
          writeLocal("oc-live-hide-sessions", state.live.hideSessions ? "1" : "0");
          const toggle = $("liveHideSessions");
          if (toggle) toggle.checked = state.live.hideSessions;
          if (state.data) {
            renderLiveTicker(state.data);
            renderLiveSessions(state.data);
          }
        },
      },
      {
        label: state.insights.hideNames
          ? "Show session names in Insights"
          : "Hide session names in Insights",
        hint: "privacy",
        run: () => {
          state.insights.hideNames = !state.insights.hideNames;
          writeLocal("oc-insights-hide-names", state.insights.hideNames ? "1" : "0");
          const toggle = $("insightsHideNames");
          if (toggle) toggle.checked = state.insights.hideNames;
          if (state.data) renderInsights(state.data);
        },
      },
      {
        label: "Reset peak schedule to defaults",
        hint: "peak",
        run: () => resetPeakConfig(),
      },
      { label: "Download free CSV", hint: "csv", run: () => (location.href = "/api/export.csv") },
      { label: "Download Go CSV", hint: "csv", run: () => (location.href = "/api/export-go.csv") },
      { label: "Download all-provider CSV", hint: "csv", run: () => (location.href = "/api/export-all.csv") },
    );
    return commands;
  }

  function renderCommandList() {
    const input = $("v2CommandInput");
    const list = $("v2CommandList");
    if (!input || !list) return;
    const query = input.value.trim().toLowerCase();
    state.commands = buildCommands().filter(
      (command) => !query || command.label.toLowerCase().includes(query) || command.hint.includes(query),
    );
    state.commandIndex = Math.min(state.commandIndex, Math.max(0, state.commands.length - 1));
    list.textContent = "";
    if (!state.commands.length) {
      list.append(node("div", "v2-command-empty", "No matching action."));
      return;
    }
    state.commands.forEach((command, index) => {
      const button = node("button", index === state.commandIndex ? "active" : "");
      button.type = "button";
      button.append(node("span", null, command.label), node("kbd", null, command.hint));
      button.addEventListener("click", () => runCommand(index));
      list.append(button);
    });
  }

  function runCommand(index) {
    const command = state.commands[index];
    if (!command) return;
    const dialog = $("v2Command");
    if (dialog && dialog.open) dialog.close();
    command.run();
  }

  function openCommand() {
    const dialog = $("v2Command");
    if (!dialog) return;
    const input = $("v2CommandInput");
    if (dialog.open) {
      if (input) input.focus();
      return;
    }
    state.commandIndex = 0;
    if (input) input.value = "";
    renderCommandList();
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    if (input) input.focus();
  }

  function initCommand() {
    const dialog = $("v2Command");
    const input = $("v2CommandInput");
    const opener = $("v2CmdBtn");
    if (opener) opener.addEventListener("click", openCommand);
    if (input) {
      input.addEventListener("input", () => {
        state.commandIndex = 0;
        renderCommandList();
      });
      input.addEventListener("keydown", (event) => {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          state.commandIndex = Math.min(state.commands.length - 1, state.commandIndex + 1);
          renderCommandList();
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          state.commandIndex = Math.max(0, state.commandIndex - 1);
          renderCommandList();
        } else if (event.key === "Enter") {
          event.preventDefault();
          runCommand(state.commandIndex);
        }
      });
    }
    if (dialog) {
      dialog.addEventListener("click", (event) => {
        if (event.target === dialog) dialog.close();
      });
    }
    document.addEventListener("keydown", (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        openCommand();
      }
    });
  }

  /* ---------------- Live stream ---------------- */

  const liveStream = {
    source: null,
    retryTimer: null,
    state: "connecting",
  };

  function setStreamState(next) {
    liveStream.state = next;
    window.ocSseConnected = next === "live";
    window.ocSseState = next;
    const label = $("liveState");
    const dot = $("liveDot");
    const sub = $("liveStateSub");
    const note = $("liveStreamNote");
    const text =
      next === "live"
        ? "Live"
        : next === "reconnecting"
          ? "Reconnecting"
          : next === "paused"
            ? "Paused"
            : next === "fallback"
              ? "Polling fallback"
              : "Connecting";
    if (label) {
      label.dataset.state = next;
      label.textContent = text;
    }
    if (dot) dot.dataset.state = next;
    if (sub) {
      sub.textContent =
        next === "live"
          ? "streaming snapshots from the local server"
          : next === "reconnecting"
            ? "stream dropped · retrying in 5s"
            : next === "paused"
              ? "tab hidden · stream resumes when visible"
              : next === "fallback"
                ? "EventSource unavailable · polling /api/usage"
                : "waiting for the first live event";
    }
    if (note) {
      note.textContent = next === "live" ? "SSE /api/events" : next === "fallback" ? "polling fallback" : "SSE retrying";
    }
    document.dispatchEvent(new CustomEvent("oc-live-state", { detail: next }));
  }

  function applySnapshot(data) {
    window.ocSseLastEventAt = Date.now();
    if (window.ocRender) window.ocRender(data);
    else if (typeof window.render === "function") window.render(data);
  }

  function scheduleReconnect() {
    clearTimeout(liveStream.retryTimer);
    liveStream.retryTimer = setTimeout(() => {
      if (document.hidden) {
        setStreamState("paused");
        return;
      }
      connectLiveStream();
    }, 5000);
  }

  function connectLiveStream() {
    clearTimeout(liveStream.retryTimer);
    if (typeof window.EventSource !== "function") {
      setStreamState("fallback");
      return;
    }
    if (liveStream.source) {
      liveStream.source.close();
      liveStream.source = null;
    }
    setStreamState("connecting");
    let source;
    try {
      source = new EventSource("/api/events");
    } catch {
      setStreamState("fallback");
      return;
    }
    liveStream.source = source;
    source.addEventListener("open", () => {
      if (liveStream.source !== source) return;
      window.ocSseLastEventAt = Date.now();
      setStreamState("live");
    });
    source.addEventListener("usage", (event) => {
      if (liveStream.source !== source) return;
      setStreamState("live");
      try {
        applySnapshot(JSON.parse(event.data));
      } catch (error) {
        console.warn("Live snapshot parse failed", error);
      }
    });
    source.addEventListener("error", () => {
      if (liveStream.source !== source) return;
      source.close();
      liveStream.source = null;
      setStreamState("reconnecting");
      scheduleReconnect();
    });
  }

  function checkLiveStream() {
    if (!window.ocSseConnected) return;
    const last = Number(window.ocSseLastEventAt) || 0;
    const refreshMs = Math.max(
      2000,
      (state.data && state.data.meta && state.data.meta.refreshMs) || 5000,
    );
    const now = Date.now();
    const drop =
      window.ocLiveRules && typeof window.ocLiveRules.shouldDropLiveStream === "function"
        ? window.ocLiveRules.shouldDropLiveStream(last, now, refreshMs)
        : last > 0 && now - last > Math.max(15_000, refreshMs * 3);
    if (!drop) return;
    // An open EventSource can still go silent. Drop it and let polling carry
    // the page until the reconnect timer succeeds.
    if (liveStream.source) {
      liveStream.source.close();
      liveStream.source = null;
    }
    setStreamState("fallback");
    scheduleReconnect();
    const reload = window.ocLoad || window.load;
    if (reload) reload(false);
  }

  function initLiveStream() {
    window.ocSseConnected = false;
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && !liveStream.source) connectLiveStream();
    });
    setInterval(checkLiveStream, 2000);
    // Countdowns and the PEAK badge tick even when no new snapshot arrives.
    setInterval(() => {
      if (state.data) {
        renderPeakPill(state.data);
        renderLivePeak(state.data);
      }
    }, 15_000);
    // Give the initial /api/usage fetch a moment to paint; the stream then
    // takes over and polling stops while it is healthy.
    setTimeout(connectLiveStream, 800);
  }

  /* ---------------- Overview ---------------- */

  function planChips(all) {
    const wrap = $("ovPlans");
    if (!wrap) return;
    wrap.textContent = "";
    const seen = new Set();
    for (const provider of all.providers || []) {
      const key = `${provider.kind}:${provider.provider}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const chip = node("span", "v2-chip");
      const dot = node("span", "dot");
      dot.style.background = providerColor(provider);
      chip.append(dot, provider.kind === "external" ? provider.providerName : provider.plan);
      wrap.append(chip);
    }
    if (!wrap.childElementCount) {
      const chip = node("span", "v2-chip", "Waiting for usage…");
      wrap.append(chip);
    }
  }

  function sparkline(values, colorA = "#8b5cf6", colorB = "#22d3ee") {
    const wrap = node("div", "v2-spark");
    const max = Math.max(...values, 1);
    for (const value of values) {
      const bar = node("i");
      bar.style.height = `${Math.max(3, Math.round((value / max) * 26))}px`;
      bar.style.background = `linear-gradient(180deg, ${colorA}, ${colorB})`;
      wrap.append(bar);
    }
    return wrap;
  }

  function kpiCard(label, value, sub, values, colors) {
    const card = node("div", "v2-kpi");
    card.append(node("div", "k", label), node("div", "v", value), node("div", "s", sub));
    if (values && values.length) card.append(sparkline(values, colors && colors[0], colors && colors[1]));
    return card;
  }

  function renderKpis(data) {
    const wrap = $("ovKpis");
    if (!wrap) return;
    const all = data.all || {};
    const go = data.go || {};
    const win = data.window || {};
    const days = (all.days || []).slice(-14);
    const requests = days.map((day) => day.requests);
    const tokens = days.map((day) => (day.tokens ? day.tokens.total : 0));
    const costs = days.map((day) => day.costUsd || 0);
    wrap.textContent = "";
    wrap.append(
      kpiCard(
        "Today · requests",
        fmtInt(all.today ? all.today.requests : 0),
        `${all.providerCount || 0} providers · ${all.today ? all.today.sessions : 0} sessions`,
        requests,
      ),
      kpiCard(
        "Today · tokens",
        fmtCompact(all.today && all.today.tokens ? all.today.tokens.total : 0),
        all.today && all.today.tokens
          ? `${fmtCompact(all.today.tokens.input)} in · ${fmtCompact(all.today.tokens.output)} out`
          : "no tokens yet",
        tokens,
        ["#22d3ee", "#34d399"],
      ),
      kpiCard(
        "Today · local cost",
        fmtUsd(all.today ? all.today.costUsd : 0),
        "reported by OpenCode · Go is covered",
        costs,
        ["#fbbf24", "#fb7185"],
      ),
      kpiCard(
        "Free window",
        fmtInt(win.usedRequests || 0),
        win.headroomRequests != null
          ? win.headroomRequests > 0
            ? `${fmtInt(win.headroomRequests)} to last boundary`
            : "at or past the last boundary"
          : "no refusal boundary yet",
        requests,
        ["#8b5cf6", "#6d3ef0"],
      ),
    );

    if (go.detected && go.meters && go.meters.month) {
      const month = go.meters.month;
      wrap.append(
        kpiCard(
          "Go month meter",
          `${fmtUsd(month.usedUsd)} / ${fmtUsd(month.limitUsd)}`,
          `${fmtPct(month.percent)} used · resets in ${fmtDuration(
            Date.parse(month.resetsAt) - Date.now(),
          )}`,
        ),
      );
    }
  }

  function stackedChart(days, providers) {
    const width = 760;
    const height = 240;
    const padL = 38;
    const padR = 8;
    const padT = 12;
    const padB = 24;
    const innerW = width - padL - padR;
    const innerH = height - padT - padB;
    const totals = days.map((day) => day.requests || 0);
    const max = Math.max(...totals, 1);
    const gap = days.length > 20 ? 3 : 6;
    const bw = Math.max(3, (innerW - gap * Math.max(0, days.length - 1)) / Math.max(1, days.length));

    const order = [];
    const seen = new Set();
    for (const provider of providers || []) {
      if (seen.has(provider.key)) continue;
      seen.add(provider.key);
      order.push(provider);
    }
    for (const day of days) {
      for (const provider of day.providers || []) {
        if (seen.has(provider.key)) continue;
        seen.add(provider.key);
        order.push(provider);
      }
    }

    let svg = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Requests by provider per UTC day">`;
    for (let i = 0; i <= 4; i += 1) {
      const y = padT + (innerH * i) / 4;
      const value = (max * (4 - i)) / 4;
      svg += `<line x1="${padL}" y1="${y}" x2="${width - padR}" y2="${y}" stroke="${gridColor()}" />`;
      svg += `<text x="${padL - 7}" y="${y + 3}" fill="${axisColor()}" font-size="9.5" text-anchor="end">${fmtCompact(
        value,
      )}</text>`;
    }

    days.forEach((day, index) => {
      const x = padL + index * (bw + gap);
      let yCursor = padT + innerH;
      const byProvider = new Map((day.providers || []).map((provider) => [provider.key, provider]));
      for (const provider of order) {
        const entry = byProvider.get(provider.key);
        const value = entry ? entry.requests : 0;
        if (value <= 0) continue;
        const h = (value / max) * innerH;
        yCursor -= h;
        svg += `<rect x="${x.toFixed(1)}" y="${yCursor.toFixed(1)}" width="${bw.toFixed(
          1,
        )}" height="${h.toFixed(1)}" rx="2" fill="${providerColor(provider)}"><title>${
          day.day
        } · ${escapeText(provider.providerName)}: ${fmtInt(value)}</title></rect>`;
      }
      const date = new Date(`${day.day}T00:00:00Z`);
      if (index % Math.max(1, Math.ceil(days.length / 7)) === 0 || index === days.length - 1) {
        svg += `<text x="${(x + bw / 2).toFixed(1)}" y="${height - 7}" fill="${axisColor()}" font-size="9" text-anchor="middle">${date.toLocaleDateString(
          [],
          { month: "short", day: "numeric", timeZone: "UTC" },
        )}</text>`;
      }
    });
    svg += "</svg>";
    return svg;
  }

  function renderStack(data) {
    const wrap = $("ovStack");
    if (!wrap) return;
    const all = data.all || {};
    const days = (all.days || []).slice(-state.range);
    const providers = all.providers || [];
    wrap.innerHTML = stackedChart(days, providers);
    const legend = $("ovStackLegend");
    if (legend) {
      legend.textContent = "";
      const active = new Set(
        days.flatMap((day) =>
          (day.providers || []).filter((provider) => provider.requests > 0).map((provider) => provider.key),
        ),
      );
      const ordered = providers.filter((provider) => active.has(provider.key));
      for (const provider of ordered) {
        const item = node("span");
        const dot = node("i");
        dot.style.background = providerColor(provider);
        item.append(dot, provider.providerName);
        legend.append(item);
      }
    }
  }

  function renderDonut(data) {
    const all = data.all || {};
    const donut = $("ovDonut");
    const legend = $("ovDonutLegend");
    const total = $("ovDonutTotal");
    if (!donut || !legend) return;
    const providers = (all.providers || []).filter((provider) => provider.sharePct > 0);
    if (total) total.textContent = fmtCompact(all.last30Days ? all.last30Days.requests : 0);
    if (!providers.length) {
      donut.style.background = `conic-gradient(${
        isLight() ? "rgba(17,24,39,0.08)" : "rgba(255,255,255,0.07)"
      } 0 100%)`;
      legend.textContent = "";
      return;
    }
    let at = 0;
    const parts = [];
    providers.forEach((provider, index) => {
      const start = Math.min(100, at);
      at = Math.min(100, at + provider.sharePct);
      if (at <= start) return;
      parts.push(`${providerColor(provider)} ${start.toFixed(2)}% ${at.toFixed(2)}%`);
    });
    donut.style.background = `conic-gradient(${parts.join(", ")})`;
    legend.textContent = "";
    providers.forEach((provider, index) => {
      const item = node("span");
      const dot = node("i");
      dot.style.background = providerColor(provider);
      item.append(dot, `${provider.providerName} · ${fmtPct(provider.sharePct)}`);
      legend.append(item);
    });
  }

  function renderAlerts(data) {
    const wrap = $("ovAlerts");
    if (!wrap) return;
    wrap.textContent = "";
    const add = (tone, title, text) => {
      const el = node("div", `v2-alert ${tone || ""}`);
      el.append(node("span", "ico"), (() => {
        const body = node("div");
        body.append(node("strong", null, title), node("div", null, text));
        return body;
      })());
      wrap.append(el);
    };

    const go = data.go || {};
    const meta = data.meta || {};
    const server = data.server || {};
    if (meta.status === "limited" || meta.status === "limit-banner") {
      const reset = data.meta.resetAt
        ? `Resets ${new Date(data.meta.resetAt).toLocaleString([], {
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            timeZone: "UTC",
          })} UTC`
        : "Reset unknown";
      if (meta.status === "limit-banner") {
        add("warn", "Free tier recovered", `Free requests succeeded after the refusal. ${reset}.`);
      } else {
        add("bad", "Free tier is refused", `${reset}. Other plans are unaffected.`);
      }
    }
    if (go.detected && go.meters && go.meters.month) {
      const pct = go.meters.month.percent || 0;
      if (pct >= 90) {
        add(
          pct >= 100 ? "bad" : "warn",
          pct >= 100 ? "Go month limit reached" : "Go month near limit",
          `${fmtUsd(go.meters.month.usedUsd)} of ${fmtUsd(go.meters.month.limitUsd)} used.`,
        );
      }
    }
    if (go.stale) add("warn", "Go meters are saved", "Console sync is unavailable; the last snapshot is shown.");
    if (go.error) add("warn", "Go sync error", go.error);
    if (server.error) add("warn", "Console sync error", server.error);
    if (server.configured && !server.lastSyncAt) {
      add("warn", "Console never synced", "Press Sync Console to fetch the server-side view.");
    }
    const spike = data.insights && data.insights.spike;
    if (spike && spike.active) {
      add(
        "warn",
        "Usage spike detected",
        `${fmtInt(spike.today.requests)} requests today vs ${fmtInt(
          spike.previous7dAverage.requests,
        )} average${spike.requestRatio ? ` · ${spike.requestRatio.toFixed(1)}×` : ""}.`,
      );
    }
    if (!wrap.childElementCount) {
      add("", "All clear", "No refusals, no stale syncs, and no plan is near a limit.");
    }
  }

  function renderTopProviders(data) {
    const wrap = $("ovProviders");
    if (!wrap) return;
    wrap.textContent = "";
    const providers = (data.all || {}).providers || [];
    if (!providers.length) {
      wrap.append(node("div", "empty", "No provider usage yet."));
      return;
    }
    const max = Math.max(...providers.map((p) => p.sharePct || 0), 1);
    providers.slice(0, 6).forEach((provider, index) => {
      const row = node("div", "v2-provider-row");
      const name = node("div", "name");
      const dot = node("span", "dot");
      dot.style.background = providerColor(provider);
      name.append(dot, node("span", null, provider.providerName));
      const bar = node("div", "bar");
      const fill = node("i");
      fill.style.width = `${Math.max(2, ((provider.sharePct || 0) / max) * 100)}%`;
      fill.style.background = providerColor(provider);
      bar.append(fill);
      row.append(
        name,
        bar,
        node(
          "span",
          "num",
          `${fmtPct(provider.sharePct)} · ${fmtInt(provider.last30Days ? provider.last30Days.requests : 0)}`,
        ),
      );
      wrap.append(row);
    });
  }

  function renderOverview(data) {
    const all = data.all || {};
    const server = data.server || {};
    const sub = $("ovSub");
    if (sub) {
      const consoleState = !server.configured
        ? "local only"
        : server.error
          ? "Console error"
          : server.lastSyncAt
            ? "Console connected"
            : "Console awaiting sync";
      sub.textContent = `${all.providerCount || 0} providers · ${
        (all.plans || []).join(" + ") || "waiting for data"
      } · ${consoleState}`;
    }
    planChips(all);
    const todayReq = $("ovTodayReq");
    if (todayReq) todayReq.textContent = fmtInt(all.today ? all.today.requests : 0);
    const delta = $("ovTodayDelta");
    if (delta && all.days && all.days.length >= 2) {
      const today = new Date().toISOString().slice(0, 10);
      const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
      const todayDay = all.days.find((day) => day.day === today);
      const yesterdayDay = all.days.find((day) => day.day === yesterday);
      const now = todayDay ? todayDay.requests : 0;
      const before = yesterdayDay ? yesterdayDay.requests : 0;
      if (before > 0) {
        const change = ((now - before) / before) * 100;
        delta.textContent = `${change >= 0 ? "+" : ""}${change.toFixed(0)}% vs yesterday · ${fmtInt(
          before,
        )} yesterday`;
      } else {
        delta.textContent = `${fmtInt(now)} today · ${fmtCompact(all.today ? all.today.tokens.total : 0)} tokens`;
      }
    }
    renderKpis(data);
    renderStack(data);
    renderDonut(data);
    renderAlerts(data);
    renderTopProviders(data);
  }

  /* ---------------- Live control room ---------------- */

  function setText(id, text) {
    const el = $(id);
    if (el) el.textContent = text;
  }

  function liveMinuteLabel(iso) {
    const date = new Date(iso);
    return `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")}`;
  }

  function liveShortDay(day) {
    const date = new Date(`${day}T00:00:00Z`);
    const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][date.getUTCDay()];
    return `${weekday} ${date.getUTCDate()}`;
  }

  function livePulseSvg(live) {
    const minutes = Array.isArray(live.minutes) ? live.minutes : [];
    if (!minutes.length) return "";
    const width = 760;
    const height = 196;
    const padL = 36;
    const padR = 10;
    const padT = 14;
    const padB = 24;
    const innerW = width - padL - padR;
    const innerH = height - padT - padB;
    const maxReq = Math.max(1, ...minutes.map((minute) => minute.requests || 0));
    const maxTok = Math.max(1, ...minutes.map((minute) => minute.tokens || 0));
    const gap = 2;
    const barW = Math.max(2, (innerW - gap * (minutes.length - 1)) / minutes.length);
    let svg = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Requests and tokens per minute for the last 60 minutes" aria-describedby="livePulseNote">`;
    for (let i = 0; i <= 3; i += 1) {
      const y = padT + (innerH * i) / 3;
      svg += `<line x1="${padL}" y1="${y}" x2="${width - padR}" y2="${y}" stroke="${gridColor()}" />`;
      svg += `<text x="${padL - 7}" y="${y + 3}" fill="${axisColor()}" font-size="9" text-anchor="end">${Math.round(
        (maxReq * (3 - i)) / 3,
      )}</text>`;
    }
    minutes.forEach((minute, index) => {
      const x = padL + index * (barW + gap);
      const value = minute.requests || 0;
      const barH = value > 0 ? Math.max(2, (value / maxReq) * innerH) : 0;
      if (barH > 0) {
        svg += `<rect x="${x.toFixed(1)}" y="${(padT + innerH - barH).toFixed(1)}" width="${barW.toFixed(
          1,
        )}" height="${barH.toFixed(1)}" rx="1.5" fill="url(#liveBar)"><title>${liveMinuteLabel(
          minute.at,
        )} UTC · ${fmtInt(value)} requests · ${fmtCompact(minute.tokens)} tokens · ${fmtUsd(
          minute.costUsd,
        )}</title></rect>`;
      }
      if (minute.refusals > 0) {
        svg += `<circle cx="${(x + barW / 2).toFixed(1)}" cy="${padT + 1}" r="3.2" fill="#fb7185"><title>${liveMinuteLabel(
          minute.at,
        )} UTC · ${fmtInt(minute.refusals)} free refusal${minute.refusals === 1 ? "" : "s"}</title></circle>`;
      }
    });
    if (maxTok > 0) {
      const points = minutes
        .map((minute, index) => {
          const x = padL + index * (barW + gap) + barW / 2;
          const y = padT + innerH - ((minute.tokens || 0) / maxTok) * (innerH - 8);
          return `${x.toFixed(1)},${y.toFixed(1)}`;
        })
        .join(" ");
      svg += `<polyline points="${points}" fill="none" stroke="#22d3ee" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" opacity="0.9" />`;
    }
    for (const index of [0, 15, 30, 45, 59]) {
      if (!minutes[index]) continue;
      const x = padL + index * (barW + gap) + barW / 2;
      svg += `<text x="${x.toFixed(1)}" y="${height - 7}" fill="${axisColor()}" font-size="9" text-anchor="middle">${liveMinuteLabel(
        minutes[index].at,
      )}</text>`;
    }
    svg += `<defs><linearGradient id="liveBar" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#a78bfa" /><stop offset="1" stop-color="#6d3ef0" /></linearGradient></defs></svg>`;
    return svg;
  }

  function renderLivePulse(live) {
    const wrap = $("livePulseChart");
    if (!wrap) return;
    const minutes = Array.isArray(live.minutes) ? live.minutes : [];
    if (!minutes.length) {
      wrap.textContent = "";
      wrap.append(node("div", "v2-live-empty", "Waiting for the first minute of activity."));
      return;
    }
    wrap.innerHTML = livePulseSvg(live);
    const totalRequests = minutes.reduce((sum, minute) => sum + (minute.requests || 0), 0);
    const totalTokens = minutes.reduce((sum, minute) => sum + (minute.tokens || 0), 0);
    const totalRefusals = minutes.reduce((sum, minute) => sum + (minute.refusals || 0), 0);
    const note = $("livePulseNote");
    if (note) {
      note.textContent = totalRequests
        ? `Last 60m · ${fmtInt(totalRequests)} requests · ${fmtCompact(totalTokens)} tokens${
            totalRefusals ? ` · ${fmtInt(totalRefusals)} refusal${totalRefusals === 1 ? "" : "s"}` : ""
          }. The cyan line is tokens on its own scale.`
        : "No requests in the last 60 minutes.";
    }
  }

  function renderLiveHeatmap(live) {
    const wrap = $("liveHeatmap");
    if (!wrap) return;
    const days = Array.isArray(live.heatmap) ? live.heatmap : [];
    wrap.textContent = "";
    if (!days.length) {
      wrap.append(node("div", "v2-live-empty", "No heatmap data yet."));
      setText("liveHeatmapTotal", "–");
      return;
    }
    let max = 0;
    let total = 0;
    let totalTokens = 0;
    const hourTotals = Array.from({ length: 24 }, () => 0);
    const dayTotals = [];
    for (const day of days) {
      let dayTotal = 0;
      (day.hours || []).forEach((hour, index) => {
        const value = hour.requests || 0;
        max = Math.max(max, value);
        total += value;
        dayTotal += value;
        totalTokens += hour.tokens || 0;
        if (index < 24) hourTotals[index] += value;
      });
      dayTotals.push({ day: day.day, requests: dayTotal });
    }
    setText("liveHeatmapTotal", `${fmtInt(total)} req · 7d`);
    if (!max) {
      wrap.append(node("div", "v2-live-empty", "No requests in the last 7 days."));
      return;
    }
    const table = node("table");
    table.append(
      node("caption", "visually-hidden", "Requests by UTC hour for the last seven days."),
    );
    const colgroup = node("colgroup");
    colgroup.append(node("col", "heat-day-col"));
    const hourCols = node("col");
    hourCols.span = 24;
    colgroup.append(hourCols);
    table.append(colgroup);
    const thead = node("thead");
    const headRow = node("tr");
    const corner = node("th");
    corner.scope = "col";
    corner.append(node("span", "visually-hidden", "Day"));
    headRow.append(corner);
    for (let hour = 0; hour < 24; hour += 1) {
      const hh = String(hour).padStart(2, "0");
      const th = node("th", null, hh);
      th.scope = "col";
      th.title = `${hh}:00 UTC`;
      headRow.append(th);
    }
    thead.append(headRow);
    const tbody = node("tbody");
    for (const day of days) {
      const row = node("tr");
      const dayLabel = node("th", null, liveShortDay(day.day));
      dayLabel.scope = "row";
      row.append(dayLabel);
      for (let hour = 0; hour < 24; hour += 1) {
        const cell = (day.hours && day.hours[hour]) || { requests: 0, tokens: 0, costUsd: 0 };
        const value = cell.requests || 0;
        const intensity = max > 0 ? value / max : 0;
        const td = node("td");
        if (value > 0) {
          td.style.background = `rgba(139, 92, 246, ${(0.14 + intensity * 0.74).toFixed(3)})`;
          if (intensity > 0.55) td.dataset.level = "1";
        }
        const hh = String(hour).padStart(2, "0");
        const label = `${day.day} ${hh}:00 UTC · ${fmtInt(value)} requests · ${fmtCompact(
          cell.tokens,
        )} tokens · ${fmtUsd(cell.costUsd)}`;
        td.title = label;
        td.append(node("span", "visually-hidden", label));
        row.append(td);
      }
      tbody.append(row);
    }
    table.append(thead, tbody);
    wrap.append(table);
    const stats = $("liveHeatmapStats");
    if (stats) {
      stats.textContent = "";
      const busiestDay = dayTotals.reduce(
        (best, day) => (day.requests > best.requests ? day : best),
        dayTotals[0] || { day: days[0].day, requests: 0 },
      );
      let peakHour = 0;
      for (let hour = 1; hour < 24; hour += 1) {
        if (hourTotals[hour] > hourTotals[peakHour]) peakHour = hour;
      }
      const addStat = (label, value) => {
        const item = node("div", "v2-heatmap-stat");
        item.append(node("span", null, label), node("strong", null, value));
        stats.append(item);
      };
      addStat("Busiest day", `${liveShortDay(busiestDay.day)} · ${fmtInt(busiestDay.requests)}`);
      addStat(
        "Peak hour",
        `${String(peakHour).padStart(2, "0")}:00 UTC · ${fmtInt(hourTotals[peakHour])}`,
      );
      addStat("7d tokens", fmtCompact(totalTokens));
    }
  }

  function renderLiveSessions(data) {
    const wrap = $("liveTopSessions");
    if (!wrap) return;
    const live = data.live || {};
    const sessions = Array.isArray(live.topSessions7d) ? live.topSessions7d : [];
    const hide = state.live.hideSessions;
    wrap.textContent = "";
    if (!sessions.length) {
      wrap.append(node("div", "v2-live-empty", "No sessions in the last 7 days."));
      return;
    }
    const table = node("table");
    table.append(
      node(
        "caption",
        "visually-hidden",
        "Top sessions by reported cost in the last seven days. Session titles follow the local privacy toggle.",
      ),
    );
    const thead = node("thead");
    const headRow = node("tr");
    for (const [label, className] of [
      ["Session", ""],
      ["Req", "num"],
      ["Tokens", "num"],
      ["Cost", "num"],
    ]) {
      const th = node("th", className, label);
      th.scope = "col";
      headRow.append(th);
    }
    thead.append(headRow);
    const tbody = node("tbody");
    sessions.slice(0, 7).forEach((session, index) => {
      const row = node("tr");
      const name = node("td");
      const title = hide ? `Session ${index + 1}` : clean(session.title || "Untitled session");
      name.append(node("span", "title", title));
      if (session.modelLabel || session.model) {
        name.append(node("span", "model", clean(session.modelLabel || session.model, 80)));
      }
      if (!hide && session.title) name.title = clean(session.title);
      row.append(
        name,
        node("td", "num", fmtInt(session.requests)),
        node("td", "num", fmtCompact(session.tokens)),
        node("td", "num", fmtUsd(session.costUsd)),
      );
      tbody.append(row);
    });
    table.append(thead, tbody);
    wrap.append(table);
  }

  function renderLiveTicker(data) {
    const wrap = $("liveTicker");
    if (!wrap) return;
    const live = data.live || {};
    const rows = Array.isArray(live.recentRequests) ? [...live.recentRequests].reverse() : [];
    const hide = state.live.hideSessions;
    wrap.textContent = "";
    if (!rows.length) {
      wrap.append(node("div", "v2-live-empty", "No requests recorded in the last 24 hours."));
      setText("liveTickerSub", "Metadata only · prompts and tool content never appear here.");
      return;
    }
    const cutoff = state.live.lastSeenT;
    const table = node("table", "v2-ticker-table");
    table.append(
      node(
        "caption",
        "visually-hidden",
        `Most recent ${rows.length} requests. Prompts and tool content are not shown.`,
      ),
    );
    const thead = node("thead");
    const headRow = node("tr");
    const columns = [
      ["Time", ""],
      ["Plan", ""],
      ["Model", "col-model"],
      ["Tokens", "num"],
      ["Cost", "num"],
      ["Session", "col-session"],
    ];
    for (const [label, className] of columns) {
      const th = node("th", className, label);
      th.scope = "col";
      if (label === "Time") th.title = "UTC";
      headRow.append(th);
    }
    thead.append(headRow);
    const tbody = node("tbody");
    for (const row of rows) {
      const tr = node("tr");
      if (cutoff != null && row.t > cutoff) tr.classList.add("new");
      const time = node(
        "td",
        "t",
        new Date(row.t).toLocaleTimeString([], { hour12: false, timeZone: "UTC" }),
      );
      const planCell = node("td");
      const plan = node("div", "plan");
      const dot = node("span", "dot");
      dot.style.background = providerColor({ kind: row.kind, provider: row.provider });
      plan.append(
        dot,
        node(
          "span",
          null,
          clean(row.kind === "external" ? row.providerName : row.plan || row.providerName, 60),
        ),
      );
      planCell.append(plan);
      const model = node(
        "td",
        "model col-model",
        clean(row.modelLabel || row.model || "Unknown model", 100),
      );
      const tokens = node("td", "num", fmtCompact(row.tokens));
      const cost = node("td", "num", fmtUsd(row.costUsd));
      const sessionText = row.sessionId
        ? hide
          ? "Hidden"
          : clean(row.sessionTitle || "Untitled session")
        : "Unattributed";
      const session = node("td", "sess col-session", sessionText);
      if (!hide && row.sessionTitle) session.title = clean(row.sessionTitle);
      tr.append(time, planCell, model, tokens, cost, session);
      tbody.append(tr);
    }
    table.append(thead, tbody);
    wrap.append(table);
    state.live.lastSeenT = rows[0].t;
    setText(
      "liveTickerSub",
      hide
        ? `Metadata only · ${fmtInt(rows.length)} recent requests · times UTC · session names hidden.`
        : `Metadata only · ${fmtInt(rows.length)} recent requests · times UTC · session names visible locally.`,
    );
  }

  function renderLiveWaiting() {
    for (const id of [
      "liveReqMin",
      "liveTokMin",
      "liveCostHour",
      "liveActive",
      "liveFiveMinReq",
      "liveFiveMinTok",
      "liveRefusals1h",
      "liveLastModel",
      "liveHeatmapTotal",
    ]) {
      setText(id, "–");
    }
    setText("liveReqMinSub", "live snapshot unavailable");
    setText("liveTokMinSub", "waiting for data");
    setText("liveCostHourSub", "waiting for data");
    setText("liveActiveSub", "waiting for data");
    setText("livePulseNote", "Waiting for the live snapshot…");
    setText("liveTickerSub", "Waiting for the live snapshot…");
    setText("liveAge", "–");
    setText("liveEventAge", "–");
    setText("liveSyncAge", "–");
    state.live.lastPayloadAt = 0;
    state.live.syncAt = 0;
    state.live.syncConfigured = null;
    const stats = $("liveHeatmapStats");
    if (stats) stats.textContent = "";
    const waiting = (id, text) => {
      const wrap = $(id);
      if (!wrap) return;
      wrap.textContent = "";
      wrap.append(node("div", "v2-live-empty", text));
    };
    waiting("livePulseChart", "Waiting for the live snapshot…");
    waiting("liveHeatmap", "Waiting for the live snapshot…");
    waiting("liveTopSessions", "Waiting for the live snapshot…");
    waiting("liveTicker", "Waiting for the live snapshot…");
    const peakMeta = $("livePeakMeta");
    if (peakMeta) peakMeta.hidden = true;
    const peakBanner = $("livePeakBanner");
    if (peakBanner) peakBanner.hidden = true;
    const peakPill = $("peakPill");
    if (peakPill) peakPill.hidden = true;
  }

  function clockLabel(ms, timeZone) {
    return new Intl.DateTimeFormat([], {
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZone,
    }).format(new Date(ms));
  }

  function renderLivePeak(data) {
    const api = window.ocLiveRules;
    const meta = $("livePeakMeta");
    const chip = $("livePeakChip");
    const banner = $("livePeakBanner");
    if (!api || typeof api.peakStatus !== "function") {
      if (meta) meta.hidden = true;
      if (banner) banner.hidden = true;
      return;
    }
    const now = Date.now();
    const config = peakConfigOf();
    const resolved = api.normalizePeakConfig ? api.normalizePeakConfig(config) : null;
    const status = api.peakStatus(data && data.live, now, resolved);
    const catalog = (data && data.models) || [];
    const modelList = resolved ? resolved.models : null;
    const active = catalog[0] && catalog[0].id ? api.peakModel(catalog[0].id, modelList) : null;
    const usesPeakModel = Boolean(active);
    const relevant = status.models.length > 0 || usesPeakModel;
    if (meta) meta.hidden = !relevant;
    if (chip && relevant) {
      chip.dataset.state = status.peakNow ? "peak" : "off";
      const scheduleNote = resolved && resolved.custom ? "custom peak schedule" : "DeepSeek Go peak window";
      if (status.peakNow && status.window) {
        chip.textContent = `Peak until ${clockLabel(status.window.end, "UTC")} UTC`;
        chip.title = `The ${scheduleNote} ends at ${clockLabel(
          status.window.end,
          "UTC",
        )} UTC (${clockLabel(status.window.end)} local).`;
      } else {
        chip.textContent = "off-peak";
        chip.title = status.nextWindow
          ? `The next ${scheduleNote} starts at ${clockLabel(
              status.nextWindow.start,
              "UTC",
            )} UTC (${clockLabel(status.nextWindow.start)} local).`
          : `No ${scheduleNote} is scheduled.`;
      }
    }
    if (!banner) return;
    const notice = state.live.rules?.peak?.enabled && api.peakNotice(status, now);
    banner.hidden = !notice;
    if (!notice) return;
    for (const [id, value] of [
      ["peakBadge", status.soon ? "SOON" : "PEAK"],
      ["livePeakTitle", notice.title],
      ["livePeakText", notice.body],
    ]) {
      const node = $(id);
      if (node && node.textContent !== value) node.replaceChildren(value);
    }
  }

  function renderLive(data) {
    const live = data && data.live;
    const section = $("liveSection");
    if (!section) return;
    if (!live) {
      renderLiveWaiting();
      return;
    }
    const generatedAt = Date.parse(live.generatedAt);
    state.live.lastPayloadAt = Number.isFinite(generatedAt) ? generatedAt : Date.now();
    state.live.syncAt = live.sync && live.sync.lastSyncAt ? Date.parse(live.sync.lastSyncAt) : 0;
    state.live.syncConfigured = Boolean(live.sync && live.sync.configured);
    const rates = live.rates || {};
    const one = rates.last1m || { requests: 0, tokens: 0, costUsd: 0 };
    const five = rates.last5m || { requests: 0, tokens: 0, costUsd: 0 };
    const fifteen = rates.last15m || { requests: 0, tokens: 0, costUsd: 0 };
    const hour = rates.last1h || { requests: 0, tokens: 0, costUsd: 0 };

    setText("liveReqMin", fmtInt(one.requests));
    setText("liveReqMinSub", `5m ${fmtInt(five.requests)} · 15m ${fmtInt(fifteen.requests)} requests`);
    setText("liveTokMin", fmtCompact(one.tokens));
    setText("liveTokMinSub", `5m ${fmtCompact(five.tokens)} · 1h ${fmtCompact(hour.tokens)} tokens`);
    setText("liveCostHour", fmtUsd(hour.costUsd));
    setText("liveCostHourSub", `15m ${fmtUsd(fifteen.costUsd)} · reported cost, Go covered`);
    setText("liveActive", fmtInt(live.activeSessions || 0));
    const syncState =
      live.sync && live.sync.configured === false
        ? "Console not configured"
        : live.sync &&
            (live.sync.error || (live.sync.goEnabled !== false && live.sync.goError))
          ? "sync needs attention"
          : "sync healthy";
    setText("liveActiveSub", `${fmtInt(fifteen.requests)} requests in the last 15m · ${syncState}`);
    setText("liveFiveMinReq", fmtInt(five.requests));
    setText("liveFiveMinTok", fmtCompact(five.tokens));
    setText("liveRefusals1h", fmtInt(hour.refusals || 0));
    const last = (live.recentRequests || [])[live.recentRequests.length - 1];
    setText("liveLastModel", last ? last.modelLabel || last.model || "–" : "–");
    const inputs = live.alertInputs || {};
    setText(
      "ruleFreeLimitNote",
      `Inferred ${fmtInt(Number(inputs.freeInferredLimit) || 512)} · critical at 95%`,
    );
    const navCount = $("v2LiveCount");
    if (navCount) navCount.textContent = fmtCompact(one.requests);

    renderLivePeak(data);
    renderPeakPill(data);
    // The Live widgets are rebuilt from the snapshot; skip that DOM work while
    // another view is on screen. setView("live") renders them on entry.
    if (section.classList.contains("v2-view-off")) {
      renderLiveAge();
      return;
    }

    renderLivePulse(live);
    renderLiveHeatmap(live);
    renderLiveSessions(data);
    renderLiveTicker(data);
    renderLiveAge();
  }

  function renderLiveAge() {
    const age = $("liveAge");
    if (age) {
      if (!state.live.lastPayloadAt) {
        age.textContent = "–";
      } else {
        const seconds = Math.max(0, Math.round((Date.now() - state.live.lastPayloadAt) / 1000));
        age.textContent = seconds < 2 ? "just now" : `${seconds}s ago`;
        age.style.color = seconds > 20 ? "var(--v2-amber)" : "";
      }
    }
    const event = $("liveEventAge");
    if (event) {
      if (!window.ocSseConnected) {
        event.textContent = "polling";
      } else if (window.ocSseLastEventAt) {
        const seconds = Math.max(0, Math.round((Date.now() - window.ocSseLastEventAt) / 1000));
        event.textContent = seconds < 2 ? "just now" : `${seconds}s ago`;
        event.style.color = seconds > 20 ? "var(--v2-amber)" : "";
      } else {
        event.textContent = "–";
      }
    }
    const sync = $("liveSyncAge");
    if (!sync) return;
    if (state.live.syncConfigured === false) {
      sync.textContent = "not configured";
    } else if (state.live.syncAt) {
      sync.textContent = `${fmtDuration(Date.now() - state.live.syncAt)} ago`;
    } else {
      sync.textContent = "never";
    }
  }

  function initLivePrivacy() {
    const saved = readLocal("oc-live-hide-sessions", "1");
    state.live.hideSessions = saved !== "0";
    const toggle = $("liveHideSessions");
    if (toggle) {
      toggle.checked = state.live.hideSessions;
      toggle.addEventListener("change", () => {
        state.live.hideSessions = toggle.checked;
        writeLocal("oc-live-hide-sessions", toggle.checked ? "1" : "0");
        if (state.data) {
          renderLiveTicker(state.data);
          renderLiveSessions(state.data);
        }
      });
    }
    setInterval(renderLiveAge, 1000);
  }

  /* ---------------- Live alerts ---------------- */

  const ALERT_MAX = 50;
  const LIVE_RULE_INPUTS = {
    free: { toggle: "ruleFree", warn: "ruleFreeWarn" },
    go5h: { toggle: "ruleGo5h", warn: "ruleGo5hWarn" },
    goWeek: { toggle: "ruleGoWeek", warn: "ruleGoWeekWarn" },
    goMonth: { toggle: "ruleGoMonth", warn: "ruleGoMonthWarn" },
    sync: { toggle: "ruleSync" },
    spike: { toggle: "ruleSpike", warn: "ruleSpikeWarn", min: "ruleSpikeMin" },
    peak: { toggle: "rulePeak" },
  };

  /* ---------------- Peak schedule ---------------- */

  const PEAK_CONFIG_KEY = "oc-peak-prefs";
  const DEFAULT_PEAK_WINDOWS = "01:00-04:00\n06:00-10:00";
  const DEFAULT_PEAK_MODELS = [
    "deepseek-v4-flash-vision-exp",
    "deepseek-v4-flash",
    "deepseek-v4.1-flash",
    "deepseek-v4.1-flash-fast",
    "deepseek-v4.1-flash-ultra-fast",
    "deepseek-v4.1-flash-free",
    "deepseek-v4-pro",
  ].join("\n");

  function parseTimeToHour(text) {
    const match = /^(\d{1,2}):(\d{2})$/.exec(String(text || "").trim());
    if (!match) return null;
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    if (hours > 23 || minutes > 59) return null;
    if (minutes !== 0) return null;
    return hours;
  }

  /** Parses the schedule editor into a normalized peak config, or an error. */
  function parsePeakWindows(text) {
    const windows = [];
    for (const raw of String(text || "").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const parts = line.split(/\s*(?:-|–|—|to)\s*/i);
      if (parts.length !== 2) return { error: `Window "${line}" is not HH:MM-HH:MM.` };
      const startHour = parseTimeToHour(parts[0]);
      const endHour = parseTimeToHour(parts[1]);
      if (startHour == null || endHour == null) {
        return { error: `Window "${line}" needs whole hours, HH:00-HH:00 UTC.` };
      }
      if (startHour === endHour) return { error: `Window "${line}" starts and ends at the same hour.` };
      windows.push({ startHour, endHour });
    }
    return { windows };
  }

  function parsePeakModels(text) {
    const models = [];
    for (const raw of String(text || "").split(/\r?\n/)) {
      const id = raw.trim().toLowerCase().replace(/\s+/g, "-");
      if (id) models.push({ id, label: clean(id, 80) });
    }
    return models;
  }

  function loadPeakPrefs() {
    try {
      const stored = JSON.parse(readLocal(PEAK_CONFIG_KEY, "null"));
      if (stored && typeof stored === "object") {
        state.insights.peak = {
          showCountdown: stored.showCountdown === true,
          alwaysShow: stored.alwaysShow === true,
        };
      }
    } catch {
      /* corrupt storage keeps defaults */
    }
  }

  function savePeakPrefs() {
    writeLocal(PEAK_CONFIG_KEY, JSON.stringify(state.insights.peak));
  }

  function peakConfigOf() {
    return state.live.rules?.peak?.config || null;
  }

  function peakApi() {
    return window.ocLiveRules || null;
  }

  function renderPeakConfigForm() {
    const api = peakApi();
    const config = state.live.rules?.peak?.config || null;
    const resolved = api && api.normalizePeakConfig ? api.normalizePeakConfig(config) : null;
    const windowEl = $("peakWindowsInput");
    const modelEl = $("peakModelsInput");
    if (windowEl && resolved && document.activeElement !== windowEl) {
      windowEl.value = resolved.windows
        .map((window) => `${String(window.startHour).padStart(2, "0")}:00-${String(window.endHour).padStart(2, "0")}:00`)
        .join("\n");
    }
    if (modelEl && resolved && document.activeElement !== modelEl) {
      modelEl.value = resolved.models.map((model) => model.id).join("\n");
    }
    const weekdays = $("peakWeekdaysOnly");
    if (weekdays && resolved) weekdays.checked = resolved.weekdaysOnly;
    const countdown = $("peakShowCountdown");
    if (countdown) countdown.checked = state.insights.peak.showCountdown;
    const always = $("peakAlwaysShow");
    if (always) always.checked = state.insights.peak.alwaysShow;
    const pill = $("peakConfigState");
    if (pill) pill.textContent = resolved && resolved.custom ? "Custom schedule" : "Defaults";
  }

  function setPeakConfigNote(text) {
    const note = $("peakConfigNote");
    if (note) note.textContent = text || "";
  }

  function applyPeakConfigFromForm() {
    const rules = state.live.rules;
    if (!rules || !rules.peak) return;
    const parsed = parsePeakWindows($("peakWindowsInput") ? $("peakWindowsInput").value : "");
    if (parsed.error) {
      setPeakConfigNote(parsed.error);
      renderPeakConfigForm();
      return;
    }
    const models = parsePeakModels($("peakModelsInput") ? $("peakModelsInput").value : "");
    if (!parsed.windows.length || !models.length) {
      setPeakConfigNote("Add at least one window and one model, or reset to defaults.");
      renderPeakConfigForm();
      return;
    }
    rules.peak.config = {
      windows: parsed.windows,
      models,
      weekdaysOnly: $("peakWeekdaysOnly") ? $("peakWeekdaysOnly").checked : true,
    };
    saveLiveRules();
    const countdown = $("peakShowCountdown");
    const always = $("peakAlwaysShow");
    state.insights.peak = {
      showCountdown: countdown ? countdown.checked : false,
      alwaysShow: always ? always.checked : false,
    };
    savePeakPrefs();
    setPeakConfigNote("Schedule saved for this browser.");
    renderPeakConfigForm();
    if (state.data) {
      renderLivePeak(state.data);
      renderLiveRules();
      renderPeakPill(state.data);
      evaluateLiveAlerts(state.data);
    }
  }

  function resetPeakConfig() {
    const rules = state.live.rules;
    if (!rules) return;
    if (rules.peak) {
      delete rules.peak.config;
      saveLiveRules();
    }
    state.insights.peak = { showCountdown: false, alwaysShow: false };
    savePeakPrefs();
    setPeakConfigNote("Reset to the built-in DeepSeek schedule.");
    renderPeakConfigForm();
    if (state.data) {
      renderLivePeak(state.data);
      renderPeakPill(state.data);
      evaluateLiveAlerts(state.data);
    }
  }

  function initPeakConfig() {
    loadPeakPrefs();
    const apply = $("peakApplyBtn");
    if (apply) apply.addEventListener("click", applyPeakConfigFromForm);
    const reset = $("peakResetBtn");
    if (reset) reset.addEventListener("click", resetPeakConfig);
    for (const id of ["peakShowCountdown", "peakAlwaysShow"]) {
      const input = $(id);
      if (!input) continue;
      input.addEventListener("change", () => {
        state.insights.peak = {
          showCountdown: Boolean($("peakShowCountdown") && $("peakShowCountdown").checked),
          alwaysShow: Boolean($("peakAlwaysShow") && $("peakAlwaysShow").checked),
        };
        savePeakPrefs();
        if (state.data) renderPeakPill(state.data);
      });
    }
    renderPeakConfigForm();
  }

  /**
   * Topbar badge: [PEAK] while the most recent model in use is inside one of
   * its configured windows, [OFF-PEAK] otherwise. Hidden when the peak rule
   * is off or no tracked model is in use (unless "always show" is on).
   */
  function activeModelRow(data) {
    const catalog = (data && data.models) || [];
    const first = catalog[0];
    if (!first || !first.id) return null;
    const last = (Array.isArray(data?.live?.recentRequests) && data.live.recentRequests.slice(-1)[0]) || null;
    return {
      t: Date.now(),
      model: first.id,
      kind: last && last.kind ? last.kind : first.kind || "free",
      plan: first.plan || "",
    };
  }

  /**
   * Topbar badge for the model in use: [PEAK] while it is inside one of its
   * configured windows, [OFF-PEAK] otherwise. Hidden when the peak rule is
   * off or the model is untracked (unless "always show" is on).
   */
  function renderPeakPill(data) {
    const pill = $("peakPill");
    if (!pill) return;
    const api = peakApi();
    const enabled = state.live.rules?.peak?.enabled !== false;
    if (!api || !data || data.error || !enabled) {
      pill.hidden = true;
      return;
    }
    const resolved = api.normalizePeakConfig(peakConfigOf());
    const row = activeModelRow(data);
    const now = Date.now();
    const status = api.peakStatus({ recentRequests: row ? [row] : [] }, now, resolved);
    const tracked = status.models.length > 0;
    if (!tracked && !state.insights.peak.alwaysShow) {
      pill.hidden = true;
      return;
    }
    const peak = Boolean(status.peakNow);
    let label = peak ? "[PEAK]" : "[OFF-PEAK]";
    if (state.insights.peak.showCountdown) {
      const next = api.nextBadgeChange(now, resolved);
      const countdown = next ? api.formatCountdown(next, now) : undefined;
      if (countdown) label += ` ${countdown}`;
    }
    pill.hidden = false;
    pill.dataset.state = peak ? "peak" : "off";
    pill.textContent = label;
    const when = peak && status.window ? status.window.end : status.nextWindow ? status.nextWindow.start : null;
    if (when) {
      const clock = (value) => `${clockLabel(value)} local (${clockLabel(value, "UTC")} UTC)`;
      pill.title = peak ? `Peak pricing until ${clock(when)}` : `Off-peak until ${clock(when)}`;
    } else {
      pill.title = peak ? "Peak pricing" : "Off-peak";
    }
  }

  function loadLiveRules() {
    let saved = {};
    try {
      saved = JSON.parse(readLocal("oc-live-rules", "{}"));
    } catch {
      saved = {};
    }
    if (!saved || typeof saved !== "object") saved = {};
    const defaults = (window.ocLiveRules && window.ocLiveRules.RULE_DEFAULTS) || {};
    const rules = {};
    for (const [id, def] of Object.entries(defaults)) {
      const raw = saved[id] && typeof saved[id] === "object" ? saved[id] : {};
      rules[id] = { ...def };
      if (typeof raw.enabled === "boolean") rules[id].enabled = raw.enabled;
      if (def.warn != null && Number.isFinite(Number(raw.warn)) && Number(raw.warn) > 0) {
        const maxWarn = id === "spike" ? 20 : 95;
        rules[id].warn = Math.min(maxWarn, Math.max(id === "spike" ? 1.1 : 1, Number(raw.warn)));
      }
      if (def.minRequests != null) {
        rules[id].minRequests = Math.min(
          1000,
          Math.max(1, Number(raw.minRequests) || def.minRequests),
        );
      }
    }
    if (saved.peak && saved.peak.config && typeof saved.peak.config === "object") {
      const config = {};
      if (Array.isArray(saved.peak.config.windows)) config.windows = saved.peak.config.windows;
      if (Array.isArray(saved.peak.config.models)) config.models = saved.peak.config.models;
      if (typeof saved.peak.config.weekdaysOnly === "boolean") {
        config.weekdaysOnly = saved.peak.config.weekdaysOnly;
      }
      if (Object.keys(config).length) rules.peak.config = config;
    }
    return rules;
  }

  function loadLiveAlerts() {
    try {
      const raw = JSON.parse(readLocal("oc-live-alerts", "[]"));
      if (Array.isArray(raw)) {
        return raw
          .filter((alert) => alert && alert.id && alert.rule && Number.isFinite(Number(alert.at)))
          .slice(0, ALERT_MAX);
      }
    } catch {
      /* corrupt storage */
    }
    return [];
  }

  function saveLiveRules() {
    writeLocal("oc-live-rules", JSON.stringify(state.live.rules));
  }

  function saveLiveAlerts() {
    writeLocal("oc-live-alerts", JSON.stringify(state.live.alerts.slice(0, ALERT_MAX)));
  }

  function loadLiveCooldowns() {
    const stored = readLocal("oc-live-cooldowns", null);
    if (!stored) return null;
    try {
      const raw = JSON.parse(stored);
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const out = {};
        for (const [rule, entry] of Object.entries(raw)) {
          if (entry && Number.isFinite(Number(entry.at))) {
            out[rule] = {
              at: Number(entry.at),
              rank: Number.isFinite(Number(entry.rank)) ? Number(entry.rank) : 0,
            };
          }
        }
        return Object.keys(out).length ? out : null;
      }
    } catch {
      /* corrupt storage */
    }
    return null;
  }

  function saveLiveCooldowns() {
    writeLocal("oc-live-cooldowns", JSON.stringify(state.live.cooldowns || {}));
  }

  function liveUnreadCount() {
    return state.live.alerts.filter((alert) => Number(alert.at) > state.live.readAt).length;
  }

  function liveAlertAge(at) {
    const seconds = Math.max(0, Math.round((Date.now() - Number(at)) / 1000));
    if (seconds < 60) return `${seconds}s ago`;
    return `${fmtDuration(Date.now() - Number(at))} ago`;
  }

  function renderLiveAlerts() {
    const list = $("liveAlertsList");
    const badge = $("liveBellCount");
    const bell = $("liveBell");
    const sub = $("liveAlertSub");
    if (!list || !badge) return;
    const alerts = state.live.alerts;
    const unread = liveUnreadCount();
    badge.hidden = unread === 0;
    badge.textContent = unread > 9 ? "9+" : String(unread);
    if (bell) {
      bell.setAttribute(
        "aria-label",
        unread ? `Notifications, ${unread} unread` : "Notifications, no unread alerts",
      );
    }
    if (sub) sub.textContent = alerts.length ? `${alerts.length} total · ${unread} unread` : "No alerts yet";
    const panel = $("liveAlerts");
    const signature = `${alerts.length}|${state.live.readAt}|${alerts[0] ? alerts[0].id : ""}|${
      panel ? panel.hidden : "missing"
    }`;
    if (signature === state.live.alertSignature) return;
    state.live.alertSignature = signature;
    list.textContent = "";
    if (!alerts.length) {
      list.append(
        node("div", "v2-bell-empty", "No alerts yet. Quota, sync, and spike rules post here."),
      );
      return;
    }
    for (const alert of alerts.slice(0, 20)) {
      const item = node("div", `v2-bell-item ${alert.severity || "info"}`);
      if (Number(alert.at) > state.live.readAt) item.classList.add("unread");
      const dot = node("span", "dot");
      const body = node("div");
      body.append(node("strong", null, alert.title || "Alert"), node("p", null, alert.body || ""));
      const time = node("time", null, liveAlertAge(alert.at));
      body.append(time);
      const open = node("button", "btn", "Open");
      open.type = "button";
      open.dataset.viewJump = alert.view || "live";
      if (alert.scroll) open.dataset.scroll = alert.scroll;
      item.append(dot, body, open);
      list.append(item);
    }
  }

  function renderLiveRules() {
    const rules = state.live.rules;
    if (!rules) return;
    for (const [id, inputs] of Object.entries(LIVE_RULE_INPUTS)) {
      const rule = rules[id];
      if (!rule) continue;
      const toggle = $(inputs.toggle);
      const warn = inputs.warn ? $(inputs.warn) : null;
      const min = inputs.min ? $(inputs.min) : null;
      if (toggle) toggle.checked = rule.enabled;
      if (warn) {
        warn.value = String(rule.warn);
        warn.disabled = !rule.enabled;
      }
      if (min) {
        min.value = String(rule.minRequests);
        min.disabled = !rule.enabled;
      }
    }
    const pill = $("liveRuleState");
    if (pill) {
      const defaults = (window.ocLiveRules && window.ocLiveRules.RULE_DEFAULTS) || {};
      const total = Object.keys(defaults).length;
      const armed = Object.values(rules).filter((rule) => rule.enabled).length;
      pill.textContent = armed === 0 ? "Paused" : armed === total ? "Armed" : `Armed · ${armed}/${total}`;
    }
  }

  function announceLiveAlerts(fresh) {
    const announcer = $("liveAnnouncer");
    if (!announcer || !fresh.length) return;
    const first = fresh[0];
    announcer.textContent =
      fresh.length === 1
        ? `${first.title}. ${first.body}`
        : `${first.title}. ${fresh.length - 1} more notification${fresh.length === 2 ? "" : "s"}.`;
  }

  function sendBrowserNotifications(fresh) {
    if (!state.live.notify || !("Notification" in window)) return;
    if (Notification.permission !== "granted") return;
    for (const alert of fresh.slice(0, 3)) {
      try {
        new Notification(alert.title, {
          body: alert.body,
          tag: `oc-live-${alert.rule}`,
        });
      } catch {
        /* browser refused the notification */
      }
    }
  }

  function evaluateLiveAlerts(data) {
    const rules = state.live.rules;
    if (
      !rules ||
      !data ||
      !data.live ||
      !window.ocLiveRules ||
      typeof window.ocLiveRules.evaluateLiveRules !== "function"
    ) {
      return;
    }
    const result = window.ocLiveRules.evaluateLiveRules({
      data,
      rules,
      cooldowns: state.live.cooldowns,
      now: Date.now(),
      format: { int: fmtInt, usd: fmtUsd, pct: fmtPct, duration: fmtDuration },
    });
    if (result.changed) {
      state.live.cooldowns = result.cooldowns;
      saveLiveCooldowns();
    }
    if (result.alerts.length) {
      state.live.alerts = [...result.alerts, ...state.live.alerts].slice(0, ALERT_MAX);
      saveLiveAlerts();
      announceLiveAlerts(result.alerts);
      sendBrowserNotifications(result.alerts);
    }
    renderLiveAlerts();
  }

  function initLiveRules() {
    state.live.rules = loadLiveRules();
    const api = window.ocLiveRules;
    if (!api || !api.RULE_DEFAULTS || typeof api.evaluateLiveRules !== "function") {
      for (const inputs of Object.values(LIVE_RULE_INPUTS)) {
        const toggle = $(inputs.toggle);
        if (toggle) toggle.disabled = true;
        for (const key of ["warn", "min"]) {
          const input = inputs[key] ? $(inputs[key]) : null;
          if (input) input.disabled = true;
        }
      }
      const pill = $("liveRuleState");
      if (pill) pill.textContent = "Rules unavailable";
      return;
    }
    const persist = () => {
      saveLiveRules();
      renderLiveRules();
      if (state.data) {
        renderLivePeak(state.data);
        renderPeakPill(state.data);
        evaluateLiveAlerts(state.data);
      }
    };
    for (const [id, inputs] of Object.entries(LIVE_RULE_INPUTS)) {
      const toggle = $(inputs.toggle);
      const warn = inputs.warn ? $(inputs.warn) : null;
      const min = inputs.min ? $(inputs.min) : null;
      if (toggle) {
        toggle.addEventListener("change", () => {
          state.live.rules[id].enabled = toggle.checked;
          if (warn) warn.disabled = !toggle.checked;
          if (min) min.disabled = !toggle.checked;
          persist();
        });
      }
      if (min) {
        min.addEventListener("change", () => {
          const defaults = (window.ocLiveRules && window.ocLiveRules.RULE_DEFAULTS) || {};
          const def = defaults[id] || { minRequests: 20 };
          let value = Number(min.value);
          if (!Number.isFinite(value)) value = def.minRequests;
          value = Math.min(1000, Math.max(1, Math.round(value)));
          min.value = String(value);
          state.live.rules[id].minRequests = value;
          persist();
        });
      }
      if (warn) {
        warn.addEventListener("change", () => {
          const defaults = (window.ocLiveRules && window.ocLiveRules.RULE_DEFAULTS) || {};
          const def = defaults[id] || { warn: 1 };
          const min = id === "spike" ? 1.1 : 1;
          const max = id === "spike" ? 20 : 95;
          let value = Number(warn.value);
          if (!Number.isFinite(value)) value = def.warn;
          value = Math.min(max, Math.max(min, value));
          warn.value = String(value);
          state.live.rules[id].warn = value;
          persist();
        });
      }
    }
    renderLiveRules();
  }

  function updateNotifyButton() {
    const button = $("liveNotifyBtn");
    if (!button) return;
    if (!("Notification" in window)) {
      button.textContent = "Browser alerts unsupported";
      button.disabled = true;
      return;
    }
    const permission = Notification.permission;
    button.disabled = permission === "denied";
    if (permission === "denied") button.textContent = "Browser alerts blocked";
    else if (permission === "granted" && state.live.notify) button.textContent = "Browser alerts on";
    else button.textContent = "Enable browser alerts";
  }

  async function toggleBrowserAlerts() {
    if (!("Notification" in window)) return;
    const wasGranted = Notification.permission === "granted";
    if (!wasGranted) {
      let permission;
      try {
        permission = await Notification.requestPermission();
      } catch {
        updateNotifyButton();
        return;
      }
      if (permission !== "granted") {
        updateNotifyButton();
        return;
      }
    }
    if (Notification.permission !== "granted") {
      updateNotifyButton();
      return;
    }
    state.live.notify = wasGranted ? !state.live.notify : true;
    writeLocal("oc-live-notify", state.live.notify ? "1" : "0");
    updateNotifyButton();
    if (state.live.notify) {
      try {
        new Notification("Browser alerts enabled", {
          body: "Quota, sync, and spike alerts will appear here while this page is open.",
          tag: "oc-live-enabled",
        });
      } catch {
        /* ignore */
      }
    }
  }

  function markLiveAlertsRead() {
    state.live.readAt = Date.now();
    writeLocal("oc-live-read", String(state.live.readAt));
    renderLiveAlerts();
  }

  function closeLiveAlerts({ restoreFocus = true } = {}) {
    const panel = $("liveAlerts");
    const bell = $("liveBell");
    if (!panel || panel.hidden) return;
    panel.hidden = true;
    if (bell) {
      bell.setAttribute("aria-expanded", "false");
      if (restoreFocus) bell.focus({ preventScroll: true });
    }
    state.live.alertSignature = "";
    renderLiveAlerts();
  }

  function openLiveAlerts() {
    const panel = $("liveAlerts");
    const bell = $("liveBell");
    if (!panel) return;
    panel.hidden = false;
    if (bell) bell.setAttribute("aria-expanded", "true");
    markLiveAlertsRead();
    const close = $("liveAlertsClose");
    if (close) close.focus({ preventScroll: true });
  }

  function initLiveAlerts() {
    state.insights.hideNames = readLocal("oc-insights-hide-names", "1") !== "0";
    const hideNames = $("insightsHideNames");
    if (hideNames) {
      hideNames.checked = state.insights.hideNames;
      hideNames.addEventListener("change", () => {
        state.insights.hideNames = hideNames.checked;
        writeLocal("oc-insights-hide-names", hideNames.checked ? "1" : "0");
        if (state.data) renderInsights(state.data);
      });
    }
    initInsightsTabs();
    state.live.alerts = loadLiveAlerts();
    const storedCooldowns = loadLiveCooldowns();
    const resolve =
      window.ocLiveRules && typeof window.ocLiveRules.resolveCooldowns === "function"
        ? window.ocLiveRules.resolveCooldowns
        : null;
    state.live.cooldowns = resolve
      ? resolve(storedCooldowns, state.live.alerts)
      : storedCooldowns || {};
    if (!storedCooldowns && Object.keys(state.live.cooldowns).length) saveLiveCooldowns();
    state.live.readAt = Number(readLocal("oc-live-read", "0")) || 0;
    state.live.notify = readLocal("oc-live-notify", "0") === "1";
    initLiveRules();
    initPeakConfig();
    const bell = $("liveBell");
    const panel = $("liveAlerts");
    const close = $("liveAlertsClose");
    if (bell) {
      bell.addEventListener("click", () => {
        if (panel && panel.hidden) openLiveAlerts();
        else closeLiveAlerts();
      });
    }
    if (close) close.addEventListener("click", () => closeLiveAlerts());
    document.addEventListener("click", (event) => {
      if (!panel || panel.hidden) return;
      if (panel.contains(event.target) || (bell && bell.contains(event.target))) return;
      closeLiveAlerts({ restoreFocus: false });
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && panel && !panel.hidden) closeLiveAlerts();
    });
    if (panel) {
      panel.addEventListener("click", (event) => {
        if (event.target.closest("[data-view-jump]")) closeLiveAlerts({ restoreFocus: false });
      });
    }
    const markRead = $("liveMarkRead");
    if (markRead) markRead.addEventListener("click", markLiveAlertsRead);
    const clear = $("liveClearAlerts");
    if (clear) {
      clear.addEventListener("click", () => {
        state.live.alerts = [];
        saveLiveAlerts();
        state.live.alertSignature = "";
        renderLiveAlerts();
      });
    }
    const notify = $("liveNotifyBtn");
    if (notify) notify.addEventListener("click", toggleBrowserAlerts);
    updateNotifyButton();
    renderLiveAlerts();
  }

  /* ---------------- Insights ---------------- */

  function fmtMs(ms) {
    const value = Number(ms);
    if (!Number.isFinite(value) || value < 0) return "–";
    if (value < 1000) return `${Math.round(value)}ms`;
    if (value < 10_000) return `${(value / 1000).toFixed(2)}s`;
    if (value < 60_000) return `${(value / 1000).toFixed(1)}s`;
    const minutes = Math.floor(value / 60_000);
    const seconds = Math.round((value % 60_000) / 1000);
    if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
    return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
  }

  function fmtRate(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return "–";
    if (n >= 1000) return `${fmtCompact(n)}/s`;
    return `${n >= 100 ? Math.round(n) : n.toFixed(1)}/s`;
  }

  function fmtChars(value) {
    const n = Number(value) || 0;
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M chars`;
    if (n >= 10_000) return `${Math.round(n / 1000)}k chars`;
    if (n >= 1000) return `${(n / 1000).toFixed(1)}k chars`;
    return `${Math.round(n)} chars`;
  }

  function insightTableRows(tableId, emptyId, rows, empty) {
    const table = $(tableId);
    const emptyEl = $(emptyId);
    if (!table) return;
    const tbody = table.querySelector("tbody");
    if (!tbody) return;
    tbody.textContent = "";
    if (!rows.length) {
      if (emptyEl) emptyEl.classList.toggle("hidden", !empty);
      table.classList.toggle("hidden", !rows.length && Boolean(empty));
      return;
    }
    if (emptyEl) emptyEl.classList.add("hidden");
    table.classList.remove("hidden");
    for (const cells of rows) tbody.append(cells);
  }

  function cell(text, className) {
    return node("td", className, text);
  }

  function noteRow(label, value) {
    const row = node("div", "row");
    row.append(node("span", null, label), node("strong", null, value));
    return row;
  }

  function fillNotes(id, rows) {
    const wrap = $(id);
    if (!wrap) return;
    wrap.textContent = "";
    for (const [label, value] of rows) wrap.append(noteRow(label, value));
  }

  function renderInsightKpis(data) {
    const wrap = $("insightsKpis");
    if (!wrap) return;
    const study = data.study || {};
    const latency = study.latency || {};
    const overall = latency.overall || {};
    const cache = study.cache || {};
    const turns = study.turns || {};
    const prompts = study.prompts || {};
    wrap.textContent = "";
    wrap.append(
      kpiCard(
        "TTFT · median",
        overall.ttft ? fmtMs(overall.ttft.p50) : "–",
        overall.ttft
          ? `p90 ${fmtMs(overall.ttft.p90)} · ${fmtInt(overall.ttft.n)} timed steps`
          : "no timed steps yet",
      ),
      kpiCard(
        "Decode speed · median",
        overall.tps ? fmtRate(overall.tps.p50) : "–",
        overall.tps ? `p90 ${fmtRate(overall.tps.p90)} tokens/s` : "waiting for timestamps",
        null,
        ["#22d3ee", "#34d399"],
      ),
      kpiCard(
        "Prompt-cache reuse",
        `${fmtPct(cache.reusePct || 0)}`,
        cache.drops
          ? `${fmtCompact(cache.drops.tokens)} tokens lost · ${fmtInt(cache.drops.events)} drops`
          : "no steps yet",
        null,
        ["#34d399", "#22d3ee"],
      ),
      kpiCard(
        "Turns in window",
        fmtInt(turns.prompts || 0),
        prompts.count
          ? `median prompt ${fmtChars(prompts.p50Chars)} · ${fmtInt(turns.switches || 0)} model switches`
          : "no prompts yet",
        null,
        ["#fbbf24", "#fb7185"],
      ),
    );
  }

  function renderInsightTurns(data) {
    const study = data.study || {};
    const turns = Array.isArray(study.turnsRecent) ? study.turnsRecent : [];
    const hide = state.insights.hideNames;
    setText("insightsTurnsCount", `${fmtInt(turns.length)} recent`);
    const sub = $("insightsTurnsSub");
    if (sub) {
      sub.textContent =
        "One row per prompt and its reply: model, tokens, cache hit, first-token wait, speed, and cost. Prompt text is never read or shown.";
    }
    const rows = turns.map((turn, index) => {
      const tr = node("tr");
      const time = cell(new Date(turn.t).toLocaleTimeString([], { hour12: false }));
      time.title = new Date(turn.t).toISOString();
      const model = node("td", "model col-model");
      model.append(node("span", null, clean(turn.model ? prettyModel(turn.model) : "Unknown model")));
      const modelSub = [turn.provider, turn.variant ? `variant ${turn.variant}` : ""].filter(Boolean).join(" · ");
      if (modelSub) model.append(node("span", "sub", clean(modelSub, 80)));
      const agent = cell(clean(turn.agent || "unknown", 40));
      const steps = cell(fmtInt(turn.steps), "num");
      const prompt = cell(turn.promptChars == null ? "–" : fmtChars(turn.promptChars), "num");
      const tokens = cell(fmtCompact(turn.tokens), "num");
      tokens.title = `${fmtInt(turn.input)} in · ${fmtInt(turn.output)} out · ${fmtInt(turn.reasoning)} reasoning · ${fmtInt(turn.cacheRead)} cache read`;
      const cache = cell(`${Number(turn.cacheHitPct || 0).toFixed(1)}%`, "num");
      const ttft = cell(turn.ttftMs == null ? "–" : fmtMs(turn.ttftMs), "num");
      const tps = cell(fmtRate(turn.tps), "num");
      const rtps = cell(fmtRate(turn.rtps), "num");
      const gap = cell(turn.gapMs == null ? "–" : fmtDuration(turn.gapMs), "num");
      const cost = cell(fmtUsd(turn.costUsd), "num");
      tr.append(time, model, agent, steps, prompt, tokens, cache, ttft, tps, rtps, gap, cost);
      if (hide) tr.dataset.turn = String(index);
      return tr;
    });
    insightTableRows(
      "insightsTurnsTable",
      "insightsTurnsEmpty",
      rows,
      "No completed turns in this window yet. Timings appear once OpenCode records them.",
    );
  }

  function renderInsightLatency(study) {
    const latency = study.latency || {};
    const overall = latency.overall || {};
    const models = Array.isArray(latency.models) ? latency.models : [];
    const ttft = overall.ttft || null;
    const tps = overall.tps || null;
    const rtps = overall.rtps || null;
    setText("insightsTtft", ttft ? fmtMs(ttft.p50) : "–");
    fillNotes("insightsTtftNotes", ttft
      ? [
          ["p90", fmtMs(ttft.p90)],
          ["p99", fmtMs(ttft.p99)],
          ["mean", fmtMs(ttft.avg)],
          ["worst", fmtMs(ttft.max)],
          ["samples", fmtInt(ttft.n)],
        ]
      : [["samples", "0 · timing fields not recorded yet"]]);
    setText("insightsTps", tps ? fmtRate(tps.p50) : "–");
    fillNotes("insightsTpsNotes", tps
      ? [
          ["p90", fmtRate(tps.p90)],
          ["p99", fmtRate(tps.p99)],
          ["mean", fmtRate(tps.avg)],
          ["samples", fmtInt(tps.n)],
        ]
      : [["samples", "0"]]);
    setText("insightsRtps", rtps ? fmtRate(rtps.p50) : "–");
    fillNotes("insightsRtpsNotes", rtps
      ? [
          ["p90", fmtRate(rtps.p90)],
          ["p99", fmtRate(rtps.p99)],
          ["mean", fmtRate(rtps.avg)],
          ["samples", fmtInt(rtps.n)],
        ]
      : [["samples", "0"]]);
    setText("insightsLatencyPill", `${fmtInt(latency.minSamples || 3)}+ steps = stable`);
    setText(
      "insightsLatencySub",
      `Only steps whose host recorded timestamps contribute. Groups under ${fmtInt(
        latency.minSamples || 3,
      )} timed steps are flagged.`,
    );
    const rows = models.map((entry) => {
      const tr = node("tr");
      const name = node("td", "col-model", clean(prettyModel(entry.model)));
      if (entry.provider) name.title = clean(entry.provider, 60);
      const variant = cell(clean(entry.variant || "—", 30));
      const steps = cell(
        entry.enough ? fmtInt(entry.steps) : `${fmtInt(entry.steps)} · small sample`,
        "num",
      );
      const ttftCell = (q) => cell(entry.ttft ? fmtMs(entry.ttft[q]) : "–", "num");
      tr.append(
        name,
        variant,
        steps,
        ttftCell("p50"),
        ttftCell("p90"),
        ttftCell("p99"),
        cell(entry.tps ? fmtRate(entry.tps.p50) : "–", "num"),
        cell(entry.tps ? fmtRate(entry.tps.p90) : "–", "num"),
        cell(entry.rtps ? fmtRate(entry.rtps.p50) : "–", "num"),
      );
      return tr;
    });
    insightTableRows(
      "insightsLatencyTable",
      "insightsLatencyEmpty",
      rows,
      "No timed steps in this window. Timing fields are recorded by newer OpenCode versions.",
    );
  }

  function renderInsightCache(study) {
    const cache = study.cache || {};
    const drops = cache.drops || {};
    setText("insightsCacheReuse", `${fmtPct(cache.reusePct || 0)}`);
    fillNotes("insightsCacheReuseNotes", [
      ["cache reads", fmtCompact(cache.readTokens || 0)],
      ["prompt tokens", fmtCompact(cache.promptTokens || 0)],
      ["fresh input", fmtCompact(cache.inputTokens || 0)],
      ["cache writes", fmtCompact(cache.writeTokens || 0)],
      ["steps", fmtInt(cache.steps || 0)],
    ]);
    setText("insightsCacheDrops", fmtCompact(drops.tokens || 0));
    fillNotes("insightsCacheDropsNotes", [
      ["drop events", fmtInt(drops.events || 0)],
      ["share of cache tokens", fmtPct(drops.sharePct || 0)],
    ]);
    setText(
      "insightsCacheIdle",
      drops.avgIdleMin == null ? "–" : fmtDuration(drops.avgIdleMin * 60_000),
    );
    fillNotes("insightsCacheIdleNotes", [
      [
        "reading",
        drops.avgIdleMin == null
          ? "No drops to measure yet."
          : "Long idle gaps let the provider expire the cached prefix.",
      ],
    ]);
    const totalRead = Number(cache.readTokens) || 0;
    const totalDrop = Number(drops.tokens) || 0;
    const rows = (drops.byModel || []).map((entry) => {
      const tr = node("tr");
      const share = totalRead + totalDrop > 0 ? ((Number(entry.tokens) || 0) / (totalRead + totalDrop)) * 100 : 0;
      tr.append(
        cell(clean(prettyModel(entry.model)), "col-model"),
        cell(fmtInt(entry.events), "num"),
        cell(fmtCompact(entry.tokens), "num"),
        cell(fmtPct(share), "num"),
      );
      return tr;
    });
    insightTableRows(
      "insightsCacheTable",
      "insightsCacheEmpty",
      rows,
      "No cache drops detected in this window. That is good news.",
    );
  }

  function renderInsightContext(study) {
    const prompts = study.prompts || {};
    fillNotes("insightsPromptSizes", [
      ["prompts", `${fmtInt(prompts.count || 0)} · text never returned`],
      ["median", fmtChars(prompts.p50Chars || 0)],
      ["p90", fmtChars(prompts.p90Chars || 0)],
      ["largest", fmtChars(prompts.maxChars || 0)],
      ["total", fmtChars(prompts.totalChars || 0)],
      ["average", fmtChars(prompts.avgChars || 0)],
    ]);
    const turns = study.turns || {};
    fillNotes("insightsRhythm", [
      ["prompts", fmtInt(turns.prompts || 0)],
      ["gaps measured", fmtInt(turns.gaps || 0)],
      ["average gap", turns.avgGapMin == null ? "–" : fmtDuration(turns.avgGapMin * 60_000)],
      ["gaps over 1h", fmtInt(turns.longGaps || 0)],
      ["model switches", `${fmtInt(turns.switches || 0)} of ${fmtInt(turns.transitions || 0)} steps`],
      ["provider switches", fmtInt(turns.providerSwitches || 0)],
      ["switch rate", fmtPct(turns.switchRatePct || 0)],
    ]);
    const buckets = Array.isArray(turns.buckets) ? turns.buckets : [];
    const wrap = $("insightsGapBars");
    if (wrap) {
      wrap.textContent = "";
      const max = Math.max(1, ...buckets.map((bucket) => bucket.count || 0));
      for (const bucket of buckets) {
        const col = node("div", "v2-gap-col");
        const bar = node("div", "bar");
        const count = Number(bucket.count) || 0;
        bar.style.height = `${Math.round(6 + (count / max) * 128)}px`;
        bar.style.opacity = count > 0 ? "1" : "0.25";
        bar.title = `${bucket.label} · ${fmtInt(count)} gaps`;
        col.append(node("span", "count", fmtInt(count)), bar, node("span", "label", bucket.label));
        wrap.append(col);
      }
    }
    setText("insightsGapPill", `${fmtInt(turns.gaps || 0)} gaps`);
    const legend = $("insightsGapLegend");
    if (legend) {
      legend.textContent = turns.gaps
        ? `${fmtInt(turns.longGaps || 0)} gap${turns.longGaps === 1 ? "" : "s"} over an hour · average ${
            turns.avgGapMin == null ? "–" : fmtDuration(turns.avgGapMin * 60_000)
          }.`
        : "Not enough prompts in this window to measure gaps yet.";
    }
  }

  function renderInsightActivity(data) {
    const study = data.study || {};
    const hide = state.insights.hideNames;
    const groupRows = (list) =>
      list.map((entry) => {
        const tr = node("tr");
        tr.append(
          cell(clean(entry.key, 48)),
          cell(fmtInt(entry.steps), "num"),
          cell(fmtInt(entry.sessions), "num"),
          cell(fmtCompact(entry.tokens), "num"),
          cell(fmtUsd(entry.costUsd), "num"),
        );
        return tr;
      });
    const agents = Array.isArray(study.agents) ? study.agents : [];
    insightTableRows(
      "insightsAgentsTable",
      "insightsAgentsEmpty",
      groupRows(agents),
      "No agent metadata in this window.",
    );
    const projects = Array.isArray(study.projects) ? study.projects : [];
    insightTableRows(
      "insightsProjectsTable",
      "insightsProjectsEmpty",
      groupRows(projects),
      "No project metadata in this window.",
    );

    const sessions = study.sessions || {};
    const top = Array.isArray(sessions.top) ? sessions.top : [];
    setText(
      "insightsSessionsPill",
      `${fmtInt(sessions.total || 0)} sessions · ${fmtInt(sessions.childSessions || 0)} subagent`,
    );
    setText(
      "insightsSessionsSub",
      hide
        ? "Biggest sessions in this window. Session names are hidden by the privacy toggle above."
        : "Biggest sessions in this window, ordered by reported cost then tokens.",
    );
    const sessionRows = top.map((session, index) => {
      const tr = node("tr");
      const name = node("td");
      if (hide) {
        const badge = node("span", "v2-hidden-title", `Session ${index + 1}`);
        badge.title = "Enable “Show session names” to see titles.";
        name.append(badge);
      } else {
        name.append(node("span", null, clean(session.title || "Untitled session")));
      }
      name.append(node("span", "sub", clean(session.modelLabel || prettyModel(session.model))));
      tr.append(
        name,
        cell(clean(session.projectKey || "Unattributed", 40)),
        cell(fmtInt(session.steps), "num"),
        cell(fmtCompact(session.tokens), "num"),
        cell(`${Number(session.cacheHitPct || 0).toFixed(1)}%`, "num"),
        cell(fmtUsd(session.costUsd), "num"),
        cell(
          session.lastAt
            ? new Date(session.lastAt).toLocaleDateString([], { month: "short", day: "numeric" })
            : "–",
          "num",
        ),
      );
      return tr;
    });
    insightTableRows(
      "insightsSessionsTable",
      "insightsSessionsEmpty",
      sessionRows,
      "No sessions in this window.",
    );

    const git = study.git || {};
    setText(
      "insightsGitPill",
      git.shellCommands ? `${fmtInt(git.mutations || 0)} mutations · ${fmtInt(git.days || 0)}d` : "—",
    );
    setText(
      "insightsGitSub",
      `Mutations run through shell tools in the last ${fmtInt(git.days || 0)} days. Command text never leaves the database.`,
    );
    const stats = $("insightsGitStats");
    if (stats) {
      stats.textContent = "";
      const add = (label, value, tone) => {
        const el = node("div", `v2-git-stat${tone ? ` ${tone}` : ""}`);
        el.append(node("span", null, label), node("strong", null, value));
        stats.append(el);
      };
      add("Git commands", fmtInt(git.commands || 0));
      add("Mutations", fmtInt(git.mutations || 0));
      add("Protected-branch ops", fmtInt(git.protectedMutations || 0), git.protectedMutations ? "warn" : "");
      add("Shell commands", fmtInt(git.shellCommands || 0));
    }
    const ops = $("insightsGitOps");
    if (ops) {
      ops.textContent = "";
      for (const entry of git.byOp || []) {
        const chip = node("span", "chip");
        chip.append(node("b", null, entry.op), ` × ${fmtInt(entry.count)}`);
        ops.append(chip);
      }
    }
    const repos = Array.isArray(git.repos) ? git.repos : [];
    const repoRows = repos.map((repo) => {
      const tr = node("tr");
      const name = cell(clean(repo.name, 40));
      name.title = clean(repo.name, 120);
      const branch = node("td");
      if (repo.branch) {
        const badge = node("span", "chip", clean(repo.branch, 48));
        branch.append(badge);
      } else {
        branch.append(node("span", null, "—"));
      }
      const protectedCell = cell(
        fmtInt(repo.protectedMutations || 0),
        "num",
      );
      if (repo.protectedMutations > 0) protectedCell.style.color = "var(--v2-amber)";
      tr.append(
        name,
        branch,
        cell(fmtInt(repo.commands), "num"),
        cell(fmtInt(repo.mutations), "num"),
        protectedCell,
        cell(
          repo.lastAt
            ? new Date(repo.lastAt).toLocaleDateString([], { month: "short", day: "numeric" })
            : "–",
          "num",
        ),
      );
      return tr;
    });
    insightTableRows(
      "insightsGitReposTable",
      "insightsGitEmpty",
      repoRows,
      "No git mutations recorded in shell tools during this window.",
    );
    const recent = $("insightsGitRecent");
    if (recent) {
      recent.textContent = "";
      for (const entry of (git.recent || []).slice(0, 8)) {
        const li = node("li");
        const time = new Date(entry.t).toLocaleTimeString([], { hour12: false });
        li.append(
          node("span", null, time),
          node("code", null, `git ${entry.op}`),
          node("span", null, clean(entry.repo || "", 40)),
        );
        if (entry.protected) {
          li.append(
            node(
              "span",
              "flag",
              entry.via === "branch" && entry.branch
                ? `protected branch (${clean(entry.branch, 30)})`
                : "targets protected branch",
            ),
          );
        }
        recent.append(li);
      }
    }
  }

  function renderInsights(data) {
    const section = $("insightsSection");
    if (!section) return;
    const study = data && data.study;
    const sub = $("insightsSub");
    if (!study) {
      if (sub) sub.textContent = "Insights are unavailable until the local database can be read.";
      setText("insightsPill", "No data");
      return;
    }
    const nf = (value) => fmtInt(value);
    const sessionTotal = Number(study.sessions && study.sessions.total) || 0;
    if (sub) {
      sub.textContent = `${nf(study.steps)} steps · ${nf(sessionTotal)} sessions · last ${nf(
        study.windowDays,
      )} days · metadata only, prompt text is never read or returned.`;
    }
    setText(
      "insightsPill",
      `${fmtCompact(study.steps)} steps · ${fmtCompact(sessionTotal)} sessions`,
    );
    renderPeakPill(data);
    renderInsightKpis(data);
    renderInsightTurns(data);
    renderInsightLatency(study);
    renderInsightCache(study);
    renderInsightContext(study);
    renderInsightActivity(data);
    // Keep the active tab visible after a snapshot refresh.
    setInsightsTab(state.insights.tab);
  }

  function setInsightsTab(tab) {
    if (!INSIGHT_TABS.includes(tab)) tab = "turns";
    state.insights.tab = tab;
    for (const button of document.querySelectorAll("#insightsTabs [data-insights-tab]")) {
      const active = button.dataset.insightsTab === tab;
      button.classList.toggle("active", active);
      button.setAttribute("aria-selected", active ? "true" : "false");
      button.tabIndex = active ? 0 : -1;
    }
    for (const panel of document.querySelectorAll("[data-insights-panel]")) {
      panel.hidden = panel.dataset.insightsPanel !== tab;
    }
  }

  function initInsightsTabs() {
    const tabs = $("insightsTabs");
    if (!tabs) return;
    const buttons = [...tabs.querySelectorAll("[data-insights-tab]")];
    tabs.addEventListener("click", (event) => {
      const button = event.target.closest("[data-insights-tab]");
      if (!button) return;
      setInsightsTab(button.dataset.insightsTab);
    });
    tabs.addEventListener("keydown", (event) => {
      const current = buttons.findIndex((button) => button.dataset.insightsTab === state.insights.tab);
      if (current < 0) return;
      let next = current;
      if (event.key === "ArrowRight") next = (current + 1) % buttons.length;
      else if (event.key === "ArrowLeft") next = (current - 1 + buttons.length) % buttons.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = buttons.length - 1;
      else return;
      event.preventDefault();
      buttons[next].focus();
      setInsightsTab(buttons[next].dataset.insightsTab);
    });
    setInsightsTab(state.insights.tab);
  }

  /* ---------------- Nav state ---------------- */

  function renderNav(data) {
    const all = data.all || {};
    const go = data.go || {};
    const free = $("v2FreeCount");
    if (free) free.textContent = fmtCompact(data.window ? data.window.usedRequests : 0);
    const goPct = $("v2GoPct");
    if (goPct) {
      goPct.textContent = go.meters && go.meters.month ? fmtPct(go.meters.month.percent) : "–";
    }
    const providerCount = $("v2ProviderCount");
    if (providerCount) providerCount.textContent = fmtInt(all.providerCount || 0);
    const insightsCount = $("v2InsightsCount");
    if (insightsCount) {
      const study = data.study || {};
      insightsCount.textContent =
        study.sessions && study.sessions.total != null
          ? fmtCompact(study.sessions.total)
          : "–";
    }

    const goButton = document.querySelector('.v2-nav [data-view="go"]');
    if (goButton) goButton.hidden = !(go.detected === true);
    const providersButton = document.querySelector('.v2-nav [data-view="providers"]');
    if (providersButton) {
      providersButton.hidden =
        !(all.detected === true) ||
        ((all.providerCount || 0) <= 1 && !(all.kinds || []).some((kind) => kind !== "free"));
    }
    if (state.data && !availableViews().has(state.view)) setView("overview");
  }

  function v2Render(data) {
    state.data = data;
    renderNav(data);
    renderOverview(data);
    renderLive(data);
    // The Insights DOM is rebuilt from the snapshot, so only pay for it while
    // that view is on screen; setView("insights") renders it on entry.
    const insightsSection = $("insightsSection");
    if (insightsSection && !insightsSection.classList.contains("v2-view-off")) {
      renderInsights(data);
    }
    evaluateLiveAlerts(data);
    renderLiveAlerts();
  }

  /* ---------------- Wiring ---------------- */

  function initRange() {
    const toggle = $("ovRange");
    if (toggle) {
      toggle.addEventListener("click", (event) => {
        const button = event.target.closest("button[data-ov-days]");
        if (!button) return;
        state.range = Number(button.dataset.ovDays);
        for (const option of toggle.querySelectorAll("button")) {
          option.classList.toggle("active", option === button);
        }
        if (state.data) renderStack(state.data);
      });
    }
  }

  function initThemeButton() {
    const button = $("v2ThemeBtn");
    if (button) {
      button.addEventListener("click", () => setTheme(state.theme === "dark" ? "light" : "dark"));
    }
  }

  function initSyncButton() {
    const button = $("v2SyncBtn");
    if (button) {
      button.addEventListener("click", () => {
        setView("console");
        const native = $("consoleSyncBtn");
        if (native) native.click();
      });
    }
  }

  function init() {
    initTheme();
    initView();
    initMobileNav();
    initCommand();
    initRange();
    initThemeButton();
    initSyncButton();
    initLivePrivacy();
    initLiveAlerts();
    initInsightsTabs();
    initLiveStream();
  }

  window.v2Render = v2Render;
  window.v2SetView = setView;
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();

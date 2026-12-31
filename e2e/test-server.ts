const port = Number(process.env.PLAYWEFT_E2E_PORT ?? "28120");

const htmlPage = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Playweft Self-Hosted E2E</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 0; padding: 16px; }
    .drawer { padding: 0px; border: 1px solid #333; }
    .badge { color: rgb(255, 255, 255); background: #111; }
    [hidden] { display: none !important; }
  </style>
</head>
<body>
  <div data-shell>
    <header data-header><button id="nav-btn" type="button">Open drawer</button></header>
    <dialog id="drawer" aria-label="Navigation" hidden class="drawer">
      <div data-sidebar style="width: 200px;">
        <button id="spa-go" type="button">Go Models</button>
        <button id="close-drawer" type="button">Sign out</button>
      </div>
    </dialog>
    <main data-main>
      <h1>Overview</h1>
      <section aria-label="Metrics">
        <div><p>Cache Hit Rate</p><p id="hit-val">25.0%</p></div>
      </section>
      <figure aria-label="Chart">
        <svg class="recharts-surface" width="120" height="60">
          <g class="recharts-bar-rectangle"><path d="M0,0 h40 v30 h-40 z" /></g>
        </svg>
      </figure>
      <label for="q-input">To</label>
      <input id="q-input" value="2026-09-01" />
      <button id="dbl-btn" type="button">Double</button>
      <span id="dbl-out">0:0</span>
      <button id="fetch-btn" type="button">Fetch API</button>
      <span id="api-out" class="badge">idle</span>
      <ul id="items">
        <li>Alpha</li>
        <li>Beta</li>
        <li>Gamma</li>
      </ul>
    </main>
  </div>
  <script>
    const drawer = document.getElementById("drawer");
    document.getElementById("nav-btn").addEventListener("click", () => {
      drawer.removeAttribute("hidden");
      drawer.setAttribute("open", "");
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !drawer.hasAttribute("hidden")) {
        drawer.setAttribute("hidden", "");
        document.getElementById("nav-btn").focus();
      }
    });
    document.getElementById("spa-go").addEventListener("click", () => {
      history.pushState({}, "", "/models");
      drawer.setAttribute("hidden", "");
      document.querySelector("h1").textContent = "By Model";
    });
    window.addEventListener("popstate", () => {
      document.querySelector("h1").textContent = location.pathname === "/models" ? "By Model" : "Overview";
    });
    let clicks = 0;
    document.getElementById("dbl-btn").addEventListener("click", () => { clicks++; });
    document.getElementById("dbl-btn").addEventListener("dblclick", (e) => {
      document.getElementById("dbl-out").textContent = clicks + ":" + e.detail;
    });
    document.getElementById("fetch-btn").addEventListener("click", async () => {
      const r = await fetch("/api/data?from=test");
      const j = await r.json();
      document.getElementById("api-out").textContent = r.ok ? j.value : "err:" + r.status;
    });
  </script>
</body>
</html>`;

Bun.serve({
  hostname: "127.0.0.1",
  port,
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/old-route") {
      return new Response(null, { status: 308, headers: { location: "/overview" } });
    }
    if (url.pathname === "/api/data") {
      return Response.json({ value: "real-server" });
    }
    return new Response(htmlPage, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  },
});

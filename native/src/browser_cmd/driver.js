// Trusted browser-side adapter. Project code runs in the existing editor
// preview, isolated suite frames, test-chain Wasm or debugger workers.
async function run(command, args, entries) {
  const saved = args.persist && globalThis.__psidkAgent;
  const files = saved?.files ?? new Map(entries.map(([key, value]) => [
    key, Uint8Array.from(atob(value), c => c.charCodeAt(0)),
  ]));
  const signal = new AbortController().signal;
  if (command === "test") {
    const { testSession } = await import("./test-runner.mjs");
    const run = testSession();
    const options = { signal, log: () => {} };
    if (!args.suite && !args.check)
      return run(files, { ...options, discover: !!args.discover });
    const index = await run(files, { ...options, discover: true });
    const filter = [];
    for (const suite of index.suites) {
      if (args.suite && args.suite !== suite.name) continue;
      for (const check of suite.checks)
        if (!args.check || args.check === check.name)
          filter.push([suite.name, check.name]);
    }
    if (!filter.length) throw Error("No matching tests. Use --list for exact names.");
    if (args.check && !args.suite && filter.length !== 1)
      throw Error("Multiple suites have that case. Add --suite.");
    return run(files, { ...options, filter });
  }

  if (command === "debug" || command === "chain-agent") {
    const chain = command === "chain-agent";
    let lab;
    if (saved) {
      lab = saved.lab;
    } else if (chain) {
      lab = (await import("./ai-chain.mjs")).createAgentChain();
    } else {
      const engine = (await import("./debug.mjs")).createDebugger();
      lab = args.module ? engine : (await import("./ai-workspace.mjs")).agentDebugger(engine);
    }
    function matches(actual, expected) {
      if (actual === expected) return true;
      if (!actual || !expected || typeof actual !== "object" || typeof expected !== "object")
        return false;
      return Object.entries(expected).every(([key, value]) =>
        Object.hasOwn(actual, key) && matches(actual[key], value));
    }
    const snapshots = [];
    try {
      for (const step of args.script) {
        if (chain && step.id === "$pending") {
          const { app, row, id } = (snapshots.at(-1) ?? saved?.last)?.pending ?? {};
          const expected = step.expect;
          const identified = app === "nft"
            ? expected?.account && expected.operation
            : expected?.what && expected.user;
          if (!identified || step.app !== app || !matches(row, expected))
            throw Error("Pending approval does not match the expected app and request.");
          step.id = id;
        }
        const result = await lab.run(files, step, signal);
        if (step.assert && !matches(result, step.assert))
          throw Error("Assertion failed after " + step.action);
        if (result.reply?.error && !step.assert?.reply?.error)
          throw Error(result.reply.error);
        snapshots.push(result);
      }
    } finally {
      if (args.persist) globalThis.__psidkAgent = { lab, files, last: snapshots.at(-1) };
      else lab.dispose();
    }
    // CDP transports structured JSON. Preserve wide integers verbatim for
    // inspect, following the SDK's string representation for Wasm i64.
    return JSON.parse(JSON.stringify(snapshots, (_key, value) =>
      typeof value === "bigint" ? value.toString() + "n" : value));
  }

  const input = (key) => {
    if (!files.has(key)) throw Error("Missing " + key);
    return JSON.parse(new TextDecoder().decode(files.get(key)));
  };
  const { cargo } = input("pside.json");
  const app = input(files.has("psibase.json") ? "psibase.json" : "release/psibase.json");
  const home = app.account === "tickets" || cargo === "service-v1" ||
    (cargo === "funding-v1" && files.has("tests/home.json"));
  const name = home ? "home.json" : "ui.json";
  const script = ["tests/" + name, "test/" + name].find(path => files.has(path));
  if (!script) throw Error("Missing tests/" + name);
  const checks = home ? input(script) :
    (await import("./prompt.mjs")).decodeChecks(files.get(script));
  if (!Array.isArray(checks) || !checks.length || checks.length > 128)
    throw Error("Use 1–128 UI steps.");
  const steps = checks.length;
  const result = { ok: false, browser: "chromium", script, steps, receipts: [] };
  const $ = (selector) => document.querySelector(selector);
  const until = async (label, ready, timeout = 30000) => {
    const start = performance.now();
    while (!ready()) {
      if (performance.now() - start > timeout)
        throw Error("Timed out waiting for " + label);
      await new Promise(r => setTimeout(r, 40));
    }
  };
  try {
    await until("PsiDE editor", () => {
      const start = $("#workspace-start");
      return $("#directory")?.onchange && (start ? !start.hidden : document.title.endsWith(" · PsiDE"));
    });
    // Import one in-memory snapshot, using the ordinary folder picker handler.
    const directory = $("#directory");
    const selected = Array.from(files, ([path, bytes]) => {
      const file = new File([bytes], path.split("/").at(-1));
      return Object.defineProperty(file, "webkitRelativePath", { value: "preview/" + path });
    });
    Object.defineProperty(directory, "files", { configurable: true, value: selected });
    try {
      directory.dispatchEvent(new Event("change"));
    } finally {
      Reflect.deleteProperty(directory, "files");
    }
    await until("import", () => $('#project option[value^="user-"]:checked'));
    $("#build").click();
    await until("build", () => $("#state.ok, #state.error"), 900000);
    if (!$("#state.ok") || !$("#ui-test:not([hidden])"))
      throw Error("Build failed or UI preview unavailable.");
    if (!home) {
      await until("preview", () => $('iframe[title="App preview"]'));
      $("#ui-test").click();
      await until("UI result", () => $("#stats")?.textContent?.startsWith("UI test · "), 12000);
      result.summary = $("#stats").innerText;
      result.ok = result.summary === "UI test · " + steps + " checks passed";
    } else {
      await until("Home preview", () => $("iframe.test-frame") ||
        /stopped|unavailable/i.test($("#frame .message strong")?.textContent ?? ""), 35000);
      if (!$("iframe.test-frame")) throw Error($("#frame").innerText);
      $("#ui-test").click();
      const dialog = $("dialog.sim-modal[open]");
      const approve = dialog?.textContent?.includes("Run " + steps + " UI steps?") &&
        [...dialog.querySelectorAll("button")].find(b => b.textContent === "Run UI test");
      if (!approve) throw Error("PsiDE did not offer the local Home UI scenario.");
      approve.click();
      await until("Home steps", () =>
        /^(UI test passed ·|Timed out at |Stopped$|Unknown test account\.)/.test($("#lab-status-line")?.textContent ?? ""),
        30000 + 16000 * steps);
      result.summary = $("#lab-status-line").innerText;
      if (result.summary === "Stopped") result.summary += " · " + $("#frame").innerText.slice(-320);
      result.receipts = $("#log").innerText.split("\n").filter(line => /^#\d+ @/.test(line));
      result.ok = new RegExp("^UI test passed · " + steps + " steps · #\\d+$").test(result.summary);
    }
    const report = $("#data-efficiency")?.dataset.report;
    if (report) {
      result.efficiency = JSON.parse(report);
      result.lines = (await import("./efficiency.mjs")).lines(result.efficiency);
    }
    if (command === "efficiency" && result.ok && !report)
      throw Error("No service traffic measured. Choose an app with service-backed UI steps.");
    return result;
  } catch (error) {
    const detail = $("#log")?.innerText?.trim().slice(-450) ?? "";
    throw Error(error.message + " · " + detail);
  }
}

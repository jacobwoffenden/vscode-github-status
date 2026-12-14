const assert = require("node:assert/strict");
const { once } = require("node:events");
const http = require("node:http");
const https = require("node:https");
const { registerHooks } = require("node:module");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");
const vscode = require("./vscode.cjs");

const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === "vscode") {
      return { url: pathToFileURL(require.resolve("./vscode.cjs")).href, shortCircuit: true };
    }
    return next(name, context);
  },
});
const { activate } = require("../out/extension.js");
hooks.deregister();

async function setup(t) {
  const server = http.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const subscriptions = [];
  function dispose() {
    for (const entry of subscriptions.splice(0)) entry.dispose();
  }
  t.after(() => {
    dispose();
    server.closeAllConnections();
    server.close();
  });

  // Exercise real Node request and response streams without contacting GitHub.
  const url = `http://127.0.0.1:${server.address().port}`;
  let request;
  t.mock.method(https, "get", (_, options, callback) => {
    request = http.get(url, options, callback);
    return request;
  });
  let stall = false;
  server.on("request", (_, res) => {
    if (stall) return;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({
      page: { updated_at: "2026-12-14T12:00:00Z" },
      status: { indicator: "none", description: "Operational" },
    }));
  });
  activate({ subscriptions });
  await t.waitFor(() => assert.equal(vscode.item.text, "$(pass) GitHub: Operational"));
  async function startRequest() {
    stall = true;
    const pending = vscode.commands.refresh();
    const client = request;
    const [, response] = await once(server, "request");
    stall = false;
    return { pending, client, response, closed: once(response, "close") };
  }
  return { startRequest, dispose };
}

for (const failure of ["stalled headers", "stalled body", "interrupted body"]) {
  test(`recovers after ${failure}`, { timeout: 5000 }, async (t) => {
    const { startRequest } = await setup(t);
    const deadline = new AbortController();
    const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
    const { pending, client, response, closed } = await startRequest();
    assert.equal(timeout.mock.calls[0].arguments[0], 15_000);
    timeout.mock.restore();
    if (failure !== "stalled headers") {
      const received = once(client, "response");
      response.write('{"page":');
      await received;
    }
    if (failure === "interrupted body") response.destroy();
    else deadline.abort();
    await Promise.all([pending, closed]);
    assert.equal(vscode.item.text, "$(alert) GitHub: Unknown");
    await vscode.commands.refresh();
    assert.equal(vscode.item.text, "$(pass) GitHub: Operational");
  });
}

test("disposal cancels all pending requests without updating the UI", { timeout: 5000 }, async (t) => {
  const { startRequest, dispose } = await setup(t);
  const first = await startRequest();
  const second = await startRequest();
  const before = vscode.item.text;
  dispose();
  await Promise.all([first.pending, first.closed, second.pending, second.closed]);
  assert.equal(vscode.item.text, before);
});

for (const outcome of ["success", "failure"]) {
  test(`a late ${outcome} cannot overwrite a newer incident`, { timeout: 5000 }, async (t) => {
    const { startRequest } = await setup(t);
    const older = await startRequest();
    const newer = await startRequest();
    newer.response.end(JSON.stringify({
      page: { updated_at: "2026-12-14T12:01:00Z" },
      status: { indicator: "critical", description: "Major outage" },
    }));
    await newer.pending;
    const { text, tooltip, backgroundColor } = vscode.item;
    assert.equal(text, "$(stop-circle) GitHub: Major outage");

    if (outcome === "success") {
      older.response.end(JSON.stringify({
        page: { updated_at: "2026-12-14T12:00:00Z" },
        status: { indicator: "none", description: "Operational" },
      }));
    } else {
      older.response.destroy();
    }
    await older.pending;
    assert.equal(vscode.item.text, text);
    assert.equal(vscode.item.tooltip, tooltip);
    assert.equal(vscode.item.backgroundColor, backgroundColor);
  });
}

for (const [value, expectedMinutes] of [
  [0, 5], [61, 5], ["10", 5], [NaN, 5], [Infinity, 5], [undefined, 5],
  [1, 1], [1.5, 1.5], [60, 60],
]) {
  const label = typeof value === "string" ? JSON.stringify(value) : String(value);
  test(`poll interval ${label} schedules ${expectedMinutes} min on activation and changes`, (t) => {
    let configured = value;
    let onChange;
    t.mock.method(vscode.workspace, "getConfiguration", () => ({
      get: (key) => key === "pollIntervalMinutes" ? configured : undefined,
    }));
    t.mock.method(vscode.workspace, "onDidChangeConfiguration", (handler) => {
      onChange = handler;
      return { dispose() {} };
    });
    t.mock.method(https, "get", () => { throw new Error("Offline"); });
    const schedule = t.mock.method(globalThis, "setInterval", () => ({}));
    const cancel = t.mock.method(globalThis, "clearInterval", () => {});
    const subscriptions = [];
    t.after(() => subscriptions.forEach((entry) => entry.dispose()));

    activate({ subscriptions });
    assert.equal(schedule.mock.calls[0].arguments[1], expectedMinutes * 60_000);

    const event = { affectsConfiguration: (key) => key === "githubStatus.pollIntervalMinutes" };
    configured = 10;
    onChange(event);
    assert.equal(schedule.mock.calls[1].arguments[1], 600_000);
    configured = value;
    onChange(event);
    assert.equal(schedule.mock.calls[2].arguments[1], expectedMinutes * 60_000);
    assert.equal(cancel.mock.calls[1].arguments[0], schedule.mock.calls[1].result);
  });
}

for (const [indicator, icon] of [
  ["none", "pass"], ["minor", "warning"], ["major", "error"], ["critical", "stop-circle"],
]) {
  test(`renders the ${indicator} indicator`, { timeout: 5000 }, async (t) => {
    const { startRequest } = await setup(t);
    const { response, pending } = await startRequest();
    response.end(JSON.stringify({
      page: { updated_at: "2026-12-14T12:00:00.123+00:00" },
      status: { indicator, description: "Current status" },
    }));
    await pending;
    assert.equal(vscode.item.text, `$(${icon}) GitHub: Current status`);
  });
}

for (const [indicator, updatedAt] of [
  ["unknown", "2026-12-14T12:00:00Z"],
  ["constructor", "2026-12-14T12:00:00Z"],
  ["none", "not a date"],
  ["none", ""],
  ["none", 0],
]) {
  test(`shows Unknown for ${indicator} with timestamp ${JSON.stringify(updatedAt)}`, { timeout: 5000 }, async (t) => {
    const { startRequest } = await setup(t);
    const { response, pending } = await startRequest();
    response.end(JSON.stringify({
      page: { updated_at: updatedAt },
      status: { indicator, description: "Operational" },
    }));
    await pending;
    assert.equal(vscode.item.text, "$(alert) GitHub: Unknown");
    assert.match(vscode.item.tooltip, /Failed to fetch GitHub status/);
    assert.equal(vscode.item.backgroundColor, undefined);
  });
}

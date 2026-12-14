const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

function formHarness(fetchSave) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      value: "", textContent: "", disabled: false, open: true, handlers: {},
      addEventListener(type, handler) { this.handlers[type] = handler; },
      classList: { add() {}, remove() {}, contains() { return true; } },
      close() { this.open = false; }, showModal() { this.open = true; },
    });
    return elements.get(id);
  }
  const context = vm.createContext({
    document: { getElementById: element, querySelectorAll: () => [] },
    window: { location: { pathname: "/server-desk/", origin: "https://example.invalid" } },
    URL, setInterval() {},
    fetch: (url, options) => url.endsWith("api/me")
      ? Promise.resolve({ ok: true, json: async () => ({ authenticated: false }) })
      : fetchSave(url, options),
  });
  vm.runInContext(readFileSync(join(__dirname, "../app/static/app.js"), "utf8"), context);
  vm.runInContext("render = () => {};", context);
  for (const [id, value] of Object.entries({
    trafficServerId: "1", trafficPeriodStart: "2026-07-24", trafficPeriodEnd: "2026-08-23",
    trafficUsedGb: "20.92", trafficQuotaGb: "1200", trafficSourceLabel: "VMISS",
    trafficSourceUrl: "https://app.vmiss.com/clientarea.php?action=productdetails",
    trafficNextResetAt: "2026-08-24T08:03:17", trafficResetTimezone: "America/Toronto",
  })) element(id).value = value;
  return { element, context, submit: () => element("trafficForm").handlers.submit({ preventDefault() {} }) };
}

test("ordinary forbidden responses do not open a password challenge", async () => {
  let calls = 0;
  const h = formHarness(async () => {
    calls++;
    return { ok: false, status: 403, json: async () => ({ detail: "forbidden" }) };
  });
  await assert.rejects(vm.runInContext('api("/api/servers")', h.context), /forbidden/);
  assert.equal(calls, 1);
  assert.equal(vm.runInContext("typeof requestReauthentication", h.context), "undefined");
});

test("save sends precise values and closes only after success", async () => {
  let request;
  const h = formHarness(async (url, options) => {
    request = { url, ...options };
    return { ok: true, json: async () => ({ dashboard: { saved: true } }) };
  });
  await h.submit();
  assert.equal(request.url, "/server-desk/api/servers/1/subscription-usage");
  const payload = JSON.parse(request.body);
  assert.equal(payload.used_gb, 20.92);
  assert.equal(payload.next_reset_at, "2026-08-24T08:03:17");
  assert.equal(h.element("trafficDialog").open, false);
  assert.equal(vm.runInContext("state.dashboard.saved", h.context), true);
  assert.equal(h.element("saveTrafficBtn").disabled, false);
});

test("validation failure preserves the draft and supports retry", async () => {
  let attempts = 0;
  const h = formHarness(async () => ++attempts === 1
    ? { ok: false, status: 422, json: async () => ({ detail: [{ loc: ["body", "source_url"], msg: "Invalid URL" }] }) }
    : { ok: true, json: async () => ({ dashboard: {} }) });
  await h.submit();
  assert.match(h.element("trafficError").textContent, /source_url: Invalid URL/);
  assert.equal(h.element("trafficDialog").open, true);
  assert.equal(h.element("trafficUsedGb").value, "20.92");
  assert.equal(h.element("saveTrafficBtn").disabled, false);
  await h.submit();
  assert.equal(h.element("trafficError").textContent, "");
  assert.equal(h.element("trafficDialog").open, false);
});

test("pending save blocks duplicate submissions", async () => {
  let complete;
  let requests = 0;
  const h = formHarness(() => { requests++; return new Promise((resolve) => { complete = resolve; }); });
  const pending = h.submit();
  assert.equal(h.element("saveTrafficBtn").disabled, true);
  await h.submit();
  assert.equal(requests, 1);
  complete({ ok: true, json: async () => ({ dashboard: {} }) });
  await pending;
  assert.equal(h.element("saveTrafficBtn").disabled, false);
});

test("HTTP and transport failures remain visible in the dialog", async () => {
  for (const status of [401, 500, "network"]) {
    const h = formHarness(async () => {
      if (status === "network") throw new Error("Failed to fetch");
      return { ok: false, status, json: async () => { throw new Error("not JSON"); } };
    });
    await h.submit();
    assert.ok(h.element("trafficError").textContent.length > 0);
    if (status === 401) assert.match(h.element("trafficError").textContent, /重新登录/);
    if (status === 500) assert.match(h.element("trafficError").textContent, /HTTP 500/);
    assert.equal(h.element("trafficDialog").open, true);
    assert.equal(h.element("saveTrafficBtn").disabled, false);
  }
});

test("expired concurrent API calls share one browser restore and retry without a password", async () => {
  let restores = 0;
  let restored = false;
  const h = formHarness(async (url) => {
    if (url.endsWith("auth/refresh")) {
      restores++;
      await Promise.resolve();
      restored = true;
      return { ok: true, json: async () => ({ ok: true }) };
    }
    return restored
      ? { ok: true, json: async () => ({ restored: true }) }
      : { ok: false, status: 401, json: async () => ({ detail: "not authenticated" }) };
  });
  await new Promise(setImmediate); // finish the fixture's initial /me before enabling the scenario
  vm.runInContext("state.deviceAuthEnabled = true", h.context);
  const results = await vm.runInContext('Promise.all([api("/api/servers"), api("/api/dashboard")])', h.context);
  assert.equal(restores, 1);
  assert.ok(results.every((r) => r.restored));
  assert.equal(vm.runInContext("typeof requestReauthentication", h.context), "undefined");
});

test("a wrong password does not trigger saved-browser restore", async () => {
  let requests = 0;
  const h = formHarness(async () => {
    requests++;
    return { ok: false, status: 401, json: async () => ({ detail: "invalid credentials" }) };
  });
  await new Promise(setImmediate);
  vm.runInContext("state.deviceAuthEnabled = true", h.context);
  await assert.rejects(vm.runInContext('api("/api/login", {method:"POST"})', h.context));
  assert.equal(requests, 1);
});

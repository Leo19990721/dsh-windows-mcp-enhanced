// Run as Node under the installed Electron with DSH_INSTALL_DIR pointing
// to @deepseek-ai/dsh. No desktop, browser, network or MCP process involved.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const install = process.env.DSH_INSTALL_DIR;
test("installed Host applies office defaults and releases scoped native tool restrictions", { skip: !install || !process.versions.electron }, async (t) => {
  const load = createRequire(join(install, "package.json"));
  const { Context } = load("@deepseek-ai/cordis");
  const { createScope, scopeTarget } = load("@deepseek-ai/dsh-scope");
  const ctx = new Context();
  const home = mkdtempSync(join(tmpdir(), "dwmc-native-host-"));
  const env = { DSH_HOME: home, DSH_PROFILE_DIR: join(home, "profiles", "test"), DSH_PROFILE: "test" };
  const before = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const fibers = [];
  const mount = async plugin => {
    const fiber = ctx.plugin(plugin);
    fibers.push(fiber);
    await fiber.inertia;
    assert.equal(fiber.state, 2, plugin.name);
    return fiber;
  };
  try {
    const { bridgeOverrideBlock, withBridgeOverride } = await import("../lib/dependency.js");
    const { composeEntries } = load("@deepseek-ai/dsh-app-boot");
    const yaml = load("yaml");
    const block = bridgeOverrideBlock("fixture.exe");
    const compose = source => composeEntries([
      [{ insert: [{ id: "windows-mcp-bridge", name: "fixture", disabled: false }] }], yaml.parse(source),
    ]);
    for (const manual of ["- disabled: true\n  id: windows-mcp-bridge", "- {id: windows-mcp-bridge, disabled: true}", "-\n  id: windows-mcp-bridge\n  disabled: true"]) {
      assert.equal(compose(manual)[0].disabled, true);
      assert.throws(() => withBridgeOverride(manual, block), /conflicting/u);
    }
    assert.equal(compose(withBridgeOverride("# fixture\n...\n", block))[0].config.command, "fixture.exe");
    const profile = join(home, "profiles", "office");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "office-profile.json"), '{"office":true}');
    // The live profile service must take precedence over a stale launcher hint.
    ctx.provide("profileContext", { dir: profile });
    const network = t.mock.method(globalThis, "fetch", async () => { throw Error("offline"); });
    const { openSessionGrants } = await import("../lib/session-grants.js");
    openSessionGrants(home, assert.fail).rememberGrant("synthetic-on", true);
    const systemPrompt = load("@deepseek-ai/dsh-system-prompt").default;
    if (systemPrompt.inject?.includes("sessionProjections")) {
      await mount(load("@deepseek-ai/dsh-session-data-persisted").default);
      await mount(load("@deepseek-ai/dsh-session-projection").default);
    }
    await mount(systemPrompt);
    await mount(load("@deepseek-ai/dsh-tools").default);
    if (ctx.tools.setRoot) await mount(load("@deepseek-ai/dsh-tool-registry-native"));
    const routes = new Map();
    const connection = load("@deepseek-ai/dsh-client-connection");
    if (connection.ConnectionAuthentication) {
      // In-memory registration only: no sockets, credentials or login provider.
      ctx.provide("webServer", { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } });
      await mount(connection);
    }
    const gate = await mount(await import("../lib/index.js?installed-host"));
    await Promise.all([...ctx.registry.values()].flatMap(entry => [...entry.fibers].map(fiber => fiber.await())));
    if (connection.ConnectionAuthentication) {
      const route = routes.get("/dsh-windows-mcp/state");
      const status = (peer, url) => {
        const response = { writeHead(code) { this.code = code; }, end(body) { this.body = JSON.parse(body); } };
        route.handler({ method: "GET", url }, response, peer);
        return response;
      };
      const owner = ctx.connection.createPeer({ principal: { kind: "owner" } });
      const pill = "/dsh-windows-mcp/state?view=pill&sessionId=synthetic-on";
      assert.equal(status(undefined).code, 401);
      assert.equal(status(undefined, pill).code, 401);
      assert.equal(status(owner).body.gate.peer, "required");
      assert.equal(status(owner).body.settings.defaults.plugin.autoCheckUpdates, false);
      assert.equal(status(owner).body.settings.settings.plugin.autoCheckUpdates, false);
      assert.equal(status(owner, "?view=pill&sessionId=new").body.enabled, false);
      assert.ok(!routes.has("/dsh-plugins-plugin/featured"));
      assert.deepEqual(status(owner, pill).body, { enabled: true, scope: "session", sessionId: "synthetic-on", bridged: 0 });
      const { EventEmitter } = await import("node:events");
      const request = Object.assign(new EventEmitter(), { method: "POST" });
      const response = { writeHead(code) { this.code = code; }, end() {} };
      route.handler(request, response, owner);
      request.emit("data", Buffer.from(JSON.stringify({ sessionId: "synthetic-off", enabled: true })));
      await owner.dispose();
      request.emit("end");
      assert.equal(response.code, 403, "an owner disposed during upload cannot change the session");
      assert.equal(status(owner).code, 403);
      assert.equal(status(owner, pill).code, 403);
    }
    const visible = agent => (ctx.tools.getAll?.(agent) ?? ctx.tools.schemas(agent)).map(tool => tool.name);
    const createAgent = id => {
      const agent = { id, session: { id, header: { id } } };
      const scope = createScope(ctx, agent);
      fibers.push(scope);
      agent.ctx = scope.ctx;
      ctx.emit(scopeTarget(agent), "agent/created", { agent });
      return agent;
    };
    const allowed = createAgent("synthetic-on");
    const denied = createAgent("synthetic-off");
    const name = "mcp__windows__Example";
    const unregister = ctx.tools.register({
      name, description: "synthetic", parameters: { type: "object", properties: {} },
      output: { schema: { type: "string" }, render: () => [] }, execute: () => assert.fail("fixture is not callable"),
    });
    assert.ok(visible().includes(name));
    assert.ok(visible(allowed).includes("windows_desktop"));
    assert.ok(!visible(denied).includes("windows_desktop"));
    for (const agent of [allowed, denied]) {
      const step = await ctx.waterfall(scopeTarget(agent), "agent/pre-step", { agent }, () => ({ kind: "enter" }));
      assert.equal(step.kind, "enter");
      assert.ok(!visible(agent).includes(name));
      assert.ok(ctx.tools.checkGuards({ name, agent }));
    }
    const reveal = ctx.tools.getAll?.().find(tool => tool.name === "windows_desktop") ?? ctx.tools.get("windows_desktop");
    assert.deepEqual((await reveal.execute({}, { agent: allowed })).revealed, [name]);
    assert.ok(visible(allowed).includes(name));
    assert.equal(ctx.tools.checkGuards({ name, agent: allowed }), undefined);
    assert.ok(!visible(denied).includes(name));
    if (connection.ConnectionAuthentication) {
      const { EventEmitter } = await import("node:events");
      const owner = ctx.connection.createPeer({ principal: { kind: "owner" } });
      const route = routes.get("/dsh-windows-mcp/state");
      const response = { writeHead(code) { this.code = code; }, end(body) { this.body = JSON.parse(body); } };
      const request = Object.assign(new EventEmitter(), { method: "POST" });
      route.handler(request, response, owner);
      request.emit("data", Buffer.from(JSON.stringify({ sessionId: allowed.id, enabled: false })));
      request.emit("end");
      assert.equal(response.code, 200);
      route.handler({ method: "GET", url: `?view=pill&sessionId=${allowed.id}` }, response, owner);
      assert.deepEqual(response.body, { enabled: false, scope: "session", sessionId: allowed.id, bridged: 1 });
      assert.ok(!visible(allowed).includes(name));
      assert.ok(ctx.tools.checkGuards({ name, agent: allowed }));
      await owner.dispose();
    }
    assert.equal(network.mock.callCount(), 0);
    await gate.dispose();
    assert.ok(visible(denied).includes(name));
    assert.equal(ctx.tools.checkGuards({ name, agent: denied }), undefined);
    unregister();
  } finally {
    for (const fiber of fibers.reverse()) await fiber.dispose();
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  }
});

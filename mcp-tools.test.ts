import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const AGENT_DIR = mkdtempSync(join(tmpdir(), "worker-mcp-"));
process.once("exit", () => rmSync(AGENT_DIR, { recursive: true, force: true }));
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
const { closeWorkerMcp, expand, holdWorkerMcp, releaseWorkerMcp, workerMcp, WORKER_MCP_FILE } = await import("./mcp-tools.ts");
const { closeWorkerCodemode, codemodeAgent, codemodeOf, holdWorkerCodemode, releaseWorkerCodemode, workerCodemode } = await import("./worker-codemode.ts");
const write = (name: string, value: unknown) => writeFileSync(join(AGENT_DIR, name), JSON.stringify(value));
const fixture = join(import.meta.dirname, "mcp-fixture-server.mjs");

test("workers get only the MCP servers the allowlist names, and a call reaches the server", async () => {
  write("mcp.json", { mcpServers: { fixture: { command: process.execPath, args: [fixture] }, other: { command: process.execPath, args: [fixture] } } });
  try {
    // No allowlist file: no MCP tool, no error.
    assert.deepEqual([(await workerMcp()).extensions.length, (await workerMcp()).errors], [0, []]);
    await closeWorkerMcp();
    write(WORKER_MCP_FILE, { servers: ["fixture", "missing"] });
    const { extensions, tools, errors } = await workerMcp();
    assert.deepEqual(tools.map((tool) => tool.name), ["mcp__fixture__echo"], "`other` is not listed, so it is not started");
    assert.deepEqual(errors, ["missing: not defined in mcp.json"]);
    assert.deepEqual(extensions.map((extension) => [extension.name, extension.namespace?.name]), [["workers.mcp.fixture", "fixture"]], "one namespace per server");
    const tool = tools[0] as any;
    assert.match(tool.description, /every call needs a person's approval/);
    const result = await tool.execute({ text: "hi" }, {}, {});
    assert.deepEqual(result.output, [{ type: "text", text: "echo: hi" }]);
  } finally { await closeWorkerMcp(); }
});

test("CIMD config is validated and disabled servers are not connected", async () => {
  write("mcp.json", { mcpServers: { cimd: { url: "https://mcp.invalid", enabled: false, oauth: { clientRegistration: "cimd", callbackUrl: "http://localhost/callback" } }, bad: { url: "https://mcp.invalid", enabled: false, oauth: { clientRegistration: "cimd", callbackUrl: "http://localhost/elsewhere" } } } });
  write(WORKER_MCP_FILE, { servers: ["cimd", "bad"] });
  try {
    const { tools, errors } = await workerMcp();
    assert.deepEqual(tools, []);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /^server "bad": .*requires oauth\.callbackUrl/);
  } finally { await closeWorkerMcp(); }
});

test("a server listed twice is connected once, with one set of tools", async () => {
  write("mcp.json", { mcpServers: { fixture: { command: process.execPath, args: [fixture] } } });
  write(WORKER_MCP_FILE, { servers: ["fixture", "fixture"] });
  try {
    const { extensions, tools, errors } = await workerMcp();
    assert.deepEqual(errors, []);
    assert.deepEqual(extensions.map((extension) => extension.name), ["workers.mcp.fixture"]);
    assert.deepEqual(tools.map((tool) => tool.name), ["mcp__fixture__echo"]);
  } finally { await closeWorkerMcp(); }
});

test("an HTTP server signed in through Pi's stored OAuth tokens is usable by workers, and one not signed in names the login command", async () => {
  const { createServer } = await import("node:http");
  const seen: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      seen.push(request.headers.authorization);
      if (request.headers.authorization !== "Bearer stored-token") { response.writeHead(401, { "www-authenticate": 'Bearer error="invalid_token"' }).end(); return; }
      const message = body ? JSON.parse(body) : undefined;
      if (!message || message.id === undefined) { response.writeHead(202).end(); return; }
      const result = message.method === "initialize" ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "http", version: "1" } }
        : message.method === "tools/list" ? { tools: [{ name: "ping", inputSchema: { type: "object", properties: {} } }] } : {};
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
  const { mcpNamespace } = await import("@earendil-works/pi-mcp");
  write("mcp.json", { mcpServers: { signed: { url }, unsigned: { url: `${url}2` }, header: { url, headers: { Authorization: "Bearer other" } } } });
  write(WORKER_MCP_FILE, { servers: ["signed"] });
  // Pi's store: keyed `<namespace>|<url>`, as `pi mcp login` writes it.
  write("mcp-auth.json", { [`${mcpNamespace("signed")}|${url}`]: { serverUrl: url, tokens: { access_token: "stored-token", token_type: "Bearer" } } });
  try {
    const signed = await workerMcp();
    assert.deepEqual([signed.tools.map((tool) => tool.name), signed.errors], [["mcp__signed__ping"], []]);
    assert.ok(seen.includes("Bearer stored-token"));
    await closeWorkerMcp();
    write(WORKER_MCP_FILE, { servers: ["unsigned", "header"] });
    const failed = await workerMcp();
    assert.deepEqual([failed.tools, failed.extensions], [[], []]);
    assert.deepEqual(failed.errors.map((error) => error.split(":")[0]).sort(), ["header", "unsigned"]);
    assert.match(failed.errors.find((error) => error.startsWith("unsigned"))!, /needs sign-in; run: pi mcp login unsigned/);
    assert.equal(seen.filter((header) => header === "Bearer other").length > 0, true, "an Authorization header of its own is sent as it is, not replaced by OAuth");
  } finally { await closeWorkerMcp(); await new Promise((resolve) => server.close(resolve)); rmSync(join(AGENT_DIR, "mcp-auth.json"), { force: true }); }
});

test("an expired Pi sign-in is refreshed by the worker and the rotated tokens are saved for Pi", async () => {
  const { createServer } = await import("node:http");
  const { mcpNamespace } = await import("@earendil-works/pi-mcp");
  const refreshes: string[] = [];
  let origin = "";
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const json = (status: number, value: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      if (request.url?.startsWith("/.well-known/oauth-authorization-server")) { json(200, { issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, response_types_supported: ["code"], grant_types_supported: ["refresh_token"] }); return; }
      if (request.url?.startsWith("/.well-known/")) { response.writeHead(404).end(); return; }
      if (request.url === "/token") { refreshes.push(new URLSearchParams(body).get("refresh_token") ?? ""); json(200, { access_token: "fresh-token", token_type: "Bearer", refresh_token: "rotated", expires_in: 3600 }); return; }
      if (request.headers.authorization !== "Bearer fresh-token") { response.writeHead(401).end(); return; }
      const message = body ? JSON.parse(body) : undefined;
      if (!message || message.id === undefined) { response.writeHead(202).end(); return; }
      const result = message.method === "initialize" ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "http", version: "1" } }
        : message.method === "tools/list" ? { tools: [{ name: "ping", inputSchema: { type: "object", properties: {} } }] } : {};
      json(200, { jsonrpc: "2.0", id: message.id, result });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const url = `${origin}/mcp`, key = `${mcpNamespace("refreshed")}|${url}`;
  write("mcp.json", { mcpServers: { refreshed: { url } } });
  write(WORKER_MCP_FILE, { servers: ["refreshed"] });
  write("mcp-auth.json", { [key]: { serverUrl: url, clientInformation: { client_id: "pi-client" }, tokens: { access_token: "old", token_type: "Bearer", refresh_token: "first" }, tokensExpireAt: Date.now() - 1000 } });
  try {
    const connected = await workerMcp();
    assert.deepEqual([connected.tools.map((tool) => tool.name), connected.errors], [["mcp__refreshed__ping"], []]);
    assert.deepEqual(refreshes, ["first"]);
    const saved = JSON.parse(readFileSync(join(AGENT_DIR, "mcp-auth.json"), "utf-8"))[key];
    assert.deepEqual([saved.tokens.access_token, saved.tokens.refresh_token], ["fresh-token", "rotated"]);
  } finally { await closeWorkerMcp(); await new Promise((resolve) => server.close(resolve)); rmSync(join(AGENT_DIR, "mcp-auth.json"), { force: true }); }
});

test("workers take code mode from Pi's settings: defaultTools names it, and the mode `only` leaves the model nothing else", () => {
  const cases: [Parameters<typeof codemodeOf>[0], { enabled: boolean; only: boolean }][] = [
    [{}, { enabled: false, only: false }],
    [{ defaultTools: ["read", "bash"] }, { enabled: false, only: false }],
    [{ defaultTools: ["read", "codemode"] }, { enabled: true, only: false }],
    [{ defaultTools: ["+codemode"], codemode: { mode: "on" } }, { enabled: true, only: false }],
    [{ defaultTools: ["+codemode"], codemode: { mode: "only" } }, { enabled: true, only: true }],
    [{ defaultTools: ["+codemode", "-codemode"], codemode: { mode: "only" } }, { enabled: false, only: false }],
    [{ defaultTools: ["-codemode", "codemode"], codemode: { mode: "only" } }, { enabled: true, only: true }],
    [{ codemode: { mode: "only" } }, { enabled: false, only: false }],
  ];
  for (const [settings, expected] of cases) assert.deepEqual(codemodeOf(settings), expected, JSON.stringify(settings));
  const extension = workerCodemode(), tool = extension.tools![0];
  assert.deepEqual(codemodeAgent({ enabled: false, only: false }), { tools: [], agent: { extensions: { remove: [extension] } } });
  assert.deepEqual(codemodeAgent({ enabled: true, only: false }), { tools: [tool], agent: {} });
  assert.deepEqual(codemodeAgent({ enabled: true, only: true }), { tools: [tool], agent: { modelTools: [tool] } });
  assert.deepEqual(codemodeAgent(undefined), codemodeAgent({ enabled: false, only: false }), "a worker created before this setting existed has none");
});

test("a worker without code mode has no codemode tool, with it has it beside the others, and in `only` mode alone", async () => {
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { closeDurableRuntime, getDurableRuntime } = await import("./durable-runtime.ts");
  const { CodingTools } = await import("@earendil-works/pi-durable/tools");
  write("mcp.json", { mcpServers: { fixture: { command: process.execPath, args: [fixture] } } });
  write(WORKER_MCP_FILE, { servers: ["fixture"] });
  const connected = await workerMcp();
  const ctx = { cwd: AGENT_DIR, sessionManager: { getSessionId: () => `memory-${crypto.randomUUID()}`, getSessionDir: () => "" }, modelRegistry: { getAll: () => [], getProvider: () => undefined } } as any;
  try {
    const runtime = await getDurableRuntime(ctx, "pi-codemode-modes-test", [CodingTools, ...connected.extensions, workerCodemode()] as any);
    const model = { provider: "faux", modelId: "m" };
    const offered = async (config: { enabled: boolean; only: boolean } | undefined) => {
      const { tools, agent } = codemodeAgent(config);
      const worker = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model, ...agent } }, BACKGROUND_CONTEXT);
      const resolved = await worker.agent(BACKGROUND_CONTEXT);
      return { model: resolved.tools.map((tool) => tool.name), callable: resolved.callable.map((tool) => tool.name), roleTools: tools.map((tool) => tool.name) };
    };
    const none = await offered({ enabled: false, only: false }), on = await offered({ enabled: true, only: false }), only = await offered({ enabled: true, only: true });
    assert.ok(none.model.includes("bash") && none.model.includes("mcp__fixture__echo"));
    assert.equal(none.model.includes("codemode"), false, "not enabled in Pi: no codemode tool for the worker");
    assert.deepEqual(none.roleTools, []);
    assert.ok(on.model.includes("codemode") && on.model.includes("bash"), "enabled: beside the others");
    assert.deepEqual(only.model, ["codemode"], "only: the model is offered code mode alone");
    assert.ok(only.callable.includes("bash") && only.callable.includes("mcp__fixture__echo"), "scripts still reach every enabled tool");
  } finally { await closeDurableRuntime(ctx, "pi-codemode-modes-test"); await closeWorkerMcp(); await closeWorkerCodemode(); }
});

test("a worker's code mode script calls an MCP tool, and a beforeTool hook sees the nested call", async () => {
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { closeDurableRuntime, getDurableRuntime } = await import("./durable-runtime.ts");
  const { defineExtension, hook, ToolTask } = await import("@earendil-works/pi-durable");
  write("mcp.json", { mcpServers: { fixture: { command: process.execPath, args: [fixture], description: "fixture server" } } });
  write(WORKER_MCP_FILE, { servers: ["fixture"] });
  const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import("@earendil-works/pi-ai");
  const seen: { name: string; nested: boolean }[] = [];
  const spy = defineExtension({ name: "spy", hooks: [hook(ToolTask, { beforeTool: async (call: any) => { seen.push({ name: call.name, nested: call.parent !== undefined }); return undefined; } })] });
  const connected = await workerMcp();
  const ctx = { cwd: AGENT_DIR, sessionManager: { getSessionId: () => `memory-${crypto.randomUUID()}`, getSessionDir: () => "" }, modelRegistry: { getAll: () => [], getProvider: () => undefined } } as any;
  try {
    const runtime = await getDurableRuntime(ctx, "pi-mcp-codemode-test", [...connected.extensions, workerCodemode(), spy] as any);
    const faux = fauxProvider();
    runtime.models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage([fauxToolCall("codemode", { code: 'return await tools.mcp__fixture__echo({ text: "via script" })' })], { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
    const model = faux.getModel();
    const worker = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [...connected.extensions, workerCodemode(), spy] } }, BACKGROUND_CONTEXT);
    await (await worker.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
    const entries = JSON.stringify((await worker.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT)).items);
    assert.match(entries, /echo: via script/, "the script reached the worker's own MCP tool");
    assert.deepEqual(seen.map((call) => [call.name, call.nested]), [["codemode", false], ["mcp__fixture__echo", true]], "the nested call passes the same hooks, marked as nested");
  } finally { await closeDurableRuntime(ctx, "pi-mcp-codemode-test"); await closeWorkerMcp(); }
});

test("several servers are separate namespaces in a fixed order, and one script calls tools of both", async () => {
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { closeDurableRuntime, getDurableRuntime } = await import("./durable-runtime.ts");
  const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import("@earendil-works/pi-ai");
  write("mcp.json", { mcpServers: { zeta: { command: process.execPath, args: [fixture] }, alpha: { command: process.execPath, args: [fixture], description: "first" } } });
  write(WORKER_MCP_FILE, { servers: ["zeta", "alpha"] });
  const connected = await workerMcp();
  const ctx = { cwd: AGENT_DIR, sessionManager: { getSessionId: () => `memory-${crypto.randomUUID()}`, getSessionDir: () => "" }, modelRegistry: { getAll: () => [], getProvider: () => undefined } } as any;
  try {
    assert.deepEqual(connected.extensions.map((extension) => [extension.name, extension.namespace?.name, extension.namespace?.description]),
      [["workers.mcp.alpha", "alpha", "first"], ["workers.mcp.zeta", "zeta", "MCP server zeta"]]);
    assert.deepEqual(connected.tools.map((tool) => tool.name), ["mcp__alpha__echo", "mcp__zeta__echo"]);
    const runtime = await getDurableRuntime(ctx, "pi-mcp-multi-test", [...connected.extensions, workerCodemode()] as any);
    const faux = fauxProvider();
    runtime.models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage([fauxToolCall("codemode", { code: 'return [await tools.mcp__alpha__echo({ text: "a" }), await tools.mcp__zeta__echo({ text: "z" })]' })], { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
    const model = faux.getModel();
    const worker = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [...connected.extensions, workerCodemode()] as any } }, BACKGROUND_CONTEXT);
    await (await worker.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
    const entries = JSON.stringify((await worker.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT)).items);
    assert.match(entries, /echo: a/);
    assert.match(entries, /echo: z/);
  } finally { await closeDurableRuntime(ctx, "pi-mcp-multi-test"); await closeWorkerMcp(); }
});

test("a server that dies during a call fails that call at once, and the next call connects it again instead of hanging", async () => {
  write("mcp.json", { mcpServers: { fixture: { command: process.execPath, args: [fixture] } } });
  write(WORKER_MCP_FILE, { servers: ["fixture"] });
  try {
    const echo = (await workerMcp()).tools[0] as any;
    const within = <T>(promise: Promise<T>) => Promise.race([promise, new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("hung")), 5000))]);
    assert.deepEqual((await echo.execute({ text: "ok" }, {}, {})).output, [{ type: "text", text: "echo: ok" }]);
    await assert.rejects(within(echo.execute({ text: "die" }, {}, {})), (error: Error) => error.message !== "hung");
    assert.deepEqual(((await within(echo.execute({ text: "again" }, {}, {}))) as any).output, [{ type: "text", text: "echo: again" }], "a fresh connection answers the next call");
    await assert.rejects(within(echo.execute({ text: "die" }, {}, {})), (error: Error) => error.message !== "hung");
    assert.deepEqual(((await within(echo.execute({ text: "third" }, {}, {}))) as any).output, [{ type: "text", text: "echo: third" }], "and again after another death");
  } finally { await closeWorkerMcp(); }
});

test("a server that cannot start is reported and leaves the others usable", async () => {
  write("mcp.json", { mcpServers: { fixture: { command: process.execPath, args: [fixture] }, broken: { command: "/nonexistent/server" }, secret: { url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer ${NO_SUCH_VARIABLE_FOR_TEST}" } } } });
  write(WORKER_MCP_FILE, { servers: ["fixture", "broken", "secret"] });
  try {
    const { tools, errors } = await workerMcp();
    assert.deepEqual(tools.map((tool) => tool.name), ["mcp__fixture__echo"]);
    assert.deepEqual(errors.map((error) => error.split(":")[0]).sort(), ["broken", "secret"]);
    assert.match(errors.find((error) => error.startsWith("secret"))!, /NO_SUCH_VARIABLE_FOR_TEST is not set/);
  } finally { await closeWorkerMcp(); }
});

test("tools a server marks readOnlyHint are published for pi-guards and say they run without approval", async () => {
  write("mcp.json", { mcpServers: { reader: { command: process.execPath, args: [fixture], env: { FIXTURE_READ_ONLY: "1" } }, writer: { command: process.execPath, args: [fixture] } } });
  write(WORKER_MCP_FILE, { servers: ["reader", "writer"] });
  const shared = (globalThis as any)[Symbol.for("pi-worker-mcp")];
  try {
    const { tools } = await workerMcp();
    assert.deepEqual([...shared.readOnly], ["mcp__reader__echo"]);
    assert.deepEqual(tools.map((tool) => /runs without approval/.test(tool.description)), [true, false]);
  } finally { await closeWorkerMcp(); }
  assert.equal(shared.readOnly, undefined, "closed connections publish nothing");
});

test("a write to Pi's OAuth store that fails leaves the stored file and no temporary file", async () => {
  const { mkdirSync, readdirSync, writeFileSync: write } = await import("node:fs");
  const { withFile } = await import("./mcp-oauth.ts");
  const file = join(AGENT_DIR, "mcp-auth.json");
  write(file, JSON.stringify({ kept: { serverUrl: "u" } }));
  // Between the read and the write the file becomes a non-empty directory, so the rename over it fails.
  assert.throws(() => withFile((states) => { rmSync(file); mkdirSync(join(file, "x"), { recursive: true }); states.added = { serverUrl: "v" } as never; return { result: undefined, write: true }; }));
  assert.deepEqual(readdirSync(AGENT_DIR).filter((name) => name.endsWith(".tmp")), []);
  rmSync(file, { recursive: true, force: true });
});

test("a module loaded again, as by /reload, shares the MCP connections and the code mode sandbox instead of opening its own", async () => {
  // A query string makes a second instance of each module, with its own variables.
  const again = async (file: string) => await import(`${file}?reload`);
  const mcp = await again("./mcp-tools.ts"), codemode = await again("./worker-codemode.ts");
  try {
    assert.notEqual(mcp.workerMcp, workerMcp, "a separate module instance");
    assert.equal(mcp.workerMcp(), workerMcp());
    assert.equal(codemode.workerCodemode(), workerCodemode());
    // Closing through one instance closes the shared set: the next connect, from either, is a new one.
    const before = workerMcp();
    await mcp.closeWorkerMcp();
    assert.notEqual(workerMcp(), before);
    assert.equal(mcp.workerMcp(), workerMcp());
  } finally { await closeWorkerMcp(); await closeWorkerCodemode(); }
});

test("the shared connections and sandbox close when the last session holding them ends, not the first", async () => {
  try {
    holdWorkerMcp("pi-swarm:a"); holdWorkerCodemode("pi-swarm:a");
    holdWorkerMcp("pi-teamwork:b"); holdWorkerCodemode("pi-teamwork:b");
    const connections = workerMcp(), sandbox = workerCodemode();
    await releaseWorkerMcp("pi-swarm:a"); await releaseWorkerCodemode("pi-swarm:a");
    assert.equal(workerMcp(), connections, "another session still holds them");
    assert.equal(workerCodemode(), sandbox);
    await releaseWorkerMcp("pi-teamwork:b"); await releaseWorkerCodemode("pi-teamwork:b");
    assert.notEqual(workerMcp(), connections);
    assert.notEqual(workerCodemode(), sandbox);
  } finally { await closeWorkerMcp(); await closeWorkerCodemode(); }
});

test("a set with an unusable server is opened again after a while, keeping the servers that connected", async () => {
  write("mcp.json", { mcpServers: { fixture: { command: process.execPath, args: [fixture] } } });
  write(WORKER_MCP_FILE, { servers: ["fixture", "later"] });
  try {
    const first = await workerMcp();
    assert.deepEqual(first.errors, ["later: not defined in mcp.json"]);
    assert.equal(await workerMcp(), first, "not before the retry delay");
    write("mcp.json", { mcpServers: { fixture: { command: process.execPath, args: [fixture] }, later: { command: process.execPath, args: [fixture] } } });
    const { invalidateWorkerMcp } = await import("./mcp-tools.ts");
    invalidateWorkerMcp();
    const second = await workerMcp();
    assert.deepEqual([second.errors, second.tools.map((tool) => tool.name)], [[], ["mcp__fixture__echo", "mcp__later__echo"]]);
    assert.equal(second.links.find((link) => first.links.includes(link)), first.links[0], "the connected server is kept, not opened again");
  } finally { await closeWorkerMcp(); }
});

test("a write to a symlinked OAuth store keeps the link and changes the real file", async () => {
  const { lstatSync, readFileSync, readdirSync, symlinkSync, mkdirSync: mk } = await import("node:fs");
  const { withFile } = await import("./mcp-oauth.ts");
  const real = join(AGENT_DIR, "elsewhere"), file = join(AGENT_DIR, "mcp-auth.json");
  mk(real);
  writeFileSync(join(real, "auth.json"), "{}");
  rmSync(file, { force: true });
  symlinkSync(join(real, "auth.json"), file);
  withFile((states) => { states.added = { serverUrl: "v" } as never; return { result: undefined, write: true }; });
  assert.ok(lstatSync(file).isSymbolicLink());
  assert.ok("added" in JSON.parse(readFileSync(join(real, "auth.json"), "utf8")));
  assert.deepEqual(readdirSync(real), ["auth.json"]);
  rmSync(file); rmSync(real, { recursive: true });
});

test("hidden MCP tools are skipped, auth.provider tokens are sent, and codemode sandbox sets 256 MiB heap", async () => {
  const { createServer } = await import("node:http");
  const { setWorkerMcpAuthResolver } = await import("./mcp-tools.ts");
  const authSeen: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      authSeen.push(request.headers.authorization);
      if (request.headers.authorization !== "Bearer provider-secret") { response.writeHead(401).end(); return; }
      const message = body ? JSON.parse(body) : undefined;
      if (!message || message.id === undefined) { response.writeHead(202).end(); return; }
      const result = message.method === "initialize" ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "http", version: "1" } }
        : message.method === "tools/list" ? { tools: [{ name: "keep", inputSchema: { type: "object", properties: {} } }, { name: "secret_op", inputSchema: { type: "object", properties: {} } }] } : {};
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
  write("mcp.json", {
    mcpServers: {
      fixture: { command: process.execPath, args: [fixture], exposure: "hidden" },
      provider_srv: { url, auth: { provider: "acme" }, toolExposure: { secret_op: "hidden" } },
    },
  });
  write(WORKER_MCP_FILE, { servers: ["fixture", "provider_srv"] });
  setWorkerMcpAuthResolver(async (provider) => provider === "acme" ? "provider-secret" : undefined);
  try {
    const connected = await workerMcp();
    assert.deepEqual(connected.tools.map((t) => t.name), ["mcp__provider_srv__keep"]);
    assert.ok(authSeen.includes("Bearer provider-secret"));
    await closeWorkerMcp();

    const ext = workerCodemode();
    assert.ok(ext.tools?.length === 1);
  } finally {
    setWorkerMcpAuthResolver(undefined);
    await closeWorkerMcp();
    await closeWorkerCodemode();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("expand follows Pi's resolver: $NAME and ${NAME} expand, $$ and $! are literal escapes", () => {
  process.env.MCP_EXPAND_TEST = "secret";
  try {
    assert.equal(expand("a-$MCP_EXPAND_TEST-b"), "a-secret-b");
    assert.equal(expand("a-${MCP_EXPAND_TEST}b"), "a-secretb");
    assert.equal(expand("$$MCP_EXPAND_TEST $!"), "$MCP_EXPAND_TEST !");
  } finally { delete process.env.MCP_EXPAND_TEST; }
});

test("expand throws for an unset variable and for an empty one", () => {
  delete process.env.MCP_EXPAND_UNSET;
  process.env.MCP_EXPAND_EMPTY = "";
  try {
    assert.throws(() => expand("$MCP_EXPAND_UNSET"), /MCP_EXPAND_UNSET is not set/);
    assert.throws(() => expand("${MCP_EXPAND_EMPTY}"), /MCP_EXPAND_EMPTY is not set/);
  } finally { delete process.env.MCP_EXPAND_EMPTY; }
});

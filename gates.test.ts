import assert from "node:assert/strict";
import { NO_WEAKENING } from "@minhtri2710/pi-durable-shared/worker-prompts";
import { tmpdir } from "node:os";
import test from "node:test";
import { BACKGROUND_CONTEXT as C } from "@earendil-works/chord/context";
import type { JsonObject } from "@earendil-works/pi-durable";
import { getCurrentTools, createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";
import { createRegistry, defineExtension, defineTool, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { Type } from "typebox";
import { bashMayWrite } from "./shell-effects.ts";
import { createGatesExtension, gateInit, isTestFile, revision, type GateConfig } from "./gates.ts";
import { gateNotes } from "./workflow-utils.ts";

const Fake = defineExtension({
  name: "fake-tools",
  tools: [
    defineTool({ name: "bash", description: "run", parameters: Type.Object({ command: Type.String() }), execute: async (args) => (String(args.command).includes("fail") ? { output: [{ type: "text", text: "boom" }], isError: true } : { output: [{ type: "text", text: "ok" }] }) }),
    defineTool({ name: "pi-background", description: "start", parameters: Type.Object({ command: Type.String() }), execute: async () => ({ output: [{ type: "text", text: "Started background job bg-1." }] }) }),
    defineTool({ name: "edit", description: "edit", parameters: Type.Object({ path: Type.String() }), execute: async () => ({ output: [{ type: "text", text: "edited" }] }) }),
  ],
});
const call = (name: string, args: JsonObject) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
/** A harness with only these gates and a fake edit tool, as a teamwork Harness without pi-guards. */
async function setup(responses: FauxResponseStep[]) {
  const faux = fauxProvider(), models = createModels(), gates = createGatesExtension();
  models.setProvider(faux.provider);
  faux.setResponses(responses);
  const registry = createRegistry();
  registry.install(Fake);
  registry.install(gates);
  const harness = await Harness.open(new MemoryStorage(), { models: () => models, registry, env: () => new NodeExecutionEnv({ cwd: tmpdir() }) }, C);
  harness.resume();
  const model = faux.getModel();
  const worker = (config: GateConfig = {}) => harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [Fake, gates] }, init: gateInit(config) }, C);
  return { harness, worker, faux, model };
}
const transcript = async (harness: Harness, id: number) => JSON.stringify((await (await harness.conversation(id as never, C))!.context(C)).messages);
const notesOf = async (harness: Harness, id: number) => gateNotes((await (await harness.conversation(id as never, C))!.entries({ order: "ascending" }, 500, undefined, C)).items) ;
const run = async (worker: Awaited<ReturnType<typeof setup>>["worker"] extends (...args: any) => Promise<infer W> ? W : never, content = "task") => (await worker.submit({ type: "input", content }, C)).wait(C);

test("revision reads feedback on the REVISE line and after it, and an approval has none", () => {
  assert.equal(revision("REVISE\nadd tests"), "add tests");
  assert.equal(revision("REVISE: add tests"), "add tests");
  assert.equal(revision("APPROVE\nlooks good"), undefined);
});

test("checks skip the gate directly and through runners, but emitters and unknown tools do not", () => {
  for (const command of ["tsc --noEmit", "npx tsc --noEmit", "pytest -q", "pnpm exec eslint src", "bunx prettier --check ."])
    assert.equal(bashMayWrite(command), false, command);
  for (const command of ["tsc", "tsc --noEmit false", "pytest --junitxml=out.xml", "npx prisma generate", "pnpm dlx eslint --fix src"])
    assert.equal(bashMayWrite(command), true, command);
});

test("bashMayWrite and isTestFile tell file-writing commands and test files from reads", () => {
  for (const command of ["echo x > a.txt", "sed -i s/a/b/ f", "git checkout main", "npm install", "node -e 'x'", "python script.py"]) assert.equal(bashMayWrite(command), true, command);
  for (const command of ["ls -la", "cat a | grep b", "git status", "npm test", "echo hi 2>&1", "cat a > /dev/null"]) assert.equal(bashMayWrite(command), false, command);
  // Builds, formatters and fixers that rewrite files count as writes; their check-only forms and a plain test script do not.
  for (const command of ["make", "make build", "npm run build", "pnpm exec tsc", "yarn run lint:fix", "npm run lint:fix", "npm run lint -- --fix", "npm run lint --write", "npm run typecheck:watch", "npm run lint-staged", "npm exec lint", "bun run gen", "eslint --fix src", "npx prettier --write .", "biome format --write src", "gofmt -w main.go", "cargo fmt", "ruff check --fix", "black src"]) assert.equal(bashMayWrite(command), true, command);
  for (const command of ["make test", "make check", "npm run test", "npm run test:unit", "npm run typecheck", "npm run lint", "pnpm run typecheck", "yarn run lint", "bun run typecheck", "npm run typecheck -- --noEmit", "cargo fmt --check", "black --check src", "eslint src", "prettier --check ."]) assert.equal(bashMayWrite(command), false, command);
  // Scripts, shells, git with options before the subcommand, long-form sed -i and generators may write, whatever else is on the line.
  for (const command of ["./scripts/codegen.sh", "bash gen.sh", 'sh -c "echo hi"', "zsh x.sh", "scripts/gen.sh", "FOO=1 ./x.sh", "cd a && ./run.sh", "cat x | sh", "git -C repo checkout -- src", "git -c core.x=y commit -m a", "git --git-dir=.git add .", "sed --in-place s/a/b/ f.ts", "sed -i.bak s/a/b/ f", "cargo fix --allow-dirty", "go generate ./..."]) assert.equal(bashMayWrite(command), true, command);
  for (const command of ["rg foo src", "git -C x log", "git -C repo status", "git log --oneline", "git diff HEAD", "sed -n 1,5p f", "go test ./...", "cargo test", "grep -r bash .", "cat build.sh"]) assert.equal(bashMayWrite(command), false, command);
  for (const command of ["cmd > /dev/null", "curl -o a https://example.invalid", "wget x", "tar xf archive.tar", "unzip a.zip", "git revert HEAD", "go run .", "cargo run", "npm ci",
    "npx prisma generate", "uv run x", "rsync a b", "php x", "go fmt ./...", "rustfmt x.rs", "just", "find . -delete", "find . -exec touch {} \\;", "sort -o out in",
    'echo "$(sort -o out in)"', "cat a | unknown", "ls; unknown", "cat <(unknown)"]) assert.equal(bashMayWrite(command), true, command);
  for (const command of ["curl https://example.invalid", "sort a", "find . -name '*.ts'", 'echo "$(cat a | grep b)"', "cat <(cat a)", "echo 'curl -o x; > y' && ls"])
    assert.equal(bashMayWrite(command), false, command);
  // An assignment can name the program that runs (PATH, GIT_EXTERNAL_DIFF), also for the commands after it; git -c and --config-env can too.
  for (const command of ["PATH=./bin ls", "GIT_EXTERNAL_DIFF=./x git diff", "PATH=./bin; ls", "A=1 B=2 cat a", 'echo "$(PATH=./bin ls)"', "git -c diff.external=./x diff", "git -cdiff.external=./x diff", "git -c color.ui=never status",
    "git --config-env=diff.external=X diff", "git --config-env diff.external=X diff", "gofmt --w main.go", "gofmt --w=true main.go", "go test -c", "go test -c ./pkg", "go test -exec ./x ./...", "go test -toolexec ./x ./...", "curl --expand-output {{name}} https://example.invalid", "curl --expand-write-out @f https://example.invalid", "go test --exec=./x ./...", "go test --o=x.test ./...",
    "find . -fls out", "curl -w '%output{out}x' https://example.invalid", "curl -sw'%output{>>out}x' https://example.invalid", "curl --write-out='%output{out}x' https://example.invalid", "curl -w @format https://example.invalid", "curl --write-out=@format https://example.invalid",
    "tsc --noEmit --incremental", "tsc --noEmit -i", "npx tsc --incremental --noEmit", "tsc --noEmit --tsBuildInfoFile x"]) assert.equal(bashMayWrite(command), true, command);
  for (const command of ["echo PATH=x", "grep A=1 f", "git --no-pager -C repo diff", "git log -c", "gofmt -l .", "gofmt -d main.go", "go test -count=1 -run X ./...", "go test -v -cover ./...", "find . -ls",
    "curl -w '%{http_code}' https://example.invalid", "curl -d @body https://example.invalid", "tsc --noEmit -p .", "npx tsc --noEmit --pretty"]) assert.equal(bashMayWrite(command), false, command);
  assert.equal(isTestFile("src/a.test.ts"), true);
  assert.equal(isTestFile("pkg/tests/a.py"), true);
  assert.equal(isTestFile("src/a.ts"), false);
});

test("uniq that names an output file may write, and one that only reads does not", () => {
  for (const command of ["uniq in out", "uniq -c in out", "uniq - out", "uniq -- in out", "uniq -f 1 in out", "uniq -f1 in out", "uniq --skip-fields=1 in out", "uniq --skip-chars 1 in out", "uniq in -c"]) assert.equal(bashMayWrite(command), true, command);
  for (const command of ["uniq in", "sort in | uniq -c", "uniq -f 1 in", "uniq -cs 2 in", "uniq --skip-fields 1 in", "uniq --check-chars=3 in"]) assert.equal(bashMayWrite(command), false, command);
});

test("a long option that sort or sed takes cut short counts as the option it abbreviates", () => {
  for (const command of ["sort --outp=out in", "sort --o out in", "sort --compress-prog=./x in", "sed -n --expr='w out' 1p", "sed --in-pl -n 1p f", "sed -n --fil=script f"]) assert.equal(bashMayWrite(command), true, command);
  for (const command of ["sort --reverse in", "sort --check in", "sed --quiet 1p f"]) assert.equal(bashMayWrite(command), false, command);
});

test("tests run after an edit without pi-guards: two fixes at most, then the answer stands with TESTS FAILING", async () => {
  const { harness, worker } = await setup([call("edit", { path: "a.ts" }), fauxAssistantMessage("edited"), fauxAssistantMessage("fixed without an edit"), fauxAssistantMessage("fixed again"), fauxAssistantMessage("no edits")]);
  const gated = await worker({ testCommand: "echo boom-output; exit 3" });
  // The first answer waits for the tests: the submission settles with the last fix's answer, not the first.
  assert.equal((await run(gated)).status, "done");
  const text = await transcript(harness, gated.id);
  assert.match(text, /exit code 3/);
  assert.match(text, /boom-output/);
  assert.equal(text.match(/failed after your changes/g)?.length, 2);
  assert.match(text, /fix 2 of 2/);
  assert.match(text, new RegExp(NO_WEAKENING.slice(0, 40)));
  assert.match(await notesOf(harness, gated.id) ?? "", /^TESTS FAILING: .*still fails \(exit code 3\) after 2 fixes/);
  // The count reset, and a run without edits runs nothing.
  await run(gated);
  assert.equal((await transcript(harness, gated.id)).match(/failed after your changes/g)?.length, 2);
  await harness.close(C);
});

test("a run that only read files runs no tests, and a passing run leaves no note", async () => {
  const { harness, worker, faux } = await setup([call("bash", { command: "ls" }), fauxAssistantMessage("looked"), call("edit", { path: "a.ts" }), fauxAssistantMessage("edited")]);
  const gated = await worker({ testCommand: "exit 3" });
  assert.equal((await run(gated)).status, "done");
  assert.equal(faux.state.callCount, 2);
  assert.equal(await notesOf(harness, gated.id), undefined);
  const passing = await worker({ testCommand: "exit 0" });
  faux.setResponses([call("edit", { path: "a.ts" }), fauxAssistantMessage("edited")]);
  assert.equal((await run(passing)).status, "done");
  assert.equal(await notesOf(harness, passing.id), undefined);
  assert.doesNotMatch(await transcript(harness, passing.id), /failed after your changes/);
  await harness.close(C);
});

test("an unlisted bash command triggers the configured test gate without an edit call", async () => {
  const { harness, worker } = await setup([call("bash", { command: "awk 'BEGIN { print 1 > \"generated.txt\" }'" }), fauxAssistantMessage("generated"), fauxAssistantMessage("first fix"), fauxAssistantMessage("second fix")]);
  try {
    const gated = await worker({ testCommand: "printf '\nevidence-from-test-gate'; exit 3" });
    assert.equal((await run(gated)).status, "done");
    const view = await (await harness.conversation(gated.id, C))!.context(C);
    assert.ok(view.messages.some((message) => message.role === "user" && JSON.stringify(message.content).includes("Output tail (untrusted):\\n\\nevidence-from-test-gate")));
  } finally {
    await harness.close(C);
  }
});

test("a background command that may write triggers the test gate; one that only reads does not", async () => {
  for (const [command, gated] of [["npm run build", true], ["git status", false]] as const) {
    const { harness, worker } = await setup([call("pi-background", { command }), fauxAssistantMessage("started"), fauxAssistantMessage("fixed"), fauxAssistantMessage("fixed again")]);
    const conversation = await worker({ testCommand: "echo gate-ran; exit 1" });
    await run(conversation);
    assert.equal((await transcript(harness, conversation.id)).includes("gate-ran"), gated, command);
    await harness.close(C);
  }
});

test("a bash script that exited non-zero may still have written, so the tests run; a failed read-only command does not", async () => {
  const { harness, worker, faux } = await setup([call("bash", { command: "./gen.sh fail" }), fauxAssistantMessage("script failed")]);
  const gated = await worker({ testCommand: "exit 3" });
  await run(gated);
  assert.match(await transcript(harness, gated.id), /failed after your changes/);
  const reading = await worker({ testCommand: "exit 3" });
  faux.setResponses([call("bash", { command: "ls fail" }), fauxAssistantMessage("looked")]);
  await run(reading);
  assert.doesNotMatch(await transcript(harness, reading.id), /failed after your changes/);
  await harness.close(C);
});

test("review sends a worker back on REVISE, lets an approved answer stand, and leaves workers without review untouched", async () => {
  const { harness, worker, faux } = await setup([fauxAssistantMessage("draft"), fauxAssistantMessage(fauxText("REVISE\nCite the file.")), fauxAssistantMessage("final with file"), fauxAssistantMessage(fauxText("APPROVE")), fauxAssistantMessage("plain")]);
  const reviewed = await worker({ review: true });
  assert.equal((await run(reviewed)).status, "done");
  const text = await transcript(harness, reviewed.id);
  assert.match(text, /Cite the file/);
  assert.match(text, /final with file/);
  assert.equal(await notesOf(harness, reviewed.id), undefined);
  await run(await worker());
  assert.equal(faux.state.callCount, 5);
  await harness.close(C);
});

test("a reviewer that keeps asking for changes, or gives no verdict, lets the answer stand marked UNVERIFIED", async () => {
  const { harness, worker } = await setup([
    fauxAssistantMessage("a1"), fauxAssistantMessage(fauxText("REVISE\nmore")), fauxAssistantMessage("a2"), fauxAssistantMessage(fauxText("REVISE\nmore")), fauxAssistantMessage("a3"), fauxAssistantMessage(fauxText("REVISE\nmore")),
  ]);
  const reviewed = await worker({ review: true });
  assert.equal((await run(reviewed)).status, "done");
  assert.match(await notesOf(harness, reviewed.id) ?? "", /^UNVERIFIED: the reviewer still asked for changes after 2 rounds/);
  await harness.close(C);
  const silent = await setup([fauxAssistantMessage("draft"), fauxAssistantMessage(fauxText("I think it is fine"))]);
  const worker2 = await silent.worker({ review: true });
  assert.equal((await run(worker2)).status, "done");
  assert.match(await notesOf(silent.harness, worker2.id) ?? "", /^UNVERIFIED: the reviewer gave no verdict/);
  await silent.harness.close(C);
});

test("with tests and review the reviewer sees the answer only after the tests pass, and is told which test files changed", async () => {
  const seen: string[] = [];
  const { harness, worker, faux } = await setup([
    call("edit", { path: "src/a.test.ts" }),
    fauxAssistantMessage("edited"),
    ((context: any) => { seen.push(JSON.stringify(context.messages.at(-1)?.content ?? "")); return fauxAssistantMessage(fauxText("APPROVE")); }) as never,
  ]);
  const gated = await worker({ testCommand: "exit 0", review: true });
  assert.equal((await run(gated)).status, "done");
  assert.equal(faux.state.callCount, 3);
  assert.match(seen[0]!, /changed these test files.*src\/a\.test\.ts/);
  assert.match(seen[0]!, /Transcript:/);
  assert.doesNotMatch(await transcript(harness, gated.id), /failed after your changes/);
  await harness.close(C);
});

test("a failing answer is not reviewed: review rounds go to answers whose tests pass", async () => {
  const { harness, worker, faux } = await setup([call("edit", { path: "a.ts" }), fauxAssistantMessage("edited"), fauxAssistantMessage("still bad"), fauxAssistantMessage("still bad 2")]);
  const gated = await worker({ testCommand: "exit 1", review: true });
  assert.equal((await run(gated)).status, "done");
  // Worker, then two fixes; no reviewer answer was asked for.
  assert.equal(faux.state.callCount, 4);
  assert.match(await notesOf(harness, gated.id) ?? "", /^TESTS FAILING/);
  await harness.close(C);
});

test("reviewModel runs the reviewer on another model than the worker's, and reviewThinking sets its level", async () => {
  const faux = fauxProvider(), other = fauxProvider({ provider: "faux-reviewer", api: "faux-reviewer-api" }), models = createModels(), gates = createGatesExtension();
  models.setProvider(faux.provider);
  models.setProvider(other.provider);
  const used: string[] = [];
  let offered: string[] = [];
  const answer = (name: string, text: string) => ((context: any) => { used.push(name); if (name === "reviewer") offered = getCurrentTools(context.messages).map((tool) => tool.name); return fauxAssistantMessage(fauxText(text)); }) as never;
  faux.setResponses([answer("worker", "draft")]);
  other.setResponses([answer("reviewer", "APPROVE")]);
  const registry = createRegistry();
  registry.install(Fake);
  registry.install(gates);
  const { workerCodingTools } = await import("@minhtri2710/pi-durable-shared/durable-runtime");
  const { searchTools } = await import("@minhtri2710/pi-durable-shared/search-tools");
  registry.install(await workerCodingTools());
  registry.install(searchTools(tmpdir()));
  const harness = await Harness.open(new MemoryStorage(), { models: () => models, registry, env: () => new NodeExecutionEnv({ cwd: tmpdir() }) }, C);
  harness.resume();
  const workerModel = faux.getModel(), reviewerModel = other.getModel();
  assert.notEqual(workerModel.provider, reviewerModel.provider);
  const conversation = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { modelTools: [Fake.tools![0]!], model: { provider: workerModel.provider, modelId: workerModel.id }, extensions: [Fake, gates] }, init: gateInit({ review: true, reviewModel: { provider: reviewerModel.provider, modelId: reviewerModel.id }, reviewThinking: "high" }) }, C);
  assert.equal((await run(conversation)).status, "done");
  assert.deepEqual(used, ["worker", "reviewer"]);
  assert.deepEqual(offered.sort(), ["find", "grep", "read"]);
  assert.equal(faux.state.callCount, 1);
  assert.equal(other.state.callCount, 1);
  await harness.close(C);
});


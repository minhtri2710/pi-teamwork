# pi-teamwork

Durable one-level Pi task delegation: one-shot tasks, bounded parallel fan-out, and sequential chains. Each worker runs as a `pi-durable` conversation in a session-scoped SQLite database; workflow queues, submissions, worker transcripts, and status survive process restarts.

## Install

```sh
cd ~/Work/pi-extension/pi-teamwork && npm install --legacy-peer-deps
pi install ~/Work/pi-extension/pi-teamwork
```

Pi's local package installer does not install npm dependencies; run `npm install --legacy-peer-deps` in the package directory first. The package registers `teamwork_define_role`, `teamwork_workflow`, `teamwork_status`, and `/teamwork [task|status|cancel]`. Default roles are `scout`, `worker`, and `reviewer`; define session-local roles with an explicit tool allowlist. Worker conversations use the selected Pi model and thinking level with the declared Durable tools; workers do not recursively delegate or launch a child Pi CLI process.

`teamwork_workflow` accepts `{ mode: "single" | "parallel" | "chain", tasks: [{ role, task }] }`. `single` requires exactly one task. Parallel work is bounded to four concurrent workers and eight active task slots; a chain occupies one slot regardless of its length. `chain` passes prior text to the next role. `review: true` and `testCommand` turn on review and test-after-edit loops for the workflow's workers; they need the optional [pi-guards](https://github.com/minhtri2710/pi-guards) extension and are refused without it. With that extension installed, risky worker `bash` calls and flagged `edit` or `write` calls park until answered in Pi's prompt, the teamwork pane, `/guards-approve` or `/guards-deny`. Worker output is untrusted. If a tool call is interrupted, its durable workflow continues; `/teamwork cancel` requests cancellation. Tests run with `npm test`.

## Watching workflows

While tasks run or wait, the status bar shows `teamwork [N approval · ]M running[ · queued] · /teamwork`. A checklist above the prompt lists each running workflow's tasks (`✓` done, `●` running, `!` awaiting approval, `○` pending, `✗`/`–` failed or aborted) with an `N/M done` header, at most seven lines (`⋮ N more` for the rest), and hides once no workflow runs. `/teamwork` with no argument opens a pane in interactive mode: the latest ten workflows and any older one still running, each task's status, last tool call and activity, and parked commands. Both follow changes as they commit, with no polling; only the selected workflow's transcript detail refreshes every five seconds. In the pane, the select up/down keys choose a workflow, page up/down scroll its detail, `d` denies the selected workflow's oldest parked command, shown on one line above the keys, and `a` shows that whole command in place of the detail and allows it on `y` once its end has been on screen, while any other key goes back (with pi-guards; while the pane is open pi-guards opens no prompt for teamwork's calls, so the pane keeps the keyboard, and asks again once it closes), `x` then `y` cancels the workflow, and the cancel key closes; the hint line shows your configured keys. Outside interactive mode, `/teamwork` prints the status as `/teamwork status` does.

## Limits

Requires a selected Pi model and the `pi-durable` Node SQLite backend. Persisted session runtime files are stored in the Pi session directory with owner-only permissions. In-memory Pi sessions use in-memory Durable storage and do not survive process exit. One process may own a given persisted session database at a time; a lock held by a live process fails closed, and a lock left by a process that has exited is reclaimed on the next open. A tool call or command that first opens the runtime while the session shuts down fails with `Durable runtime closed while opening`.

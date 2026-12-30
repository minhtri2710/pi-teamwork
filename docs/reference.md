# pi-teamwork reference

For people who already use pi-teamwork and want the details. New here? Start with the [README](../README.md).

- [Words used here](#words-used-here)
- [Commands](#commands)
- [Starting a project](#starting-a-project)
- [Kinds of project](#kinds-of-project)
- [How a project runs](#how-a-project-runs)
- [How milestones are checked](#how-milestones-are-checked)
- [When a project stops](#when-a-project-stops)
- [Small jobs without a project](#small-jobs-without-a-project)
- [Roles](#roles)
- [Checking a small job](#checking-a-small-job)
- [Which files a worker may change](#which-files-a-worker-may-change)
- [Branches and folders](#branches-and-folders)
- [Models](#models)
- [Watching the work](#watching-the-work)
- [Tools, MCP servers and project rules](#tools-mcp-servers-and-project-rules)
- [Tools Pi calls](#tools-pi-calls)
- [Limits and storage](#limits-and-storage)
- [Working on pi-teamwork](#working-on-pi-teamwork)

## Words used here

- **Project**: a goal with an approved request, run by its own team.
- **Orchestrator**: the agent that runs a project. It plans, hands out work and checks reports. It is given no tools for editing files.
- **Milestone**: one step of a project, with a goal that can be checked.
- **Worker**: an agent with its own conversation that does one task. "Worker" is also the name of the role that writes code.
- **Workflow**: one to eight tasks started together. The pane and the reports call every batch of work a workflow.
- **Role**: the instructions and tools a worker starts with, such as `explorer` or `critic`.
- **Gate**: a check by a separate agent that a milestone must pass.

## Commands

| Command | Effect |
| --- | --- |
| `/teamwork <goal>` | Starts the questions for a new project |
| `/teamwork` | Opens the pane; without the interactive screen, prints the status |
| `/teamwork status` | Prints projects, workflows and the session's latest run records |
| `/teamwork projects` | Lists every project, archived ones too |
| `/teamwork approve <name>` | Approves a draft and starts it |
| `/teamwork stop <name>` | Stops a project; its files stay |
| `/teamwork resume <name> [note]` | Continues a blocked, failed or stopped project; the note tells the team what you decided |
| `/teamwork archive <name>` | Hides a done, failed or stopped project from the status and the pane |
| `/teamwork cancel` | Cancels every workflow that is running, those of projects included. The project itself goes on; use `stop` to end it |

Pi reaches the teamwork tools through code mode or tool search, Pi tools that are both off by default. Turn one on with `"defaultTools": ["+codemode"]` or `"+tool_search"` in Pi's settings. Pi also turns code mode on by itself for some MCP servers.

## Starting a project

![The request dialog with Approve and Revise](images/request.png)

After `/teamwork <goal>`, Pi asks about:

- the purpose: demo, production, evaluation or exploration;
- who it is for;
- the requirements, each with one check: tests, a benchmark, or a rubric another agent judges;
- the conditions for accepting the result;
- shortcuts you do not want.

If the work needs building, testing or outside tools, Pi first looks at what your computer has. It then asks for missing permissions together with the other questions.

The answers become `.teamwork/<session>/<name>/request.md` in your folder. Each Pi session has its own directory so projects with the same name do not share files. **Approve** starts the project on the model you have selected. **Revise** opens an editor for your changes, and Pi proposes the request again. If you close the dialog, or Pi has no screen, the project stays a draft until you run `/teamwork approve <name>`. If the draft changes while its approval dialog is open, review the latest request before approving it.

A project starts and resumes only on the text you approved. If you edit `request.md` after that, it does neither: delete the file, and the approved text is written again, or have Pi propose the changed request under another name.

### Shortcuts you can rule out

What you rule out sets the project's *integrity mode*, the rule its work is judged by. Made-up results and code that only pretends to work are never allowed.

| You rule out | Mode | What else is not allowed |
| --- | --- | --- |
| Nothing | `development` | Nothing |
| Copying core logic from open source, handing core work to outside tools, or reading the tests to guess the answers | `demo` | All three |
| Ready-made libraries | `benchmark` | All three, and any library beyond the language's own |

## Kinds of project

Pi picks the kind from your goal and names it during the questions, so you can correct it.

| Kind | For | How it differs |
| --- | --- | --- |
| `general` | Most software work and research | Several milestones; workers can run at the same time |
| `iterative` | One small, contained change | One milestone, and one writing task per workflow |
| `review` | A paper, proposal or design document | Writes `.teamwork/<session>/<name>/review.md` |
| `math` | A proof or a bound | Writes `.teamwork/<session>/<name>/proof.md` |
| `math-large` | A hard proof, only when you ask for a very large team | Several provers compete and judges keep the best half each round, for up to three rounds per milestone |

## How a project runs

The orchestrator writes a plan of 1 to 12 milestones that together cover every requirement. It works on one milestone at a time, with one workflow running at a time. It is told to verify what workers report.

When a milestone passes, a fresh orchestrator takes the next one. It starts from the files in `.teamwork/<session>/<name>/`:

- `request.md`: what you approved;
- `plan.md`: the milestones;
- `progress.md`: what was delivered, the evidence and each round of checks.

`.teamwork/` is kept out of git through the repository's own `info/exclude` file. Your `.gitignore` is not touched. When the line is still missing and that file, a folder above it or `.git` itself is a symbolic link, teamwork does not add it: the proposal or task fails and names the link. From a linked worktree a main `.git` that is a link is not noticed, since git gives the real folder there; links inside that folder still are.

Teamwork does not write these three files through a symbolic link, at the file or at a folder above it inside your folder. It names the link instead, before it stores a plan or a submission or acts on a verdict that the project would go on from. Any other error that keeps `plan.md` or `progress.md` from being written stops these in the same way. Remove the cause, then try again; a project that failed on it goes on with `/teamwork resume`. A project that ends still tells you, and the message says that its files could not be updated and names the link. When you have deleted `progress.md` or its folder by then, the message says that it is gone, and teamwork does not make it again.

Git itself writes through links in the `.git` folder, so teamwork looks for them first. With a link where a snapshot would go, it takes none: a later round of checks gets no diff, and the report of a workflow that did not finish names the link. With a link where a new branch or worktree would be recorded, the workflow does not start.

## How milestones are checked

The gates run at the same time and do not see each other's answers.

| Kind of project | Gates |
| --- | --- |
| `general`, `iterative` | `critic`, `challenger`, `auditor` |
| `review` | `critic`, `auditor` |
| `math`, `math-large` | `verifier`, `critic`, `auditor` |

A gate that fails to run, or gives no clear verdict, counts as a fail. A failed round goes back to the orchestrator, which has the findings fixed and submits again. In a git repository, all gates run again if the files changed since the last round; if not, only those that failed do. Without a Git snapshot, or when the deliverable is an ignored review or proof file, all gates run again because the snapshot cannot establish that the work stayed the same.

After the last milestone, the **Success Auditor** checks every requirement and acceptance condition once more. Only its pass makes the project done. Give each item one status directly after its ID (`R1: PASS` or `R1: FAIL`), followed by evidence. Put the final `VERDICT: PASS` or `VERDICT: FAIL` on its own line. Trailing sentence punctuation is allowed (for example, `VERDICT: PASS.`); ambiguous statuses do not pass.

A milestone gets three rounds, the Success Auditor's included. After the third failure the project fails.

In a git repository, each submission is saved as a snapshot so later rounds can see what changed. Your branch and staged files are not touched. To delete all snapshots once you no longer need them:

```sh
git for-each-ref --format='%(refname)' refs/teamwork | xargs -n1 git update-ref -d
```

## When a project stops

- **Blocked**: it needs something from you. Pi shows the reason and asks you. Decide in the chat, or run `/teamwork resume <name> [note]`. After a decision in the chat, Pi shows you the project's name and the whole note its orchestrator will follow, and resumes only if you confirm. Without a screen to ask on, only the command resumes a project.
- **Failed**: a milestone used all its rounds, the goal cannot be reached, or the orchestrator stopped working. `/teamwork resume` continues it.
- **Stopped**: you stopped it.

A resumed project keeps its finished milestones, uses the model you have selected now, and gets three more rounds for the current milestone. Select another model first if the old one ran into a limit. The new orchestrator reads why the project stopped in a separate message marked as untrusted; only your note counts for pi-guards as what you want.

If a workflow fails or is cancelled, its report lists files that changed since launch and are still uncommitted. It also names files you had not committed before the launch that changed since and are now clean: a worker may have committed, reverted or stashed your edits. Without a launch snapshot, it cannot exclude pre-existing changes.

## Small jobs without a project

Ask Pi in plain words to use teamwork. It starts a workflow in one of three ways:

- **single**: one task;
- **parallel**: up to eight tasks at the same time;
- **chain**: tasks one after the other, each given the results so far. They arrive as a separate message marked as untrusted, which pi-guards does not read as what you want.

Four workers run at once and the rest wait. Up to eight tasks can be running or waiting; a chain counts as one.

A workflow can run in the background, and its result then arrives as a message. If Pi closes before adding the result to the session, teamwork tries again when you reopen it. You can ask Pi to send a follow-up to a worker that has finished; it still knows its earlier conversation. You can also ask to read a worker's conversation.

In a parallel workflow the workers can write to each other while they run. Gates cannot.

### Moving to another branch with `/tree`

Workers and projects keep running when you move to another branch, but what they report enters the conversation only on the branch they were started on, or on one that continues from that point. Until you go back, it waits, also after Pi is closed and reopened:

- Pi tells you when a workflow's result, a project's end or its question starts to wait, and the status bar counts these. Failed gate rounds and finished milestones wait without a notice; `/teamwork status` shows how far a project is.
- Go back with `/tree` and what waited arrives, a project's reports in the order they happened. It may start a turn.
- Or ask Pi to read a workflow's result where you are. The result still arrives on its own branch later.

A project that needs your decision shows its question at once on any branch. Go back to answer it, or run `/teamwork resume <name> [note]` from where you are; its reports still go to the first branch, without the question you answered. When Pi resumes a project after a decision in the chat, its reports move to that chat's branch.

If you make several branches after the launch, the first one you are on when the result is ready gets it. If you use `/tree` at the very moment a result arrives, Pi may still start its turn on the branch you move to.

## Roles

| Role | What it does | Can edit files |
| --- | --- | --- |
| `explorer` | Reads the code and reports what it finds | No |
| `worker` | Makes a change and tests it | Yes |
| `critic` | Judges whether a change solves the problem | No |
| `challenger` | Tries to break a change with its own tests | Only in its scratch folder |
| `auditor` | Re-runs claimed commands and compares the results | No |
| `reviewer` | Reviews a document from one angle | No |
| `synthesizer` | Merges several reviews into one | Yes |
| `prover` | Writes a proof step by step | Yes |
| `verifier` | Checks a proof and looks for counterexamples | Only in its scratch folder |
| `judge` | Ranks competing proofs | No |

Every role can also run shell commands. For roles that cannot edit, only their instructions keep a command from changing files.

You can ask Pi to define another role for the session, with its own instructions, tools and model. It gets only `read` unless you name more tools. The built-in names cannot be reused.

## Checking a small job

Projects have their gates. For a small job you can ask for one or both of these:

- **A test command** (`testCommand`). It runs after a worker changed files or ran a shell command that may write, in the background (`pi-background`) too. It does not wait for a background command that is still running. Unknown commands count as possible writes; recognized reads and check-only commands do not. A command after an assignment (`NAME=value command`) and git with `-c` or `--config-env` always count, as either can make a read run another program. A test script run through a recognized check command such as `npm test` does not by itself trigger the gate, even if the script writes files. If it fails, the worker is sent back.
- **A review** (`review`). A separate reviewer reads the answer and can send the worker back. It uses the worker's model unless you name another (`reviewModel`), which makes the check more independent.

Each can send a worker back twice. An answer that still does not pass is kept and marked `TESTS FAILING` or `UNVERIFIED` in the report.

## Which files a worker may change

A task can list the files and folders it owns (`owns`), up to 100. A folder ends in `/`. Paths must lie inside the working folder, without wildcards. On a case-insensitive filesystem, changing the capitalization does not make a path a separate ownership claim.

- **Editing tools** are blocked outside the owned paths. Links are followed, so the file that would really change is what counts.
- **Shell commands and scripts** cannot be blocked this way. They are checked afterwards: a changed file that nobody in the workflow owns is named in the report. The change is not undone. Files git ignores, and folders outside git, are not checked.
- **Background commands** (`pi-background`) can write after the check, so a task with owned paths, or one limited to its scratch folder, may start only recognized reads and check-only commands there. The worker is told to run anything else as an ordinary shell command.
- **Parallel tasks** may not own overlapping paths, even through symlinks. Such a workflow is refused before it starts.

Without `owns`, a task may edit anything, except `challenger` and `verifier`, which may edit only in their scratch folder.

Every task has a scratch folder, `.teamwork/scratch/<workflow>-<number>/`, for notes and helper scripts. It is not made through a symbolic link: the task fails and names the link.

## Branches and folders

Workers share your folder unless they could overwrite each other. In a parallel workflow, if two or more tasks can edit files and at least one of them has no `owns`, each gets its own *worktree*: a second checkout of your repository on its own branch. You can also ask for worktrees, or for none.

A worktree is in `.pi/worktrees/teamwork/` in your repository, on a branch that starts with `teamwork/`. It starts from your latest commit, so uncommitted changes are not in it. The repository needs at least one commit.

Worktrees stay after the run, and the report names them. Ask Pi to merge them, or do it yourself, then remove them:

```sh
git worktree remove <path>
git branch -d <branch>
```

## Models

Workers use the model and thinking level you have selected in Pi, unless a task or its role names others. A model that is unknown, or that you are not signed in to, is refused before anything starts.

With [pi-utils](https://github.com/minhtri2710/pi-utils) you can list models by difficulty, easy, medium and hard, in named presets. A level uses the active preset, and the same level of the next preset while all its models are out of quota or not signed in. Then:

- a task, a role or a project's gate can ask for a level instead of a model;
- a worker or orchestrator whose model hits a rate limit, a quota or an overload moves to another model of a level that lists it.

Without another model, a small job fails and a project becomes blocked.

## Watching the work

![The teamwork pane](images/pane.png)

The list above the prompt appears while something runs, with at most seven lines.

![The list above the prompt](images/checklist.png)

| Mark | Meaning |
| --- | --- |
| `●` | Running |
| `✓` | Done |
| `○` | Waiting its turn |
| `!` | Waiting for you |
| `✗` | Failed |
| `–` | Stopped |

The pane lists the latest ten projects, with their workflows under them, and the latest ten workflows. Anything older that still runs is listed too. The lower part shows the selected one: milestones, workers, each worker's model and its last tool call. A project's row also shows, and answers, the commands its orchestrator waits to run.

| Key | What it does |
| --- | --- |
| Arrow keys | Choose a row |
| Page up, page down | Scroll the details |
| `x`, then `y` | Cancel the workflow, or stop the project |
| `a` | Show the whole waiting command; `y` then allows it, once you have seen its end |
| `d` | Deny the waiting command |
| Escape | Close |

`a` and `d` work only with [pi-guards](https://github.com/minhtri2710/pi-guards) installed.

## Tools, MCP servers and project rules

A task can be given its own list of tools in place of its role's.

**MCP servers.** Workers can use the servers in `~/.pi/agent/mcp.json`, but only the tools a role or task names: `mcp__docs__search`, or `mcp__docs__*` for a whole server. Set `"workers": false` on a server to keep it away from workers. A server that needs a sign-in cannot be used until you run `pi mcp login <server>`.

**Code mode.** Workers have it when Pi's `defaultTools` setting turns it on.

**Project rules.** Workers get your `AGENTS.md` or `CLAUDE.md` files: the one in Pi's agent folder and those from the top folder down to the working folder. Together they are cut to 20,000 characters.

**Approvals.** With pi-guards installed, a worker's risky commands and flagged edits wait for you, unless a judge you set up in pi-guards clears them. Its MCP calls run without a question, unless an `mcp__` rule of yours blocks them or asks about them. The judge reads the worker's task and your note on a resumed project as what you want, not text other agents wrote. A compaction summary may repeat such text, so it does not count either. The judge sees only the words of the newest 200 entries of the worker's history, up to about 6,000 characters, so in a long run the task or note can drop out of them, and more calls wait for you.

## Tools Pi calls

You ask in plain words; these are the tools Pi uses for you.

| Tool | What it does |
| --- | --- |
| `teamwork_workflow` | Starts tasks |
| `teamwork_send` | Sends a follow-up to a finished worker |
| `teamwork_status` | Shows the projects and running workflows, the commands that wait for approval, and the results waiting on another branch |
| `teamwork_transcript` | Reads a worker's conversation |
| `teamwork_define_role` | Defines a role for this session |
| `teamwork_project` | Proposes a project for you to approve |
| `teamwork_project_resume` | Continues a project after you decided; asks you to confirm |

## Limits and storage

- 4 workers at once, 8 tasks running or waiting.
- 1 to 20 requirements, 1 to 20 acceptance conditions and 1 to 12 milestones per project.
- A project name has up to 48 characters: `a-z`, `0-9` and `-`.
- The latest 50 workflows are kept; older finished ones are dropped.
- A report is cut at 2,000 lines or 50 KB.

Projects belong to the Pi session they were started in. They are stored in a database next to the session file, readable only by your user. One Pi process at a time can use it. When you reopen a session, teamwork rebuilds plan.md and progress.md for approved and started projects before sending pending notices. If it cannot write them for a project, it names that project and goes on with the rest. It skips archived projects, and does not bring back the folder of a finished, failed or stopped project that you deleted. `/reload` does not interrupt running workers. If the reload turned pi-teamwork off, its workers are closed after a minute; their work stays stored and goes on when you turn it on again. With `pi --no-session` nothing survives closing Pi, except the files in your folder.

## Working on pi-teamwork

```sh
git clone https://github.com/minhtri2710/pi-teamwork
cd pi-teamwork
npm install --legacy-peer-deps
npm run typecheck
npm test
pi install .
```

Pi loads a local folder as it is and does not install its npm packages, so `npm install` comes first.

Shared code comes from [@minhtri2710/pi-durable-shared](https://www.npmjs.com/package/@minhtri2710/pi-durable-shared). To try a local copy of it, run `npm install --legacy-peer-deps --no-save --install-links ../pi-durable-shared`.

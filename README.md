# pi-teamwork

pi-teamwork lets Pi carry a whole project from a goal to checked work. You agree on what you want, then a team of agents plans, builds and checks it while you do something else.

![The teamwork pane: a project with three milestones, one passed, and the agents working on the second](docs/images/pane.png)

## What you can do with it

- **Agree on the goal first.** Pi asks what matters to you and how each requirement will be checked. The project starts only after you approve the written request.
- **Let it run on its own.** An agent called the *orchestrator* splits the project into *milestones*, steps that are checked one at a time, and hands the work to other agents, the *workers*.
- **Have every step checked.** Separate agents review each milestone and re-run its tests. If one of them objects, the work goes back to be fixed.
- **Be asked when it matters.** If the project needs something only you can allow, such as a download, it asks.
- **Use it for small jobs too.** Ask Pi to send out one worker or several, without a project.

## Install

You need Pi 1.11 or newer, Node 22.18 or newer, and a model you are signed in to.

```sh
pi install https://github.com/minhtri2710/pi-teamwork
```

Then turn on Pi's code mode, which Pi uses to reach the teamwork tools. It is off by default. Add this to `~/.pi/agent/settings.json`, or add `"+codemode"` to the list if you already have one:

```json
{ "defaultTools": ["+codemode"] }
```

Restart Pi.

## Your first project

Open Pi in the git repository you want to work on, and type:

```text
/teamwork Let people import their recipes from a CSV file
```

Answer Pi's questions. It then shows you the request:

![The request: the objective, three requirements with their checks, and the choices Approve and Revise](docs/images/request.png)

Choose **Approve** to start, or **Revise** to say what should change. While the team works, a list above the prompt shows who is doing what:

![The list above the prompt: the project, its current milestone and three workers](docs/images/checklist.png)

Pi tells you when a milestone is done, a check fails or the project ends.

For a small job, just ask: "Use teamwork to have two explorers find out why the import is slow."

## Commands and keys

| Type or press | What it does |
| --- | --- |
| `/teamwork <goal>` | Start a project |
| `/teamwork` | Open the pane with your projects and workers |
| `/teamwork stop <name>` | Stop a project and keep its work |
| `/teamwork resume <name> [note]` | Continue a stopped, blocked or failed project |
| `/teamwork cancel` | Cancel all running workers |
| arrow keys | In the pane: choose a project or job |
| `x`, then `y` | In the pane: stop the selected one |

## Good to know

- **Workers act with your permissions.** They can run commands and change files without asking. Install [pi-guards](https://github.com/minhtri2710/pi-guards) to be asked before risky ones.
- **Workers may change the folder you are in.** Commit your own changes first, and review theirs.
- **A project uses a lot of your model quota.** Up to four workers run at once, and you see no cost estimate beforehand.
- **A project can fail.** Each milestone gets three rounds of checks. `/teamwork resume` gives it three more.
- **Work stops when Pi closes.** Open the same session again and it carries on.

Everything else, such as limiting which files a worker may edit, is in the [reference](docs/reference.md).

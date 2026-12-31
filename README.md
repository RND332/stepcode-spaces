# Step Code Spaces

**Status:** V1 implemented.

Step Code Spaces is a planned Step Code plugin for **StepUp Hackathon 2026** (Build for Step Code track). It adds named workspace profiles ("spaces") so developers can switch their active workspace instructions and skills with one command.

## Idea

Step Code users work across different projects and roles, and each context needs a different set of resources. V1 focuses on `AGENTS.md` instructions and skills. Prompt templates, installed plugins, and MCP servers are later milestones.

Step Code Spaces makes those bundles reusable profiles such as `frontend`, `backend`, or `research`. Each workspace directory owns its own SPACE catalog, so the same profile name can exist independently in `work/` and `personal/`. `/space` suggests names from the current workspace. Starting a session in a trusted workspace selects that workspace's default SPACE and verifies it on the first agent turn or through `/space status`.

The first SPACE created in a workspace becomes its default when no default exists. Creation sets the default but does not activate it. `/space create` accepts explicit source paths or opens an interactive `AGENTS.md` editor and skill picker. Source files are copied into the SPACE.

Each V1 space bundles:

- its own `AGENTS.md`
- a distinct set of skills

Switch the active space with a command such as `/space frontend`, or let **Step 5** create and activate a profile for the task through an agent tool (`create_profile`) that records the space's `AGENTS.md` and skills.

Agent-created and agent-activated SPACEs require detailed confirmation. `AGENTS.md` content edits hot reload on the next turn. Skill content edits require `/space retry` or `/reload`.

## Step 5 role

Step 5 powers the core decision: given a repository or a plain-language goal, it selects or creates the right workspace profile and queues activation. A later turn uses `space_status` or `/space status` to verify the active setup. Manual `/space` switching remains the baseline for comparison.

## Target result (by Jan 6, 2027)

One command or one agent request switches Step Code's active `AGENTS.md` and skills to match the current task, and switching back restores the previous configuration. Plugin and MCP profiles remain future work until the host exposes a supported per-session API.

## Track

Build for Step Code. V1 ships as the native Step package `stepcode-spaces` version `0.1.0`, installed at user scope.

The repository contains the specification and implementation source. See `SPEC.md` for the full V1 contract.

## Install

Install the native package at user scope so it loads before project trust is resolved.

```bash
step install /absolute/path/to/stepcode-spaces
```

## Try

Create a SPACE from an instruction file and a skills directory.

```text
/space create frontend --agents ./AGENTS.md --skills ./skills --name Frontend
/space frontend
/space status
```

Run `/space` without arguments to open the current workspace selector. Run `/space fro` to see argument suggestions.

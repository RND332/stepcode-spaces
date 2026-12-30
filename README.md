# Step Code Spaces

**Status:** Hackathon application placeholder — implementation starts after acceptance.

Step Code Spaces is a planned Step Code plugin for **StepUp Hackathon 2026** (Build for Step Code track). It adds named workspace profiles ("spaces") so developers can switch their entire Step Code toolset with one command.

## Idea

Step Code users work across different projects and roles, and each context needs a different set of resources: skills, installed plugins (including marketplace plugins), and MCP servers. Switching currently means manually enabling, disabling, and reconfiguring those pieces.

Step Code Spaces makes those bundles reusable profiles such as `frontend`, `backend`, or `research`. Each space bundles:

- skills and prompt templates
- installed plugins to enable or disable
- MCP servers to connect

Switch the active space with a command such as `/space frontend`, or let **Step 5** create and activate a profile for the task through an agent tool (`create_profile`) that records the space's skills, plugins, and MCP servers.

## Step 5 role

Step 5 powers the core decision: given a repository or a plain-language goal, it selects or creates the right workspace profile, activates it, and verifies the active setup. Manual `/space` switching remains the baseline for comparison.

## Target result (by Jan 6, 2027)

One command or one agent request switches Step Code's active skills, plugins, and MCP servers to match the current task, and switching back restores the previous configuration.

## Track

Build for Step Code — developer tools must be Step Code plugins. This project is planned as a Step Code plugin/package.

The repository is intentionally README-only while the application is under review; source code will be added if accepted.

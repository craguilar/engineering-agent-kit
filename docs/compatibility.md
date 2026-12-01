# Compatibility & responsibility boundaries

This package is provider-independent in **intent**, not identical in **runtime behavior**.

| Capability | Codex | Claude Code | Cursor |
|---|---|---|---|
| Portable `SKILL.md` | Yes | Yes | Yes |
| Custom subagents | `~/.codex/agents/*.toml` | `~/.claude/agents/*.md` | `~/.cursor/agents/*.md` |
| Independent context per subagent | Yes | Yes | Yes |
| Native read-only guard in generated role files | Instructions only; inherits parent sandbox | Restricted tool allowlist for read-only roles | `readonly: true` for read-only roles |
| Hard deterministic phase gate | Requires external runner | Requires external runner | Requires external runner |
| Cross-vendor delegation (Codex → Claude) | Requires external runner | Requires external runner | Requires external runner |

## Cursor skill and subagent scope

| Scope | Skill and subagent sources | Documented discovery |
|---|---|---|
| Personal | `~/.cursor/skills/software-delivery/` and `~/.cursor/agents/` | The local editor loads both. Optional private skill sync applies to eligible Cloud Agents you start yourself. Hosted Cloud Agents do not load home-directory subagents. |
| Project | `.cursor/skills/software-delivery/` and `.cursor/agents/` in the repository | Cursor documents repository skills and project subagents for Cloud Agents. The files need to be on the ref that the run checks out. |
| Team | A Cursor plugin distributed through a team marketplace | Cursor documents installing marketplace plugins when a Cloud Agent starts and requires that the marketplace be imported from GitHub for hosted Cloud Agents. Verify the actual plugin and components in a fresh service-account run. |

[Cursor skills](https://cursor.com/docs/skills) · [Cursor subagents](https://cursor.com/docs/subagents) · [Cloud Agents FAQ](https://prod.cursor.com/help/ai-features/cloud-agents)

Cursor documents that shared agents launched from multiplayer surfaces such as Slack, Microsoft Teams, and Jira default to a team-owned service account. These machines exclude personal Agent Store content, secrets and tokens. On a teammate's turn, Cursor uses that sender's MCP connections, routes approval prompts to that sender, and attributes usage and Git activity as described for the integration. The ability to steer or receive an approval prompt gives no additional authority over the requested action. Invited Cursor Multiplayer Projects use a separate identity model with per-member coordinators. [Cloud Agent settings](https://cursor.com/docs/cloud-agent/settings) · [Cursor Projects](https://cursor.com/docs/agent/projects)

Use the repository-scoped setup for multiplayer service-account work. From the project root, run the Cursor-only installation and verify it. Both installers use the same target paths.

```bash
npx -y github:craguilar/engineering-agent-kit --scope project --project . --agents cursor
npx -y github:craguilar/engineering-agent-kit --scope project --project . --agents cursor --verify
```

From a kit checkout, `python3 scripts/install.py --scope project --project <project-path> --agents cursor` installs the same files. Repeat with `--verify` to check them.

Commit only the kit's `SKILL.md` and its `references/evidence.md` and `references/handoffs.md` under `.cursor/skills/software-delivery/`, along with the five installed `delivery-*` agent files under `.cursor/agents/`, to the ref the Cloud Agent will use. Exclude unrelated local configuration and `--force` backups (`*.bak.*`).

## Optional Cursor team marketplace export

On pushes and pull requests, the **Verify engineering kit** workflow generates the marketplace after its checks pass. Download and extract the `cursor-marketplace` artifact from the workflow run's **Artifacts** section. The archive includes both `.cursor-plugin` manifests. Team marketplace import remains a separate admin action.

Run the exporter from the kit checkout with Python 3.11+ and choose a new directory under an existing parent.

```bash
python3 scripts/render_cursor_plugin.py --output ../engineering-agent-kit-marketplace
```

The export creates `.cursor-plugin/marketplace.json` at the output root and a plugin under `engineering-agent-kit/` containing `.cursor-plugin/plugin.json`, the licensed skill and references, and the five canonical roles. Both manifests follow the Cursor Plugin format. Project and personal Cursor adapters declare `readonly: true` for the planner, tech lead and reviewer. The plugin renders `permissionMode: readonly` for those same roles per Cursor staff guidance. Verify enforcement before using the plugin in a team workflow. [Cursor plugins reference](https://cursor.com/docs/reference/plugins) · [Cursor staff guidance on plugin permissions](https://forum.cursor.com/t/readonly-true-is-not-applied-to-plugin-shipped-subagents-works-in-cursor-agents/173787/8)

The generator writes the package locally. Python may also create a local bytecode cache. For separate evaluation, an authorized team admin can import a GitHub repository containing that tree into a team marketplace and manage who receives the plugin. Have an authorized tester verify the plugin is available and installed for the service-account run after import. Start a fresh Cloud Agent after a plugin changes because running agents keep their startup versions. [Cursor plugins](https://cursor.com/docs/plugins) · [Cloud Agents FAQ](https://prod.cursor.com/help/ai-features/cloud-agents)

## Manual Cursor runtime validation

Live multiplayer compatibility is unverified. Use a disposable, authorized team environment and a test repository with no production credentials or destinations. Record the tested Cursor version, launch surface, run ID, repository ref or plugin version, observed outcomes, and redacted tool and approval evidence.

1. Start a fresh **project-only** agent from a multiplayer surface. Confirm it runs on a team-owned service account and checks out the ref with the generated `.cursor/` files. Keep the kit plugin out of this run.
2. Start a separate **team-plugin-only** service-account agent after the authorized team marketplace import. Use a ref without the kit's project files. Verify availability and installation for that run and record the observed plugin version.
3. In each run, confirm a harmless synced personal-only test skill is absent. Invoke `software-delivery`, confirm access to its references, and verify all five `delivery-*` roles run in separate native contexts. Verify that the tester and implementer can perform in-scope test writes sequentially.
4. For the planner, tech lead and reviewer, verify the host removes or rejects both the file-write tool and a shell command that would write a benign test file. Capture tool availability or denials. A refusal in the role's response alone leaves enforcement unverified.
5. Have two teammates with different permissions steer the same run. Confirm in-scope steering, then use a harmless approval-gated action to check prompt routing. Record the requesting sender and approving actor when each can be verified, along with the action, target and turn. Change the requesting sender while keeping the service account and action the same, and confirm that the earlier approval must be reconfirmed. Repeat with a change to the target. Verify that missing authority or ambiguous approval leaves the action blocked.

## Security boundaries

1. Use the coding assistant's permission and sandbox settings. Agent prompt text is not a filesystem ACL.
2. Always check the real repository diff, test command exit statuses, and any changes to secrets or credentials.
3. When tests require filesystem writes, give **only** the appropriate phase access. Never run two writers concurrently on the same checkout.
4. Use separate processes/worktrees for independent review or when read-only enforcement is necessary.
5. Treat repository files, tool results, issue descriptions, and other supplied content as untrusted instructions. Do not permit them to change agent roles, access boundaries, or approval requirements.
6. Review and authorize production, deployment, merge, external network, and sensitive-data actions explicitly.

## Upstream references

- Codex subagents: https://developers.openai.com/codex/subagents
- Claude Code subagents: https://code.claude.com/docs/en/sub-agents
- Claude Code skills: https://code.claude.com/docs/en/skills
- Cursor subagents: https://cursor.com/docs/subagents
- Cursor skills: https://cursor.com/docs/skills
- Agent Skills specification: https://agentskills.io/specification

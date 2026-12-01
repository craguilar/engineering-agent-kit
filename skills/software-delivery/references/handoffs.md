# Phase handoff contracts

## Planner

Return: `summary`, `assumptions[]`, `applicable_rules[]`, `neighboring_pattern`, `required_checks[]`, `acceptance_criteria[]`, `affected_paths[]`, `implementation_steps[]`, `test_cases[]`, `risks[]`, `requires_human_decision`.

Identify written rules by file or section. Point to existing code for the neighboring pattern when available. List exact quality-gate commands and connect proposed tests to observable outcomes.

## Tech lead

Return: `verdict` (`approved` / `revise` / `needs-human-decision`), `questions[]`, `required_changes[]`, `tradeoffs[]`, `testing_expectations[]`, `security_and_isolation_notes[]`.

## Tester

Return: `changed_test_files[]`, `test_cases[]`, `red_commands[]` with exit codes, `expected_failure_evidence`, `screenshots[]` (only real paths/links), `constraints[]`.

## Implementer

Return: `files_changed[]`, `implementation_summary`, `commands_run[]` with exit codes, `known_limitations[]`, `assumptions[]`.

## Reviewer

Return: `verdict`, `findings[]` (each has `severity`, `blocking`, `path`, `line_or_symbol`, `evidence`, `impact`, `recommended_fix`, and `rule_reference` when a written rule applies), `coverage_gaps[]`, `limitations[]`. Put blocking findings first.

## Multiplayer approvals

For gated actions, record `requesting_sender`, `approving_actor`, `turn_or_request`, `action`, `target`, `scope` and `outcome` using trusted host information. Include the reason when an approval becomes invalid or the action is paused. Identify any attribution the host could not verify. Keep credentials and secrets out of the record.

## Final report

Lead with the outcome and why the change was needed. Summarize what changed, the neighboring pattern and any material assumption, acceptance-criteria evidence, validation commands and actual exit codes, and remaining work in priority order. Include review findings and fixes, visual evidence when relevant, audit summary (agents/tools/files/approvals), Git status, and readiness. Use the existing PR template and the language requested for the audience. No false claims about tests, screenshot evidence, or independent review.

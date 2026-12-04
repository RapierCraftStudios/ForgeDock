---
title: "ForgeDock for Companies"
description: "Commercial licensing, forgedock audit, the design-partner program, and procurement facts for organizations evaluating ForgeDock."
keywords: ["forgedock enterprise", "forgedock commercial license", "forgedock audit", "design partner", "agpl commercial"]
---

# ForgeDock for Companies

ForgeDock's open-source core — the pipeline commands, CLI installer, and all code in this repository — is licensed under AGPL-3.0 and stays that way. Engineers run the full pipeline on their own Claude account, forever free.

This page answers the questions that come up when an organization considers ForgeDock for team-wide or production use.

---

## AGPL-3.0 vs. Commercial License

The AGPL-3.0 license is broad but has one specific trigger: **network-use copyleft**. If you run a modified version of ForgeDock as a service that others access over a network, the AGPL requires you to publish your modifications under the same license.

Use this table to determine which license you need:

| Scenario | License needed |
|----------|---------------|
| Individual engineer running ForgeDock on their own repos | **AGPL-3.0 — free** |
| Team running ForgeDock internally, no external users, comfortable with AGPL | **AGPL-3.0 — free** |
| Organization contributing modifications back under AGPL-3.0 | **AGPL-3.0 — free** |
| Organization integrating ForgeDock into a proprietary internal tool and cannot open-source the integration | **Commercial license required** |
| Building a SaaS or hosted product on top of ForgeDock and cannot release derivative source | **Commercial license required** |
| Organization whose legal policy prohibits AGPL-licensed software in certain contexts | **Commercial license required** |
| Want enterprise terms: support SLA, indemnification, or audit rights | **Commercial license required** |

Key clarification: ForgeDock is a **development tool**, not a library embedded in your product. Simply using ForgeDock to build and ship your own software does not trigger the copyleft clause — the clause applies when you modify ForgeDock itself and offer it as a service to others.

For the full license text, see [`LICENSE`](https://github.com/RapierCraftStudios/ForgeDock/blob/main/LICENSE) (AGPL-3.0) and [`COMMERCIAL-LICENSE.md`](https://github.com/RapierCraftStudios/ForgeDock/blob/main/COMMERCIAL-LICENSE.md).

---

## Measure your agent pipeline: `forgedock audit`

Available today, free, AGPL-3.0. `forgedock audit` reads a repository's GitHub history, read-only, and reports how much of your agents' work went to their own output. It works on any GitHub repository, whatever runs there: Copilot coding agent, Devin, Claude, Cursor, OpenHands, review bots, or plain human work.

```bash
npx forgedock audit --repo owner/name --since 2026-06-01
```

For the whole window and per month, it reports:

- **The self-generation ratio *m*:** issues filed by review about the system's own output, per merged PR, with a 95% interval and a regime (subcritical, near-critical, supercritical).
- **Origin of new issues:** requested, self-filed, or production signal.
- **AI review footprint:** the share of merged PRs reviewed by an AI reviewer, and how often more commits followed.
- **Escape signals:** reverts, and bug issues that cite the PR that caused them. Both are lower bounds.

Most teams will find *m* near zero: in 70 public repositories, AI review that stays inside pull requests produced almost no self-filed work. The audit matters most where a pipeline files its own findings as new issues and then acts on them. Definitions and known limits are in [`docs/AUDIT.md`](https://github.com/RapierCraftStudios/ForgeDock/blob/main/docs/AUDIT.md).

**What is not shipped.** There is no hosted service, org-wide dashboard or policy-enforcement product. Earlier versions of this page described a "fleet layer" with those features; it is not available and has no release date.

---

## Design-Partner Program

We are looking for a small number of teams that run coding agents on real repositories, roughly 30 or more agent-authored PRs a week, to run the audit on their history with us. Design partners get:

- **A walk-through of the audit on your repositories**, read-only, run on your own machine
- **Direct influence on what the audit measures next.** Candidates we want partner input on: changes still standing 30 days after merge, human touches per change, and cost per accepted change.
- **Favorable commercial terms** if a paid offering follows

**To apply**: [Open a design-partner intake request](https://github.com/RapierCraftStudios/ForgeDock/issues/new?template=design-partner.yml) on GitHub, or email [support@rapiercraftstudios.com](mailto:support@rapiercraftstudios.com) directly.

---

## Procurement Facts

Questions procurement teams typically ask, answered directly:

**Does ForgeDock run on our infrastructure or yours?**
ForgeDock runs entirely on your own environment. There is no ForgeDock-operated compute, API proxy, or data relay. The pipeline commands run inside your Claude Code session on your machine, calling the Anthropic API directly with your credentials.

**Where does pipeline state live?**
All pipeline state lives in your GitHub repository: issue comments (FORGE annotations), PR descriptions, and workflow labels. ForgeDock writes nothing to any external system. You own the data; you can query or delete it with standard GitHub tools.

**Do you have access to our code or GitHub data?**
No. ForgeDock has no server-side component that could receive your code or GitHub data. The `npx forgedock` installer symlinks command files into `~/.claude/commands/` on the developer's machine — it does not phone home.

**What does `forgedock audit` need?**
Read access to the repository through your own GitHub CLI login. It runs on your machine, uses GitHub's GraphQL search, writes nothing to GitHub and sends nothing anywhere else.

**How are contributions governed?**
All contributors sign a Developer Certificate of Origin (DCO) on each commit. ForgeDock does not use a CLA. See [`CONTRIBUTING.md`](https://github.com/RapierCraftStudios/ForgeDock/blob/main/CONTRIBUTING.md) for the full process.

**Security policy?**
See [`SECURITY.md`](https://github.com/RapierCraftStudios/ForgeDock/blob/main/SECURITY.md) for the vulnerability disclosure policy and contact.

**Governance?**
See [`GOVERNANCE.md`](https://github.com/RapierCraftStudios/ForgeDock/blob/main/GOVERNANCE.md) for the project's decision-making process and stewardship model.

---

## Contact

Commercial licensing, design-partner applications, and enterprise inquiries:

- **Email**: [support@rapiercraftstudios.com](mailto:support@rapiercraftstudios.com)
- **Design-partner intake form**: [Open an intake request on GitHub](https://github.com/RapierCraftStudios/ForgeDock/issues/new?template=design-partner.yml)
- **Sponsors / early access**: [github.com/sponsors/RapierCraftStudios](https://github.com/sponsors/RapierCraftStudios)

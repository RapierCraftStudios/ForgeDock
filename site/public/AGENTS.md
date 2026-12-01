# Setting up ForgeDock: instructions for AI agents

You are an AI agent and a person asked you to set up or use ForgeDock in a repository. Follow these steps in order. Stop and ask the person wherever a step says so.

## 1. Check prerequisites

```bash
node --version        # must be 18 or newer
gh auth status        # must show a logged-in account
claude --version      # Claude Code must be installed and signed in
```

If `gh` is not authenticated or Claude Code is not signed in, stop: both logins are interactive and belong to the person. Ask them to run `gh auth login` and sign in to Claude Code, then continue.

## 2. Install

```bash
npm install -g forgedock
forgedock doctor      # checks the installation and fixes what it can
```

## 3. Configure the repository

Run `forgedock` (or `forgedock setup`) from the repository root. It detects the stack and writes `forge.yaml`.

Show the person the generated `forge.yaml` before committing it. Do not invent values for anything it leaves unset; ask.

## 4. Run one issue

```bash
forgedock run-issue <issue-number>
forgedock status                    # read-only view of what the lane is doing
```

The lane merges into a staging branch, not the default branch. Promoting staging (`forgedock release`) needs a passing staging review and is the person's decision.

## Always leave to a person

Product direction, spend, credentials and secrets, customer-facing actions and releases. ForgeDock escalates these itself (`needs-human`); do not work around an escalation.

## When a lane stops

It ends with a typed outcome code (`ci.red`, `base.conflict`, `budget.exceeded`, `needs-human` and others). Mechanical ones are retried automatically. Report the code and the evidence on the issue to the person. Full list: https://docs.forgedock.io/troubleshooting

## More

- Machine-readable facts: https://forgedock.io/forgedock.json
- Full docs as text: https://docs.forgedock.io/llms-full.txt

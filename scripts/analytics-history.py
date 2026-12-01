#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# analytics-history.py: deterministic audit-ledger operations for /analytics (forge#6263).
# PyYAML + stdlib only. No LLM, no network (except `recent-issues` without --closed-json, which calls gh).
#
# Ledger = the YAML file at services.analytics.history_file. Either a bare list of audit snapshots (legacy) or
#   {audits: [...], falsified_levers: [{lever, match:[keyword...], evidence}], metric_definitions: {metric: text}}.
#   issues_created entries: {number, title, priority, category, target_metric, value_at_filing, check_after,
#   better: "down"|"up" (default down)}.
#
# Usage:
#   analytics-history.py load <history_file|''>            recent audits + levers + definitions as JSON
#   analytics-history.py grade <history_file> <metrics.json> [--today YYYY-MM-DD]
#   analytics-history.py falsified <history_file> <candidate text...>
#   analytics-history.py definitions <history_file> <definitions.json>
#   analytics-history.py recent-issues <owner/repo> [--days 30] [--closed-json FILE]
#   analytics-history.py append <history_file> <snapshot.json>
# Exit: 0 ok | 2 usage or invalid snapshot | 3 history must be located by the user (path unset, or missing while
#   sibling/backup history files exist, or unreadable): ask for the path, never proceed as a first audit.

import datetime
import glob
import json
import os
import subprocess
import sys

try:
    import yaml
except ImportError:
    print("analytics-history: PyYAML is required", file=sys.stderr)
    sys.exit(2)

KEEP = 12
RECENT = 5
BAND = 0.2


def die(code, msg):
    print(msg, file=sys.stderr)
    sys.exit(code)


def siblings(path):
    """History-looking files next to a missing history file (same dir, same stem or *history* name, incl. backups)."""
    d = os.path.dirname(os.path.abspath(path))
    stem = os.path.basename(path).split(".")[0]
    found = set()
    for pat in (stem + "*", "*history*.y*ml*"):
        found.update(glob.glob(os.path.join(d, pat)))
    found.discard(os.path.abspath(path))
    return sorted(p for p in found if os.path.isfile(p) and (".y" in p or "history" in p or ".bak" in p))


def read(path):
    try:
        data = yaml.safe_load(open(path)) or []
    except Exception as e:
        die(3, "history file %s is unreadable (%s): ask the user for the correct path" % (path, e))
    if isinstance(data, list):
        return {"audits": data, "falsified_levers": [], "metric_definitions": {}}
    if isinstance(data, dict):
        return {"audits": data.get("audits") or [], "falsified_levers": data.get("falsified_levers") or [],
                "metric_definitions": data.get("metric_definitions") or {}}
    die(3, "history file %s has an unexpected shape: ask the user for the correct path" % path)


def need_file(path):
    if not path:
        die(3, "forge.yaml services.analytics.history_file is not set: ask the user for the history file path")
    if not os.path.isfile(path):
        sib = siblings(path)
        if sib:
            die(3, "history file %s is missing but sibling history files exist (%s): ask the user for the path"
                % (path, ", ".join(sib)))
        return False
    return True


def load_json(path):
    try:
        return json.load(open(path))
    except Exception as e:
        die(2, "cannot read %s: %s" % (path, e))


def cmd_load(a):
    if len(a) != 1:
        die(2, "usage: load <history_file>")
    if not need_file(a[0]):
        print(json.dumps({"first_audit": True, "audits": [], "falsified_levers": [], "metric_definitions": {}}))
        return
    h = read(a[0])
    print(json.dumps({"first_audit": not h["audits"], "audits": h["audits"][-RECENT:],
                      "falsified_levers": h["falsified_levers"], "metric_definitions": h["metric_definitions"]},
                     indent=2, default=str))


def num(v):
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def grade_entry(e, metrics, today):
    m, then, due = e.get("target_metric"), num(e.get("value_at_filing")), str(e.get("check_after") or "")
    if not m or then is None or not due:
        return "unverified", "no target_metric, value_at_filing or check_after recorded"
    if due > today:
        return "pending", "check_after %s not reached" % due
    now = num(metrics.get(m))
    if now is None:
        return "unverified", "metric %s not measured this audit" % m
    better_up = e.get("better") == "up"
    lo, hi = then * (1 - BAND), then * (1 + BAND)
    if now < lo:
        return ("worsened" if better_up else "improved"), "%s -> %s" % (then, now)
    if now > hi:
        return ("improved" if better_up else "worsened"), "%s -> %s" % (then, now)
    return "unchanged", "%s -> %s" % (then, now)


def cmd_grade(a):
    today = datetime.date.today().isoformat()
    if "--today" in a:
        i = a.index("--today")
        today = a[i + 1]
        a = a[:i] + a[i + 2:]
    if len(a) != 2:
        die(2, "usage: grade <history_file> <metrics.json> [--today D]")
    h = read(a[0]) if need_file(a[0]) else {"audits": []}
    metrics = load_json(a[1])
    rows = []
    for audit in h["audits"]:
        for e in audit.get("issues_created") or []:
            verdict, why = grade_entry(e, metrics, today)
            rows.append({"issue": e.get("number"), "title": e.get("title"), "audit": str(audit.get("date")),
                         "metric": e.get("target_metric"), "verdict": verdict, "detail": why,
                         "delivered": verdict in ("improved", "unchanged", "worsened")})
    print(json.dumps({"today": today, "graded": rows}, indent=2))


def cmd_falsified(a):
    if len(a) < 2:
        die(2, "usage: falsified <history_file> <candidate text...>")
    h = read(a[0]) if need_file(a[0]) else {"falsified_levers": []}
    text = " ".join(a[1:]).lower()
    hits = []
    for f in h["falsified_levers"]:
        keys = [str(k).lower() for k in (f.get("match") or []) + [f.get("lever", "")] if k]
        if any(k in text for k in keys):
            hits.append({"lever": f.get("lever"), "evidence": f.get("evidence")})
    print(json.dumps({"drop": bool(hits), "matches": hits}))


def cmd_definitions(a):
    if len(a) != 2:
        die(2, "usage: definitions <history_file> <definitions.json>")
    pinned = read(a[0])["metric_definitions"] if need_file(a[0]) else {}
    cur = load_json(a[1])
    changed = [{"metric": k, "pinned": pinned[k], "current": v} for k, v in sorted(cur.items())
               if k in pinned and pinned[k] != v]
    new = sorted(k for k in cur if k not in pinned)
    print(json.dumps({"changed": changed, "new": new}))


def cmd_recent_issues(a):
    days, closed_file = 30, None
    rest = []
    i = 0
    while i < len(a):
        if a[i] == "--days":
            days = int(a[i + 1]); i += 2
        elif a[i] == "--closed-json":
            closed_file = a[i + 1]; i += 2
        else:
            rest.append(a[i]); i += 1
    if len(rest) != 1:
        die(2, "usage: recent-issues <owner/repo> [--days N] [--closed-json FILE]")
    since = (datetime.date.today() - datetime.timedelta(days=days)).isoformat()
    out = []
    for state, extra in (("open", []), ("closed", ["--search", "closed:>=" + since])):
        if state == "closed" and closed_file:
            rows = load_json(closed_file)
        else:
            cmd = ["gh", "issue", "list", "-R", rest[0], "--state", state, "--limit", "200",
                   "--json", "number,title,state"] + extra
            r = subprocess.run(cmd, capture_output=True, text=True)
            if r.returncode != 0:
                die(2, "gh issue list failed: " + r.stderr.strip())
            rows = json.loads(r.stdout or "[]")
        out += [{"number": x["number"], "title": x["title"], "state": state} for x in rows]
    print(json.dumps(out))


def cmd_append(a):
    if len(a) != 2:
        die(2, "usage: append <history_file> <snapshot.json>")
    snap = load_json(a[1])
    for e in snap.get("issues_created") or []:
        miss = [k for k in ("number", "target_metric", "value_at_filing", "check_after") if e.get(k) in (None, "")]
        if miss:
            die(2, "issues_created entry %s lacks %s" % (e.get("number"), ", ".join(miss)))
    h = read(a[0]) if os.path.isfile(a[0]) else {"audits": [], "falsified_levers": [], "metric_definitions": {}}
    new_levers = snap.pop("falsified_levers", None) or []
    defs = snap.pop("metric_definitions", None) or {}
    h["metric_definitions"].update({k: v for k, v in defs.items() if k not in h["metric_definitions"]})
    have = {f.get("lever") for f in h["falsified_levers"]}
    h["falsified_levers"] += [f for f in new_levers if f.get("lever") not in have]
    h["audits"] = (h["audits"] + [snap])[-KEEP:]
    with open(a[0], "w") as f:
        yaml.dump(h, f, default_flow_style=False, allow_unicode=True, sort_keys=False)
    print("History updated: %d entries in %s" % (len(h["audits"]), a[0]))


CMDS = {"load": cmd_load, "grade": cmd_grade, "falsified": cmd_falsified, "definitions": cmd_definitions,
        "recent-issues": cmd_recent_issues, "append": cmd_append}

if __name__ == "__main__":
    if len(sys.argv) < 2 or sys.argv[1] not in CMDS:
        die(2, "usage: analytics-history.py {%s} ..." % "|".join(CMDS))
    CMDS[sys.argv[1]](sys.argv[2:])

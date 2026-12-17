#!/usr/bin/env python3
"""agent-settings.py: the repository settings the agent runner needs, in one place.

    agent-settings.py want  --repo O/R --ci <ci.yml>                       print the wanted settings (JSON)
    agent-settings.py apply --repo O/R --ci <ci.yml> [--vars-json J]       set what differs (install-agent-action)
    agent-settings.py check --repo O/R --ci <ci.yml> [--vars-json J] [--have F] [--dry-run]
        compare with the repository; on drift, file or update the one `ready-for-human` issue
        titled "Agent runner settings drifted", listing each difference and the command that fixes it.
        --have reads the repository's description from a file instead of GitHub (tests);
        --dry-run prints the issue instead of filing it. With no drift, it closes that issue.

The settings: auto-merge allowed, the default branch protected, the CI checks required on it (the
job names of the app's .github/workflows/ci.yml), the runner's labels (promotion's too, with --promote or
.github/workflows/agent-promote.yml), and the verify variables when the repository has them (AZURE_AGENT_VERIFY_CLIENT_ID wants its tenant and scope beside it).
--vars-json is the repository's variables as a JSON object (a workflow's toJSON(vars)); without
it they come from `gh variable list`. A setting the token cannot read is reported as unreadable,
never as drift, and a run with an unreadable setting leaves an open drift issue open. Installed by the Kit's runners/github-actions/bin/install-agent-action.
"""
import argparse
import json
import os
import re
import subprocess
import sys

TITLE = "Agent runner settings drifted"

LABELS = [
    ("ready-for-agent", "0e8a16", "Fully specified, ready for an AFK agent"),
    ("ready-for-human", "d93f0b", "Requires human implementation"),
    ("agent-working", "fbca04", "The agent is working on this now"),
    ("agent-review", "5319e7", "Run the review agent on this pull request"),
    ("needs-owner", "b60205", "Waits for the owner: a reviewed PR to merge, or an issue past the partial-PR cap"),
    ("one-way-door", "b60205", "A revert does not undo it: the merge and its promotion wait for the owner"),
    ("owner-check", "c5def5", "After the merge, a check only the owner can do (hardware, accounts, taste); gates nothing"),
    ("grill-ready", "bfd4f2", "Discovery written down: grill it with /grill-with-docs before anyone builds it"),
    ("source:architecture-review", "5319e7", "Proposed by the weekday architecture review (agent-architecture.yml)"),
]

# Promotion's labels (the Kit's ADR 0006), wanted only in an app that has promotion: --promote, or
# a .github/workflows/agent-promote.yml in the checkout it runs from.
PROMOTE_LABELS = [
    ("promotion-hold", "d93f0b", "Promotion waits for the owner's approve on a one-way door (agent-promote.yml)"),
    ("promotion-frozen", "b60205", "Dev's proof failed, so promotion to prod is frozen (agent-promote.yml)"),
]

# How a setting the token could not read is described: such a note keeps an open drift issue open.
UNREAD = "could not be read with this token"

# A verify variable that is set wants these set beside it.
VERIFY_VARS = {"AZURE_AGENT_VERIFY_CLIENT_ID": ["AZURE_AGENT_VERIFY_TENANT_ID", "AZURE_AGENT_VERIFY_SCOPE"]}


def ci_checks(path):
    """The check names a ci.yml reports: each job's name, else its id. Empty without the file.

    A job whose check name is only known when it runs is left out: a matrix (GitHub names each
    leg "job (value)"), a reusable workflow ("job / its job") or a name with ${{ }} in it.
    Requiring a name no check reports would block every merge.
    """
    try:
        text = open(path).read()
    except OSError:
        return []
    jobs, in_jobs, job = {}, False, None
    for line in text.split("\n"):
        if re.match(r"^jobs:\s*$", line):
            in_jobs = True
            continue
        if in_jobs and re.match(r"^\S", line):
            in_jobs = False
        if not in_jobs:
            continue
        m = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", line)
        if m:
            job = m.group(1)
            jobs[job] = job
            continue
        if not job or jobs[job] is None:
            continue
        m = re.match(r"^    name:\s*['\"]?([^'\"#]*?)['\"]?\s*$", line)
        if m:
            jobs[job] = None if "${{" in m.group(1) else m.group(1)
        elif re.match(r"^    (strategy|uses):", line):
            jobs[job] = None
    return [name for name in jobs.values() if name]


def want(ci, variables, promote=False):
    w = {"allow_auto_merge": True, "branch_protected": True,
         "required_checks": sorted(ci_checks(ci)),
         "labels": [name for name, _, _ in LABELS + (PROMOTE_LABELS if promote else [])],
         "variables": []}
    for var, beside in VERIFY_VARS.items():
        if variables and variables.get(var):
            w["variables"] += beside
    return w


def gh(*args):
    p = subprocess.run(["gh", *args], capture_output=True, text=True)
    return p.stdout if p.returncode == 0 else None


def gh_json(*args):
    out = gh(*args)
    try:
        return json.loads(out) if out is not None else None
    except json.JSONDecodeError:
        return None


def describe(repo, variables):
    """The repository's description, the same shape a --have file holds."""
    r = gh_json("api", f"repos/{repo}") or {}
    if r.get("allow_auto_merge") is None:
        # REST can leave allow_auto_merge out for a token without admin rights; GraphQL's
        # autoMergeAllowed needs read access alone, so the weekly check's GITHUB_TOKEN can compare it.
        owner, _, name = repo.partition("/")
        q = gh_json("api", "graphql", "-f", "query=query($o:String!,$n:String!){repository(owner:$o,name:$n){autoMergeAllowed}}",
                    "-f", f"o={owner}", "-f", f"n={name}")
        allowed = ((q or {}).get("data") or {}).get("repository") or {}
        if isinstance(allowed.get("autoMergeAllowed"), bool):
            r = {**r, "allow_auto_merge": allowed["autoMergeAllowed"]}
    branch = r.get("default_branch", "main")
    b = gh_json("api", f"repos/{repo}/branches/{branch}")
    rules = gh_json("api", f"repos/{repo}/rules/branches/{branch}")
    labels = gh_json("label", "list", "--repo", repo, "--limit", "200", "--json", "name")
    if variables is None:
        vs = gh_json("variable", "list", "--repo", repo, "--json", "name,value")
        variables = {v["name"]: v["value"] for v in vs} if vs is not None else None
    return {"repo": r, "branch": b, "rules": rules, "labels": labels, "variables": variables}


def have(desc):
    """What the repository has, None for what could not be read."""
    repo, b, rules = desc.get("repo") or {}, desc.get("branch"), desc.get("rules")
    # Rulesets that cannot be read leave the required checks unknown: a ruleset may require them.
    checks = None
    if b is not None and rules is not None:
        checks = set(((b.get("protection") or {}).get("required_status_checks") or {}).get("contexts") or [])
        for rule in rules or []:
            if rule.get("type") == "required_status_checks":
                checks |= {c.get("context") for c in (rule.get("parameters") or {}).get("required_status_checks", [])}
    protected = classic = None
    if b is not None:
        classic = bool(b.get("protected"))
        protected = classic or any(r.get("type") == "required_status_checks" for r in rules or [])
        if rules is None and not classic:
            protected = None
    labels = desc.get("labels")
    return {"default_branch": repo.get("default_branch", "main"),
            "allow_auto_merge": repo.get("allow_auto_merge"),
            "branch_protected": protected,
            "classic_protection": classic,
            "required_checks": None if checks is None else sorted(checks),
            "labels": None if labels is None else [l["name"] for l in labels],
            "variables": desc.get("variables")}


def differences(repo, w, h):
    """[(what, fix command)] for each setting that differs; unreadable settings say so."""
    out, branch = [], h["default_branch"]
    if h["allow_auto_merge"] is None:
        out.append((f"auto-merge allowed: {UNREAD}", None))
    elif h["allow_auto_merge"] is not True:
        out.append(("auto-merge is not allowed (wanted: allowed)", f"gh api -X PATCH repos/{repo} -F allow_auto_merge=true"))
    # Classic protection that requires every wanted check: the fix for an unprotected branch, and
    # for a branch that only a ruleset protects (the contexts endpoint needs classic protection).
    body = json.dumps({"required_status_checks": {"strict": False, "contexts": w["required_checks"]},
                       "enforce_admins": False, "required_pull_request_reviews": None, "restrictions": None})
    protect = f"echo '{body}' | gh api -X PUT repos/{repo}/branches/{branch}/protection --input -"
    if h["branch_protected"] is None:
        out.append((f"branch protection on {branch}: {UNREAD}", None))
    elif not h["branch_protected"]:
        out.append((f"{branch} has no branch protection (wanted: it requires {', '.join(w['required_checks']) or 'the CI checks'})",
                    protect))
    if h["branch_protected"] and h["required_checks"] is None:
        out.append((f"the checks {branch} requires (its rulesets): {UNREAD}", None))
    if h["branch_protected"] and h["required_checks"] is not None:
        missing = [c for c in w["required_checks"] if c not in h["required_checks"]]
        if missing:
            args = " ".join(f"-f 'contexts[]={c}'" for c in missing)
            fix = (f"gh api -X POST repos/{repo}/branches/{branch}/protection/required_status_checks/contexts {args}"
                   if h.get("classic_protection", True) else protect)
            out.append((f"{branch} does not require the check{'s' if len(missing) > 1 else ''} {', '.join(missing)}", fix))
    if not w["required_checks"]:
        out.append(("ci.yml has no jobs to require (the default branch's .github/workflows/ci.yml is missing or empty)", None))
    if h["labels"] is None:
        out.append((f"labels: {UNREAD}", None))
    else:
        for name, color, desc in LABELS + PROMOTE_LABELS:
            if name in w["labels"] and name not in h["labels"]:
                out.append((f"label {name} is missing", f"gh label create {name} --repo {repo} --color {color} --description \"{desc}\""))
    if h["variables"] is None:
        out.append((f"variables: {UNREAD}", None))
    else:
        for var in w["variables"]:
            if not h["variables"].get(var):
                out.append((f"variable {var} is not set (the verify identity needs it)", f"gh variable set {var} --repo {repo} --body <value>"))
    return out


def issue_body(repo, diffs):
    lines = ["The agent runner's weekly settings check (agent-settings-check.yml) found settings that differ from what "
             "the Kit's `install-agent-action` sets. Run each command, or reinstall the runner; the next check that "
             "finds no drift closes this issue.", ""]
    for what, fix in diffs:
        lines.append(f"- {what}")
        if fix:
            lines += ["  ```", f"  {fix}", "  ```"]
    return "\n".join(lines) + "\n"


def open_drift_issues(repo):
    """The numbers of the open drift issues, or None when they could not be read."""
    found = gh_json("issue", "list", "--repo", repo, "--state", "open", "--search", f'"{TITLE}" in:title',
                    "--json", "number,title")
    return None if found is None else [i["number"] for i in found if i["title"] == TITLE]


def file_issue(repo, body, dry):
    if dry:
        print(f"would file or update the issue \"{TITLE}\" (ready-for-human):\n")
        print(body)
        return True
    # A failed read or write fails the run: a green check that filed nothing hides the drift, and
    # an unread list would file a second issue beside the open one.
    found = open_drift_issues(repo)
    if found is None:
        print(f"could not read the open issues titled \"{TITLE}\"")
        return False
    number = found[0] if found else None
    if number:
        if gh("issue", "edit", str(number), "--repo", repo, "--body", body) is None:
            print(f"could not update #{number}")
            return False
        print(f"updated #{number}")
    else:
        # The label may be one of the drifted settings: create it first, or the issue cannot be filed.
        name, color, desc = next(l for l in LABELS if l[0] == "ready-for-human")
        gh("label", "create", name, "--repo", repo, "--color", color, "--description", desc)
        url = gh("issue", "create", "--repo", repo, "--title", TITLE, "--label", "ready-for-human", "--body", body)
        if url is None:
            print(f"could not file the issue \"{TITLE}\"")
            return False
        print(f"filed {url.strip()}")
    return True


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("command", choices=["want", "apply", "check"])
    ap.add_argument("--repo", required=True)
    ap.add_argument("--ci", required=True)
    ap.add_argument("--vars-json")
    ap.add_argument("--have")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--promote", action="store_true", help="the app has promotion (agent-promote.yml): want its labels")
    a = ap.parse_args()
    promote = a.promote or os.path.isfile(".github/workflows/agent-promote.yml")
    variables = json.loads(a.vars_json) if a.vars_json else None
    if a.have:
        desc = json.load(open(a.have))
    elif a.command == "want":
        desc = {"variables": variables}
    else:
        desc = describe(a.repo, variables)
    w = want(a.ci, desc.get("variables"), promote)
    if a.command == "want":
        print(json.dumps(w, indent=2))
        return 0
    diffs = differences(a.repo, w, have(desc))
    drift = [d for d in diffs if d[1]]
    if a.command == "apply":
        for what, fix in diffs:
            if not fix or "<value>" in fix:
                print(f"settings: {what}")
            elif a.dry_run:
                print(f"settings: {what}; would run: {fix}")
            else:
                p = subprocess.run(fix, shell=True, capture_output=True, text=True)
                why = (p.stderr.strip().splitlines() or ["no error output"])[-1]
                print(f"settings: {what}; {'fixed' if p.returncode == 0 else f'could not fix ({why}), run: ' + fix}")
        if not diffs:
            print("settings: as the runner needs them")
        return 0
    for what, fix in diffs:
        print(f"{'drift' if fix else 'note '}  {what}")
    if not drift:
        print("settings: no drift")
        # Only a week that read every setting may close the issue: an unreadable one may still drift.
        if any(UNREAD in what for what, fix in diffs if not fix):
            print("settings: some could not be read, so an open drift issue stays open")
        elif a.dry_run:
            print(f"would close the issue \"{TITLE}\" if one is open")
        else:
            found = open_drift_issues(a.repo)
            if found is None:
                print(f"could not read the open issues titled \"{TITLE}\", so none was closed")
                return 1
            for n in found:
                if gh("issue", "close", str(n), "--repo", a.repo, "--comment", "The weekly settings check found no drift.") is None:
                    print(f"could not close #{n}")
                    return 1
                print(f"closed #{n}")
        return 0
    return 0 if file_issue(a.repo, issue_body(a.repo, diffs), a.dry_run) else 1


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""owner-checks: keep this repository's one "Owner checks" issue (label owner-checks).

Copied from the home repo's templates/agent-runner/owner-checks.py by install-agent-action;
change it there. Why the issue exists: the home repo's docs/adr/0003-owner-checks-issue.md.

Every check after a merge is an item with an id (<spec>.<n>), a kind and a state. The issue
body is generated from hidden notes, one per item: the owner ticks boxes and comments, and
any other edit to an item is overwritten at the next rebuild.

Kinds: dev (an agent proves it on dev), phone, browser, device, account, judgement, other.
States: open, waiting (needs something not yet true), done, failed, covered (a newer check
of the same behaviour replaces it), dropped (not ours to check: it tests a vendor's platform).

  owner-checks.py add-pr <pr>          add a merged pull request's "## Checks after merge" items
  owner-checks.py sync [--days 7]      add any recently merged pull request's items that are missing
  owner-checks.py add --spec N --kind K --text T [--pr P] [--at YYYY-MM-DD] [--state S] [--note X]
  owner-checks.py list [--kind K] [--state S] [--id ID]    the items, as JSON lines
  owner-checks.py set <id> <state> [--note X]              e.g. set 534.3 done --note "query ... returned 60 rows"
                                                           set 433.11 dropped --note "tests that Azure Monitor fires an alert"
  owner-checks.py move <id> <kind> [--note X]              hand a dev check to the owner, or the reverse
  owner-checks.py comment "<text>"     apply an owner comment: "wait <id>: <what it needs>" or "ready <id>"
  owner-checks.py rank                 apply ticked boxes and rebuild the order
  owner-checks.py issue                print the issue's number (creating the issue if there is none)
  owner-checks.py text <id> --text T   rewrite an item's text (to meet the format below)
  owner-checks.py setup <kind> [--text T]   print, or set, a sitting's "Set up once" block

Uses gh, with GH_TOKEN, in the repository GITHUB_REPOSITORY (or the current one).

FIRST, IS IT A CHECK AT ALL, AND WHOSE? The owner never types a sequence of commands.
- A check tests our code and our config, never a vendor's platform. "The alert fires and
  emails", "Apple delivers the push", "Azure refuses the call once the role is removed" test
  Microsoft or Apple: if it failed, we would not fix Azure. Don't add one; check instead,
  read-only, what we wrote (the alert rule exists with our query, threshold and action
  group). An item like that already on the list: `set <id> dropped --note "<what vendor
  behaviour it tests>"`.
- A check that is only commands (send traffic, query, read a setting) is a dev check. When
  it needs traffic only a signed-in user or a device can send, the pull request adds that
  traffic to the app's post-deploy acceptance suite, which prints a PASS line, and the dev
  check reads that line. Never a check that breaks dev on purpose to watch what happens.
- A check of anything a browser or a simulator can show is automated, never the owner's: a
  page, a screen, a dropped or restored connection, the app sent to the background and back,
  what the UI shows after a push. The pull request adds that step to the app's automated live
  proof (Playwright against the deployed web app, XCUITest in the simulator, or the
  post-deploy acceptance suite), and the check is a dev check that reads that proof's PASS
  line. A browser and a simulator are not the owner's eyes.
- Only what no machine can drive goes to the owner: physical hardware, behaviour only a real
  device shows, the owner's real accounts or portals, taste or judgement. Such a check is a
  scenario for the app's owner-check runner (tools/owner-checks/), when it has one: one
  command that does the setup and asks the owner yes/no. Add the scenario in the pull request.
- Only when no runner exists yet does it fall back to the steps below.

THE FORMAT OF AN OWNER CHECK (every kind but dev). The owner follows it cold, weeks later,
without opening the pull request, a doc or the code, and without asking anyone:
  <first line: what this proves, in one short sentence>
  **Why not automated:** what no machine can do here (the physical probe, a real device's
  radio, the owner's own bank account, a judgement of taste). add-pr and sync refuse an item
  without this line: they add it as failed, with a note saying why, and print it, so it never
  reaches the owner unexamined. Automate it instead, or rewrite it with the line
  (`text <id> --text "..."`) and `set <id> open`.
  **Before you start:** everything that must already be true or running, each with how to get
  it: the exact command and the directory to run it in, the URL, the account, the device.
  Never "on a running Cook" without how to start one; never "with simdevice" without the
  command that runs it. Setup that every check in the sitting shares (installing the app,
  signing in, building and starting a simulator) goes once in the sitting's "Set up once"
  block (`setup <kind>`); the item then says "the sitting's setup, then:" and only what is
  particular to it. When the check needs something a deploy or apply creates, test for the
  thing itself (`az resource show …` → prints its name), never that a run reported success:
  a run that skipped also reports success. Install any CLI extension a step uses up front,
  so no hidden "install it? (Y/n)" prompt hangs a command inside $( ).
  1. One action per numbered step: the exact click path (Screen → **Button**), or a command
     to paste with every value filled in, or the one command that prints a value it needs.
     No "follow the doc": copy the doc's steps in (a link may follow as the source).
     Each step ends with what the owner should see: "→ prints …", "→ the screen shows …".
     A step that prints nothing when it works says so and gives a one-line command that
     confirms it (→ prints nothing; check: `echo "$X"` shows …). Name any harmless noise
     the step prints (a CLI warning) so it isn't mistaken for a failure. A command aimed at
     something the check breaks on purpose gets a time limit (curl --max-time 30) and says
     what a timeout prints, so a hang shows as output, not silence.
  **Passes if:** what the owner sees, exactly (the text on screen, the output line).
  **Undo:** anything to put back afterwards (only when a step changed something).
Each check stands alone: no "on that cook" or "after the checks above".
"""
import datetime as dt
import json
import os
import re
import subprocess
import sys

LABEL = "owner-checks"
TITLE = "Owner checks"
SITTINGS = {  # kind -> section heading, for the owner's kinds
    "phone": "On the phone",
    "browser": "In the browser",
    "device": "On the device",
    "account": "In your accounts",
    "judgement": "Your call",
    "other": "Not sorted yet",
}
KINDS = set(SITTINGS) | {"dev"}
ALIASES = {"pi": "device", "hardware": "device", "owner": "account", "accounts": "account",
           "judgment": "judgement", "web": "browser", "iphone": "phone", "ci": "dev", "logs": "dev"}
STATES = {"open", "waiting", "done", "failed", "covered", "dropped"}
FINISHED = {"done", "failed", "covered", "dropped"}
KEEP_FINISHED_DAYS = 14
MARK = "<!-- owner-checks:"
SETUPS = {}  # kind -> the sitting's "Set up once" text
TODAY = dt.date.today().isoformat()

HEADER = f"""{MARK} rebuilt by .github/workflows/agent-checks.yml from the hidden note above each item. Tick boxes and comment; other edits are overwritten. -->
The checks after merges that need you. Each section is one sitting, and the sitting that holds up the most comes first. Within it, the most held-up check comes first; **blocks** counts the open issues waiting on that check's spec, the spec included.

- **Passed?** Tick its box.
- **Failed?** Comment `fail <id>: <what you saw>`, for example `fail 534.3: the lid does not close`. An agent files the bug and starts the fix.
- **Can't do it yet?** Comment `wait <id>: <what it needs>`. Comment `ready <id>` when it can be done.

An agent proves the dev checks after each deploy to dev, and its evidence is in the comments."""


def gh(*args, stdin=None):
    r = subprocess.run(["gh", *args], input=stdin, capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit(f"gh {' '.join(args[:3])}: {r.stderr.strip()}")
    return r.stdout


REPO = os.environ.get("GITHUB_REPOSITORY") or gh("repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner").strip()
OWNER, NAME = REPO.split("/")


# --- the issue ------------------------------------------------------------------------------
def find_issue():
    out = gh("issue", "list", "-R", REPO, "--label", LABEL, "--state", "open", "--json", "number", "-q", ".[].number")
    nums = sorted(int(n) for n in out.split())
    return nums[0] if nums else None


def ensure_issue():
    n = find_issue()
    if n:
        return n
    labels = gh("label", "list", "-R", REPO, "--limit", "200", "--json", "name", "-q", ".[].name").split("\n")
    if LABEL not in labels:
        gh("label", "create", LABEL, "-R", REPO, "--color", "c5def5", "--description", "The one issue that lists every check after a merge")
    url = gh("issue", "create", "-R", REPO, "--title", TITLE, "--label", LABEL, "--body", HEADER).strip()
    n = int(url.rstrip("/").split("/")[-1])
    try:
        gh("issue", "pin", str(n), "-R", REPO)
    except SystemExit:
        pass  # pinning needs more than this token may have; the label still finds it
    return n


def load(n):
    """The items, from the body: each hidden note holds an item's fields, and the text is read back
    from the lines shown under it (so the text is stored once, and the body stays under GitHub's limit)."""
    body = gh("issue", "view", str(n), "-R", REPO, "--json", "body", "-q", ".body")
    items, cur, shown = [], None, []
    SETUPS.clear()

    def finish():
        if cur is None:
            return
        if cur.get("_setup"):
            while shown and not shown[-1].strip():
                shown.pop()
            body_lines = shown[1:] if shown and shown[0].startswith("**Set up once") else shown
            SETUPS[cur["kind"]] = "\n".join(body_lines).strip()
            return
        while shown and not shown[-1].strip():
            shown.pop()
        if shown:
            t = re.match(r"^- \[([ xX])\] \*\*[^*]+\*\* ?(.*)$", shown[0])
            if t:
                cur["_ticked"] = t.group(1) != " "
                first = t.group(2)
                if first.endswith(")_") and " _(" in first:
                    first = first[: first.rfind(" _(")]
                rest = [re.sub(r"^(\s*)(\d+)\\\. ", r"\1\2. ", ln[2:] if ln.startswith("  ") else ln) for ln in shown[1:]]
                if "text" not in cur or cur["state"] not in FINISHED:
                    cur["text"] = "\n".join([first] + rest)

    for line in body.splitlines():
        m = re.match(r"^<!-- item (\{.*\}) -->$", line)
        st = re.match(r"^<!-- setup (\{.*\}) -->$", line)
        if st:
            finish()
            cur, shown = dict(json.loads(st.group(1)), _setup=True), []
        elif m:
            finish()
            cur, shown = json.loads(m.group(1)), []
            cur["_ticked"] = None
            items.append(cur)
        elif re.match(r"^(## |<details|</details>)", line):
            finish()
            cur, shown = None, []
        elif cur is not None:
            shown.append(line)
    finish()
    return items


def note_json(item):
    # The text is shown below the note, not stored in it; a finished item keeps only its first line.
    clean = {k: v for k, v in item.items() if not k.startswith("_") and k != "text"}
    return json.dumps(clean, ensure_ascii=False, separators=(",", ":")).replace("--", "-\\u002d")


# --- ranking ----------------------------------------------------------------------------------
def blocks(specs):
    """For each spec number: the open issues it blocks, plus 1 when the spec itself is open."""
    out = {}
    specs = sorted(set(specs))
    for i in range(0, len(specs), 40):
        part = specs[i:i + 40]
        q = " ".join(
            f"s{s}: issueOrPullRequest(number: {s}) {{ ... on Issue {{ state blocking(first: 100) {{ nodes {{ state }} }} }} ... on PullRequest {{ state }} }}"
            for s in part)
        r = subprocess.run(["gh", "api", "graphql", "-f", f"query={{ repository(owner: \"{OWNER}\", name: \"{NAME}\") {{ {q} }} }}"],
                           capture_output=True, text=True)
        try:
            data = json.loads(r.stdout or "{}").get("data", {}).get("repository") or {}
        except json.JSONDecodeError:
            data = {}
        for s in part:
            node = data.get(f"s{s}") or {}
            n = 1 if node.get("state") == "OPEN" else 0
            n += sum(1 for b in ((node.get("blocking") or {}).get("nodes") or []) if b.get("state") == "OPEN")
            out[s] = n
    return out


def render_item(it, weight):
    text = it["text"].strip().splitlines() or [""]
    box = "x" if it["state"] in FINISHED else " "
    first = f"- [{box}] **{it['id']}** {text[0]}"
    meta = [f"#{it['spec']}"]
    if it.get("pr") and it["pr"] != it["spec"]:
        meta.append(f"#{it['pr']}")
    if it["state"] in ("open", "waiting"):
        meta.append(f"blocks {weight}")
        meta.append(f"merged {it['at'][5:]}")
    if it["state"] == "waiting":
        meta.append(f"waits for: {it.get('note') or '?'}")
    elif it["state"] == "done":
        meta.append(f"passed {it.get('closed', '')[5:]}" + (f": {it['note']}" if it.get("note") else ""))
    elif it["state"] == "failed":
        meta.append(f"failed {it.get('closed', '')[5:]}" + (f" → {it['note']}" if it.get("note") else ""))
    elif it["state"] == "covered":
        meta.append(f"covered by {it.get('note') or '?'}")
    elif it["state"] == "dropped":
        meta.append(f"dropped {it.get('closed', '')[5:]}: not ours to check" + (f", {it['note']}" if it.get("note") else ""))
    lines = [f"<!-- item {note_json(it)} -->", f"{first} _({' · '.join(meta)})_"]
    if it["state"] not in FINISHED:
        # "1\\." keeps GitHub from turning the steps into a nested list it renumbers (i, ii, iii).
        lines += ["  " + re.sub(r"^(\s*)(\d+)\. ", r"\1\2\\. ", ln) if ln.strip() else "" for ln in text[1:]]
    return "\n".join(lines)


def rebuild(n, items):
    cutoff = (dt.date.today() - dt.timedelta(days=KEEP_FINISHED_DAYS)).isoformat()
    for it in items:  # the owner's ticks
        if it.get("_ticked") and it["state"] in ("open", "waiting"):
            it["state"], it["closed"] = "done", TODAY
            it.setdefault("note", "")
        elif it.get("_ticked") is False and it["state"] in FINISHED:
            it["state"] = "open"  # unticked by hand: back on the list
    items = [it for it in items if it["state"] not in FINISHED or it.get("closed", TODAY) >= cutoff]
    live = [it for it in items if it["state"] in ("open", "waiting")]
    w = blocks(it["spec"] for it in live)
    key = lambda it: (-w.get(it["spec"], 0), it["at"], it["id"])

    parts = [HEADER]
    groups = {}
    for it in live:
        if it["state"] == "open" and it["kind"] != "dev":
            groups.setdefault(it["kind"], []).append(it)
    for kind in sorted(groups, key=lambda k: (-sum(w.get(i["spec"], 0) for i in groups[k]), k)):
        g = sorted(groups[kind], key=key)
        parts.append(f"## {SITTINGS[kind]} ({len(g)}, blocks {sum(w.get(i['spec'], 0) for i in g)})")
        if SETUPS.get(kind):
            parts.append(f"<!-- setup {json.dumps({'kind': kind})} -->\n**Set up once for this sitting:**\n{SETUPS[kind]}")
        parts += [render_item(i, w.get(i["spec"], 0)) for i in g]
    if not groups:
        parts.append("## Nothing needs you now")
    waiting = sorted((i for i in live if i["state"] == "waiting"), key=key)
    if waiting:
        parts.append(f"## Waiting ({len(waiting)})")
        parts += [render_item(i, w.get(i["spec"], 0)) for i in waiting]
    dev = sorted((i for i in live if i["state"] == "open" and i["kind"] == "dev"), key=key)
    if dev:
        parts.append(f"## An agent proves these on dev ({len(dev)})")
        parts += [render_item(i, w.get(i["spec"], 0)) for i in dev]
    idle = [k for k in SETUPS if SETUPS[k] and k not in groups]
    if idle:  # kept for the next check in that sitting
        parts.append("<details><summary>Setups for sittings with nothing to do now</summary>\n")
        parts += [f"<!-- setup {json.dumps({'kind': k})} -->\n**Set up once for {SITTINGS.get(k, k)}:**\n{SETUPS[k]}" for k in sorted(idle)]
        parts.append("</details>")
    fin = sorted((i for i in items if i["state"] in FINISHED), key=lambda i: i.get("closed", ""), reverse=True)
    if fin:
        parts.append(f"<details><summary>Finished in the last {KEEP_FINISHED_DAYS} days ({len(fin)})</summary>\n")
        parts += [render_item(i, 0) for i in fin]
        parts.append("</details>")
    body = "\n\n".join(parts) + "\n"
    while len(body) > 240000 and fin:  # well under what GitHub accepts (an 80,000-character body is fine)
        fin.pop()
        body = body[: body.rfind("<!-- item ")] + "</details>\n"
    gh("issue", "edit", str(n), "-R", REPO, "--body-file", "-", stdin=body)


# --- adding ----------------------------------------------------------------------------------
def kind_of(tag):
    t = (tag or "").strip().lower()
    t = ALIASES.get(t, t)
    return t if t in KINDS else "other"


def next_id(items, spec):
    used = [int(i["id"].split(".")[1]) for i in items if i["spec"] == spec and "." in i["id"]]
    return f"{spec}.{max(used, default=0) + 1}"


def parse_checks(body):
    """The items of a pull request body's "## Checks after merge" (or older "Check by hand later") section."""
    lines, on, items = body.splitlines(), False, []
    for line in lines:
        if re.match(r"^#{1,6}\s*(checks? after merge|check by hand later|checks by hand)\b", line, re.I):
            on = True
            continue
        if not on:
            continue
        if re.match(r"^#{1,6}\s", line) or line.startswith("---") or "Generated with" in line:
            break
        m = re.match(r"^(?:[-*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$", line)
        if m:
            items.append([m.group(1)])
        elif items and line.strip() and line[:1].isspace():
            items[-1].append(line.strip() if not line.lstrip().startswith(("-", "*")) else "- " + line.lstrip()[2:])
    out = []
    for it in items:
        first = it[0].strip()
        tag = re.match(r"^\[([A-Za-z-]+)\]\s*(.*)$", first)
        kind, first = (kind_of(tag.group(1)), tag.group(2)) if tag else ("other", first)
        if re.match(r"^(nothing|none)\b", first, re.I) and len(it) == 1:
            continue
        out.append((kind, "\n".join([first] + it[1:])))
    return out


def spec_of(body, pr):
    """The spec a pull request's checks belong to: the parent of the issue it closes (or is part of), else that issue."""
    m = re.search(r"(?i)\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|part of)\s+#(\d+)", body or "")
    if not m:
        return pr
    n = int(m.group(1))
    r = subprocess.run(["gh", "api", "graphql", "-f",
                        f"query={{ repository(owner: \"{OWNER}\", name: \"{NAME}\") {{ issue(number: {n}) {{ parent {{ number }} }} }} }}",
                        "--jq", ".data.repository.issue.parent.number // empty"], capture_output=True, text=True)
    return int(r.stdout.strip()) if r.stdout.strip().isdigit() else n


WHY_NOT = re.compile(r"(?im)^\W*why not automated\W*:")
REFUSED = "no `Why not automated:` line, so a machine may drive it: automate it, or add the line and set it open"


def add_pr(items, pr):
    """Adds a merged pull request's checks. An owner item (any kind but dev) without a
    `Why not automated:` line is added failed, with why, and printed: see the format in --help."""
    if any(i.get("pr") == pr for i in items):
        return 0
    d = json.loads(gh("pr", "view", str(pr), "-R", REPO, "--json", "body,mergedAt,number"))
    if not d.get("mergedAt"):
        return 0
    spec, added = spec_of(d["body"], pr), 0
    for kind, text in parse_checks(d["body"] or ""):
        it = {"id": next_id(items, spec), "kind": kind, "spec": spec, "pr": pr,
              "at": d["mergedAt"][:10], "state": "open", "text": text}
        if kind != "dev" and not WHY_NOT.search(text):
            it.update(state="failed", closed=TODAY, note=REFUSED)
            print(f"refused {it['id']} [{kind}] from #{pr}: {REFUSED}\n" + "\n".join("  " + ln for ln in text.splitlines()))
        items.append(it)
        added += 1
    return added


def find(items, ident):
    for it in items:
        if it["id"] == ident:
            return it
    raise SystemExit(f"no item {ident}")


def opt(args, name, default=None):
    if name in args:
        i = args.index(name)
        v = args[i + 1]
        del args[i:i + 2]
        return v
    return default


def main(argv):
    if not argv or argv[0] in ("-h", "--help", "help"):
        print(__doc__)
        return
    cmd, args = argv[0], argv[1:]
    n = ensure_issue()
    if cmd == "issue":
        print(n)
        return
    items = load(n)
    if cmd == "list":
        kind, state, ident = opt(args, "--kind"), opt(args, "--state"), opt(args, "--id")
        for it in items:
            if (not kind or it["kind"] == kind) and (not state or it["state"] == state) and (not ident or it["id"] == ident):
                print(json.dumps({k: v for k, v in it.items() if not k.startswith("_")}, ensure_ascii=False))
        return
    if cmd == "add-pr":
        print(f"added {add_pr(items, int(args[0]))} item(s) from #{args[0]}")
    elif cmd == "sync":
        days = int(opt(args, "--days", "7"))
        since = (dt.date.today() - dt.timedelta(days=days)).isoformat()
        # Never earlier than the issue itself: checks from before it were migrated by hand
        # (re-importing them flooded MeatGeek's issue with 139 duplicates).
        created = gh("issue", "view", str(n), "-R", REPO, "--json", "createdAt", "-q", ".createdAt").strip()
        since = max(since, created[:19])
        prs = gh("pr", "list", "-R", REPO, "--state", "merged", "--search", f"merged:>={since}", "--limit", "200",
                 "--json", "number,mergedAt", "-q", f'.[] | select(.mergedAt >= "{since}") | .number').split()
        print(f"added {sum(add_pr(items, int(p)) for p in prs)} item(s) from {len(prs)} pull request(s) merged since {since}")
    elif cmd == "add":
        spec = int(opt(args, "--spec"))
        it = {"id": next_id(items, spec), "kind": kind_of(opt(args, "--kind")), "spec": spec,
              "pr": int(opt(args, "--pr", spec)), "at": opt(args, "--at", TODAY),
              "state": opt(args, "--state", "open"), "text": opt(args, "--text")}
        note = opt(args, "--note")
        if note:
            it["note"] = note
        items.append(it)
        print(it["id"])
    elif cmd == "set":
        it, state, note = find(items, args[0]), args[1], opt(args[2:], "--note")
        if state not in STATES:
            raise SystemExit(f"state must be one of {sorted(STATES)}")
        it["state"], it["_ticked"] = state, None
        if state in FINISHED:
            it["closed"] = TODAY
        if note is not None:
            it["note"] = note
    elif cmd == "text":
        it, text = find(items, args[0]), opt(args[1:], "--text")
        if not text:
            raise SystemExit("text needs --text")
        it["text"] = text
    elif cmd == "setup":
        kind, text = kind_of(args[0]), opt(args[1:], "--text")
        if text is None:
            print(SETUPS.get(kind, ""))
            return
        SETUPS[kind] = text.strip()
    elif cmd == "move":
        it, kind, note = find(items, args[0]), kind_of(args[1]), opt(args[2:], "--note")
        it["kind"] = kind
        if note:
            it["text"] = it["text"].rstrip() + f"\n_Agent: {note}_"
    elif cmd == "comment":
        text = args[0].strip()
        m = re.match(r"(?is)^wait\s+(\S+?)[:\s]\s*(.+)$", text)
        r = re.match(r"(?i)^ready\s+(\S+)", text)
        if m:
            it = find(items, m.group(1).rstrip(":"))
            it["state"], it["note"], it["_ticked"] = "waiting", m.group(2).strip().splitlines()[0], None
        elif r:
            it = find(items, r.group(1).rstrip(":"))
            it["state"], it["_ticked"] = "open", None
        else:
            print("not a wait or ready comment; nothing to do")
            return
    elif cmd != "rank":
        raise SystemExit(f"unknown command {cmd}; see --help")
    rebuild(n, items)


if __name__ == "__main__":
    main(sys.argv[1:])

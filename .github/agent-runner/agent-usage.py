import json
import math
import sys
# Prints one agent-usage annotation from claude-code-action's execution file, a JSON array of the
# Agent SDK's messages whose last "result" message holds the run's totals (num_turns,
# total_cost_usd, duration_ms, usage). Tokens in count input plus cache reads and cache writes.
# A missing or unreadable file, or a field that is not there or not a finite number, prints
# nothing; it always exits 0.


def num(v):
    if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v):
        return v
    return None


try:
    with open(sys.argv[1]) as f:
        messages = json.load(f)
    result = [m for m in messages if isinstance(m, dict) and m.get("type") == "result"][-1]
    u = result["usage"]
    usage = {
        "turns": num(result["num_turns"]),
        "costUsd": num(result["total_cost_usd"]),
        "input": num(u["input_tokens"]),
        "output": num(u["output_tokens"]),
        "durationMs": num(result["duration_ms"]),
    }
    cache = [num(u.get(k, 0)) for k in ("cache_read_input_tokens", "cache_creation_input_tokens")]
    if None in usage.values() or None in cache:
        sys.exit(0)
    usage["input"] += sum(cache)
    print("::notice title=agent-usage::" + json.dumps(usage, separators=(",", ":")))
except Exception:
    pass

// A group's self-test beside its live proof (#749): it runs on the fake clock, so it stays in scope and this sleep is a hit.
await new Promise(r => setTimeout(r, 30_000));

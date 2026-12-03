# ODC Champions 2026 — CodinGame Bot

JavaScript/Node.js bot for the **ODC Champions 2026** competition on CodinGame.

## Project Structure

```
├── AGENTS.md              # Development guide & rules (source of truth)
├── README.md              # This file
├── bot.js                 # Final deliverable (submitted to CodinGame)
├── best_bot.js            # Best validated version backup
├── versions/              # Version history (one file per iteration)
│   ├── bot_v001_baseline.js
│   ├── bot_v002_parser.js
│   └── bot_v003_heuristic.js
├── tests/
│   ├── inputs/            # Test case input files
│   └── notes.md           # Test cases to implement
└── results/
    ├── matches.csv        # Match metrics (win rate, score, time, crashes)
    └── changelog.md       # Iteration log with decisions
```

## Development Workflow

Follows the **Mandatory Iteration Protocol** from `AGENTS.md` (section 11):

1. **Observe** — Identify concrete issue from logs/replays
2. **Formulate** — Write testable hypothesis
3. **Isolate** — Single primary change per iteration
4. **Backup** — Preserve last working version in `versions/`
5. **Implement** — Minimal, readable edits
6. **Verify** — Parsing, legal actions, output format, time budget
7. **Test** — Run comparable matches
8. **Measure** — Compare metrics vs baseline
9. **Decide** — Keep, tune, or revert
10. **Document** — Update `changelog.md` and `best_bot.js` if justified

## Key Rules (from AGENTS.md)

- **Single file deliverable**: `bot.js` must be standalone, no imports, no `require()`, no filesystem access
- **Zero crashes**: Valid fallback action on every turn
- **Time budget**: ~35ms/turn (800ms first turn) with safety margin
- **No stdout pollution**: Use `console.error()` for diagnostics only
- **Version everything**: Never overwrite `best_bot.js` without backup
- **Measure, don't assume**: Every change needs comparative match data

## Running Locally

The CodinGame environment provides `readline()` globally. For local testing:

```bash
# Simulate input from a test file
cat tests/inputs/sample.txt | node bot.js
```

## Submission

Only `bot.js` is submitted to CodinGame. It must:
- Compile/run in the CodinGame Node.js runtime
- Read from `readline()` per official protocol
- Write commands to `stdout` via `console.log()`
- Never output debug info to `stdout`

## Tracking Progress

| File | Purpose |
|------|---------|
| `results/matches.csv` | Quantitative results per version/opponent/seed |
| `results/changelog.md` | Qualitative log: goal, change, test results, decision |
| `tests/notes.md` | Test case checklist (section 9.1) |

## Current Status

| Version | Goal | Status |
|---------|------|--------|
| v001 | Legal & stable baseline | Scaffolded |
| v002 | Robust parser | Scaffolded |
| v003 | Baseline heuristic | Scaffolded |

See `results/changelog.md` for detailed history.

## Resources

- [CodinGame Platform](https://www.codingame.com/)
- [ODC Champions 2026 Rules](<add-link-when-available>)
- `AGENTS.md` — Complete development guide
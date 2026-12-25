# Supplemental replay experiments

From the repository root, using Node.js 24:

```sh
npm run benchmark:agentic-rl
node windops/training/benchmark-agentic-rl-review.mjs
```

The second command verifies the main benchmark against the checked-in fault index. Run it with `--baseline DIRECTORY` if the main benchmark was written outside its default output directory. Use `--out DIRECTORY` to save the supplemental outputs separately. The reported run used split seed 47, policy seeds 42–45, 12 epochs, and Node.js 24.15.0. The catalog SHA-256 is in `report.json` and is calculated over the parsed index records in their input order.

- `report.json` contains policy outcomes, code-cluster bootstrap intervals, validation-selected operating points, and Q checkpoints used for the added comparisons.
- `scenarios.csv.gz` contains one row per evaluated policy and scenario. Within a paired comparison, `scenario_index` identifies the same target and profile. `code_digest` identifies the bootstrap cluster. The outcome categories distinguish name errors, citation errors, joint errors, correct answers, and deferrals.
- Each character in `action_indices` represents one action in time order. The indices 0 through 7 encode deferral, answer, manual lookup, alarm lookup, general clarification, model clarification, manufacturer clarification, and wind-farm clarification.

The replay uses the workspace fault index and simulated observations. The supplemental protocol was specified after reviewing the original benchmark, so its intervals describe exploratory comparisons of fixed policies and test codes. The observation perturbations and their frequencies are synthetic.

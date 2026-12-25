# ICML figures for fault-code disambiguation

The figures use the fixed test split of 127 complete fault codes and 4,446 replay scenarios. Operator replies and alarm scope cues are simulated. All figures are 6.75 inches wide, matching the ICML two-column text area. The PDF and SVG have editable text. The PNGs are 600-dpi previews.

## Captions

**Cost and error across clarification limits.** Panels a–c allow zero, one, and two clarifications per episode, respectively. The error rate is the fraction of all scenarios with an incorrect explanation or an inapplicable citation. Mean interaction cost includes clarifications, manual lookups, and alarm lookups. Each blue circle represents one of four training seeds on the same holdout. Some points overlap. Each rule marker represents the setting with the highest validation reward at that limit.

**Profile-wise errors and deferrals.** Panel a shows the number of errors and panel b shows deferrals, with at most one clarification. Each observation profile applies to the same 741 target catalog entries. The rule points show their selected validation settings and the blue points show individual training seeds. All four learned seeds have the same error counts within each profile. Their deferral counts are identical except in the profile with initial manufacturer, where one seed has one additional deferral.

**Paired feature ablation.** Each point shows the test error rate of a retrained variant minus that of the full Q-policy with the same nominal training seed, in percentage points. Panels a–c allow zero, one, and two clarifications per episode. Negative values indicate fewer errors after excluding the feature group. These are paired observations from the same fixed holdout. The analysis does not match policies by realized cost.

## Source data and reproduction

The plotting script reads the benchmark report, profile breakdown, and both ablation reports from `generated-knowledge/windops-training/fixed-holdout-benchmark/`. The CSV beside each figure records every plotted value. The selected policy comparisons and individual seed points are descriptive. No confidence intervals, tests, or multiple-comparison corrections are applied.

From the repository root, with Matplotlib installed, run the following command and substitute the path to the installed nature-figure scripts directory.

```text
python docs/icml-2027/figures/plot_results.py --skill-scripts PATH_TO_NATURE_FIGURE_SCRIPTS
```

The alignment and collision audit reports are stored beside the figures. The PDF text audit found a minimum rendered font size of 7 pt in each figure. The figures are exported at the ICML text width and use per-seed marks and vector PDFs, accounting for the static warnings about the generic width, absence of uncertainty bars, and absence of TIFF.

## Supplemental replay figures

- `04_citation_objective` shows the complete outcome distribution for the name-only and joint planning objectives. Both policies use joint grading. The mixed-name and citation-only slices contain 4,446 and 3,282 scenarios.
- `05_q_feature_comparison` pairs the original and augmented Q policies by training seed on the original observations. The dashed line shows the fixed VOI comparator.
- `06_observation_shifts` reports joint error, deferral, and mean return across the original and two perturbed observation mechanisms. Replicate positions are offset horizontally to expose overlapping points.

Each supplemental figure reads `../experiments/report.json` and exports the plotted values alongside editable PDF and SVG files and a 600-dpi PNG. Run from the repository root:

```text
python docs/icml-2027/figures/plot_supplemental.py --skill-scripts PATH_TO_NATURE_FIGURE_SCRIPTS
```

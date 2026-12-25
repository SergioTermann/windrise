"""Plot the supplemental replay comparisons at the ICML text width."""

import argparse
import sys
from pathlib import Path

from plot_results import HERE, legend, panel_label, plt, read_report, save


BASE = ("Original Q", "#174A86", "o")
AUGMENTED = ("Q with added features", "#00766A", "s")
VOI = ("One-step VOI", "#943E23", "^")
STYLES = dict(q=BASE, enriched=AUGMENTED, voi=VOI)
CONDITIONS = [
    ("original", "Original"),
    ("decoupled", "Permuted\nalarms"),
    ("wrong-alarm", "Wrong\nalarm value"),
]
OUTCOMES = {
    "correct": ("Correct", "#006D63"),
    "citationOnly": ("Citation only wrong", "#AA4F2D"),
    "labelOnly": ("Name only wrong", "#7956A3"),
    "both": ("Name and citation wrong", "#573856"),
    "abstain": ("Deferred", "#A5AFBC"),
}


def setup_grid(ax, axis="x"):
    ax.grid(axis=axis, color="#DCE1E6", linewidth=0.55)
    ax.set_axisbelow(True)


def citation_objective(report, output, audit):
    fig, axes = plt.subplots(1, 2, figsize=(6.75, 2.55), sharex=True)
    fig.subplots_adjust(left=0.18, right=0.98, bottom=0.235, top=0.72, wspace=0.23)
    slices = [("mixed", "Multiple fault names"), ("citation-only", "One fault name")]
    plotted = [key for key in OUTCOMES if any(
        report["policies"][f"{subset}/1/{policy}"]["outcomes"][key]
        for subset, _ in slices for policy in ("label-1", "citation-1")
    )]
    rows = []
    artists = {}
    for i, (ax, (subset, label)) in enumerate(zip(axes, slices)):
        for y, policy in enumerate(("label-1", "citation-1")):
            result = report["policies"][f"{subset}/1/{policy}"]
            n = result["total"]
            left = 0
            for key in OUTCOMES:
                count = result["outcomes"][key]
                share = 100 * count / n
                if count:
                    title, color = OUTCOMES[key]
                    bar = ax.barh(y, share, left=left, height=0.46, color=color, label=title,
                                  edgecolor="white", linewidth=0.5)
                    artists[key] = bar
                    if share >= 15:
                        ink = "#17202D" if key == "abstain" else "white"
                        ax.text(left + share / 2, y, f"{count:,}", va="center", ha="center",
                                color=ink, fontsize=8)
                rows.append(dict(test_slice=subset, policy=policy, scenarios=n, outcome=key,
                                 count=count, percent=share, mean_cost=result["meanCost"],
                                 mean_return=result["meanReward"]))
                left += share
        ax.set_title(f"{label} ({n:,})", pad=7)
        ax.set(xlim=(0, 100), ylim=(1.67, -0.67), xticks=(0, 25, 50, 75, 100),
               yticks=(0, 1))
        ax.set_yticklabels(("Name objective", "Name and citation") if i == 0 else ("", ""))
        ax.tick_params(axis="y", length=0, pad=5)
        ax.spines["left"].set_visible(False)
        setup_grid(ax)
        panel_label(ax, "ab"[i])
    fig.legend([artists[key] for key in plotted], [OUTCOMES[key][0] for key in plotted],
               loc="upper center", bbox_to_anchor=(0.55, 0.99), ncol=len(plotted))
    fig.text(0.58, 0.065, "Test scenarios (%)", ha="center")
    save(fig, output, "04_citation_objective", rows, audit)


def q_features(report, output, audit):
    fig, axes = plt.subplots(1, 2, figsize=(6.75, 2.65))
    fig.subplots_adjust(left=0.12, right=0.98, bottom=0.245, top=0.73, wspace=0.26)
    seeds = report["policySeeds"]
    baseline = report["policies"]["original/1/voi"]
    fields = [
        ("error", 100, "Joint error (%)", (-0.04, 1.60)),
        ("meanReward", 1, "Mean return", (0.29, 0.402)),
    ]
    rows = []
    for i, (ax, (field, factor, xlabel, limits)) in enumerate(zip(axes, fields)):
        ax.axvline(baseline[field] * factor, color=VOI[1], linestyle="--", linewidth=1.1, zorder=2)
        rows.append(dict(metric=field, policy="voi", seed="", value=baseline[field] * factor,
                         scenarios=baseline["total"]))
        for j, seed in enumerate(seeds):
            points = []
            for kind, key in [("q", f"q-{seed}"), ("enriched", f"enriched-q-{seed}")]:
                metrics = report["policies"][f"original/1/{key}"]
                value = metrics[field] * factor
                points.append(value)
                _, color, marker = STYLES[kind]
                ax.scatter(value, j, marker=marker, color=color, s=31, zorder=4,
                           edgecolor="white", linewidth=0.55)
                rows.append(dict(metric=field, policy=kind, seed=seed, value=value,
                                 scenarios=metrics["total"]))
            ax.plot(points, [j, j], color="#9DAAB6", linewidth=0.85, zorder=3)
        ax.set(xlim=limits, ylim=(len(seeds) - 0.5, -0.5), xlabel=xlabel, yticks=range(len(seeds)))
        ax.set_yticklabels(seeds if i == 0 else [""] * len(seeds))
        ax.tick_params(axis="y", length=0)
        setup_grid(ax)
        panel_label(ax, "ab"[i])
    axes[0].set_ylabel("Training seed")
    handles = [
        plt.Line2D([], [], lw=0, marker=BASE[2], color=BASE[1], label=BASE[0], markersize=5),
        plt.Line2D([], [], lw=0, marker=AUGMENTED[2], color=AUGMENTED[1], label=AUGMENTED[0], markersize=5),
        plt.Line2D([], [], lw=1.1, linestyle="--", color=VOI[1], label=VOI[0]),
    ]
    fig.legend(handles=handles, loc="upper center", bbox_to_anchor=(0.53, 0.99), ncol=3)
    save(fig, output, "05_q_feature_comparison", rows, audit)


def observation_shifts(report, output, audit):
    fig, axes = plt.subplots(1, 3, figsize=(6.75, 2.75))
    fig.subplots_adjust(left=0.085, right=0.985, bottom=0.205, top=0.75, wspace=0.44)
    fields = [
        ("error", 100, "Joint error (%)", (-0.15, 5.05)),
        ("deferral", 100, "Deferral (%)", (27, 73)),
        ("meanReward", 1, "Mean return", (-0.075, 0.45)),
    ]
    rows = []
    for i, (ax, (field, factor, title, limits)) in enumerate(zip(axes, fields)):
        for j, (condition, _) in enumerate(CONDITIONS):
            for policy, offset in [("q", -0.23), ("enriched", 0), ("voi", 0.23)]:
                _, color, marker = STYLES[policy]
                seeds = [None] if policy == "voi" else report["policySeeds"]
                keys = ["voi"] if policy == "voi" else [
                    f"{'q' if policy == 'q' else 'enriched-q'}-{seed}" for seed in seeds
                ]
                for k, (seed, key) in enumerate(zip(seeds, keys)):
                    data = report["policies"][f"{condition}/1/{key}"]
                    value = data[field] * factor
                    spread = 0 if seed is None else (k - (len(seeds) - 1) / 2) * 0.043
                    ax.scatter(j + offset + spread, value, color=color, marker=marker, s=19,
                               edgecolor="white", linewidth=0.32, zorder=3)
                    rows.append(dict(condition=condition, metric=field, policy=policy,
                                     seed="" if seed is None else seed, value=value,
                                     scenarios=data["total"]))
        ax.set(xlim=(-0.45, 2.45), ylim=limits, xticks=range(len(CONDITIONS)))
        ax.set_xticklabels([label for _, label in CONDITIONS])
        ax.tick_params(axis="x", length=0, pad=5)
        ax.set_title(title, pad=7)
        setup_grid(ax, axis="y")
        if field == "meanReward":
            ax.axhline(0, color="#9DAAB6", linewidth=0.7)
        panel_label(ax, "abc"[i])
    legend(fig, STYLES)
    save(fig, output, "06_observation_shifts", rows, audit)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--skill-scripts", type=Path, required=True)
    parser.add_argument("--results", type=Path, default=HERE.parent / "experiments")
    parser.add_argument("--output", type=Path, default=HERE)
    args = parser.parse_args()
    sys.path.insert(0, str(args.skill_scripts.resolve()))
    from audit_panel_alignment import require_matplotlib_panel_alignment

    report = read_report(args.results, "report")
    if report["protocol"] != "citation-objective-and-observation-shift-v1":
        raise ValueError("Unsupported supplemental benchmark protocol")
    args.output.mkdir(parents=True, exist_ok=True)
    for draw in (citation_objective, q_features, observation_shifts):
        draw(report, args.output, require_matplotlib_panel_alignment)


if __name__ == "__main__":
    main()

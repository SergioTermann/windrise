"""Render the fixed-holdout results at the ICML two-column width."""

import argparse
import csv
import json
import sys
from pathlib import Path

import matplotlib

matplotlib.use("Agg")

import matplotlib.pyplot as plt
from matplotlib.lines import Line2D


HERE = Path(__file__).resolve().parent
RESULTS = HERE.parents[2] / "generated-knowledge/windops-training/fixed-holdout-benchmark"
CHANNELS = [
    ("model", "Model"),
    ("brand-site", "Manufacturer and farm"),
    ("site", "Farm"),
    ("all", "Initial manufacturer"),
    ("alarm-only", "Alarm only"),
    ("unavailable", "Empty alarm"),
]
POLICIES = {
    "aeg": ("Validation-tuned AEG", "#666C74", "s"),
    "entropy": ("Information gain", "#85719D", "D"),
    "voi": ("One-step VOI", "#00766A", "^"),
    "learned": ("Learned Q-policy", "#174A86", "o"),
}
VARIANTS = {
    "no-gain": ("Gain excluded", "#AB5128", "o"),
    "no-interactions": ("Interactions excluded", "#595B94", "s"),
}

plt.rcParams.update({
    "font.family": "sans-serif",
    "font.sans-serif": ["Arial", "DejaVu Sans"],
    "font.size": 8,
    "pdf.fonttype": 42,
    "svg.fonttype": "none",
    "axes.spines.top": False,
    "axes.spines.right": False,
    "axes.linewidth": 0.65,
    "axes.labelsize": 8,
    "axes.titlesize": 8,
    "xtick.labelsize": 7,
    "ytick.labelsize": 7,
    "legend.fontsize": 7,
    "legend.frameon": False,
})


def read_report(directory, name):
    return json.loads((directory / f"{name}.json").read_text(encoding="utf-8"))


def panel_label(ax, letter):
    ax.text(0, 1.06, letter, transform=ax.transAxes, fontsize=10, fontweight="bold")


def legend(fig, styles):
    handles = [
        Line2D([], [], marker=marker, color=color, linestyle="none", label=label, markersize=5)
        for label, color, marker in styles.values()
    ]
    fig.legend(handles=handles, loc="upper center", bbox_to_anchor=(0.5, 0.99), ncol=len(handles))


def save(fig, output, name, rows, require_matplotlib_panel_alignment):
    require_matplotlib_panel_alignment(
        fig, json_out=output / f"{name}.alignment.json", require_panel_labels=True, strict=True
    )
    fig.savefig(output / f"{name}.pdf")
    fig.savefig(output / f"{name}.svg")
    fig.savefig(output / f"{name}.png", dpi=600)
    plt.close(fig)
    with (output / f"{name}.csv").open("w", newline="", encoding="utf-8") as file:
        writer = csv.DictWriter(file, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)


def cost_and_error(report, output, audit):
    fig, axes = plt.subplots(1, 3, figsize=(6.75, 2.45), sharex=True, sharey=True)
    fig.subplots_adjust(left=0.105, right=0.985, bottom=0.22, top=0.73, wspace=0.19)
    rows = []
    for budget, ax in enumerate(axes):
        baseline = report["baselines"][budget]
        assert baseline["budget"] == budget
        points = [
            ("aeg", "", baseline["aeg"]["metrics"]),
            ("entropy", "", baseline["families"]["entropy"][0]["metrics"]),
            ("voi", "", baseline["families"]["voi"][0]["metrics"]),
        ] + [
            ("learned", run["policySeed"], run["results"][budget]["learned"])
            for run in report["runs"]
        ]
        for policy, seed, metrics in points:
            _, color, marker = POLICIES[policy]
            x, y = metrics["meanCost"], 100 * metrics["wrongRate"]
            ax.scatter(x, y, marker=marker, color=color, s=20 if seed else 30,
                       alpha=0.70 if seed else 1, edgecolors="white", linewidths=0.4)
            rows.append(dict(budget=budget, policy=policy, seed=seed, scenarios=metrics["total"],
                             mean_cost=x, error_pct=y, deferral_pct=100 * metrics["abstainRate"]))
        ax.set_title(f"{budget} allowed", pad=7)
        ax.set_xlim(0.05, 0.28)
        ax.set_ylim(-0.18, 4.75)
        ax.set_xticks([0.05, 0.10, 0.15, 0.20, 0.25])
        ax.set_yticks([0, 1, 2, 3, 4])
        ax.grid(axis="y", linewidth=0.45, color="#DCE1E6")
        ax.set_axisbelow(True)
        panel_label(ax, "abc"[budget])
    axes[0].set_ylabel("Error rate (%)")
    fig.text(0.545, 0.045, "Mean interaction cost", ha="center")
    legend(fig, POLICIES)
    save(fig, output, "01_cost_and_error", rows, audit)


def outcomes_by_profile(report, output, audit):
    fig, axes = plt.subplots(1, 2, figsize=(6.75, 2.85), sharey=True)
    fig.subplots_adjust(left=0.235, right=0.98, bottom=0.22, top=0.77, wspace=0.17)
    condition = next(item for item in report["budgets"] if item["budget"] == 1)
    rows = []
    for entry in condition["rows"]:
        if entry["name"] not in ("aeg", "entropy", "voi") and not entry["name"].startswith("rl-"):
            raise ValueError(f"Unexpected policy: {entry['name']}")
        name, _, seed = entry["name"].partition("-")
        policy = "learned" if seed else name
        for index, (key, _) in enumerate(CHANNELS):
            metrics = entry["profiles"][key]
            assert metrics["total"] == 741
            offset = {"aeg": -0.25, "entropy": -0.08, "voi": 0.08, "learned": 0.25}[policy]
            _, color, marker = POLICIES[policy]
            for axis, field in zip(axes, ("wrong", "abstain")):
                axis.scatter(metrics["outcomes"][field], index + offset, color=color, marker=marker,
                             s=18, alpha=0.75 if seed else 1, edgecolors="white", linewidths=0.3)
            rows.append(dict(profile=key, policy=policy, seed=seed, scenarios=metrics["total"],
                             errors=metrics["outcomes"]["wrong"], deferrals=metrics["outcomes"]["abstain"]))
    for index, (ax, label, limits, ticks) in enumerate(zip(
        axes, ("Errors", "Deferrals"), ((-7, 81), (-30, 780)), ([0, 20, 40, 60, 80], [0, 200, 400, 600, 750])
    )):
        ax.set_xlabel(label)
        ax.set_xlim(*limits)
        ax.set_xticks(ticks)
        ax.grid(axis="x", linewidth=0.45, color="#DCE1E6")
        ax.set_axisbelow(True)
        ax.set_yticks(range(len(CHANNELS)), [label for _, label in CHANNELS])
        ax.set_ylim(len(CHANNELS) - 0.5, -0.5)
        ax.tick_params(axis="y", length=0)
        panel_label(ax, "ab"[index])
    legend(fig, POLICIES)
    save(fig, output, "02_outcomes_by_profile", rows, audit)


def feature_ablation(report, reports, output, audit):
    fig, axes = plt.subplots(1, 3, figsize=(6.75, 2.45), sharex=True, sharey=True)
    fig.subplots_adjust(left=0.12, right=0.98, bottom=0.22, top=0.73, wspace=0.19)
    rows = []
    seeds = report["policySeeds"]
    full = {run["policySeed"]: run for run in report["runs"]}
    for budget, ax in enumerate(axes):
        for variant_index, (variant, ablation) in enumerate(reports.items()):
            assert ablation["catalogSha256"] == report["catalogSha256"]
            assert ablation["splitSeed"] == report["splitSeed"]
            assert [run["policySeed"] for run in ablation["runs"]] == seeds
            _, color, marker = VARIANTS[variant]
            for run in ablation["runs"]:
                seed = run["policySeed"]
                base = full[seed]["results"][budget]["learned"]
                changed = run["results"][budget]["metrics"]
                assert base["total"] == changed["total"]
                difference = 100 * (changed["outcomes"]["wrong"] - base["outcomes"]["wrong"]) / base["total"]
                x = seeds.index(seed) + (-0.14, 0.14)[variant_index]
                ax.plot(x, difference, marker=marker, color=color, linestyle="none", markersize=5)
                rows.append(dict(budget=budget, seed=seed, variant=variant,
                                 scenarios=base["total"], full_errors=base["outcomes"]["wrong"],
                                 variant_errors=changed["outcomes"]["wrong"], error_difference_pp=difference))
        ax.axhline(0, color="#9BA2AA", linewidth=0.8, linestyle="--", zorder=0)
        ax.set_title(f"{budget} allowed", pad=7)
        ax.set_xticks(range(len(seeds)), seeds)
        ax.set_xlim(-0.48, len(seeds) - 0.52)
        ax.set_ylim(-0.65, 2.92)
        ax.set_yticks([-0.5, 0, 1, 2])
        ax.grid(axis="y", linewidth=0.45, color="#DCE1E6", alpha=0.7)
        ax.set_axisbelow(True)
        panel_label(ax, "abc"[budget])
    axes[0].set_ylabel("Change in error rate (pp)")
    fig.text(0.55, 0.045, "Training seed", ha="center")
    legend(fig, VARIANTS)
    save(fig, output, "03_feature_ablation", rows, audit)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--skill-scripts", type=Path, required=True)
    parser.add_argument("--results", type=Path, default=RESULTS)
    parser.add_argument("--output", type=Path, default=HERE)
    args = parser.parse_args()
    sys.path.insert(0, str(args.skill_scripts.resolve()))
    from audit_panel_alignment import require_matplotlib_panel_alignment

    args.output.mkdir(parents=True, exist_ok=True)
    report = read_report(args.results, "report")
    profiles = read_report(args.results, "profile-breakdown")
    assert profiles["catalogSha256"] == report["catalogSha256"]
    assert profiles["splitSeed"] == report["splitSeed"]
    ablations = {variant: read_report(args.results, f"ablation-{variant}") for variant in VARIANTS}
    cost_and_error(report, args.output, require_matplotlib_panel_alignment)
    outcomes_by_profile(profiles, args.output, require_matplotlib_panel_alignment)
    feature_ablation(report, ablations, args.output, require_matplotlib_panel_alignment)


if __name__ == "__main__":
    main()

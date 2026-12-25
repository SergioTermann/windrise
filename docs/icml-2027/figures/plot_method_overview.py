"""Draw the catalog-backed replay as an open, three-panel schematic."""

import argparse
import sys
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import FancyArrowPatch, PathPatch
from matplotlib.path import Path as PlotPath


INK = "#172A37"
MUTED = "#50616C"
FAINT = "#BCCAD0"
BLUE = "#245779"
TEAL = "#007B6E"
RUST = "#AE4D33"
GOLD = "#9B6619"
WHITE = "#FFFFFF"

plt.rcParams.update({
    "font.family": "sans-serif",
    "font.sans-serif": ["Arial", "DejaVu Sans"],
    "font.size": 7.2,
    "pdf.fonttype": 42,
    "svg.fonttype": "none",
})


def label(ax, x, y, text, *, size=7.2, color=INK, bold=False, ha="left"):
    ax.text(x, y, text, ha=ha, va="center", fontsize=size, color=color,
            fontweight="bold" if bold else "normal", linespacing=1.23, zorder=5)


def dot(ax, x, y, color, *, size=17, fill=True):
    ax.scatter(x, y, s=size, facecolors=color if fill else WHITE,
               edgecolors=color, linewidths=0.9, zorder=4)


def curve(ax, points, color, *, width=1.0, end_arrow=False):
    codes = [PlotPath.MOVETO] + [PlotPath.CURVE4] * (len(points) - 1)
    path = PlotPath(points, codes)
    if end_arrow:
        artist = FancyArrowPatch(path=path, arrowstyle="-|>", color=color,
                                 linewidth=width, mutation_scale=8, zorder=2)
    else:
        artist = PathPatch(path, edgecolor=color, facecolor="none",
                           linewidth=width, capstyle="round", zorder=2)
    ax.add_patch(artist)


def header(ax, letter, title):
    ax.set(xlim=(0, 1), ylim=(0, 1))
    ax.set_axis_off()
    label(ax, 0.035, 0.94, letter, size=11, bold=True)
    label(ax, 0.16, 0.94, title, size=8.4, bold=True)
    ax.plot([0.035, 0.965], [0.886, 0.886], color=FAINT, lw=0.7)


def catalog(ax):
    header(ax, "a", "Narrow the catalog")
    label(ax, 0.06, 0.818, "Reported fault code", size=7.5, bold=True)
    label(ax, 0.06, 0.759, "Equipment model unknown", color=MUTED)
    dot(ax, 0.11, 0.668, BLUE, size=27)
    candidates = [
        (0.654, "Model A", "Brake pressure low", FAINT),
        (0.503, "Model B", "Brake pressure low", TEAL),
        (0.352, "Model C", "Pump timeout", FAINT),
    ]
    for y, model, fault, color in candidates:
        curve(ax, [(0.11, 0.668), (0.25, 0.668), (0.23, y), (0.40, y)],
              color, width=2.2 if color == TEAL else 1.0)
        dot(ax, 0.40, y, color, size=22, fill=color == TEAL)
        label(ax, 0.46, y + 0.022, model, bold=True)
        label(ax, 0.46, y - 0.026, fault, size=7, color=MUTED)

    curve(ax, [(0.40, 0.497), (0.48, 0.37), (0.24, 0.233), (0.15, 0.233)],
          TEAL, width=1.15, end_arrow=True)
    label(ax, 0.06, 0.168, "Observed scope: Model B", size=7.4, color=TEAL, bold=True)
    label(ax, 0.06, 0.091, "Only the matching reference\nremains eligible.", color=MUTED)


def decisions(ax):
    header(ax, "b", "Choose, observe, repeat")
    dot(ax, 0.145, 0.785, BLUE, size=28)
    label(ax, 0.205, 0.804, "Observe state", size=8, bold=True)
    label(ax, 0.205, 0.750, "Scope, evidence, budget", color=MUTED)
    curve(ax, [(0.145, 0.752), (0.145, 0.71), (0.145, 0.702), (0.145, 0.662)],
          BLUE, end_arrow=True)
    dot(ax, 0.145, 0.625, BLUE, size=24)
    label(ax, 0.205, 0.642, "Select an action", size=8, bold=True)
    label(ax, 0.205, 0.588, "Q-learning, entropy gate, IG, or VOI", size=7, color=MUTED)

    curve(ax, [(0.145, 0.598), (0.145, 0.557), (0.176, 0.530), (0.195, 0.496)],
          BLUE, end_arrow=True)
    label(ax, 0.205, 0.467, "Acquire information", size=7.7, color=BLUE, bold=True)
    label(ax, 0.945, 0.467, "Cost", size=7, color=MUTED, ha="right")
    for y, name, cost, color in [
        (0.409, "Ask operator", "0.12", BLUE),
        (0.354, "Read alarm", "0.09", GOLD),
        (0.299, "Query manual", "0.04", TEAL),
    ]:
        dot(ax, 0.225, y, color, size=13)
        label(ax, 0.270, y, name)
        label(ax, 0.945, y, cost, color=color, bold=True, ha="right")

    label(ax, 0.205, 0.226, "Update state and charge cost", bold=True)
    curve(ax, [(0.175, 0.226), (-0.025, 0.226), (0.014, 0.597), (0.077, 0.760),
               (0.089, 0.782), (0.105, 0.785), (0.119, 0.785)],
          BLUE, width=1.15, end_arrow=True)
    curve(ax, [(0.705, 0.64), (0.88, 0.64), (0.985, 0.653), (0.985, 0.561),
               (0.985, 0.47), (0.985, 0.395), (0.985, 0.24),
               (0.985, 0.135), (0.66, 0.138), (0.38, 0.138)],
          TEAL, width=0.85, end_arrow=True)
    label(ax, 0.205, 0.138, "Stop", size=7.6, color=TEAL, bold=True)
    label(ax, 0.205, 0.073, "Cite a retrieved manual or defer.", color=MUTED)


def score(ax):
    header(ax, "c", "Score the answer")
    label(ax, 0.06, 0.808, "Target: Model B", size=8.1, bold=True)
    label(ax, 0.06, 0.752, "Brake pressure low", color=MUTED)

    for x, text, align in [
        (0.06, "Cited model", "left"),
        (0.51, "Name\nmatch", "center"),
        (0.71, "Scope\nmatch", "center"),
        (0.96, "Utility", "right"),
    ]:
        label(ax, x, 0.645, text, size=7, color=MUTED, ha=align)
    ax.plot([0.06, 0.96], [0.579, 0.579], color=INK, lw=0.6)

    for y, model, name_match, scope_match, utility, color in [
        (0.516, "Model A", True, False, "$-2$", RUST),
        (0.407, "Model B", True, True, "$+1$", TEAL),
        (0.298, "Defer", None, None, "$-0.3$", MUTED),
    ]:
        label(ax, 0.06, y, model, size=7.4)
        for x, match in [(0.51, name_match), (0.71, scope_match)]:
            if match is True:
                ax.plot([x - 0.021, x - 0.005, x + 0.027],
                        [y, y - 0.010, y + 0.015], color=TEAL, lw=1.15,
                        solid_capstyle="round")
            elif match is False:
                ax.plot([x - 0.018, x + 0.018], [y - 0.011, y + 0.011],
                        color=RUST, lw=1.05)
                ax.plot([x - 0.018, x + 0.018], [y + 0.011, y - 0.011],
                        color=RUST, lw=1.05)
            else:
                ax.plot([x - 0.022, x + 0.022], [y, y], color=FAINT, lw=0.8)
        label(ax, 0.96, y, utility, size=8, color=color, ha="right")
    ax.plot([0.06, 0.96], [0.237, 0.237], color=FAINT, lw=0.65)
    label(ax, 0.06, 0.149, "Episode return", size=7.5, bold=True)
    label(ax, 0.06, 0.094, "Terminal utility minus costs", size=7, color=MUTED)


def draw(output, require_matplotlib_panel_alignment):
    fig, axes = plt.subplots(1, 3, figsize=(6.75, 3.36),
                             gridspec_kw={"width_ratios": [1.02, 1.35, 1.02]})
    fig.subplots_adjust(left=0.012, right=0.988, top=0.988, bottom=0.012, wspace=0.105)
    catalog(axes[0])
    decisions(axes[1])
    score(axes[2])
    fig.canvas.draw()
    require_matplotlib_panel_alignment(
        fig, json_out=output.with_suffix(".alignment.json"), strict=True,
        exemptions=[{
            "panels": ["a", "b", "c"], "checks": ["panel-width"],
            "reason": "The central decision loop has additional width for action labels and costs.",
        }],
    )
    fig.savefig(output.with_suffix(".pdf"))
    fig.savefig(output.with_suffix(".svg"))
    fig.savefig(output.with_suffix(".png"), dpi=600)
    plt.close(fig)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--skill-scripts", type=Path, required=True)
    parser.add_argument("--output", type=Path, default=Path(__file__).with_name("07_method_overview"))
    args = parser.parse_args()
    sys.path.insert(0, str(args.skill_scripts.resolve()))
    from audit_panel_alignment import require_matplotlib_panel_alignment

    args.output.parent.mkdir(parents=True, exist_ok=True)
    draw(args.output, require_matplotlib_panel_alignment)


if __name__ == "__main__":
    main()

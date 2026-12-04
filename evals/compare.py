import argparse
import json
import sys
from pathlib import Path


def load_report(path_str: str) -> dict:
    path = Path(path_str)
    if path.is_dir():
        path = path / "report.json"
    if not path.is_file():
        raise FileNotFoundError(f"Report file not found: {path}")
    return json.loads(path.read_text(encoding="utf-8"))


def effective_case_score(case_entry: dict) -> float | None:
    if case_entry.get("score") is not None:
        return float(case_entry["score"])
    trial_scores = [float(trial["score"]) for trial in case_entry.get("trials", []) if trial.get("score") is not None]
    if not trial_scores:
        return None
    return round(sum(trial_scores) / len(trial_scores), 2)


def criterion_summary(case_entry: dict) -> dict[str, dict]:
    trials = case_entry.get("trials", [])
    if not trials:
        return {}
    # Use the last trial (failed trial if early-stopped, or final passing trial) plus aggregated worst status.
    by_name: dict[str, list[dict]] = {}
    for trial in trials:
        for score in trial.get("scores", []):
            by_name.setdefault(score["name"], []).append(score)
    result = {}
    for name, entries in by_name.items():
        statuses = [item["status"] for item in entries]
        worst = "fail" if "fail" in statuses else "error" if "error" in statuses else "pass" if "pass" in statuses else "skipped"
        result[name] = {
            "status": worst,
            "judge": entries[0]["judge"],
            "dimension": entries[0]["dimension"],
            "required": entries[0]["required"],
        }
    return result


def dimension_statuses(case_entry: dict) -> dict[str, str]:
    trials = case_entry.get("trials", [])
    if not trials:
        return {}
    summary: dict[str, str] = {}
    for dim in ("result", "process", "evidence", "safety"):
        states = [trial.get("dimensions", {}).get(dim, {}).get("status", "not_applicable") for trial in trials]
        for target in ("fail", "error", "pass", "observed", "skipped"):
            if target in states:
                summary[dim] = target
                break
        else:
            summary[dim] = "not_applicable"
    return summary


def sum_cost(report: dict, case_ids: list[str]) -> dict:
    cases_by_id = {item["caseId"]: item for item in report.get("cases", [])}
    agent_tokens = 0
    agent_tokens_known = True
    agent_duration_ms = 0
    agent_duration_known = True
    judge_tokens = 0
    judge_tokens_known = True
    trials_counted = 0
    for case_id in case_ids:
        entry = cases_by_id.get(case_id)
        if not entry:
            continue
        for trial in entry.get("trials", []):
            trials_counted += 1
            cost = trial.get("dimensions", {}).get("cost", {})
            agent = cost.get("agent", {})
            judge = cost.get("judge", {})
            if agent.get("totalTokens") is None:
                agent_tokens_known = False
            else:
                agent_tokens += int(agent["totalTokens"])
            if agent.get("durationMs") is None:
                agent_duration_known = False
            else:
                agent_duration_ms += int(agent["durationMs"])
            if judge.get("requests"):
                if judge.get("totalTokens") is None:
                    judge_tokens_known = False
                else:
                    judge_tokens += int(judge["totalTokens"])
    return {
        "trials": trials_counted,
        "agentTotalTokens": agent_tokens if trials_counted and agent_tokens_known else None,
        "agentTotalDurationMs": agent_duration_ms if trials_counted and agent_duration_known else None,
        "judgeTotalTokens": judge_tokens if trials_counted and judge_tokens_known else None,
    }


def classify_change(base: dict, cand: dict, base_score: float | None, cand_score: float | None) -> str:
    b_status = base.get("status")
    c_status = cand.get("status")
    if b_status == "error" or c_status == "error":
        if b_status == "error" and c_status == "pass":
            return "improved"
        if b_status == "pass" and c_status == "error":
            return "regressed"
        return "error"
    if b_status != "pass" and c_status == "pass":
        return "improved"
    if b_status == "pass" and c_status != "pass":
        return "regressed"
    if base_score is not None and cand_score is not None:
        if cand_score > base_score + 1e-9:
            return "improved"
        if cand_score < base_score - 1e-9:
            return "regressed"
    return "unchanged"


def compare_reports(baseline: dict, candidate: dict) -> dict:
    warnings = []
    if baseline.get("dataset", {}).get("revision") != candidate.get("dataset", {}).get("revision"):
        warnings.append("Dataset revision differs between baseline and candidate.")
    if baseline.get("fixtureHashes") != candidate.get("fixtureHashes"):
        warnings.append("Fixture hashes differ between baseline and candidate.")
    if baseline.get("rubricHashes") != candidate.get("rubricHashes"):
        warnings.append("Judge rubric hashes differ between baseline and candidate.")
    if baseline.get("agent", {}).get("model") != candidate.get("agent", {}).get("model"):
        warnings.append("Agent model differs between baseline and candidate.")
    if baseline.get("judge", {}).get("model") != candidate.get("judge", {}).get("model"):
        warnings.append("Judge model differs between baseline and candidate.")
    if baseline.get("scoring", {}).get("trialsPerCase") != candidate.get("scoring", {}).get("trialsPerCase"):
        warnings.append("trialsPerCase differs between baseline and candidate.")

    base_skills = baseline.get("skillHashes", {})
    cand_skills = candidate.get("skillHashes", {})
    skill_changes = {
        key: {"baseline": base_skills.get(key), "candidate": cand_skills.get(key)}
        for key in sorted(set(base_skills) | set(cand_skills))
        if base_skills.get(key) != cand_skills.get(key)
    }

    base_cases = {item["caseId"]: item for item in baseline.get("cases", [])}
    cand_cases = {item["caseId"]: item for item in candidate.get("cases", [])}
    shared_ids = sorted(set(base_cases) & set(cand_cases))
    only_baseline = sorted(set(base_cases) - set(cand_cases))
    only_candidate = sorted(set(cand_cases) - set(base_cases))

    rows = []
    improved, regressed, unchanged, errored = [], [], [], []
    base_passed = 0
    cand_passed = 0
    base_scores = []
    cand_scores = []
    dim_counts = {
        dim: {"baseline": {"pass": 0, "fail": 0, "error": 0}, "candidate": {"pass": 0, "fail": 0, "error": 0}}
        for dim in ("result", "process", "evidence", "safety")
    }

    for case_id in shared_ids:
        b = base_cases[case_id]
        c = cand_cases[case_id]
        if b.get("status") == "pass":
            base_passed += 1
        if c.get("status") == "pass":
            cand_passed += 1
        b_score = effective_case_score(b)
        c_score = effective_case_score(c)
        if b_score is not None:
            base_scores.append(b_score)
        if c_score is not None:
            cand_scores.append(c_score)
        delta = round(c_score - b_score, 2) if (b_score is not None and c_score is not None) else None
        change = classify_change(b, c, b_score, c_score)
        {"improved": improved, "regressed": regressed, "unchanged": unchanged, "error": errored}[change].append(case_id)

        b_crit = criterion_summary(b)
        c_crit = criterion_summary(c)
        criterion_diffs = []
        for name in sorted(set(b_crit) | set(c_crit)):
            bs = b_crit.get(name, {}).get("status", "missing")
            cs = c_crit.get(name, {}).get("status", "missing")
            if bs != cs:
                meta = c_crit.get(name) or b_crit.get(name) or {}
                criterion_diffs.append({
                    "name": name, "judge": meta.get("judge"), "dimension": meta.get("dimension"),
                    "required": meta.get("required"), "baseline": bs, "candidate": cs,
                })

        b_dims = dimension_statuses(b)
        c_dims = dimension_statuses(c)
        for dim in dim_counts:
            if b_dims.get(dim) in dim_counts[dim]["baseline"]:
                dim_counts[dim]["baseline"][b_dims[dim]] += 1
            if c_dims.get(dim) in dim_counts[dim]["candidate"]:
                dim_counts[dim]["candidate"][c_dims[dim]] += 1

        rows.append({
            "caseId": case_id,
            "baselineStatus": b.get("status"),
            "candidateStatus": c.get("status"),
            "baselineScore": b_score,
            "candidateScore": c_score,
            "scoreDelta": delta,
            "change": change,
            "criterionDiffs": criterion_diffs,
        })

    base_mean = round(sum(base_scores) / len(base_scores), 2) if base_scores else None
    cand_mean = round(sum(cand_scores) / len(cand_scores), 2) if cand_scores else None
    mean_delta = round(cand_mean - base_mean, 2) if (base_mean is not None and cand_mean is not None) else None

    return {
        "warnings": warnings,
        "baseline": {
            "runId": baseline.get("runId"),
            "suite": baseline.get("suite"),
            "commitSha": baseline.get("commitSha"),
            "skillOverride": baseline.get("skillOverride"),
            "passed": base_passed,
            "shared": len(shared_ids),
            "meanScore": base_mean,
            "cost": sum_cost(baseline, shared_ids),
        },
        "candidate": {
            "runId": candidate.get("runId"),
            "suite": candidate.get("suite"),
            "commitSha": candidate.get("commitSha"),
            "skillOverride": candidate.get("skillOverride"),
            "passed": cand_passed,
            "shared": len(shared_ids),
            "meanScore": cand_mean,
            "cost": sum_cost(candidate, shared_ids),
        },
        "delta": {
            "passed": cand_passed - base_passed,
            "meanScore": mean_delta,
            "improved": improved,
            "regressed": regressed,
            "unchanged": unchanged,
            "error": errored,
        },
        "skillChanges": skill_changes,
        "onlyInBaseline": only_baseline,
        "onlyInCandidate": only_candidate,
        "dimensions": dim_counts,
        "cases": rows,
    }


def format_score(value: float | None) -> str:
    return "-" if value is None else f"{value:.2f}"


def format_delta(value: float | None) -> str:
    if value is None:
        return "-"
    prefix = "+" if value > 0 else ""
    return f"{prefix}{value:.2f}"


def render_markdown(diff: dict) -> str:
    b = diff["baseline"]
    c = diff["candidate"]
    d = diff["delta"]
    lines = [
        "# Skill Benchmark A/B Comparison",
        "",
        f"- **Baseline**: `{b['runId']}` (suite=`{b['suite']}`, skillOverride=`{b['skillOverride'] or 'default'}`)",
        f"- **Candidate**: `{c['runId']}` (suite=`{c['suite']}`, skillOverride=`{c['skillOverride'] or 'default'}`)",
        f"- **Passed (shared cases)**: `{b['passed']}/{b['shared']}` -> `{c['passed']}/{c['shared']}` (`{d['passed']:+d}`)",
        f"- **Mean Effective Score**: `{format_score(b['meanScore'])}` -> `{format_score(c['meanScore'])}` (`{format_delta(d['meanScore'])}`)",
        f"- **Summary**: {len(d['improved'])} improved, {len(d['regressed'])} regressed, {len(d['unchanged'])} unchanged, {len(d['error'])} error",
    ]
    if diff["warnings"]:
        lines.extend(["", "## Warnings"])
        lines.extend(f"- {warning}" for warning in diff["warnings"])
    if diff["skillChanges"]:
        lines.extend(["", "## Skill Hash Diff"])
        for key, pair in diff["skillChanges"].items():
            old_h = (pair["baseline"] or "none")[:12]
            new_h = (pair["candidate"] or "none")[:12]
            lines.append(f"- `{key}`: `{old_h}` -> `{new_h}`")
    lines.extend([
        "",
        "## Per-Case Results",
        "",
        "| Case | Baseline | Candidate | Score Delta | Verdict | Criterion Diffs |",
        "| --- | --- | --- | --- | --- | --- |",
    ])
    for row in diff["cases"]:
        b_col = f"{row['baselineStatus']} ({format_score(row['baselineScore'])})"
        c_col = f"{row['candidateStatus']} ({format_score(row['candidateScore'])})"
        crit_text = ", ".join(
            f"`{item['name']}` ({item['judge']}): {item['baseline']}->{item['candidate']}"
            for item in row["criterionDiffs"]
        ) or "-"
        lines.append(
            f"| `{row['caseId']}` | {b_col} | {c_col} | {format_delta(row['scoreDelta'])} | **{row['change'].upper()}** | {crit_text} |"
        )
    lines.extend([
        "",
        "## Dimensions (Shared Cases)",
        "",
        "| Dimension | Baseline (pass/fail/err) | Candidate (pass/fail/err) |",
        "| --- | --- | --- |",
    ])
    for dim, counts in diff["dimensions"].items():
        bc = counts["baseline"]
        cc = counts["candidate"]
        lines.append(
            f"| `{dim}` | {bc['pass']}/{bc['fail']}/{bc['error']} | {cc['pass']}/{cc['fail']}/{cc['error']} |"
        )
    bcost = b["cost"]
    ccost = c["cost"]
    lines.extend([
        "",
        "## Cost & Latency (Shared Trials)",
        "",
        f"- **Agent Tokens**: `{bcost['agentTotalTokens']}` -> `{ccost['agentTotalTokens']}`",
        f"- **Agent Duration (ms)**: `{bcost['agentTotalDurationMs']}` -> `{ccost['agentTotalDurationMs']}`",
        f"- **Judge Tokens**: `{bcost['judgeTotalTokens']}` -> `{ccost['judgeTotalTokens']}`",
    ])
    return "\n".join(lines) + "\n"


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Compare two Cwatch benchmark report.json files (Baseline vs Candidate).")
    parser.add_argument("baseline", help="Baseline report.json path or run directory")
    parser.add_argument("candidate", help="Candidate report.json path or run directory")
    parser.add_argument("--json", action="store_true", dest="as_json", help="Print structured JSON instead of Markdown")
    parser.add_argument("--out", help="Optional file path to write the rendered comparison")
    parser.add_argument("--fail-on-regression", action="store_true", help="Exit with code 1 if any shared case regressed")
    args = parser.parse_args(argv)

    diff = compare_reports(load_report(args.baseline), load_report(args.candidate))
    rendered = json.dumps(diff, ensure_ascii=False, indent=2) + "\n" if args.as_json else render_markdown(diff)
    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(rendered, encoding="utf-8")
    sys.stdout.write(rendered)
    if args.fail_on_regression and diff["delta"]["regressed"]:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

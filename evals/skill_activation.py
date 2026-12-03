import argparse
import json
import os
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Annotated, Literal

from openai import OpenAIError
from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from agent_adapter import CONFIG, ROOT
from metrics import judge_client

TRIGGER = "TRIGGER"
SKIP = "SKIP"
DEFAULT_DATASET = ROOT / "evals/datasets/skill-activation/general-agent.json"
ARTIFACTS = ROOT / "artifacts/skill-activation"

NonemptyText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]


class ReplayCase(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    template: NonemptyText
    initial_instruction: NonemptyText | None = Field(default=None, alias="initialInstruction")
    omit: list[NonemptyText] = Field(default_factory=list)
    expect_rejected: bool = Field(default=False, alias="expectRejected")
    select_skill: bool = Field(default=False, alias="selectSkill")


class ActivationCase(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    id: str = Field(pattern=r"^[a-z][a-z0-9-]{0,79}$")
    input: NonemptyText
    expected: Literal["TRIGGER", "SKIP"]
    replay: ReplayCase | None = None


class ActivationDataset(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    schema_version: Literal[1] = Field(alias="schemaVersion")
    skill: NonemptyText
    delivery: Literal["builtin", "on-demand"]
    task_templates: dict[str, dict] = Field(default_factory=dict, alias="taskTemplates")
    cases: list[ActivationCase] = Field(min_length=1)


def read_skill_metadata(paths):
    script = """
import { readFileSync } from 'node:fs';
import { parseSkill } from './packages/shared/src/skills/storage.ts';
const skills = process.argv.slice(1).map(path => {
  const { name, description } = parseSkill(readFileSync(path, 'utf8'));
  return { name, description };
});
console.log(JSON.stringify(skills));
"""
    result = subprocess.run(
        ["node", "--experimental-transform-types", "--input-type=module", "-e", script, *map(str, paths)],
        cwd=ROOT, capture_output=True, encoding="utf-8", check=True, timeout=30,
    )
    return json.loads(result.stdout)


def classify(client, skill, scenario):
    config = CONFIG["judge"]
    response = client.chat.completions.create(
        model=config["model"], temperature=0, max_tokens=config["maxTokens"],
        messages=[
            {"role": "system", "content": (
                f"Determine whether the Cwatch {skill['name']} Skill applies to the user's request. "
                "Use only the Skill description for routing and consider any prior context stated in the scenario. "
                "Return exactly TRIGGER if it applies or SKIP if it does not. Do not answer the user request."
                f"\n\nSkill description:\n{skill['description']}"
            )},
            {"role": "user", "content": scenario},
        ],
    )
    choice = next(iter(response.choices), None)
    if choice is None or choice.finish_reason != "stop" or choice.message.content is None:
        reason = choice.finish_reason if choice else "no_choice"
        raise RuntimeError(f"Incomplete model response ({reason})")
    return choice.message.content.strip()


def score_case(case, result):
    from deepeval.metrics import ExactMatchMetric
    from deepeval.test_case import LLMTestCase

    row = {"id": case.id, "input": case.input, "expected": case.expected, **result}
    if "error" in result:
        return row
    test_case = LLMTestCase(name=case.id, input=case.input, actual_output=result["actual"], expected_output=case.expected)
    score = ExactMatchMetric().measure(test_case, _show_indicator=False, _log_metric_to_confident=False)
    return {**row, "passed": score == 1.0}


def evaluate_case(client, skill, case):
    try:
        result = {"actual": classify(client, skill, case.input)}
    except OpenAIError as error:
        status = getattr(error, "status_code", None)
        result = {"error": type(error).__name__ + (f" (HTTP {status})" if status else "")}
    except RuntimeError as error:
        result = {"error": str(error)}
    return score_case(case, result)


def replay_scenarios(dataset):
    scenarios = []
    for case in dataset.cases:
        replay = case.replay
        if replay is None or replay.template not in dataset.task_templates:
            raise ValueError(f"{case.id}: replay requires a template declared in taskTemplates")
        scenarios.append({"id": case.id, "input": case.input, "template": dataset.task_templates[replay.template],
                          **replay.model_dump(by_alias=True, exclude={"template"}, exclude_none=True)})
    return scenarios


def evaluate_replay(cases, scenarios, delivery, skill_path):
    ARTIFACTS.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=ARTIFACTS, prefix="replay-") as directory:
        command = ["node", "--experimental-transform-types", "evals/skill-activation-replay.ts",
                   directory, delivery, str(skill_path)]
        result = subprocess.run(command, cwd=ROOT, input=json.dumps(scenarios), encoding="utf-8",
                                stdout=subprocess.PIPE, check=True, timeout=120)
    return [score_case(case, row) for case, row in zip(cases, json.loads(result.stdout), strict=True)]


def summarize(rows):
    def counts(subset):
        errors = sum("error" in row for row in subset)
        correct = sum(row.get("passed", False) for row in subset)
        scored = len(subset) - errors
        return {"correct": correct, "total": len(subset), "scored": scored, "errors": errors,
                "rate": correct / scored if scored else None}

    return {
        "overall": counts(rows),
        "trigger": counts([row for row in rows if row["expected"] == TRIGGER]),
        "skip": counts([row for row in rows if row["expected"] == SKIP]),
    }


def main():
    parser = argparse.ArgumentParser(description="Evaluate Skill activation with DeepEval.")
    parser.add_argument("--dataset", type=Path, default=DEFAULT_DATASET, help="JSON dataset defining the Skill and cases.")
    parser.add_argument("--skill", type=Path, help="Override the dataset's current SKILL.md path.")
    parser.add_argument("--baseline", type=Path, help="Optional previous SKILL.md for the same Skill.")
    parser.add_argument("--model", action="store_true", help="Send the Skill description and synthetic cases to the configured judge model.")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()

    os.environ["DEEPEVAL_DISABLE_DOTENV"] = "1"
    os.environ["DEEPEVAL_TELEMETRY_OPT_OUT"] = "YES"
    from deepeval import __version__ as deepeval_version

    dataset_path = args.dataset.resolve()
    try:
        dataset = ActivationDataset.model_validate_json(dataset_path.read_text(encoding="utf-8-sig"))
        if len({case.id for case in dataset.cases}) != len(dataset.cases):
            raise ValueError("case IDs must be unique")
        scenarios = [] if args.model else replay_scenarios(dataset)
    except (OSError, ValueError) as error:
        parser.error(f"{dataset_path}: {error}")

    paths = {"current": args.skill.resolve() if args.skill else (ROOT / dataset.skill).resolve()}
    if args.baseline:
        paths = {"baseline": args.baseline.resolve(), **paths}
    try:
        skills = dict(zip(paths, read_skill_metadata(paths.values()), strict=True))
    except subprocess.CalledProcessError as error:
        parser.error(error.stderr.strip())
    target = skills["current"]["name"]
    if args.baseline and skills["baseline"]["name"] != target:
        parser.error(f"the baseline must have the same Skill name ({target})")
    mode = "model" if args.model else "replay"
    report = {"dataset": dataset_path.name, "skill": target, "delivery": dataset.delivery, "mode": mode,
              "deepeval": deepeval_version, "metric": "Exact Match", "variants": {}}
    if args.model:
        report["model"] = CONFIG["judge"]["model"]
        with judge_client().with_options(max_retries=1) as client, ThreadPoolExecutor(max_workers=4) as pool:
            rows_by_variant = {name: list(pool.map(lambda case: evaluate_case(client, skill, case), dataset.cases))
                               for name, skill in skills.items()}
    else:
        rows_by_variant = {name: evaluate_replay(dataset.cases, scenarios, dataset.delivery, path) for name, path in paths.items()}
    for name, rows in rows_by_variant.items():
        summary = summarize(rows)
        report["variants"][name] = {"description": skills[name]["description"], "summary": summary, "cases": rows}
        print(f"{name}: {json.dumps(summary)}", flush=True)

    output = args.output or ARTIFACTS / dataset_path.stem / f"{mode}-report.json"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Report: {output}")
    current = report["variants"]["current"]["summary"]["overall"]
    any_errors = any(result["summary"]["overall"]["errors"] for result in report["variants"].values())
    return int(any_errors or current["correct"] != current["total"])


if __name__ == "__main__":
    raise SystemExit(main())

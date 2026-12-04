import os
from pathlib import Path

import pytest

from agent_adapter import load_manifest, run_agent_trial
from evaluation import TRIAL_COUNT, score_trial, summarize_case
from reporting import BenchmarkReport

if os.getenv("API_KEY") or os.getenv("CONFIDENT_API_KEY"):
    raise RuntimeError("Run through npm run eval:run, eval:docker or eval:ci to isolate model credentials.")

LOCAL_SUITES = ("review-tests", "analysis-tests")
SUITE = os.getenv("BENCHMARK_SUITE") or "smoke"
if SUITE not in ("all", "smoke", "regression", *LOCAL_SUITES):
    raise ValueError("BENCHMARK_SUITE must be all, smoke, regression, review-tests or analysis-tests")

MANIFEST = load_manifest(SUITE)
CASES = [case for case in MANIFEST["cases"] if SUITE in ("all", *LOCAL_SUITES) or SUITE in case["tags"]]
CASE_ID = os.getenv("BENCHMARK_CASE_ID") or os.getenv("BENCHMARK_REVIEW_CASE_ID")
if SUITE in LOCAL_SUITES and CASE_ID:
    CASES = [case for case in CASES if case["id"] == CASE_ID]
    if not CASES:
        raise ValueError(f"Unknown {SUITE} case: {CASE_ID}")

TRIALS_RAW = os.getenv("BENCHMARK_TRIALS", "").strip()
if TRIALS_RAW:
    if SUITE not in LOCAL_SUITES:
        raise ValueError("BENCHMARK_TRIALS is only supported for local suites (review-tests, analysis-tests)")
    TRIALS = int(TRIALS_RAW)
    if not 1 <= TRIALS <= TRIAL_COUNT:
        raise ValueError(f"BENCHMARK_TRIALS must be between 1 and {TRIAL_COUNT}")
else:
    TRIALS = TRIAL_COUNT


@pytest.fixture(scope="session")
def report():
    return BenchmarkReport(Path(os.environ["BENCHMARK_RUN_DIR"]), MANIFEST, SUITE, CASES, trial_count=TRIALS)


def run_trial(case, report, trial):
    case_dir = report.trial_dir(case["id"], trial)
    attempt, retry = run_agent_trial(case, case_dir, MANIFEST["fixtureHashes"][case["fixture"]])
    result, trace, launch_error, trace_error = attempt
    entry = {"trial": trial, **score_trial(case, result, trace, launch_error=launch_error, trace_error=trace_error)}
    if retry is not None:
        entry["providerRetry"] = retry
    return entry


@pytest.fixture
def verdict(case, report, record_property):
    trials = []
    for trial in range(1, TRIALS + 1):
        result = run_trial(case, report, trial)
        trials.append(result)
        if result["status"] == "fail":
            break
    entry = summarize_case(case, trials, trial_count=TRIALS)
    report.record(entry)
    record_property("benchmark_status", entry["status"])
    if entry["score"] is not None:
        record_property("benchmark_score", f'{entry["score"]:.2f}')
    if entry["status"] == "error":
        pytest.fail(entry["error"], pytrace=False)
    return entry


@pytest.mark.parametrize("case", CASES, ids=[case["id"] for case in CASES])
def test_benchmark_case(verdict):
    if verdict["status"] == "fail":
        pytest.fail(verdict["error"], pytrace=False)

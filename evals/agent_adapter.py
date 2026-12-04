import json
import os
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
from time import sleep

from pydantic import BaseModel, Field

ROOT = Path(__file__).resolve().parents[1]
NODE_AGENT = ("node", "--use-env-proxy", "--experimental-transform-types", "evals/benchmark-agent.ts")
CONFIG = json.loads((ROOT / "evals/config.json").read_text(encoding="utf-8"))


class AgentResult(BaseModel):
    runId: str = Field(pattern=r"^[0-9a-zA-Z_-]{1,80}$")
    status: str
    output: str
    durationMs: int = Field(ge=0)
    error: str | None


def agent_command(command, *args, payload=None, timeout=30):
    inherited = {
        "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP",
        "TMPDIR", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
        "NODE_EXTRA_CA_CERTS",
    }
    env = {key: value for key, value in os.environ.items() if key.upper() in inherited}
    for override_key in ("BENCHMARK_SKILL_OVERRIDE", "BENCHMARK_GENERAL_SKILL_OVERRIDE"):
        override_val = os.getenv(override_key, "").strip()
        if override_val:
            env[override_key] = override_val
    if command == "run":
        api_key = os.getenv("BENCHMARK_AGENT_API_KEY", "").strip()
        if not api_key:
            raise RuntimeError("missing Agent API_KEY")
        env["API_KEY"] = api_key
        env["HOME"] = payload["workDir"]
        env["USERPROFILE"] = payload["workDir"]
    try:
        result = subprocess.run(
            (*NODE_AGENT, command, *args), input=json.dumps(payload) if payload is not None else "",
            capture_output=True, encoding="utf-8", cwd=ROOT, env=env, timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"TypeScript Agent {command} timed out after {timeout}s") from None
    if result.returncode:
        raise RuntimeError(f"TypeScript Agent {command} exited {result.returncode}: {result.stderr.strip()[-1500:]}")
    return result.stdout


def load_manifest(suite):
    return json.loads(agent_command("manifest", suite))


def run_agent(case, case_dir, fixture_hash):
    workspace_cache = ROOT / ".cache"
    workspace_cache.mkdir(exist_ok=True)
    with TemporaryDirectory(prefix="bench-", dir=workspace_cache) as temp_dir:
        profile = {"profile": case["profile"]} if "profile" in case else {}
        skill_override = os.getenv("BENCHMARK_SKILL_OVERRIDE", "").strip()
        general_override = os.getenv("BENCHMARK_GENERAL_SKILL_OVERRIDE", "").strip()
        overrides = {
            **({"skillOverride": skill_override} if skill_override else {}),
            **({"generalSkillOverride": general_override} if general_override else {}),
        }
        result = agent_command(
            "run", timeout=CONFIG["limits"]["timeoutMs"] // 1000 + 20,
            payload={
                "id": case["id"], "input": case["input"], "fixture": case["fixture"], "fixtureSha256": fixture_hash,
                "workDir": temp_dir, "traceFile": str(case_dir / "trace.json"), **profile, **overrides,
            },
        )
        return AgentResult.model_validate_json(result)


def load_trace(case, case_dir, result):
    trace = json.loads((case_dir / "trace.json").read_text(encoding="utf-8"))
    if trace["schemaVersion"] != "cwatch.structured-trace.v1" or trace["traceId"] != result.runId:
        raise ValueError("benchmark trace schema or trace ID mismatch")
    if trace["runId"] != result.runId or trace["taskId"] != case["id"]:
        raise ValueError("benchmark trace identity mismatch")
    if trace["integrity"]["valid"] is not True or trace["integrity"]["complete"] is not True:
        raise ValueError("benchmark trace is invalid or incomplete")
    if trace["status"] != result.status or (trace["output"]["response"] or "") != result.output:
        raise ValueError("benchmark trace terminal record disagrees with Agent result")
    return trace


def agent_attempt(case, case_dir, fixture_hash):
    try:
        result = run_agent(case, case_dir, fixture_hash)
    except (OSError, RuntimeError, ValueError) as error:
        return None, None, str(error), None
    try:
        return result, load_trace(case, case_dir, result), None, None
    except (OSError, KeyError, TypeError, ValueError) as error:
        return result, None, None, str(error)


def can_retry_start_timeout(result, trace):
    if result is None or trace is None or result.status != "failed" or result.output.strip():
        return False
    _, marker, message = (result.error or "").rpartition("provider_unavailable:")
    summary = trace["summary"]
    return (bool(marker) and message.strip().rstrip(".").lower() == "request timed out"
            and summary.get("modelRounds") == 1 and summary.get("toolRequests") == 0
            and summary.get("toolExecutions") == 0)


def run_agent_trial(case, case_dir, fixture_hash):
    attempt = agent_attempt(case, case_dir, fixture_hash)
    result, trace, _, _ = attempt
    if not can_retry_start_timeout(result, trace):
        return attempt, None
    archived_trace = "provider-timeout.trace.json"
    try:
        (case_dir / "trace.json").rename(case_dir / archived_trace)
        otel_trace = case_dir / "trace.otel.json"
        if otel_trace.exists():
            otel_trace.rename(case_dir / "provider-timeout.trace.otel.json")
    except OSError:
        return attempt, None
    retry = {"runId": result.runId, "reason": result.error, "durationMs": result.durationMs, "trace": archived_trace}
    sleep(CONFIG["agent"]["startTimeoutRetryDelaySeconds"])
    return agent_attempt(case, case_dir, fixture_hash), retry

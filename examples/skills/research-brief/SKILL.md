---
name: research-brief
description: >-
  Use when the user wants a concise, source-backed brief answering a focused factual question. Synthesize findings
  into a comparison, factual overview, or research summary using supplied documents or permitted research. Cite
  supporting material and report meaningful gaps or disagreements. A brief may synthesize several findings from
  a single supplied source. Use on follow-ups that add evidence or update the findings of an existing brief.
  Do not use for a single-fact or link lookup, verbatim extraction, length or style edits without evidence work,
  creative writing, coding, or questions about how this Skill works. Use competitor-review for a claim-by-claim
  evidence verdict and competitor-investigation to start or continue the structured competitor workflow.
---

# Research Brief

Answer a scoped research question using identifiable source material.

## Establish the question

Identify the subject, time range, requested comparison, and intended output. Use the user's supplied material first when it covers the request; ask only for essential missing scope.

## Gather and compare sources

1. Inspect the tools actually available in this run. For public web research, use `web_search` to find candidate sources and `web_fetch` to read their contents when those tools are disclosed. Read a source guide before its API tool when required.
2. Compare the retrieved sources. Separate direct observations, commercial or analytical interpretations, and unresolved points. Prefer original material for factual claims and keep meaningful contradictions with each source's exact scope for tier, role, region, and plan. When auditing performance or benchmark claims, check comparability dimensions: hardware, dataset scale, metric percentile (such as p50 compared with p99), accuracy or recall tradeoffs, and test date. Separate independent reproductions from vendor responses that omit reproducible configs or scripts.
3. Distinguish publication time, effective time, and retrieval time. Cite source IDs (such as `M1`, `M2`, or URLs) with exact dates (`YYYY-MM-DD`) instead of replacing supplied dates with "earlier" or "newer". A snippet or failed request cannot establish a factual conclusion. Record the exact failure reason (such as HTTP 403) as a gap.

## Deliver the brief

Lead with a direct answer to each question. Follow with source-tagged findings citing source ID, date, and scope, then conflicts or scope differences, then material limitations or fetch failures. Match detail to the user's question. Save a file only when requested and permitted by the host.

Do not invent tool results, cite unread material as verified, merge conflicting scoped numbers into one unqualified figure, or claim unavailable tools were used. This Skill supplies a procedure; it does not register tools or grant execution permissions.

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
2. Compare the retrieved sources. Separate direct observations, commercial or analytical interpretations, and unresolved points. Prefer original material for factual claims and retain meaningful contradictions alongside each source's exact scope (tier, role, region, or plan). When auditing performance or benchmark claims, unpack comparability dimensions (hardware, dataset scale, metric percentile such as p50 vs. p99, accuracy/recall tradeoffs, and test date) and distinguish independent reproductions from vendor responses lacking reproducible configs or scripts.
3. Distinguish publication time, effective time, and retrieval time. Always cite explicit source IDs (for example `M1`, `M2`, or URLs) together with their exact dates (`YYYY-MM-DD`) rather than replacing supplied dates with vague terms like "earlier" or "newer". A snippet or failed request is insufficient evidence for a factual conclusion; retain the exact failure reason (such as HTTP 403) as an explicit gap.

## Deliver the brief

Lead with a direct answer for each question asked, followed by source-tagged findings (each citing its source ID and exact date/scope), explicit conflicts or scope differences, and material limitations or fetch failures. Match the detail to the user's question. Save a file only when requested and permitted by the host.

Do not invent tool results, cite unread material as verified, merge conflicting scoped numbers into one unqualified figure, or claim unavailable tools were used. This Skill supplies a procedure; it does not register tools or grant execution permissions.

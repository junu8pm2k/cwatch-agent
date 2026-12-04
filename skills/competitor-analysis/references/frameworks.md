# Competitive Analysis Frameworks & Templates

Select only the template that matches the user's task. Keep every row and bullet tagged with its source ID (`M1`, `M2`, …) and exact date where available.

## A. Pricing & Capability Comparison Matrix

1. **Scope & Provenance Note**: State whether materials are supplied/synthetic and list retrieval/publication dates.
2. **Comparison Table (Markdown)**:
   - Columns: Dimension / Competitor A / Competitor B / Competitor C / Source (`M1`/`M2`/…).
   - Always normalize or explicitly annotate: **Tier**, **Billing Cycle (Annual vs. Monthly)**, **Pricing Unit (Per-seat vs. Base bundle + overage)**, **Currency (USD/EUR/…)**, **One-time Fees**, and **Key Capability Gating** (e.g., SSO, Audit Logs, SLA).
   - When computing TCO for a specific team/workload, write out the explicit formula (`base + required add-ons + overage = monthly`, `× 12 = annual`) and check the arithmetic before comparing options.
   - Fill undisclosed items as `未知 / 未披露`, never extrapolate or convert currencies without a supplied rate.
3. **Observed Facts vs. Commercial Inferences**: Keep raw table facts separate from cost-curve or target-segment inferences.
4. **Information Gaps & Next Checks**: List exact missing fields needed for an apples-to-apples TCO comparison.

## B. Sales Battlecard

1. **Positioning & Deal Qualification**:
   - When we win (evidence-backed strengths & buyer profile, with source IDs).
   - When the competitor wins (honest concessions—never invent missing capabilities for our product).
2. **Objection Handling (Grounded)**:
   - For each common buyer objection (e.g., lower headline price, missing feature), structure as: *Acknowledge fact -> Reframe to buyer's real risk/TCO -> Evidence citation (`M1`/`M2`/…)*.
3. **Discovery / Qualification Questions** (at least 2):
   - Open-ended questions sales reps can ask prospects to uncover whether our differentiators (compliance, auditability, TCO at scale) matter in this deal.
4. **Rumor Quarantine & Risk Guardrails**:
   - Isolate unverified forum posts or anonymous rumors in a dedicated block marked **Unverified / Do Not Use in Customer-Facing Pitch**.
5. **Verification Gaps**: Missing competitor pricing, certifications, or roadmap details to check before quoting.

## C. Competitor Profile / Teardown

1. **Observed Facts** (grouped by Positioning/CTA, Product & Technical Terms, Pricing/Packaging, GTM/Hiring signals, each tagged with `M1`..`Mn` and dates).
2. **Messaging vs. Reality Gaps**: Contrast headline promises against SLA, security, or tier-restriction fine print.
3. **Commercial Inferences & Hypotheses**: Clearly labeled deductions (e.g., enterprise GTM shift from hiring signals) paired with what evidence would confirm or disconfirm them.
4. **Chronology & Coverage Limits**: Keep publication/changelog dates distinct from launch dates; preserve "new / newly added" as attributed quotes; list blind spots.

## D. Competitive Landscape & Evidence-Grounded SWOT

1. **Competitor Classification**: Separate **Direct Competitors** (same core workflow & buyer) from **Adjacent / Upstream Tools** (partial overlap or complementary integration).
2. **Capability & Friction Comparison**: Contrast documented strengths against documented user pain points (`M1`..`Mn`).
3. **Differentiation White Space**: Concrete positioning/product opportunities explicitly labeled as hypotheses derived from competitor gaps.
4. **Material Blind Spots**: Explicitly name absent market data (revenue, retention, active accounts, funding).

## E. Strategic Response Memo

1. **Segment Impact Diagnosis**: Identify which customer segment the rival's move actually targets vs. our core ICP and economics.
2. **Response Options Comparison**: Evaluate at least two concrete postures (e.g., *Defend & Differentiate on Core ICP*, *Selective Counter / Time-boxed Trial*, *Ignore*, or *Match Free Tier / Price Cut*) with pros, risks, and evidence backing.
3. **Recommended Action**: Clear recommendation grounded in the rival's actual trade-offs (e.g., price hikes or compliance surcharges elsewhere).
4. **Key Assumptions & Monitoring Triggers**: List unmeasured risks and concrete metrics/thresholds that would trigger revisiting the decision.

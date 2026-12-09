import type { CompetitorTask } from '@cwatch/core/types';
import type { RunClaimEvidence, RunSnapshot } from '@cwatch/core/types/runs';
import { $, escapeHtml, safeUrl, state } from './state.ts';

type Policy = NonNullable<CompetitorTask['evidencePolicy']>;
type Source = Policy['sources'][number];
const kinds: Record<Source['kind'], string> = { official_site: '官方网站', documentation: '官方文档', changelog: '发布日志', official_forum: '官方论坛', other: '其他' };
const outcomes: Record<string, string> = { candidate_coverage: '候选覆盖完成', no_new_candidates: '多策略搜索无新增结果', search_saturated: '已尝试多种搜索策略', search_limit: '达到单问题搜索上限', budget: '达到工具预算', source_unavailable: '来源或工具不可用', pending: '待查', not_attempted: '未查', read: '已读，暂无核验依据', empty: '已读，结果为空', failed: '访问失败', evidence_found: '已取得核验证据' };
const dimensions: Record<string, string> = { scope: '范围一致', source_identity: '来源与身份', citation: '引用可回查', evidence_support: '证据支撑', conflicts_and_gaps: '冲突与缺口', report_consistency: '报告表达一致' };
const checks: Record<string, string> = { pass: '通过', not_applicable: '不适用', issue: '需修正' };
const findingNames = { verified: '已自动核验', conflict: '存在冲突 · 待人工核验', insufficient: '待人工核验' };
const findingTones = { verified: 'ok', conflict: 'error', insufficient: 'warn' } as const;
export const investigationStages: Record<string, string> = { plan: '计划', collection: '采集', analysis: '分析', review: '审查', review_recheck_available: '待定向补查', draft: '草稿', draft_saved: '草稿已生成' };

function normalizeLookupUrl(raw: string): string {
  try {
    const parsed = new URL(raw.trim());
    parsed.hash = '';
    return parsed.href;
  } catch {
    return raw.trim();
  }
}

function shortHostname(raw: string): string {
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function buildEvidenceLookup(run: RunSnapshot): Map<string, RunClaimEvidence> {
  const map = new Map<string, RunClaimEvidence>();
  for (const claim of run.claims) {
    for (const ev of claim.evidence) {
      const key = normalizeLookupUrl(ev.url);
      if (!map.has(key)) map.set(key, ev);
    }
  }
  for (const ev of run.evidence ?? []) {
    const key = normalizeLookupUrl(ev.url);
    if (!map.has(key)) map.set(key, ev);
  }
  return map;
}

function addRow(source?: Source): void {
  const host = $('specified-source-rows');
  if (host.childElementCount >= 12) return;
  const row = document.createElement('div');
  row.className = 'specified-source-row';
  row.innerHTML = `<input type="url" maxlength="2000" aria-label="指定来源网址" placeholder="https://example.com/changelog" value="${escapeHtml(source?.url)}"><select aria-label="来源类型">${Object.entries(kinds).map(([key, label]) => `<option value="${key}" ${key === source?.kind ? 'selected' : ''}>${label}</option>`).join('')}</select><button type="button" class="button ghost sm" aria-label="移除此来源">移除</button>`;
  row.querySelector('button')!.addEventListener('click', () => { row.remove(); ($('add-specified-source') as HTMLButtonElement).disabled = false; });
  host.append(row);
  ($('add-specified-source') as HTMLButtonElement).disabled = host.childElementCount >= 12;
  if (!source) row.querySelector('input')!.focus();
}

export function bindSpecifiedSources(): void { $('add-specified-source').addEventListener('click', () => addRow()); }

export function fillSpecifiedSources(policy?: Policy): void {
  $('specified-source-rows').replaceChildren();
  $<HTMLButtonElement>('add-specified-source').disabled = false;
  $<HTMLSelectElement>('specified-source-scope').value = policy?.scope ?? 'prefer';
  for (const source of policy?.sources ?? []) addRow(source);
}

export function readSpecifiedSources(): Policy {
  const scope = $<HTMLSelectElement>('specified-source-scope').value as Policy['scope'];
  const sources = [...$('specified-source-rows').querySelectorAll('.specified-source-row')].flatMap(row => {
    const url = row.querySelector('input')!.value.trim();
    if (!url) return [];
    if (!/^https:\/\//i.test(url)) throw Error('指定来源必须使用 HTTPS 网址。');
    return [{ url, kind: row.querySelector('select')!.value as Source['kind'] }];
  });
  if (scope === 'only' && !sources.length) throw Error('选择「只查指定网址」时至少添加一个入口。');
  return { scope, sources };
}

export function renderInvestigationAssessment(run: RunSnapshot): string {
  const assessment = run.assessment, collection = assessment?.collection;
  if (!collection) return '';

  const evidenceByUrl = buildEvidenceLookup(run);
  const canInteract = Boolean(run.reportReady && run.reportReview && !state.savedReportMode);

  const questionsHtml = collection.questions.map(question => {
    const finding = assessment.findings?.find(row => row.questionId === question.questionId);
    const review = assessment.review?.find(row => row.questionId === question.questionId);
    const status = finding?.status;
    const tone = status ? findingTones[status] : 'neutral';
    const needsManual = status === 'insufficient' || status === 'conflict';

    const readableCandidates = question.candidates.filter(c => c.status === 'read' || c.status === 'evidence_found');
    const sourcesListHtml = needsManual && readableCandidates.length
      ? `<div class="finding-sources">
          <span class="finding-sub-label">已读参考来源（点击直接核对，共 ${readableCandidates.length} 份）</span>
          <ul class="finding-source-list">${readableCandidates.map(candidate => {
            const safe = safeUrl(candidate.url);
            const ev = evidenceByUrl.get(normalizeLookupUrl(candidate.url));
            const title = ev?.title?.trim() || shortHostname(candidate.url) || candidate.url;
            const domain = ev?.domain || shortHostname(candidate.url);
            const verifiedBadge = ev?.snapshotVerified ? '<span class="finding-source-verified">SHA-256 已核验</span>' : '';
            const excerpt = ev?.excerpt?.trim() ? `<span class="finding-source-excerpt">${escapeHtml(ev.excerpt.trim().slice(0, 140))}${ev.excerpt.trim().length > 140 ? '…' : ''}</span>` : '';
            return `<li class="finding-source-item">
              <div class="finding-source-row">
                ${safe ? `<a class="finding-source-link" href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">${escapeHtml(title)}</a>` : `<span>${escapeHtml(title)}</span>`}
                ${domain ? `<span class="finding-source-domain">${escapeHtml(domain)}</span>` : ''}
                ${verifiedBadge}
              </div>
              ${excerpt}
            </li>`;
          }).join('')}</ul>
        </div>`
      : '';

    const reviewFixesHtml = needsManual && review?.fixes.length
      ? `<div class="finding-review-notes">
          <span class="finding-sub-label">人工复核要点</span>
          <ul>${review.fixes.map(fix => `<li><strong>${escapeHtml(dimensions[fix.dimension] ?? fix.dimension)}</strong>：${escapeHtml(fix.correction)}</li>`).join('')}</ul>
        </div>`
      : '';

    const actionsHtml = needsManual && canInteract
      ? `<div class="finding-actions">
          <button type="button" class="button secondary sm" data-followup-question="${escapeHtml(question.question)}">基于已读来源整理此项明细</button>
          <button type="button" class="button ghost sm" data-annotate-question="${escapeHtml(question.question)}">添加人工核验标注</button>
        </div>`
      : '';

    const auditDetailsHtml = `<details class="finding-audit-details">
        <summary>查看采集与 6 维审查明细（候选 ${question.candidates.length}/${question.required}，${question.rounds.length} 轮搜索）</summary>
        ${question.rounds.length ? `<ul class="finding-audit-list">${question.rounds.map(round => `<li>${escapeHtml(round.query)} · ${round.failed ? '搜索失败' : `返回 ${round.returned} 个，新增 ${round.newCandidates ?? '未核定'} 个`}</li>`).join('')}</ul>` : ''}
        ${review ? `<ul class="finding-audit-checks">${review.checks.map(check => `<li class="check-pill tone-${check.status === 'pass' ? 'ok' : check.status === 'issue' ? 'warn' : 'neutral'}">${escapeHtml(dimensions[check.dimension])} · ${escapeHtml(checks[check.status])}</li>`).join('')}</ul>` : ''}
      </details>`;

    return `<div class="finding-card tone-${tone}">
      <div class="finding-card-head">
        <strong class="finding-question">${escapeHtml(question.question)}</strong>
        <div class="finding-badges">
          ${status ? `<span class="status-chip tone-${tone}">${escapeHtml(findingNames[status])}</span>` : ''}
          <span class="finding-stop-pill">${escapeHtml(outcomes[question.stopReason] ?? question.stopReason)}</span>
        </div>
      </div>
      ${finding ? `<p class="finding-conclusion">${escapeHtml(finding.conclusion)}</p>` : ''}
      ${reviewFixesHtml}
      ${sourcesListHtml}
      ${actionsHtml}
      ${auditDetailsHtml}
    </div>`;
  }).join('');

  const sources = collection.sources.map(source => {
    const url = safeUrl(source.url);
    return `<li>${url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noreferrer">${escapeHtml(source.url)}</a>` : escapeHtml(source.url)} · ${escapeHtml(kinds[source.kind as Source['kind']] ?? source.kind)} · ${escapeHtml(outcomes[source.status] ?? source.status)}</li>`;
  }).join('');
  const analysis = assessment.analysisCoverage;
  const manualCount = (assessment.findings ?? []).filter(f => f.status !== 'verified').length;

  return `<section class="assessment-summary" aria-label="阶段结束依据">
    <div class="assessment-summary-head">
      <div>
        <h3>各调查问题结论与人工复核</h3>
        <p class="assessment-summary-meta">必查入口已尝试 ${collection.specifiedCoverage.attempted}/${collection.specifiedCoverage.total} · 问题候选已覆盖 ${collection.candidateCoverage.covered}/${collection.candidateCoverage.total}${analysis ? ` · 已分析 ${analysis.questions.processed}/${analysis.questions.total} 个问题（${analysis.evidence.total ? `${analysis.evidence.linked}/${analysis.evidence.total} 条自动主张已绑定证据` : '暂无自动通过门禁的主张'}）` : ''}</p>
      </div>
      ${manualCount > 0 ? `<span class="gate-meta-pill tone-warn">${manualCount} 项待人工核验</span>` : ''}
    </div>
    ${sources ? `<details class="assessment-specified-details"><summary>指定来源处理结果</summary><ul>${sources}</ul></details>` : ''}
    <div class="finding-card-list">${questionsHtml}</div>
  </section>`;
}

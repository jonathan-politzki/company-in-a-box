import { useEffect, useRef, useState } from 'react';
import { api, del, post, usePoll, type Status } from '../api';
import { Form, Meter, Problem, useAction } from '../ui';
import './company-box.css';

type Tab = 'canvas' | 'blueprint' | 'execution' | 'connectors' | 'swipe';

interface CanvasNode {
  id: string;
  kind: 'sense' | 'signal_filter' | 'agent' | 'gate' | 'hand' | 'product' | 'mcp';
  subtype: string;
  label: string;
  ref_id: string | null;
  pos_x: number;
  pos_y: number;
  status: string;
}

interface CanvasEdge {
  id: string;
  from_node_id: string;
  to_node_id: string;
  edge_kind: 'flow' | 'signal' | 'action' | 'approval' | 'reports_to';
  label: string | null;
}

interface AgentRow {
  id: string;
  slug: string;
  name: string;
  title: string;
  department: string;
  reports_to_id: string | null;
  adapter_kind: string;
  role_summary: string;
  instructions: string;
  model_tier: string;
  budget_usd: number;
  spent_usd: number;
  autonomy: string;
  enabled: number;
  clean_approvals: number;
  skipped_drafts: number;
}

interface ConnectorRow {
  id: string;
  provider: string;
  kind: string;
  label: string;
  status: 'disconnected' | 'connected' | 'needs_browser_login' | 'error';
  auth_mode: string;
  account_handle: string | null;
  secret_ref: string | null;
  secretConfigured: boolean;
  config_json: string;
}

interface PaletteBlock {
  id: string;
  kind: CanvasNode['kind'];
  subtype: string;
  label: string;
  description: string;
  department?: string;
  provider?: string;
}

interface OverviewData {
  workspaceId: string;
  modelProviders: { id: string; name: string; configured: boolean; envVar: string; defaultSmart: string; local: boolean }[];
  digest: {
    waitingSwipes: number;
    mobileReviewUrl: string | null;
    aboveTheLine: { id: string; kind: string; headline: string; detail: string; created_at: string }[];
    totals: { activeCompanies: number; bookedCalls: number; revenueUsd: number };
    companies: { id: string; slug: string; name: string; stage: string; calls: number; positive: number; sent: number; grade_a_signals: number; spent_usd: number; budget_usd: number }[];
    markdown: string;
  };
  templates: { id: string; displayName: string; tagline: string; buildMode: string; agentsCount: number }[];
  populationHunts: { id: string; name: string; population_query: string; entity_count: number; needles_count: number; status: string; wedges: { name: string; tagline: string; blatancyAvg: number; deliverabilityAvg: number }[] }[];
}

interface CompanyGraphData {
  test: { id: string; slug: string; idea: string; stage: string; status: string; budget_usd: number; spent_usd: number };
  blueprint: {
    display_name: string;
    tagline: string;
    north_star: string;
    style_guide: string;
    model_provider: string;
    model_smart: string | null;
    model_base_url: string | null;
    build_mode: string;
    autonomy_mode: string;
    forked_from: string | null;
  };
  agents: AgentRow[];
  connectors: ConnectorRow[];
  canvas: { nodes: CanvasNode[]; edges: CanvasEdge[] };
  memories: { id: string; kind: string; agent_slug: string | null; rule_text: string; source: string }[];
  palette: PaletteBlock[];
  signals: { id: string; grade: string; title: string; actor_company: string | null; evidence_quote: string; source_url: string | null; why_now: string }[];
  crm: { id: string; name: string | null; company: string | null; warmth: string; deal_value_cents: number; next_step: string | null }[];
  briefs: { id: string; target_org: string; headline: string; views_count: number; url: string }[];
  invoices: { paidCents: number; pendingCents: number; invoices: { id: string; title: string; amount_cents: number; status: string; payUrl: string }[] };
  artifacts: { id: string; tier: string; slug: string; title: string; deploy_url: string; files: string[] }[];
  operatorTasks: { id: string; title: string; target_url: string; status: string; live_view_note: string | null }[];
}

interface SwipeCard {
  id: string;
  companyName: string;
  kind: string;
  channel: string;
  recipient: string | null;
  title: string;
  body: string;
  why: string;
  evidenceUrl: string | null;
}

const EDGE_COLOR: Record<string, string> = {
  signal: '#0e9384',
  reports_to: '#94a3b8',
  approval: '#e11d48',
  action: '#16a34a',
  flow: '#4a35e8',
};

function VisualCanvas({
  companyId,
  data,
  reload,
}: {
  companyId: string;
  data: CompanyGraphData;
  reload: () => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const [nodes, setNodes] = useState<CanvasNode[]>(data.canvas.nodes);
  const [selectedId, setSelectedId] = useState<string | null>(data.canvas.nodes.find((n) => n.kind === 'agent')?.id ?? null);
  const [wiringFrom, setWiringFrom] = useState<string | null>(null);
  const [dragging, setDragging] = useState<{ id: string; offsetX: number; offsetY: number } | null>(null);
  const [architectInput, setArchitectInput] = useState('');
  const [architectReply, setArchitectReply] = useState<string | null>(null);
  const [agentDirective, setAgentDirective] = useState('');
  const [agentNote, setAgentNote] = useState<string | null>(null);
  const action = useAction(reload);

  useEffect(() => {
    setNodes(data.canvas.nodes);
  }, [data.canvas.nodes]);

  const selectedNode = nodes.find((n) => n.id === selectedId) ?? null;
  const selectedAgent = selectedNode?.kind === 'agent' ? data.agents.find((a) => a.id === selectedNode.ref_id) : undefined;
  const selectedConnector = selectedNode?.ref_id ? data.connectors.find((c) => c.id === selectedNode.ref_id) : undefined;

  const [agentInstructions, setAgentInstructions] = useState('');
  const [agentBudget, setAgentBudget] = useState('2');
  useEffect(() => {
    if (selectedAgent) {
      setAgentInstructions(selectedAgent.instructions);
      setAgentBudget(String(selectedAgent.budget_usd));
    }
  }, [selectedAgent?.id]);

  const onDropPalette = (e: React.DragEvent) => {
    e.preventDefault();
    const raw = e.dataTransfer.getData('application/x-companyos-block');
    if (!raw || !stageRef.current) return;
    const block = JSON.parse(raw) as PaletteBlock;
    const rect = stageRef.current.getBoundingClientRect();
    const posX = Math.max(20, Math.round(e.clientX - rect.left - 80));
    const posY = Math.max(20, Math.round(e.clientY - rect.top - 25));
    void action.run(async () => {
      const res = await post<{ node: CanvasNode }>(`/os/companies/${companyId}/canvas/nodes`, {
        kind: block.kind,
        subtype: block.subtype,
        label: block.label,
        posX,
        posY,
        department: block.department,
        provider: block.provider,
      });
      setSelectedId(res.node.id);
    });
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!dragging || !stageRef.current) return;
    const rect = stageRef.current.getBoundingClientRect();
    const x = Math.max(10, Math.min(1040, Math.round(e.clientX - rect.left - dragging.offsetX)));
    const y = Math.max(10, Math.min(580, Math.round(e.clientY - rect.top - dragging.offsetY)));
    setNodes((prev) => prev.map((n) => (n.id === dragging.id ? { ...n, pos_x: x, pos_y: y } : n)));
  };

  const onPointerUp = () => {
    if (!dragging) return;
    const moved = nodes.find((n) => n.id === dragging.id);
    setDragging(null);
    if (moved) {
      void api(`/os/companies/${companyId}/canvas/nodes/${moved.id}`, {
        method: 'PATCH',
        body: { posX: moved.pos_x, posY: moved.pos_y },
      });
    }
  };

  const completeWire = (toNodeId: string) => {
    if (!wiringFrom || wiringFrom === toNodeId) {
      setWiringFrom(null);
      return;
    }
    const from = wiringFrom;
    setWiringFrom(null);
    void action.run(async () => {
      await post(`/os/companies/${companyId}/canvas/edges`, { fromNodeId: from, toNodeId });
    });
  };

  const nodeById = new Map(nodes.map((n) => [n.id, n]));

  return (
    <div className="stack">
      <Form
        className="cbx-architect"
        onSubmit={() =>
          architectInput.trim() &&
          void action.run(async () => {
            const res = await post<{ reply: string }>(`/os/companies/${companyId}/architect`, { instruction: architectInput });
            setArchitectReply(res.reply);
            setArchitectInput('');
          })
        }
      >
        <strong>Talk to Architect:</strong>
        <input
          value={architectInput}
          onChange={(e) => setArchitectInput(e.target.value)}
          placeholder='Design by talking — e.g. "Add an Instagram & X teardown agent reporting to Chief of Staff with a $3 budget and switch model to Gemini"'
        />
        <button className="btn btn-primary" type="submit" disabled={action.busy || !architectInput.trim()}>
          {action.busy ? 'Updating…' : 'Apply to Company'}
        </button>
      </Form>
      {architectReply && <p className="showcase-note">{architectReply}</p>}
      <Problem error={action.error} />

      <div className="cbx-studio-grid">
        <aside className="cbx-palette" aria-label="Drag and drop company blocks">
          <h3>Drag onto Canvas</h3>
          {data.palette.map((b) => (
            <div
              key={b.id}
              className="cbx-block"
              draggable
              onDragStart={(e) => e.dataTransfer.setData('application/x-companyos-block', JSON.stringify(b))}
              onClick={() =>
                void action.run(async () => {
                  const res = await post<{ node: CanvasNode }>(`/os/companies/${companyId}/canvas/nodes`, {
                    kind: b.kind,
                    subtype: b.subtype,
                    label: b.label,
                    posX: 380,
                    posY: 240,
                    department: b.department,
                    provider: b.provider,
                  });
                  setSelectedId(res.node.id);
                })
              }
            >
              <b>+ {b.label}</b>
              <span>{b.description}</span>
            </div>
          ))}
        </aside>

        <div className="cbx-canvas-wrap" onDragOver={(e) => e.preventDefault()} onDrop={onDropPalette}>
          <div className="cbx-canvas-stage" ref={stageRef} onPointerMove={onPointerMove} onPointerUp={onPointerUp}>
            <svg className="cbx-edges" viewBox="0 0 1240 660">
              {data.canvas.edges.map((ed) => {
                const a = nodeById.get(ed.from_node_id);
                const b = nodeById.get(ed.to_node_id);
                if (!a || !b) return null;
                const x1 = a.pos_x + 184;
                const y1 = a.pos_y + 34;
                const x2 = b.pos_x;
                const y2 = b.pos_y + 34;
                const cx = Math.max(50, Math.abs(x2 - x1) * 0.45);
                const d = `M ${x1} ${y1} C ${x1 + cx} ${y1}, ${x2 - cx} ${y2}, ${x2} ${y2}`;
                return (
                  <g key={ed.id}>
                    <path
                      d={d}
                      fill="none"
                      stroke={EDGE_COLOR[ed.edge_kind] || '#64748b'}
                      strokeWidth={2}
                      strokeDasharray={ed.edge_kind === 'reports_to' ? '5 4' : undefined}
                    />
                  </g>
                );
              })}
            </svg>

            {nodes.map((nd) => (
              <div
                key={nd.id}
                data-kind={nd.kind}
                className={`cbx-node ${selectedId === nd.id ? 'is-selected' : ''}`}
                style={{ left: `${nd.pos_x}px`, top: `${nd.pos_y}px` }}
                onClick={() => setSelectedId(nd.id)}
                onPointerDown={(e) => {
                  if ((e.target as HTMLElement).tagName === 'BUTTON') return;
                  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                  setSelectedId(nd.id);
                  setDragging({ id: nd.id, offsetX: e.clientX - rect.left, offsetY: e.clientY - rect.top });
                }}
              >
                <div className="cbx-node-kind">
                  <span>{nd.kind.replace('_', ' ')}</span>
                  <span>{nd.subtype.slice(0, 14)}</span>
                </div>
                <div className="cbx-node-title">{nd.label}</div>
                <div className="cbx-ports">
                  <button
                    type="button"
                    className="cbx-port"
                    title="Connect wire into this block"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (wiringFrom) completeWire(nd.id);
                    }}
                  >
                    ● in
                  </button>
                  <button
                    type="button"
                    className={`cbx-port ${wiringFrom === nd.id ? 'is-active' : ''}`}
                    title="Start wire from this block"
                    onClick={(e) => {
                      e.stopPropagation();
                      setWiringFrom(wiringFrom === nd.id ? null : nd.id);
                    }}
                  >
                    {wiringFrom === nd.id ? 'wiring…' : 'out ●'}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>

        <aside className="cbx-inspector">
          {!selectedNode ? (
            <p className="muted">Select any block on the canvas (or drag a block from the left palette) to configure its instructions, connectors, or budget.</p>
          ) : (
            <>
              <span className="cbx-tag">{selectedNode.kind}</span>
              <h3>{selectedNode.label}</h3>
              {selectedAgent && (
                <>
                  <p className="muted">{selectedAgent.title} · {selectedAgent.department}</p>
                  <div>
                    <small>Budget: ${selectedAgent.spent_usd.toFixed(2)} / ${selectedAgent.budget_usd.toFixed(2)} · Clean approvals: {selectedAgent.clean_approvals}</small>
                    <Meter value={selectedAgent.spent_usd} of={selectedAgent.budget_usd} wide />
                  </div>
                  <label className="field">
                    <span>Agent Budget (USD)</span>
                    <input type="number" step="0.5" min="0.5" value={agentBudget} onChange={(e) => setAgentBudget(e.target.value)} />
                  </label>
                  <label className="field">
                    <span>Custom Instructions & Voice</span>
                    <textarea rows={5} value={agentInstructions} onChange={(e) => setAgentInstructions(e.target.value)} />
                  </label>
                  <button
                    type="button"
                    className="btn btn-small"
                    disabled={action.busy}
                    onClick={() =>
                      void action.run(async () => {
                        await api(`/os/companies/${companyId}/agents/${selectedAgent.id}`, {
                          method: 'PATCH',
                          body: { instructions: agentInstructions, budgetUsd: Number(agentBudget) || 2 },
                        });
                      })
                    }
                  >
                    Save Agent Settings
                  </button>
                  <hr />
                  <label className="field">
                    <span>Run Agent Now (optional directive)</span>
                    <input
                      value={agentDirective}
                      onChange={(e) => setAgentDirective(e.target.value)}
                      placeholder="e.g. Draft 2 X threads + 1 cold gift brief"
                    />
                  </label>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={action.busy}
                    onClick={() =>
                      void action.run(async () => {
                        const r = await post<{ summary: string; queuedSwipeIds: string[] }>(
                          `/os/companies/${companyId}/agents/${selectedAgent.slug}/run`,
                          { directive: agentDirective || undefined },
                        );
                        setAgentNote(`${r.summary} (${r.queuedSwipeIds.length} queued to Swipe Deck)`);
                      })
                    }
                  >
                    ▶ Run {selectedAgent.name}
                  </button>
                  {agentNote && <p className="sub">{agentNote}</p>}
                </>
              )}
              {selectedConnector && (
                <>
                  <p className="muted">
                    Status: <b>{selectedConnector.status}</b> · Auth: {selectedConnector.auth_mode}
                  </p>
                  {selectedConnector.secret_ref && (
                    <p className="sub">
                      Env key <code>{selectedConnector.secret_ref}</code>: {selectedConnector.secretConfigured ? 'Configured' : 'Not set'}
                    </p>
                  )}
                  <button
                    type="button"
                    className="btn btn-small"
                    onClick={() =>
                      void action.run(async () => {
                        await post(`/os/companies/${companyId}/connectors/${selectedConnector.id}/browser-login`);
                      })
                    }
                  >
                    Launch Computer-Use Sign-In
                  </button>
                </>
              )}
              <button
                type="button"
                className="linklike"
                onClick={() =>
                  void action.run(async () => {
                    await del(`/os/companies/${companyId}/canvas/nodes/${selectedNode.id}`);
                    setSelectedId(null);
                  })
                }
              >
                Remove block from canvas
              </button>
            </>
          )}
        </aside>
      </div>
    </div>
  );
}

function SwipeDeckPanel({ workspaceId, reloadAll }: { workspaceId: string; reloadAll: () => void }) {
  const { data, reload } = usePoll<{ cards: SwipeCard[] }>('/os/swipe', 4000);
  const [reason, setReason] = useState('');
  const [editedBody, setEditedBody] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const action = useAction(() => {
    reload();
    reloadAll();
  });

  const cards = data?.cards ?? [];
  const top = cards[0];

  useEffect(() => {
    setEditedBody(null);
    setReason('');
  }, [top?.id]);

  const decide = (decision: 'approve' | 'skip' | 'later') => {
    if (!top) return;
    void action.run(async () => {
      await post(`/os/swipe/${encodeURIComponent(top.id)}`, {
        decision,
        reason: reason.trim() || undefined,
        editedBody: editedBody ?? undefined,
      });
      setFlash(
        decision === 'approve'
          ? `Approved "${top.title}"`
          : decision === 'skip'
            ? `Skipped & trained ${top.companyName}'s memory`
            : 'Deferred to back of deck',
      );
    });
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!top || ['INPUT', 'TEXTAREA'].includes((e.target as HTMLElement)?.tagName)) return;
      if (e.key === 'ArrowRight') decide('approve');
      else if (e.key === 'ArrowLeft') decide('skip');
      else if (e.key === 'ArrowUp') decide('later');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [top?.id, reason, editedBody]);

  return (
    <div className="stack">
      <div className="cbx-top">
        <div>
          <h2>Morning Tinder-Swipe Deck ({cards.length} waiting)</h2>
          <p className="sub">Keyboard shortcuts: <b>←</b> Skip &amp; train memory · <b>↑</b> Save for later · <b>→</b> Approve. Workspace: {workspaceId}</p>
        </div>
      </div>
      {flash && <p className="showcase-note">{flash}</p>}
      <Problem error={action.error} />
      {!top ? (
        <div className="cbx-swipe-deck">
          <h3>Zero items waiting on you</h3>
          <p className="muted">Every active Mini-Company is clear. You only get interrupted Above-the-Line when a call books, a prospect replies, or revenue lands.</p>
        </div>
      ) : (
        <div className="cbx-swipe-deck">
          <div className="cbx-top">
            <span className="cbx-tag">{top.companyName} · {top.channel}</span>
            <span className="muted">{top.kind}</span>
          </div>
          <h3>{top.title}</h3>
          {top.recipient && <p className="sub">Recipient: <b>{top.recipient}</b></p>}
          {editedBody !== null ? (
            <textarea rows={7} value={editedBody} onChange={(e) => setEditedBody(e.target.value)} />
          ) : (
            <div className="cbx-swipe-body">{top.body}</div>
          )}
          <div className="cbx-top">
            <p className="sub" style={{ margin: 0 }}><b>Why:</b> {top.why}</p>
            {editedBody === null && (
              <button type="button" className="linklike" onClick={() => setEditedBody(top.body)}>
                Edit draft (trains voice)
              </button>
            )}
          </div>
          <input
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Optional skip reason (e.g. 'Too wordy, lead with Chicago audit') — trains company memory"
          />
          <div className="cbx-swipe-actions">
            <button type="button" className="btn" disabled={action.busy} onClick={() => decide('skip')}>
              ← Skip &amp; Train
            </button>
            <button type="button" className="btn" disabled={action.busy} onClick={() => decide('later')}>
              ↑ Later
            </button>
            <button type="button" className="btn btn-primary" disabled={action.busy} onClick={() => decide('approve')}>
              Approve →
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function CompanyBoxStudio({ status: _status }: { status: Status | null }) {
  const { data: overview, error: ovErr, reload: reloadOverview } = usePoll<OverviewData>('/os/overview', 5000);
  const [selectedCompanyId, setSelectedCompanyId] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('canvas');
  const [launchModal, setLaunchModal] = useState<'single' | 'dump' | 'population' | 'fork' | null>(null);

  // Launch forms state
  const [ideaText, setIdeaText] = useState('');
  const [companyName, setCompanyName] = useState('');
  const [modelProvider, setModelProvider] = useState('anthropic');
  const [popQuery, setPopQuery] = useState('');
  const [popGeo, setPopGeo] = useState('Chicago, IL');
  const [forkSource, setForkSource] = useState('');
  const [forkLocalize, setForkLocalize] = useState('');

  // Execution forms
  const [targetOrg, setTargetOrg] = useState('');
  const [targetPerson, setTargetPerson] = useState('');
  const [invoiceTitle, setInvoiceTitle] = useState('7-Day AI Workflow Pilot');
  const [invoiceUsd, setInvoiceUsd] = useState('500');
  const [mcpUrl, setMcpUrl] = useState('');
  const [mcpLabel, setMcpLabel] = useState('Linear / Notion MCP');
  const [apprenticeTranscript, setApprenticeTranscript] = useState('');
  const [apprenticeChannel, setApprenticeChannel] = useState('linkedin');
  const [exportMsg, setExportMsg] = useState<string | null>(null);

  const companies = overview?.digest.companies ?? [];
  const activeId = selectedCompanyId ?? companies[0]?.id ?? null;

  const { data: graph, reload: reloadGraph } = usePoll<CompanyGraphData>(
    activeId ? `/os/companies/${encodeURIComponent(activeId)}/graph` : null,
    5000,
  );

  const [northStarDraft, setNorthStarDraft] = useState('');
  const [styleDraft, setStyleDraft] = useState('');
  const [providerDraft, setProviderDraft] = useState('anthropic');
  const [baseUrlDraft, setBaseUrlDraft] = useState('');
  const [autonomyDraft, setAutonomyDraft] = useState('review');

  useEffect(() => {
    if (graph?.blueprint) {
      setNorthStarDraft(graph.blueprint.north_star);
      setStyleDraft(graph.blueprint.style_guide);
      setProviderDraft(graph.blueprint.model_provider);
      setBaseUrlDraft(graph.blueprint.model_base_url ?? '');
      setAutonomyDraft(graph.blueprint.autonomy_mode);
    }
  }, [activeId, graph?.blueprint.display_name]);

  const action = useAction(() => {
    reloadOverview();
    reloadGraph();
  });

  return (
    <main className="page cbx">
      <header className="cbx-top">
        <div>
          <h1>Company in a Box Studio</h1>
          <p className="lede">
            Drag-and-drop autonomous Mini-Companies — build one cleanly, or run ten in parallel from one Morning Swipe Deck.
          </p>
        </div>
        <div className="cbx-pills">
          <button type="button" className="btn btn-primary" onClick={() => setLaunchModal(launchModal === 'single' ? null : 'single')}>
            + Mini-Company
          </button>
          <button type="button" className="btn" onClick={() => setLaunchModal(launchModal === 'dump' ? null : 'dump')}>
            Brain-Dump → N Companies
          </button>
          <button type="button" className="btn" onClick={() => setLaunchModal(launchModal === 'population' ? null : 'population')}>
            Population Needle Lab
          </button>
          <button type="button" className="btn" onClick={() => setLaunchModal(launchModal === 'fork' ? null : 'fork')}>
            Fork Open-Source Company
          </button>
        </div>
      </header>

      <Problem error={ovErr || action.error} />

      {overview && overview.digest.aboveTheLine.length > 0 && (
        <section className="cbx-card">
          <h3>Above the Line (Immediate Wins &amp; Signals)</h3>
          {overview.digest.aboveTheLine.slice(0, 4).map((a) => (
            <div key={a.id} className="cbx-top">
              <span><span className="cbx-tag is-ok">{a.kind}</span> <b>{a.headline}</b> — {a.detail}</span>
            </div>
          ))}
        </section>
      )}

      {launchModal === 'single' && (
        <Form
          className="cbx-card"
          onSubmit={() =>
            void action.run(async () => {
              const r = await post<{ testId: string }>('/os/companies', {
                displayName: companyName || undefined,
                idea: ideaText,
                modelProvider,
                buildMode: 'interactive_demo',
              });
              setSelectedCompanyId(r.testId);
              setIdeaText('');
              setCompanyName('');
              setLaunchModal(null);
            })
          }
        >
          <h3>Create a New Autonomous Mini-Company</h3>
          <div className="cbx-grid-2">
            <label className="field">
              <span>Company Name</span>
              <input value={companyName} onChange={(e) => setCompanyName(e.target.value)} placeholder="e.g. Windy City Dispatch AI" />
            </label>
            <label className="field">
              <span>Model Runner (Cloud or Local Ollama)</span>
              <select value={modelProvider} onChange={(e) => setModelProvider(e.target.value)}>
                {(overview?.modelProviders ?? []).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} {p.configured ? '(Ready)' : `(${p.envVar})`}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label className="field">
            <span>What does this company build &amp; sell?</span>
            <textarea rows={3} required value={ideaText} onChange={(e) => setIdeaText(e.target.value)} placeholder="One sentence or a detailed thesis..." />
          </label>
          <div><button className="btn btn-primary" type="submit" disabled={action.busy}>Provision Mini-Company →</button></div>
        </Form>
      )}

      {launchModal === 'dump' && (
        <Form
          className="cbx-card"
          onSubmit={() =>
            void action.run(async () => {
              const r = await post<{ companies: { testId: string }[] }>('/os/brain-dump', { text: ideaText, maxCompanies: 5 });
              if (r.companies[0]) setSelectedCompanyId(r.companies[0].testId);
              setIdeaText('');
              setLaunchModal(null);
            })
          }
        >
          <h3>Sloppy Brain-Dump → Multi-Company Spawner</h3>
          <p className="sub">Paste a raw voice transcript, X thread, or long unordered rant. Company in a Box extracts 1–5 distinct Mini-Companies with custom agents.</p>
          <textarea rows={6} required value={ideaText} onChange={(e) => setIdeaText(e.target.value)} placeholder="Drop 5,000 words of raw ideas here..." />
          <div><button className="btn btn-primary" type="submit" disabled={action.busy}>{action.busy ? 'Decomposing…' : 'Decompose & Launch Portfolio →'}</button></div>
        </Form>
      )}

      {launchModal === 'population' && (
        <div className="cbx-card">
          <h3>Population-Backwards (&ldquo;Follow the Money&rdquo;) Needle Funnel</h3>
          <p className="sub">Start from ANY population instead of a product idea. Stage 1 triages likely bottlenecks; Stage 2 verifies public URLs via Exa; Stage 3 ranks Company Wedges by Blatancy × Deliverability.</p>
          <Form
            className="cbx-grid-2"
            onSubmit={() =>
              void action.run(async () => {
                await post('/os/populations', { populationQuery: popQuery, geography: popGeo, maxEntities: 8 });
                setPopQuery('');
              })
            }
          >
            <label className="field">
              <span>Target Population</span>
              <input required value={popQuery} onChange={(e) => setPopQuery(e.target.value)} placeholder="e.g. Multi-location property managers & HVAC operators" />
            </label>
            <label className="field">
              <span>Geography / Scope</span>
              <input value={popGeo} onChange={(e) => setPopGeo(e.target.value)} placeholder="Chicago, IL" />
            </label>
            <div><button className="btn btn-primary" type="submit" disabled={action.busy}>{action.busy ? 'Hunting Needles…' : 'Run 2-Stage Needle Hunt →'}</button></div>
          </Form>
          {(overview?.populationHunts ?? []).map((h) => (
            <div key={h.id} className="cbx-launch-card">
              <div className="cbx-top">
                <b>{h.name}</b>
                <span className="cbx-tag">{h.needles_count} needles / {h.entity_count} entities · {h.status}</span>
              </div>
              {h.wedges.map((w, idx) => (
                <div key={idx} className="cbx-top">
                  <span><b>{w.name}</b> (Blatancy {w.blatancyAvg} × Deliverability {w.deliverabilityAvg}): {w.tagline}</span>
                  <button
                    type="button"
                    className="btn btn-small btn-primary"
                    onClick={() =>
                      void action.run(async () => {
                        const r = await post<{ testId: string }>(`/os/populations/${h.id}/launch`, { wedgeIndex: idx });
                        setSelectedCompanyId(r.testId);
                        setLaunchModal(null);
                      })
                    }
                  >
                    Spawn Mini-Company →
                  </button>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}

      {launchModal === 'fork' && (
        <div className="cbx-card">
          <h3>Fork an Open-Source Company (`company.yaml`)</h3>
          <p className="sub">Clone a complete company genome (North Star, Style, Org Chart Agents, Canvas &amp; Product) with zero private data, localized to your market.</p>
          <div className="cbx-launcher">
            {(overview?.templates ?? []).map((tpl) => (
              <div key={tpl.id} className="cbx-launch-card">
                <h3>{tpl.displayName}</h3>
                <p>{tpl.tagline}</p>
                <small>{tpl.agentsCount} agents · {tpl.buildMode}</small>
                <button
                  type="button"
                  className="btn btn-small btn-primary"
                  disabled={action.busy}
                  onClick={() =>
                    void action.run(async () => {
                      const r = await post<{ testId: string }>('/os/fork', { source: tpl.id, localize: forkLocalize || undefined });
                      setSelectedCompanyId(r.testId);
                      setLaunchModal(null);
                    })
                  }
                >
                  Fork Template
                </button>
              </div>
            ))}
          </div>
          <Form
            className="cbx-grid-2"
            onSubmit={() =>
              forkSource.trim() &&
              void action.run(async () => {
                const r = await post<{ testId: string }>('/os/fork', { source: forkSource.trim(), localize: forkLocalize || undefined });
                setSelectedCompanyId(r.testId);
                setForkSource('');
                setLaunchModal(null);
              })
            }
          >
            <label className="field">
              <span>Localize Fork (Optional City / Vertical)</span>
              <input value={forkLocalize} onChange={(e) => setForkLocalize(e.target.value)} placeholder="e.g. Austin, TX or Dental Groups" />
            </label>
            <label className="field">
              <span>Or path / pasted `company.yaml`</span>
              <input value={forkSource} onChange={(e) => setForkSource(e.target.value)} placeholder="examples/chicago-smb-automation" />
            </label>
            <div><button className="btn" type="submit" disabled={action.busy || !forkSource.trim()}>Fork Custom Source</button></div>
          </Form>
        </div>
      )}

      {/* Active Mini-Companies Selector Strip */}
      {companies.length > 0 && (
        <div className="cbx-pills" role="tablist" aria-label="Active Mini-Companies">
          {companies.map((c) => (
            <button
              key={c.id}
              type="button"
              className="cbx-pill"
              aria-pressed={c.id === activeId}
              onClick={() => setSelectedCompanyId(c.id)}
            >
              {c.name} · {c.calls} calls
            </button>
          ))}
        </div>
      )}

      {/* Workspace Tabs */}
      <nav className="cbx-tabs" aria-label="Mini-Company Studio Tabs">
        {([
          ['canvas', '1. Drag & Drop Canvas'],
          ['blueprint', '2. North Star, Style & Models'],
          ['execution', '3. Free Work, Booking, Stripe & MVP'],
          ['connectors', '4. Connectors, MCPs & Browser Login'],
          ['swipe', `5. Morning Swipe Deck (${overview?.digest.waitingSwipes ?? 0})`],
        ] as [Tab, string][]).map(([key, label]) => (
          <button key={key} type="button" className="cbx-pill" aria-pressed={tab === key} onClick={() => setTab(key)}>
            {label}
          </button>
        ))}
      </nav>

      {tab === 'swipe' && overview && <SwipeDeckPanel workspaceId={overview.workspaceId} reloadAll={() => { reloadOverview(); reloadGraph(); }} />}

      {tab !== 'swipe' && !graph && (
        <section className="cbx-card">
          <h3>No Mini-Company selected yet</h3>
          <p className="muted">Click <b>+ Mini-Company</b>, <b>Brain-Dump</b>, <b>Population Needle Lab</b>, or <b>Fork Open-Source Company</b> above to spin up your first autonomous company in a box.</p>
        </section>
      )}

      {tab === 'canvas' && graph && activeId && <VisualCanvas companyId={activeId} data={graph} reload={reloadGraph} />}

      {tab === 'blueprint' && graph && activeId && (
        <div className="cbx-grid-2">
          <Form
            className="cbx-card"
            onSubmit={() =>
              void action.run(async () => {
                await api(`/os/companies/${activeId}/blueprint`, {
                  method: 'PATCH',
                  body: {
                    northStar: northStarDraft,
                    styleGuide: styleDraft,
                    modelProvider: providerDraft,
                    modelBaseUrl: baseUrlDraft,
                    autonomyMode: autonomyDraft,
                  },
                });
              })
            }
          >
            <h3>Company Genome: North Star, Voice &amp; Model Runner</h3>
            <div className="cbx-grid-2">
              <label className="field">
                <span>Model Provider</span>
                <select value={providerDraft} onChange={(e) => setProviderDraft(e.target.value)}>
                  <option value="anthropic">Anthropic Claude</option>
                  <option value="openai">OpenAI GPT / o-Series</option>
                  <option value="gemini">Google Gemini</option>
                  <option value="openai_compatible">Local Ollama / vLLM / OpenAI-Compatible</option>
                </select>
              </label>
              <label className="field">
                <span>Autonomy Governance</span>
                <select value={autonomyDraft} onChange={(e) => setAutonomyDraft(e.target.value)}>
                  <option value="review">Human Swipe Review on Every Send</option>
                  <option value="earned">Earned Autonomy (auto after 5 clean swipes)</option>
                  <option value="auto">Full Autonomous Sprint (within hard caps)</option>
                </select>
              </label>
            </div>
            {providerDraft === 'openai_compatible' && (
              <label className="field">
                <span>Local / Custom OpenAI-Compatible Base URL</span>
                <input value={baseUrlDraft} onChange={(e) => setBaseUrlDraft(e.target.value)} placeholder="http://127.0.0.1:11434/v1" />
              </label>
            )}
            <label className="field">
              <span>NORTH_STAR.md (Mission &amp; Guardrails)</span>
              <textarea rows={7} value={northStarDraft} onChange={(e) => setNorthStarDraft(e.target.value)} />
            </label>
            <label className="field">
              <span>STYLE.md (Brand Voice, Cold Email &amp; Social Tone)</span>
              <textarea rows={6} value={styleDraft} onChange={(e) => setStyleDraft(e.target.value)} />
            </label>
            <button className="btn btn-primary" type="submit" disabled={action.busy}>Save Blueprint</button>
          </Form>

          <div className="stack">
            <div className="cbx-card">
              <h3>Export &amp; Fork as Open-Source Company (Docker-Ready)</h3>
              <p className="sub">Exports <code>company.yaml</code>, <code>NORTH_STAR.md</code>, <code>STYLE.md</code>, <code>agents/*.md</code>, <code>Dockerfile</code>, <code>docker-compose.yml</code>, and PII-free <code>benchmarks.json</code>.</p>
              <div className="cbx-pills">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={action.busy}
                  onClick={() =>
                    void action.run(async () => {
                      const r = await post<{ dir: string; files: string[] }>(`/os/companies/${activeId}/export`);
                      setExportMsg(`Exported ${r.files.length} files (including Dockerfile & docker-compose.yml) to ${r.dir}`);
                    })
                  }
                >
                  Export Open-Source Repo + Docker Bundle
                </button>
                <a className="btn" href={`/c/${encodeURIComponent(graph.test.slug)}/agent-facts.json`} target="_blank" rel="noreferrer">
                  NANDA AgentFacts JSON ↗
                </a>
              </div>
              {exportMsg && <p className="showcase-note">{exportMsg}</p>}
            </div>

            <div className="cbx-card">
              <h3>Train-by-Doing Apprentice Onboarding (daily &rarr; weekly &rarr; monthly)</h3>
              <p className="sub">Paste a raw Computer-Use or chat session where you coached a workflow. Company in a Box distills a specialist role with Do/Never rules that starts on daily check-in and graduates automatically after clean runs.</p>
              <Form
                className="stack"
                onSubmit={() =>
                  apprenticeTranscript.trim() &&
                  void action.run(async () => {
                    const r = await post<{ slug: string; cadence: string }>(`/os/companies/${activeId}/apprentices`, {
                      transcript: apprenticeTranscript.trim(),
                      channelHint: apprenticeChannel.trim() || undefined,
                    });
                    setExportMsg(`Onboarded specialist @${r.slug} (${r.cadence} apprentice cadence).`);
                    setApprenticeTranscript('');
                    reloadGraph();
                  })
                }
              >
                <input value={apprenticeChannel} onChange={(e) => setApprenticeChannel(e.target.value)} placeholder="Owned channel surface (e.g. linkedin, x, email, web)" />
                <textarea rows={4} required value={apprenticeTranscript} onChange={(e) => setApprenticeTranscript(e.target.value)} placeholder="Paste raw coaching transcript, Do/Never corrections, and steps..." />
                <button className="btn btn-primary" type="submit" disabled={action.busy}>Distill &amp; Onboard Apprentice Agent</button>
              </Form>
            </div>

            <div className="cbx-card">
              <h3>Company Taste &amp; Swipe Memory ({graph.memories.length})</h3>
              {graph.memories.length === 0 ? (
                <p className="muted">Left-swiping cards with a reason or chatting with the Architect stores durable rules here.</p>
              ) : (
                <ul>
                  {graph.memories.map((m) => (
                    <li key={m.id}><span className="cbx-tag">{m.kind}</span> {m.rule_text}</li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}

      {tab === 'execution' && graph && activeId && (
        <div className="cbx-grid-2">
          <div className="cbx-card">
            <h3>3-Tier Product &amp; Interactive MVP Builder</h3>
            <p className="sub">Build a live interactive workflow prototype (<code>/app/:slug</code>) + standalone Dockerized app server.</p>
            <div className="cbx-pills">
              <button
                type="button"
                className="btn btn-primary"
                disabled={action.busy}
                onClick={() => void action.run(() => post(`/os/companies/${activeId}/build-product`, { tier: 'interactive_demo' }))}
              >
                {action.busy ? 'Building…' : 'Build Interactive App + Docker Bundle'}
              </button>
              <a className="btn" href={`/book/${encodeURIComponent(graph.test.slug)}`} target="_blank" rel="noreferrer">
                Open Self-Hosted Booking Page (/book/{graph.test.slug}) ↗
              </a>
            </div>
            {graph.artifacts.map((a) => (
              <div key={a.id} className="cbx-launch-card">
                <b>{a.title} ({a.tier})</b>
                <a href={`/app/${encodeURIComponent(a.slug)}`} target="_blank" rel="noreferrer">Open Live Interactive App (/app/{a.slug}) ↗</a>
                <small>Bundled files: {a.files.join(', ')}</small>
              </div>
            ))}
          </div>

          <div className="cbx-card">
            <h3>Preemptive 4-Slide &ldquo;Free Work&rdquo; Briefs (/briefs/:token)</h3>
            <Form
              className="stack"
              onSubmit={() =>
                targetOrg.trim() &&
                void action.run(async () => {
                  await post(`/os/companies/${activeId}/free-work`, {
                    targetOrg: targetOrg.trim(),
                    targetPerson: targetPerson.trim() || undefined,
                  });
                  setTargetOrg('');
                  setTargetPerson('');
                })
              }
            >
              <div className="cbx-grid-2">
                <input required value={targetOrg} onChange={(e) => setTargetOrg(e.target.value)} placeholder="Target company (e.g. Apex Property Group)" />
                <input value={targetPerson} onChange={(e) => setTargetPerson(e.target.value)} placeholder="Decision-maker (optional)" />
              </div>
              <button className="btn btn-primary" type="submit" disabled={action.busy}>Generate 4-Slide Brief &amp; Queue Gift →</button>
            </Form>
            {graph.briefs.map((b) => (
              <div key={b.id} className="cbx-top">
                <a href={b.url} target="_blank" rel="noreferrer"><b>{b.target_org}</b>: {b.headline} ↗</a>
                <span className="cbx-tag">{b.views_count} views</span>
              </div>
            ))}
          </div>

          <div className="cbx-card">
            <h3>Stripe Checkout &amp; Self-Serve Pilot Invoices (/pay/:token)</h3>
            <p className="sub">Collected: <b>${(graph.invoices.paidCents / 100).toFixed(2)}</b> · Open: ${(graph.invoices.pendingCents / 100).toFixed(2)}</p>
            <Form
              className="cbx-grid-2"
              onSubmit={() =>
                void action.run(async () => {
                  await post(`/os/companies/${activeId}/invoices`, {
                    title: invoiceTitle,
                    description: graph.blueprint.tagline,
                    amountCents: Math.round(Number(invoiceUsd) * 100),
                    kind: 'pilot',
                  });
                })
              }
            >
              <input required value={invoiceTitle} onChange={(e) => setInvoiceTitle(e.target.value)} placeholder="Pilot or Deposit Title" />
              <input type="number" min="1" required value={invoiceUsd} onChange={(e) => setInvoiceUsd(e.target.value)} placeholder="USD" />
              <button className="btn" type="submit" disabled={action.busy}>Create /pay/:token Link</button>
            </Form>
            {graph.invoices.invoices.map((inv) => (
              <div key={inv.id} className="cbx-top">
                <a href={inv.payUrl} target="_blank" rel="noreferrer">{inv.title} (${(inv.amount_cents / 100).toFixed(2)}) ↗</a>
                <span className={`cbx-tag ${inv.status === 'paid' ? 'is-ok' : ''}`}>{inv.status}</span>
              </div>
            ))}
          </div>

          <div className="cbx-card">
            <h3>CRM Warm Graph ({graph.crm.length}) &amp; Graded Signals ({graph.signals.length})</h3>
            {graph.crm.slice(0, 8).map((c) => (
              <div key={c.id} className="cbx-top">
                <span><b>{c.name || c.company}</b> {c.company && c.name !== c.company ? `(${c.company})` : ''}</span>
                <span className={`cbx-tag ${c.warmth === 'call_booked' || c.warmth === 'customer' ? 'is-ok' : ''}`}>{c.warmth}</span>
              </div>
            ))}
            {graph.signals.slice(0, 5).map((s) => (
              <div key={s.id} className="sub">
                <span className={`cbx-tag ${s.grade === 'A' ? 'is-ok' : 'is-warn'}`}>Grade {s.grade}</span> <b>{s.title}</b>
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === 'connectors' && graph && activeId && (
        <div className="stack">
          <div className="cbx-grid-2">
            <div className="cbx-card">
              <h3>Programmatic Company Stack &amp; Formation APIs</h3>
              <p className="sub">
                Stage 1: validate pull on an isolated Stripe Connect sub-account ($0 filing cost). Stage 2: graduate into a Delaware C-Corp / LLC via Stripe Atlas or Firstbase with pre-filled Computer-Use handoff.
              </p>
              <div className="cbx-pills">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={action.busy}
                  onClick={() =>
                    void action.run(async () => {
                      const pkt = await post<{ proposedLegalNames: string[]; computerUseTrajectory: { targetUrl: string } }>(
                        `/os/companies/${activeId}/stack/incorporate`,
                        { provider: 'stripe_atlas', structure: 'delaware_c_corp' },
                      );
                      setExportMsg(`Delaware C-Corp packet queued for ${pkt.proposedLegalNames[0]} (${pkt.computerUseTrajectory.targetUrl})`);
                      reloadGraph();
                    })
                  }
                >
                  Prepare Stripe Atlas C-Corp Packet
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={action.busy}
                  onClick={() =>
                    void action.run(async () => {
                      const pkt = await post<{ proposedLegalNames: string[] }>(
                        `/os/companies/${activeId}/stack/incorporate`,
                        { provider: 'firstbase', structure: 'delaware_llc' },
                      );
                      setExportMsg(`Delaware LLC packet queued for ${pkt.proposedLegalNames[0]} via Firstbase`);
                      reloadGraph();
                    })
                  }
                >
                  Prepare Firstbase LLC Packet
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={action.busy}
                  onClick={() =>
                    void action.run(async () => {
                      const res = await post<{ onboardingUrl: string }>(`/os/companies/${activeId}/stack/stripe-connect`, {});
                      setExportMsg(`Stripe Connect sub-account created: ${res.onboardingUrl}`);
                    })
                  }
                >
                  Create Stripe Connect Sub-Account
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={action.busy}
                  onClick={() =>
                    void action.run(async () => {
                      const res = await post<{ htmlUrl: string; exportedDir: string }>(`/os/companies/${activeId}/stack/github`, {});
                      setExportMsg(`GitHub repo created: ${res.htmlUrl || res.exportedDir}`);
                    })
                  }
                >
                  Provision GitHub Repo via API
                </button>
              </div>
              {exportMsg && <p className="sub"><b>{exportMsg}</b></p>}
            </div>

            <div className="cbx-card">
              <h3>Phone PWA, Claude Computer-Use &amp; External MCP</h3>
              <Form
                className="cbx-grid-2"
                onSubmit={() =>
                  mcpUrl.trim() &&
                  void action.run(async () => {
                    await post(`/os/companies/${activeId}/connectors`, {
                      provider: 'mcp_server',
                      label: mcpLabel,
                      mcpUrl: mcpUrl.trim(),
                    });
                    setMcpUrl('');
                  })
                }
              >
                <input value={mcpLabel} onChange={(e) => setMcpLabel(e.target.value)} placeholder="MCP Name" />
                <input required value={mcpUrl} onChange={(e) => setMcpUrl(e.target.value)} placeholder="https://mcp.yourcompany.com/rpc" />
                <button className="btn btn-primary" type="submit" disabled={action.busy}>Attach External MCP</button>
              </Form>
              <p className="sub">
                Wire into Claude / Cursor: <code>companyos mcp-install</code> (stdio: <code>companyos mcp</code> · HTTP: <code>POST /api/os/mcp</code>).
                {overview?.digest.mobileReviewUrl && (
                  <> · <a href={overview.digest.mobileReviewUrl} target="_blank" rel="noreferrer">Open Signed Phone Swipe Link ↗</a></>
                )}
              </p>
            </div>
          </div>

          <div className="cbx-launcher">
            {graph.connectors.map((con) => (
              <div key={con.id} className="cbx-launch-card">
                <div className="cbx-top">
                  <h3>{con.label}</h3>
                  <span className={`cbx-tag ${con.status === 'connected' ? 'is-ok' : 'is-warn'}`}>{con.status}</span>
                </div>
                <p>Provider: <code>{con.provider}</code> · Mode: {con.auth_mode}</p>
                {con.secret_ref && <small>Key ref: <code>{con.secret_ref}</code> ({con.secretConfigured ? 'set' : 'unset'})</small>}
                <div className="cbx-pills">
                  {con.provider === 'mcp_server' && (
                    <button
                      type="button"
                      className="btn btn-small"
                      onClick={() => void action.run(() => post(`/os/companies/${activeId}/connectors/${con.id}/probe-mcp`))}
                    >
                      Discover MCP Tools
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-small"
                    onClick={() => void action.run(() => post(`/os/companies/${activeId}/connectors/${con.id}/browser-login`))}
                  >
                    Computer-Use Sign-In
                  </button>
                </div>
              </div>
            ))}
          </div>

          {graph.operatorTasks.length > 0 && (
            <div className="cbx-card">
              <h3>Supervised Computer-Use Login &amp; Browser Queue</h3>
              {graph.operatorTasks.map((t) => (
                <div key={t.id} className="cbx-top">
                  <span>
                    <b>{t.title}</b> (<a href={t.target_url} target="_blank" rel="noreferrer">{t.target_url} ↗</a>) — {t.live_view_note}
                  </span>
                  {t.status !== 'completed' ? (
                    <button
                      type="button"
                      className="btn btn-small btn-primary"
                      onClick={() => void action.run(() => post(`/os/companies/${activeId}/operator-tasks/${t.id}/complete`))}
                    >
                      Mark Signed In
                    </button>
                  ) : (
                    <span className="cbx-tag is-ok">Signed In</span>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </main>
  );
}

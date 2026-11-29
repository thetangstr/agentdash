import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { api } from "../api/client";
import { Button } from "./ui/button";

type Delegation = { id: string; bridgeEndpointId: string; stageId: string };
type Reviewers = { delegations: Delegation[]; endpoints: Array<{ id: string; label: string }> };

// Generic dashboard entry point. The server checks the human, current stage,
// exact endpoint binding and existing bridge gates on every accepted write.
export function AssistantReviewerDelegation({ issue, currentUserId }: { issue: Issue; currentUserId: string | null }) {
  const [endpointId, setEndpointId] = useState("");
  const cache = useQueryClient();
  const path = `/companies/${issue.companyId}/issues/${issue.id}/reviewer-delegations`;
  const key = ["assistant-reviewer-delegations", issue.companyId, issue.id, currentUserId];
  const query = useQuery({ queryKey: key, queryFn: () => api.get<Reviewers>(path), enabled: Boolean(currentUserId), retry: false });
  const mutate = useMutation({ mutationFn: (id: string | null) => id ? api.post(`${path}/${id}/revoke`, {}) : api.post(path, { endpointId }), onSuccess: () => cache.invalidateQueries({ queryKey: key }) });
  const isReviewer = issue.executionState?.status === "pending" && issue.executionState.currentStageType === "review" && issue.executionState.currentParticipant?.type === "user" && issue.executionState.currentParticipant.userId === currentUserId;
  if (!currentUserId || (!isReviewer && !query.data?.delegations.length)) return null;
  return <section aria-label="Assistant reviewer" className="space-y-2 rounded-md border p-3 text-sm">
    <p className="font-medium">Assistant reviewer</p>
    <p className="text-muted-foreground">Delegate this task’s review stage to your approved assistant. It reviews the exact criteria and evidence. Human approvals remain separate.</p>
    {query.isPending ? <p>Loading assistants…</p> : query.error ? <p role="alert">{query.error.message}</p> : query.data?.delegations.length ? query.data.delegations.map(item => <div key={item.id} className="flex items-center justify-between gap-2">
      <span>{query.data.endpoints.find(endpoint => endpoint.id === item.bridgeEndpointId)?.label ?? "Previously connected assistant"}</span>
      <Button size="sm" variant="outline" disabled={mutate.isPending} onClick={() => mutate.mutate(item.id)}>Revoke review delegation</Button>
    </div>) : query.data?.endpoints.length ? <div className="flex gap-2">
      <select aria-label="Approved assistant" value={endpointId} onChange={event => setEndpointId(event.target.value)} className="rounded border bg-background p-2">
        <option value="">Choose an assistant</option>
        {query.data.endpoints.map(endpoint => <option key={endpoint.id} value={endpoint.id}>{endpoint.label}</option>)}
      </select>
      <Button size="sm" disabled={!endpointId || mutate.isPending} onClick={() => mutate.mutate(null)}>Delegate this review</Button>
    </div> : <p>No approved assistant endpoint is available. Connect one through your company’s existing enrollment process; access and approval policies still apply.</p>}
    {mutate.error && <p role="alert">{mutate.error.message}</p>}
  </section>;
}

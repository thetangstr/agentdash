import { useEffect, useState } from "react";
import { useParams, useNavigate } from "@/lib/router";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { goalsApi } from "../api/goals";
import { projectsApi } from "../api/projects";
import { assetsApi } from "../api/assets";
import { usePanel } from "../context/PanelContext";
import { useCompany } from "../context/CompanyContext";
import { useCapability, refusalMessage } from "../hooks/useCapability";
import { useDialogActions } from "../context/DialogContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useToastActions } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";
import { GoalProperties } from "../components/GoalProperties";
import { GoalTree } from "../components/GoalTree";
// AgentDash: goals-eval-hitl
import { GoalMetricTile } from "../components/GoalMetricTile";
import type { GoalMetricDefinition } from "@paperclipai/shared";
import { StatusBadge } from "../components/StatusBadge";
import { InlineEditor } from "../components/InlineEditor";
import { EntityRow } from "../components/EntityRow";
import { PageSkeleton } from "../components/PageSkeleton";
import { cn, projectUrl } from "../lib/utils";
import { goalLevelLabel } from "../lib/goal-level-label";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Plus, SlidersHorizontal, Trash2 } from "lucide-react";
import type { Goal, Project } from "@paperclipai/shared";

interface GoalPropertiesToggleButtonProps {
  panelVisible: boolean;
  onShowProperties: () => void;
}

export function GoalPropertiesToggleButton({
  panelVisible,
  onShowProperties,
}: GoalPropertiesToggleButtonProps) {
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      className={cn(
        "hidden md:inline-flex shrink-0 transition-opacity duration-200",
        panelVisible ? "opacity-0 pointer-events-none w-0 overflow-hidden" : "opacity-100",
      )}
      onClick={onShowProperties}
      title="Show properties"
    >
      <SlidersHorizontal className="h-4 w-4" />
    </Button>
  );
}

export function GoalDetail() {
  const { goalId } = useParams<{ goalId: string }>();
  const { selectedCompanyId, setSelectedCompanyId } = useCompany();
  const { openNewGoal } = useDialogActions();
  const { openPanel, closePanel, panelVisible, setPanelVisible } = usePanel();
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { pushToast } = useToastActions();
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);

  const {
    data: goal,
    isLoading,
    error
  } = useQuery({
    queryKey: queryKeys.goals.detail(goalId!),
    queryFn: () => goalsApi.get(goalId!),
    enabled: !!goalId
  });
  const resolvedCompanyId = goal?.companyId ?? selectedCompanyId;
  const { data: contribution, error: contributionError } = useQuery({ queryKey: [...queryKeys.goals.contributions(resolvedCompanyId!, goalId!), goal?.updatedAt], queryFn: () => goalsApi.contributions(goalId!), enabled: !!goalId && !!goal });

  /**
   * A goal is company direction, so only an owner, admin or operator may change
   * it. Members read it — which they must, since it is what their work is aimed
   * at — and see no controls at all.
   *
   * While this is still loading we render read-only. Guessing "editable" would
   * flash an editor and then take it away, which is the worse of the two wrong
   * answers: the API refuses regardless, so an optimistic control can only ever
   * become a 403.
   */
  const direction = useCapability(resolvedCompanyId, "direction:set");
  const canEditGoal = direction.allowed && !direction.isLoading;

  // Both of these lists feed an empty-state message, so both need their
  // failures captured. The `if (error)` guard below covers the single goal, not
  // these — so a failed list rendered "No sub-goals." or "No linked projects."
  // as though the answer were known.
  const { data: allGoals, error: allGoalsError } = useQuery({
    queryKey: queryKeys.goals.list(resolvedCompanyId!),
    queryFn: () => goalsApi.list(resolvedCompanyId!),
    enabled: !!resolvedCompanyId
  });

  const { data: allProjects, error: allProjectsError } = useQuery({
    queryKey: queryKeys.projects.list(resolvedCompanyId!),
    queryFn: () => projectsApi.list(resolvedCompanyId!),
    enabled: !!resolvedCompanyId
  });

  useEffect(() => {
    if (!goal?.companyId || goal.companyId === selectedCompanyId) return;
    setSelectedCompanyId(goal.companyId, { source: "route_sync" });
  }, [goal?.companyId, selectedCompanyId, setSelectedCompanyId]);

  const updateGoal = useMutation({
    mutationFn: (data: Record<string, unknown>) =>
      goalsApi.update(goalId!, data),
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: queryKeys.goals.detail(goalId!)
      });
      if (resolvedCompanyId) {
        queryClient.invalidateQueries({
          queryKey: queryKeys.goals.list(resolvedCompanyId)
        });
      }
    },
    /**
     * A save that fails must say so.
     *
     * There was no error handler here at all: the mutation rejected, nothing
     * rendered, and the old value stayed on screen looking saved. That is the
     * same silent-failure class as the four found elsewhere today, and the
     * permission work makes it reachable — a role can change mid-session, so an
     * editor that was legitimately open can still be refused.
     *
     * The server writes a human sentence for these ("Only an owner, admin or
     * operator can change company direction."), so surface it rather than
     * inventing "Error".
     */
    onError: (error) => {
      pushToast({
        title: "Goal not saved",
        body: refusalMessage(error, "Could not save this goal."),
        tone: "error",
      });
    },
  });

  const uploadImage = useMutation({
    mutationFn: async (file: File) => {
      if (!resolvedCompanyId) throw new Error("No company selected");
      return assetsApi.uploadImage(
        resolvedCompanyId,
        file,
        `goals/${goalId ?? "draft"}`
      );
    }
  });

  const deleteGoal = useMutation({
    mutationFn: () => goalsApi.remove(goalId!),
    onSuccess: () => {
      if (resolvedCompanyId) {
        queryClient.invalidateQueries({
          queryKey: queryKeys.goals.list(resolvedCompanyId),
        });
      }
      navigate("/goals");
    },
    onError: (error) => {
      pushToast({
        title: "Failed to delete goal",
        body: refusalMessage(error, "Could not delete goal."),
        tone: "error",
      });
      setDeleteDialogOpen(false);
    },
  });

  const childGoals = (allGoals ?? []).filter((g) => g.parentId === goalId);
  const linkedProjects = (allProjects ?? []).filter((p) => {
    if (!goalId) return false;
    if (p.goalIds.includes(goalId)) return true;
    if (p.goals.some((goalRef) => goalRef.id === goalId)) return true;
    return p.goalId === goalId;
  });

  useEffect(() => {
    setBreadcrumbs([
      { label: "Goals", href: "/goals" },
      { label: goal?.title ?? goalId ?? "Goal" }
    ]);
  }, [setBreadcrumbs, goal, goalId]);

  useEffect(() => {
    if (goal) {
      openPanel(
        <GoalProperties
          goal={goal}
          onUpdate={(data) => updateGoal.mutate(data)}
        />
      );
    }
    return () => closePanel();
  }, [goal]); // eslint-disable-line react-hooks/exhaustive-deps

  if (isLoading) return <PageSkeleton variant="detail" />;
  if (error) return <p className="text-sm text-destructive">{error.message}</p>;
  if (!goal) return null;

  return (
    <div className="space-y-6">
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <span className="text-xs uppercase text-muted-foreground">
            {goalLevelLabel(goal.level)}
          </span>
          <StatusBadge status={goal.status} />
          <div className="ml-auto flex items-center gap-1">
            {/* Offered only to those who may act on it: a delete button that
                 403s teaches people the product is unreliable. */}
            {canEditGoal ? (
              <Button
                variant="ghost"
                size="icon-xs"
                className="text-muted-foreground hover:text-destructive shrink-0"
                onClick={() => setDeleteDialogOpen(true)}
                title="Delete goal"
                data-testid="delete-goal-button"
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            ) : null}
            <GoalPropertiesToggleButton
              panelVisible={panelVisible}
              onShowProperties={() => setPanelVisible(true)}
            />
          </div>
        </div>

        <InlineEditor
          value={goal.title}
          onSave={(title) => updateGoal.mutate({ title })}
          readOnly={!canEditGoal}
          as="h2"
          className="text-xl font-bold"
        />

        <InlineEditor
          value={goal.description ?? ""}
          onSave={(description) => updateGoal.mutate({ description })}
          readOnly={!canEditGoal}
          as="p"
          className="text-sm text-muted-foreground"
          placeholder="Add a description..."
          multiline
          imageUploadHandler={async (file) => {
            const asset = await uploadImage.mutateAsync(file);
            return asset.contentPath;
          }}
        />
      </div>

      {/* AgentDash: goals-eval-hitl */}
      {resolvedCompanyId && goalId && (
        <GoalMetricTile
          companyId={resolvedCompanyId}
          goalId={goalId}
          metricDefinition={
            (goal as { metricDefinition?: GoalMetricDefinition | null }).metricDefinition ?? null
          }
        />
      )}
      {/* /AgentDash: goals-eval-hitl */}

      <section aria-label="Verified task contributions" className="rounded-md border border-border p-4 space-y-2">
        <h2 className="text-sm font-semibold">Verified task contributions</h2>
        {contributionError ? <p role="alert" className="text-sm text-destructive">Contributions could not be loaded.</p> : contribution ? <>
          <p className="text-sm">{contribution.verifiedContributions} independently verified of {contribution.linkedTasks} visible linked tasks; {contribution.legacyTasks} have unspecified legacy contribution.</p>
          <p className="text-xs text-muted-foreground">{contribution.note}</p>
        </> : <p className="text-sm text-muted-foreground">Loading contribution evidence…</p>}
        <p className="text-xs text-muted-foreground">The goal metric above records business progress separately. Task counts do not update it.</p>
      </section>

      <Tabs defaultValue="children">
        <TabsList>
          <TabsTrigger value="children">
            Sub-Goals ({childGoals.length})
          </TabsTrigger>
          <TabsTrigger value="projects">
            Projects ({linkedProjects.length})
          </TabsTrigger>
        </TabsList>

        <TabsContent value="children" className="mt-4 space-y-3">
          <div className="flex items-center justify-start">
            <Button
              size="sm"
              variant="outline"
              onClick={() => openNewGoal({ parentId: goalId })}
            >
              <Plus className="h-3.5 w-3.5 mr-1.5" />
              Sub Goal
            </Button>
          </div>
          {allGoalsError ? (
            <p className="text-sm text-destructive" role="alert">
              {allGoalsError instanceof Error ? allGoalsError.message : "Could not load goals."}{" "}
              This is not the same as having no sub-goals — reload to check again.
            </p>
          ) : childGoals.length === 0 ? (
            <p className="text-sm text-muted-foreground">No sub-goals.</p>
          ) : (
            <GoalTree goals={childGoals} goalLink={(g) => `/goals/${g.id}`} />
          )}
        </TabsContent>

        <TabsContent value="projects" className="mt-4">
          {allProjectsError ? (
            <p className="text-sm text-destructive" role="alert">
              {allProjectsError instanceof Error
                ? allProjectsError.message
                : "Could not load projects."}{" "}
              This is not the same as none being linked — reload to check again.
            </p>
          ) : linkedProjects.length === 0 ? (
            <p className="text-sm text-muted-foreground">No linked projects.</p>
          ) : (
            <div className="border border-border">
              {linkedProjects.map((project) => (
                <EntityRow
                  key={project.id}
                  title={project.name}
                  subtitle={project.description ?? undefined}
                  to={projectUrl(project)}
                  trailing={<StatusBadge status={project.status} />}
                />
              ))}
            </div>
          )}
        </TabsContent>
      </Tabs>

      <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete goal</DialogTitle>
            <DialogDescription>
              Delete goal: <strong>{goal.title}</strong>? This action cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setDeleteDialogOpen(false)}
              disabled={deleteGoal.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => deleteGoal.mutate()}
              disabled={deleteGoal.isPending}
              data-testid="confirm-delete-goal-button"
            >
              Delete Goal
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

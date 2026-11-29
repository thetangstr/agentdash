import type { Goal, GoalContributionRollup } from "@paperclipai/shared";
import { api } from "./client";

export const goalsApi = {
  contributions: (id: string) => api.get<GoalContributionRollup>(`/goals/${id}/contributions`),
  list: (companyId: string) => api.get<Goal[]>(`/companies/${companyId}/goals`),
  get: (id: string) => api.get<Goal>(`/goals/${id}`),
  create: (companyId: string, data: Record<string, unknown>) =>
    api.post<Goal>(`/companies/${companyId}/goals`, data),
  update: (id: string, data: Record<string, unknown>) => api.patch<Goal>(`/goals/${id}`, data),
  remove: (id: string) => api.delete<Goal>(`/goals/${id}`),
};

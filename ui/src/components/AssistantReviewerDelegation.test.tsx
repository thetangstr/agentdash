// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api/client";
import { AssistantReviewerDelegation } from "./AssistantReviewerDelegation";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const issue = { id: "issue", companyId: "company", executionState: { status: "pending", currentStageType: "review", currentParticipant: { type: "user", userId: "reviewer" } } } as Issue;
let root: ReturnType<typeof createRoot> | undefined;
let host: HTMLDivElement;
afterEach(async () => { if (root) await act(async () => root?.unmount()); host?.remove(); vi.restoreAllMocks(); });
async function render(data: unknown, currentUserId = "reviewer", current = issue) {
  vi.spyOn(api, "get").mockResolvedValue(data);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => { root!.render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><AssistantReviewerDelegation issue={current} currentUserId={currentUserId}/></QueryClientProvider>); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
}
describe("issue dashboard scoped assistant review",()=>{
  it("offers only server-provided approved endpoints and preserves human approval language",async()=>{
    await render({delegations:[],endpoints:[{id:"endpoint",label:"My assistant"}]});
    expect(host.textContent).toContain("Human approvals remain separate");
    expect(host.querySelector('select[aria-label="Approved assistant"]')?.textContent).toContain("My assistant");
    const post=vi.spyOn(api,"post").mockResolvedValue({});
    await act(async()=>{const select=host.querySelector("select")!;select.value="endpoint";select.dispatchEvent(new Event("change",{bubbles:true}));});
    await act(async()=>{(Array.from(host.querySelectorAll("button")).find(b=>b.textContent==="Delegate this review")!).click();});
    expect(post).toHaveBeenCalledWith("/companies/company/issues/issue/reviewer-delegations",{endpointId:"endpoint"});
  });
  it("leaves unconnected owners an explicit enrollment prerequisite",async()=>{
    await render({delegations:[],endpoints:[]});expect(host.textContent).toContain("No approved assistant endpoint is available");expect(host.querySelector("select")).toBeNull();
  });
  it("keeps revocation available after the reviewed stage finished",async()=>{
    await render({delegations:[{id:"delegation",bridgeEndpointId:"endpoint",stageId:"stage"}],endpoints:[{id:"endpoint",label:"My assistant"}]},"reviewer",{...issue,executionState:null});
    const post=vi.spyOn(api,"post").mockResolvedValue({});await act(async()=>{host.querySelector("button")!.click();});
    expect(post).toHaveBeenCalledWith("/companies/company/issues/issue/reviewer-delegations/delegation/revoke",{});
  });
  it("does not offer delegation to someone outside the active human review",async()=>{await render({delegations:[],endpoints:[]},"other");expect(host.querySelector("section")).toBeNull();});
});

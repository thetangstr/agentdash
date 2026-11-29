import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, issues } from "@paperclipai/db";
import { bridgeRoutes } from "../routes/bridge.js";
import { errorHandler } from "../middleware/error-handler.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

describe("scoped personal assistant review over the owner's entry point", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("personal-assistant-reviewer-");
    db = createDb(temp.connectionString);
  }, 120_000);
  afterAll(async () => { await temp?.cleanup(); });

  it("exposes scoped delegation on the ordinary company issue route", async () => {
    const userId = randomUUID();
    await db.insert(authUsers).values({ id: userId, name: "Review owner", email: `${userId}@test.invalid`, createdAt: new Date(), updatedAt: new Date() });
    const [company] = await db.insert(companies).values({ name: "Synthetic review company", issuePrefix: randomUUID().slice(0, 8) }).returning();
    await db.insert(companyMemberships).values({ companyId: company.id, principalType: "user", principalId: userId, membershipRole: "member", status: "active" });
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Author" }).returning();
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Review this", status: "in_review", assigneeAgentId: agent.id }).returning();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "board", userId, companyIds: [company.id], source: "session" } as typeof req.actor;
      next();
    });
    app.use("/api", bridgeRoutes(db));
    app.use(errorHandler);
    const response = await request(app).get(`/api/companies/${company.id}/issues/${issue.id}/reviewer-delegations`);
    expect(response.status).toBe(200);
    expect(response.body.delegations).toEqual([]);
  });
});

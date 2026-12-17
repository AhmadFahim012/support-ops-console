import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { audit } from "../actions/audit.js";
import type { AgentWorker } from "../agent/worker.js";
import { db } from "../db/client.js";
import { customers, TICKET_STATUSES, tickets } from "../db/schema.js";
import { publishTicketChanged } from "../events.js";
import { getTicketDetail, listCustomers, listTickets } from "../tickets/queries.js";

const CreateTicket = z.object({
  customerEmail: z.string().email(),
  message: z.string().trim().min(3).max(4000),
});

const ListQuery = z.object({
  status: z
    .string()
    .optional()
    .transform((s) => (s ? s.split(",") : undefined))
    .pipe(z.array(z.enum(TICKET_STATUSES)).optional()),
});

const IdParam = z.object({ id: z.coerce.number().int().positive() });

export async function ticketRoutes(app: FastifyInstance, opts: { worker: AgentWorker }) {
  app.get("/api/customers", async () => listCustomers());

  /** Customer-facing intake: a support request from a (verified) customer. Returns immediately; the agent runs async. */
  app.post("/api/tickets", async (req, reply) => {
    const body = CreateTicket.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "invalid_request", issues: body.error.issues });

    const [customer] = await db.select().from(customers).where(eq(customers.email, body.data.customerEmail.toLowerCase()));
    if (!customer) return reply.code(404).send({ error: "unknown_customer", message: "No customer with that email." });

    const ticket = await db.transaction(async (tx) => {
      const [t] = await tx.insert(tickets).values({ customerId: customer.id, message: body.data.message, status: "queued" }).returning();
      await audit(tx, { ticketId: t!.id, actor: `customer:${customer.id}`, event: "ticket_created" });
      return t!;
    });
    publishTicketChanged(ticket.id);
    opts.worker.notify();
    return reply.code(201).send(ticket);
  });

  app.get("/api/tickets", async (req, reply) => {
    const q = ListQuery.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: "invalid_query", issues: q.error.issues });
    return listTickets({ statuses: q.data.status });
  });

  app.get("/api/tickets/:id", async (req, reply) => {
    const p = IdParam.safeParse(req.params);
    if (!p.success) return reply.code(400).send({ error: "invalid_id" });
    const detail = await getTicketDetail(p.data.id);
    if (!detail) return reply.code(404).send({ error: "not_found" });
    return detail;
  });
}

import type express from "express";

import type { ComponentId } from "./model.js";
import type { HttpResult, IncidentInput, RateLimiter, StatusService } from "./service.js";

export interface StatusRoutesOptions {
  rateLimiter?: RateLimiter;
}

function send(res: express.Response, result: HttpResult): void {
  res.status(result.status);
  for (const [name, value] of Object.entries(result.headers)) res.setHeader(name, value);
  if (result.status === 304 || result.body === "") {
    res.end();
    return;
  }
  res.send(result.body);
}

/**
 * Registers the public status API, status page, subscription routes and admin
 * incident/maintenance routes on the indexer app.
 */
export function registerStatusRoutes(
  app: express.Express,
  service: StatusService,
  options: StatusRoutesOptions = {},
): void {
  const run = (handler: (req: express.Request, res: express.Response) => Promise<void> | void) =>
    (req: express.Request, res: express.Response): void => {
      Promise.resolve(handler(req, res)).catch(() => {
        if (!res.headersSent) res.status(500).json({ error: "internal_error" });
      });
    };

  app.get(
    "/api/status",
    run(async (req, res) => {
      send(res, await service.handleGetStatus({ headers: req.headers }, options.rateLimiter));
    }),
  );

  app.get(
    "/status",
    run(async (_req, res) => {
      send(res, await service.handleStatusPage());
    }),
  );

  app.post(
    "/api/status/subscriptions",
    run(async (req, res) => {
      const body = (req.body ?? {}) as { kind?: unknown; target?: unknown };
      send(
        res,
        await service.handleSubscribe(
          {
            kind: typeof body.kind === "string" ? body.kind : undefined,
            target: typeof body.target === "string" ? body.target : undefined,
          },
          { headers: req.headers },
          options.rateLimiter,
        ),
      );
    }),
  );

  app.get("/api/status/subscriptions/confirm", (req, res) => {
    const token = typeof req.query.token === "string" ? req.query.token : undefined;
    send(res, service.handleConfirmSubscription(token));
  });

  app.get("/api/status/subscriptions/unsubscribe", (req, res) => {
    const token = typeof req.query.token === "string" ? req.query.token : undefined;
    send(res, service.handleUnsubscribe(token));
  });

  app.post("/api/admin/status/incidents", (req, res) => {
    const body = (req.body ?? {}) as Partial<IncidentInput>;
    send(
      res,
      service.handleAdminCreateIncident(
        {
          title: typeof body.title === "string" ? body.title : "",
          impact: body.impact as IncidentInput["impact"],
          componentIds: Array.isArray(body.componentIds) ? (body.componentIds as ComponentId[]) : [],
          message: typeof body.message === "string" ? body.message : "",
          ...(typeof body.status === "string" ? { status: body.status } : {}),
        },
        req.headers,
      ),
    );
  });

  app.post("/api/admin/status/incidents/:id/updates", (req, res) => {
    const body = (req.body ?? {}) as { status?: unknown; message?: unknown };
    send(
      res,
      service.handleAdminUpdateIncident(
        String(req.params.id ?? ""),
        {
          status: typeof body.status === "string" ? body.status : "",
          message: typeof body.message === "string" ? body.message : "",
        },
        req.headers,
      ),
    );
  });

  app.post("/api/admin/status/maintenance", (req, res) => {
    const body = (req.body ?? {}) as {
      title?: unknown;
      startsAt?: unknown;
      endsAt?: unknown;
      componentIds?: unknown;
      message?: unknown;
    };
    send(
      res,
      service.handleAdminScheduleMaintenance(
        {
          title: typeof body.title === "string" ? body.title : "",
          startsAt: typeof body.startsAt === "string" ? body.startsAt : "",
          endsAt: typeof body.endsAt === "string" ? body.endsAt : "",
          componentIds: Array.isArray(body.componentIds) ? (body.componentIds as ComponentId[]) : [],
          message: typeof body.message === "string" ? body.message : "",
        },
        req.headers,
      ),
    );
  });
}

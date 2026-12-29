import express from "express";
import authRouter from "./auth/routes.js";
import cropsRouter from "./crops/routes.js";
import notificationsRouter from "./notifications/routes.js";
import marketRouter from "./market/routes.js";
import paymentsRouter from "./payments/routes.js";
import groupOrdersRouter from "./orders/routes.js";
import hubsRouter from "./orders/hubs.js";
import transportRouter from "./transport/routes.js";
import trustRouter from "./trust/routes.js";
import inputsRouter from "./inputs/routes.js";
import inputGroupOrdersRouter from "./inputs/group-orders.js";
import verificationRouter from "./verification/routes.js";
import adviceRouter from "./advice/routes.js";
import cooperativesRouter from "./cooperatives/routes.js";
import { uploadsApi, uploadsFiles } from "./uploads/routes.js";
import inquiriesRouter from "./inquiries/routes.js";
import messagesRouter from "./messages/routes.js";
import farmersRouter from "./farmers/routes.js";
import adminRouter from "./admin/routes.js";
import channelsRouter from "./channels/routes.js";
import { pool } from "./db.js";
import { cors } from "./lib/cors.js";

const app = express();

app.disable("x-powered-by");
app.use(cors);
app.use(express.json({ limit: "10kb" }));

app.use("/api/auth", authRouter);
app.use("/api/crops", cropsRouter);
app.use("/api/notifications", notificationsRouter);
app.use("/api/market", marketRouter);
app.use("/api/payments", paymentsRouter);
app.use("/api/group-orders", groupOrdersRouter);
app.use("/api/hubs", hubsRouter);
app.use("/api/transport", transportRouter);
app.use("/api/trust", trustRouter);
app.use("/api/inputs/group-orders", inputGroupOrdersRouter);
app.use("/api/inputs", inputsRouter);
app.use("/api/verify", verificationRouter);
app.use("/api/advice", adviceRouter);
app.use("/api/cooperatives", cooperativesRouter);
app.use("/api/messages", messagesRouter);
app.use("/api/inquiries", inquiriesRouter);
app.use("/api/uploads", uploadsApi);
app.use("/uploads", uploadsFiles);
app.use("/api/farmers", farmersRouter);
app.use("/api/channels", channelsRouter);
app.use("/api/admin", adminRouter);

app.get("/api/health", (request, response) => {
  response.json({ status: "ok" });
});

app.get("/api/districts", async (request, response, next) => {
  try {
    const result = await pool.query(
      "SELECT name, province FROM districts ORDER BY province, name",
    );
    response.json({ items: result.rows });
  } catch (error) {
    next(error);
  }
});

app.get("/api/health/ready", async (request, response) => {
  try {
    await pool.query("SELECT 1");
    response.json({ status: "ready", database: "connected" });
  } catch (error) {
    console.error("Database readiness check failed:", error);
    response.status(503).json({ status: "not_ready", database: "unavailable" });
  }
});


app.use((request, response) => {
  response.status(404).json({ error: "Not found" });
});

app.use((error, request, response, next) => {
  if (response.headersSent) {
    return next(error);
  }

  if (error instanceof SyntaxError && "body" in error) {
    return response.status(400).json({ error: "Invalid JSON request body" });
  }

  if (error.code === "23505") {
    const message = error.table === "users"
      ? "An account with those details already exists."
      : "A record with those details already exists.";
    return response.status(409).json({ error: message });
  }

  if (error.code === "23503") {
    return response.status(409).json({ error: "This record is linked to other records and cannot be changed that way." });
  }

  if (Number.isInteger(error.statusCode)) {
    return response.status(error.statusCode).json({ error: error.message });
  }

  console.error("Unhandled request error:", error);
  response.status(500).json({ error: "Internal server error" });
});

export default app;

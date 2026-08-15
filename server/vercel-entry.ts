import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { registerRoutes } from "./routes";
import { createServer } from "http";
import type { VercelRequest, VercelResponse } from "@vercel/node";

let cachedApp: express.Express | null = null;

// Rate limiters
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // 100 requests per window
  message: { error: "Too many requests, please try again later" },
  standardHeaders: true,
  legacyHeaders: false,
});

const aiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 30, // 30 AI requests per window (more restrictive)
  message: { error: "AI request limit reached. Please try again in a few minutes." },
  standardHeaders: true,
  legacyHeaders: false,
});

const authLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10, // 10 auth attempts per hour
  message: { error: "Too many authentication attempts. Please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
});

async function getApp(): Promise<express.Express> {
  if (cachedApp) {
    return cachedApp;
  }

  const app = express();

  // Security headers
  app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));

  // Stripe webhook needs raw body
  app.use("/api/webhook/stripe", express.raw({ type: "application/json" }));

  // Use JSON parser for all other routes
  app.use((req, res, next) => {
    if (req.path === "/api/webhook/stripe") {
      next();
    } else {
      express.json()(req, res, next);
    }
  });

  app.use(express.urlencoded({ extended: false }));

  // CORS configuration
  app.use(cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      if (process.env.NODE_ENV !== "production") return callback(null, true);

      const allowedDomains = [
        "https://www.ideafoundry.app",
        "https://plan.ideafoundry.app",
        "https://ideafoundry.app",
      ];

      if (allowedDomains.includes(origin)) return callback(null, true);
      if (origin.endsWith(".vercel.app")) return callback(null, true);
      if (process.env.VERCEL_URL && origin === `https://${process.env.VERCEL_URL}`) return callback(null, true);

      console.warn(`Blocked CORS request from: ${origin}`);
      callback(new Error("Not allowed by CORS"));
    },
    credentials: true,
  }));

  // Apply rate limiters
  app.use("/api/", generalLimiter);
  app.use("/api/conversations/:id/messages", aiLimiter);
  app.use("/api/projects/:id/research", aiLimiter);
  app.use("/api/projects/:id/prd", aiLimiter);
  app.use("/api/projects/:id/synergy", aiLimiter);
  app.use("/api/auth/", authLimiter);

  // Request logging middleware
  app.use((req, res, next) => {
    const start = Date.now();
    const path = req.path;

    res.on("finish", () => {
      const duration = Date.now() - start;
      if (path.startsWith("/api")) {
        console.log(`${req.method} ${path} ${res.statusCode} in ${duration}ms`);
      }
    });

    next();
  });

  // Create a dummy http server for registerRoutes (it expects one)
  const httpServer = createServer(app);

  // Await route registration to prevent cold-start race condition
  await registerRoutes(httpServer, app);

  // Error handling
  app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    const status = (err as { status?: number; statusCode?: number }).status || (err as { statusCode?: number }).statusCode || 500;
    const message = err instanceof Error ? err.message : "Internal Server Error";
    console.error("API Error:", err);
    if (res.headersSent) return next(err);
    res.status(status).json({ message });
  });

  cachedApp = app;
  return app;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  try {
    const app = await getApp();
    return app(req, res);
  } catch (error) {
    console.error("[Vercel Handler Error]", error);
    res.status(500).json({ error: "Server initialization failed" });
  }
}

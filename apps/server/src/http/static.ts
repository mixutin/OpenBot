/** Serves the built web app with SPA fallback; API 404s stay JSON. */
import fs from "node:fs";
import path from "node:path";
import fastifyStatic from "@fastify/static";
import type { FastifyInstance } from "fastify";
import type { ServerContext } from "../context.js";

const NO_WEB_APP = `OpenBot server is running, but the web app isn't built yet.

Build it from the repository root:

  npm run build -w @openbot/web

then restart the server. To use a build somewhere else, start with --web-dir or set OPENBOT_WEB_DIR.
`;

export async function registerStatic(app: FastifyInstance, ctx: ServerContext): Promise<void> {
  const webDir = ctx.config.webDir;
  const hasWebApp = webDir !== undefined && fs.existsSync(path.join(webDir, "index.html"));

  if (hasWebApp) {
    await app.register(fastifyStatic, {
      root: webDir,
      prefix: "/",
      wildcard: true,
      setHeaders(reply, filePath) {
        if (filePath.endsWith("index.html")) reply.header("cache-control", "no-cache");
        else if (filePath.includes(`${path.sep}assets${path.sep}`)) reply.header("cache-control", "public, max-age=31536000, immutable");
      },
    });
  } else {
    if (webDir) ctx.log.warn(`No index.html in ${webDir}; the web app won't be served.`);
    app.get("/", async (_request, reply) => reply.type("text/plain; charset=utf-8").send(NO_WEB_APP));
  }

  app.setNotFoundHandler(async (request, reply) => {
    const pathname = request.url.split("?")[0]!;
    if (pathname.startsWith("/api/") || pathname === "/api" || !["GET", "HEAD"].includes(request.method)) {
      return reply.code(404).send({ error: { code: "not_found", message: `There's no API endpoint ${request.method} ${pathname}.` } });
    }
    if (hasWebApp) return reply.header("cache-control", "no-cache").sendFile("index.html");
    return reply.code(404).type("text/plain; charset=utf-8").send(NO_WEB_APP);
  });
}

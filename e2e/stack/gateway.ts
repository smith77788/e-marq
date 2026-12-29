/** One address for auth and data, as hosted Supabase has. Routing only, no logic. */
import { createServer, request } from "node:http";
import { SUPABASE_URL } from "./config.ts";

const TARGETS = { "/auth/v1": 54329, "/rest/v1": 54328 } as const;
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "*, authorization, apikey, content-type, prefer, x-client-info",
  "access-control-allow-methods": "GET, HEAD, POST, PUT, PATCH, DELETE",
  "access-control-expose-headers": "*",
};

createServer((req, res) => {
  const url = req.url ?? "/";
  if (req.method === "OPTIONS") return void res.writeHead(204, CORS).end();
  const target = Object.entries(TARGETS).find(([prefix]) => url.startsWith(`${prefix}/`));
  if (!target) return void res.writeHead(url === "/health" ? 200 : 404, CORS).end();

  const [prefix, port] = target;
  const headers = { ...req.headers, host: `127.0.0.1:${port}` };
  // Hosted Supabase accepts the key alone; the services behind it read the token.
  if (!headers.authorization && headers.apikey) headers.authorization = `Bearer ${headers.apikey}`;
  const upstream = request(
    { host: "127.0.0.1", port, path: url.slice(prefix.length), method: req.method, headers },
    (reply) => {
      const own = Object.entries(reply.headers).filter(([k]) => !k.startsWith("access-control-"));
      res.writeHead(reply.statusCode ?? 502, { ...Object.fromEntries(own), ...CORS });
      reply.pipe(res);
    },
  );
  upstream.on("error", (e) => {
    if (!res.headersSent) res.writeHead(502, CORS);
    res.end(e.message);
  });
  req.pipe(upstream);
}).listen(Number(new URL(SUPABASE_URL).port), "127.0.0.1");

function allowedOrigins() {
  const configured = process.env.CORS_ORIGINS ?? process.env.APP_BASE_URL ?? "";
  return new Set(configured.split(",").map((origin) => origin.trim()).filter(Boolean));
}

export function cors(request, response, next) {
  const origin = request.get("origin");
  if (origin && allowedOrigins().has(origin)) {
    response.set("Access-Control-Allow-Origin", origin);
    response.set("Vary", "Origin");
    response.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
    response.set("Access-Control-Allow-Methods", "GET, POST, PATCH, PUT, DELETE, OPTIONS");
    response.set("Access-Control-Max-Age", "600");
  }

  if (request.method === "OPTIONS") {
    return response.status(204).end();
  }

  return next();
}

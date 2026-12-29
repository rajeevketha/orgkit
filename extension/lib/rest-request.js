/** REST explorer rules shared by the page and the service worker. */
export const REST_METHODS = ["GET", "POST", "PATCH", "PUT", "DELETE"];

export const REST_TEMPLATES = [
  { label: "API limits", path: "/services/data/v{version}/limits" },
  { label: "All objects", path: "/services/data/v{version}/sobjects" },
  { label: "Describe Account", path: "/services/data/v{version}/sobjects/Account/describe" },
  { label: "Recently viewed", path: "/services/data/v{version}/recent" },
  { label: "SOQL query", path: "/services/data/v{version}/query?q=SELECT+Id,Name+FROM+Account+LIMIT+5" },
  { label: "API versions", path: "/services/data" }
];

/** The session goes out with this request, so it may only ever reach this org's /services/ paths. */
export function resolveRestUrl(apiBase, path) {
  const raw = String(path || "").trim();
  if (!raw.startsWith("/services/")) throw new Error("The path must start with /services/");
  const base = new URL(apiBase);
  const url = new URL(raw, base);
  if (url.origin !== base.origin || !url.pathname.startsWith("/services/")) {
    throw new Error("The request must stay inside this org's /services/ paths.");
  }
  return url.href;
}

export function assertRestBody(method, body) {
  const text = String(body || "").trim();
  if (!text || method === "GET" || method === "DELETE") return null;
  try {
    JSON.parse(text);
  } catch (e) {
    throw new Error(`The body is not valid JSON: ${e.message}`);
  }
  return text;
}

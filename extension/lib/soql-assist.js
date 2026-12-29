/**
 * SOQL editor helpers: FROM object detection, cursor token, field/object suggestions.
 */

const IDENT = /[A-Za-z_][A-Za-z0-9_]*/;

/**
 * First object after FROM (ignores subqueries for the simple case).
 */
export function extractFromObject(soql) {
  const text = String(soql || "");
  // Prefer outermost FROM … (skip subquery FROM by taking last non-nested if needed)
  const matches = [...text.matchAll(/\bFROM\s+([A-Za-z][A-Za-z0-9_]*)/gi)];
  if (!matches.length) return null;
  // Use the first FROM that is not clearly inside a subquery: count '(' before match
  for (const m of matches) {
    const before = text.slice(0, m.index);
    const opens = (before.match(/\(/g) || []).length;
    const closes = (before.match(/\)/g) || []).length;
    if (opens === closes) return m[1];
  }
  return matches[0][1];
}

const KEYWORDS = "select|from|where|limit|order|group|having|with|offset|using|for|and|or|not|asc|desc|nulls|as";
const CLAUSE = /\b(select|from|where|group\s+by|having|order\s+by|limit|offset|with|using|for)\b/gi;
const NOT_KEYWORD = new RegExp(`^(?!(?:${KEYWORDS})$)`, "i");
const VALUE_HEAD =
  /([A-Za-z][\w.]*)\s*(=|!=|<>|<=|>=|<|>|\blike\b|\b(?:not\s+)?in\b|\bincludes\b|\bexcludes\b)\s*(\((?:[^()]*,)?)?\s*$/i;

/** Blanks out quoted text, keeping every position the same. */
function maskStrings(text) {
  return text.replace(/'(?:\\.|[^'\\])*(?:'|$)/g, (m) => "'" + "\u0001".repeat(Math.max(0, m.length - 2)) + (m.length > 1 ? "'" : ""));
}

/** Start of the quoted value the cursor is inside, or -1. */
function openQuoteAt(before) {
  let open = -1;
  for (let i = 0; i < before.length; i += 1) {
    if (open >= 0 && before[i] === "\\") i += 1;
    else if (before[i] === "'") open = open < 0 ? i : -1;
  }
  return open;
}

/** The query (or subquery) around `pos`, with any other subqueries blanked out. */
function queryScope(masked, pos) {
  const stack = [];
  const groups = [];
  for (let i = 0; i < masked.length; i += 1) {
    if (masked[i] === "(") stack.push(i);
    else if (masked[i] === ")" && stack.length) groups.push([stack.pop(), i]);
  }
  while (stack.length) groups.push([stack.pop(), masked.length]);
  const subqueries = groups.filter(([open]) => /^\(\s*select\b/i.test(masked.slice(open)));
  const around = subqueries.filter(([open, close]) => open < pos && pos <= close).sort((a, b) => b[0] - a[0]);
  const cut = ([from, to], keepOut) => {
    const chars = [...masked].map((c, i) => (i >= from && i < to ? c : " "));
    for (const [open, close] of subqueries) {
      if (keepOut(open, close)) for (let i = open; i <= close && i < chars.length; i += 1) chars[i] = " ";
    }
    return chars.join("");
  };
  const inner = around[0] ? [around[0][0] + 1, around[0][1]] : [0, masked.length];
  const text = cut(inner, (open) => open >= inner[0]);
  if (!around[0]) return { text, parent: null };
  const outer = around[1] ? [around[1][0] + 1, around[1][1]] : [0, masked.length];
  return { text, parent: cut(outer, (open) => open >= outer[0]), start: around[0][0] };
}

function readFrom(text) {
  const m = text.match(/\bfrom\s+([A-Za-z]\w*)(?:\s+(?:as\s+)?([A-Za-z]\w*))?/i);
  if (!m) return { object: null, alias: null };
  return { object: m[1], alias: m[2] && NOT_KEYWORD.test(m[2]) ? m[2] : null };
}

function lastClause(text) {
  const all = [...text.matchAll(CLAUSE)];
  const m = all[all.length - 1];
  return m ? m[1].toLowerCase().replace(/\s+/g, " ") : null;
}

/**
 * What the cursor is on, for autocomplete.
 * context: "select" | "from" | "where" | "group" | "order" | "value" | null
 * path:    relationship names typed before the token, e.g. ["Account", "Owner"]
 * object:  the FROM name of the query the cursor is in; `childOf` is set when that
 *          name is a child relationship of the outer object, as in (SELECT Id FROM Contacts)
 */
export function getTokenAtCursor(soql, cursor) {
  const text = String(soql || "");
  const pos = Math.max(0, Math.min(Number(cursor) || 0, text.length));
  const quote = openQuoteAt(text.slice(0, pos));

  let start = pos;
  let end = pos;
  if (quote >= 0) {
    start = quote;
    const rest = text.slice(pos).match(/^[^'\n]*'/)?.[0];
    if (rest && !/[=()]|\b(and|or|order|limit|group)\b/i.test(rest)) end = pos + rest.length;
    else while (end < text.length && /\w/.test(text[end])) end += 1;
  } else {
    while (start > 0 && /\w/.test(text[start - 1])) start -= 1;
    while (end < text.length && /\w/.test(text[end])) end += 1;
  }
  const token = quote >= 0 ? text.slice(quote + 1, pos) : text.slice(start, end);
  const masked = maskStrings(text.slice(0, start)) + " ".repeat(end - start) + maskStrings(text.slice(end));
  const scope = queryScope(masked, start);
  const from = readFrom(scope.text);
  const info = { token, start, end, context: null, path: [], object: from.object, childOf: null, quoted: quote >= 0 };

  let head = scope.text.slice(0, start);
  const clause = lastClause(head);
  if (scope.parent && lastClause(scope.parent.slice(0, scope.start)) === "select") {
    info.childOf = readFrom(scope.parent).object;
  }

  if (quote < 0 && /\bfrom\s+$/i.test(head)) return { ...info, context: "from" };

  const inFilter = clause === "where" || clause === "having";
  const value = inFilter ? head.match(VALUE_HEAD) : null;
  const splitPath = (raw) => {
    const parts = raw.split(".").filter(Boolean);
    const first = parts[0]?.toLowerCase();
    if (parts.length && (first === from.alias?.toLowerCase() || (first === from.object?.toLowerCase() && !info.childOf))) parts.shift();
    return parts;
  };
  if (value) {
    const isList = /in$|includes|excludes/i.test(value[2]);
    if (isList !== Boolean(value[3])) return info;
    const parts = splitPath(value[1]);
    return { ...info, context: "value", field: parts.pop() || value[1], path: parts, operator: value[2].toLowerCase() };
  }
  if (quote >= 0) return info;

  const dotted = head.match(/((?:[A-Za-z]\w*\.)+)$/);
  if (dotted) {
    head = head.slice(0, -dotted[1].length);
    info.path = splitPath(dotted[1]);
  }
  const typed = Boolean(token || dotted);
  if (clause === "select") {
    if (typed || /(?:\bselect|,|\()\s*$/i.test(head)) {
      return { ...info, context: "select", inFunction: /\(\s*$/.test(head) };
    }
  } else if (inFilter) {
    if (/(?:\bwhere|\bhaving|\band|\bor|\bnot|\()\s*$/i.test(head)) return { ...info, context: "where" };
  } else if (clause === "order by" || clause === "group by") {
    if (/(?:\bby|,|\()\s*$/i.test(head)) return { ...info, context: clause.split(" ")[0] };
  }
  return info;
}

/** A lookup to several objects (such as Owner on Case) only exposes these. */
export const POLYMORPHIC_FIELDS = ["Id", "Name", "Type", "Email", "Username", "Alias", "FirstName", "LastName", "Title", "Phone", "IsActive"].map(
  (name) => ({ name, label: "", type: name === "IsActive" ? "boolean" : "string" })
);

/** Keeps only what the editor needs from an sObject describe. */
export function assistDescribe(describe) {
  return {
    fields: (describe?.fields || []).map((f) => ({
      name: f.name,
      label: f.label,
      type: f.type,
      filterable: f.filterable !== false,
      sortable: f.sortable !== false,
      groupable: f.groupable !== false,
      relationshipName: f.relationshipName || "",
      referenceTo: f.referenceTo || [],
      values: (f.picklistValues || []).filter((v) => v.active !== false).map((v) => ({ value: v.value, label: v.label }))
    })),
    children: Object.fromEntries(
      (describe?.childRelationships || [])
        .filter((c) => c.relationshipName)
        .map((c) => [c.relationshipName.toLowerCase(), c.childSObject])
    )
  };
}

/** Fields that are allowed in this clause, followed by the lookups you can go through. */
export function fieldChoices(fields, context) {
  const allowed = { where: "filterable", order: "sortable", group: "groupable" }[context];
  const own = (fields || []).filter((f) => !allowed || f[allowed] !== false);
  const lookups = (fields || [])
    .filter((f) => f.relationshipName)
    .map((f) => ({ name: `${f.relationshipName}.`, label: `Fields of ${f.label || f.relationshipName}`, type: "lookup" }));
  return [...own, ...lookups];
}

const DATE_LITERALS = [
  "TODAY", "YESTERDAY", "TOMORROW", "THIS_WEEK", "LAST_WEEK", "NEXT_WEEK", "THIS_MONTH", "LAST_MONTH", "NEXT_MONTH",
  "THIS_QUARTER", "LAST_QUARTER", "THIS_YEAR", "LAST_YEAR", "LAST_N_DAYS:7", "LAST_N_DAYS:30", "LAST_90_DAYS",
  "NEXT_N_DAYS:7", "NEXT_N_DAYS:30", "LAST_N_MONTHS:6"
];

/** Values worth offering for a field: picklist values, true/false, or date literals. */
export function valueChoices(field, info) {
  if (!field || /like/.test(info.operator || "")) return [];
  const q = String(info.token || "").toLowerCase();
  let items = [];
  if (field.values?.length) {
    items = field.values.map((v) => ({
      name: `'${String(v.value).replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`,
      label: v.label === v.value ? "" : v.label,
      type: "",
      match: `${v.value} ${v.label || ""}`.toLowerCase()
    }));
  } else if (info.quoted) return [];
  else if (field.type === "boolean") items = ["true", "false"].map((name) => ({ name, label: "", type: "", match: name }));
  else if (field.type === "date" || field.type === "datetime") {
    items = DATE_LITERALS.map((name) => ({ name, label: "", type: "", match: name.toLowerCase() }));
  }
  // "Tech" means Technology before Biotechnology.
  const rank = (i) => (i.match.startsWith(q) ? 0 : 1);
  return items
    .filter((i) => i.match.includes(q))
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, 60);
}

/** Adds every field that is not in the outer SELECT list yet. */
export function insertAllFields(soql, fields, objectName) {
  const text = String(soql || "");
  const usable = (fields || []).filter((f) => !["address", "location", "base64"].includes(f.type)).map((f) => f.name);
  if (!text.trim()) return { text: `SELECT ${usable.join(", ")} FROM ${objectName} LIMIT 100`, added: usable.length };
  const masked = queryScope(maskStrings(text), 0).text;
  const select = masked.match(/^\s*select\b/i);
  const fromAt = masked.search(/\bfrom\b/i);
  if (!select || fromAt < 0) return null;
  const list = text.slice(select[0].length, fromAt).trim().replace(/,\s*$/, "");
  const have = new Set(masked.slice(select[0].length, fromAt).split(",").map((s) => s.trim().toLowerCase()));
  const add = usable.filter((name) => !have.has(name.toLowerCase()));
  const all = [list, ...add].filter(Boolean).join(", ");
  return { text: `${text.slice(0, select[0].length)} ${all} ${text.slice(fromAt)}`, added: add.length };
}

export function filterApiNames(items, prefix, limit = 40) {
  const q = String(prefix || "").trim().toLowerCase();
  const list = Array.isArray(items) ? items : [];
  const scored = list
    .map((item) => {
      const name = typeof item === "string" ? item : item.name;
      const label = typeof item === "string" ? "" : item.label || "";
      const type = typeof item === "string" ? "" : item.type || "";
      const nl = name.toLowerCase();
      const ll = label.toLowerCase();
      if (q && !nl.includes(q) && !ll.includes(q)) return null;
      let score = 100;
      if (q) {
        if (nl.startsWith(q)) score = 0;
        else if (nl.includes(`.${q}`) || nl.includes(q)) score = 10;
        else if (ll.startsWith(q)) score = 20;
        else score = 40;
      }
      score += Math.min(nl.length, 40) / 100;
      return { name, label, type, score };
    })
    .filter(Boolean)
    .sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
  return scored.slice(0, limit);
}

/**
 * Replace [start,end) with value. For select fields, append ", " when another
 * field can follow; do not insert a comma immediately before FROM/WHERE/etc.
 */
export function applySuggestion(text, start, end, value, { appendComma = false } = {}) {
  const raw = String(text || "");
  const s = Math.max(0, start | 0);
  const e = Math.max(s, end | 0);
  let insert = String(value || "");
  if (appendComma) {
    const after = raw.slice(e);
    if (/^\s*,/.test(after)) {
      /* comma already ahead */
    } else if (/^\s*(from|where|limit|order|group|having|with|offset)\b/i.test(after)) {
      /* last field before next clause — no trailing comma */
      if (!/^\s/.test(after)) insert = `${insert} `;
    } else {
      insert = `${insert}, `;
    }
  }
  const next = raw.slice(0, s) + insert + raw.slice(e);
  const cursor = s + insert.length;
  return { text: next, cursor };
}

export function isValidSObjectName(name) {
  return IDENT.test(String(name || "")) && /^[A-Za-z][A-Za-z0-9_]*$/.test(String(name || ""));
}

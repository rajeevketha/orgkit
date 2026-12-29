/**
 * CSV import: parse a file, match columns to fields, build sObject Collections batches.
 * Pure functions only. The service worker does the network calls.
 */

export const IMPORT_BATCH = 200;
export const IMPORT_MAX_ROWS = 10000;

/** Picks the separator from the header line, ignoring anything inside quotes. */
export function detectDelimiter(text) {
  const counts = { ",": 0, "\t": 0, ";": 0 };
  let quoted = false;
  for (const ch of String(text || "")) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && (ch === "\n" || ch === "\r")) break;
    else if (!quoted && ch in counts) counts[ch] += 1;
  }
  // Tabs only appear in a header when they are the separator (spreadsheet paste).
  if (counts["\t"]) return "\t";
  return counts[";"] > counts[","] ? ";" : ",";
}

export function parseCsv(input) {
  const text = String(input || "").replace(/^\uFEFF/, "");
  const delimiter = detectDelimiter(text);
  const lines = [];
  let row = [];
  let cell = "";
  let quoted = false;
  const endCell = () => { row.push(cell); cell = ""; };
  const endRow = () => { endCell(); lines.push(row); row = []; };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') { cell += '"'; i += 1; }
      else quoted = false;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === delimiter) endCell();
    else if (ch === "\n") endRow();
    else if (ch === "\r") { if (text[i + 1] !== "\n") endRow(); }
    else cell += ch;
  }
  if (quoted) throw new Error("A quoted value never closes. Check the file for a missing \" character.");
  if (cell !== "" || row.length) endRow();

  const filled = lines.filter((cells) => cells.some((value) => value.trim() !== ""));
  if (!filled.length) throw new Error("The file is empty.");
  const headers = filled[0].map((h) => h.trim());
  const rows = filled.slice(1);
  if (!rows.length) throw new Error("The file has a header row but no data rows.");
  if (rows.length > IMPORT_MAX_ROWS) {
    throw new Error(`This file has ${rows.length} rows. OrgKit imports up to ${IMPORT_MAX_ROWS} at a time.`);
  }
  const uneven = rows.findIndex((cells) => cells.length > headers.length);
  if (uneven >= 0) throw new Error(`Row ${uneven + 1} has more values than there are column names.`);
  return { headers, rows };
}

/** Fields this operation is allowed to write. Id is only for update. */
export function importableFields(describe, operation) {
  return (describe?.fields || []).filter((f) => {
    if (f.name === "Id") return operation === "update";
    if (operation === "insert") return f.createable;
    if (operation === "update") return f.updateable;
    return f.createable || f.updateable;
  });
}

export function externalIdFields(describe) {
  return (describe?.fields || []).filter((f) => f.name !== "Id" && (f.externalId || f.idLookup));
}

/**
 * The upsert key to preselect: an external ID field the file has a column for.
 * Never Name or another lookup field, because a wrong key creates duplicates.
 */
export function defaultUpsertKey(keys, mapping) {
  return keys.find((f) => f.externalId && mapping.includes(f.name))?.name || "";
}

const tidy = (value) => String(value || "").trim().toLowerCase();

/** One entry per column: the field API name, or "" to skip it. API names win over labels. */
export function autoMap(headers, fields) {
  const byName = new Map(fields.map((f) => [tidy(f.name), f.name]));
  const byLabel = new Map(fields.map((f) => [tidy(f.label), f.name]));
  const names = headers.map((h) => byName.get(tidy(h)) || "");
  const used = new Set(names.filter(Boolean));
  return headers.map((h, i) => {
    if (names[i]) return names.indexOf(names[i]) === i ? names[i] : "";
    const match = byLabel.get(tidy(h));
    if (!match || used.has(match)) return "";
    used.add(match);
    return match;
  });
}

function convert(field, raw) {
  const value = String(raw).trim();
  if (field.type === "boolean") {
    if (/^(true|1|yes|y)$/i.test(value)) return true;
    if (/^(false|0|no|n)$/i.test(value)) return false;
    throw new Error(`${field.name} must be true or false, not "${value}"`);
  }
  if (["int", "long", "double", "currency", "percent"].includes(field.type)) {
    if (!/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(value)) {
      throw new Error(`${field.name} must be a plain number, not "${value}"`);
    }
    return Number(value);
  }
  if (field.type === "date" && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`${field.name} must look like 2027-01-31, not "${value}"`);
  }
  return field.type === "string" || field.type === "textarea" ? String(raw) : value;
}

/**
 * Turns rows into records. Rows that cannot be sent come back in `problems`, with the reason.
 * Blank cells are left out unless clearBlanks is on, so an import never wipes a field by accident.
 */
export function buildImport({ rows, mapping, fields, sobject, operation, externalId = "", clearBlanks = false }) {
  const byName = new Map(fields.map((f) => [f.name, f]));
  const chosen = mapping.filter(Boolean);
  if (!chosen.length) throw new Error("Match at least one column to a field.");
  const twice = chosen.find((name, i) => chosen.indexOf(name) !== i);
  if (twice) throw new Error(`Two columns are matched to ${twice}. Skip one of them.`);
  const key = operation === "update" ? "Id" : operation === "upsert" ? externalId : "";
  if (operation === "upsert" && !externalId) throw new Error("Pick the external ID field for the upsert.");
  if (key && !chosen.includes(key)) throw new Error(`Match a column to ${key}. ${operation === "update" ? "Update" : "Upsert"} uses it to find each record.`);
  if (operation === "update" && chosen.length < 2) throw new Error("Match at least one field to update besides Id.");

  const records = [];
  const problems = [];
  rows.forEach((cells, index) => {
    const record = { attributes: { type: sobject } };
    try {
      mapping.forEach((name, col) => {
        if (!name) return;
        const raw = cells[col] ?? "";
        if (raw.trim() === "") {
          if (name === key) throw new Error(`${key} is blank`);
          if (clearBlanks && operation !== "insert" && byName.get(name)?.type !== "boolean") record[name] = null;
          return;
        }
        if (name === "Id") {
          if (!/^([a-zA-Z0-9]{15}|[a-zA-Z0-9]{18})$/.test(raw.trim())) throw new Error(`"${raw.trim()}" is not a Salesforce Id`);
          record.Id = raw.trim();
        } else record[name] = convert(byName.get(name) || { name, type: "string" }, raw);
      });
      if (Object.keys(record).filter((k) => k !== "attributes" && k !== key).length === 0 && !(operation === "upsert")) {
        throw new Error("Every matched cell is blank");
      }
      records.push({ row: index, record });
    } catch (e) {
      problems.push({ row: index, error: e.message });
    }
  });
  return { records, problems };
}

export function toBatches(items, size = IMPORT_BATCH) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function describeSaveErrors(errors) {
  return (errors || []).map((e) => [e.statusCode, e.message].filter(Boolean).join(": ")).join("; ") || "Unknown error";
}

/** Original columns plus Result, Record Id and Error, in the original row order. */
export function resultsTable(headers, rows, results) {
  return {
    columns: [...headers, "OrgKit Result", "OrgKit Record Id", "OrgKit Error"],
    rows: rows.map((cells, i) => {
      const r = results[i] || { status: "Not sent" };
      return [...headers.map((_, c) => cells[c] ?? ""), r.status, r.id || "", r.error || ""];
    })
  };
}

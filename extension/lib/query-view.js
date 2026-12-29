/** Search and sort over the rows a query has already loaded. */

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Every word must appear somewhere in the row; "quoted words" stay together. */
export function searchTerms(text) {
  return [...String(text || "").toLowerCase().matchAll(/"([^"]+)"|[^\s"]+/g)].map((m) => m[1] || m[0]);
}

/** Row numbers to show, in order. `column` limits the search to one column name. */
export function viewRows(table, { search = "", column = "", sortBy = "", descending = false } = {}) {
  const terms = searchTerms(search);
  const only = column ? table.columns.indexOf(column) : -1;
  let rows = table.rows.map((_, i) => i);
  if (terms.length) {
    rows = rows.filter((i) => {
      const hay = (only >= 0 ? table.rows[i][only] : table.rows[i].join("\n")).toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
  }
  const by = sortBy ? table.columns.indexOf(sortBy) : -1;
  if (by >= 0) {
    rows.sort((a, b) => {
      const x = table.rows[a][by];
      const y = table.rows[b][by];
      if (x === "" || y === "") return x === y ? a - b : x === "" ? 1 : -1;
      const nx = Number(x);
      const ny = Number(y);
      const order = Number.isNaN(nx) || Number.isNaN(ny) ? collator.compare(x, y) : nx - ny;
      return (descending ? -order : order) || a - b;
    });
  }
  return rows;
}

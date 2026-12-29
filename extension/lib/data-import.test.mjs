import test from "node:test";
import assert from "node:assert/strict";
import { parseCsv, importableFields, externalIdFields, autoMap, buildImport, toBatches, resultsTable } from "./data-import.js";
import { resolveRestUrl, assertRestBody } from "./rest-request.js";
import { apiVersionsFromOrg, migrateApiVersion, builtInApiVersions } from "./salesforce.js";

const field = (name, extra = {}) => ({ name, label: name, type: "string", createable: true, updateable: true, ...extra });
const describe = {
  fields: [
    field("Id", { type: "id", createable: false, updateable: false, idLookup: true }),
    field("Name", { label: "Account Name" }),
    field("Ext__c", { externalId: true }),
    field("Active__c", { type: "boolean" }),
    field("Amount__c", { type: "currency" }),
    field("Close__c", { type: "date" }),
    field("CreatedDate", { type: "datetime", createable: false, updateable: false })
  ]
};
const plan = (csv, operation, extra = {}) => {
  const { headers, rows } = parseCsv(csv);
  const fields = importableFields(describe, operation);
  return buildImport({ rows, mapping: autoMap(headers, fields), fields, sobject: "Account", operation, ...extra });
};

test("parses quotes, escaped quotes, line breaks in cells, BOM and CRLF", () => {
  const got = parseCsv('\uFEFFName,Note\r\n"Smith, ""Jo""","two\nlines"\r\n\r\nB,\r\n');
  assert.deepEqual(got, { headers: ["Name", "Note"], rows: [['Smith, "Jo"', "two\nlines"], ["B", ""]] });
});

test("reads rows pasted from a spreadsheet and semicolon files", () => {
  assert.deepEqual(parseCsv("A\tB, C\n1\t2").headers, ["A", "B, C"]);
  assert.deepEqual(parseCsv("A;B\n1;2").rows, [["1", "2"]]);
});

test("rejects files it would misread", () => {
  assert.throws(() => parseCsv(""), /empty/);
  assert.throws(() => parseCsv("Name\n"), /no data rows/);
  assert.throws(() => parseCsv('Name\n"open'), /never closes/);
  assert.throws(() => parseCsv("A,B\n1,2,3"), /Row 1 has more values/);
});

test("offers only fields the operation can write", () => {
  const names = (op) => importableFields(describe, op).map((f) => f.name);
  assert.equal(names("insert").includes("Id"), false);
  assert.equal(names("update")[0], "Id");
  assert.equal(names("upsert").includes("CreatedDate"), false);
  assert.deepEqual(externalIdFields(describe).map((f) => f.name), ["Ext__c"]);
});

test("matches API names before labels and never uses a field twice", () => {
  const fields = importableFields(describe, "insert");
  assert.deepEqual(autoMap(["account name", "NAME", "Other", "name"], fields), ["", "Name", "", ""]);
  assert.deepEqual(autoMap(["Account Name"], fields), ["Name"]);
});

test("converts types and reports bad rows instead of sending them", () => {
  const { records, problems } = plan("Name,Active__c,Amount__c,Close__c\nA,yes,12.5,2027-01-31\nB,maybe,1,\nC,,\"1,000\",\nD,,,1/31/2027", "insert");
  assert.deepEqual(records, [
    { row: 0, record: { attributes: { type: "Account" }, Name: "A", Active__c: true, Amount__c: 12.5, Close__c: "2027-01-31" } }
  ]);
  assert.deepEqual(problems.map((p) => p.row), [1, 2, 3]);
});

test("blank cells are ignored unless asked to clear", () => {
  const csv = "Id,Name,Active__c,Ext__c\n001000000000001AAA,,,x";
  assert.deepEqual(plan(csv, "update").records[0].record, { attributes: { type: "Account" }, Id: "001000000000001AAA", Ext__c: "x" });
  assert.equal(plan(csv, "update", { clearBlanks: true }).records[0].record.Name, null);
  assert.equal("Active__c" in plan(csv, "update", { clearBlanks: true }).records[0].record, false);
});

test("update and upsert need their key", () => {
  assert.throws(() => plan("Name\nA", "update"), /Match a column to Id/);
  assert.throws(() => plan("Id\n001000000000001", "update"), /at least one field/);
  assert.throws(() => plan("Name\nA", "upsert", { externalId: "Ext__c" }), /Match a column to Ext__c/);
  assert.match(plan("Id,Name\nnope,A", "update").problems[0].error, /not a Salesforce Id/);
  assert.match(plan("Ext__c,Name\n,A", "upsert", { externalId: "Ext__c" }).problems[0].error, /blank/);
});

test("batches of 200 and results in file order", () => {
  assert.deepEqual(toBatches(Array.from({ length: 401 })).map((b) => b.length), [200, 200, 1]);
  const table = resultsTable(["A"], [["1"], ["2"]], [{ status: "Created", id: "001" }]);
  assert.deepEqual(table.rows, [["1", "Created", "001", ""], ["2", "Not sent", "", ""]]);
});

test("REST explorer can't send the session anywhere else", () => {
  const base = "https://acme.my.salesforce.com";
  assert.equal(resolveRestUrl(base, "/services/data/v67.0/limits"), `${base}/services/data/v67.0/limits`);
  for (const bad of ["https://evil.example/services/", "//evil.example/services/", "/services/../secur/x", "/services/\\..\\..\\x", "services/data", ""]) {
    assert.throws(() => resolveRestUrl(base, bad), undefined, bad);
  }
  assert.throws(() => assertRestBody("POST", "{bad"), /not valid JSON/);
  assert.equal(assertRestBody("GET", "{bad"), null);
});

test("API versions come from the org, and the old saved default moves up once", () => {
  assert.deepEqual(apiVersionsFromOrg([{ version: "31.0" }, { version: "66.0" }, { version: "68.0" }]), ["68.0", "66.0"]);
  assert.deepEqual(apiVersionsFromOrg(null), builtInApiVersions());
  assert.equal(migrateApiVersion("59.0", "1.12.1"), "67.0");
  assert.equal(migrateApiVersion("59.0", "1.13.0"), "59.0");
  assert.equal(migrateApiVersion("61.0", "1.12.1"), "61.0");
});

test("public Salesforce sites are not orgs", async () => {
  const { isSalesforceUrl, ORG_HOST_RE } = await import("./salesforce.js");
  for (const h of ["trailhead.salesforce.com", "help.salesforce.com", "login.salesforce.com", "test.salesforce.com", "www.salesforce.com", "developer.salesforce.com", "appexchange.salesforce.com"]) {
    assert.equal(isSalesforceUrl(`https://${h}/`), false, h);
  }
  for (const h of ["acme.my.salesforce.com", "acme--uat.sandbox.my.salesforce.com", "acme.lightning.force.com", "x-dev-ed.develop.lightning.force.com", "acme.my.salesforce-setup.com", "acme--c.vf.force.com", "cs72.salesforce.com", "na139.salesforce.com", "cs72.lightning.force.com"]) {
    assert.equal(isSalesforceUrl(`https://${h}/`), true, h);
  }
  const { readFileSync } = await import("node:fs");
  assert.ok(readFileSync(new URL("../content/content.js", import.meta.url), "utf8").includes(String(ORG_HOST_RE)));
});

import test from "node:test";
import assert from "node:assert/strict";
import { getTokenAtCursor, assistDescribe, fieldChoices, valueChoices, insertAllFields, applySuggestion } from "./soql-assist.js";
import { viewRows, searchTerms } from "./query-view.js";

/** `|` marks the cursor. */
const at = (s) => getTokenAtCursor(s.replace("|", ""), s.indexOf("|"));

test("WHERE offers fields after where, and, or, not and an open bracket", () => {
  for (const q of ["WHERE |", "WHERE Na|", "WHERE Name = 'x' AND |", "WHERE Name = 'x' or In|", "WHERE NOT |", "WHERE (Name = 'a' OR |", "WHERE ("+"|"]) {
    const i = at(`SELECT Id FROM Account ${q}`);
    assert.equal(i.context, "where", q);
    assert.equal(i.object, "Account");
  }
  assert.equal(at("SELECT Id FROM Account WHERE Name |").context, null);
  assert.equal(at("SELECT Id FROM Account WHERE Name = 'x' |").context, null);
  assert.equal(at("SELECT Id FROM Account WHERE Name = 'x' an|").context, null);
});

test("SELECT, FROM, ORDER BY and GROUP BY", () => {
  assert.equal(at("SELECT | FROM Account").context, "select");
  assert.equal(at("SELECT Id, Na| FROM Account").context, "select");
  assert.equal(at("SELECT COUNT(|) FROM Account").inFunction, true);
  assert.equal(at("SELECT Id FROM Acc|").context, "from");
  assert.equal(at("SELECT Id FROM Account ORDER BY Na|").context, "order");
  assert.equal(at("SELECT Id FROM Account ORDER BY Name, |").context, "order");
  assert.equal(at("SELECT Id FROM Account GROUP BY |").context, "group");
  assert.equal(at("SELECT Id FROM Account LIMIT 1|").context, null);
});

test("goes through lookups, and ignores the alias or object name", () => {
  assert.deepEqual(at("SELECT Id FROM Contact WHERE Account.Owner.Na|").path, ["Account", "Owner"]);
  assert.deepEqual(at("SELECT Id FROM Contact c WHERE c.Account.|").path, ["Account"]);
  assert.deepEqual(at("SELECT Account.| FROM Contact").path, ["Account"]);
  assert.deepEqual(at("SELECT Id FROM Contact WHERE Contact.Na|").path, []);
});

test("subqueries use their own object", () => {
  const child = at("SELECT Id, (SELECT Id FROM Contacts WHERE Em|) FROM Account WHERE Name = 'x'");
  assert.deepEqual([child.context, child.object, child.childOf], ["where", "Contacts", "Account"]);
  const semi = at("SELECT Id FROM Account WHERE Id IN (SELECT Acc| FROM Contact)");
  assert.deepEqual([semi.context, semi.object, semi.childOf], ["select", "Contact", null]);
  const outer = at("SELECT Id, (SELECT Id FROM Contacts) FROM Account WHERE |");
  assert.deepEqual([outer.context, outer.object], ["where", "Account"]);
});

test("values know their field, quoted or not, and in lists", () => {
  let v = at("SELECT Id FROM Account WHERE Industry = '|");
  assert.deepEqual([v.context, v.field, v.quoted], ["value", "Industry", true]);
  v = at("SELECT Id FROM Account WHERE Industry NOT IN ('Banking', |)");
  assert.deepEqual([v.context, v.field], ["value", "Industry"]);
  v = at("SELECT Id FROM Contact WHERE Account.Industry = |");
  assert.deepEqual([v.path, v.field], [["Account"], "Industry"]);
  assert.equal(at("SELECT Id FROM Account WHERE Name = 'a FROM b WHERE |'").context, "value");
  const q = "SELECT Id FROM Account WHERE Industry = 'Ba' AND Type = 'x'";
  v = getTokenAtCursor(q, q.indexOf("Ba") + 2);
  assert.equal(applySuggestion(q, v.start, v.end, "'Banking'").text, q.replace("'Ba'", "'Banking'"));
  const open = "SELECT Id FROM Account WHERE Industry = 'Ba AND Type = 'x'";
  v = getTokenAtCursor(open, open.indexOf("Ba") + 2);
  assert.equal(applySuggestion(open, v.start, v.end, "'Banking'").text, open.replace("'Ba", "'Banking'"));
});

const d = assistDescribe({
  fields: [
    { name: "Id", type: "id" },
    { name: "Notes__c", type: "textarea", filterable: false, sortable: false, groupable: false },
    { name: "OwnerId", label: "Owner ID", type: "reference", relationshipName: "Owner", referenceTo: ["User"] },
    { name: "Stage__c", type: "picklist", picklistValues: [{ value: "Won't do", label: "Won't do", active: true }, { value: "Old", active: false }] },
    { name: "BillingAddress", type: "address" }
  ],
  childRelationships: [{ relationshipName: "Contacts", childSObject: "Contact" }, { relationshipName: null, childSObject: "X" }]
});

test("offers only what the clause allows", () => {
  const names = (c) => fieldChoices(d.fields, c).map((f) => f.name);
  assert.ok(names("select").includes("Notes__c"));
  assert.ok(!names("where").includes("Notes__c"));
  assert.ok(names("where").includes("Owner."));
  assert.equal(d.children.contacts, "Contact");
});

test("value choices are escaped, active only, and typed", () => {
  const stage = d.fields.find((f) => f.name === "Stage__c");
  assert.deepEqual(valueChoices(stage, { token: "" }).map((v) => v.name), ["'Won\\'t do'"]);
  assert.deepEqual(valueChoices({ type: "boolean" }, { token: "t" }).map((v) => v.name), ["true"]);
  assert.ok(valueChoices({ type: "date" }, { token: "last" }).some((v) => v.name === "LAST_N_DAYS:30"));
  assert.deepEqual(valueChoices({ type: "string" }, { token: "" }), []);
});

test("all fields keeps what was there and skips compound fields", () => {
  assert.equal(
    insertAllFields("SELECT Id, (SELECT Id FROM Contacts) FROM Account WHERE Name = 'x'", d.fields, "Account").text,
    "SELECT Id, (SELECT Id FROM Contacts), Notes__c, OwnerId, Stage__c FROM Account WHERE Name = 'x'"
  );
  assert.match(insertAllFields("", d.fields, "Account").text, /^SELECT Id, .* FROM Account LIMIT 100$/);
  assert.equal(insertAllFields("SELECT Id", d.fields, "Account"), null);
});

const t = { columns: ["Name", "Amount"], rows: [["Beta Corp", "10"], ["alpha", "9"], ["Gamma", ""], ["Beta Ltd", "100"]] };
test("search needs every word and can use one column", () => {
  assert.deepEqual(searchTerms('beta "acme corp"'), ["beta", "acme corp"]);
  assert.deepEqual(viewRows(t, { search: "BETA 10" }), [0, 3]);
  assert.deepEqual(viewRows(t, { search: "beta ltd" }), [3]);
  assert.deepEqual(viewRows(t, { search: "10", column: "Name" }), []);
});
test("sort is numeric for numbers and keeps blanks last", () => {
  assert.deepEqual(viewRows(t, { sortBy: "Amount" }), [1, 0, 3, 2]);
  assert.deepEqual(viewRows(t, { sortBy: "Amount", descending: true }), [3, 0, 1, 2]);
  assert.deepEqual(viewRows(t, { sortBy: "Name" }), [1, 0, 3, 2]);
});

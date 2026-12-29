import test from "node:test";
import assert from "node:assert/strict";
import { generateSoql } from "./nl-soql.js";
import { buildFormula } from "./formula-builder.js";
import { analyzeFlow } from "./flow-analyzer.js";
import { buildFlowVersionsQuery } from "./flow-version-compare.js";
import { defaultUpsertKey } from "./data-import.js";
import { apiVersionsFromOrg } from "./salesforce.js";
import { valueChoices } from "./soql-assist.js";

const soql = (t) => generateSoql(t, { preferAi: false });

test("plain English keeps every condition or says what it left out", async () => {
  const none = await soql("Accounts with no contacts");
  assert.match(none.soql, /WHERE Id NOT IN \(SELECT AccountId FROM Contact WHERE AccountId != null\)/);
  assert.equal(none.ignored, "");
  const cases = await soql("Open Cases for high priority");
  assert.match(cases.soql, /WHERE Priority = 'High' AND IsClosed = false/);
  assert.equal(cases.ignored, "");
  assert.equal((await soql("Contacts without email")).ignored, "");
  assert.equal((await soql("accounts created last 30 days")).ignored, "");
  assert.equal((await soql("top 10 opportunities")).ignored, "");
  assert.match((await soql("accounts in California with revenue over 1000000")).ignored, /california.*revenue.*over/);
  const odd = await soql("Contacts with no opportunities");
  assert.match(odd.soql, /FROM Contact /);
  assert.match(odd.ignored, /no opportunities/);
  assert.match((await soql("Accounts with no opportunities")).soql, /FROM Account WHERE Id NOT IN \(SELECT AccountId FROM Opportunity/);
  const org = [{ name: "Account", label: "Account", labelPlural: "Accounts" }, { name: "Contact", label: "Contact", labelPlural: "Contacts" }, { name: "Opportunity", label: "Opportunity", labelPlural: "Opportunities" }];
  assert.match((await generateSoql("Opportunities without contacts", { preferAi: false, sobjects: org })).soql, /FROM Opportunity/);
  assert.match((await soql("accounts where industry is Banking created today")).soql, /Industry = 'Banking'/);
});

test("the formula helper uses the status that was asked for", async () => {
  const f = async (t) => (await buildFormula(t, { preferAi: false })).formula;
  assert.equal(await f("Case is high priority and status is open"), 'AND(ISPICKVAL(Priority, "High"), NOT(IsClosed))');
  assert.equal(await f("status is on hold"), 'ISPICKVAL(Status, "On Hold")');
  assert.doesNotMatch(await f("true when priority is high"), /Escalated/);
});

test("flow scan counts active flows from either API", () => {
  assert.equal(analyzeFlow([{ ApiName: "A", IsActive: true }, { ApiName: "B", IsActive: false }]).stats.active, 1);
  assert.equal(analyzeFlow([{ ApiName: "A", Status: "Inactive" }]).stats.active, 0);
});

test("small fixes", () => {
  assert.doesNotMatch(buildFlowVersionsQuery("My_Flow"), /NamespacePrefix/);
  const keys = [{ name: "Name", idLookup: true }, { name: "Ext__c", externalId: true }];
  assert.equal(defaultUpsertKey(keys, ["Name", "Ext__c"]), "Ext__c");
  assert.equal(defaultUpsertKey(keys, ["Name"]), "");
  assert.deepEqual(apiVersionsFromOrg([{ version: "68.0" }, { version: "68.0" }]), ["68.0"]);
  const values = ["Biotechnology", "Technology"].map((v) => ({ value: v, label: v }));
  assert.equal(valueChoices({ values }, { token: "Tech" })[0].name, "'Technology'");
});

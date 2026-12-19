// The v1 fixtures must have the same fields the API really returns.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ownerApp, readyLocal, runReq, withoutAutoLocal } from "./helpers.ts";

const fixture = (n: string) => JSON.parse(readFileSync(new URL(`../../contracts/v1/fixtures/${n}.json`, import.meta.url), "utf8"));
const keys = (o: object) => Object.keys(o).sort();

test("responses match contracts/v1 fixtures", async () => {
  const o = await ownerApp();
  const created = (await o.as("POST", "/devices", { name: "d" })).body;
  await withoutAutoLocal(o);
  assert.deepEqual(keys(created), keys(fixture("device-created")));
  assert.deepEqual(keys(created.device), keys(fixture("device-created").device));
  const who = (await o.call("GET", "/me", { key: created.key })).body;
  assert.deepEqual(keys(who), keys(fixture("whoami")));
  const { saved, ...acc } = await readyLocal(o);
  assert.equal(saved, true, "runner-check answers an Account plus saved");
  assert.deepEqual(keys(acc), keys(fixture("account")));
  const t = (await o.call("POST", "/tasks", { key: created.key, body: fixture("task-request") })).body;
  assert.deepEqual(keys(t), keys(fixture("task-created")));
  assert.deepEqual(keys(t.task), keys(fixture("task-created").task));
  const done = await o.call("POST", `/tasks/${t.task.id}/result`, { key: created.key, body: fixture("task-result") });
  assert.equal(done.body.state, "succeeded");
  const err = (await o.call("POST", "/tasks", { key: created.key, body: runReq({ repo: "github.com/acme2/x" }) })).body;
  assert.deepEqual(keys(err), keys(fixture("error")));
  assert.equal(err.code, fixture("error").code);
});

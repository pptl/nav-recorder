import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeNext, executeStart, type LoginUiAction, type NextInstruction } from "../src/execute/session.js";
import { validateConfig, withDefaults } from "../src/config.js";
import { saveRecipe } from "../src/store/recipes.js";
import { currentActorSet } from "../src/store/actors.js";
import { validateAnswer } from "../src/onboarding/catalogue.js";
import { answersFromTemplate, computeWarnings, setAnswer, startOnboarding, toActors } from "../src/onboarding/state.js";
import { exportTemplate } from "../src/onboarding/exportTemplate.js";
import { writeJsonAtomic } from "../src/util/fs.js";
import type { ActorsFile, NavConfig } from "../src/types.js";

const ACTORS: ActorsFile = {
  actors: { employee: { username: "shared", password: "p0" } },
  environments: {
    alpha: { employee: { username: "a-emp", password: "pa" }, manager: { username: "a-mgr", password: "pm" } },
    beta: { employee: { username: "b-emp", password: "pb" } },
  },
};

function setup(env: string): { projectDir: string; dataDir: string; cfg: NavConfig; switchTo: (e: string) => void } {
  const projectDir = mkdtempSync(join(tmpdir(), "navrec-env-"));
  const dataDir = join(projectDir, ".nav-recorder");
  mkdirSync(dataDir, { recursive: true });
  const switchTo = (e: string): void => writeJsonAtomic(join(projectDir, "settings.json"), { dev: { target: e } });
  switchTo(env);
  writeJsonAtomic(join(dataDir, "actors.json"), ACTORS);
  const cfg = withDefaults({ name: "demo", environment: { derive: "json", file: "settings.json", path: "dev.target" } });
  for (const role of ["employee", "manager"]) {
    saveRecipe(dataDir, {
      name: `as-${role}`, createdAt: "2026-01-01T00:00:00Z", targetUrl: "/x", finalNavigation: "/x",
      steps: [{ id: "open", actor: role, kind: "ui", action: { type: "navigate", url: "/x" } }],
    });
  }
  return { projectDir, dataDir, cfg, switchTo };
}

function username(dataDir: string, cfg: NavConfig, sessionId: string): string {
  const next = executeNext(dataDir, cfg, sessionId) as NextInstruction;
  return (next.ensureContext!.login as LoginUiAction).credentials.username;
}

test("the same recipe logs in with the account of whichever environment the project is on", () => {
  const { dataDir, cfg, switchTo } = setup("alpha");
  const a = executeStart(dataDir, cfg, "as-employee", false);
  assert.equal(a.environment, "alpha");
  assert.equal(username(dataDir, cfg, a.sessionId), "a-emp");
  switchTo("beta");
  const b = executeStart(dataDir, cfg, "as-employee", false);
  assert.equal(b.environment, "beta");
  assert.equal(username(dataDir, cfg, b.sessionId), "b-emp");
  assert.equal(username(dataDir, cfg, a.sessionId), "a-emp", "a run keeps the environment it started on");
});

test("a missing account stops the run instead of borrowing one from elsewhere", () => {
  const { dataDir, cfg, switchTo } = setup("beta");
  assert.throws(() => executeStart(dataDir, cfg, "as-manager", false), (e: { code: string; message: string }) => e.code === "E_NO_ACTOR" && e.message.includes('"beta"'));
  switchTo("gamma");
  assert.throws(() => executeStart(dataDir, cfg, "as-employee", false), (e: { code: string; message: string }) => e.code === "E_NO_ACTOR" && e.message.includes('"gamma"'), "not even the shared section is a fallback");
  switchTo("");
  assert.throws(() => executeStart(dataDir, cfg, "as-employee", false), (e: { code: string }) => e.code === "E_NO_ENVIRONMENT");
});

test("a project without config.environment keeps using the shared section", () => {
  const { dataDir, cfg } = setup("alpha");
  const { environment: _drop, ...single } = cfg;
  const s = executeStart(dataDir, single, "as-employee", false);
  assert.equal(s.environment, undefined);
  assert.equal(username(dataDir, single, s.sessionId), "shared");
  assert.equal(currentActorSet(dataDir, cfg, "beta").actors.employee.username, "b-emp", "explicit override");
});

test("a placeholder password is reported before the login is attempted", () => {
  const { dataDir, cfg } = setup("alpha");
  writeJsonAtomic(join(dataDir, "actors.json"), { actors: {}, environments: { alpha: { employee: { username: "a-emp", password: "CHANGE_ME" } } } });
  assert.ok(executeStart(dataDir, cfg, "as-employee", false).warnings.some((w) => w.includes("placeholder")));
});

test("config.environment is validated", () => {
  const bad = (environment: unknown): number => validateConfig(withDefaults({ environment } as Partial<NavConfig>)).length;
  assert.equal(bad({ derive: "none" }), 0);
  assert.equal(bad({ derive: "json", file: "package.json", path: "a.b" }), 0);
  assert.ok(bad({ derive: "json", file: "package.json" }) > 0);
  assert.ok(bad({ derive: "json", file: "C:/x/package.json", path: "a" }) > 0);
  assert.ok(bad("alpha") > 0);
});

test("onboarding: accounts per environment, existing passwords kept per environment", () => {
  const { projectDir } = setup("alpha");
  const state = startOnboarding(projectDir);
  assert.throws(() => setAnswer(state, "environment", { derive: "json", file: "settings.json", path: "dev.nope" }, "code"), /no string at dev\.nope/);
  setAnswer(state, "environment", { derive: "json", file: "settings.json", path: "dev.target" }, "verified");

  setAnswer(state, "actors", [{ role: "employee", username: "x" }], "user");
  assert.ok(computeWarnings(state).some((w) => w.includes("does not say which one")));
  setAnswer(state, "actors", [{ role: "employee", username: "b-emp", environment: "beta" }], "user");
  assert.ok(computeWarnings(state).some((w) => w.includes('currently on "alpha"')));

  const both = [{ role: "employee", username: "a-emp", environment: "alpha" }, { role: "employee", username: "b-new", environment: "beta" }];
  assert.deepEqual(validateAnswer("actors", both), [], "one role may exist once per environment");
  assert.ok(validateAnswer("actors", [both[0], both[0]]).length > 0);
  setAnswer(state, "actors", both, "user");
  assert.ok(!computeWarnings(state).some((w) => /environment/.test(w)));

  const out = toActors(state, ACTORS);
  assert.equal(out.environments!.alpha.employee.password, "pa");
  assert.equal(out.environments!.beta.employee.password, "CHANGE_ME", "another username is another account");
  assert.equal(out.environments!.alpha.manager.username, "a-mgr", "accounts not mentioned survive");
  assert.equal(ACTORS.environments!.beta.employee.username, "b-emp", "the input is not mutated");
});

test("an exported template carries no password of any environment", () => {
  const { projectDir, dataDir, cfg } = setup("alpha");
  const res = exportTemplate(dataDir, cfg, ACTORS, `envtest-${process.pid}`);
  try {
    const exported = JSON.parse(readFileSync(join(res.templateDir, "actors.example.json"), "utf8")) as ActorsFile;
    const all = [exported.actors, ...Object.values(exported.environments!)].flatMap((s) => Object.values(s));
    assert.equal(all.length, 4);
    assert.ok(all.every((a) => a.password === "CHANGE_ME"));
    const state = startOnboarding(projectDir);
    answersFromTemplate(state, res.templateDir);
    assert.equal(toActors(state).environments!.beta.employee.username, "b-emp");
  } finally {
    rmSync(res.templateDir, { recursive: true, force: true });
  }
});

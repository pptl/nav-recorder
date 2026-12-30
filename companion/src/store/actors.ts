// Which test accounts apply right now.
//
// Accounts belong to a backend, not to a project: the same frontend pointed at another test server
// has other admins and other people in each role. `config.environment` says where the project records
// which backend it is on; actors.json then holds one set of accounts per environment.
//
// There is deliberately no fallback from an environment to the shared `actors` section: logging in
// with another server's account fails late (or worse, succeeds as somebody else), so a missing
// account has to stop the run and name the environment it is missing from.

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Actor, ActorsFile, EnvironmentConfig, NavConfig } from "../types.js";
import { CliError } from "../errors.js";
import { resolveJsonString } from "../derive.js";
import { p, projectDirOf } from "../paths.js";
import { readJson } from "../util/fs.js";

export const PASSWORD_PLACEHOLDER = "CHANGE_ME";

export interface ActorSet {
  /** the environment these accounts belong to; undefined = the project has a single environment */
  environment?: string;
  actors: Record<string, Actor>;
}

export function actorsPath(dataDir: string): string {
  return p(dataDir, "actors.json");
}

export function readActorsFile(dataDir: string): ActorsFile | undefined {
  const file = actorsPath(dataDir);
  if (!existsSync(file)) return undefined;
  const a = readJson<Partial<ActorsFile>>(file, {});
  return a.environments ? { actors: a.actors ?? {}, environments: a.environments } : { actors: a.actors ?? {} };
}

/** Shape only (no file access). */
export function validateEnvironment(env: unknown): string[] {
  if (env === undefined) return [];
  if (!env || typeof env !== "object" || Array.isArray(env)) return ['environment must be {"derive":"json","file":"...","path":"..."} or {"derive":"none"}'];
  const e = env as { derive?: unknown; file?: unknown; path?: unknown };
  if (e.derive === "none") return [];
  if (e.derive !== "json") return [`environment.derive must be json | none (got ${String(e.derive)})`];
  const errors: string[] = [];
  if (typeof e.file !== "string" || !e.file) errors.push("environment.file is required");
  else if (/^([A-Za-z]:[\\/]|[\\/])/.test(e.file)) errors.push(`environment.file must be relative to the project root: ${e.file}`);
  if (typeof e.path !== "string" || !e.path) errors.push("environment.path is required");
  return errors;
}

/** Looked up on every call, so switching the project to another test server needs no change here. */
export function currentEnvironment(env: EnvironmentConfig | undefined, projectDir: string): string | undefined {
  if (!env || env.derive === "none") return undefined;
  const r = resolveJsonString(join(projectDir, env.file), env.path);
  if (r.error !== undefined) throw new CliError("E_NO_ENVIRONMENT", `Cannot tell which environment this project is on: ${r.error}. Fix config.environment or the file it points to.`);
  return r.value;
}

export function actorSetFor(file: ActorsFile, environment: string | undefined): ActorSet {
  if (environment === undefined) return { actors: file.actors };
  return { environment, actors: file.environments?.[environment] ?? {} };
}

export function currentActorSet(dataDir: string, cfg: NavConfig, override?: string): ActorSet {
  const environment = override ?? currentEnvironment(cfg.environment, projectDirOf(dataDir));
  return actorSetFor(readActorsFile(dataDir) ?? { actors: {} }, environment);
}

/** "actors.json" or `actors.json → environments."x"`: where an account of this set has to be written. */
export function actorSetLocation(set: Pick<ActorSet, "environment">): string {
  return set.environment === undefined ? "actors.json" : `actors.json → environments."${set.environment}"`;
}

export function requireActors(set: ActorSet, names: string[]): void {
  const missing = names.filter((n) => !Object.hasOwn(set.actors, n));
  if (!missing.length) return;
  const known = Object.keys(set.actors).join(", ") || "(none)";
  const why = set.environment === undefined ? "" : ` The project is currently on "${set.environment}"; accounts of other environments are never used as a substitute — ask the user for this environment's account.`;
  throw new CliError("E_NO_ACTOR", `Actor ${missing.map((m) => `"${m}"`).join(", ")} not found in ${actorSetLocation(set)}. Known there: ${known}.${why}`, { environment: set.environment, missing });
}

/** Actors whose username or password was never filled in. */
export function placeholderActors(actors: Record<string, Actor>): string[] {
  return Object.entries(actors)
    .filter(([, a]) => /CHANGE_ME/i.test(a.username ?? "") || !a.password || /CHANGE_ME/i.test(a.password))
    .map(([name]) => name);
}

/** Apply `fn` to every account, in the shared section and in each environment. */
export function mapActors(file: ActorsFile, fn: (a: Actor) => Actor): ActorsFile {
  const mapSet = (set: Record<string, Actor>): Record<string, Actor> => Object.fromEntries(Object.entries(set).map(([k, a]) => [k, fn(a)]));
  const out: ActorsFile = { actors: mapSet(file.actors) };
  if (file.environments) out.environments = Object.fromEntries(Object.entries(file.environments).map(([env, set]) => [env, mapSet(set)]));
  return out;
}

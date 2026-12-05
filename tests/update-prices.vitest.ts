import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyOverrides, crossCheck, diffTables, fromModelsDev, parseTable, readTable, renderPrBody, renderTable, retainRetired, RETIRED_MARKER, shadowedSupplements } from "../scripts/prices.ts";
import { ANTHROPIC_PRICES, GOOGLE_PRICES, OPENAI_PRICES } from "../src/pricing-data.js";
import { SUPPLEMENTAL_PRICES } from "../src/pricing.js";

// Trimmed copies of the real sources (2026-11-13): models.dev's catalog and LiteLLM's price file.
const FIXTURES = join(import.meta.dirname, "fixtures", "prices");
const MODELS_DEV = join(FIXTURES, "models-dev.json");
const LITELLM = join(FIXTURES, "litellm.json");
const modelsDev = () => JSON.parse(readFileSync(MODELS_DEV, "utf8"));
const litellm = () => JSON.parse(readFileSync(LITELLM, "utf8"));

describe("models.dev converter", () => {
  it("converts a plain model and a tiered one, keeping each provider's priced chat models", () => {
    const { prices, snapshot } = fromModelsDev(modelsDev());
    // Not kept: an unpriced entry, an image model, an embedding model, a speech model.
    expect(Object.keys(prices)).toEqual(["claude-haiku-5-5", "claude-opus-5-5", "claude-sonnet-5-5", "gemini-2.5-pro", "gemini-4-neon", "gpt-5-pro", "gpt-6.1-sol"]);
    expect(prices["claude-opus-5-5"]).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
    expect(prices["claude-haiku-5-5"]).toEqual({
      input: 0.1,
      output: 0.5,
      cacheRead: 0.01,
      cacheWrite: 0.125,
      tiers: [{ above: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }],
    });
    // The newest last_updated of the models kept (the unpriced entry and the models left out do not count).
    expect(snapshot).toBe("2026-10-07");
  });

  it("reads OpenAI and Google cache rates it does not find as the input rate, and keeps their tiers", () => {
    const { prices } = fromModelsDev(modelsDev());
    expect(prices["gpt-6.1-sol"]).toEqual({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, tiers: [{ above: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }] });
    expect(prices["gpt-5-pro"]).toEqual({ input: 15, output: 120, cacheRead: 15, cacheWrite: 15 });
    expect(prices["gemini-4-neon"]).toEqual({ input: 3, output: 15, cacheRead: 0.15, cacheWrite: 3 });
    expect(prices["gemini-2.5-pro"]!.tiers).toEqual([{ above: 200_000, input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 2.5 }]);
    // Input and output are still required.
    const api = modelsDev();
    delete api.openai.models["gpt-6.1-sol"].cost.output;
    expect(() => fromModelsDev(api)).toThrow(/gpt-6.1-sol output: expected a non-negative price/);
  });

  it("fails loudly on a tier type it does not know, or a missing price", () => {
    const api = modelsDev();
    api.anthropic.models["claude-haiku-5-5"].cost.tiers[0].tier.type = "time_of_day";
    expect(() => fromModelsDev(api)).toThrow(/claude-haiku-5-5 tier 0: unknown tier type "time_of_day"/);
    const noSize = modelsDev();
    delete noSize.anthropic.models["claude-haiku-5-5"].cost.tiers[0].tier.size;
    expect(() => fromModelsDev(noSize)).toThrow(/tier size undefined/);
    const noRead = modelsDev();
    delete noRead.anthropic.models["claude-opus-5-5"].cost.cache_read;
    expect(() => fromModelsDev(noRead)).toThrow(/claude-opus-5-5 cache_read: expected a non-negative price/);
    expect(() => fromModelsDev({ openai: {} })).toThrow(/no anthropic.models/);
    const noGoogle = modelsDev();
    delete noGoogle.google;
    expect(() => fromModelsDev(noGoogle)).toThrow(/no google.models/);
    const noOpenai = modelsDev();
    noOpenai.openai.models = { "gpt-image-2": noOpenai.openai.models["gpt-image-2"] };
    expect(() => fromModelsDev(noOpenai)).toThrow(/no priced openai models/);
  });

  it("sorts tiers by size", () => {
    const api = modelsDev();
    const tiers = api.anthropic.models["claude-haiku-5-5"].cost.tiers;
    tiers.unshift({ ...tiers[0], input: 1, tier: { type: "context", size: 500_000 } });
    expect(fromModelsDev(api).prices["claude-haiku-5-5"]!.tiers!.map((t) => t.above)).toEqual([100_000, 500_000]);
  });
});

describe("generated table", () => {
  it("renders deterministically and reads back to the same prices", () => {
    const snap = fromModelsDev(modelsDev());
    const text = renderTable(snap);
    expect(renderTable(fromModelsDev(modelsDev()))).toBe(text);
    expect(parseTable(text)).toEqual(snap.prices);
    expect(text).toContain("from models.dev (snapshot 2026-10-07)");
    expect(text).toContain(`"claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, tiers: [{ above: 100000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }] },`);
    // One table per provider, each holding only its own family.
    const table = (name: string) => text.slice(text.indexOf(`export const ${name}`), text.indexOf("\n};", text.indexOf(`export const ${name}`)));
    expect(table("ANTHROPIC_PRICES")).not.toMatch(/"g(pt|emini)-/);
    expect(table("OPENAI_PRICES")).toContain(`"gpt-6.1-sol": {`);
    expect(table("OPENAI_PRICES")).not.toMatch(/"(claude|gemini)-/);
    expect(table("GOOGLE_PRICES")).toContain(`"gemini-4-neon": {`);
  });

  it("reads the committed table, and one in the old pre-tier format", () => {
    expect(parseTable(readFileSync(join(import.meta.dirname, "..", "src", "pricing-data.ts"), "utf8"))).toEqual({ ...ANTHROPIC_PRICES, ...OPENAI_PRICES, ...GOOGLE_PRICES });
    const old = `export interface ModelPrice {\n  input: number;\n}\n\nexport const ANTHROPIC_PRICES: Record<string, ModelPrice> = {\n  "claude-x": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },\n};\n`;
    expect(parseTable(old)).toEqual({ "claude-x": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 } });
    expect(() => parseTable("export const X = {};")).toThrow(/no ANTHROPIC_PRICES table/);
    expect(() => parseTable(old.replace('"claude-x": {', '"claude-x":\n {'))).toThrow(/cannot read line/);
  });

  it("diffs two tables: added, removed and each changed field", () => {
    const before = { a: { input: 1, output: 5, cacheRead: 0.2, cacheWrite: 1.25 }, gone: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 } };
    const after = {
      a: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25, tiers: [{ above: 100_000, input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 }] },
      new: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
    };
    expect(diffTables(before, after)).toEqual({
      added: ["new"],
      removed: ["gone"],
      retired: [],
      relisted: [],
      changed: [{ id: "a", fields: { cacheRead: [0.2, 0.1], tiers: [[], after.a.tiers] } }],
    });
    expect(diffTables(after, after)).toEqual({ added: [], removed: [], retired: [], relisted: [], changed: [] });
    // Retired: only the newly retired are named; one listed again is named once it is.
    const both = { ...after, gone: before.gone };
    expect(diffTables(both, both, { before: ["gone"], after: ["gone", "new"] })).toMatchObject({ retired: ["new"], relisted: [] });
    expect(diffTables(both, both, { before: ["gone"], after: [] })).toMatchObject({ retired: [], relisted: ["gone"] });
  });

  it("keeps a model models.dev stops listing at its last price, after the marker line, and reads it back", () => {
    const p = (input: number) => ({ input, output: 5, cacheRead: 0.1, cacheWrite: 1.25 });
    const committed = { "claude-old-1": p(3), "claude-new-1": p(1), "gpt-old-1": p(2) };
    const listed = { "claude-new-1": p(0.5), "claude-newer-1": p(2) };
    const kept = retainRetired(committed, listed);
    expect(kept.retired).toEqual(["claude-old-1", "gpt-old-1"]);
    // models.dev's price wins for what it lists; the committed one is kept for the rest.
    expect(kept.prices).toEqual({ "claude-new-1": p(0.5), "claude-newer-1": p(2), "claude-old-1": p(3), "gpt-old-1": p(2) });

    const text = renderTable({ snapshot: "2026-12-01", ...kept });
    const anthropic = text.slice(text.indexOf("ANTHROPIC_PRICES"), text.indexOf("OPENAI_PRICES"));
    expect(anthropic.split("\n").slice(1, 5)).toEqual([`  "claude-new-1": { input: 0.5, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },`, `  "claude-newer-1": { input: 2, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },`, RETIRED_MARKER, `  "claude-old-1": { input: 3, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },`]);
    expect(readTable(text)).toEqual({ prices: kept.prices, retired: ["claude-old-1", "gpt-old-1"] });
    // A table with nothing retired has no marker, so it renders as before.
    expect(renderTable({ snapshot: "2026-12-01", prices: listed })).not.toContain(RETIRED_MARKER);
  });

  it("puts a hand-set price in place of models.dev's or a retired one's, and says when it can go", () => {
    const p = (input: number) => ({ input, output: 5, cacheRead: 0.1, cacheWrite: 1.25 });
    const o = (input: number) => ({ price: p(input), reason: "wrong", source: "https://example.invalid/pricing" });
    const listed = { "gemini-a": p(1), "gemini-b": p(2) };
    // gemini-old and gemini-older are retired (kept from the committed table); gemini-older already has its override.
    const committed = { "gemini-a": p(1), "gemini-old": p(4), "gemini-older": p(6) };
    const kept = retainRetired(committed, listed);
    const r = applyOverrides(kept.prices, { "gemini-a": o(9), "gemini-b": o(2), "gemini-old": o(5), "gemini-older": o(6), "gemini-gone": o(3) }, { listed, committed });
    expect(r.prices).toEqual({ "gemini-a": p(9), "gemini-b": p(2), "gemini-old": p(5), "gemini-older": p(6) });
    expect(r.notes.map(({ id, modelsDev, status }) => ({ id, modelsDev, status }))).toEqual([
      { id: "gemini-a", modelsDev: p(1), status: "applied" },
      { id: "gemini-b", modelsDev: p(2), status: "agrees" },
      { id: "gemini-gone", modelsDev: undefined, status: "unused" },
      { id: "gemini-old", modelsDev: undefined, status: "applied" },
      { id: "gemini-older", modelsDev: undefined, status: "kept" },
    ]);
  });

  it("refuses ids that would shadow a hand-kept price with different numbers", () => {
    const sup = { "claude-sonnet-4": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } };
    expect(shadowedSupplements({ "claude-sonnet-4-20250514": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } }, sup)).toEqual([]);
    expect(shadowedSupplements({ "claude-sonnet-4-20250514": { input: 3, output: 15, cacheRead: 0.25, cacheWrite: 3.75 } }, sup)).toEqual(["claude-sonnet-4-20250514"]);
    expect(shadowedSupplements({ "claude-sonnet-4-5": { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } }, sup)).toEqual([]);
    // An OpenAI-style date stamp is a family too: a generated dated Codex row would shadow the hand-kept one.
    const codex = { "gpt-5.1-codex": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 } };
    expect(shadowedSupplements({ "gpt-5.1-codex-2025-11-13": { input: 2, output: 10, cacheRead: 0.125, cacheWrite: 1.25 } }, codex)).toEqual(["gpt-5.1-codex-2025-11-13"]);
    expect(shadowedSupplements({ "gpt-5.1-codex-2025-11-13": codex["gpt-5.1-codex"] }, codex)).toEqual([]);
    // The committed table shadows nothing.
    expect(shadowedSupplements({ ...ANTHROPIC_PRICES, ...OPENAI_PRICES, ...GOOGLE_PRICES }, SUPPLEMENTAL_PRICES)).toEqual([]);
  });
});

describe("LiteLLM cross-check", () => {
  it("agrees with the saved sources on base rates, the Haiku 5.5 tier and the 1-hour writes", () => {
    const r = crossCheck(fromModelsDev(modelsDev()).prices, litellm());
    expect(r.disagreements).toEqual([]);
    expect(r.onlyOurs).toEqual([]);
    // gpt-4o is in LiteLLM only; the dated alias of a model we list, and Vertex's copy of a Gemini one, are not named.
    expect(r.onlyLitellm).toEqual(["gpt-4o"]);
  });

  it("compares a LiteLLM dated alias with the undated model it is priced as", () => {
    const ll = litellm();
    ll["gpt-6.1-sol-2026-09-29"].output_cost_per_token = 1.2e-5;
    const r = crossCheck(fromModelsDev(modelsDev()).prices, ll);
    expect(r.disagreements).toEqual([{ id: "gpt-6.1-sol-2026-09-29", field: "output", ours: 10, litellm: 12 }]);
    expect(r.onlyLitellm).not.toContain("gpt-6.1-sol-2026-09-29");
  });

  it("checks OpenAI and Gemini rates and tiers, and the Gemini entries under their gemini/ key", () => {
    const ll = litellm();
    ll["gpt-6.1-sol"].cache_read_input_token_cost_above_272k_tokens = 3e-7;
    ll["gemini/gemini-4-neon"].output_cost_per_token = 1.2e-5;
    delete ll["gemini/gemini-2.5-pro"].cache_read_input_token_cost;
    // A cache rate LiteLLM leaves out agrees with ours when ours is the input rate (no discount listed by either).
    expect(ll["gpt-5-pro"].cache_read_input_token_cost).toBeUndefined();
    expect(crossCheck(fromModelsDev(modelsDev()).prices, ll).disagreements).toEqual([
      { id: "gemini-2.5-pro", field: "cacheRead", ours: 0.125 },
      { id: "gemini-4-neon", field: "output", ours: 15, litellm: 12 },
      { id: "gpt-6.1-sol", field: "cacheRead above 272k", ours: 0.2, litellm: 0.3 },
    ]);
  });

  it("reports every kind of disagreement, and models only one source lists", () => {
    const ll = litellm();
    ll["claude-opus-5-5"].cache_read_input_token_cost = 3e-7; // $0.30 vs $0.20
    ll["claude-opus-5-5"].cache_creation_input_token_cost_above_1hr = 1e-5; // $10, not 2 x $4
    ll["claude-haiku-5-5"].output_cost_per_token_above_100k_tokens = 3e-6;
    ll["claude-sonnet-5-5"].input_cost_per_token_above_200k_tokens = 4e-6; // a tier models.dev lacks
    ll["claude-legacy-1"] = { litellm_provider: "anthropic", input_cost_per_token: 1e-6 };
    const prices = fromModelsDev(modelsDev()).prices;
    prices["claude-new-1"] = { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 };
    const r = crossCheck(prices, ll);
    expect(r.disagreements).toEqual([
      { id: "claude-haiku-5-5", field: "output above 100k", ours: 2.5, litellm: 3 },
      { id: "claude-opus-5-5", field: "cacheRead", ours: 0.2, litellm: 0.3 },
      { id: "claude-opus-5-5", field: "1h cacheWrite", ours: 8, litellm: 10 },
      { id: "claude-sonnet-5-5", field: "tier above 200k", litellm: 4 },
    ]);
    expect(r.onlyOurs).toEqual(["claude-new-1"]);
    expect(r.onlyLitellm).toEqual(["claude-legacy-1", "gpt-4o"]);
  });

  it("reports a rate LiteLLM leaves out or lists as something other than a number", () => {
    const ll = litellm();
    delete ll["claude-opus-5-5"].cache_read_input_token_cost;
    ll["claude-opus-5-5"].output_cost_per_token = "2e-5";
    delete ll["claude-haiku-5-5"].cache_creation_input_token_cost_above_1hr_above_100k_tokens;
    expect(crossCheck(fromModelsDev(modelsDev()).prices, ll).disagreements).toEqual([
      { id: "claude-haiku-5-5", field: "1h cacheWrite above 100k", ours: 1 },
      { id: "claude-opus-5-5", field: "output", ours: 20 },
      { id: "claude-opus-5-5", field: "cacheRead", ours: 0.2 },
    ]);
  });

  it("reports a tier LiteLLM does not list", () => {
    const ll = litellm();
    for (const k of Object.keys(ll["claude-haiku-5-5"])) if (k.includes("above_100k")) delete ll["claude-haiku-5-5"][k];
    expect(crossCheck(fromModelsDev(modelsDev()).prices, ll).disagreements).toEqual([{ id: "claude-haiku-5-5", field: "tier above 100k", ours: 0.5 }]);
  });
});

describe("bot PR body", () => {
  const { prices, snapshot } = fromModelsDev(modelsDev());
  const base = { snapshot, prices, added: [] as string[], removed: [] as string[], retired: [] as string[], relisted: [] as string[], overrides: [] as ReturnType<typeof applyOverrides>["notes"], changed: [] as { id: string; fields: Record<string, [unknown, unknown]> }[], crossCheck: crossCheck(prices, litellm()) };
  const opts = { tests: "pass" as const, runUrl: "https://example.invalid/runs/1", base: "main", dates: { opened: "2026-11-23", changed: "2026-11-26", checked: "2026-12-04" } };

  it("lists every added, changed and removed model with its rates and tiers", () => {
    const body = renderPrBody({ ...base, added: ["claude-haiku-5-5"], changed: [{ id: "claude-sonnet-5-5", fields: { cacheRead: [0.2, 0.1] } }], removed: ["claude-old-1"] }, opts);
    expect(body.startsWith("**Last checked 2026-12-04** by [this run](https://example.invalid/runs/1) · prices last changed 2026-11-26 · opened 2026-11-23\n")).toBe(true);
    expect(body).toContain("snapshot **2026-10-07**");
    expect(body).toContain("| `claude-haiku-5-5` | added | $0.1 / $0.5 / $0.01 / $0.125 | above 100k: $0.5 / $2.5 / $0.05 / $0.625 |");
    expect(body).toContain("| `claude-sonnet-5-5` | cacheRead $0.2 → $0.1 | $2 / $10 / $0.1 / $2.5 |  |");
    expect(body).toContain("| `claude-old-1` | removed | | |");
    expect(body).toContain("No disagreements.");
    expect(body).not.toContain("Hand-set prices");
    expect(body).toContain("[this run](https://example.invalid/runs/1)");
    expect(body).toContain("base `main`");
    expect(body).not.toContain("WARNING");
  });

  it("puts failing tests at the top and lists disagreements, including rates LiteLLM leaves out", () => {
    const cross = { disagreements: [{ id: "claude-opus-5-5", field: "cacheRead", ours: 0.2, litellm: 0.3 }, { id: "claude-opus-5-5", field: "output", ours: 20 }], onlyOurs: ["claude-new-1"], onlyLitellm: [] };
    const body = renderPrBody({ ...base, crossCheck: cross }, { ...opts, tests: "fail" });
    expect(body.startsWith("> [!WARNING]")).toBe(true);
    expect(body).toContain("No price changed (header or format only).");
    expect(body).toContain("**2 disagreements**");
    expect(body).toContain("| `claude-opus-5-5` | cacheRead | $0.2 | $0.3 |");
    expect(body).toContain("| `claude-opus-5-5` | output | $20 | not listed |");
    expect(body).toContain("Only in the table: `claude-new-1`");
    expect(body).toContain("(the table's price is used; check the provider's pricing page before merging)");
    expect(body).toContain("| model | field | table | LiteLLM |");
    expect(renderPrBody({ ...base, crossCheck: null, crossCheckError: "HTTP 503" }, opts)).toContain("Skipped: HTTP 503");
  });

  it("names retired models with the price kept, and every hand-set price with what models.dev says", () => {
    const wrong = { ...prices["gemini-4-neon"]!, input: 0.5 };
    const overrides = [
      { id: "gemini-4-neon", modelsDev: wrong, price: prices["gemini-4-neon"]!, reason: "models.dev is wrong", source: "https://example.invalid/pricing", status: "applied" as const },
      { id: "gemini-retired", price: prices["gemini-4-neon"]!, reason: "kept price was wrong", source: "https://example.invalid/pricing", status: "applied" as const },
      { id: "gemini-2.5-pro", modelsDev: prices["gemini-2.5-pro"]!, price: prices["gemini-2.5-pro"]!, reason: "fixed upstream", source: "https://example.invalid/pricing", status: "agrees" as const },
      { id: "gemini-kept", price: prices["gemini-4-neon"]!, reason: "kept", source: "https://example.invalid/pricing", status: "kept" as const },
      { id: "gemini-gone", price: prices["gemini-4-neon"]!, reason: "gone", source: "https://example.invalid/pricing", status: "unused" as const },
    ];
    const body = renderPrBody({ ...base, retired: ["claude-opus-5-5"], relisted: ["gpt-5-pro"], overrides }, opts);
    expect(body).toContain("| `claude-opus-5-5` | no longer on models.dev: last price kept | $4 / $20 / $0.2 / $5 |  |");
    expect(body).toContain("| `gpt-5-pro` | listed by models.dev again |");
    expect(body).toContain("### Hand-set prices");
    expect(body).toContain("| `gemini-4-neon` | $0.5 / $15 / $0.15 / $3 | $3 / $15 / $0.15 / $3 | models.dev is wrong ([source](https://example.invalid/pricing)) |");
    expect(body).toContain("`gemini-2.5-pro`: models.dev now gives the same price. Remove its entry from `scripts/price-overrides.ts`.");
    expect(body).toContain("| `gemini-retired` | not listed | $3 / $15 / $0.15 / $3 | kept price was wrong ([source](https://example.invalid/pricing)) |");
    expect(body).toContain("`gemini-kept`: models.dev no longer lists it, and the table keeps this price without the override. Remove its entry");
    expect(body).toContain("`gemini-gone`: it is in neither models.dev nor the table, so the override does nothing");
  });
});

describe("update-prices CLI (saved sources, no network)", () => {
  const run = (table: string, ...args: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", join(import.meta.dirname, "..", "scripts", "update-prices.ts"), "--from", MODELS_DEV, "--litellm", LITELLM, "--table", table, ...args], { encoding: "utf8" });

  it("writes the table, then --check passes and a rerun changes nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "prices-"));
    const table = join(dir, "pricing-data.ts");
    copyFileSync(join(import.meta.dirname, "..", "src", "pricing-data.ts"), table);
    const stale = run(table, "--check", "--json", join(dir, "summary.json"));
    expect(stale.status, stale.stderr).toBe(1);
    expect(stale.stderr).toContain("run `npm run update:prices`");
    const summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
    // The fixture lists only a few of the committed table's models: the rest are retired at their committed prices,
    // never removed.
    expect(summary).toMatchObject({ snapshot: "2026-10-07", upToDate: false, added: [], removed: [], crossCheck: { disagreements: [] } });
    expect(summary.retired).toContain("claude-fable-5");
    expect(Object.keys(summary.prices).sort()).toEqual(Object.keys({ ...ANTHROPIC_PRICES, ...OPENAI_PRICES, ...GOOGLE_PRICES }).sort());
    expect(summary.prices["claude-fable-5"]).toEqual(ANTHROPIC_PRICES["claude-fable-5"]);
    // The saved models.dev gives gemini-2.5-pro its real price, so the override is reported as no longer needed.
    expect(summary.overrides).toContainEqual(expect.objectContaining({ id: "gemini-2.5-pro", status: "agrees" }));

    expect(run(table).status).toBe(0);
    const written = readFileSync(table, "utf8");
    const check = run(table, "--check", "--json", "-");
    expect(check.status, check.stderr).toBe(0);
    // The retired models are read back as already retired, so they are not reported again.
    expect(JSON.parse(check.stdout)).toMatchObject({ upToDate: true, added: [], removed: [], retired: [], relisted: [], changed: [] });
    expect(run(table).status).toBe(0);
    expect(readFileSync(table, "utf8")).toBe(written);
  });

  it("exits 2 on a generator failure and leaves the table alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "prices-"));
    const table = join(dir, "pricing-data.ts");
    writeFileSync(table, "unchanged");
    const api = modelsDev();
    api.anthropic.models["claude-haiku-5-5"].cost.tiers[0].tier.type = "batch";
    writeFileSync(join(dir, "api.json"), JSON.stringify(api));
    const r = spawnSync(process.execPath, ["--import", "tsx", join(import.meta.dirname, "..", "scripts", "update-prices.ts"), "--from", join(dir, "api.json"), "--no-cross-check", "--table", table], { encoding: "utf8" });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('update-prices failed: claude-haiku-5-5 tier 0: unknown tier type "batch"');
    expect(readFileSync(table, "utf8")).toBe("unchanged");
  });

  it("exits 3 when models.dev cannot be reached, so the bot can tell an outage from a real failure", () => {
    const dir = mkdtempSync(join(tmpdir(), "prices-"));
    const table = join(dir, "pricing-data.ts");
    writeFileSync(table, "unchanged");
    // An unreachable proxy stands in for being offline.
    const r = spawnSync(process.execPath, ["--import", "tsx", join(import.meta.dirname, "..", "scripts", "update-prices.ts"), "--no-cross-check", "--table", table], {
      encoding: "utf8",
      env: { ...process.env, NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: "http://127.0.0.1:9", https_proxy: "http://127.0.0.1:9" },
    });
    expect(r.status, r.stderr).toBe(3);
    expect(r.stderr).toContain("update-prices failed: could not fetch https://models.dev/api.json");
    expect(readFileSync(table, "utf8")).toBe("unchanged");
  });

  it("reports a failed LiteLLM read without failing", () => {
    const dir = mkdtempSync(join(tmpdir(), "prices-"));
    const table = join(dir, "pricing-data.ts");
    writeFileSync(table, renderTable(fromModelsDev(modelsDev())));
    const r = spawnSync(process.execPath, ["--import", "tsx", join(import.meta.dirname, "..", "scripts", "update-prices.ts"), "--from", MODELS_DEV, "--litellm", join(dir, "missing.json"), "--table", table, "--check", "--json", "-"], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain("LiteLLM cross-check skipped");
    expect(JSON.parse(r.stdout)).toMatchObject({ upToDate: true, crossCheck: null, crossCheckError: expect.stringContaining("missing.json") });
  });
});

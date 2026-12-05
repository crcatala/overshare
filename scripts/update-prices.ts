/**
 * Regenerates src/pricing-data.ts from models.dev and cross-checks it against LiteLLM (see scripts/prices.ts).
 * Needs network access (or saved copies), nothing else: no pi or Claude Code install.
 *
 *   npm run update:prices                       fetch models.dev and LiteLLM, rewrite the table
 *   npm run update:prices -- --check            exit 1 if the committed table differs from the source (writes nothing)
 *   npm run update:prices -- --json <file|->    also write a machine-readable summary (for the update bot)
 *   npm run update:prices -- --from <api.json>  read a saved models.dev catalog instead of fetching it
 *   npm run update:prices -- --litellm <file>   read a saved LiteLLM price file instead of fetching it
 *   npm run update:prices -- --no-cross-check   skip LiteLLM
 *   npm run update:prices -- --table <file>     read and write this table instead of src/pricing-data.ts (tests)
 *
 * Models models.dev no longer lists keep their last price (retired), and scripts/price-overrides.ts replaces a price
 * models.dev gets wrong (see scripts/prices.ts: `retainRetired`, `applyOverrides`).
 *
 * Exit codes: 0 done (with --check: up to date); 1 --check found a difference; 2 the generator failed (schema change,
 * unknown tier type, a price that would shadow a hand-kept one); 3 models.dev could not be fetched (offline, an outage).
 * LiteLLM disagreements, and a failed LiteLLM fetch, are reported but never fatal. The report goes to stderr;
 * `--json -` puts the summary on stdout.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { SUPPLEMENTAL_PRICES } from "../src/pricing.ts";
import { PRICE_OVERRIDES } from "./price-overrides.ts";
import { LITELLM_URL, MODELS_DEV_URL, applyOverrides, crossCheck, overrideAdvice, diffTables, fromModelsDev, readTable, renderTable, retainRetired, shadowedSupplements, type CrossCheck, type OverrideNote, type PriceTable, type TableDiff } from "./prices.ts";

/** models.dev could not be reached: exit 3, which the update bot tells apart from a real generator failure. */
class FetchError extends Error {}

export interface PriceSummary extends TableDiff {
  snapshot: string;
  /** The table the source generates (what the bot's PR describes), retired models included. */
  prices: PriceTable;
  /** Every hand-set price, and whether models.dev still differs. */
  overrides: OverrideNote[];
  source: string;
  /** The committed table is byte-identical to what the source generates. */
  upToDate: boolean;
  crossCheck: CrossCheck | null;
  crossCheckError?: string;
}

const { values: opts } = parseArgs({
  options: {
    check: { type: "boolean", default: false },
    json: { type: "string" },
    from: { type: "string" },
    litellm: { type: "string" },
    "no-cross-check": { type: "boolean", default: false },
    table: { type: "string" },
  },
});
const tablePath = opts.table ?? join(import.meta.dirname, "..", "src", "pricing-data.ts");

async function load(file: string | undefined, url: string): Promise<unknown> {
  if (file) return JSON.parse(readFileSync(file, "utf8"));
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    const cause = e instanceof Error ? ((e.cause as { code?: string } | undefined)?.code ?? e.message) : String(e);
    throw new FetchError(`could not fetch ${url} (${cause})`);
  }
  if (!res.ok) throw new FetchError(`${url}: HTTP ${res.status}`);
  try {
    return await res.json();
  } catch (e) {
    throw new Error(`${url}: not JSON (${e instanceof Error ? e.message : String(e)})`);
  }
}

const fmt = (v: unknown) => (v === undefined ? "-" : typeof v === "number" ? `${v}` : JSON.stringify(v));
const log = (s: string) => console.error(s);

async function main(): Promise<number> {
  const source = opts.from ?? MODELS_DEV_URL;
  const listed = fromModelsDev(await load(opts.from, MODELS_DEV_URL));
  const committedText = readFileSync(tablePath, "utf8");
  const committed = readTable(committedText);
  // Retired models first, so an override reaches them too, and the shadowing check covers the whole table written.
  const kept = retainRetired(committed.prices, listed.prices);
  const corrected = applyOverrides(kept.prices, PRICE_OVERRIDES, { listed: listed.prices, committed: committed.prices });
  const shadowing = shadowedSupplements(corrected.prices, SUPPLEMENTAL_PRICES);
  if (shadowing.length) throw new Error(`the table would list ${shadowing.join(", ")} with prices that differ from SUPPLEMENTAL_PRICES in src/pricing.ts; reconcile them by hand`);

  const table = { snapshot: listed.snapshot, prices: corrected.prices, retired: kept.retired };
  const text = renderTable(table);
  const upToDate = text === committedText;
  const diff = diffTables(committed.prices, table.prices, { before: committed.retired, after: kept.retired });

  let cross: CrossCheck | null = null;
  let crossError: string | undefined;
  if (!opts["no-cross-check"]) {
    try {
      cross = crossCheck(table.prices, await load(opts.litellm, LITELLM_URL));
    } catch (e) {
      crossError = e instanceof Error ? e.message : String(e);
    }
  }

  log(`models.dev snapshot ${table.snapshot}: ${Object.keys(listed.prices).length} models listed, ${kept.retired.length} retired kept`);
  if (upToDate) log("src/pricing-data.ts is up to date.");
  else {
    for (const id of diff.added) log(`  added   ${id}`);
    for (const id of diff.retired) log(`  retired ${id} (no longer on models.dev; last price kept)`);
    for (const id of diff.relisted) log(`  relisted ${id} (on models.dev again)`);
    for (const id of diff.removed) log(`  removed ${id}`);
    for (const c of diff.changed) log(`  changed ${c.id}: ${Object.entries(c.fields).map(([k, [a, b]]) => `${k} ${fmt(a)} -> ${fmt(b)}`).join(", ")}`);
    if (!diff.added.length && !diff.removed.length && !diff.retired.length && !diff.relisted.length && !diff.changed.length) log("  (no price changes: header or format only)");
  }
  for (const o of corrected.notes) log(`Override for ${o.id}: ${overrideAdvice(o) ?? `sets its price instead of ${o.modelsDev ? "models.dev's" : "the one the table kept"} (scripts/price-overrides.ts).`}`);
  if (crossError) log(`LiteLLM cross-check skipped: ${crossError}`);
  else if (cross) {
    log(`LiteLLM cross-check: ${cross.disagreements.length ? `${cross.disagreements.length} disagreement(s)` : "no disagreements"}`);
    const rateOr = (v: number | undefined) => (v === undefined ? "not listed" : `${v}`);
    for (const d of cross.disagreements) log(`  ${d.id} ${d.field}: table ${rateOr(d.ours)}, LiteLLM ${rateOr(d.litellm)}`);
    if (cross.onlyOurs.length) log(`  only in the table: ${cross.onlyOurs.join(", ")}`);
    if (cross.onlyLitellm.length) log(`  only in LiteLLM: ${cross.onlyLitellm.join(", ")}`);
  }

  if (opts.json) {
    const summary: PriceSummary = { snapshot: table.snapshot, source, upToDate, ...diff, prices: table.prices, overrides: corrected.notes, crossCheck: cross, ...(crossError ? { crossCheckError: crossError } : {}) };
    const out = `${JSON.stringify(summary, null, 2)}\n`;
    if (opts.json === "-") process.stdout.write(out);
    else writeFileSync(opts.json, out);
  }

  if (opts.check) {
    if (!upToDate) log("The price table differs from models.dev: run `npm run update:prices`.");
    return upToDate ? 0 : 1;
  }
  if (!upToDate) {
    writeFileSync(tablePath, text);
    log(`Wrote ${tablePath}`);
  }
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(`update-prices failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(e instanceof FetchError ? 3 : 2);
  },
);

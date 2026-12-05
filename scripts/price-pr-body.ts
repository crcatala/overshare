/**
 * The body of the price-update bot's PR, from an `update:prices --json` summary (see scripts/price-bot.sh).
 *
 *   tsx scripts/price-pr-body.ts <summary.json> --tests pass|fail --run-url <url> --base <branch> \
 *     --opened <date> --changed <date> --checked <date>
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { renderPrBody, type PrBodySummary } from "./prices.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { tests: { type: "string" }, "run-url": { type: "string" }, base: { type: "string" }, opened: { type: "string" }, changed: { type: "string" }, checked: { type: "string" } },
});
const [file] = positionals;
const { opened, changed, checked } = values;
if (!file || (values.tests !== "pass" && values.tests !== "fail") || !values["run-url"] || !values.base || !opened || !changed || !checked) {
  console.error("usage: tsx scripts/price-pr-body.ts <summary.json> --tests pass|fail --run-url <url> --base <branch> --opened <date> --changed <date> --checked <date>");
  process.exit(2);
}
const summary = JSON.parse(readFileSync(file, "utf8")) as PrBodySummary;
process.stdout.write(renderPrBody(summary, { tests: values.tests, runUrl: values["run-url"], base: values.base, dates: { opened, changed, checked } }));

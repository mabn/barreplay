// The page layout's sizing rules in public/style.css that no headless test
// can see: a desktop browser's viewport never changes size under the page,
// a phone's does.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const css = readFileSync(new URL("../public/style.css", import.meta.url), "utf8");

// The declarations of the first top-level rule for exactly `selector`.
function rule(selector: string): string {
  const m = css.match(new RegExp(`(^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`));
  assert.ok(m, `no rule for ${selector}`);
  return m[2].replace(/\/\*[\s\S]*?\*\//g, "");
}

test("the page is as tall as the VISIBLE viewport, so the playback strip is never under a phone's toolbar", () => {
  // 100vh on a phone is the viewport with the browser's toolbars hidden; with
  // them showing (always, since the page never scrolls) the bottom of the
  // page — the playback strip — sits under the address or navigation bar.
  const heights = [...rule("body").matchAll(/(?:^|;|\s)height:\s*([^;]+);/g)].map(m => m[1].trim());
  assert.equal(heights.at(-1), "100dvh", `body heights: ${heights.join(", ")}`);
});

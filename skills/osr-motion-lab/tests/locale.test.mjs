import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const web = new URL("../web/", import.meta.url);
const read = name => readFileSync(new URL(name, web), "utf8");
const window = {};
for (const file of ["ui-strings.js", "runtime-strings.js"]) {
  runInNewContext(read(file), { window });
}

test("English and Chinese translations cover the same labels and interpolation fields", () => {
  const fields = text => Array.from(text.matchAll(/\{(\w+)\}/g), match => match[1]).sort();
  for (const { en, zh } of [window.OSR_UI_STRINGS, window.OSR_RUNTIME_STRINGS]) {
    assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
    for (const key of Object.keys(en)) {
      assert.ok(en[key].trim() && zh[key].trim(), key);
      assert.deepEqual(fields(en[key]), fields(zh[key]), key);
    }
  }
});

test("every static preview label, including accessible names, has a translation", () => {
  const labels = read("index.html").matchAll(/\bdata-i18n(?:-aria)?="([^"]+)"/g);
  for (const [, key] of labels) {
    assert.ok(Object.hasOwn(window.OSR_UI_STRINGS.en, key), key);
  }
});

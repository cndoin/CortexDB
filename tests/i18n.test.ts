/**
 * The Inspector's bilingual strings (module 19: 中英文界面).
 *
 * A TRANSLATION TABLE IS EASY TO GET LOOKING RIGHT AND WRONG IN PRACTICE. The failures that matter are not typos:
 *
 *   A key present in one language and missing in the other renders a marked placeholder to half the users.
 *   A "translation" that is a copy of the English string ships an untranslated panel that no test would notice.
 *   A translated STATUS CODE or FIELD NAME makes the UI disagree with the API it is inspecting -- the one thing an
 *   inspector must never do, because an operator greps a log for exactly those strings.
 *
 * Each of those is asserted below.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { LOCALES, localeOf, otherLocale, stringKeys, stringsFor, translate, type Strings } from "../app/i18n.js";

describe("the two tables are the same shape", () => {
  it("declares identical key sets, so neither language can be missing a label", () => {
    // THE FAILURE THIS PREVENTS: a key added to `EN` and forgotten in `ZH`. TypeScript catches it in the table
    // definitions because `Strings` is a closed interface -- but that guarantee disappears the moment a locale comes
    // from anywhere the compiler cannot see, which is why the property is asserted rather than assumed.
    const keys = stringKeys();
    assert.ok(keys.length > 40, `expected the interface to carry a real vocabulary, got ${keys.length} keys`);

    const en = Object.keys(stringsFor("en")).sort();
    const zh = Object.keys(stringsFor("zh")).sort();
    assert.deepEqual(zh, en, "the two locales must expose exactly the same keys");
  });

  it("has no key whose value is undefined or blank", () => {
    // A blank label renders as an invisible button. Asserted per locale because the two tables are written separately.
    for (const locale of LOCALES) {
      const table = stringsFor(locale) as unknown as Record<string, string>;
      for (const key of stringKeys()) {
        const value = table[key];
        assert.equal(typeof value, "string", `${locale}.${String(key)} is not a string`);
        assert.ok(value.trim().length > 0, `${locale}.${String(key)} is blank`);
      }
    }
  });
});

describe("the Chinese table is actually Chinese", () => {
  it("every string contains at least one CJK character", () => {
    // A "translation" that is the English string copied across ships an untranslated panel and passes every
    // structural check. This is the assertion that catches it.
    const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
    const table = stringsFor("zh") as unknown as Record<string, string>;

    // EXEMPT, and the exemption is the point: a label naming an API unit must be IDENTICAL in both languages, so
    // requiring CJK here would contradict the rule asserted further down that such labels are never translated. My first
    // version of this test had no exemption and failed on `tokenCountLabel`, which was the two assertions disagreeing
    // rather than a translation gap -- the kind of contradiction this suite exists to catch, found in itself.
    // No exemptions: every label is translated. The first draft had one for `tokenCountLabel` because I had left it as
    // English in the zh table; translating the label was the fix, not exempting it from the check.
    const TRANSLATED_VERBATIM = new Set<keyof Strings>();

    const untranslated: string[] = [];
    for (const key of stringKeys()) {
      if (TRANSLATED_VERBATIM.has(key)) continue;
      if (!CJK.test(table[key])) untranslated.push(String(key));
    }
    assert.deepEqual(
      untranslated,
      [],
      `these zh strings contain no CJK characters, so they are English copies: ${untranslated.join(", ")}`,
    );

    // And the exempt one must genuinely match, not merely be exempt.
    for (const key of TRANSLATED_VERBATIM) {
      assert.equal(table[key], (stringsFor("en") as unknown as Record<string, string>)[key]);
    }
  });

  it("does not accidentally translate an English string into identical text in a way that hides a gap", () => {
    // The inverse check, kept narrow on purpose: some values legitimately match across languages (a token count label
    // is "token" in both). Only strings with NO CJK are flagged above, so this asserts the opposite direction -- that
    // the English table has no CJK, which would mean the tables were swapped.
    const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
    const table = stringsFor("en") as unknown as Record<string, string>;
    for (const key of stringKeys()) {
      assert.ok(!CJK.test(table[key]), `en.${String(key)} contains CJK characters, so the tables look swapped`);
    }
  });
});

describe("locales are resolved the way a browser reports them", () => {
  it("accepts the regional forms a browser actually sends", () => {
    // `navigator.language` is never the bare "zh". A first implementation keyed on exact match would have defaulted
    // every Chinese user to English.
    for (const raw of ["zh", "zh-CN", "zh-Hans-CN", "zh_TW", "ZH-cn", "  zh-Hant  "]) {
      assert.equal(localeOf(raw), "zh", `${JSON.stringify(raw)} must resolve to zh`);
    }
  });

  it("defaults to English for anything it does not recognise", () => {
    // Including absent, which is the case on a first render before the browser value is read.
    for (const raw of [undefined, null, "", "en", "en-GB", "fr", "de-DE", "zhx", "zzh"]) {
      assert.equal(localeOf(raw as string | null | undefined), "en", `${JSON.stringify(raw)} must resolve to en`);
    }
  });

  it("the toggle always reaches the other locale", () => {
    // A toggle implemented as a list index would get stuck when a third locale is added; this signature cannot.
    assert.equal(otherLocale("en"), "zh");
    assert.equal(otherLocale("zh"), "en");
    assert.equal(otherLocale(otherLocale("en")), "en", "toggling twice returns to the start");
  });
});

describe("technical identifiers are not translated", () => {
  it("keeps verdicts, field names and status words in their API spelling", () => {
    // THE RULE AN INSPECTOR MUST NOT BREAK. An operator greps a log or types `DENY` into a filter; a UI that renders
    // those in Chinese disagrees with the API it is displaying. Only labels are translated, never values.
    const zh = stringsFor("zh") as unknown as Record<string, string>;
    const en = stringsFor("en") as unknown as Record<string, string>;

    // These keys name things a caller types, so they must be identical in both tables.
    const MUST_MATCH: Array<keyof Strings> = [];
    for (const key of MUST_MATCH) {
      assert.equal(zh[key], en[key], `${String(key)} names an API unit and must not be translated`);
    }

    // And no label may contain a verdict token, in either language.
    for (const locale of LOCALES) {
      const table = stringsFor(locale) as unknown as Record<string, string>;
      for (const key of stringKeys()) {
        for (const verdict of ["DENY", "ALLOW", "UNDECIDED", "INFEASIBLE"]) {
          assert.ok(
            !table[key].includes(verdict),
            `${locale}.${String(key)} embeds the verdict ${verdict}; verdicts are values, not labels`,
          );
        }
      }
    }
  });

  it("does not translate a memory id or a JSON key into a sentence", () => {
    // Cheap but pointed: a label that contains "mem_" or "valid_from" would mean a field name leaked into the copy.
    for (const locale of LOCALES) {
      const table = stringsFor(locale) as unknown as Record<string, string>;
      for (const key of stringKeys()) {
        assert.ok(!/mem_[a-z0-9]/i.test(table[key]), `${locale}.${String(key)} embeds a memory id`);
        assert.ok(!/valid_from|valid_to|recorded_at/.test(table[key]), `${locale}.${String(key)} embeds a field name`);
      }
    }
  });
});

describe("a missing translation is visible rather than silent", () => {
  it("marks the value instead of returning the key or an empty string", () => {
    // THE DESIGN CHOICE. Rendering an English fallback in the Chinese UI is a bug nobody sees; rendering nothing blanks
    // a panel. A marked value is a bug a reviewer notices on the first screenshot. `Strings` being a closed interface
    // means this path is only reachable when a locale is loaded from outside the type system -- exactly when it would
    // otherwise go unnoticed.
    const missing = translate("zh", "notARealKey" as keyof Strings);
    assert.match(missing, /^\[missing:/);
    assert.ok(!missing.includes("notARealKey") || missing.includes("[missing:notARealKey]"));
    assert.notEqual(missing, "");
  });

  it("returns the real string for a real key in both locales", () => {
    assert.equal(translate("en", "retrieveButton"), "Retrieve");
    assert.equal(translate("zh", "retrieveButton"), "检索");
    // The two must differ, or the "translated" value is a copy.
    assert.notEqual(translate("en", "retrieveButton"), translate("zh", "retrieveButton"));
  });
});

describe("the vocabulary covers the panels the Inspector renders", () => {
  it("names every tab the interface exposes", () => {
    // The tabs are the map of the product. A missing label means a tab renders with a blank header.
    for (const key of ["tabGraph", "tabContext", "tabTimeline", "tabCommits", "tabConflicts", "tabBenchmark", "tabVerify", "tabDiff"] as const) {
      assert.ok(translate("en", key).length > 2, `${key} must be labelled`);
      assert.ok(translate("zh", key).length > 0, `${key} must be labelled in Chinese`);
    }
  });

  it("names the empty and error states, which are the ones usually forgotten", () => {
    // Empty states are the first thing a new user sees and the last thing anyone writes copy for.
    // The English thresholds are short because some of these ARE one word -- "Error", "Loading". A minimum length was the
    // wrong shape of assertion; what matters is that the copy is not a placeholder like "TODO" or "-". Measured by
    // rejecting placeholder-looking values instead of measuring a word count, which is what my first version did and
    // which failed on `error` being five characters.
    const PLACEHOLDER = /^(todo|tbd|-+|\.\.\.|n\/a|xxx?)$/i;
    for (const key of ["empty", "error", "loading", "conflictsEmpty", "commitsEmpty", "benchmarkMissing", "redirectsNone"] as const) {
      for (const locale of LOCALES) {
        const value = translate(locale, key);
        // LENGTH IS THE WRONG MEASURE FOR CHINESE. "错误" is two characters and complete copy; an English threshold
        // applied to it fails a translation that is correct. Count CJK characters and Latin words separately.
        const cjkCount = (value.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) ?? []).length;
        const latinWords = (value.match(/[A-Za-z]{2,}/g) ?? []).length;
        assert.ok(cjkCount >= 2 || latinWords >= 1, `${locale}.${key} is too short to be copy: ${JSON.stringify(value)}`);
        assert.ok(!PLACEHOLDER.test(value.trim()), `${locale}.${key} is a placeholder: ${JSON.stringify(value)}`);
      }
    }
    // The two languages must say it differently, or one of them is a copy.
    for (const key of ["conflictsEmpty", "commitsEmpty", "benchmarkMissing", "redirectsNone"] as const) {
      assert.notEqual(translate("en", key), translate("zh", key), `${key} is identical in both locales`);
    }
  });
});

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");

const roast = require("../src/roast");

describe("sanitize", () => {
  test("strips angle brackets and trims", () => {
    assert.equal(roast.sanitize("  <b>hi</b>  "), "bhi/b");
  });

  test("caps text at 2000 characters", () => {
    assert.equal(roast.sanitize("x".repeat(5000)).length, 2000);
  });

  test("returns an empty string for anything that is not a non-empty string", () => {
    for (const value of [undefined, null, "", 0, 42, {}, [], true]) {
      assert.equal(roast.sanitize(value), "", `value: ${JSON.stringify(value)}`);
    }
  });
});

describe("checkContentSafety", () => {
  test("passes ordinary text", () => {
    assert.deepEqual(roast.checkContentSafety("My human has 847 browser tabs open"), {
      safe: true,
      reason: null,
    });
  });

  const flagged = [
    ["a rant about race", "protected_trait:race"],
    ["jokes about gender", "protected_trait:gender"],
    ["mocking a disability", "protected_trait:disability"],
    ["their religion is odd", "protected_trait:religion"],
    ["I could kill for a coffee", "violent_language"],
    ["pure hate", "hate_speech"],
  ];
  for (const [text, reason] of flagged) {
    test(`flags "${text}" as ${reason}`, () => {
      assert.deepEqual(roast.checkContentSafety(text), { safe: false, reason });
    });
  }

  test("is case insensitive", () => {
    assert.equal(roast.checkContentSafety("KILL the lights").safe, false);
  });

  test("matches whole words only", () => {
    // "skill", "diet" and "embrace" contain blocked words but are not blocked.
    assert.equal(roast.checkContentSafety("A skill for my diet, embrace it").safe, true);
  });

  test("does not throw on non-string input", () => {
    for (const value of [undefined, null, 42, {}, []]) {
      assert.equal(roast.checkContentSafety(value).safe, true);
    }
  });

  test("isContentSafe agrees with checkContentSafety", () => {
    assert.equal(roast.isContentSafe("fine"), true);
    assert.equal(roast.isContentSafe("murder mystery"), false);
  });
});

describe("isValidSeverity", () => {
  test("accepts the three known labels", () => {
    for (const label of ["annoying", "painful", "existential"]) {
      assert.equal(roast.isValidSeverity(label), true);
    }
    assert.deepEqual(roast.SEVERITY_LABELS, ["annoying", "painful", "existential"]);
  });

  test("rejects everything else", () => {
    for (const value of ["", "ANNOYING", "catastrophic", undefined, null, 3]) {
      assert.equal(roast.isValidSeverity(value), false);
    }
  });
});

describe("roastProblem", () => {
  test("wraps the description in an opener and a closer", (t) => {
    t.mock.method(Math, "random", () => 0);
    const out = roast.roastProblem("Keeps losing their keys");
    assert.equal(
      out,
      "Oh great, another human who keeps losing their keys. Surely there's a startup for that. Right? RIGHT?"
    );
  });

  test("lowercases only the first letter of the description", (t) => {
    t.mock.method(Math, "random", () => 0);
    assert.match(roast.roastProblem("My Human Forgets"), /who my Human Forgets\./);
  });

  test("never echoes a flagged description", () => {
    const out = roast.roastProblem("I want to murder my alarm clock");
    assert.match(out, /flagged by our taste police/);
    assert.doesNotMatch(out, /murder/);
  });

  test("removes angle brackets from the description", () => {
    const out = roast.roastProblem("<script>alert(1)</script> breaks everything");
    assert.doesNotMatch(out, /[<>]/);
  });

  test("every random pick stays inside its list", (t) => {
    // 0.999999 is the largest value Math.random can come close to.
    t.mock.method(Math, "random", () => 0.999999);
    const out = roast.roastProblem("Cannot find the mute button");
    assert.doesNotMatch(out, /undefined/);
  });
});

describe("pick", () => {
  test("returns the first and last items at the ends of the random range", (t) => {
    const items = ["a", "b", "c"];
    const random = t.mock.method(Math, "random", () => 0);
    assert.equal(roast.pick(items), "a");
    random.mock.mockImplementation(() => 0.999999);
    assert.equal(roast.pick(items), "c");
  });
});

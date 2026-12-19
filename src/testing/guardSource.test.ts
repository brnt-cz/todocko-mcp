import { describe, it, expect } from "vitest";
import { stripComments, functionBody, parse, callsIn, calleeName, functionsIn, listSrcFiles, readSrc } from "./guardSource.js";

describe("guardSource (TODO-534)", () => {
  it("strips comments but keeps strings, templates and regexes that look like them", () => {
    const src = [
      "const a = '// not a comment' // comment one",
      "/* block",
      "   over lines */ const b = `/* nor this ${a} */`",
      "const c = /re\\/\\/x/ // comment two",
    ].join("\n");
    const out = stripComments(src);
    expect(out).toContain("'// not a comment'");
    expect(out).toContain("`/* nor this ${a} */`");
    expect(out).toContain("/re\\/\\/x/");
    expect(out).not.toMatch(/comment one|comment two|block/);
    expect(out.split("\n")).toHaveLength(4);
  });

  it("finds an arrow function's body without running into the next function", () => {
    const src = [
      "const first = async () => {",
      "  if (x) {",
      "  }",
      "};",
      "const second = () => { gate() };",
      "function third() { return 3 }",
      "const obj = { fourth() { return 4 }, fifth: () => 5 };",
    ].join("\n");
    expect(functionBody(src, "first")).not.toContain("gate");
    expect(functionBody(src, "second")).toContain("gate()");
    expect(functionBody(src, "third")).toContain("return 3");
    expect(functionBody(src, "fourth")).toContain("return 4");
    expect(functionBody(src, "fifth")).toBe("5");
    expect(() => functionBody(src, "missing")).toThrow(/found 0/);
  });

  it("refuses two functions of the same name", () => {
    expect(() => functionBody("function a() {}\nconst o = { a() {} }", "a")).toThrow(/found 2/);
  });

  it("names the callee of fn(), obj.fn(), a.b.fn() and a?.fn()", () => {
    const parsed = parse("fn(); obj.fn(); a.b.fn(); a?.fn(); (x as any)()");
    expect(callsIn(parsed.program).map(calleeName)).toEqual(["fn", "fn", "fn", "fn", undefined]);
  });

  it("parses every source file and finds functions in each tool module", () => {
    const files = listSrcFiles();
    expect(files.length).toBeGreaterThan(20);
    expect(files.some((f) => f.startsWith("testing/"))).toBe(false);
    for (const f of files) expect(() => parse(readSrc(f), f), f).not.toThrow();
    expect(functionsIn(parse(stripComments("function a(){}"))).map((f) => f.name)).toEqual(["a"]);
  });
});

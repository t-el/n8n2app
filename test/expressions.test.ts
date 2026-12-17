import { describe, expect, it } from "vitest";
import { compileValue, configRewriter, splitTemplate, scanUses } from "../src/expressions.js";

const BT = "\x60";
const D = "$" + "{";

describe("expressions", () => {
  it("keeps plain strings as literals", () => {
    expect(compileValue("hello").code).toBe('"hello"');
    expect(compileValue("=no expressions here").code).toBe('"no expressions here"');
  });
  it("returns raw values for a single expression", () => {
    const c = compileValue("={{ $json.body.email }}");
    expect(c.code).toBe("($json.body.email)");
    expect([...c.uses]).toEqual(["$json"]);
  });
  it("builds template literals for mixed text", () => {
    const c = compileValue("=Hi {{ $json.name }}, it is {{ $now.toISO() }}!");
    expect(c.code).toBe(BT + "Hi " + D + "$str($json.name)}, it is " + D + "$str($now.toISO())}!" + BT);
    expect([...c.uses].sort()).toEqual(["$json", "$now"]);
  });
  it("handles nested braces and strings containing }}", () => {
    const parts = splitTemplate("{{ { a: { b: '}}' } } }} tail");
    expect(parts[0]).toEqual({ code: "{ a: { b: '}}' } }" });
    expect(parts[1]).toEqual({ text: " tail" });
  });
  it("escapes backticks and dollar-braces in static text", () => {
    const c = compileValue("=" + BT + "code" + BT + " " + D + "x} {{ 1 }}");
    expect(c.code).toBe(BT + "\\" + BT + "code\\" + BT + " \\" + D + "x} " + D + "$str(1)}" + BT);
    expect(new Function("$str", "return " + c.code)(String)).toBe(BT + "code" + BT + " " + D + "x} 1");
  });
  it("detects $node, $() and $input usage", () => {
    expect([...scanUses("$node[\"A\"].json.x + $('B').item.json.y + $input.first().json")].sort()).toEqual(["$", "$input", "$node"]);
  });
  it("rewrites Config node references to $config", () => {
    const rw = configRewriter(["Config"]);
    expect(rw("$('Config').item.json.repo")).toBe("$config.repo");
    expect(rw("$(\"Config\").first().json.x")).toBe("$config.x");
    expect(rw("$node[\"Config\"].json.maxIssues")).toBe("$config.maxIssues");
    expect(rw("$items('Config')[0].json.a")).toBe("$config.a");
    expect(rw("$('Other').item.json.a")).toBe("$('Other').item.json.a");
  });
});
